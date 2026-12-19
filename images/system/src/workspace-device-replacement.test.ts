import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceBaseImageLabel, workspaceDeviceAuthorizationLabel, workspaceDeviceBackupPrefix, workspaceDeviceCandidatePrefix, workspaceDeviceVolumesLabel, workspaceGpuCdiLabel, workspaceGpuLabel } from "../../../packages/shared/src/workspace-devices.ts";
import { workspaceMaliGpu as mali } from "../../../packages/shared/src/workspace-gpu.ts";
import { usbCdiDevice, workspaceUsbGrantLabel, workspaceUsbLabel } from "../../../packages/shared/src/workspace-usb.ts";
import { command } from "./process.ts";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { createWorkspaceDeviceReplacer, dockerArchivePathKind, dockerMaskPathIsSafe, dockerDisableReplacementConfiguration, dockerMigrationEntrypointScript, dockerReplacementConfiguration, replacementConfiguration } from "./workspace-device-replacement.ts";

const id = "existing";
const nonce = "1".repeat(32);
const anonymous = "a".repeat(64);
const fixtureLabels = new Map([["com.kintsugi.type", "workspace"], ["com.kintsugi.workspace-id", id], ["keep", "metadata"]]);
const fixture = () => ({
  Id: "a".repeat(64), Name: `/${id}`, Image: "sha256:original",
  Config: { Labels: Object.fromEntries(fixtureLabels), Env: ["USER=agent"], Entrypoint: ["/usr/local/bin/kintsugi-workspace-init"], Cmd: ["/usr/local/bin/kintsugi-workspace-init"] },
  State: { Running: false, Paused: false, Restarting: false },
  HostConfig: { Privileged: false, Memory: 123456, PidsLimit: 512, NetworkMode: `kintsugi-workspace-${id}`, SecurityOpt: ["writable-cgroups=true"], Runtime: "runc", CgroupnsMode: "private", PidMode: "", IpcMode: "private", UTSMode: "", UsernsMode: "", MaskedPaths: ["/proc/acpi", "/proc/asound", "/proc/interrupts", "/proc/kcore", "/proc/keys", "/proc/latency_stats", "/proc/sched_debug", "/proc/scsi", "/proc/timer_list", "/proc/timer_stats", "/sys/devices/virtual/powercap", "/sys/firmware"], ReadonlyPaths: ["/proc/bus", "/proc/fs", "/proc/irq", "/proc/sys", "/proc/sysrq-trigger"], Mounts: [{ Type: "volume", Target: "/data" }, { Type: "bind", Source: `/data/app/workspaces/${id}/work`, Target: "/work", BindOptions: { Propagation: "rslave" } }], Devices: [], DeviceRequests: [] },
  Mounts: [{ Type: "volume", Name: anonymous, Destination: "/data", RW: true }, { Type: "bind", Source: `/data/app/workspaces/${id}/work`, Destination: "/work", RW: true }, { Type: "volume", Name: "implicit-image-volume", Destination: "/config", RW: false }],
  NetworkSettings: { Networks: { original: { Aliases: ["alias"], IPAddress: "192.0.2.4", Gateway: "192.0.2.1" } } },
});
const usb = { id: "cable", label: "USB cable", port: "2-1", address: "/dev/bus/usb/002/003", minor: 130, fingerprint: "a".repeat(64), access: "read-only" as const };

test("attaching to an existing ordinary workspace preserves Docker configuration, including anonymous volumes", () => {
  const original = fixture();
  const result = replacementConfiguration(original, id, { usb: "cable" }, { gpu: [], usb: [usb] }, nonce, "private-snapshot");
  expect(result.body).toMatchObject({ Image: "private-snapshot", Env: ["USER=agent"], Labels: { keep: "metadata", [workspaceUsbLabel]: "cable", [workspaceDeviceAuthorizationLabel]: nonce, [workspaceBaseImageLabel]: "sha256:original", [workspaceDeviceVolumesLabel]: `${anonymous},implicit-image-volume` }, HostConfig: { Memory: 123456, PidsLimit: 512, SecurityOpt: ["writable-cgroups=true"], DeviceRequests: [{ Driver: "cdi", DeviceIDs: [usbCdiDevice(id)] }] }, NetworkingConfig: { EndpointsConfig: { original: { Aliases: ["alias"] } } } });
  expect(result.body.NetworkingConfig.EndpointsConfig.original).toEqual({ Aliases: ["alias"] });
  expect(result.body.HostConfig.Mounts).toEqual([
    { Type: "volume", Source: anonymous, Target: "/data", VolumeOptions: { NoCopy: true } },
    { Type: "bind", Source: "/data/app/workspaces/existing/work", Target: "/work", BindOptions: { Propagation: "rslave" } },
    { Type: "volume", Source: "implicit-image-volume", Target: "/config", ReadOnly: true, VolumeOptions: { NoCopy: true } },
  ]);
  expect(original.HostConfig.Mounts[0]).toEqual({ Type: "volume", Target: "/data" });
});

test("the packaged standard workspace bootstrap hash matches the downgrade invariant", async () => {
  const standard = await readFile(join(process.cwd(), "packages/workspace-image/rootfs/usr/local/bin/kintsugi-workspace-init"));
  expect(createHash("sha256").update(standard).digest("hex")).toBe("e8a417350ec633a6c00f294b52ac33f05add9f4a82e91c7a2dbf8fafdac642b3");
});

test("Docker archive stat values use Go mode bits, including the pinned Engine receipt", () => {
  expect(dockerArchivePathKind(2147484141)).toBe("directory");
  expect(dockerArchivePathKind(420)).toBe("regular");
  expect(dockerArchivePathKind(134218239)).toBe("symlink");
  expect(dockerArchivePathKind(0x02000000 | 0o600)).toBe("other");
  expect(dockerMaskPathIsSafe({ name: "docker.service", mode: 134218239, linkTarget: "/dev/null" })).toBe(true);
  expect(dockerMaskPathIsSafe({ name: "docker.service", mode: 420, linkTarget: "" })).toBe(false);
  expect(dockerMaskPathIsSafe({ name: "docker.service", mode: 134218239, linkTarget: "/custom/unit" })).toBe(false);
});

