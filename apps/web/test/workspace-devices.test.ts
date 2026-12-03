import { deviceInput, dockerEnableInput, handleWorkspaceProperties } from "../src/server/workspace-properties.ts";
import { expect, test } from "bun:test";
import type { JsonObject } from "@kintsugi/core";
import type { WorkspaceDeviceChange } from "@kintsugi/shared/workspace-devices";
import type { WorkspaceDockerChange } from "@kintsugi/shared/workspace-resources";
import { createWebApp } from "../src/server/app.ts";
import { createWorkspaceRegistry } from "../src/server/workspace-registry.ts";

const registry = createWorkspaceRegistry();
await registry.seed([{ id: "existing", title: "Existing", parked: true }]);
const received: WorkspaceDeviceChange[] = [];
const dockerEnabled: WorkspaceDockerChange[] = [];
const app = createWebApp({
  registry, workspaceModules: [], provisionWorkspace: async () => {}, destroyWorkspace: async () => {},
  deletionReview: { inspect: async () => ({ status: "clear" }), renderEvidence: () => "" },
  workspaceResourceBackend: {
    async inspect() { throw new Error("Unused"); }, async configure() { throw new Error("Unused"); },
    async changeDevices(_id, change) {
      if (change.gpu === "unapproved") throw new Error("Profile unavailable");
      received.push(change);
    },
    async enableDocker(_id, change) { dockerEnabled.push(change); },
  },
});
const send = (body: JsonObject) => app.fetch(new Request("http://localhost/workspaces/existing/devices", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));

test("the device API distinguishes removal, an omitted grant and an approved profile", async () => {
  expect((await send({ usb: "lab-cable" })).status).toBe(200);
  expect((await send({ gpu: null })).status).toBe(200);
  expect(received).toEqual([{ usb: "lab-cable" }, { gpu: null }]);
  expect((await send({})).status).toBe(400);
  expect((await send({ usb: "/dev/bus/usb/002/003" })).status).toBe(400);
  expect((await send({ gpu: "mali", extra: true })).status).toBe(400);
  expect((await send({ gpu: "unapproved" })).status).toBe(409);
  expect(received).toHaveLength(2);
});


test("the Properties Docker form requires the exact active container and explicit privilege confirmation", async () => {
  const containerId = "a".repeat(64);
  const request = (data: Record<string, string>) => new Request("http://localhost/workspaces/existing/properties/docker", { method: "POST", headers: { accept: "text/vnd.turbo-stream.html" }, body: new URLSearchParams(data) });
  await expect(dockerEnableInput(request({ containerId, confirm: "enable" }))).rejects.toThrow("Reopen");
  expect(await dockerEnableInput(request({ containerId, confirm: "enable-docker-support" }))).toEqual({ containerId, confirm: "enable-docker-support" });
  expect(await dockerEnableInput(request({ containerId, confirm: "disable-docker-support" }))).toEqual({ containerId, confirm: "disable-docker-support" });
  expect((await app.fetch(request({ containerId, confirm: "enable-docker-support" }))).status).toBe(202);
  expect(dockerEnabled).toEqual([{ containerId, confirm: "enable-docker-support" }]);
  expect((await app.fetch(request({ containerId, confirm: "disable-docker-support" }))).status).toBe(202);
  expect(dockerEnabled.at(-1)).toEqual({ containerId, confirm: "disable-docker-support" });
});


test("Properties refuses Docker conversion while workspace preparation is not ready", async () => {
  const containerId = "a".repeat(64);
  const request = new Request("http://localhost/workspaces/existing/properties/docker", { method: "POST", headers: { accept: "text/vnd.turbo-stream.html" }, body: new URLSearchParams({ containerId, confirm: "enable-docker-support" }) });
  const backend = { inspect: async () => { throw new Error("Unused"); }, configure: async () => { throw new Error("Unused"); }, enableDocker: async () => { throw new Error("Must not be called"); } };
  const result = await handleWorkspaceProperties(request, new URL(request.url), "existing", "Existing", async () => new Response("page"), backend, undefined, undefined, false);
  expect(result.status).toBe(422);
  expect(dockerEnabled).toHaveLength(2);
});

test("the Properties form can keep both device grants without mutating access", async () => {
  const request = (data: Record<string, string>) => new Request("http://localhost/workspaces/existing/properties/devices", { method: "POST", body: new URLSearchParams(data) });
  expect(await deviceInput(request({ gpu: "__keep", usb: "__keep" }), true)).toBeUndefined();
  expect(await deviceInput(request({ gpu: "__keep", usb: "" }), true)).toEqual({ usb: null });
  await expect(deviceInput(request({ gpu: "__keep" }), true)).rejects.toThrow("Select an approved profile");
});
