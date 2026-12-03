import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceBaseImageLabel, workspaceDeviceAuthorizationLabel, workspaceDeviceBackupPrefix, workspaceDeviceCandidatePrefix, workspaceDeviceVolumesLabel, workspaceGpuCdiLabel, workspaceGpuLabel } from "../../../packages/shared/src/workspace-devices.ts";
import { workspaceMaliGpu as mali } from "../../../packages/shared/src/workspace-gpu.ts";
import { usbCdiDevice, workspaceUsbGrantLabel, workspaceUsbLabel } from "../../../packages/shared/src/workspace-usb.ts";
import { createWorkspaceDeviceReplacer, dockerReplacementConfiguration, replacementConfiguration } from "./workspace-device-replacement.ts";

const id = "existing";
const nonce = "1".repeat(32);
const anonymous = "a".repeat(64);
const fixture = () => ({
  Id: "a".repeat(64), Name: `/${id}`, Image: "sha256:original",
  Config: { Labels: { "com.kintsugi.type": "workspace", "com.kintsugi.workspace-id": id, "keep": "metadata" }, Env: ["USER=agent"], Entrypoint: ["/usr/local/bin/kintsugi-workspace-init"], Cmd: ["/usr/local/bin/kintsugi-workspace-init"] },
  State: { Running: false, Paused: false, Restarting: false },
  HostConfig: { Privileged: false, Memory: 123456, PidsLimit: 512, NetworkMode: "original", SecurityOpt: ["writable-cgroups=true"], Mounts: [{ Type: "volume", Target: "/data" }, { Type: "bind", Source: "/host/work", Target: "/work", BindOptions: { Propagation: "rslave" } }], Devices: [], DeviceRequests: [] },
  Mounts: [{ Type: "volume", Name: anonymous, Destination: "/data", RW: true }, { Type: "volume", Name: "implicit-image-volume", Destination: "/config", RW: false }],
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
    { Type: "bind", Source: "/host/work", Target: "/work", BindOptions: { Propagation: "rslave" } },
    { Type: "volume", Source: "implicit-image-volume", Target: "/config", ReadOnly: true, VolumeOptions: { NoCopy: true } },
  ]);
  expect(original.HostConfig.Mounts[0]).toEqual({ Type: "volume", Target: "/data" });
});

test("enabling Docker preserves the active container configuration and privileged runtime contract", () => {
  const original = fixture();
  const result = dockerReplacementConfiguration(original, id, nonce, "private-snapshot");
  expect(result.body).toMatchObject({
    Image: "private-snapshot",
    Env: ["USER=agent"], Entrypoint: ["/usr/local/bin/kintsugi-enable-docker"], Cmd: [],
    Labels: { keep: "metadata", [workspaceBaseImageLabel]: "sha256:original", [workspaceDeviceVolumesLabel]: `${anonymous},implicit-image-volume` },
    HostConfig: { Privileged: true, Memory: 123456, PidsLimit: 512, SecurityOpt: [], NetworkMode: "original" },
    NetworkingConfig: { EndpointsConfig: { original: { Aliases: ["alias"] } } },
  });
  expect(result.body.HostConfig.Mounts).toEqual([
    { Type: "volume", Source: anonymous, Target: "/data", VolumeOptions: { NoCopy: true } },
    { Type: "bind", Source: "/host/work", Target: "/work", BindOptions: { Propagation: "rslave" } },
    { Type: "volume", Source: "implicit-image-volume", Target: "/config", ReadOnly: true, VolumeOptions: { NoCopy: true } },
  ]);
  expect(original.HostConfig.Privileged).toBe(false);
});

test("Docker enablement refuses existing limited grants and cannot be applied twice", () => {
  const original = fixture();
  expect(() => dockerReplacementConfiguration({ ...original, Config: { ...original.Config, Labels: { ...original.Config.Labels, [workspaceGpuLabel]: "render" } } }, id, nonce, "snapshot")).toThrow("limited GPU and USB grants");
  expect(() => dockerReplacementConfiguration({ ...original, Config: { ...original.Config, Labels: { ...original.Config.Labels, [workspaceUsbLabel]: "cable" } } }, id, nonce, "snapshot")).toThrow("limited GPU and USB grants");
  expect(() => dockerReplacementConfiguration({ ...original, HostConfig: { ...original.HostConfig, Privileged: true } }, id, nonce, "snapshot")).toThrow("already enabled");
  expect(() => dockerReplacementConfiguration({ ...original, Config: { ...original.Config, Cmd: ["/custom/start"] } }, id, nonce, "snapshot")).toThrow("unsupported startup command");
  expect(() => dockerReplacementConfiguration({ ...original, Mounts: [...original.Mounts, { Type: "bind", Destination: "/usr/local/bin", RW: true }] }, id, nonce, "snapshot")).toThrow("overlaps the Docker enablement files");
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

test("Docker replacement commits the enabled marker, writable snapshot and one recoverable canonical container", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kintsugi-docker-replacement-"));
  const socket = join(directory, "docker.sock");
  const source = { ...fixture(), Name: `/kintsugi-${id}` };
  const containers = new Map([[source.Id, source]]);
  let copiedMarker = "";
  const engine = Bun.serve({ unix: socket, async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/info") return Response.json({ Driver: "erofs" });
    if (url.pathname === `/containers/${source.Id}/export`) return new Response("workspace writable layer");
    if (url.pathname === "/images/create") return new Response("");
    if (url.pathname.startsWith("/images/")) return new Response(null, { status: 204 });
    if (url.pathname === "/containers/create") {
      // SAFETY: This mock boundary accepts only the create body emitted by replacementConfiguration in this test.
      const body = await request.json() as ReturnType<typeof fixture>["HostConfig"] & { Image: string; Labels: Record<string, string>; Entrypoint: string[]; Cmd: string[]; HostConfig: ReturnType<typeof fixture>["HostConfig"]; };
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
      async copy(copySource, destination) {
        expect(destination).toBe(`${"b".repeat(64)}:/`);
        copiedMarker = await Bun.file(join(copySource, "etc", "kintsugi", "docker-support")).text();
        expect(await Bun.file(join(copySource, "usr", "local", "bin", "kintsugi-enable-docker")).text()).toContain("rm -f /etc/systemd/system/docker.socket");
      },
    });
    await replacement.enableDocker(id, source.Id);
    expect(copiedMarker).toBe("enabled\n\n");
    expect([...containers.values()].map(container => ({ id: container.Id, name: container.Name, privileged: container.HostConfig.Privileged, entrypoint: container.Config.Entrypoint, command: container.Config.Cmd }))).toEqual([{ id: "b".repeat(64), name: `/kintsugi-${id}`, privileged: true, entrypoint: ["/usr/local/bin/kintsugi-enable-docker"], command: [] }]);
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

for (const driver of ["erofs", "overlayfs"]) test(`a ${driver} filesystem import error leaves the original workspace untouched`, async () => {
  const directory = await mkdtemp(join(tmpdir(), "kintsugi-erofs-import-"));
  const socket = join(directory, "docker.sock");
  const original = fixture();
  const source = { ...original, Name: `/kintsugi-${id}`, Config: { ...original.Config, Labels: { ...original.Config.Labels, [workspaceUsbLabel]: "cable", [workspaceUsbGrantLabel]: "prior" } } };
  const calls: string[] = [];
  const engine = Bun.serve({ unix: socket, async fetch(request) {
    const url = new URL(request.url);
    calls.push(`${request.method} ${url.pathname}`);
    if (url.pathname === "/info") return Response.json({ Driver: driver });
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