test("Docker migration removes only /dev/null masks once and preserves custom units across two boots", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kintsugi-docker-masks-"));
  const units = join(directory, "systemd");
  const marker = join(directory, "migration-complete");
  const init = join(directory, "init.sh");
  try {
    await mkdir(units);
    await symlink("/dev/null", join(units, "docker.socket"));
    await writeFile(join(units, "docker.service"), "custom docker unit\n");
    await symlink("/opt/custom-containerd.service", join(units, "containerd.service"));
    await writeFile(init, "#!/bin/sh\nprintf boot >> \"$1\"\n", { mode: 0o755 });
    const script = join(directory, "enable-docker.sh");
    const text = dockerMigrationEntrypointScript(marker)
      .replaceAll("/etc/systemd/system", units)
      .replaceAll("/usr/local/bin/kintsugi-workspace-init", init);
    await writeFile(script, text, { mode: 0o755 });
    const boots = join(directory, "boots");
    await command([script, boots]);
    expect(await lstat(join(units, "docker.socket")).then(() => false, () => true)).toBe(true);
    expect(await readFile(join(units, "docker.service"), "utf8")).toBe("custom docker unit\n");
    expect(await lstat(join(units, "containerd.service")).then(stat => stat.isSymbolicLink())).toBe(true);
    await command([script, boots]);
    expect(await readFile(boots, "utf8")).toBe("bootboot");
    await writeFile(marker, "custom\n");
    await expect(command([script, boots])).rejects.toThrow("Conflicting Docker migration marker");
    expect(await readFile(marker, "utf8")).toBe("custom\n");
    expect(await readFile(boots, "utf8")).toBe("bootboot");
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("enabling Docker preserves the active container configuration and privileged runtime contract", () => {
  const original = fixture();
  const result = dockerReplacementConfiguration(original, id, nonce, "private-snapshot");
  expect(result.body).toMatchObject({
    Image: "private-snapshot",
    Env: ["USER=agent"], Entrypoint: [`/usr/local/bin/.kintsugi-enable-docker-${nonce}`], Cmd: [],
    Labels: { keep: "metadata", [workspaceBaseImageLabel]: "sha256:original", [workspaceDeviceVolumesLabel]: `${anonymous},implicit-image-volume` },
    HostConfig: { Privileged: true, Memory: 123456, PidsLimit: 512, SecurityOpt: [], NetworkMode: `kintsugi-workspace-${id}` },
    NetworkingConfig: { EndpointsConfig: { original: { Aliases: ["alias"] } } },
  });
  expect(result.body.HostConfig.Mounts).toEqual([
    { Type: "volume", Source: anonymous, Target: "/data", VolumeOptions: { NoCopy: true } },
    { Type: "bind", Source: "/data/app/workspaces/existing/work", Target: "/work", BindOptions: { Propagation: "rslave" } },
    { Type: "volume", Source: "implicit-image-volume", Target: "/config", ReadOnly: true, VolumeOptions: { NoCopy: true } },
  ]);
  expect(original.HostConfig.Privileged).toBe(false);
});

test("disabling Docker restores the ordinary unprivileged runtime without changing data mounts", () => {
  const security: string[] = [];
  const command: string[] = [];
  const enabled = { ...fixture(), Name: `/kintsugi-${id}`, HostConfig: { ...fixture().HostConfig, Privileged: true, SecurityOpt: security }, Config: { ...fixture().Config, Entrypoint: [`/usr/local/bin/.kintsugi-enable-docker-${nonce}`], Cmd: command } };
  const result = dockerDisableReplacementConfiguration(enabled, id, nonce, "private-snapshot");
  expect(result.body).toMatchObject({
    Entrypoint: ["/usr/local/bin/kintsugi-workspace-init"], Cmd: ["/usr/local/bin/kintsugi-workspace-init"],
    HostConfig: { Privileged: false, SecurityOpt: ["writable-cgroups=true"], Memory: 123456, PidsLimit: 512, NetworkMode: `kintsugi-workspace-${id}` },
  });
  expect(result.body.HostConfig.Mounts).toEqual([
    { Type: "volume", Source: anonymous, Target: "/data", VolumeOptions: { NoCopy: true } },
    { Type: "bind", Source: "/data/app/workspaces/existing/work", Target: "/work", BindOptions: { Propagation: "rslave" } },
    { Type: "volume", Source: "implicit-image-volume", Target: "/config", ReadOnly: true, VolumeOptions: { NoCopy: true } },
  ]);
  expect(enabled.HostConfig.Privileged).toBe(true);
  const image = Value.Parse(Type.String(), result.body.Image);
  const config = Value.Parse(Type.Record(Type.String(), Type.Unknown()), result.body);
  const hostConfig = Value.Parse(Type.Record(Type.String(), Type.Unknown()), result.body.HostConfig);
  // SAFETY: The replacement body is validated above; these fields are exact Docker Config/HostConfig copies in this unit fixture.
  const disabledContainer = { ...enabled, Image: image, Config: config as ReturnType<typeof fixture>["Config"], HostConfig: hostConfig as ReturnType<typeof fixture>["HostConfig"] };
  const reenabled = dockerReplacementConfiguration(disabledContainer, id, "2".repeat(32), "next-snapshot");
  expect(reenabled.body.HostConfig).toMatchObject({ Privileged: true, SecurityOpt: [] });
  expect(reenabled.body.HostConfig.Mounts).toEqual(result.body.HostConfig.Mounts);
});

function tarFile(contents: string, mode = 0o755) {
  const data = Buffer.from(contents);
  const header = Buffer.alloc(512);
  header.write("kintsugi-workspace-init", 0, "ascii");
  header.write(String(mode).padStart(7, "0") + "\0", 100, "ascii");
  header.write(data.byteLength.toString(8).padStart(11, "0") + "\0", 124, "ascii");
  header[156] = 48;
  header.write("        ", 148, "ascii");
  const checksum = header.reduce((sum, value) => sum + value, 0);
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return Buffer.concat([header, data, Buffer.alloc(Math.ceil(data.byteLength / 512) * 512 - data.byteLength), Buffer.alloc(1024)]);
}

test("disable admission reads only a bounded regular executable bootstrap archive", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kintsugi-docker-bootstrap-archive-"));
  const socket = join(directory, "docker.sock");
  const source = { ...fixture(), Name: `/kintsugi-${id}`, HostConfig: { ...fixture().HostConfig, Privileged: true, SecurityOpt: ["label=disable"] } };
  const standard = await readFile(join(process.cwd(), "packages/workspace-image/rootfs/usr/local/bin/kintsugi-workspace-init"), "utf8");
  let mode = 33261, oversized = false;
  const engine = Bun.serve({ unix: socket, fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === `/containers/${source.Id}/json`) return Response.json(source);
    if (request.method === "HEAD" && url.pathname.endsWith("/archive")) return new Response(null, { headers: { "X-Docker-Container-Path-Stat": btoa(JSON.stringify({ name: "kintsugi-workspace-init", mode })) } });
    if (url.pathname.endsWith("/archive")) {
      if (!oversized) return new Response(tarFile(standard));
      return new Response(new ReadableStream({
        pull(controller) { controller.enqueue(new Uint8Array(160 * 1024)); },
      }));
    }
    return new Response(null, { status: 404 });
  } });
  try {
    const replacement = createWorkspaceDeviceReplacer({ directory, socket });
    await replacement.admitDocker(id, source.Id, false);
    await replacement.recover(id);
    mode = 134218239;
    await expect(replacement.admitDocker(id, source.Id, false)).rejects.toThrow("non-regular or non-executable");
    mode = 33261; oversized = true;
    await expect(replacement.admitDocker(id, source.Id, false)).rejects.toThrow("too large");
  } finally { await engine.stop(true); await rm(directory, { recursive: true, force: true }); }
});

