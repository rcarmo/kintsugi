import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createWorkspaceSwapControl } from "./workspace-swap.ts";

const MiB = 1024 ** 2;
async function fixture(body: (fixture: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup();
  try { await body(f); } finally { await rm(f.directory, { recursive: true, force: true }); }
}
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "kintsugi-swap-policy-"));
  const system = join(directory, "ancestor", "system");
  const workloads = join(system, "workloads");
  const meminfo = join(directory, "meminfo");
  const ancestor = join(directory, "ancestor", "memory.swap.max");
  const read = (group: string, file = "memory.swap.max") => Bun.file(join(group, file)).text();
  const write = (group: string, value: number, file = "memory.swap.max") => Bun.write(join(group, file), String(value));
  await Bun.write(meminfo, "SwapTotal:       8388608 kB\n");
  await Bun.write(ancestor, String(5120 * MiB));
  await Promise.all([write(system, 0), write(workloads, 0), write(system, 0, "memory.swap.current"), write(workloads, 0, "memory.swap.current")]);
  const control = createWorkspaceSwapControl({ system, workloads, defaultSystemSwap: 0, meminfo, cgroupRoot: directory })!;
  return { directory, system, workloads, meminfo, ancestor, read, write, control };
}
const change = { check: async () => {}, save: async () => {} };

test("shared swap raises only System and the workload group, holding one fifth outside workloads", () => fixture(async f => {
  expect(await f.control.inspect()).toEqual({ automatic: 0, effective: 0, maximum: 4096 * MiB });
  expect(await f.control.apply(2048 * MiB, change)).toBe(2048 * MiB);
  expect(await f.read(f.workloads)).toBe(String(2048 * MiB));
  expect(await f.read(f.system)).toBe(String(2560 * MiB));
  expect(await Bun.file(f.ancestor).text()).toBe(String(5120 * MiB));
  await expect(f.control.apply(4097 * MiB, change)).rejects.toThrow("enclosing cgroup capacity");
  expect(await f.control.apply(undefined, change)).toBe(0);
  expect(await f.read(f.system)).toBe("0");
}));

test("boot applies a persisted setting up to current host capacity without erasing the preference", () => fixture(async f => {
  await Bun.write(f.meminfo, "SwapTotal:       1048576 kB\n");
  expect(await f.control.apply(2048 * MiB)).toBe(819 * MiB);
  expect(await f.control.inspect()).toMatchObject({ maximum: 819 * MiB, effective: 819 * MiB });
}));

test("live reductions refuse existing use and a failed save restores previous cgroup ceilings", () => fixture(async f => {
  await f.control.apply(1024 * MiB, change);
  await f.write(f.system, 600 * MiB, "memory.swap.current");
  await f.write(f.workloads, 550 * MiB, "memory.swap.current");
  await expect(f.control.apply(512 * MiB, change)).rejects.toThrow("Workloads are using more swap");
  await expect(f.control.apply(2048 * MiB, { ...change, async save() { throw new Error("fixture write failed"); } })).rejects.toThrow("fixture write failed");
  expect(await f.read(f.system)).toBe(String(1280 * MiB));
  expect(await f.read(f.workloads)).toBe(String(1024 * MiB));
  expect(f.control.systemLimit()).toBe(1280 * MiB);
}));
