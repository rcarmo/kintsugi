import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export const workspaceGpuDirectory = "/data/supervisor/gpu";
export const workspaceGpuConfig = `${workspaceGpuDirectory}/profiles.json`;
export const workspaceGpuCdiDirectory = `${workspaceGpuDirectory}/cdi`;
export const workspaceGpuCdiRuntimeDirectory = "/run/kintsugi-system/gpu-cdi";
export const workspaceGpuCatalogue = "/run/kintsugi-host/gpu-profiles-v1.json";
export const workspaceGpuIdSchema = Type.String({ pattern: "^[a-z0-9][a-z0-9-]{0,31}$" });
const idAndName = { id: workspaceGpuIdSchema, label: Type.String({ minLength: 1, maxLength: 80 }) };
const deviceSchema = Type.String({ pattern: "^/dev/(?:dri/renderD[0-9]+|accel/accel[0-9]+|kfd|mali[0-9]+)$", maxLength: 80 });
const cdiSchema = Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9.-]*/[a-zA-Z0-9][a-zA-Z0-9_-]*=[a-zA-Z0-9][a-zA-Z0-9_.:-]*$", maxLength: 180 });
const directProfile = { ...idAndName, devices: Type.Array(deviceSchema, { minItems: 1, maxItems: 16, uniqueItems: true }), runtime: Type.Optional(Type.Literal("mali-r53p0")) };
const cdiProfile = Type.Object({ ...idAndName, cdi: cdiSchema }, { additionalProperties: false });
const configProfile = Type.Union([Type.Object(directProfile, { additionalProperties: false }), cdiProfile]);
const runtimeProfile = Type.Union([Type.Object({ ...directProfile, groups: Type.Array(Type.Integer({ minimum: 1, maximum: 2_147_483_647 }), { maxItems: 16, uniqueItems: true }) }, { additionalProperties: false }), cdiProfile]);
const profileConfig = Type.Object({ version: Type.Literal(1), profiles: Type.Array(configProfile, { maxItems: 32 }) }, { additionalProperties: false });
const profileCatalogue = Type.Object({ version: Type.Literal(1), profiles: Type.Array(runtimeProfile, { maxItems: 32 }) }, { additionalProperties: false });
export type WorkspaceGpuConfig = Static<typeof profileConfig>;
export type WorkspaceGpuProfile = Static<typeof runtimeProfile>;

export function parseWorkspaceGpuConfig(text: string): WorkspaceGpuConfig {
  const value = JSON.parse(text);
  if (!Value.Check(profileConfig, value) || new Set(value.profiles.map(({ id }) => id)).size !== value.profiles.length) throw new Error("Invalid GPU profile configuration");
  return value;
}

export function parseWorkspaceGpuCatalogue(text: string): WorkspaceGpuProfile[] {
  const value = JSON.parse(text);
  if (!Value.Check(profileCatalogue, value) || new Set(value.profiles.map(({ id }) => id)).size !== value.profiles.length) throw new Error("Invalid System GPU catalogue");
  return value.profiles;
}

const sha256 = "b017114d2037dbc043b948c0fc5eefd5749f66adae77d6657fdd37597cec2978";
const library = "libmali.so.0.53.0";
const runtime = `${workspaceGpuDirectory}/mali-r53p0-${sha256.slice(0, 12)}`;
export const workspaceMaliGpu = {
  sha256,
  size: 63_633_184,
  device: "/dev/mali0",
  driverInput: `${workspaceGpuDirectory}/${library}`,
  runtime,
  librarySource: `${runtime}/${library}`,
  libraryTarget: `/opt/kintsugi/gpu/${library}`,
  icdSource: `${runtime}/mali.json`,
  icdTarget: "/usr/share/vulkan/icd.d/kintsugi-mali.json",
} as const;