test("disable admission refuses a modified standard bootstrap", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kintsugi-standard-bootstrap-"));
  const socket = join(directory, "docker.sock");
  const source = { ...fixture(), Name: `/kintsugi-${id}`, HostConfig: { ...fixture().HostConfig, Privileged: true, SecurityOpt: ["label=disable"] } };
  const engine = Bun.serve({ unix: socket, fetch(request) {
    if (new URL(request.url).pathname === `/containers/${source.Id}/json`) return Response.json(source);
    return new Response(null, { status: 404 });
  } });
  try {
    const replacement = createWorkspaceDeviceReplacer({ directory, socket, readContainerFile: async () => "#!/bin/sh\nexec /bin/sh\n" });
    await expect(replacement.admitDocker(id, source.Id, false)).rejects.toThrow("modified workspace bootstrap");
    expect(await replacement.pending(id)).toBe(false);
  } finally { await engine.stop(true); await rm(directory, { recursive: true, force: true }); }
});

test("disable admission refuses a modified converted bootstrap instead of trusting its filename", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kintsugi-docker-bootstrap-"));
  const socket = join(directory, "docker.sock");
  const source = { ...fixture(), Name: `/kintsugi-${id}`, HostConfig: { ...fixture().HostConfig, Privileged: true, SecurityOpt: [] }, Config: { ...fixture().Config, Entrypoint: [`/usr/local/bin/.kintsugi-enable-docker-${nonce}`], Cmd: [] } };
  const engine = Bun.serve({ unix: socket, fetch(request) {
    if (new URL(request.url).pathname === `/containers/${source.Id}/json`) return Response.json(source);
    return new Response(null, { status: 404 });
  } });
  try {
    const standardBootstrap = await readFile(join(process.cwd(), "packages/workspace-image/rootfs/usr/local/bin/kintsugi-workspace-init"), "utf8");
    const replacement = createWorkspaceDeviceReplacer({ directory, socket, readContainerFile: async (_container, path) => path === "/usr/local/bin/kintsugi-workspace-init" ? standardBootstrap : "#!/bin/sh\nexec /bin/sh\n" });
    await expect(replacement.admitDocker(id, source.Id, false)).rejects.toThrow("modified Docker transition bootstrap");
    expect(await replacement.pending(id)).toBe(false);
  } finally { await engine.stop(true); await rm(directory, { recursive: true, force: true }); }
});

test("disabling Docker accepts an originally privileged workspace but refuses unknown privilege evidence", () => {
  const security: string[] = [];
  const original = { ...fixture(), HostConfig: { ...fixture().HostConfig, Privileged: true, SecurityOpt: security } };
  expect(dockerDisableReplacementConfiguration(original, id, nonce, "private-snapshot").body.HostConfig).toMatchObject({ Privileged: false, SecurityOpt: ["writable-cgroups=true"] });
  const enginePrivileged = { ...original, HostConfig: { ...original.HostConfig, SecurityOpt: ["label=disable"], MaskedPaths: null, ReadonlyPaths: null } };
  const stock = dockerDisableReplacementConfiguration(enginePrivileged, id, nonce, "private-snapshot");
  expect(stock.body.HostConfig).toMatchObject({ Privileged: false, SecurityOpt: ["writable-cgroups=true"] });
  expect(stock.body.HostConfig).not.toHaveProperty("MaskedPaths");
  expect(stock.body.HostConfig).not.toHaveProperty("ReadonlyPaths");
  for (const change of [
    { SecurityOpt: ["seccomp=unconfined"] },
    { CapAdd: ["ALL"] },
    { GroupAdd: ["27"] },
    { Sysctls: { "kernel.shm_rmid_forced": "1" } },
    { DeviceCgroupRules: ["c 189:* rw"] },
    { PidMode: "host" },
    { PidMode: "container:peer" },
    { IpcMode: "container:peer" },
    { Runtime: "custom" },
    { NetworkMode: "kintsugi-workspace-peer" },
  ]) expect(() => dockerDisableReplacementConfiguration({ ...original, HostConfig: { ...original.HostConfig, ...change } }, id, nonce, "snapshot")).toThrow(/privilege|namespace|network|capabilit|group|sysctl|downgrade/i);
  expect(() => dockerDisableReplacementConfiguration({ ...original, Config: { ...original.Config, Entrypoint: ["/custom/init"] } }, id, nonce, "snapshot")).toThrow("unsupported startup");
  expect(() => dockerDisableReplacementConfiguration({ ...original, Mounts: [...original.Mounts, { Type: "bind", Source: "/host/root", Destination: "/work", RW: true }] }, id, nonce, "snapshot")).toThrow("unsupported host bind");
  expect(() => dockerDisableReplacementConfiguration({ ...original, Mounts: [...original.Mounts, { Type: "bind", Source: "/data/app/unknown", Destination: "/host", RW: true }] }, id, nonce, "snapshot")).toThrow("unsupported host bind destination");
});

