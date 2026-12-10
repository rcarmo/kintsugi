import { Type } from "typebox";

export const workspaceDiskRoot = "/data/workspace-disks";
export const workspaceDiskImageDirectory = "workspace-disks";
export const workspaceDiskImageSuffix = ".ext4";
export const defaultWorkspaceDiskGiB = 8;
export const workspaceDiskIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
export const workspaceDiskSizeSchema = Type.Integer({ minimum: 1, maximum: 1024 });
export const MiB = 1024 ** 2;
export const GiB = 1024 ** 3;
export const MiBPerGiB = GiB / MiB;
export const minimumWorkspaceDiskMiB = MiBPerGiB;
export const maximumWorkspaceDiskMiB = 1024 * MiBPerGiB;
export const workspaceDiskSizeMiBSchema = Type.Integer({ minimum: minimumWorkspaceDiskMiB, maximum: maximumWorkspaceDiskMiB });

export interface WorkspaceDiskSnapshot {
  /** Absent on Systems that resize only in whole GiB. */
  resizeStepMiB?: 1;
  limitGiB: number;
  requestedLimitGiB?: number;
  /** Capacity at the end of the image that ext4 could not use after a successful resize. */
  unusedTailBytes?: number;
  usedBytes: number;
  availableBytes: number;
}
