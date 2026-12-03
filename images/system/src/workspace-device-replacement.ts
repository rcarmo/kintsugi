import { mkdir, mkdtemp, open, readdir, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, join, posix } from "node:path";
import { tmpdir } from "node:os";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { JsonObject } from "../../../packages/core/src/json.ts";
import { isJsonObject } from "../../../packages/core/src/json-request.ts";
import { readTextIfExists, writeJsonAtomic } from "../../../packages/core/src/fs.ts";
import { workspaceBaseImageLabel, workspaceDeviceAuthorizationLabel, workspaceDeviceBackupPrefix, workspaceDeviceCandidatePrefix, workspaceDeviceChangeMarkers, workspaceDeviceSnapshotLabel, workspaceDeviceSnapshotPattern, workspaceDeviceVolumeNames, workspaceDeviceVolumesLabel, workspaceGpuCdiLabel, workspaceGpuLabel, type WorkspaceDeviceChange } from "../../../packages/shared/src/workspace-devices.ts";
import { workspaceMaliGpu as mali } from "../../../packages/shared/src/workspace-gpu.ts";
import { usbApprovalReceipt, usbCdiDevice, workspaceUsbGrantLabel, workspaceUsbLabel } from "../../../packages/shared/src/workspace-usb.ts";
import { requireWorkspaceGpuProfile, workspaceGpuGroupsScript, workspaceGpuProfiles } from "../../../packages/workspace/src/gpu.ts";
import { requireWorkspaceUsbProfile, workspaceUsbProfiles } from "../../../packages/workspace/src/usb.ts";
import { command } from "./process.ts";

const driverSchema = Type.Object({ Driver: Type.String() });
const importMessageSchema = Type.Object({ error: Type.Optional(Type.String()) });
const snapshotTimeout = 600_000;
const dockerSnapshotTimeout = 900_000;
const workspaceInitSha256 = "e8a417350ec633a6c00f294b52ac33f05add9f4a82e91c7a2dbf8fafdac642b3";
const ordinaryMaskedPaths = ["/proc/acpi", "/proc/asound", "/proc/interrupts", "/proc/kcore", "/proc/keys", "/proc/latency_stats", "/proc/sched_debug", "/proc/scsi", "/proc/timer_list", "/proc/timer_stats", "/sys/devices/virtual/powercap", "/sys/firmware"];
const ordinaryReadonlyPaths = ["/proc/bus", "/proc/fs", "/proc/irq", "/proc/sys", "/proc/sysrq-trigger"];
function canonicalDockerDestination(value: string): string | undefined {
  if (!value.startsWith("/")) return;
  const normalized = posix.normalize(value);
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}
const idSchema = Type.String({ pattern: "^[0-9a-f]{64}$" });
const pathStatSchema = Type.Object({ name: Type.String(), mode: Type.Integer({ minimum: 0, maximum: 0xffff_ffff }), linkTarget: Type.Optional(Type.String()) });
const goModeDir = 1 << 31;
const goModeSymlink = 1 << 27;
const goModeDevice = 1 << 26;
const goModeNamedPipe = 1 << 25;
const goModeSocket = 1 << 24;
const goModeCharDevice = 1 << 21;
const goModeIrregular = 1 << 19;
const goModeType = goModeDir | goModeSymlink | goModeDevice | goModeNamedPipe | goModeSocket | goModeCharDevice | goModeIrregular;
export function dockerArchivePathKind(mode: number): "directory" | "regular" | "symlink" | "other" {
  const bits = mode >>> 0;
  if (bits & goModeSymlink) return "symlink";
  if (bits & goModeDir) return "directory";
  return bits & goModeType ? "other" : "regular";
}

function statHasLinkTarget(linkTarget: string | undefined): boolean {
  return linkTarget !== undefined && linkTarget !== "";
}

export function dockerMaskPathIsSafe(stat: Static<typeof pathStatSchema>): boolean {
  return dockerArchivePathKind(stat.mode) === "symlink" && stat.linkTarget === "/dev/null";
}
const workspaceIdSchema = Type.String({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9_.-]*$" });
// No target means the replacement is still preparing and must be rolled back.
// A target means it is committing and must be rolled forward. Keep this journal
// shape compatible with older System images so interrupted work can recover after downgrade.
const journalSchema = Type.Object({ source: idSchema, target: Type.Optional(idSchema), nonce: Type.String({ pattern: "^[a-f0-9]{32}$" }), previousSnapshot: Type.Optional(Type.String()) }, { additionalProperties: false });
type Journal = Static<typeof journalSchema>;
const containerSchema = Type.Object({
  Id: idSchema, Name: Type.String(), Image: Type.String(),
  Config: Type.Object({ Labels: Type.Record(Type.String(), Type.String()), Entrypoint: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()])), Cmd: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()])) }),
  State: Type.Object({ Running: Type.Boolean(), Paused: Type.Boolean(), Restarting: Type.Boolean() }),
  HostConfig: Type.Object({ Privileged: Type.Boolean(), SecurityOpt: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()])), MaskedPaths: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()])), ReadonlyPaths: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()])), CapAdd: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()])), CapDrop: Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()])), CgroupnsMode: Type.Optional(Type.String()), PidMode: Type.Optional(Type.String()), IpcMode: Type.Optional(Type.String()), UTSMode: Type.Optional(Type.String()), UsernsMode: Type.Optional(Type.String()), NetworkMode: Type.Optional(Type.String()), Runtime: Type.Optional(Type.String()), IpcMode: Type.Optional(Type.String()), NetworkMode: Type.Optional(Type.String()), PidMode: Type.Optional(Type.String()), UTSMode: Type.Optional(Type.String()), UsernsMode: Type.Optional(Type.String()), Tmpfs: Type.Optional(Type.Union([Type.Record(Type.String(), Type.String()), Type.Null()])) }),
  Mounts: Type.Array(Type.Object({ Type: Type.String(), Name: Type.Optional(Type.String()), Source: Type.Optional(Type.String()), Destination: Type.String(), RW: Type.Boolean() })),
  NetworkSettings: Type.Object({ Networks: Type.Record(Type.String(), Type.Object({})) }),
});
type Container = Static<typeof containerSchema>;
const ownerLabel = "com.kintsugi.workspace-id";
const typeLabel = "com.kintsugi.type";
const candidateLabel = "com.kintsugi.device-replacement";
const snapshotKindLabel = "com.kintsugi.workspace-image.kind=workspace-device-snapshot";
const stateDir = "/data/supervisor/device-replacements";
const owned = (c: Container, id: string) => c.Config.Labels[typeLabel] === "workspace" && c.Config.Labels[ownerLabel] === id;
const stopped = (c: Container) => !c.State.Running && !c.State.Paused && !c.State.Restarting;
const objectList = (value: JsonObject[string]) => Array.isArray(value) ? value.filter(isJsonObject).map(entry => ({ ...entry })) : [];
function configObject(value: Container["Config"] | Container["HostConfig"] | Container["NetworkSettings"]["Networks"][string]): JsonObject {
  if (!isJsonObject(value)) throw new Error("Docker returned an invalid container configuration");
  return value;
}