test("Docker enablement refuses existing limited grants and cannot be applied twice", () => {
  const original = fixture();
  expect(() => dockerReplacementConfiguration({ ...original, Config: { ...original.Config, Labels: { ...original.Config.Labels, [workspaceGpuLabel]: "render" } } }, id, nonce, "snapshot")).toThrow("limited GPU and USB grants");
  expect(() => dockerReplacementConfiguration({ ...original, Config: { ...original.Config, Labels: { ...original.Config.Labels, [workspaceUsbLabel]: "cable" } } }, id, nonce, "snapshot")).toThrow("limited GPU and USB grants");
  expect(() => dockerReplacementConfiguration({ ...original, HostConfig: { ...original.HostConfig, Privileged: true } }, id, nonce, "snapshot")).toThrow("already enabled");
  expect(() => dockerReplacementConfiguration({ ...original, Config: { ...original.Config, Cmd: ["/custom/start"] } }, id, nonce, "snapshot")).toThrow("unsupported startup command");
  for (const request of [
    { Driver: "cdi", DeviceIDs: ["vendor.dev/gpu=unlabelled"] },
    { Driver: "", DeviceIDs: [] },
    { Driver: "nvidia", DeviceIDs: null, Count: 1 },
    { Driver: null, Count: -1 },
    { Capabilities: [["gpu"]] },
  ]) {
    const hostConfig = { ...original.HostConfig, DeviceRequests: [request] };
    expect(() => dockerReplacementConfiguration({ ...original, HostConfig: hostConfig }, id, nonce, "snapshot")).toThrow("limited GPU and USB grants");
  }
  for (const rw of [false, true]) {
    expect(() => dockerReplacementConfiguration({ ...original, Mounts: [...original.Mounts, { Type: "bind", Destination: "/etc/systemd/system", RW: rw }] }, id, nonce, "snapshot")).toThrow("overlaps the Docker support transition files");
  }
});

test("editing GPU can clear the legacy direct mapping and Mali runtime without affecting USB", () => {
  const original = fixture();
  const labels = { ...original.Config.Labels, [workspaceGpuLabel]: "mali", [workspaceUsbLabel]: "cable", [workspaceUsbGrantLabel]: "original-usb-receipt" };
  const existing = { ...original, Config: { ...original.Config, Labels: labels }, HostConfig: { ...original.HostConfig,
    Mounts: [...original.HostConfig.Mounts, { Type:"bind", Target: mali.icdTarget, Source: mali.icdSource }],
    Devices: [{ PathOnHost:"/dev/mali0", PathInContainer:"/dev/mali0", CgroupPermissions: "rw" }],
    DeviceRequests: [{ Driver:"cdi", DeviceIDs:[usbCdiDevice(id)] }],
  } };
  const { body } = replacementConfiguration(existing, id, { gpu:null }, { gpu: [], usb: [] }, nonce, "snapshot");
  expect(body.HostConfig.Devices).toEqual([]);
  expect(body.HostConfig.Mounts.some(mount => mount.Target === mali.icdTarget)).toBe(false);
  expect(body.HostConfig.DeviceRequests).toEqual(existing.HostConfig.DeviceRequests);
  expect(body.Labels[workspaceUsbGrantLabel]).toBe("original-usb-receipt");
  expect(body.Labels[workspaceGpuLabel]).toBeUndefined();
});

test("a legacy anonymous bind is reused instead of creating a second mount", () => {
  const original = fixture();
  const legacy = { ...original, HostConfig: { ...original.HostConfig, Mounts: original.HostConfig.Mounts.slice(1), Binds: ["/data"] } };
  const { body } = replacementConfiguration(legacy, id, { usb: null }, { gpu: [], usb: [] }, nonce, "snapshot");
  expect(body.HostConfig.Binds).toEqual([]);
  expect(body.HostConfig.Mounts).toContainEqual({ Type: "volume", Source: anonymous, Target: "/data", ReadOnly: false, VolumeOptions: { NoCopy: true } });
});

test("unapproved profiles fail before any Docker operation can begin", () => {
  expect(() => replacementConfiguration(fixture(), id, { usb:"unapproved" }, { gpu: [], usb: [usb] }, nonce, "snapshot")).toThrow("isn’t connected or approved");
});

for (const enabled of [true, false]) test(`Docker ${enabled ? "enable" : "disable"} admission fsyncs the existing journal and marker before acknowledgement without snapshotting`, async () => {
  const directory = await mkdtemp(join(tmpdir(), "kintsugi-docker-admission-"));
  const socket = join(directory, "docker.sock");
  const source = { ...fixture(), Name: `/kintsugi-${id}` };
  const calls: string[] = [];
  const engine = Bun.serve({ unix: socket, fetch(request) {
    const url = new URL(request.url);
    calls.push(`${request.method} ${url.pathname}`);
    if (url.pathname === `/containers/${source.Id}/json`) return Response.json(source);
    return new Response(null, { status: 404 });
  } });
  try {
    const replacement = createWorkspaceDeviceReplacer({ directory, socket, readContainerFile: async () => readFile(join(process.cwd(), "packages/workspace-image/rootfs/usr/local/bin/kintsugi-workspace-init"), "utf8") });
    if (!enabled) source.HostConfig.Privileged = true;
    await replacement.admitDocker(id, source.Id, enabled);
    const journal = JSON.parse(await readFile(join(directory, `${id}.json`), "utf8"));
    expect(journal.source).toBe(source.Id);
    expect(journal.nonce).toMatch(/^[0-9a-f]{32}$/);
    expect(journal.target).toBeUndefined();
    expect(JSON.parse(await readFile(join(directory, "markers", `${id}.json`), "utf8"))).toEqual({ changing: true });
    expect(calls.some(call => call.includes("/export") || call.includes("/containers/create"))).toBe(false);
    expect(await replacement.pending(id)).toBe(true);
    await replacement.recover(id);
    expect(await replacement.pending(id)).toBe(false);
    await expect(Bun.file(join(directory, "markers", `${id}.json`)).exists()).resolves.toBe(false);
  } finally { await engine.stop(true); await rm(directory, { recursive: true, force: true }); }
});

