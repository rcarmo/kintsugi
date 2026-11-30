import { expect, test } from "bun:test";
import { usbApprovalReceipt, usbCdiDevice, workspaceUsbGrantLabel, workspaceUsbLabel, type WorkspaceUsbProfile } from "@kintsugi/shared/workspace-usb";
import type { WorkspaceDockerPlan } from "./types.ts";
import { applyWorkspaceUsbGrant } from "./usb.ts";

const blank = (): WorkspaceDockerPlan => ({ labels: {}, mounts: [], extraArgs: [], env: {}, initScripts: [], preloadImages: [], cleanup: [], containerFiles: [] });
const profile: WorkspaceUsbProfile = { id: "probe", label: "USB probe", port: "2-1", address: "/dev/bus/usb/002/004", minor: 131, fingerprint: "b".repeat(64), access: "read-only" };

test("USB is off by default and cannot map an unapproved device or a privileged workspace", () => {
  const plan = blank();
  applyWorkspaceUsbGrant(plan, "ws-id", undefined, [profile]);
  expect(plan).toEqual(blank());
  expect(() => applyWorkspaceUsbGrant(plan, "ws-id", "other", [profile])).toThrow("isn’t connected or approved");
  expect(() => applyWorkspaceUsbGrant({ ...plan, privileged: true }, "ws-id", "probe", [profile])).toThrow("Turn off Docker support");
});

test("USB adds one workspace-scoped CDI device and leaves GPU arguments alone", () => {
  const plan = blank();
  plan.extraArgs.push("--device", "/dev/mali0:/dev/mali0:rw");
  applyWorkspaceUsbGrant(plan, "ws-id", "probe", [profile]);
  expect(plan.extraArgs).toEqual(["--device", "/dev/mali0:/dev/mali0:rw", "--device", usbCdiDevice("ws-id")]);
  expect(plan.labels).toEqual({ [workspaceUsbLabel]: "probe", [workspaceUsbGrantLabel]: usbApprovalReceipt(profile) });
  expect(plan.mounts).toEqual([]);
});
