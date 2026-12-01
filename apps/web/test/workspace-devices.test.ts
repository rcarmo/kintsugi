import { deviceInput } from "../src/server/workspace-properties.ts";
import { expect, test } from "bun:test";
import type { JsonObject } from "@kintsugi/core";
import type { WorkspaceDeviceChange } from "@kintsugi/shared/workspace-devices";
import { createWebApp } from "../src/server/app.ts";
import { createWorkspaceRegistry } from "../src/server/workspace-registry.ts";

const registry = createWorkspaceRegistry();
await registry.seed([{ id: "existing", title: "Existing", parked: true }]);
const received: WorkspaceDeviceChange[] = [];
const app = createWebApp({
  registry, workspaceModules: [], provisionWorkspace: async () => {}, destroyWorkspace: async () => {},
  deletionReview: { inspect: async () => ({ status: "clear" }), renderEvidence: () => "" },
  workspaceResourceBackend: {
    async inspect() { throw new Error("Unused"); }, async configure() { throw new Error("Unused"); },
    async changeDevices(_id, change) {
      if (change.gpu === "unapproved") throw new Error("Profile unavailable");
      received.push(change);
    },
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


test("the Properties form can keep both device grants without mutating access", async () => {
  const request = (data: Record<string, string>) => new Request("http://localhost/workspaces/existing/properties/devices", { method: "POST", body: new URLSearchParams(data) });
  expect(await deviceInput(request({ gpu: "__keep", usb: "__keep" }), true)).toBeUndefined();
  expect(await deviceInput(request({ gpu: "__keep", usb: "" }), true)).toEqual({ usb: null });
  await expect(deviceInput(request({ gpu: "__keep" }), true)).rejects.toThrow("Select an approved profile");
});
