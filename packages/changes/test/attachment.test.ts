import { expect, test } from "bun:test";

// Isolate module mocks from the real repository tests in the same suite.
test("workspace attachment and unopened turn completion do not capture Changes", async () => {
  const script = `
    import { mock } from "bun:test";
    import * as git from "@kintsugi/workspace/git";
    import { commandSignal, withCommandSignal } from "@kintsugi/core";
    let repositoryCalls = 0, rejectCapture, captureSignal;
    mock.module("@kintsugi/workspace/git", () => ({ ...git, workspaceRepository() {
      repositoryCalls++;
      captureSignal = commandSignal();
      return { gitResult() { return new Promise((_, reject) => { rejectCapture = reject; }); } };
    } }));
    const { kintsugiServerModule: module } = await import("./packages/changes/src/server/index.ts");
    const handlers = new Map();
    let notify, removed, invalidations = 0;
    module.initialize({
      invalidateWorkspace() { invalidations++; notify?.(); },
      events: { on(name, handler) { handlers.set(name, handler); } },
      onWorkspaceRemoved(handler) { removed = handler; },
    });
    await module.attachToWorkspace({ workspaceId: "slow-repository", init: { type: "existing" } });
    await handlers.get("workspace_agent_turn_finished")({ workspaceId: "slow-repository" });
    if (repositoryCalls !== 0) throw new Error("Closed Changes captured a repository");
    const view = { workspaceId: "slow-repository", reference: { type: "changes" } };
    const opening = new AbortController();
    const render = () => module.workViews[0].render(view);
    await withCommandSignal(opening.signal, render);
    await render();
    if (repositoryCalls !== 1 || !rejectCapture) throw new Error("Concurrent opens did not share one capture");
    opening.abort();
    if (!captureSignal || captureSignal.aborted) throw new Error("Changes capture inherited its view's cancellation");
    const invalidated = new Promise(resolve => { notify = resolve; });
    rejectCapture(new Error("fixture Git failure"));
    await invalidated;
    await render();
    if (repositoryCalls !== 1) throw new Error("Failure retried automatically");
    const retry = new Request("http://localhost/workspaces/slow-repository/changes/retry", { method: "POST" });
    const response = await module.routes[0].handle(retry, new URL(retry.url), {});
    if (response.status !== 200 || invalidations !== 2) throw new Error("Retry did not invalidate the failed view");
    await render();
    if (repositoryCalls !== 2) throw new Error("Retry did not start a fresh capture");
    removed(view.workspaceId);
    if (!captureSignal.aborted) throw new Error("Removed workspace did not cancel its capture");
    await Bun.sleep(0);
    if (invalidations !== 2) throw new Error("Removed workspace still published its capture");
  `;
  const process = Bun.spawn(["bun", "--eval", script], { stdout: "pipe", stderr: "pipe" });
  const [exitCode, stderr] = await Promise.all([process.exited, new Response(process.stderr).text()]);
  expect(stderr).toContain("fixture Git failure");
  expect(exitCode).toBe(0);
});