type Profiles = { gpu: Awaited<ReturnType<typeof workspaceGpuProfiles>>; usb: Awaited<ReturnType<typeof workspaceUsbProfiles>> };
type WorkspaceReplacement = { kind: "devices"; change: WorkspaceDeviceChange } | { kind: "docker"; enabled: boolean };

export function dockerMigrationEntrypointScript(marker: string): string {
  return `#!/bin/sh
set -eu
units=/etc/systemd/system
migrated=${marker}
if [ -e "$migrated" ] || [ -L "$migrated" ]; then
  if [ ! -f "$migrated" ] || [ "$(cat "$migrated")" != completed ]; then echo "Conflicting Docker migration marker; workspace was not changed" >&2; exit 1; fi
else
  for unit in docker.socket docker.service containerd.service; do
    path="$units/$unit"
    if [ -L "$path" ] && [ "$(readlink "$path")" = /dev/null ]; then rm -f "$path"; fi
  done
  printf 'completed\n' > "$migrated"
fi
exec /usr/local/bin/kintsugi-workspace-init "$@"
`;
}

export function replacementConfiguration(container: Container, id: string, change: WorkspaceDeviceChange, profiles: Profiles, nonce: string, image: string) {
  return configureReplacement(container, id, { kind: "devices", change }, profiles, nonce, image);
}

export function dockerReplacementConfiguration(container: Container, id: string, nonce: string, image: string) {
  return configureReplacement(container, id, { kind: "docker", enabled: true }, { gpu: [], usb: [] }, nonce, image);
}

export function dockerDisableReplacementConfiguration(container: Container, id: string, nonce: string, image: string) {
  return configureReplacement(container, id, { kind: "docker", enabled: false }, { gpu: [], usb: [] }, nonce, image);
}

