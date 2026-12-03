import { Type, type Static, type TSchema } from "typebox";
import { workspaceResourceDefaultsResourceVersion, workspaceSwapResourceVersion } from "./system-version.ts";
import { workspaceDiskSizeSchema } from "./workspace-disk.ts";

export const workspaceResourceLimitsSchema = Type.Object({
  memory: Type.Integer({ minimum: 6 * 1024 ** 2, maximum: 1024 ** 4 }),
  memorySwap: Type.Integer({ minimum: 0, maximum: 2 * 1024 ** 4 }),
  cpus: Type.Number({ minimum: 0.01, maximum: 1024 }),
  pids: Type.Integer({ minimum: 1, maximum: 1048576 }),
}, { additionalProperties: false });
export type WorkspaceResourceLimits = Static<typeof workspaceResourceLimitsSchema>;
export const workspaceResourceChangeSchema = Type.Object({
  memory: Type.Integer({ minimum: 6 * 1024 ** 2, maximum: 1024 ** 4 }),
  additionalSwap: Type.Integer({ minimum: 0, maximum: 1024 ** 4 }),
  cpus: Type.Number({ minimum: 0.01, maximum: 1024 }),
  pids: Type.Optional(Type.Integer({ minimum: 128, maximum: 1048576 })),
  acknowledgeMemoryReduction: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
export type WorkspaceResourceChange = Static<typeof workspaceResourceChangeSchema>;
export const workspaceDockerEnableSchema = Type.Object({
  containerId: Type.String({ pattern: "^[0-9a-f]{64}$" }),
  confirm: Type.Literal("enable-docker-support"),
}, { additionalProperties: false });
export const workspaceDockerDisableSchema = Type.Object({
  containerId: Type.String({ pattern: "^[0-9a-f]{64}$" }),
  confirm: Type.Literal("disable-docker-support"),
}, { additionalProperties: false });
export const workspaceDockerChangeSchema = Type.Union([workspaceDockerEnableSchema, workspaceDockerDisableSchema]);
export type WorkspaceDockerEnable = Static<typeof workspaceDockerEnableSchema>;
export type WorkspaceDockerDisable = Static<typeof workspaceDockerDisableSchema>;
export type WorkspaceDockerChange = Static<typeof workspaceDockerChangeSchema>;
const defaultMemory = Type.Integer({ minimum: 6 * 1024 ** 2, maximum: 1024 ** 4 });
const defaultCpus = Type.Number({ minimum: 0.01, maximum: 1024 });
const defaultAdditionalSwap = Type.Integer({ minimum: 0, maximum: 1024 ** 4 });
const defaultPids = Type.Integer({ minimum: 128, maximum: 1048576 });
const nullable = <T extends TSchema>(schema: T) => Type.Optional(Type.Union([schema, Type.Null()]));
export const workspaceMemoryPolicyChangeSchema = Type.Object({
  maximumMemory: Type.Optional(defaultMemory),
  defaultMemory: nullable(defaultMemory),
  defaultCpus: nullable(defaultCpus),
  defaultAdditionalSwap: nullable(defaultAdditionalSwap),
  defaultDiskGiB: nullable(workspaceDiskSizeSchema),
  defaultPids: nullable(defaultPids),
}, { additionalProperties: false });
export const maximumSharedSwap = 1024 ** 4;
const sharedSwap = Type.Integer({ minimum: 0, maximum: maximumSharedSwap, multipleOf: 1024 ** 2 });
export const workspaceSharedSwapChangeSchema = Type.Object({ sharedSwap: Type.Union([sharedSwap, Type.Null()]) }, { additionalProperties: false });
export type WorkspaceSharedSwapChange = Static<typeof workspaceSharedSwapChangeSchema>;

export const workspaceMemoryPolicySchema = Type.Union([
  Type.Object({ version: Type.Literal(2), maximumMemory: defaultMemory }, { additionalProperties: false }),
  Type.Object({ version: Type.Literal(3), maximumMemory: defaultMemory, defaultPids }, { additionalProperties: false }),
  Type.Object({ version: Type.Literal(workspaceSwapResourceVersion), maximumMemory: Type.Optional(defaultMemory), defaultPids: Type.Optional(defaultPids), sharedSwap }, { additionalProperties: false }),
  Type.Object({ version: Type.Literal(workspaceResourceDefaultsResourceVersion), maximumMemory: Type.Optional(defaultMemory), defaultPids: Type.Optional(defaultPids), sharedSwap: Type.Optional(sharedSwap), defaultMemory: Type.Optional(defaultMemory), defaultCpus: Type.Optional(defaultCpus), defaultAdditionalSwap: Type.Optional(defaultAdditionalSwap), defaultDiskGiB: Type.Optional(workspaceDiskSizeSchema) }, { additionalProperties: false }),
]);
export type WorkspaceMemoryPolicyChange = Static<typeof workspaceMemoryPolicyChangeSchema>;
export interface WorkspaceMemoryPolicySnapshot {
  maximumMemory: number;
  configuredMaximumMemory?: number;
  capacity: number;
  defaultMemory: number;
  configuredDefaultMemory?: number;
  defaultCpus?: number;
  configuredDefaultCpus?: number;
  cpuCapacity?: number;
  defaultAdditionalSwap?: number;
  configuredDefaultAdditionalSwap?: number;
  defaultDiskGiB?: number;
  configuredDefaultDiskGiB?: number;
  defaultPids?: number;
  configuredDefaultPids?: number;
  pidsCapacity?: number;
  sharedSwap?: { effective: number; maximum: number; automatic: number; configured?: number; unavailable?: true };
}
export interface WorkspaceResourceUsage {
  tasks?: number;
  memory?: number; memoryPeak?: number; swap?: number; cpuCores?: number;
  effectiveMemory?: number; effectiveAdditionalSwap?: number; effectiveCpus?: number; effectivePids?: number;
}
export interface WorkspaceResourceSnapshot {
  workspaceId: string; containerId: string; image: string;
  hardware?: { gpuProfile?: string; usbProfile?: string; usbDetached?: boolean };
  deviceEditing?: "available" | "privileged";
  dockerSupport?: "available" | "enabled";
  dockerSupportEditing?: "enable-only" | "toggle";
  containerChange?: { direction: "enable" | "disable"; pending: true; failure?: undefined } | { direction: "enable" | "disable"; pending: false; failure: string };
  state: { running: boolean; parked?: boolean; status: string; oomKilled: boolean; exitCode: number; restartCount: number; restartPolicy: string; finishedAt: string; startedAt: string };
  desired: WorkspaceResourceLimits;
  applied: WorkspaceResourceLimits;
  usage: WorkspaceResourceUsage;
  capacity: { hostMemory: number; hostAvailable: number; systemMemory: number; workspaceBudget: number; otherMemory: number; pidsBudget?: number; otherCpus?: number; swapSupported?: boolean; additionalSwapBudget: number; otherAdditionalSwap: number; cpus: number };
  lastExit?: { code: number; finishedAt: string; reason: string };
  oomKills: number; restartSource?: string; blockedAt?: number; failure?: string;
  inSync: boolean; pending: boolean;
  addresses: Array<{ network: string; ipv4: string; ipv6: string }>;
  publishedPorts: Array<{ containerPort: string; hostIp: string; hostPort: string }>;
  exposedPorts: string[];
  affinity: string;
}
