import { Type, type Static } from "typebox";
import { workspaceGpuIdSchema } from "./workspace-gpu.ts";
import { workspaceUsbIdSchema } from "./workspace-usb.ts";

export const workspaceDeviceChangeSchema = Type.Object({
  gpu: Type.Optional(Type.Union([workspaceGpuIdSchema, Type.Null()])),
  usb: Type.Optional(Type.Union([workspaceUsbIdSchema, Type.Null()])),
}, { additionalProperties: false, minProperties: 1 });
export type WorkspaceDeviceChange = Static<typeof workspaceDeviceChangeSchema>;
export const workspaceDeviceCandidatePrefix = "kintsugi-device-candidate-";
export const workspaceDeviceBackupPrefix = "kintsugi-device-backup-";
export const workspaceDeviceVolumesLabel = "com.kintsugi.device-anonymous-volumes";
export const workspaceDeviceSnapshotLabel = "com.kintsugi.device-snapshot";
export const workspaceBaseImageLabel = "com.kintsugi.workspace-base-image";
export const workspaceGpuCdiLabel = "com.kintsugi.gpu-cdi";
export const workspaceGpuLabel = "com.kintsugi.gpu";
export const workspaceDeviceAuthorizationLabel = "com.kintsugi.usb-authorization";
export const workspaceDeviceSnapshotPattern = /^kintsugi-device-snapshot:[a-f0-9]{32}$/;

export const workspaceDeviceChangeMarkers = "/run/kintsugi-host/device-changes";

/** Only Docker-generated anonymous volume names can be retired with the workspace. */
export const workspaceDeviceVolumeNames = (value?: string) => (value ?? "").split(",").filter(name => /^[0-9a-f]{64}$/.test(name));
