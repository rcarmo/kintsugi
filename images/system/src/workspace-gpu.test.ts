import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseWorkspaceGpuConfig } from "../../../packages/shared/src/workspace-gpu.ts";
import { cdiDeviceNames, gpuDeviceGroup, resolveGpuProfiles, stageGpuCdiSpecs, supportedMaliRuntime } from "./workspace-gpu.ts";

const config = (...profiles: object[]) => parseWorkspaceGpuConfig(JSON.stringify({ version: 1, profiles }));

describe("System GPU profiles", () => {
  test("refuses arbitrary devices, mounts, duplicate IDs and mixed profile types", () => {
    const base = { id: "render0", label: "Render GPU", devices: ["/dev/dri/renderD128"] };
    for (const device of ["/dev/sda", "/dev/dri/card0", "/dev/kvm", "/dev/dri/../mem", "/dev/dri/renderD128:rw"]) expect(() => config({ ...base, devices: [device] })).toThrow();
    expect(() => config(base, base)).toThrow();
    expect(() => config({ ...base, cdi: "nvidia.com/gpu=0" })).toThrow();
    expect(() => config({ ...base, mounts: ["/:/host"] })).toThrow();
  });

  test("only passes character devices with usable non-root permissions", () => {
    const stat = { isCharacterDevice: () => true, rdev: 0, mode: 0o666, gid: 0 };
    expect(gpuDeviceGroup(stat)).toBeUndefined();
    expect(gpuDeviceGroup({ ...stat, mode: 0o660, gid: 108 })).toBe(108);
    expect(() => gpuDeviceGroup({ ...stat, isCharacterDevice: () => false })).toThrow("character device");
    for (const mode of [0o600, 0o444, 0o660]) expect(() => gpuDeviceGroup({ ...stat, mode })).toThrow("non-root");
  });

  test("publishes only resolved profiles and keeps one broken profile from hiding the others", async () => {
    const profiles = config(
      { id: "render0", label: "AMD render and compute", devices: ["/dev/dri/renderD128", "/dev/kfd"] },
      { id: "cuda0", label: "Nvidia 0", cdi: "nvidia.com/gpu=GPU-abcd-1234" },
      { id: "badcdi", label: "Missing GPU", cdi: "vendor.com/gpu=missing" },
      { id: "missing", label: "Absent node", devices: ["/dev/dri/renderD129"] },
      { id: "wrongmali", label: "Wrong Mali target", devices: ["/dev/dri/renderD128"], runtime: "mali-r53p0" },
      { id: "mali", label: "Mali", devices: ["/dev/mali0"], runtime: "mali-r53p0" },
    );
    const rejected: string[] = [];
    let staged = 0;
    const ready = await resolveGpuProfiles(profiles, {
      inspect: async path => { if (path.endsWith("129")) throw new Error("ENOENT"); return path === "/dev/mali0" ? undefined : 108; },
      stageMali: async () => { staged++; },
      hasCdi: async name => name.startsWith("nvidia.com/"),
      unavailable: id => rejected.push(id),
    });
    expect(ready).toEqual([
      { id: "render0", label: "AMD render and compute", devices: ["/dev/dri/renderD128", "/dev/kfd"], groups: [108] },
      { id: "cuda0", label: "Nvidia 0", cdi: "nvidia.com/gpu=GPU-abcd-1234" },
      { id: "mali", label: "Mali", devices: ["/dev/mali0"], runtime: "mali-r53p0", groups: [] },
    ]);
    expect(rejected).toEqual(["badcdi", "missing", "wrongmali"]);
    expect(staged).toBe(1);
  });

  test("matches CDI device names in JSON or YAML and keeps the Mali ABI check specific", () => {
    const json = `{"cdiVersion":"0.6.0","kind":"vendor.com/gpu","devices":[{"name":"0","containerEdits":{}}]}`;
    expect(cdiDeviceNames(json, "json")).toEqual(["vendor.com/gpu=0"]);
    expect(cdiDeviceNames(json.replace("vendor.com/gpu", "kintsugi.dev/usb"), "json")).toEqual([]);
    expect(cdiDeviceNames("kind: vendor.com/gpu\ndevices:\n  - name: '1'\n", "yaml")).toEqual(["vendor.com/gpu=1"]);
    const info = "Mali-G720-Immortalis 10 cores r0p0";
    const version = "r53p0-00eac0 (UK version 1.36)\n";
    expect(supportedMaliRuntime("arm64", info, version)).toBe(true);
    expect(supportedMaliRuntime("arm64", info, "r54p1")).toBe(false);
    expect(supportedMaliRuntime("x64", info, version)).toBe(false);
  });
});


test("operator GPU CDI staging never publishes specs with Kintsugi’s USB kind to Docker", async () => {
  const root = await mkdtemp(join(tmpdir(), "kintsugi-gpu-cdi-test-"));
  try {
    const input = join(root, "operator"), staged = join(root, "managed");
    await mkdir(input);
    const spec = (kind: string) => JSON.stringify({ cdiVersion: "0.6.0", kind, devices: [{ name: "0" }] });
    await writeFile(join(input, "gpu.json"), spec("nvidia.com/gpu"));
    await writeFile(join(input, "usb.json"), spec("kintsugi.dev/usb"));
    expect(await stageGpuCdiSpecs(input, staged)).toEqual(new Set(["nvidia.com/gpu=0"]));
    expect(await readdir(staged)).toEqual(["gpu.json"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
