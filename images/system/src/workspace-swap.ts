import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { maximumSharedSwap } from "../../../packages/shared/src/workspace-resources.ts";

// Keep one fifth of the installation's allowance outside the workload group.
const MiB = 1024 ** 2;
const workloadShare = (swap: number) => Math.floor(swap * 4 / (5 * MiB)) * MiB;

export function createWorkspaceSwapControl({ system, workloads, defaultSystemSwap, cgroupRoot = "/sys/fs/cgroup", meminfo = "/proc/meminfo" }: {
  system: string; workloads: string; defaultSystemSwap: number; cgroupRoot?: string; meminfo?: string;
}) {
  const systemLimit = join(system, "memory.swap.max");
  const workloadLimit = join(workloads, "memory.swap.max");
  if (!existsSync(systemLimit) || !existsSync(workloadLimit)) return;
  async function limit(path: string) {
    const value = (await readFile(path, "utf8")).trim();
    if (value === "max") return Infinity;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Invalid Linux swap limit");
    return Number(value);
  }
  async function systemCapacity() {
    const swap = (await readFile(meminfo, "utf8")).match(/^SwapTotal:\s+(\d+) kB$/m);
    if (!swap) throw new Error("Could not read the host swap capacity");
    let capacity = Number(swap[1]) * 1024;
    // Change only System and its workload group, never an enclosing cgroup.
    for (let path = dirname(system); path !== cgroupRoot; path = dirname(path)) {
      if (path === dirname(path)) throw new Error("System cgroup is outside the swap controller");
      const cap = join(path, "memory.swap.max");
      if (existsSync(cap)) capacity = Math.min(capacity, await limit(cap));
    }
    return capacity;
  }
  const maximum = (capacity: number) => Math.min(maximumSharedSwap, workloadShare(capacity));
  let expectedSystem = defaultSystemSwap;
  return {
    systemLimit: () => expectedSystem,
    async inspect() {
      const [capacity, effective, system] = await Promise.all([systemCapacity(), limit(workloadLimit), limit(systemLimit)]);
      return { maximum: maximum(capacity), effective: Math.min(effective, system, capacity), automatic: workloadShare(Math.min(defaultSystemSwap, capacity)) };
    },
    async apply(requested: number | undefined, change?: { check(effective: number): Promise<void>; save(): Promise<void> }) {
      const capacity = await systemCapacity();
      if (change && requested !== undefined && requested > maximum(capacity)) throw new Error("Shared swap exceeds the host or enclosing cgroup capacity. Enable more swap on the host or choose a smaller limit.");
      const effective = requested === undefined ? workloadShare(Math.min(defaultSystemSwap, capacity)) : Math.min(requested, maximum(capacity));
      const enclosing = requested === undefined ? Math.min(defaultSystemSwap, capacity) : Math.ceil(effective * 5 / 4);
      await change?.check(effective);
      const [oldSystem, oldWorkloads] = await Promise.all([limit(systemLimit), limit(workloadLimit)]);
      if (change) {
        if (enclosing < oldSystem && enclosing < await limit(join(system, "memory.swap.current"))) throw new Error("System is using more swap than the new limit. Free swap before lowering the pool.");
        if (effective < oldWorkloads && effective < await limit(join(workloads, "memory.swap.current"))) throw new Error("Workloads are using more swap than the new pool. Free swap before lowering it.");
      }
      const changes = [[systemLimit, oldSystem, enclosing], [workloadLimit, oldWorkloads, effective]] as const;
      const ordered = enclosing < oldSystem ? [...changes].reverse() : [...changes];
      const applied: Array<{ path: string; previous: number }> = [];
      try {
        for (const [path, previous, next] of ordered) {
          if (previous === next) continue;
          await writeFile(path, String(next));
          applied.push({ path, previous });
          if (await limit(path) !== next) throw new Error("Linux did not apply the requested swap limit");
        }
        await change?.save();
      } catch (error) {
        const failures: Error[] = [];
        for (const { path, previous } of applied.reverse()) {
          try { await writeFile(path, previous === Infinity ? "max" : String(previous)); }
          catch (failure) { failures.push(new Error(`Could not restore ${path}`, { cause: failure })); }
        }
        if (failures.length) throw new AggregateError([error, ...failures], "Could not restore the previous Linux swap limits");
        throw error;
      }
      expectedSystem = enclosing;
      return effective;
    },
  };
}

export type WorkspaceSwapControl = NonNullable<ReturnType<typeof createWorkspaceSwapControl>>;