function configureReplacement(container: Container, id: string, replacement: WorkspaceReplacement, profiles: Profiles, nonce: string, image: string) {
  const containerConfig = { ...configObject(container.Config) };
  const labels = { ...container.Config.Labels };
  const host = { ...configObject(container.HostConfig) };
  let devices = objectList(host.Devices);
  let requests = objectList(host.DeviceRequests);
  let mounts = objectList(host.Mounts);
  const binds = Array.isArray(host.Binds) ? [...host.Binds] : [];
  const anonymousVolumes = new Set(workspaceDeviceVolumeNames(labels[workspaceDeviceVolumesLabel]));
  const usbDevice = usbCdiDevice(id);
  let groups: number[] | undefined;
  if (replacement.kind === "docker") {
    const requests = objectList(host.DeviceRequests);
    const hasGrant = [workspaceGpuLabel, workspaceGpuCdiLabel, workspaceUsbLabel, workspaceUsbGrantLabel].some(label => labels[label] !== undefined)
      || requests.length > 0
      || objectList(host.Devices).length > 0;
    if (hasGrant) throw new Error("Remove limited GPU and USB grants before changing Docker support");
    const migrationPaths = ["/usr/local/bin/kintsugi-workspace-init", "/etc/kintsugi/docker-support", `/etc/kintsugi/.kintsugi-docker-migration-${nonce}`, `/usr/local/bin/.kintsugi-enable-docker-${nonce}`, "/etc/systemd/system/docker.socket", "/etc/systemd/system/docker.service", "/etc/systemd/system/containerd.service"];
    const startup = "/usr/local/bin/kintsugi-workspace-init";
    const convertedStartup = `/usr/local/bin/.kintsugi-enable-docker-${nonce}`;
    const entrypoint = containerConfig.Entrypoint;
    const command = containerConfig.Cmd;
    const standardStartup = Array.isArray(entrypoint) && entrypoint.length === 1 && entrypoint[0] === startup
      && Array.isArray(command) && command.length === 1 && command[0] === startup;
    const convertedMatch = Array.isArray(entrypoint) && entrypoint.length === 1
      && /^\/usr\/local\/bin\/\.kintsugi-enable-docker-[a-f0-9]{32}$/.test(String(entrypoint[0]))
      && Array.isArray(command) && command.length === 0;
    if (!replacement.enabled && convertedMatch && Array.isArray(entrypoint)) migrationPaths.push(String(entrypoint[0]));
    const mountedDestinations = [...container.Mounts.map(({ Destination }) => Destination), ...(isJsonObject(host.Tmpfs) ? Object.keys(host.Tmpfs) : [])];
    if (mountedDestinations.some(raw => {
      const mounted = canonicalDockerDestination(raw);
      if (!mounted) throw new Error(`Invalid workspace mount destination: ${raw}`);
      return migrationPaths.some(rawPath => {
        const path = canonicalDockerDestination(rawPath)!;
        return mounted === "/" || path === mounted || path.startsWith(`${mounted}/`);
      });
    })) throw new Error("A workspace mount overlaps the Docker support transition files");
    if (replacement.enabled) {
      if (container.HostConfig.Privileged) throw new Error("Docker support is already enabled");
      if (!standardStartup) throw new Error("This workspace uses an unsupported startup command; Docker support was not changed");
      containerConfig.Entrypoint = [convertedStartup];
      containerConfig.Cmd = [];
      host.Privileged = true;
      if (Array.isArray(host.SecurityOpt)) host.SecurityOpt = host.SecurityOpt.filter(value => value !== "writable-cgroups=true");
    } else {
      if (!container.HostConfig.Privileged) throw new Error("Docker support is already disabled");
      if (!standardStartup && !convertedMatch) throw new Error("This workspace uses an unsupported startup command; Docker support was not changed");
      const security = host.SecurityOpt === undefined || host.SecurityOpt === null ? [] : host.SecurityOpt;
      if (!Value.Check(Type.Array(Type.String()), security) || security.some(value => value !== "writable-cgroups=true" && value !== "label=disable")) throw new Error("This workspace has unsupported privilege-bearing security options");
      for (const [name, value] of [["capability", host.CapAdd], ["group", host.GroupAdd], ["device cgroup rule", host.DeviceCgroupRules]] as const) {
        if (value !== undefined && value !== null && (!Value.Check(Type.Array(Type.String()), value) || value.length)) throw new Error(`This workspace has explicit ${name} settings that cannot be safely downgraded`);
      }
      if (host.Sysctls !== undefined && host.Sysctls !== null && (!isJsonObject(host.Sysctls) || Object.keys(host.Sysctls).length)) throw new Error("This workspace has explicit sysctls that cannot be safely downgraded");
      if (String(host.PidMode ?? "") !== "" || String(host.UTSMode ?? "") !== "" || String(host.UsernsMode ?? "") !== "") throw new Error("This workspace shares a process, UTS or user namespace and cannot be safely downgraded");
      if (String(host.IpcMode ?? "private") !== "private") throw new Error("This workspace uses a shared IPC namespace and cannot be safely downgraded");
      if (String(host.CgroupnsMode ?? "") !== "private") throw new Error("This workspace uses a non-private cgroup namespace and cannot be safely downgraded");
      if (String(host.Runtime ?? "") !== "runc") throw new Error("This workspace uses an unsupported container runtime and cannot be safely downgraded");
      if (String(host.NetworkMode ?? "") !== `kintsugi-workspace-${id}`) throw new Error("This workspace does not use its dedicated Kintsugi network");
      for (const mount of container.Mounts) {
        if (mount.Type !== "bind") continue;
        if (mount.Source === undefined || !mount.Source.startsWith("/data/")) throw new Error(`This workspace has an unsupported host bind: ${mount.Destination}`);
        const target = mount.Destination;
        const supported = target === "/data" || target === "/persistent" || target === "/work" || target === "/kintsugi/session-share"
          || target === "/home/agent" || target.startsWith("/home/agent/")
          || target === "/opt/kintsugi/bin" || target === "/opt/kintsugi/docs"
          || target.startsWith("/opt/kintsugi/gpu/") || target.startsWith("/usr/share/vulkan/icd.d/")
          || target === "/run/kintsugi-helper" || target === "/run/kintsugi-mitm-ca.crt" || target === "/run/kintsugi-parent" || target === "/run/kintsugi-ssh-agent"
          || target === "/data/erofs-cache";
        if (!supported) throw new Error(`This workspace has an unsupported host bind destination: ${target}`);
      }
      containerConfig.Entrypoint = [startup];
      containerConfig.Cmd = [startup];
      host.Privileged = false;
      host.SecurityOpt = ["writable-cgroups=true"];
      delete host.MaskedPaths;
      delete host.ReadonlyPaths;
    }
  }
  const change: WorkspaceDeviceChange = replacement.kind === "devices" ? replacement.change : {};
  const hadGpu = labels[workspaceGpuLabel] !== undefined;
  const isDirectGpu = (device: JsonObject) => /^\/dev\/(dri\/renderD\d+|accel\/accel\d+|mali\d+|kfd)$/.test(String(device.PathInContainer));
  const removeCdi = (id: string) => {
    requests = requests.flatMap(request => {
      if (request.Driver !== "cdi" || !Array.isArray(request.DeviceIDs) || !request.DeviceIDs.includes(id)) return [request];
      const remaining = request.DeviceIDs.filter(value => value !== id);
      return remaining.length ? [{ ...request, DeviceIDs: remaining }] : [];
    });
  };
  if (change.gpu !== undefined) {
    if (hadGpu) {
      const knownGpu = labels[workspaceGpuCdiLabel];
      if (knownGpu !== undefined) removeCdi(knownGpu);
      else if (devices.some(isDirectGpu)) devices = devices.filter(device => !isDirectGpu(device));
      else {
        // Older Kintsugi stored one GPU CDI ID without an identifying label.
        const candidates = new Set(requests.flatMap(request => request.Driver === "cdi" && Array.isArray(request.DeviceIDs) ? request.DeviceIDs.filter(id => id !== usbDevice) : []));
        if (candidates.size > 1) throw new Error("Cannot distinguish the previous GPU grant from other CDI devices");
        else if (candidates.size === 1) {
          const parsed = Value.Parse(Type.String(), candidates.values().next().value);
          removeCdi(parsed);
        }
      }
      mounts = mounts.filter(mount => mount.Target !== mali.libraryTarget && mount.Target !== mali.icdTarget);
    }
    delete labels[workspaceGpuLabel];
    delete labels[workspaceGpuCdiLabel];
    groups = [];
    if (change.gpu !== null) {
      const profile = requireWorkspaceGpuProfile(profiles.gpu, change.gpu, false);
      labels[workspaceGpuLabel] = profile.id;
      if ("cdi" in profile) {
        requests.push({ Driver: "cdi", DeviceIDs: [profile.cdi] });
        labels[workspaceGpuCdiLabel] = profile.cdi;
      } else {
        for (const path of profile.devices) devices.push({ PathOnHost: path, PathInContainer: path, CgroupPermissions: "rw" });
        groups = profile.groups;
        if (profile.runtime === "mali-r53p0") mounts.push(
          { Type: "bind", Source: mali.librarySource, Target: mali.libraryTarget, ReadOnly: true },
          { Type: "bind", Source: mali.icdSource, Target: mali.icdTarget, ReadOnly: true },
        );
      }
    }
  }
  if (change.usb !== undefined) {
    removeCdi(usbDevice);
    delete labels[workspaceUsbLabel];
    delete labels[workspaceUsbGrantLabel];
    // A new approval must not inherit a detached decision from a previous grant.
    labels[workspaceDeviceAuthorizationLabel] = nonce;
    if (change.usb !== null) {
      const profile = requireWorkspaceUsbProfile(profiles.usb, change.usb, false);
      requests.push({ Driver: "cdi", DeviceIDs: [usbDevice] });
      labels[workspaceUsbLabel] = profile.id;
      labels[workspaceUsbGrantLabel] = usbApprovalReceipt(profile);
    }
  }
  // Inspect resolves anonymous volumes. Bind to the same volume names so the
  // replacement cannot silently get a fresh empty volume at the same destination.
  for (const volume of container.Mounts.filter(mount => mount.Type === "volume")) {
    if (!volume.Name) throw new Error("Could not find the original workspace volume");
    const previous = mounts.find(mount => mount.Target === volume.Destination);
    if (previous) {
      if (!previous.Source) anonymousVolumes.add(volume.Name);
      if (previous.Type !== "volume") throw new Error("Workspace volume conflicts with a new device mount");
      previous.Source = volume.Name;
      const volumeOptions = isJsonObject(previous.VolumeOptions) ? previous.VolumeOptions : {};
      previous.VolumeOptions = { ...volumeOptions, NoCopy: true };
    } else if (!binds.some(bind => String(bind).split(":")[1] === volume.Destination)) {
      const implicit = binds.indexOf(volume.Destination);
      if (implicit >= 0) binds.splice(implicit, 1);
      anonymousVolumes.add(volume.Name);
      mounts.push({ Type: "volume", Source: volume.Name, Target: volume.Destination, ReadOnly: !volume.RW, VolumeOptions: { NoCopy: true } });
    }
  }
  if (groups !== undefined && container.Mounts.some(({ Destination: mounted }) =>
    ["/etc/kintsugi/device-groups.sh", "/etc/kintsugi/gpu-memberships", "/etc/systemd/system/kintsugi-tmux.service.d/90-workspace-devices.conf"].some(path =>
      mounted === "/" || path === mounted || path.startsWith(`${mounted}/`)))) throw new Error("A workspace mount overlaps the GPU group configuration");
  if (anonymousVolumes.size) labels[workspaceDeviceVolumesLabel] = [...anonymousVolumes].join(",");
  const endpoints: JsonObject = {};
  for (const [network, endpoint] of Object.entries(container.NetworkSettings.Networks)) {
    const original = configObject(endpoint);
    const config: JsonObject = {};
    for (const key of ["IPAMConfig", "Links", "Aliases", "DriverOpts", "GwPriority"]) if (original[key] !== undefined) config[key] = original[key];
    endpoints[network] = config;
  }
  labels[candidateLabel] = nonce;
  labels[workspaceBaseImageLabel] ??= container.Image;
  labels[workspaceDeviceSnapshotLabel] = `kintsugi-device-snapshot:${nonce}`;
  return { groups, body: {
    ...containerConfig, Image: image, Labels: labels,
    HostConfig: { ...host, Binds: binds, AutoRemove: false, RestartPolicy: { Name: "no" }, Mounts: mounts, Devices: devices, DeviceRequests: requests },
    NetworkingConfig: { EndpointsConfig: endpoints },
  } };
}