for (const managed of [false, true]) test(`Docker replacement uses ${managed ? "a native delta on patched EROFS" : "an archive on older EROFS"} and retains the canonical workspace`, async () => {
  const directory = await mkdtemp(join(tmpdir(), "kintsugi-docker-replacement-"));
  const socket = join(directory, "docker.sock");
  const source = { ...fixture(), Name: `/kintsugi-${id}` };
  const containers = new Map([[source.Id, source]]);
  let copiedMarker = "", helper = "", importedArchive = "";
  const commits: Array<{ sourceId: string; tag: string; timeout: number }> = [];
  const copies: Array<[string, string]> = [];
  const copiedDestinations = new Set<string>();
  const engine = Bun.serve({ unix: socket, async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/info") return Response.json({ Driver: "erofs", ContainerdCommit: { ID: managed ? "engine+loop-node+erofs-commit" : "engine+loop-node" } });
    if (request.method === "HEAD" && url.pathname.endsWith("/archive")) {
      const path = url.searchParams.get("path");
      if (path === null) return new Response(null, { status: 400 });
      const parents = new Set(["/usr", "/usr/local", "/usr/local/bin", "/etc", "/etc/kintsugi", "/etc/systemd", "/etc/systemd/system", "/data", "/work", "/config"]);
      if (parents.has(path)) return new Response(null, { headers: { "X-Docker-Container-Path-Stat": btoa(JSON.stringify({ name: path.split("/").at(-1), mode: 2147484141 })) } });
      if (path === "/etc/kintsugi/docker-support") return new Response(null, { headers: { "X-Docker-Container-Path-Stat": btoa(JSON.stringify({ name: "docker-support", mode: 420 })) } });
      if (copiedDestinations.has(path)) return new Response(null, { headers: { "X-Docker-Container-Path-Stat": btoa(JSON.stringify({ name: path.slice(path.lastIndexOf("/") + 1), mode: 493 })) } });
      return new Response(null, { status: 404 });
    }
    if (url.pathname === `/containers/${source.Id}/export`) return new Response("workspace writable layer");
    if (url.pathname === "/images/create") {
      importedArchive = await request.text();
      return Response.json({ status: "snapshot imported" });
    }
    if (url.pathname.startsWith("/images/")) return new Response(null, { status: 204 });
    if (url.pathname === "/containers/create") {
      // SAFETY: This mock boundary accepts only the create body emitted by replacementConfiguration in this test.
      const body = await request.json() as ReturnType<typeof fixture>["HostConfig"] & { Image: string; Labels: Record<string, string>; Entrypoint: string[]; Cmd: string[]; HostConfig: ReturnType<typeof fixture>["HostConfig"]; };
      if (body.Entrypoint.length !== 1) throw new Error("Fixture expected one migration entrypoint");
      const entrypoint = body.Entrypoint[0];
      if (entrypoint === undefined) throw new Error("Fixture migration entrypoint is missing");
      helper = entrypoint;
      const target = { ...source, Id: "b".repeat(64), Image: body.Image, Name: `/${url.searchParams.get("name")}`, Config: { ...source.Config, Labels: body.Labels, Entrypoint: body.Entrypoint, Cmd: body.Cmd }, HostConfig: body.HostConfig, State: { Running: false, Paused: false, Restarting: false } };
      containers.set(target.Id, target);
      return Response.json({ Id: target.Id, Warnings: [] }, { status: 201 });
    }
    const parts = url.pathname.split("/");
    const container = containers.get(parts[2]!) ?? [...containers.values()].find(entry => entry.Name === `/${parts[2]}`);
    if (!container) return new Response(null, { status: 404 });
    if (request.method === "GET") return Response.json(container);
    if (request.method === "POST" && url.pathname.endsWith("/rename")) container.Name = `/${url.searchParams.get("name")}`;
    else if (request.method === "DELETE") containers.delete(container.Id);
    else return new Response(null, { status: 400 });
    return new Response(null, { status: 204 });
  } });
  try {
    const replacement = createWorkspaceDeviceReplacer({
      directory, socket,
      async commit(sourceId, tag, timeout) { commits.push({ sourceId, tag, timeout }); },
      async copy(copySource, destination) {
        copies.push([copySource, destination]);
        copiedDestinations.add(destination.slice(destination.indexOf(":") + 1));
        if (destination.endsWith("/docker-support")) copiedMarker = await Bun.file(copySource).text();
        else {
          expect(helper).toMatch(/^\/usr\/local\/bin\/\.kintsugi-enable-docker-[a-f0-9]{32}$/);
          expect(await Bun.file(copySource).text()).toContain('[ -L "$path" ] && [ "$(readlink "$path")" = /dev/null ]');
        }
      },
    });
    await replacement.enableDocker(id, source.Id);
    expect(importedArchive).toBe(managed ? "" : "workspace writable layer");
    expect(commits).toHaveLength(managed ? 1 : 0);
    if (managed) {
      expect(commits[0]).toMatchObject({ sourceId: source.Id, timeout: 900_000 });
      expect(commits[0]!.tag).toMatch(/^kintsugi-device-snapshot:[a-f0-9]{32}$/);
    }
    expect(copiedMarker).toBe("enabled\n\n");
    expect(copies.map(([, destination]) => destination)).toEqual([`${"b".repeat(64)}:${helper}`, `${"b".repeat(64)}:/etc/kintsugi/docker-support`]);
    const target = [...containers.values()][0];
    if (!target) throw new Error("Fixture replacement container is missing");
    expect({ id: target.Id, name: target.Name, privileged: target.HostConfig.Privileged, command: target.Config.Cmd }).toEqual({ id: "b".repeat(64), name: `/kintsugi-${id}`, privileged: true, command: [] });
    expect(target.Config.Entrypoint).toEqual([helper]);
    expect(await replacement.pending(id)).toBe(false);
  } finally { await engine.stop(true); await rm(directory, { recursive: true, force: true }); }
});

