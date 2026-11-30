import { workspaceUsbCdiKind } from "../../../packages/shared/src/workspace-usb.ts";
import { createHash } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { parseWorkspaceGpuConfig, workspaceGpuCatalogue, workspaceGpuCdiDirectory, workspaceGpuCdiRuntimeDirectory, workspaceGpuConfig, workspaceMaliGpu as mali, type WorkspaceGpuConfig, type WorkspaceGpuProfile } from "../../../packages/shared/src/workspace-gpu.ts";
import { readTextIfExists } from "../../../packages/core/src/fs.ts";

type DeviceStat = { isCharacterDevice(): boolean; mode: number; rdev: number; gid: number };
const deviceNumbers = (rdev: number) => `${((rdev >>> 8) & 0xfff)}:${(rdev & 0xff) + ((rdev >>> 12) & 0xfffff00)}`;

export function gpuDeviceGroup(device: DeviceStat): number | undefined {
  if (!device.isCharacterDevice()) throw new Error("Not a character device");
  if ((device.mode & 0o006) === 0o006) return undefined;
  if ((device.mode & 0o060) === 0o060 && device.gid > 0) return device.gid;
  throw new Error("Not readable and writable by a non-root user or group");
}

async function inspectGpuDevice(path: string): Promise<number | undefined> {
  const device = await lstat(path);
  const group = gpuDeviceGroup(device);
  const kernelName = (await readFile(`/sys/dev/char/${deviceNumbers(device.rdev)}/uevent`, "utf8")).split("\n").find(line => line.startsWith("DEVNAME="))?.slice(8);
  // Some proprietary drivers register their nodes via userspace (e.g. nvidia-caps).
  // They should use a trusted CDI specification if the kernel doesn't describe the node.
  if (kernelName !== path.slice(5)) throw new Error("Device does not match its kernel registration; use a CDI profile for userspace-managed nodes");
  return group;
}

export function supportedMaliRuntime(architecture: string, gpuInfo: string | undefined, driverVersion: string | undefined): boolean {
  return architecture === "arm64" && gpuInfo?.startsWith("Mali-G720-Immortalis ") === true && driverVersion?.trim() === "r53p0-00eac0 (UK version 1.36)";
}

async function publishFile(path: string, content: string | Uint8Array): Promise<void> {
  const temporary = `${path}.next`;
  await writeFile(temporary, content, { mode: 0o644 });
  await rename(temporary, path);
}

async function stageMaliRuntime(): Promise<void> {
  const gpuInfo = await readTextIfExists("/sys/class/misc/mali0/device/gpuinfo");
  const driverVersion = await readTextIfExists("/sys/module/mali_kbase/version");
  if (!supportedMaliRuntime(process.arch, gpuInfo, driverVersion)) throw new Error("Mali r53p0 needs the matching G720 Kbase driver");
  const input = await lstat(mali.driverInput);
  if (!input.isFile() || input.size !== mali.size) throw new Error("The Mali driver is not the approved r53p0 binary");
  const bytes = await readFile(mali.driverInput);
  if (createHash("sha256").update(bytes).digest("hex") !== mali.sha256) throw new Error("Mali r53p0 driver checksum mismatch");
  await mkdir(mali.runtime, { recursive: true, mode: 0o755 });
  const staged = await lstat(mali.librarySource, { throwIfNoEntry: false });
  if (!staged?.isFile() || staged.size !== mali.size || !bytes.equals(await readFile(mali.librarySource))) await publishFile(mali.librarySource, bytes);
  await publishFile(mali.icdSource, JSON.stringify({ file_format_version: "1.0.0", ICD: { library_path: mali.libraryTarget, api_version: "1.3.296" } }));
}

const cdiSpec = Type.Object({ kind: Type.String(), devices: Type.Array(Type.Object({ name: Type.String() })) });

export function cdiDeviceNames(text: string, format: "json" | "yaml"): string[] {
  const spec = format === "json" ? JSON.parse(text) : Bun.YAML.parse(text);
  if (!Value.Check(cdiSpec, spec) || spec.kind === workspaceUsbCdiKind) return [];
  return spec.devices.map(({ name }) => `${spec.kind}=${name}`);
}

export async function stageGpuCdiSpecs(inputDirectory: string = workspaceGpuCdiDirectory, stagedDirectory: string = workspaceGpuCdiRuntimeDirectory): Promise<Set<string>> {
  await mkdir(stagedDirectory, { recursive: true });
  const entries = await readdir(inputDirectory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  const names = new Set<string>();
  for (const file of entries) {
    if (!file.isFile() || !/\.(?:json|ya?ml)$/.test(file.name)) continue;
    const text = await readFile(join(inputDirectory, file.name), "utf8");
    const devices = cdiDeviceNames(text, file.name.endsWith(".json") ? "json" : "yaml");
    if (!devices.length) continue;
    await publishFile(join(stagedDirectory, file.name), text);
    for (const name of devices) names.add(name);
  }
  return names;
}

export async function resolveGpuProfiles(config: WorkspaceGpuConfig, checks: {
  inspect: typeof inspectGpuDevice;
  stageMali: typeof stageMaliRuntime;
  hasCdi: (name: string) => Promise<boolean>;
  unavailable: (id: string, message: string) => void;
}): Promise<WorkspaceGpuProfile[]> {
  const available: WorkspaceGpuProfile[] = [];
  for (const profile of config.profiles) {
    try {
      if ("cdi" in profile) {
        if (!await checks.hasCdi(profile.cdi)) throw new Error(`Missing CDI device ${profile.cdi}`);
        available.push(profile);
        continue;
      }
      const groups = new Set<number>();
      for (const path of profile.devices) {
        const gid = await checks.inspect(path);
        if (gid !== undefined) groups.add(gid);
      }
      if (profile.runtime === "mali-r53p0") {
        if (profile.devices.length !== 1 || profile.devices[0] !== mali.device) throw new Error("Mali r53p0 maps only /dev/mali0");
        await checks.stageMali();
      }
      available.push({ ...profile, groups: [...groups] });
    } catch (error) {
      checks.unavailable(profile.id, String(error));
    }
  }
  return available;
}

/** Publish only the ready, operator-configured profiles in the System-to-App mount. */
export async function prepareWorkspaceGpu(log: (message: string) => void): Promise<number> {
  await rm(workspaceGpuCatalogue, { force: true });
  await rm(workspaceGpuCdiRuntimeDirectory, { force: true, recursive: true });
  const text = await readTextIfExists(workspaceGpuConfig);
  if (text === undefined) return 0;
  const config = parseWorkspaceGpuConfig(text);
  let cdi: Promise<Set<string>> | undefined;
  let maliRuntime: Promise<void> | undefined;
  const profiles = await resolveGpuProfiles(config, {
    inspect: inspectGpuDevice,
    stageMali: () => maliRuntime ??= stageMaliRuntime(),
    hasCdi: async name => (await (cdi ??= stageGpuCdiSpecs())).has(name),
    unavailable: (id, message) => log(`Workspace GPU profile ${id} unavailable: ${message}`),
  });
  await publishFile(workspaceGpuCatalogue, JSON.stringify({ version: 1, profiles }));
  return profiles.length;
}