export function createWorkspaceDeviceReplacer(options: { directory?: string; markerDirectory?: string; socket?: string; log?: (message: string) => void; gpuProfiles?: typeof workspaceGpuProfiles; usbProfiles?: typeof workspaceUsbProfiles; copy?: (source: string, containerPath: string) => Promise<void>; readContainerFile?: (container: string, path: string) => Promise<string> } = {}) {
  const directory = options.directory ?? stateDir;
  const markers = options.markerDirectory ?? (options.directory ? join(options.directory, "markers") : workspaceDeviceChangeMarkers);
  const socket = options.socket ?? "/var/run/docker.sock";
  const copy = options.copy ?? ((source: string, containerPath: string) => command(["docker", "--host", `unix://${socket}`, "cp", source, containerPath]));
  const readContainerFile = options.readContainerFile ?? (async (container: string, path: string) => {
    const stat = await containerPathStat(container, path);
    if (!stat || dockerArchivePathKind(stat.mode) !== "regular" || statHasLinkTarget(stat.linkTarget) || (stat.mode & 0o111) === 0) throw new Error(`Refusing non-regular or non-executable Docker bootstrap file: ${path}`);
    const archive = await request("GET", `/containers/${container}/archive?${new URLSearchParams({ path })}`);
    if (!archive.ok || !archive.body) throw new Error(`Could not read Docker bootstrap file: ${path}`);
    const reader = archive.body!.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > 256 * 1024) {
          await reader.cancel(`Docker bootstrap archive exceeded 256 KiB: ${path}`);
          throw new Error(`Docker bootstrap archive is too large: ${path}`);
        }
        chunks.push(value);
      }
    } finally { reader.releaseLock(); }
    const bytes = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)));
    const requestedName = path.split("/").at(-1)!;
    let matchingRegular: string | undefined;
    for (let offset = 0; offset + 512 <= bytes.byteLength;) {
      const header = bytes.subarray(offset, offset + 512);
      if (header.every(value => value === 0)) break;
      const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "").replace(/^\.\//, "").split("/").at(-1);
      const type = header[156];
      const sizeText = header.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
      const size = Number.parseInt(sizeText || "0", 8);
      if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > bytes.byteLength) throw new Error(`Invalid Docker bootstrap archive: ${path}`);
      if (type === 0 || type === 48) {
        if (matchingRegular !== undefined || name !== requestedName) throw new Error(`Docker bootstrap archive contains unexpected regular files: ${path}`);
        const contents = bytes.subarray(offset + 512, offset + 512 + size);
        if (contents.byteLength > 128 * 1024) throw new Error(`Docker bootstrap file is too large: ${path}`);
        matchingRegular = contents.toString("utf8");
      } else if (type !== 120 && type !== 76) {
        throw new Error(`Docker bootstrap archive contains a non-regular entry: ${path}`);
      }
      offset += 512 + Math.ceil(size / 512) * 512;
    }
    if (matchingRegular === undefined) throw new Error(`Docker bootstrap archive did not contain the requested regular file: ${path}`);
    return matchingRegular;
  });
  const journalPath = (id: string) => join(directory, `${id}.json`);
  const markerPath = (id: string) => join(markers, `${id}.json`);
  const active = new Set<string>();
  async function sync(path: string) {
    const handle = await open(path, "r");
    try { await handle.sync(); } finally { await handle.close(); }
  }
  async function saveJournal(id: string, journal: Journal) {
    await writeJsonAtomic(journalPath(id), journal, { mode: 0o600 });
    await sync(journalPath(id));
    await sync(directory);
  }
  const names = (id: string, journal: Journal) => ({ canonical: `kintsugi-${id}`, candidate: `${workspaceDeviceCandidatePrefix}${journal.nonce}`, backup: `${workspaceDeviceBackupPrefix}${journal.nonce}`, snapshot: `kintsugi-device-snapshot:${journal.nonce}` });
  async function request(method: string, path: string, body?: JsonObject) {
    return fetch(`http://docker${path}`, { unix: socket, method, headers: body === undefined ? undefined : { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  }
  async function snapshotWorkspace(source: Container, snapshot: string, dropsLabels: boolean, timeout = snapshotTimeout) {
    const info = await request("GET", "/info");
    if (!info.ok) throw new Error(`Could not identify Docker storage (HTTP ${info.status})`);
    const { Driver } = Value.Parse(driverSchema, await info.json());
    if (Driver !== "erofs" && !dropsLabels) {
      await command(["docker", "--host", `unix://${socket}`, "commit", "--no-pause", "--change", `LABEL ${snapshotKindLabel}`, source.Id, snapshot], undefined, timeout);
      return;
    }
    // EROFS cannot commit this layer. Also, Docker merges committed image labels
    // back into the new container, reviving a removed grant. Export only the
    // filesystem in either case; the create request restores the desired config.
    const signal = AbortSignal.timeout(timeout);
    const exported = await fetch(`http://docker/containers/${source.Id}/export`, { unix: socket, signal });
    if (!exported.ok || !exported.body) throw new Error(`Could not export the parked workspace (HTTP ${exported.status})`);
    const [repo, tag] = snapshot.split(":");
    const query = new URLSearchParams({ fromSrc: "-", repo: repo!, tag: tag!, changes: `LABEL ${snapshotKindLabel}` });
    const imported = await fetch(`http://docker/images/create?${query}`, { unix: socket, method: "POST", body: exported.body, signal });
    if (!imported.ok) throw new Error(`Could not import the private workspace image (HTTP ${imported.status})`);
    // Docker reports failures from a streaming import as JSON under HTTP 200.
    for (const line of (await imported.text()).split("\n").filter(Boolean)) {
      const message = Value.Parse(importMessageSchema, JSON.parse(line));
      if (message.error) throw new Error(`Could not import the private workspace image: ${message.error.slice(0, 500)}`);
    }
  }
  async function containerPathStat(container: string, path: string) {
    const result = await request("HEAD", `/containers/${container}/archive?${new URLSearchParams({ path })}`);
    if (result.status === 404) return;
    if (!result.ok) throw new Error(`Could not inspect replacement destination ${path} (Docker HTTP ${result.status})`);
    const encoded = result.headers.get("X-Docker-Container-Path-Stat");
    if (!encoded) throw new Error(`Docker did not report replacement destination metadata for ${path}`);
    return Value.Parse(pathStatSchema, JSON.parse(Buffer.from(encoded, "base64").toString("utf8")));
  }
  async function requireSafeMountDestination(container: string, destination: string): Promise<void> {
    const canonical = canonicalDockerDestination(destination);
    if (!canonical) throw new Error(`Invalid workspace mount destination: ${destination}`);
    const parts = canonical.split("/").filter(Boolean);
    let prefix = "";
    for (const part of parts) {
      prefix += `/${part}`;
      const stat = await containerPathStat(container, prefix);
      if (!stat) throw new Error(`Workspace mount destination does not exist: ${destination}`);
      if (dockerArchivePathKind(stat.mode) === "symlink" || statHasLinkTarget(stat.linkTarget)) throw new Error(`Workspace mount destination contains a symlink: ${destination}`);
    }
  }
  async function requireSafeDockerDestinations(container: string, nonce: string, enabled = true) {
    const target = await inspect(container);
    if (!target) throw new Error("Replacement workspace disappeared before destination validation");
    const destinations = [...target.Mounts.map(mount => mount.Destination), ...(isJsonObject(target.HostConfig.Tmpfs) ? Object.keys(target.HostConfig.Tmpfs) : [])];
    for (const destination of destinations) await requireSafeMountDestination(container, destination);
    for (const path of ["/usr", "/usr/local", "/usr/local/bin", "/etc", "/etc/kintsugi", "/etc/systemd", "/etc/systemd/system"]) {
      const stat = await containerPathStat(container, path);
      if (!stat || stat.linkTarget || dockerArchivePathKind(stat.mode) !== "directory") throw new Error(`Unsafe replacement destination parent: ${path}`);
    }
    const support = await containerPathStat(container, "/etc/kintsugi/docker-support");
    if (!support || statHasLinkTarget(support.linkTarget) || dockerArchivePathKind(support.mode) !== "regular") throw new Error("Unsafe Docker support configuration destination");
    for (const path of [`/usr/local/bin/.kintsugi-enable-docker-${nonce}`, `/etc/kintsugi/.kintsugi-docker-migration-${nonce}`]) {
      if (await containerPathStat(container, path)) throw new Error(`Docker replacement destination already exists: ${path}`);
    }
    if (!enabled) for (const unit of ["docker.socket", "docker.service", "containerd.service"]) {
      const path = `/etc/systemd/system/${unit}`;
      const stat = await containerPathStat(container, path);
      if (!stat) continue;
      if (!dockerMaskPathIsSafe(stat)) throw new Error(`Cannot disable Docker while ${path} is a custom unit or non-mask symlink`);
    }
  }
  async function requireCopiedDockerDestinations(container: string, nonce: string): Promise<void> {
    for (const path of [
      `/usr/local/bin/.kintsugi-enable-docker-${nonce}`,
      "/etc/kintsugi/docker-support",
    ]) {
      const stat = await containerPathStat(container, path);
      if (!stat || statHasLinkTarget(stat.linkTarget) || dockerArchivePathKind(stat.mode) !== "regular") throw new Error(`Docker did not copy a regular replacement file to ${path}`);
    }
  }
  async function inspect(name: string): Promise<Container | undefined> {
    const result = await request("GET", `/containers/${encodeURIComponent(name)}/json`);
    if (result.status === 404) return;
    if (!result.ok) throw new Error(`Could not inspect workspace container (Docker HTTP ${result.status})`);
    const value = await result.json();
    if (!Value.Check(containerSchema, value)) throw new Error("Docker returned an invalid workspace container");
    return value;
  }
  async function operation(method: "POST" | "DELETE", path: string, action: string, body?: JsonObject) {
    const result = await request(method, path, body);
    if (!result.ok) {
      const error = await result.text();
      throw new Error(`Could not ${action}: ${error.slice(0, 500)}`);
    }
    return result;
  }
  const rename = (id: string, name: string) => operation("POST", `/containers/${id}/rename?name=${encodeURIComponent(name)}`, "rename the stopped workspace");
  const remove = (id: string) => operation("DELETE", `/containers/${id}?v=false`, "retire the old container without removing its volumes");
  async function cleanImage(reference: string | undefined) {
    if (reference === undefined || !workspaceDeviceSnapshotPattern.test(reference)) return;
    const result = await request("DELETE", `/images/${encodeURIComponent(reference)}?noprune=true`);
    if (!result.ok && result.status !== 404) options.log?.(`Could not retire private workspace snapshot (${result.status})`);
  }

  async function recoverInternal(id: string): Promise<void> {
    if (!Value.Check(workspaceIdSchema, id)) throw new Error("Invalid workspace ID");
    const text = await readTextIfExists(journalPath(id));
    if (text === undefined) { await rm(markerPath(id), { force: true }); return; }
    await writeJsonAtomic(markerPath(id), { changing: true }, { mode: 0o644 });
    const journal = Value.Parse(journalSchema, JSON.parse(text));
    const { canonical, candidate, backup, snapshot } = names(id, journal);
    const [source, target] = await Promise.all([inspect(journal.source), inspect(journal.target ?? candidate)]);
    if (source && (!stopped(source) || !owned(source, id) || ![`/${canonical}`, `/${backup}`].includes(source.Name))) throw new Error("Original workspace changed during container replacement");
    if (target && (!stopped(target) || !owned(target, id) || target.Config.Labels[candidateLabel] !== journal.nonce || ![`/${canonical}`, `/${candidate}`].includes(target.Name))) throw new Error("Replacement workspace changed during container replacement");
    if (!source && (!journal.target || !target)) throw new Error("Both workspace containers are missing; the recovery record has been kept");
    if (journal.target && target) {
      if (source?.Name === `/${canonical}`) await rename(source.Id, backup);
      if (target.Name !== `/${canonical}`) {
        try { await rename(target.Id, canonical); }
        catch (error) {
          // A lost response does not prove the rename failed. If the candidate
          // is still staged, restore the visible original and keep the journal.
          if (source && (await inspect(target.Id))?.Name === `/${candidate}` && !await inspect(canonical)) await rename(source.Id, canonical);
          throw error;
        }
      }
      if (source) await remove(source.Id);
      await cleanImage(journal.previousSnapshot);
    } else {
      if (source?.Name === `/${backup}`) await rename(source.Id, canonical);
      if (target) await remove(target.Id);
      await cleanImage(snapshot);
    }
    await rm(journalPath(id), { force: true });
    await sync(directory);
    await rm(markerPath(id), { force: true });
  }
  async function recover(id: string): Promise<void> {
    if (active.has(id)) throw new Error("Workspace container replacement is still active");
    await recoverInternal(id);
  }
  async function pendingIds(): Promise<string[]> {
    const readIds = async (path: string) => await readdir(path).catch(error => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
      throw error;
    });
    const files = new Set([...(await readIds(directory)), ...(await readIds(markers))]);
    return [...files].filter(file => file.endsWith(".json")).map(file => file.slice(0, -5)).sort();
  }
  async function prepareReplacement(id: string, expectedId: string, replacement: WorkspaceReplacement) {
    await recoverInternal(id);
    const source = await inspect(expectedId);
    const changeKind = replacement.kind === "docker" ? `${replacement.enabled ? "enable" : "disable"} Docker support` : "change devices";
    if (!source || source.Name !== `/kintsugi-${id}` || !owned(source, id) || !stopped(source)) throw new Error(`Park the workspace before you ${changeKind}`);
    if (replacement.kind === "devices" && source.HostConfig.Privileged) throw new Error("Docker-support workspaces already have broad host device access");
    const profiles: Profiles = replacement.kind === "devices" ? {
      gpu: replacement.change.gpu != null ? await (options.gpuProfiles ?? workspaceGpuProfiles)() : [],
      usb: replacement.change.usb != null ? await (options.usbProfiles ?? workspaceUsbProfiles)() : [],
    } : { gpu: [], usb: [] };
    const journal: Journal = { source: source.Id, nonce: crypto.randomUUID().replaceAll("-", ""), previousSnapshot: source.Config.Labels[workspaceDeviceSnapshotLabel] };
    const { candidate, snapshot } = names(id, journal);
    const { body, groups } = configureReplacement(source, id, replacement, profiles, journal.nonce, snapshot);
    if (replacement.kind === "docker" && !replacement.enabled) {
      const bootstrap = await readContainerFile(source.Id, "/usr/local/bin/kintsugi-workspace-init");
      if (createHash("sha256").update(bootstrap).digest("hex") !== workspaceInitSha256) throw new Error("This workspace uses a modified workspace bootstrap; Docker support was not changed");
      const entrypoint = source.Config.Entrypoint;
      if (Array.isArray(entrypoint) && entrypoint.length === 1) {
        const path = String(entrypoint[0]);
        const helper = /^\/usr\/local\/bin\/\.kintsugi-enable-docker-([a-f0-9]{32})$/.exec(path);
        if (helper) {
          const expected = dockerMigrationEntrypointScript(`/etc/kintsugi/.kintsugi-docker-migration-${helper[1]}`);
          const actual = await readContainerFile(source.Id, path);
          if (actual !== expected) throw new Error("This workspace uses a modified Docker transition bootstrap; Docker support was not changed");
        }
      }
    }
    return { source, journal, replacement, candidate, snapshot, body, groups };
  }
  async function commitReplacement(id: string, prepared: Awaited<ReturnType<typeof prepareReplacement>>): Promise<void> {
    const { source, journal, replacement, candidate, snapshot, body, groups } = prepared;
    try {
      // The snapshot is private and never published. Mounted data is reused
      // by the replacement rather than copied into the snapshot.
      const dropsLabels = Object.keys(source.Config.Labels).some(label => !Object.hasOwn(body.Labels, label));
      await snapshotWorkspace(source, snapshot, dropsLabels, replacement.kind === "docker" ? dockerSnapshotTimeout : snapshotTimeout);
      await operation("POST", `/containers/create?name=${encodeURIComponent(candidate)}`, "create the replacement workspace", body);
      const target = await inspect(candidate);
      if (!target) throw new Error("Docker did not retain the replacement workspace");
      if (replacement.kind === "docker" && replacement.enabled) {
        if (!target.HostConfig.Privileged) throw new Error("Docker did not enable privileged workspace mode");
        await requireSafeDockerDestinations(target.Id, journal.nonce, true);
        const staging = await mkdtemp(join(tmpdir(), "kintsugi-docker-enable-"));
        try {
          const config = join(staging, "etc", "kintsugi");
          const binaries = join(staging, "usr", "local", "bin");
          await mkdir(config, { recursive: true });
          await mkdir(binaries, { recursive: true });
          const helper = `/usr/local/bin/.kintsugi-enable-docker-${journal.nonce}`;
          const marker = `/etc/kintsugi/.kintsugi-docker-migration-${journal.nonce}`;
          const helperSource = join(binaries, basename(helper));
          const supportSource = join(config, "docker-support");
          await writeFile(supportSource, "enabled\n\n", { mode: 0o644 });
          await writeFile(helperSource, dockerMigrationEntrypointScript(marker), { mode: 0o755 });
          await copy(helperSource, `${target.Id}:${helper}`);
          await copy(supportSource, `${target.Id}:/etc/kintsugi/docker-support`);
          await requireCopiedDockerDestinations(target.Id, journal.nonce);
        } finally { await rm(staging, { force: true, recursive: true }); }
      } else if (replacement.kind === "docker") {
        if (target.HostConfig.Privileged) throw new Error("Docker did not disable privileged workspace mode");
        const containsRequiredPaths = (actual: string[] | null | undefined, required: string[]) => Array.isArray(actual) && required.every(value => actual.includes(value));
        if (!Array.isArray(target.HostConfig.SecurityOpt) || target.HostConfig.SecurityOpt.length !== 1 || target.HostConfig.SecurityOpt[0] !== "writable-cgroups=true") throw new Error("Docker did not restore the ordinary workspace cgroup policy");
        if (!containsRequiredPaths(target.HostConfig.MaskedPaths, ordinaryMaskedPaths) || !containsRequiredPaths(target.HostConfig.ReadonlyPaths, ordinaryReadonlyPaths)) throw new Error("Docker did not restore ordinary proc and sys masked/read-only paths");
        if (target.HostConfig.Runtime !== "runc" || target.HostConfig.CgroupnsMode !== "private" || target.HostConfig.IpcMode !== "private" || target.HostConfig.PidMode !== "" || target.HostConfig.UTSMode !== "" || target.HostConfig.UsernsMode !== "") throw new Error("Docker did not restore the ordinary runtime and namespace policy");
        if (target.HostConfig.NetworkMode !== `kintsugi-workspace-${id}`) throw new Error("Docker did not restore the dedicated workspace network");
        await requireSafeDockerDestinations(target.Id, journal.nonce, false);
        const staging = await mkdtemp(join(tmpdir(), "kintsugi-docker-disable-"));
        try {
          const support = join(staging, "docker-support");
          await writeFile(support, "disabled\n\n", { mode: 0o644 });
          await copy(support, `${target.Id}:/etc/kintsugi/docker-support`);
          const stat = await containerPathStat(target.Id, "/etc/kintsugi/docker-support");
          if (!stat || statHasLinkTarget(stat.linkTarget) || dockerArchivePathKind(stat.mode) !== "regular") throw new Error("Docker did not write disabled support configuration");
        } finally { await rm(staging, { force: true, recursive: true }); }
      } else for (const label of [workspaceGpuLabel, workspaceGpuCdiLabel, workspaceUsbLabel, workspaceUsbGrantLabel]) {
        if (target.Config.Labels[label] !== body.Labels[label]) throw new Error("Docker did not apply the replacement device grants");
      }
      if (groups !== undefined) {
        const staging = await mkdtemp(join(tmpdir(), "kintsugi-device-groups-"));
        try {
          const config = join(staging, "kintsugi");
          const dropIn = join(staging, "systemd", "system", "kintsugi-tmux.service.d");
          await mkdir(config, { recursive: true });
          await mkdir(dropIn, { recursive: true });
          await writeFile(join(config, "device-groups.sh"), `#!/bin/sh\nset -eu\n${workspaceGpuGroupsScript(groups, true, source.Config.Labels[workspaceGpuLabel] !== undefined)}\n`);
          await writeFile(join(dropIn, "90-workspace-devices.conf"), "[Service]\nExecStartPre=+/bin/sh /etc/kintsugi/device-groups.sh\n");
          await copy(`${staging}/.`, `${target.Id}:/etc/`);
        } finally { await rm(staging, { force: true, recursive: true }); }
      }
      await saveJournal(id, { ...journal, target: target.Id });
    } catch (error) {
      try { await recoverInternal(id); }
      catch (cleanup) { throw new AggregateError([error, cleanup], "Workspace container change interrupted; the original workspace and recovery record were kept"); }
      throw error;
    }
    // Prepared replacements are rolled forward, including after a crash between renames.
    await recoverInternal(id);
  }
  async function replaceWorkspace(id: string, expectedId: string, replacement: WorkspaceReplacement): Promise<void> {
    if (active.has(id)) throw new Error("Workspace container replacement is already active");
    active.add(id);
    try {
      const prepared = await prepareReplacement(id, expectedId, replacement);
      await writeJsonAtomic(markerPath(id), { changing: true }, { mode: 0o644 });
      await saveJournal(id, prepared.journal);
      await commitReplacement(id, prepared);
    } finally { active.delete(id); }
  }

  return {
    recover,
    pending: (id: string) => Bun.file(journalPath(id)).exists(),
    pendingIds,
    async admitDocker(id: string, expectedId: string, enabled = true): Promise<void> {
      if (active.has(id)) throw new Error("Workspace container replacement is already active");
      active.add(id);
      try {
        const prepared = await prepareReplacement(id, expectedId, { kind: "docker", enabled });
        await writeJsonAtomic(markerPath(id), { changing: true }, { mode: 0o644 });
        await sync(markerPath(id));
        await sync(markers);
        await saveJournal(id, prepared.journal);
      } finally { active.delete(id); }
    },
    async continueDocker(id: string, expectedId: string, enabled = true): Promise<void> {
      if (active.has(id)) throw new Error("Workspace container replacement is already active");
      active.add(id);
      try {
        const text = await readTextIfExists(journalPath(id));
        if (text === undefined) throw new Error("The accepted Docker change is no longer durable. Confirm it again.");
        const journal = Value.Parse(journalSchema, JSON.parse(text));
        if (journal.target || journal.source !== expectedId) throw new Error("The accepted Docker change changed before it started");
        const source = await inspect(journal.source);
        if (!source || source.Name !== `/kintsugi-${id}` || !owned(source, id) || !stopped(source)) throw new Error("The accepted workspace container changed before conversion");
        const { candidate, snapshot } = names(id, journal);
        const { body, groups } = enabled
          ? dockerReplacementConfiguration(source, id, journal.nonce, snapshot)
          : dockerDisableReplacementConfiguration(source, id, journal.nonce, snapshot);
        await commitReplacement(id, { source, journal, replacement: { kind: "docker", enabled }, candidate, snapshot, body, groups });
      } finally { active.delete(id); }
    },
    async recoverAll() {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await mkdir(markers, { recursive: true });
      const files = new Set([...(await readdir(directory)), ...(await readdir(markers))]);
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        try { await recover(file.slice(0, -5)); }
        catch (error) { options.log?.(`Could not recover workspace container change ${file}: ${String(error)}`); }
      }
    },
    replace: (id: string, expectedId: string, change: WorkspaceDeviceChange) => replaceWorkspace(id, expectedId, { kind: "devices", change }),
    enableDocker: (id: string, expectedId: string) => replaceWorkspace(id, expectedId, { kind: "docker", enabled: true }),
    disableDocker: (id: string, expectedId: string) => replaceWorkspace(id, expectedId, { kind: "docker", enabled: false }),
  };
}