test("Changes repository selection accepts only a Git top-level inside /work and persists it", async () => {
  const script = `
    import { mock, expect } from "bun:test";
    import { mkdtemp, readFile, rm } from "node:fs/promises";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    import * as git from "@kintsugi/workspace/git";
    const data = await mkdtemp(join(tmpdir(), "kintsugi-changes-repository-"));
    process.env.KINTSUGI_DATA_DIR = data;
    mock.module("@kintsugi/workspace/git", () => ({ ...git,
      discoverWorkspaceRepositories: async () => ["api", "web"],
      workspaceRepository(_id, path) { return { gitResult: async () => path === "api" || path === "api/src" ? { exitCode: 0, stdout: Buffer.from("/work/api\\n"), stderr: "" } : path === "outside" ? { exitCode: 0, stdout: Buffer.from("/outside/repo\\n"), stderr: "" } : path === "dot" ? { exitCode: 0, stdout: Buffer.from("/work/api/./nested\\n"), stderr: "" } : { exitCode: 128, stdout: Buffer.alloc(0), stderr: "not a git repository" } }; },
    }));
    try {
      const { kintsugiServerModule: module } = await import("./packages/changes/src/server/index.ts");
      module.initialize({ invalidateWorkspace() {}, events: { on() {} }, onWorkspaceRemoved() {} });
      let opened;
      const route = module.routes[0];
      const send = repository => route.handle(new Request("http://localhost/workspaces/repo/changes/repository", { method: "POST", body: new URLSearchParams({ repository }) }), new URL("http://localhost/workspaces/repo/changes/repository"), { async openWorkView(_id, reference) { opened = reference; return new Response("opened"); } });
      const selected = await send("/work/api/src");
      expect(selected.status).toBe(200);
      expect(opened).toEqual({ type: "changes" });
      const saved = JSON.parse(await readFile(join(data, "workspaces", "repo", "metadata", "changes-repository.json"), "utf8"));
      expect(saved).toEqual({ path: "api" });
      const outside = await send("/work/other");
      expect(outside.status).toBe(422);
      expect((await outside.text()).includes("not a git repository")).toBe(true);
      for (const invalid of ["/work/api/.", "/work/api//src", "api" + String.fromCharCode(0) + "bad"]) expect((await send(invalid)).status).toBe(422);
    } finally { await rm(data, { recursive: true, force: true }); }
  `;
  const process = Bun.spawn([globalThis.process.execPath, "--eval", script], { cwd: new URL("../../..", import.meta.url).pathname, stdout: "pipe", stderr: "pipe" });
  const [exit, stderr] = await Promise.all([process.exited, new Response(process.stderr).text()]);
  expect(stderr).toBe("");
  expect(exit).toBe(0);
});

test("unopened commit labels inspect only Git metadata in the persisted repository", async () => {
  const script = `
    import { mock, expect } from "bun:test";
    import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
    import { tmpdir } from "node:os";
    import { dirname, join } from "node:path";
    import * as git from "@kintsugi/workspace/git";
    const data = await mkdtemp(join(tmpdir(), "kintsugi-changes-label-"));
    const selection = join(data, "workspaces", "label", "metadata", "changes-repository.json");
    await mkdir(dirname(selection), { recursive: true });
    await writeFile(selection, JSON.stringify({ path: "nested" }));
    process.env.KINTSUGI_DATA_DIR = data;
    const calls = [];
    mock.module("@kintsugi/workspace/git", () => ({ ...git,
      workspaceRepository(_id, path) { return { gitResult: async args => {
        calls.push({ path, args });
        if (args[0] === "rev-parse") return { exitCode: 0, stdout: Buffer.from("/work/nested\\n"), stderr: "" };
        if (args[0] === "show") return { exitCode: 0, stdout: Buffer.from("Nested subject\\n"), stderr: "" };
        throw new Error("commit label captured the full comparison");
      } }; },
    }));
    try {
      const { kintsugiServerModule: module } = await import("./packages/changes/src/server/index.ts");
      module.initialize({ invalidateWorkspace() {}, events: { on() {} }, onWorkspaceRemoved() {} });
      const url = new URL("http://localhost/workspaces/label/changes/commit-label?commit=1234567");
      const result = await module.routes[0].handle(new Request(url), url, {});
      expect(result.status).toBe(200);
      expect(await result.text()).toBe("Nested subject");
      expect(calls.map(call => call.path)).toEqual(["nested", "nested"]);
      expect(calls.map(call => call.args[0])).toEqual(["rev-parse", "show"]);
    } finally { await rm(data, { recursive: true, force: true }); }
  `;
  const process = Bun.spawn([globalThis.process.execPath, "--eval", script], { cwd: new URL("../../..", import.meta.url).pathname, stdout: "pipe", stderr: "pipe" });
  const [exit, stderr] = await Promise.all([process.exited, new Response(process.stderr).text()]);
  expect(stderr).toBe("");
  expect(exit).toBe(0);
});
