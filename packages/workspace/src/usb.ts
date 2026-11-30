import { KintsugiCoreError, readTextIfExists } from "@kintsugi/core";
import { hasWorkspaceUsbGrant, parseWorkspaceUsbCatalogue, usbApprovalReceipt, usbCdiDevice, usbConnectionMatches, workspaceUsbCatalogue, workspaceUsbGrantLabel, workspaceUsbLabel, type WorkspaceUsbProfile } from "@kintsugi/shared/workspace-usb";
import type { WorkspaceDockerPlan } from "./types.ts";

export async function workspaceUsbProfiles(): Promise<WorkspaceUsbProfile[]> {
  const text = await readTextIfExists(workspaceUsbCatalogue);
  if (text === undefined) return [];
  const profiles = parseWorkspaceUsbCatalogue(text);
  const connected = await Promise.all(profiles.map(profile => usbConnectionMatches(profile)));
  return profiles.filter((_profile, index) => connected[index]);
}

export function requireWorkspaceUsbProfile(profiles: WorkspaceUsbProfile[], id: string, privileged: boolean): WorkspaceUsbProfile {
  if (privileged) throw new KintsugiCoreError("workspace_usb_conflict", "Turn off Docker support for this template to use a limited USB grant.");
  const profile = profiles.find(profile => profile.id === id);
  if (!profile) throw new KintsugiCoreError("workspace_usb_unavailable", "This USB device isn’t connected or approved on this host.");
  return profile;
}

export function applyWorkspaceUsbGrant(plan: WorkspaceDockerPlan, workspaceId: string, id: string | undefined, profiles: WorkspaceUsbProfile[]): void {
  if (id === undefined) return;
  const profile = requireWorkspaceUsbProfile(profiles, id, plan.privileged === true);
  plan.extraArgs.push("--device", usbCdiDevice(workspaceId));
  plan.labels[workspaceUsbLabel] = profile.id;
  plan.labels[workspaceUsbGrantLabel] = usbApprovalReceipt(profile);
}

export async function requireWorkspaceUsbSystem(labels: Record<string, string>, resourceControl: boolean): Promise<boolean> {
  if (!hasWorkspaceUsbGrant(labels)) return false;
  if (!resourceControl || await readTextIfExists(workspaceUsbCatalogue) === undefined) throw new KintsugiCoreError("workspace_usb_unavailable", "This workspace’s USB grant needs a newer Kintsugi System. Its files have not been changed.");
  return true;
}
