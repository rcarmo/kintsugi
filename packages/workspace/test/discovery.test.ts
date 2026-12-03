import { expect, test } from "bun:test";
import { workspaceDeviceBackupPrefix, workspaceDeviceCandidatePrefix } from "@kintsugi/shared/workspace-devices";
import { selectWorkspaceDiscoveryRows } from "../src/index.ts";

const row = (id: string, name: string) => `${"f".repeat(64)}\t${id}\t\t${name}`;

test("pending replacement names remain discoverable once and yield to the canonical container", () => {
  const id = "existing";
  const candidate = row(id, `${workspaceDeviceCandidatePrefix}nonce`);
  const backup = row(id, `${workspaceDeviceBackupPrefix}nonce`);
  const canonical = row(id, `kintsugi-${id}`);
  expect(selectWorkspaceDiscoveryRows(`${candidate}\n${backup}`, new Set([id]))).toHaveLength(1);
  expect(selectWorkspaceDiscoveryRows(`${candidate}\n${backup}`, new Set())).toEqual([]);
  expect(selectWorkspaceDiscoveryRows(`${candidate}\n${backup}\n${canonical}`, new Set([id]))).toEqual([canonical]);
});
