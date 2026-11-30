import { expect, test } from "bun:test";
import type { JsonObject } from "@kintsugi/core";
import type { WorkspaceSharedSwapChange } from "@kintsugi/shared/workspace-resources";
import { handleWorkspaceResourceSettings, type WorkspaceMemoryPolicyBackend } from "../src/server/settings/workspace-resources.ts";

const MiB = 1024 ** 2;
const url = new URL("http://localhost/settings/workspace-resources/swap");
test("shared swap accepts whole MiB in bytes, supports reset and rejects unrelated mutations", async () => {
  const received: WorkspaceSharedSwapChange[] = [];
  const initial = { maximumMemory: 4096 * MiB, capacity: 4096 * MiB, defaultMemory: 2048 * MiB };
  const backend: WorkspaceMemoryPolicyBackend = {
    available: async () => true,
    inspect: async () => initial,
    configure: async () => { throw new Error("Unrelated RAM mutation"); },
    async configureSwap(change) {
      if (change.sharedSwap === 4096 * MiB) throw new Error("Not enough host swap");
      received.push(change);
      return { ...initial, sharedSwap: { effective: change.sharedSwap ?? 0, maximum: 2048 * MiB, automatic: 0 } };
    },
  };
  const send = (body: JsonObject) => handleWorkspaceResourceSettings(new Request(url, { method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify(body) }), url, backend);
  expect((await send({ sharedSwap: 512 * MiB }))?.status).toBe(200);
  expect((await send({ sharedSwap: null }))?.status).toBe(200);
  const invalidInputs: JsonObject[] = [{}, { sharedSwap: 1 }, { sharedSwap: -MiB }, { sharedSwap: 512 * MiB, maximumMemory: MiB }];
  for (const invalid of invalidInputs) expect((await send(invalid))?.status).toBe(400);
  expect((await send({ sharedSwap: 4096 * MiB }))?.status).toBe(409);
  expect(received).toEqual([{ sharedSwap: 512 * MiB }, { sharedSwap: null }]);
});