test("Docker replacement copies disabled support onto an unprivileged target and retires the privileged source", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kintsugi-docker-disable-"));
  const socket = join(directory, "docker.sock");
  const security: string[] = [];
  const source = { ...fixture(), Name: `/kintsugi-${id}`, HostConfig: { ...fixture().HostConfig, Privileged: true, SecurityOpt: security } };
  const containers = new Map([[source.Id, source]]);
  const copies: Array<[string, string]> = [];
  const engine = Bun.serve({ unix: socket, async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/info") return Response.json({ Driver: "erofs" });
    if (url.pathname === `/containers/${source.Id}/export`) return new Response("workspace writable layer");
    if (url.pathname === "/images/create") return new Response("");
    if (url.pathname.startsWith("/images/")) return new Response(null, { status: 204 });
    if (request.method === "HEAD" && url.pathname.endsWith("/archive")) {
      const path = url.searchParams.get("path");
      if (path === null) return new Response(null, { status: 400 });
      if (["/usr", "/usr/local", "/usr/local/bin", "/etc", "/etc/kintsugi", "/etc/systemd", "/etc/systemd/system", "/data", "/work", "/config"].includes(path)) return new Response(null, { headers: { "X-Docker-Container-Path-Stat": btoa(JSON.stringify({ name: path.split("/").at(-1), mode: 2147484141 })) } });
      if (path === "/etc/kintsugi/docker-support") return new Response(null, { headers: { "X-Docker-Container-Path-Stat": btoa(JSON.stringify({ name: "docker-support", mode: 420 })) } });
      return new Response(null, { status: 404 });
    }
    if (url.pathname === "/containers/create") {
      // SAFETY: This fixture accepts only the replacement body from this unit test.
      const body = await request.json() as ReturnType<typeof fixture>["HostConfig"] & { Image: string; Labels: Record<string, string>; Entrypoint: string[]; Cmd: string[]; HostConfig: ReturnType<typeof fixture>["HostConfig"]; };
      const target = { ...source, Id: "b".repeat(64), Name: `/${url.searchParams.get("name")}`, Image: body.Image, Config: { ...source.Config, Labels: body.Labels, Entrypoint: body.Entrypoint, Cmd: body.Cmd }, HostConfig: body.HostConfig.Privileged ? body.HostConfig : { ...body.HostConfig, MaskedPaths: ["/proc/acpi", "/proc/asound", "/proc/interrupts", "/proc/kcore", "/proc/keys", "/proc/latency_stats", "/proc/sched_debug", "/proc/scsi", "/proc/timer_list", "/proc/timer_stats", "/sys/devices/virtual/powercap", "/sys/firmware", "/sys/devices/system/cpu/cpu0/thermal_throttle"], ReadonlyPaths: ["/proc/bus", "/proc/fs", "/proc/irq", "/proc/sys", "/proc/sysrq-trigger"] } };
      containers.set(target.Id, target);
      return Response.json({ Id: target.Id }, { status: 201 });
    }
    const key = url.pathname.split("/")[2];
    const container = key ? containers.get(key) ?? [...containers.values()].find(entry => entry.Name === `/${key}`) : undefined;
    if (!container) return new Response(null, { status: 404 });
    if (request.method === "GET") return Response.json(container);
    if (request.method === "POST" && url.pathname.endsWith("/rename")) container.Name = `/${url.searchParams.get("name")}`;
    else if (request.method === "DELETE") containers.delete(container.Id);
    else return new Response(null, { status: 400 });
    return new Response(null, { status: 204 });
  } });
  try {
    const replacement = createWorkspaceDeviceReplacer({ directory, socket, readContainerFile: async () => readFile(join(process.cwd(), "packages/workspace-image/rootfs/usr/local/bin/kintsugi-workspace-init"), "utf8"), copy: async (input, destination) => { copies.push([await Bun.file(input).text(), destination]); } });
    await replacement.disableDocker(id, source.Id);
    expect(copies).toEqual([["disabled\n\n", `${"b".repeat(64)}:/etc/kintsugi/docker-support`]]);
    const target = [...containers.values()][0];
    expect(target?.HostConfig).toMatchObject({ Privileged: false, SecurityOpt: ["writable-cgroups=true"], MaskedPaths: ["/proc/acpi", "/proc/asound", "/proc/interrupts", "/proc/kcore", "/proc/keys", "/proc/latency_stats", "/proc/sched_debug", "/proc/scsi", "/proc/timer_list", "/proc/timer_stats", "/sys/devices/virtual/powercap", "/sys/firmware", "/sys/devices/system/cpu/cpu0/thermal_throttle"], ReadonlyPaths: ["/proc/bus", "/proc/fs", "/proc/irq", "/proc/sys", "/proc/sysrq-trigger"] });
    expect(target?.Name).toBe(`/kintsugi-${id}`);
    expect(target?.Config.Entrypoint).toEqual(["/usr/local/bin/kintsugi-workspace-init"]);
  } finally { await engine.stop(true); await rm(directory, { recursive: true, force: true }); }
});

