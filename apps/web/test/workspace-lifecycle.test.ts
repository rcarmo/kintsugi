import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createPiModelRuntime, setEnabledModels } from "@kintsugi/llm/server";
import { addWorkspaceTemplate, isGitWorkspaceTemplateInit, setWorkspaceTemplatePrivileged } from "@kintsugi/workspace-templates";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  createTestApp,
  deferred,
  post,
  postForm,
  temporaryKintsugiDataDir,
  type ProvisionWorkspaceOptions,
} from "./support/test-web-app.ts";

const dataDir = temporaryKintsugiDataDir();
beforeEach(dataDir.setUp);
let configuredRuntime = false;
afterEach(async () => {
  if (configuredRuntime) await (await createPiModelRuntime()).removeRuntimeApiKey("openai");
  configuredRuntime = false;
  await dataDir.tearDown();
});

async function configureLaunchModel(): Promise<void> {
  await (await createPiModelRuntime()).setRuntimeApiKey("openai", "test-only-key");
  configuredRuntime = true;
  await setEnabledModels([{ provider: "openai", id: "gpt-5.4", label: "Test model" }]);
}

describe("workspace lifecycle", () => {
  test("workspace creation returns before provisioning finishes", async () => {
    const provision = deferred();
    const { app, registry } = createTestApp({ provision: () => provision.promise });
    await registry.seed([]);

    const response = await app.fetch(post("/workspaces"));
    const location = response.headers.get("location") ?? "";
    const id = location.match(/\/workspaces\/([^/]+)$/)?.[1] ?? "";

    expect(response.status).toBe(200);
    expect(id).not.toBe("");
    expect(registry.get(id)?.phase.kind).toBe("provisioningPhase");

    provision.resolve();
    while (registry.get(id)?.phase.busy) await Bun.sleep(1);
    expect(registry.get(id)?.phase.kind).toBe("runningPhase");
    expect(registry.get(id)?.requestingAttention).toBe(false);
  });

  test("provisioning waits for explicit confirmation after a failed step", async () => {
    const waiting = deferred();
    let finished = false;
    const { app, registry } = createTestApp({
      provision: async (_id, options) => {
        const step = options.run.step("workspace.setup", "Run project setup", () => { throw new Error("setup failed"); }, "continue");
        waiting.resolve();
        await step;
        finished = true;
      },
    });
    await registry.seed([]);

    const response = await app.fetch(post("/workspaces"));
    const id = (response.headers.get("location") ?? "").match(/\/workspaces\/([^/]+)$/)?.[1] ?? "";
    await waiting.promise;
    await Bun.sleep(0);

    expect(registry.get(id)?.phase.kind).toBe("provisioningPhase");
    expect(finished).toBe(false);

    const retry = await app.fetch(new Request(`http://test.local/workspaces/${id}/provisioning/continue?action=retry`, {
      method: "POST", headers: { accept: "application/json" },
    }));
    expect(retry.status).toBe(400);
    expect(finished).toBe(false);

    const continued = await app.fetch(new Request(`http://test.local/workspaces/${id}/provisioning/continue`, {
      method: "POST",
      headers: { accept: "application/json" },
    }));
    expect(continued.status).toBe(200);
    expect(await continued.json()).toEqual({ continued: true, stepId: "workspace.setup" });
    while (registry.get(id)?.phase.busy) await Bun.sleep(1);
    expect(finished).toBe(true);
    expect(registry.get(id)?.phase.kind).toBe("runningPhase");
    expect(registry.get(id)?.warnings).toEqual([{ kind: "preparation", message: "Run project setup: setup failed Continued despite this failure." }]);

    const repeated = await app.fetch(new Request(`http://test.local/workspaces/${id}/provisioning/continue`, {
      method: "POST",
      headers: { accept: "application/json" },
    }));
    expect(repeated.status).toBe(409);
  });

  test("the continue endpoint uses the executing step's retry policy, not its ID", async () => {
    let attempts = 0;
    const { app, registry } = createTestApp({
      provision: async (_id, { run }) => {
        await run.step("custom.prepare", "Prepare custom runtime", () => {
          if (++attempts === 1) throw new Error("not ready");
        }, "retry-or-continue");
      },
    });
    await registry.seed([]);
    const response = await app.fetch(post("/workspaces"));
    const id = (response.headers.get("location") ?? "").match(/\/workspaces\/([^/]+)$/)?.[1] ?? "";
    await Bun.sleep(0);
    const retry = await app.fetch(new Request(`http://test.local/workspaces/${id}/provisioning/continue?action=retry`, {
      method: "POST", headers: { accept: "application/json" },
    }));
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ continued: true, stepId: "custom.prepare" });
    while (registry.get(id)?.phase.busy) await Bun.sleep(1);
    expect(attempts).toBe(2);
    expect(registry.get(id)).toMatchObject({ phase: { kind: "runningPhase" } });
    expect(registry.get(id)?.warnings).toBeUndefined();
  });

  test("failed provisioning marks the workspace failed and needing attention", async () => {
    const { app, registry } = createTestApp({ provision: async () => { throw new Error("docker exploded"); } });
    await registry.seed([]);

    const response = await app.fetch(post("/workspaces"));
    const id = (response.headers.get("location") ?? "").match(/\/workspaces\/([^/]+)$/)?.[1] ?? "";
    while (registry.get(id)?.phase.busy) await Bun.sleep(1);

    expect(registry.get(id)?.phase).toMatchObject({ status: "failed", busy: false });
    expect(registry.get(id)?.phase.error).toContain("docker exploded");
    expect(registry.get(id)?.requestingAttention).toBe(true);
  });

  test("failed workspaces bypass deletion review", async () => {
    const destroyed: string[] = [];
    const inspected: string[] = [];
    const { app, registry } = createTestApp({
      inspect: async (id) => { inspected.push(id); return ["uncommitted change"]; },
      destroy: async (id) => { destroyed.push(id); },
    });
    await registry.seed([]);
    registry.add("abc", "A");
    registry.setProvisioningState("abc", "failed", "docker exploded");

    const response = await app.fetch(post("/workspaces/abc/delete"));
    while (registry.get("abc")) await Bun.sleep(1);

    expect(response.status).toBe(200);
    expect(inspected).toEqual([]);
    expect(destroyed).toEqual(["abc"]);
  });

  test("project workspace creation records project identity and temporary title", async () => {
    await configureLaunchModel();
    const workspaceTemplate = (await addWorkspaceTemplate("https://github.com/org/sample-project.git")).workspaceTemplate;
    const { app, registry } = createTestApp();
    await registry.seed([]);

    const response = await app.fetch(postForm(`/workspace-template-agent-workspaces/${encodeURIComponent(workspaceTemplate.id)}`, new URLSearchParams({
      text: "do it",
      attachmentDraft: crypto.randomUUID(),
    })));
    const entry = registry.list()[0]!;

    expect(response.status).toBe(200);
    expect(entry.title).toBeNull();
    expect(isGitWorkspaceTemplateInit(entry.init)).toBe(true);
    expect(isGitWorkspaceTemplateInit(entry.init) && entry.init).toMatchObject({ projectId: workspaceTemplate.id, name: "sample-project" });
  });

  test("launch without an available model does not create or provision a workspace", async () => {
    let captured: ProvisionWorkspaceOptions | undefined;
    const { app, registry } = createTestApp({ provision: async (_id, options) => { captured = options; } });
    await registry.seed([{ id: "existing", title: "Existing" }]);
    const attachmentDraft = crypto.randomUUID();

    const response = await app.fetch(postForm("/agent-workspaces", new URLSearchParams({
      text: "Do this when a model is connected",
      model: "openai-codex::gpt-5.6-sol",
      level: "medium",
      attachmentDraft,
    })));

    expect(response.status).toBe(422);
    expect(captured).toBeUndefined();
    expect(registry.list().map((entry) => entry.id)).toEqual(["existing"]);
  });

  test("concurrent duplicate submissions create and provision one workspace", async () => {
    await configureLaunchModel();
    let provisionCount = 0;
    const { app, registry } = createTestApp({ provision: async () => { provisionCount++; } });
    await registry.seed([]);
    const body = new URLSearchParams({ text: "do it once", attachmentDraft: crypto.randomUUID() });

    const [first, retry] = await Promise.all([
      app.fetch(postForm("/agent-workspaces", body)),
      app.fetch(postForm("/agent-workspaces", body)),
    ]);

    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
    expect(registry.list()).toHaveLength(1);
    expect(provisionCount).toBe(1);
  });

  test("blocked deletion waits for explicit user confirmation", async () => {
    let destroyed = false;
    const { app, registry } = createTestApp({
      inspect: async () => ["a.txt", "wip"],
      destroy: async () => { destroyed = true; },
    });
    await registry.seed([{ id: "abc", title: "A" }]);

    const response = await app.fetch(post("/workspaces/abc/delete"));

    expect(response.status).toBe(200);
    expect(registry.get("abc")?.phase.kind).toBe("deletingPhase");
    expect(registry.get("abc")?.phase.deletion).toMatchObject({ status: "blocked" });
    expect(registry.get("abc")?.requestingAttention).toBe(true);
    expect(destroyed).toBe(false);
  });

  test("allowed deletion retains state until destruction completes", async () => {
    const destroy = deferred();
    const { app, registry } = createTestApp({ destroy: () => destroy.promise });
    await registry.seed([{ id: "abc", title: "A" }]);

    const response = await app.fetch(post("/workspaces/abc/delete"));

    expect(response.status).toBe(200);
    expect(registry.get("abc")?.phase.kind).toBe("deletingPhase");
    expect(registry.get("abc")?.phase.deletion).toEqual({ status: "deleting", forced: false });

    destroy.resolve();
    while (registry.get("abc")) await Bun.sleep(1);
    expect(registry.get("abc")).toBeUndefined();
  });

  test("deletion failures remain actionable state", async () => {
    const { app, registry } = createTestApp({ destroy: async () => { throw new Error("docker refused"); } });
    await registry.seed([{ id: "abc", title: "A" }]);

    await app.fetch(post("/workspaces/abc/delete"));
    while (registry.get("abc")?.phase.deletion?.status !== "failed") await Bun.sleep(1);

    expect(registry.get("abc")?.phase).toMatchObject({ kind: "deletingPhase", deletion: { status: "failed" }, busy: false });
    expect(registry.get("abc")?.phase.deletion).toMatchObject({ error: "docker refused" });
    expect(registry.get("abc")?.phase.deletion).toMatchObject({ status: "failed" });
  });

  test("park and unpark persist state and hide parked workspace details", async () => {
    const persisted: Array<{ id: string; parked: boolean }> = [];
    const { app, registry } = createTestApp({
      persistParked: async (id, parked) => { persisted.push({ id, parked }); },
    });
    await registry.seed([{ id: "a", title: "A", parked: false }, { id: "b", title: "B", parked: true }]);

    const parkedPage = await app.fetch(new Request("http://test.local/workspaces/b"));
    expect(parkedPage.status).toBe(302);
    const parkedJson = await (await app.fetch(new Request("http://test.local/workspaces/b", {
      headers: { accept: "application/json" },
    }))).json();
    expect(parkedJson.workspace).not.toHaveProperty("tabs");

    await app.fetch(post("/workspaces/a/park"));
    expect(registry.get("a")?.parked).toBe(true);
    expect(persisted.at(-1)).toEqual({ id: "a", parked: true });

    await app.fetch(post("/workspaces/a/unpark"));
    expect(registry.get("a")?.parked).toBe(false);
    expect(persisted.at(-1)).toEqual({ id: "a", parked: false });

    const fallback = await app.fetch(new Request("http://test.local/workspaces/a/park", {
      method: "POST",
      headers: { referer: "http://test.local/" },
    }));
    expect(fallback.status).toBe(303);
    expect(fallback.headers.get("location")).toBe("http://test.local/");
    expect(registry.get("a")?.parked).toBe(true);
  });

  test("parking requires confirmation and force closes VS Code views while preserving other views", async () => {
    const { app, registry } = createTestApp();
    await registry.seed([{ id: "confirm-park", title: "Confirm park", parked: false }]);
    const request = (path: string) => new Request(`http://test.local${path}`, {
      method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: "{}",
    });
    await app.fetch(new Request("http://test.local/workspaces/confirm-park", { headers: { accept: "application/json" } }));
    expect((await app.fetch(request("/workspaces/confirm-park/commands/changes.open"))).status).toBe(200);
    expect((await app.fetch(request("/workspaces/confirm-park/commands/vscode.open"))).status).toBe(200);
    const blocked = await app.fetch(request("/workspaces/confirm-park/park"));
    expect(blocked.status).toBe(409);
    expect((await blocked.json()).workViews).toHaveLength(1);
    expect(registry.get("confirm-park")?.parked).toBe(false);
    expect((await app.fetch(request("/workspaces/confirm-park/park?force=1"))).status).toBe(200);
    expect(registry.get("confirm-park")?.parked).toBe(true);
    await app.fetch(request("/workspaces/confirm-park/unpark"));
    const detail = await (await app.fetch(new Request("http://test.local/workspaces/confirm-park", { headers: { accept: "application/json" } }))).json();
    expect(detail.workspace.workViews.map((view: { reference: { type: string } }) => view.reference.type)).toEqual(["changes"]);
  });

});

