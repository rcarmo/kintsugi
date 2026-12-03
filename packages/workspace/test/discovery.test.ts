import { expect, test } from "bun:test";
import { workspaceDeviceBackupPrefix, workspaceDeviceCandidatePrefix } from "@kintsugi/shared/workspace-devices";
import { hasUnmarkedWorkspaceReplacement, recoverWorkspaceBeforeUnparkLookup, selectWorkspaceDiscoveryRows } from "../src/index.ts";

const row = (id: string, name: string) => `${"f".repeat(64)}\t${id}\t\t${name}`;

test("pending replacement names remain discoverable once and yield to the canonical container", () => {
  const id = "existing";
  const candidate = row(id, `${workspaceDeviceCandidatePrefix}nonce`);
  const backup = row(id, `${workspaceDeviceBackupPrefix}nonce`);
  const canonical = row(id, `kintsugi-${id}`);
  expect(selectWorkspaceDiscoveryRows(`${candidate}\n${backup}`, new Set([id]))).toHaveLength(1);
  expect(selectWorkspaceDiscoveryRows(`${candidate}\n${backup}`, new Set())).toEqual([]);
  expect(hasUnmarkedWorkspaceReplacement(candidate, new Set())).toBe(true);
  expect(hasUnmarkedWorkspaceReplacement(candidate, new Set([id]))).toBe(false);
  expect(selectWorkspaceDiscoveryRows(`${candidate}\n${backup}\n${canonical}`, new Set([id]))).toEqual([canonical]);
});

test("direct Unpark probes System recovery before canonical container lookup", async () => {
  const calls: unknown[] = [];
  await recoverWorkspaceBeforeUnparkLookup("existing", {
    resourceControlAvailable: async () => true,
    systemVersion: async () => 11,
    request: async command => { calls.push(command); return null; },
  });
  expect(calls).toEqual([{ operation: "resources", action: "recover", workspaceId: "existing" }]);
});

test("v10 Systems settle journals through legacy explicit admission while older Systems stay untouched", async () => {
  const calls: unknown[] = [];
  await recoverWorkspaceBeforeUnparkLookup("legacy", {
    resourceControlAvailable: async () => true,
    systemVersion: async () => 10,
    request: async command => { calls.push(command); return null; },
  });
  expect(calls).toEqual([{ operation: "resources", workspaceId: "legacy", recover: true }]);
  calls.length = 0;
  await recoverWorkspaceBeforeUnparkLookup("old", {
    resourceControlAvailable: async () => true,
    systemVersion: async () => 8,
    request: async command => { calls.push(command); return null; },
  });
  expect(calls).toEqual([]);
});

test("legacy unlabeled canonical workspaces retain the short-ID fallback and canonical-name recovery", () => {
  const short = `${"f".repeat(64)}\t\t\tlegacy-random-name`;
  const canonical = `${"e".repeat(64)}\t\t\tkintsugi-legacy-id`;
  expect(selectWorkspaceDiscoveryRows(`${short}\n${canonical}`, new Set())).toEqual([short, canonical]);
});