for (const collision of ["parent", "helper", "unit", "historical-helper", "tmpfs-helper"] as const) test(`Docker replacement refuses a ${collision} destination collision before retirement`, async () => {
  const directory = await mkdtemp(join(tmpdir(), "kintsugi-docker-destination-collision-"));
  const socket = join(directory, "docker.sock");
  const convertedDisable = ["unit", "historical-helper", "tmpfs-helper"].includes(collision);
  const hostConfig: ReturnType<typeof fixture>["HostConfig"] & { Tmpfs?: Record<string, string> } = { ...fixture().HostConfig, Privileged: convertedDisable };
  const source = { ...fixture(), Name: `/kintsugi-${id}`, HostConfig: hostConfig, Config: { ...fixture().Config, Entrypoint: convertedDisable ? [`/usr/local/bin/.kintsugi-enable-docker-${nonce}`] : fixture().Config.Entrypoint, Cmd: convertedDisable ? [] : fixture().Config.Cmd } };
  const candidate = { ...source, Id: "b".repeat(64), Name: "", HostConfig: { ...source.HostConfig, Privileged: !["unit", "historical-helper", "tmpfs-helper"].includes(collision) }, Config: { ...source.Config, Labels: {} } };
  if (collision === "historical-helper") source.Mounts.push({ Type: "volume", Destination: `/usr/local/bin/.kintsugi-enable-docker-${nonce}`, Name: "mounted-helper", RW: true });
  if (collision === "tmpfs-helper") source.HostConfig.Tmpfs = { [`/usr/local/bin/.kintsugi-enable-docker-${nonce}`]: "" };
  const containers = new Map([[source.Id, source]]);
  let copied = false;
  const engine = Bun.serve({ unix: socket, async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/info") return Response.json({ Driver: "erofs" });
    if (url.pathname === `/containers/${source.Id}/export`) return new Response("workspace writable layer");
    if (url.pathname === "/images/create") return new Response("");
    if (url.pathname.startsWith("/images/")) return new Response(null, { status: 204 });
    if (url.pathname === "/containers/create") {
      // SAFETY: The mock Docker endpoint receives only the replacement body produced by this test.
      const body = await request.json() as ReturnType<typeof fixture>["HostConfig"] & { Image: string; Labels: Record<string, string>; Entrypoint: string[]; Cmd: string[]; HostConfig: ReturnType<typeof fixture>["HostConfig"]; };
      candidate.Name = `/${url.searchParams.get("name")}`;
      candidate.Image = body.Image;
      candidate.Config = { ...source.Config, Labels: body.Labels, Entrypoint: body.Entrypoint, Cmd: body.Cmd };
      candidate.HostConfig = body.HostConfig.Privileged ? body.HostConfig : {
        ...body.HostConfig,
        MaskedPaths: ["/proc/acpi", "/proc/asound", "/proc/interrupts", "/proc/kcore", "/proc/keys", "/proc/latency_stats", "/proc/sched_debug", "/proc/scsi", "/proc/timer_list", "/proc/timer_stats", "/sys/devices/virtual/powercap", "/sys/firmware", "/sys/devices/system/cpu/cpu0/thermal_throttle"],
        ReadonlyPaths: ["/proc/bus", "/proc/fs", "/proc/irq", "/proc/sys", "/proc/sysrq-trigger"],
      };
      containers.set(candidate.Id, candidate);
      return Response.json({ Id: candidate.Id }, { status: 201 });
    }
    if (request.method === "HEAD" && url.pathname.endsWith("/archive")) {
      const path = url.searchParams.get("path");
      if (path === null) return new Response(null, { status: 400 });
      const stat = (mode: number, linkTarget?: string) => new Response(null, { headers: { "X-Docker-Container-Path-Stat": btoa(JSON.stringify({ name: path.slice(path.lastIndexOf("/") + 1), mode, linkTarget })) } });
      const parents = new Set(["/usr", "/usr/local", "/usr/local/bin", "/etc", "/etc/kintsugi", "/etc/systemd", "/etc/systemd/system", "/data", "/work", "/config"]);
      if (collision === "parent" && path === "/usr/local/bin") return stat(134218239, "/work/bin");
      if (collision === "helper" && path === candidate.Config.Entrypoint[0]) return stat(493);
      if (collision === "unit" && path === "/etc/systemd/system/docker.socket") return stat(420);
      if (parents.has(path)) return stat(2147484141);
      if (path === "/etc/kintsugi/docker-support") return stat(420);
      return new Response(null, { status: 404 });
    }
    const key = url.pathname.split("/")[2];
    if (!key) return new Response(null, { status: 400 });
    const container = containers.get(key) ?? [...containers.values()].find(entry => entry.Name === `/${key}`);
    if (!container) return new Response(null, { status: 404 });
    if (request.method === "GET") return Response.json(container);
    if (request.method === "DELETE") {
      containers.delete(container.Id);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 400 });
  } });
  try {
    const standardBootstrap = await readFile(join(process.cwd(), "packages/workspace-image/rootfs/usr/local/bin/kintsugi-workspace-init"), "utf8");
    const replacement = createWorkspaceDeviceReplacer({ directory, socket, copy: async () => { copied = true; }, readContainerFile: convertedDisable ? async (_container, path) => path === "/usr/local/bin/kintsugi-workspace-init" ? standardBootstrap : dockerMigrationEntrypointScript(`/etc/kintsugi/.kintsugi-docker-migration-${nonce}`) : undefined });
    const operation = convertedDisable ? replacement.disableDocker(id, source.Id) : replacement.enableDocker(id, source.Id);
    await expect(operation).rejects.toThrow(collision === "parent" ? "Unsafe replacement destination parent" : collision === "unit" ? "custom unit" : collision === "historical-helper" || collision === "tmpfs-helper" ? "mount overlaps" : "already exists");
    expect(copied).toBe(false);
    expect([...containers.values()].map(container => container.Id)).toEqual([source.Id]);
    expect(await replacement.pending(id)).toBe(false);
  } finally { await engine.stop(true); await rm(directory, { recursive: true, force: true }); }
});