test("deleting a preparing workspace through JSON cancels its command before destruction", async () => {
  const { runCommand } = await import("@kintsugi/core");
  const stopped = deferred();
  const destroyed = deferred();
  let laterStep = false;
  let commandStopped = false;
  const { app, registry } = createTestApp({
    provision: async (_id, { run }) => {
      await run.step("slow", "Prepare workspace", async () => {
        try { await runCommand(["sh", "-c", "sleep 60"]); }
        finally { commandStopped = true; stopped.resolve(); }
      });
      laterStep = true;
    },
    destroy: async () => { expect(commandStopped).toBe(true); destroyed.resolve(); },
  });
  const create = await app.fetch(new Request("http://test.local/workspaces", {
    method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify({ source: { type: "empty" } }),
  }));
  const id = (await create.json()).workspace.id;
  expect(registry.get(id)?.phase.kind).toBe("provisioningPhase");
  const response = await app.fetch(new Request(`http://test.local/workspaces/${id}/delete`, {
    method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify({ force: true }),
  }));
  expect(response.status).toBe(200);
  await stopped.promise;
  await destroyed.promise;
  while (registry.get(id)) await Bun.sleep(1);
  expect(laterStep).toBe(false);
});

test("GPU grants are selected per workspace and resolve only approved profile IDs", async () => {
  const grants: Array<string | undefined> = [];
  const { app, registry } = createTestApp({
    workspaceGpuProfiles: async () => [{ id: "mali", label: "Mali G720", devices: ["/dev/mali0"], groups: [] }],
    provision: async (_id, options) => { grants.push(options.gpu); },
  });
  await registry.seed([]);
  const create = (body: { gpu?: string; source?: { type: "workspace-template"; workspaceTemplate: string } }) => app.fetch(new Request("http://test.local/workspaces", {
    method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  expect(await (await app.fetch(new Request("http://test.local/workspace-gpu-profiles"))).json()).toEqual({ profiles: [{ id: "mali", label: "Mali G720" }] });
  expect((await create({ gpu: "/dev/mali0" })).status).toBe(400);
  expect((await create({ gpu: "unknown" })).status).toBe(409);
  const template = (await addWorkspaceTemplate("https://github.com/org/with-docker.git")).workspaceTemplate;
  await setWorkspaceTemplatePrivileged(template.id, true);
  const conflicting = await create({ gpu: "mali", source: { type: "workspace-template", workspaceTemplate: template.id } });
  expect(conflicting.status).toBe(409);
  expect((await conflicting.json()).error.code).toBe("workspace_gpu_conflict");
  expect(registry.list()).toEqual([]);
  expect((await create({ gpu: "mali" })).status).toBe(202);
  expect((await create({})).status).toBe(202);
  expect(grants).toEqual(["mali", undefined]);
});

test("USB launch selects one approved port profile, without sharing host paths or fingerprints", async () => {
  const profile = { id: "adapter", label: "USB adapter", access: "read-only" as const, port: "2-1", address: "/dev/bus/usb/002/004", minor: 131, fingerprint: "a".repeat(64) };
  const grants: Array<string | undefined> = [];
  const { app, registry } = createTestApp({ workspaceUsbProfiles: async () => [profile], provision: async (_id, options) => { grants.push(options.usb); } });
  await registry.seed([]);
  const create = (body: { usb?: string; source?: { type: "workspace-template"; workspaceTemplate: string } }) => app.fetch(new Request("http://test.local/workspaces", {
    method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  expect(await (await app.fetch(new Request("http://test.local/workspace-usb-profiles"))).json()).toEqual({ profiles: [{ id: "adapter", label: "USB adapter", access: "read-only" }] });
  expect((await create({ usb: profile.address })).status).toBe(400);
  expect((await create({ usb: "unknown" })).status).toBe(409);
  const template = (await addWorkspaceTemplate("https://github.com/org/priv-USB.git")).workspaceTemplate;
  await setWorkspaceTemplatePrivileged(template.id, true);
  expect((await create({ usb: "adapter", source: { type: "workspace-template", workspaceTemplate: template.id } })).status).toBe(409);
  expect(registry.list()).toEqual([]);
  expect((await create({ usb: "adapter" })).status).toBe(202);
  expect((await create({})).status).toBe(202);
  expect(grants).toEqual(["adapter", undefined]);
});

test("a broken device catalogue does not prevent ordinary workspace creation", async () => {
  const { app, registry } = createTestApp({ workspaceUsbProfiles: async () => { throw Error("bad USB catalogue"); }, workspaceGpuProfiles: async () => { throw Error("bad GPU catalogue"); } });
  await registry.seed([]);
  for (const kind of ["usb", "gpu"]) expect(await (await app.fetch(new Request(`http://test.local/workspace-${kind}-profiles`))).json()).toEqual({ profiles: [] });
  const response = await app.fetch(post("/workspaces"));
  expect(response.status).toBe(200);
  expect(registry.list()).toHaveLength(1);
});

test("explicit Unpark honours a durable System park marker even when the App still shows the workspace as active", async () => {
  const recoveries: string[] = [];
  const { app, registry } = createTestApp({ persistParked: async (id, parked) => { if (!parked) recoveries.push(id); } });
  const id = "externally-parked";
  await registry.seed([{ id, title: "USB workspace", parked: false }]);
  const directory = join(process.env.KINTSUGI_DATA_DIR!, "workspaces", id, "metadata");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "parked"), "");
  expect((await app.fetch(post(`/workspaces/${id}/unpark`))).status).toBe(200);
  expect(recoveries).toEqual([id]);
});

test("System parking updates a running App and exposes explicit Unpark without writing the park back", async () => {
  const writes: boolean[] = [];
  const { app, registry } = createTestApp({ persistParked: async (_id, parked) => { writes.push(parked); } });
  const id = "usb-park-sync";
  await registry.seed([{ id, title: "USB workspace", parked: false }]);
  const directory = join(process.env.KINTSUGI_DATA_DIR!, "workspaces", id, "metadata");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "parked"), "");
  await app.syncSystemParking(id);
  await app.syncSystemParking(id);
  expect(registry.get(id)?.parked).toBe(true);
  expect(writes).toEqual([]);
  expect((await app.fetch(post(`/workspaces/${id}/unpark`))).status).toBe(200);
  expect(registry.get(id)?.parked).toBe(false);
  expect(writes).toEqual([false]);
});
