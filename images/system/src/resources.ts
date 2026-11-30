import { createWorkspaceSwapControl } from "./workspace-swap.ts";
import { workspaceUsbCdiDirectory } from "../../../packages/shared/src/workspace-usb.ts";
import { workspaceGpuCdiRuntimeDirectory } from "../../../packages/shared/src/workspace-gpu.ts";
import { availableParallelism } from "node:os";
import { effectiveCpu } from "../../../packages/host/src/system/sampler.ts";
import { existsSync } from "node:fs";
import { chown, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { readTextIfExists, writeJsonAtomic } from "../../../packages/core/src/index.ts";
import { readStorageDriver } from "../../../packages/core/src/storage-driver.ts";
const GiB = 1024 ** 3;
const budgetFile = "/data/supervisor/system-resource-policy.json";
const budgetSchema = Type.Object({ memory: Type.Integer({ minimum: 3 * GiB }), memorySwap: Type.Integer({ minimum: 3 * GiB }), nanoCpus: Type.Integer({ minimum: 1 }), pids: Type.Integer({ minimum: 2048 }) });
export function defaultSystemMemory(total: number, available: number, current: number) { return Math.floor(Math.min(total, available + current) * 0.75); }
export function resourcePolicy(memory: number, pids: number) {
  if (memory < 3 * GiB)
    throw new Error(
      "Kintsugi System requires at least 3 GiB effective memory for management and workloads",
    );
  if (pids < 2048)
    throw new Error(
      "Kintsugi System requires an effective process limit of at least 2048",
    );
  const reserve = Math.min(4 * GiB, Math.max(GiB, Math.ceil(memory * 0.2)));
  const max = Math.floor(memory - reserve);
  return {
    memory: max,
    reserve,
    pids: Math.min(8192, pids - 1024),
  };
}
export async function initializeResources() {
  const membership = await readFile("/proc/self/cgroup", "utf8");
  const relative = membership
    .trim()
    .split("\n")
    .find((line) => line.startsWith("0::"))
    ?.slice(3);
  if (!relative || relative === "/")
    throw new Error(
      "System requires cgroup v2 with --cgroupns=host inside its own container cgroup",
    );
  const root = join("/sys/fs/cgroup", relative);
  const required = ["cpu", "memory", "pids", "io"];
  const available = (await readFile(join(root, "cgroup.controllers"), "utf8"))
    .trim()
    .split(/\s+/);
  for (const name of required)
    if (!available.includes(name))
      throw new Error(`System cgroup controller unavailable: ${name}`);
  const meminfo = await readFile("/proc/meminfo", "utf8");
  let memory = Number(meminfo.match(/^MemTotal:\s+(\d+)/m)![1]) * 1024;
  let pids = Infinity;
  for (let path = root; ; path = dirname(path)) {
    for (const [name, apply] of [
      [
        "memory.max",
        (value: number) => {
          memory = Math.min(memory, value);
        },
      ],
      [
        "pids.max",
        (value: number) => {
          pids = Math.min(pids, value);
        },
      ],
    ] as const) {
      if (path !== "/sys/fs/cgroup") {
        const value = (await readFile(join(path, name), "utf8")).trim();
        if (value !== "max") apply(Number(value));
      }
    }
    if (path === "/sys/fs/cgroup") break;
  }
  const cpuLimits: string[] = [];
  for (let path = root; path !== "/sys/fs/cgroup"; path = dirname(path)) cpuLimits.push(await readFile(join(path, "cpu.max"), "utf8"));
  let effectiveCpus = effectiveCpu(cpuLimits, availableParallelism());
  // Older host installers do not set Docker limits. Establish a finite boundary before starting the inner daemon.
  const savedText = await readTextIfExists(budgetFile);
  const saved = savedText === undefined ? undefined : Value.Parse(budgetSchema, JSON.parse(savedText));
  if ((await readFile(join(root, "memory.max"), "utf8")).trim() === "max") {
    const availableMemory = Number(meminfo.match(/^MemAvailable:\s+(\d+)/m)![1]) * 1024;
    const currentMemory = Number(await readFile(join(root, "memory.current"), "utf8"));
    memory = Math.min(saved?.memory ?? memory, defaultSystemMemory(memory, availableMemory, currentMemory));
    resourcePolicy(memory, pids);
    await writeFile(join(root, "memory.max"), String(memory));
  }
  let swap = 0;
  const swapLimitFile = join(root, "memory.swap.max");
  const systemSwapSupported = existsSync(swapLimitFile);
  if (systemSwapSupported) {
    const limit = (await readFile(swapLimitFile, "utf8")).trim();
    swap = limit === "max" ? Math.max(0, (saved?.memorySwap ?? memory) - memory) : Number(limit);
    await writeFile(swapLimitFile, String(swap));
    const applied = (await readFile(swapLimitFile, "utf8")).trim();
    if (applied !== String(swap)) console.warn(`System swap policy drift at bootstrap: expected ${swap}, effective ${applied}`);
  }
  if (cpuLimits[0]!.startsWith("max")) {
    effectiveCpus = Math.min(saved ? saved.nanoCpus / 1e9 : Infinity, Math.max(0.25, effectiveCpus * 0.75));
    await writeFile(join(root, "cpu.max"), String(Math.floor(effectiveCpus * 100000)) + " 100000");
  }
  if (!Number.isFinite(pids)) { pids = saved?.pids ?? 8192; await writeFile(join(root, "pids.max"), String(pids)); }
  const policy = resourcePolicy(memory, pids);
  await writeJsonAtomic(budgetFile, { memory, memorySwap: memory + swap, nanoCpus: Math.floor(effectiveCpus * 1e9), pids }, { mode: 0o600 });
  const management = join(root, "management");
  const workloads = join(root, "workloads");
  const processes = join(management, "processes");
  await mkdir(processes, { recursive: true });
  // docker exec can race bootstrap. Once PID 1 has moved, new execs follow it;
  // drain any exec that started against the old root before enabling controllers.
  const controllers = required.map((name) => `+${name}`).join(" ");
  for (let attempt = 0; ; attempt++) {
    for (const pid of (await readFile(join(root, "cgroup.procs"), "utf8"))
      .trim()
      .split(/\s+/)
      .filter(Boolean)) {
      try {
        await writeFile(join(processes, "cgroup.procs"), pid);
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
      }
    }
    try {
      await writeFile(join(root, "cgroup.subtree_control"), controllers);
      break;
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EBUSY") || attempt === 49)
        throw error;
      await Bun.sleep(100);
    }
  }
  await writeFile(join(management, "cgroup.subtree_control"), controllers);
  await mkdir(workloads, { recursive: true });
  await writeFile(join(workloads, "cgroup.subtree_control"), controllers);
  for (const [group, weight] of [
    [management, 1000],
    [workloads, 100],
  ] as const) {
    await writeFile(join(group, "cpu.weight"), String(weight));
    // Docker Desktop exposes the io controller without a proportional-I/O
    // scheduler. CPU and memory protection still apply on those kernels.
    if (existsSync(join(group, "io.weight"))) {
      await writeFile(join(group, "io.weight"), `default ${weight}`);
    } else {
      console.info(`I/O weight protection unavailable for ${group}; CPU and memory protection remain enabled`);
    }
  }
  await writeFile(join(management, "memory.low"), String(policy.reserve));
  await writeFile(join(workloads, "memory.max"), String(policy.memory));
  // Throttling this ancestor stalls gateways and workspace initialization too.
  // Keep the hard bound; terminal workloads carry a higher OOM score.
  await writeFile(join(workloads, "memory.high"), "max");
  // Kernels built without swap support (e.g. smolvm) omit the swap controls;
  // there is nothing to prohibit there.
  if (existsSync(join(workloads, "memory.swap.max"))) {
    await writeFile(join(workloads, "memory.swap.max"), String(Math.floor(swap * 0.8)));
  } else {
    console.info("Swap controls unavailable; this kernel has no swap to limit");
  }
  await writeFile(join(workloads, "pids.max"), String(policy.pids));
  await mkdir(join(workloads, "commands"), { recursive: true });
  const buildClients = join(workloads, "build-clients");
  await mkdir(buildClients, { recursive: true });
  // The app runs as uid 1000. cgroup v2 migration requires destination and
  // common-ancestor cgroup.procs permissions; no controller files are delegated.
  await chown(join(root, "cgroup.procs"), 1000, 1000);
  await chown(join(workloads, "cgroup.procs"), 1000, 1000);
  await chown(join(buildClients, "cgroup.procs"), 1000, 1000);
  await chown(join(workloads, "commands", "cgroup.procs"), 1000, 1000);
  const result = {
    resourceControlVersion: 1,
    swapBudget: Math.floor(swap * 0.8),
    systemSwapLimit: systemSwapSupported ? swap : undefined,
    swapSupported: existsSync(join(workloads, "memory.swap.max")),
    effectiveCpus,
    workloadsCgroupParent: `${relative}/workloads`,
    managementCgroupParent: `${relative}/management/apps`,
    commandsCgroup: join(workloads, "commands"),
    buildClientsCgroup: buildClients,
    buildClientsCgroupParent: `${relative}/workloads/build-clients`,
    buildClientNetworkPolicy: 1,
    policy,
    effectiveMemory: memory,
  };
  await mkdir("/run/kintsugi-system", { recursive: true });
  await writeFile("/run/kintsugi-system/resources.json", JSON.stringify(result));
  const config = JSON.parse(await readFile("/etc/docker/daemon.json", "utf8"));
  config["cdi-spec-dirs"] = ["/etc/cdi", "/var/run/cdi", workspaceGpuCdiRuntimeDirectory, workspaceUsbCdiDirectory];
  config["storage-driver"] = await readStorageDriver("/data/supervisor/storage.json");
  config["cgroup-parent"] = result.workloadsCgroupParent;
  config["exec-opts"] = ["native.cgroupdriver=cgroupfs"];
  // Each workspace needs one container address, not Docker's default /16.
  // Keep this private-daemon policy separate from the host and workspace daemons.
  config["default-address-pools"] = [{ base: "172.16.0.0/12", size: 24 }];
  await writeFile("/run/kintsugi-system/daemon.json", JSON.stringify(config));
  return { ...result, swapControl: createWorkspaceSwapControl({ system: root, workloads, defaultSystemSwap: swap }) };
}