for (const prepared of [false, true]) {
  test(`recovery ${prepared ? "completes a prepared swap" : "discards an incomplete candidate"}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "kintsugi-device-recovery-"));
    const source = { ...fixture(), Name: prepared ? `/${workspaceDeviceBackupPrefix}${nonce}` : `/kintsugi-${id}` };
    const target = { ...fixture(), Id: "b".repeat(64), Name: `/${workspaceDeviceCandidatePrefix}${nonce}`, Config: { ...fixture().Config, Labels: { ...fixture().Config.Labels, "com.kintsugi.device-replacement": nonce } } };
    const containers = new Map([[source.Id, source], [target.Id, target]]);
    const socket = join(directory, "docker.sock");
    const engine = Bun.serve({ unix: socket, fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.startsWith("/images/")) return new Response(null, { status: 204 });
      const key = url.pathname.split("/")[2]!;
      const container = containers.get(key) ?? [...containers.values()].find(entry => entry.Name === `/${key}`);
      if (!container) return new Response(null, { status: 404 });
      if (request.method === "GET") return Response.json(container);
      if (request.method === "POST" && url.pathname.endsWith("/rename")) container.Name = `/${url.searchParams.get("name")}`;
      else if (request.method === "DELETE" && url.searchParams.get("v") === "false") containers.delete(container.Id);
      else return new Response(null, { status: 400 });
      return new Response(null, { status: 204 });
    } });
    try {
      await Bun.write(join(directory, `${id}.json`), JSON.stringify({ source: source.Id, target: prepared ? target.Id : undefined, nonce }));
      const replacement = createWorkspaceDeviceReplacer({ directory, socket });
      await replacement.recoverAll();
      expect(await replacement.pending(id)).toBe(false);
      expect([...containers.values()].map(({ Id, Name }) => [Id, Name])).toEqual([[prepared ? target.Id : source.Id, `/kintsugi-${id}`]]);
      await replacement.recoverAll();
      expect(containers.size).toBe(1);
    } finally { await engine.stop(true); await rm(directory, { recursive: true, force: true }); }
  });
}

test("a canonical privileged target with failed source retirement remains recoverable and retryable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kintsugi-container-retire-retry-"));
  const source = { ...fixture(), Name: `/${workspaceDeviceBackupPrefix}${nonce}` };
  const target = { ...fixture(), Id: "b".repeat(64), Name: `/kintsugi-${id}`, HostConfig: { ...fixture().HostConfig, Privileged: true }, Config: { ...fixture().Config, Labels: { ...fixture().Config.Labels, "com.kintsugi.device-replacement": nonce } } };
  const containers = new Map([[source.Id, source], [target.Id, target]]);
  const socket = join(directory, "docker.sock");
  let refuseDelete = true;
  const engine = Bun.serve({ unix: socket, fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/images/")) return new Response(null, { status: 204 });
    const container = containers.get(url.pathname.split("/")[2]!) ?? [...containers.values()].find(entry => entry.Name === `/${url.pathname.split("/")[2]}`);
    if (!container) return new Response(null, { status: 404 });
    if (request.method === "GET") return Response.json(container);
    if (request.method === "DELETE") {
      if (refuseDelete) return new Response("fixture retirement refused", { status: 500 });
      containers.delete(container.Id);
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 400 });
  } });
  try {
    await Bun.write(join(directory, `${id}.json`), JSON.stringify({ source: source.Id, target: target.Id, nonce }));
    const replacement = createWorkspaceDeviceReplacer({ directory, socket });
    await expect(replacement.recover(id)).rejects.toThrow("retirement refused");
    expect(await replacement.pending(id)).toBe(true);
    refuseDelete = false;
    await replacement.recover(id);
    expect([...containers.values()].map(container => [container.Id, container.Name])).toEqual([[target.Id, `/kintsugi-${id}`]]);
    expect(await replacement.pending(id)).toBe(false);
  } finally { await engine.stop(true); await rm(directory, { recursive: true, force: true }); }
});

for (const driver of ["erofs", "overlayfs"]) test(`a ${driver} filesystem import error leaves the original workspace untouched`, async () => {
  const directory = await mkdtemp(join(tmpdir(), "kintsugi-erofs-import-"));
  const socket = join(directory, "docker.sock");
  const original = fixture();
  const source = { ...original, Name: `/kintsugi-${id}`, Config: { ...original.Config, Labels: { ...original.Config.Labels, [workspaceUsbLabel]: "cable", [workspaceUsbGrantLabel]: "prior" } } };
  const calls: string[] = [];
  const engine = Bun.serve({ unix: socket, async fetch(request) {
    const url = new URL(request.url);
    calls.push(`${request.method} ${url.pathname}`);
    if (url.pathname === "/info") return Response.json({ Driver: driver, ContainerdCommit: { ID: "engine+erofs-commit" } });
    if (url.pathname === `/containers/${source.Id}/json`) return Response.json(source);
    if (url.pathname === `/containers/${source.Id}/export`) return new Response("root filesystem stream");
    if (url.pathname === "/images/create") {
      expect(await request.text()).toBe("root filesystem stream");
      expect(url.searchParams.get("fromSrc")).toBe("-");
      return Response.json({ error: "fixture import refused" });
    }
    return new Response(null, { status: 404 });
  } });
  try {
    const replacement = createWorkspaceDeviceReplacer({ directory, socket });
    await expect(replacement.replace(id, source.Id, { usb: null })).rejects.toThrow("fixture import refused");
    expect(await replacement.pending(id)).toBe(false);
    expect(calls).not.toContain("POST /containers/create");
    expect(calls.some(call => call.startsWith(`DELETE /containers/${source.Id}`))).toBe(false);
  } finally { await engine.stop(true); await rm(directory, { recursive: true, force: true }); }
});


test("device edits preserve unrelated IDs even when Docker groups them into the same CDI request", () => {
  const original = fixture();
  const gpu = "fixture.dev/gpu=render";
  const other = "fixture.dev/other=device";
  const usb = usbCdiDevice(id);
  const existing = { ...original, Config: { ...original.Config, Labels: { ...original.Config.Labels, [workspaceGpuLabel]: "render", [workspaceGpuCdiLabel]: gpu } }, HostConfig: { ...original.HostConfig, DeviceRequests: [{ Driver: "cdi", DeviceIDs: [gpu, usb, other] }] } };
  expect(replacementConfiguration(existing, id, { gpu: null }, { gpu: [], usb: [] }, nonce, "snapshot").body.HostConfig.DeviceRequests).toEqual([{ Driver: "cdi", DeviceIDs: [usb, other] }]);
  expect(replacementConfiguration(existing, id, { usb: null }, { gpu: [], usb: [] }, nonce, "snapshot").body.HostConfig.DeviceRequests).toEqual([{ Driver: "cdi", DeviceIDs: [gpu, other] }]);
  const legacy = { ...existing, Config: { ...existing.Config, Labels: { ...original.Config.Labels, [workspaceGpuLabel]: "render" } } };
  expect(() => replacementConfiguration(legacy, id, { gpu: null }, { gpu: [], usb: [] }, nonce, "snapshot")).toThrow("Cannot distinguish");
});
