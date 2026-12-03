import type { WorkspaceSwapControl } from "./workspace-swap.ts";
import { workspaceResourceDefaultsResourceVersion, workspaceSwapResourceVersion } from "../../../packages/shared/src/system-version.ts";
import { defaultWorkspaceDiskGiB } from "../../../packages/shared/src/workspace-disk.ts";
import { workspaceBaseImageLabel, workspaceDeviceAuthorizationLabel, workspaceGpuCdiLabel, workspaceGpuLabel, type WorkspaceDeviceChange } from "../../../packages/shared/src/workspace-devices.ts";
import { hasWorkspaceUsbGrant, workspaceUsbGrantLabel, workspaceUsbLabel } from "../../../packages/shared/src/workspace-usb.ts";
import { requireWorkspaceConfigurationCheckpoint, workspaceConfigurationLabel } from "../../../packages/workspace/src/container-lifecycle.ts";
import type { UsbAdmission } from "./workspace-usb.ts";
import { chown, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { readCgroupResourceCounter, unavailableResourceCounter, type ResourceCounter } from "../../../packages/core/src/resource-metrics.ts";
import { workspaceOomGroupKills } from "./workspace-oom-events.ts";
import { createKeyedOperationQueue, readTextIfExists, writeJsonAtomic } from "../../../packages/core/src/index.ts";
import { resourcePolicyVersion } from "../../../packages/shared/src/system-version.ts";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { workspaceDockerChangeSchema, workspaceResourceLimitsSchema, workspaceResourceChangeSchema, workspaceMemoryPolicyChangeSchema, workspaceMemoryPolicySchema, workspaceSharedSwapChangeSchema, type WorkspaceDockerChange, type WorkspaceSharedSwapChange, type WorkspaceMemoryPolicyChange, type WorkspaceMemoryPolicySnapshot, type WorkspaceResourceChange, type WorkspaceResourceSnapshot, type WorkspaceResourceUsage, type WorkspaceResourceLimits } from "../../../packages/shared/src/workspace-resources.ts";

const GiB = 1024 ** 3;
export function workspaceResourceDefaults(memory: number, cpus: number) {
  return { memory: Math.min(4 * GiB, Math.floor(memory / 2)), cpus: Math.max(0.25, Math.min(4, cpus)), pids: 1024 };
}
const limitsSchema = workspaceResourceLimitsSchema;
const recordSchema = Type.Object({ limits: limitsSchema, managed: Type.Optional(Type.Boolean()), pending: Type.Optional(Type.Boolean()), applyError: Type.Optional(Type.String()), desiredRunning: Type.Optional(Type.Boolean()), usbDetached: Type.Optional(Type.Literal(true)), usbAuthorization: Type.Optional(Type.String()), oomKills: Type.Integer({ minimum: 0 }), blockedAt: Type.Optional(Type.Number()), reason: Type.Optional(Type.String()), source: Type.Optional(Type.String()), containerId: Type.Optional(Type.String()), observedOom: Type.Optional(Type.Number()), lastOomExit: Type.Optional(Type.String()), exitCode: Type.Optional(Type.Integer()), restartCount: Type.Optional(Type.Integer()), finishedAt: Type.Optional(Type.String()), lastExitAt: Type.Optional(Type.String()), lastExitCode: Type.Optional(Type.Integer()) });
type RecordState = Static<typeof recordSchema>;
// Docker is a privileged external boundary. Do not return its Env/Cmd/Error or arbitrary image metadata in diagnostics.
const nullableDeviceIds = Type.Optional(Type.Union([Type.Array(Type.String()), Type.Null()]));
const deviceRequestSchema = Type.Object({ Driver: Type.Optional(Type.Union([Type.String(), Type.Null()])), DeviceIDs: nullableDeviceIds, Count: Type.Optional(Type.Integer()), Capabilities: Type.Optional(Type.Union([Type.Array(Type.Array(Type.String())), Type.Null()])), Options: Type.Optional(Type.Unknown()) });
const deviceSchema = Type.Object({ PathInContainer: Type.Optional(Type.Union([Type.String(), Type.Null()])), PathOnHost: Type.Optional(Type.Union([Type.String(), Type.Null()])) });
const inspectSchema = Type.Array(Type.Object({ Id: Type.String(), Name: Type.String(), Config: Type.Object({ Image: Type.Optional(Type.String()), ExposedPorts: Type.Optional(Type.Union([Type.Null(), Type.Record(Type.String(), Type.Unknown())])), Labels: Type.Union([Type.Null(), Type.Record(Type.String(), Type.String())]) }), State: Type.Object({ Running: Type.Boolean(), OOMKilled: Type.Boolean(), Pid: Type.Integer(), ExitCode: Type.Integer(), FinishedAt: Type.String(), StartedAt: Type.Optional(Type.String()), Status: Type.Optional(Type.String()) }), NetworkSettings: Type.Optional(Type.Object({ Networks: Type.Optional(Type.Record(Type.String(), Type.Object({ IPAddress: Type.Optional(Type.String()), GlobalIPv6Address: Type.Optional(Type.String()) }))), Ports: Type.Optional(Type.Union([Type.Null(), Type.Record(Type.String(), Type.Union([Type.Null(), Type.Array(Type.Object({ HostIp: Type.String(), HostPort: Type.String() }))]))])) })), RestartCount: Type.Integer(), HostConfig: Type.Object({ Privileged: Type.Optional(Type.Boolean()), Devices: Type.Optional(Type.Union([Type.Array(deviceSchema), Type.Null()])), DeviceRequests: Type.Optional(Type.Union([Type.Array(deviceRequestSchema), Type.Null()])), CpusetCpus: Type.Optional(Type.String()), RestartPolicy: Type.Optional(Type.Object({ Name: Type.String() })), Memory: Type.Number(), MemorySwap: Type.Number(), NanoCpus: Type.Number(), PidsLimit: Type.Union([Type.Null(), Type.Number()]) }) }));
type Container = Static<typeof inspectSchema>[number];
export function createWorkspaceResourceControl(options: { memory: number; cpus: number; replaceDevices?: (id: string, containerId: string, change: WorkspaceDeviceChange) => Promise<void>; admitDocker?: (id: string, containerId: string, enabled: boolean) => Promise<void>; continueDocker?: (id: string, containerId: string, enabled: boolean) => Promise<void>; enableDocker?: (id: string, containerId: string) => Promise<void>; disableDocker?: (id: string, containerId: string) => Promise<void>; deviceReplacementPending?: (id: string) => Promise<boolean>; pendingDeviceReplacements?: () => Promise<string[]>; recoverDeviceReplacement?: (id: string) => Promise<void>; usbGrantCurrent?: (id: string, labels: Record<string, string>, running: boolean) => Promise<boolean>; prepareUsbGrant?: (input: UsbAdmission) => Promise<boolean | undefined>; releaseUsbGrant?: (id: string, stillRunning?: boolean) => Promise<void>; pruneUsbGrants?: (ids: string[]) => Promise<void>; pids?: number; swap?: number; swapControl?: WorkspaceSwapControl; swapSupported?: boolean; systemMemory?: number; sample?: (container: Container) => Promise<WorkspaceResourceUsage>; cgroupParent: string; docker(...args: string[]): Promise<string>; meterDocker?(signal: AbortSignal, ...args: string[]): Promise<string>; file?: string; appData?: string; policyFile?: string; park?: (id: string) => Promise<void>; readOom?: (container: Container) => Promise<number>; now?: () => number }) {
  const deviceChanges = new Map<string, { token: symbol; dockerDirection?: "enable" | "disable"; done: Promise<void>; resolve: () => void }>();
  const dockerTransitionOwners = new Map<string, symbol>();
  const activeSnapshots = new Map<string, WorkspaceResourceSnapshot>();
  const activeIdentities = new Map<string, string>();
  const activeDockerDirections = new Map<string, "enable" | "disable">();
  const dockerChangeStates = new Map<string, { direction: "enable" | "disable"; pending: true } | { direction: "enable" | "disable"; pending: false; failure: string }>();
  let transitionHandoff = false;
  let handoffDrain: Promise<void> | undefined;
  const deviceChangePending = async (id: string) => deviceChanges.has(id) || await options.deviceReplacementPending?.(id) === true;
  const file = options.file ?? "/data/supervisor/workspace-resources.json";
  const workspaceMetadata = (id: string) => join(options.appData ?? "/data/app", "workspaces", id, "metadata");
  const persistedParked = (id: string) => Bun.file(join(workspaceMetadata(id), "parked")).exists();
  const baseDefaults = workspaceResourceDefaults(options.memory, options.cpus);
  const pidsCapacity = options.pids ?? 1024;
  const capacity = Math.floor(options.memory * 0.8); // Leave shared capacity for source readers and image builds.
  const policyFile = options.policyFile ?? join(options.appData ?? "/data/app", "workspace-resource-policy.json");
  let swapBudget = options.swap ?? 0;
  let configuredSharedSwap: number | undefined;
  let budget = capacity;
  let configuredMaximumMemory: number | undefined;
  let configuredDefaultMemory: number | undefined;
  let configuredDefaultCpus: number | undefined;
  let configuredDefaultAdditionalSwap: number | undefined;
  let configuredDefaultDiskGiB: number | undefined;
  let configuredDefaultPids: number | undefined;
  const defaults = { memory: baseDefaults.memory, cpus: baseDefaults.cpus, pids: Math.min(baseDefaults.pids, pidsCapacity), additionalSwap: 0, diskGiB: defaultWorkspaceDiskGiB };
  function refreshDefaults() {
    defaults.memory = Math.min(configuredDefaultMemory ?? baseDefaults.memory, budget);
    defaults.cpus = Math.floor(Math.min(configuredDefaultCpus ?? baseDefaults.cpus, options.cpus) * 1e9) / 1e9;
    defaults.additionalSwap = Math.min(configuredDefaultAdditionalSwap ?? 0, options.swapSupported === false ? 0 : swapBudget);
    defaults.diskGiB = configuredDefaultDiskGiB ?? defaultWorkspaceDiskGiB;
    defaults.pids = Math.min(configuredDefaultPids ?? baseDefaults.pids, pidsCapacity);
  }
  const serialize = createKeyedOperationQueue();
  // Track admitted starts until Docker reports them running, not capacity reservations.
  const pending = new Map<string, number>();
  const now = options.now ?? Date.now;
  let closing = false;
  let state: Record<string, RecordState>;
  async function workspaceTransition<T>(workspaceId: string, operation: (token: symbol) => Promise<T>, dockerDirection?: "enable" | "disable", settle?: (token: symbol) => void): Promise<T> {
    if (closing) throw new Error("System resource control is stopping");
    if (transitionHandoff) throw new Error("Wait for the installation update or rollback to finish");
    if (deviceChanges.has(workspaceId)) throw new Error("A workspace container change is already in progress");
    const token = Symbol(workspaceId);
    const done = Promise.withResolvers<void>();
    deviceChanges.set(workspaceId, { token, dockerDirection, done: done.promise, resolve: done.resolve });
    try { return await operation(token); }
    finally {
      const reservation = deviceChanges.get(workspaceId);
      if (reservation?.token === token) {
        settle?.(token);
        deviceChanges.delete(workspaceId);
        reservation.resolve();
      }
    }
  }
  async function load() {
    if (state) return;
    const records = Value.Parse(Type.Record(Type.String(), recordSchema), JSON.parse(await readTextIfExists(file) ?? "{}"));
    const text = await readTextIfExists(policyFile);
    const policy = text === undefined ? undefined : Value.Parse(workspaceMemoryPolicySchema, JSON.parse(text));
    configuredMaximumMemory = policy?.maximumMemory;
    configuredDefaultPids = policy && "defaultPids" in policy ? policy.defaultPids : undefined;
    configuredSharedSwap = policy && "sharedSwap" in policy ? policy.sharedSwap : undefined;
    configuredDefaultMemory = policy?.version === workspaceResourceDefaultsResourceVersion ? policy.defaultMemory : undefined;
    configuredDefaultCpus = policy?.version === workspaceResourceDefaultsResourceVersion ? policy.defaultCpus : undefined;
    configuredDefaultAdditionalSwap = policy?.version === workspaceResourceDefaultsResourceVersion ? policy.defaultAdditionalSwap : undefined;
    configuredDefaultDiskGiB = policy?.version === workspaceResourceDefaultsResourceVersion ? policy.defaultDiskGiB : undefined;
    if (configuredSharedSwap !== undefined) swapBudget = await options.swapControl?.apply(configuredSharedSwap) ?? 0;
    budget = Math.min(capacity, configuredMaximumMemory ?? capacity);
    refreshDefaults();
    state = records;
  }
  async function memoryPolicy(): Promise<WorkspaceMemoryPolicySnapshot> {
    const swap = await options.swapControl?.inspect();
    const sharedSwap = swap ? { ...swap, configured: configuredSharedSwap } : configuredSharedSwap === undefined ? undefined
      : { effective: 0, maximum: 0, automatic: 0, configured: configuredSharedSwap, unavailable: true as const };
    return { maximumMemory: budget, configuredMaximumMemory, capacity, defaultMemory: defaults.memory, configuredDefaultMemory, defaultCpus: defaults.cpus, configuredDefaultCpus, cpuCapacity: options.cpus, defaultAdditionalSwap: defaults.additionalSwap, configuredDefaultAdditionalSwap, defaultDiskGiB: defaults.diskGiB, configuredDefaultDiskGiB, defaultPids: defaults.pids, configuredDefaultPids, pidsCapacity, sharedSwap };
  }
  type StoredPolicy = { maximumMemory?: number; defaultPids?: number; sharedSwap?: number; defaultMemory?: number; defaultCpus?: number; defaultAdditionalSwap?: number; defaultDiskGiB?: number };
  const storedPolicy = (): StoredPolicy => ({ maximumMemory: configuredMaximumMemory, defaultPids: configuredDefaultPids, sharedSwap: configuredSharedSwap, defaultMemory: configuredDefaultMemory, defaultCpus: configuredDefaultCpus, defaultAdditionalSwap: configuredDefaultAdditionalSwap, defaultDiskGiB: configuredDefaultDiskGiB });
  async function savePolicy(policy: StoredPolicy) {
    const hasDefaults = policy.defaultMemory !== undefined || policy.defaultCpus !== undefined || policy.defaultAdditionalSwap !== undefined || policy.defaultDiskGiB !== undefined;
    if (policy.maximumMemory === undefined && policy.defaultPids === undefined && policy.sharedSwap === undefined && !hasDefaults) { await rm(policyFile, { force: true }); return; }
    const data = hasDefaults || policy.defaultPids !== undefined && policy.maximumMemory === undefined
      ? { version: workspaceResourceDefaultsResourceVersion, ...policy }
      : policy.sharedSwap !== undefined
        ? { version: workspaceSwapResourceVersion, maximumMemory: policy.maximumMemory, defaultPids: policy.defaultPids, sharedSwap: policy.sharedSwap }
        : policy.defaultPids === undefined ? { version: 2, maximumMemory: policy.maximumMemory } : { version: 3, maximumMemory: policy.maximumMemory, defaultPids: policy.defaultPids };
    const temporary = `${policyFile}.${crypto.randomUUID()}`;
    try {
      await writeJsonAtomic(temporary, data, { mode: 0o600 });
      await chown(temporary, 1000, 1000);
      await rename(temporary, policyFile);
    } catch (error) { await rm(temporary, { force: true }); throw error; }
  }
  const save = () => writeJsonAtomic(file, state, { mode: 0o600 });
  const saveDurable = async () => {
    await save();
    const stateHandle = await open(file, "r");
    try { await stateHandle.sync(); } finally { await stateHandle.close(); }
    const parentHandle = await open(dirname(file), "r");
    try { await parentHandle.sync(); } finally { await parentHandle.close(); }
  };
  const idOf = (c: Container) => { const id = c.Config.Labels?.["com.kintsugi.workspace-id"]; return id && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id) && c.Config.Labels?.["com.kintsugi.type"] === "workspace" && c.Name === `/kintsugi-${id}` ? id : undefined; };
  const identityRetired = async (namespace: string, id: string) => {
    const retired = Value.Parse(Type.Array(Type.String()), JSON.parse(await readTextIfExists(join(options.appData ?? "/data/app", "workspaces", "identity-tombstones.json")) ?? "[]"));
    return retired.includes(`${namespace}\0${id}`);
  };
  async function recoverPendingContainerChange(id: string): Promise<boolean> {
    const pendingIds = await options.pendingDeviceReplacements?.() ?? [];
    if (!await options.deviceReplacementPending?.(id) && !pendingIds.includes(id)) return false;
    if (!options.recoverDeviceReplacement) throw new Error("A workspace container change is pending but this System cannot recover it");
    try { await options.recoverDeviceReplacement(id); }
    catch (error) { throw new Error(`A workspace container change is unfinished: ${error instanceof Error ? error.message : String(error)}. Retry or update Kintsugi System.`, { cause: error }); }
    activeSnapshots.delete(id);
    activeIdentities.delete(id);
    activeDockerDirections.delete(id);
    dockerChangeStates.delete(id);
    return true;
  }
  async function recoverOrphanedContainerChanges(strict = false): Promise<void> {
    for (const id of await options.pendingDeviceReplacements?.() ?? []) {
      if (deviceChanges.has(id)) continue;
      if (strict) await recoverPendingContainerChange(id);
      else await recoverPendingContainerChange(id).catch(error => console.error(`Could not retry workspace container replacement ${id}`, error));
    }
  }
  async function beginWorkspaceContainerHandoff(): Promise<() => void> {
    if (closing) throw new Error("System resource control is stopping");
    if (transitionHandoff) throw new Error("Another installation transition is already in progress");
    transitionHandoff = true;
    const drained = Promise.withResolvers<void>();
    handoffDrain = drained.promise;
    try {
      // The queue barrier covers already-accepted resource work. The explicit
      // drains cover long replacement work running beyond that queue.
      await serialize("resources", async () => {});
      if (deviceChanges.size) await Promise.all([...deviceChanges.values()].map(reservation => reservation.done));
      await serialize("resources", async () => { await recoverOrphanedContainerChanges(false); });
    } catch (error) {
      transitionHandoff = false;
      handoffDrain = undefined;
      drained.resolve();
      throw error;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      transitionHandoff = false;
      handoffDrain = undefined;
      drained.resolve();
    };
  }
  function deviceEvidence(c: Container, saved: RecordState): string | undefined {
    const labels = c.Config.Labels ?? {};
    if ([workspaceGpuLabel, workspaceGpuCdiLabel, workspaceUsbLabel, workspaceUsbGrantLabel].some(label => labels[label] !== undefined) || saved.usbDetached === true) return "limited device grant metadata";
    const requests = c.HostConfig.DeviceRequests ?? [];
    if (requests.length > 0) return "unattributed device request";
    if ((c.HostConfig.Devices ?? []).length) return "direct device mapping";
    return;
  }
  async function conflictingSavedLimits(all: Container[], exceeds: (limits: WorkspaceResourceLimits) => boolean) {
    const present = new Set(all.map(c => idOf(c)!));
    const retired = new Set(Value.Parse(Type.Array(Type.String()), JSON.parse(await readTextIfExists(join(options.appData ?? "/data/app", "workspaces", "identity-tombstones.json")) ?? "[]"))
      .map(key => key.split("\0")[1]).filter(Boolean));
    // A missing container is not necessarily deleted (for example during a
    // device change). Only an explicit retirement can remove its allocation.
    return new Set(Object.entries(state).filter(([id, saved]) => saved.managed && (present.has(id) || !retired.has(id)) && exceeds(saved.limits)).map(([id]) => id));
  }
  async function containers(selected?: readonly string[], execute = options.docker) {
    const filter = selected ? ["--filter", `name=^/kintsugi-(${selected.map(id => id.replaceAll(".", "\\.")).join("|")})$`] : [];
    const ids = (await execute("ps", "-aq", "--filter", "label=com.kintsugi.type=workspace", ...filter)).split(/\s+/).filter(Boolean);
    return ids.length ? Value.Parse(inspectSchema, JSON.parse(await execute("inspect", ...ids))).filter(c => idOf(c)) : [];
  }
  function entry(c: Container): RecordState {
    const id = idOf(c)!;
    if (!Object.hasOwn(state, id)) {
      const originalMemory = c.HostConfig.Memory || defaults.memory;
      const memory = configuredMaximumMemory === undefined ? originalMemory : Math.min(originalMemory, budget);
      const additionalSwap = c.HostConfig.MemorySwap > 0 ? Math.max(0, c.HostConfig.MemorySwap - originalMemory) : defaults.additionalSwap;
      state[id] = { limits: { memory, memorySwap: memory + additionalSwap, cpus: c.HostConfig.NanoCpus > 0 ? c.HostConfig.NanoCpus / 1e9 : defaults.cpus, pids: c.HostConfig.PidsLimit && c.HostConfig.PidsLimit > 0 ? c.HostConfig.PidsLimit : defaults.pids }, oomKills: 0 };
    }
    const current = state[id]!;
    const authorization = c.Config.Labels?.[workspaceDeviceAuthorizationLabel];
    if (current.usbAuthorization !== authorization) {
      delete current.usbDetached;
      current.usbAuthorization = authorization;
    }
    if (configuredMaximumMemory !== undefined && !current.managed && current.limits.memory > budget) {
      const extra = Math.max(0, current.limits.memorySwap - current.limits.memory);
      current.limits.memory = budget; current.limits.memorySwap = budget + extra;
    }
    if (current.containerId === c.Id && !current.managed) {
      const config = c.HostConfig;
      if (config.Memory > 0) current.limits.memory = configuredMaximumMemory === undefined ? config.Memory : Math.min(config.Memory, budget);
      if (config.MemorySwap > 0) current.limits.memorySwap = current.limits.memory + Math.max(0, config.MemorySwap - (config.Memory || current.limits.memory));
      if (config.NanoCpus > 0) current.limits.cpus = config.NanoCpus / 1e9;
      if (config.PidsLimit && config.PidsLimit > 0) current.limits.pids = config.PidsLimit;
    }
    return current;
  }
  async function apply(c: Container, e: RecordState) {
    const p = e.limits;
    if (p.pids > pidsCapacity) throw Error("Task limit exceeds the installation task budget.");
    if (p.memory > budget) throw new Error(`RAM limit exceeds the per-workspace maximum of ${budget} bytes.`);
    if (p.memorySwap < p.memory || p.memorySwap - p.memory > swapBudget || (options.swapSupported === false && p.memorySwap > p.memory)) throw new Error("Additional swap limit exceeds the installation's shared workload swap capacity.");
    if (p.cpus > options.cpus) throw new Error("CPU limit exceeds the installation's effective CPU capacity.");
    await options.docker("update", "--memory", String(p.memory), ...options.swapSupported === false ? [] : ["--memory-swap", String(p.memorySwap)], "--cpus", String(p.cpus), "--pids-limit", String(p.pids), "--cpu-shares", "128", "--restart", "no", c.Id);
  }
  async function cgroup(c: Container) {
    let processGroup: string;
    try { processGroup = await readFile(`/proc/${c.State.Pid}/cgroup`, "utf8"); }
    catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return; throw error; }
    const membership = processGroup.trim().split("\n").find(l => l.startsWith("0::"))?.slice(3);
    if (!membership?.startsWith(options.cgroupParent + "/")) throw new Error("Workspace cgroup is outside its resource boundary");
    const parts = membership.split("/");
    const index = parts.findIndex(p => p === c.Id || p === `docker-${c.Id}.scope`);
    if (index < 0) throw new Error("Cannot identify the workspace cgroup");
    return join("/sys/fs/cgroup", parts.slice(0, index + 1).join("/"));
  }
  async function oom(c: Container) {
    if (options.readOom) return options.readOom(c);
    const root = await cgroup(c); if (!root) return;
    await writeFile(join(root, "memory.oom.group"), "1");
    return workspaceOomGroupKills(root);
  }
  async function observe(c: Container, e: RecordState) {
    if (e.containerId !== c.Id) { e.containerId = c.Id; e.observedOom = 0; }
    e.exitCode = c.State.ExitCode; e.restartCount = c.RestartCount; e.finishedAt = c.State.FinishedAt;
    if (!c.State.Running && c.State.FinishedAt && !c.State.FinishedAt.startsWith("0001-")) { e.lastExitAt = c.State.FinishedAt; e.lastExitCode = c.State.ExitCode; }
    let count = e.observedOom ?? 0;
    if (c.State.Running) {
      const observed = await oom(c);
      if (observed === undefined) return; // Exited between Docker inspect and /proc; inspect its final state next time.
      count = observed;
    }
    const exit = c.State.OOMKilled && c.State.FinishedAt !== e.lastOomExit;
    if (count > (e.observedOom ?? 0) || exit) {
      e.oomKills += count > (e.observedOom ?? 0) ? count - (e.observedOom ?? 0) : e.blockedAt === undefined ? 1 : 0;
      e.observedOom = count; if (exit) e.lastOomExit = c.State.FinishedAt;
      e.desiredRunning = false;
      e.blockedAt = now(); e.reason = "Workspace stopped after OOM. Park it, then explicitly unpark after 60 seconds to retry.";
      e.source = exit ? "workspace-container OOM exit" : "child-process cgroup OOM";
      await save(); // Persist the circuit breaker before any stop or restart operation.
      await markParked(idOf(c)!);
    }
    e.observedOom = count;
  }
  async function markPolicy(id: string, version = 1) {
    const { existsSync } = await import("node:fs");
    const directory = join(options.appData ?? "/data/app", "workspaces", id, "metadata");
    if (!existsSync(join(directory,".."))) return;
    const path = join(directory,"resource-policy.json");
    const previous = await readTextIfExists(path);
    if (previous !== undefined && Value.Parse(Type.Object({version:Type.Integer({minimum:1,maximum:resourcePolicyVersion})}),JSON.parse(previous)).version >= version) return;
    await writeJsonAtomic(path,{version},{mode:0o600}); await chown(path,1000,1000);
  }
  async function markParked(id: string) {
    if (options.park) return options.park(id);
    const directory = join(options.appData ?? "/data/app", "workspaces", id, "metadata");
    // Persist the existing parked marker, which older app/System pairs also understand on rollback.
    const { existsSync } = await import("node:fs");
    if (!existsSync(join(directory, ".."))) return;
    await mkdir(directory, { recursive: true });
    const path = join(directory, "parked");
    await writeFile(path, "", { mode: 0o600 }); await chown(path, 1000, 1000);
  }
  async function stop(c: Container) { pending.delete(idOf(c)!); if (c.State.Running) await options.docker("stop", "--time", "3", c.Id); }
  const actual = (c: Container): WorkspaceResourceLimits => ({ memory: c.HostConfig.Memory, memorySwap: c.HostConfig.MemorySwap, cpus: c.HostConfig.NanoCpus / 1e9, pids: c.HostConfig.PidsLimit ?? 0 });
  const withinCapacity = (limits: WorkspaceResourceLimits) => limits.pids <= pidsCapacity && limits.memory <= budget && limits.memorySwap >= limits.memory && limits.memorySwap - limits.memory <= (options.swapSupported === false ? 0 : swapBudget) && limits.cpus <= options.cpus;
  const sameLimits = (a: WorkspaceResourceLimits, b: WorkspaceResourceLimits) => a.memory === b.memory && (a.memorySwap === b.memorySwap || (options.swapSupported === false && b.memorySwap === b.memory)) && a.cpus === b.cpus && a.pids === b.pids;
  async function usage(c: Container): Promise<WorkspaceResourceUsage> {
    if (options.sample) return options.sample(c);
    if (!c.State.Running) return {};
    const root = await cgroup(c); if (!root) return {};
    const number = async (name: string) => { const text = await readTextIfExists(join(root,name)); return text === undefined || text.trim() === "max" ? undefined : Number(text); };
    const [memory,memoryPeak,swap,ownMemory,ownSwap,ownPids,cpu] = await Promise.all([number("memory.current"),number("memory.peak"),number("memory.swap.current"),number("memory.max"),number("memory.swap.max"),number("pids.max"),readTextIfExists(join(root,"cpu.max"))]);
    const cpuReading = async () => Number((await readFile(join(root,"cpu.stat"),"utf8")).match(/^usage_usec (\d+)$/m)![1]);
    const start = performance.now(), before = await cpuReading(); await Bun.sleep(150); const after = await cpuReading();
    const [quota,period] = cpu?.trim().split(/\s+/) ?? ["max","100000"];
    let effectiveMemory=Math.min(options.memory,ownMemory??options.memory),effectiveSwap=Math.min(swapBudget,ownSwap??swapBudget),effectiveCpus=Math.min(options.cpus,quota==="max"?options.cpus:Number(quota)/Number(period)),effectivePids=ownPids;
    for(let path=dirname(root);path!=="/sys/fs/cgroup";path=dirname(path)){
      const [ram,extra,pids,limit]=await Promise.all([readTextIfExists(join(path,"memory.max")),readTextIfExists(join(path,"memory.swap.max")),readTextIfExists(join(path,"pids.max")),readTextIfExists(join(path,"cpu.max"))]);
      if(ram?.trim()!=="max"&&ram!==undefined)effectiveMemory=Math.min(effectiveMemory,Number(ram));
      if(extra?.trim()!=="max"&&extra!==undefined)effectiveSwap=Math.min(effectiveSwap,Number(extra));
      if(pids?.trim()!=="max"&&pids!==undefined)effectivePids=Math.min(effectivePids??Infinity,Number(pids));
      if(limit){const [q,p]=limit.trim().split(/\s+/);if(q!=="max")effectiveCpus=Math.min(effectiveCpus,Number(q)/Number(p));}
    }
    return { tasks: await number("pids.current"), memory,memoryPeak,swap,cpuCores:Math.max(0,(after-before)/((performance.now()-start)*1000)),effectiveMemory,effectiveAdditionalSwap:effectiveSwap,effectiveCpus,effectivePids };
  }
  // Informational sums only: workspace limits overlap, they do not reserve shared capacity.
  function otherLimits(all: Container[], id: string) {
    const others = all.filter(c=>idOf(c)!==id && (c.State.Running || pending.has(idOf(c)!)));
    return { memory:others.reduce((n,c)=>n+Math.max(entry(c).limits.memory,c.HostConfig.Memory),0),swap:others.reduce((n,c)=>n+Math.max(0,entry(c).limits.memorySwap-entry(c).limits.memory,c.HostConfig.MemorySwap-c.HostConfig.Memory),0) };
  }
  async function snapshot(c: Container, all: Container[]): Promise<WorkspaceResourceSnapshot> {
    const id=idOf(c)!, e=entry(c), other=otherLimits(all,id);
    let sample:WorkspaceResourceUsage={}; let metricsError:string|undefined;
    try { sample=await usage(c); } catch(error) { console.error("Workspace cgroup metrics unavailable",error); metricsError="Cgroup usage is unavailable. Refresh before lowering limits."; }
    const meminfo=await readFile("/proc/meminfo","utf8");
    const gpuProfile = c.Config.Labels?.["com.kintsugi.gpu"];
    const usbProfile = c.Config.Labels?.[workspaceUsbLabel];
    const hardware = gpuProfile || usbProfile ? { gpuProfile, usbProfile, usbDetached: usbProfile ? e.usbDetached === true : undefined } : undefined;
    return { workspaceId:id,containerId:c.Id,image:c.Config.Labels?.[workspaceBaseImageLabel] ?? c.Config.Image ?? "",hardware,deviceEditing:options.replaceDevices ? (c.HostConfig.Privileged ? "privileged" : "available") : undefined,dockerSupport:options.enableDocker ? (c.HostConfig.Privileged ? "enabled" : "available") : undefined,dockerSupportEditing:options.disableDocker ? "toggle" : options.enableDocker ? "enable-only" : undefined,containerChange:dockerChangeStates.get(id),state:{running:c.State.Running,parked:await persistedParked(id),status:c.State.Status ?? (c.State.Running?"running":"stopped"),oomKilled:c.State.OOMKilled,exitCode:c.State.ExitCode,restartCount:c.RestartCount,restartPolicy:c.HostConfig.RestartPolicy?.Name ?? "",finishedAt:c.State.FinishedAt,startedAt:c.State.StartedAt ?? ""},desired:e.limits,applied:actual(c),usage:sample,
      capacity:{hostMemory:Number(meminfo.match(/^MemTotal:\s+(\d+)/m)![1])*1024,hostAvailable:Number(meminfo.match(/^MemAvailable:\s+(\d+)/m)![1])*1024,systemMemory:options.systemMemory ?? options.memory,workspaceBudget:budget,pidsBudget:pidsCapacity,otherCpus:all.filter(v=>idOf(v)!==id&&(v.State.Running||pending.has(idOf(v)!))).reduce((n,v)=>n+entry(v).limits.cpus,0),otherMemory:other.memory,swapSupported:options.swapSupported !== false,additionalSwapBudget:swapBudget,otherAdditionalSwap:other.swap,cpus:options.cpus},
      lastExit:e.lastExitAt?{code:e.lastExitCode??0,finishedAt:e.lastExitAt,reason:e.source??`Container exit ${e.lastExitCode??0}`}:undefined,oomKills:e.oomKills,restartSource:e.source,blockedAt:e.blockedAt,failure:e.applyError ?? (e.managed&&!withinCapacity(e.limits)?"Saved limits exceed the current installation capacity. Reduce them before retrying.":e.reason) ?? metricsError,inSync:sameLimits(actual(c),e.limits)&&!e.pending&&(!e.managed||withinCapacity(e.limits)),pending:(e.pending ?? false)||(!!e.managed&&!withinCapacity(e.limits)),affinity:c.HostConfig.CpusetCpus ?? "",
      addresses:Object.entries(c.NetworkSettings?.Networks ?? {}).slice(0,64).map(([network,v])=>({network,ipv4:v.IPAddress ?? "",ipv6:v.GlobalIPv6Address ?? ""})),
      publishedPorts:Object.entries(c.NetworkSettings?.Ports ?? {}).slice(0,256).flatMap(([containerPort,bindings])=>(bindings??[]).slice(0,16).map(b=>({containerPort,hostIp:b.HostIp,hostPort:b.HostPort}))),exposedPorts:Object.keys(c.Config.ExposedPorts ?? {}).slice(0,256) };
  }
  const summary = () => ({ budget, aggregateMemory: options.memory, aggregateSwap: swapBudget, defaults, totalWorkspaces: Object.keys(state ?? {}).length, workspaces: Object.fromEntries(Object.entries(state ?? {}).sort(([,a],[,b]) => (b.blockedAt ?? 0) - (a.blockedAt ?? 0)).slice(0,128)) });
  return {
    async counters(ids: readonly string[], signal?: AbortSignal): Promise<Record<string, ResourceCounter>> {
      const meterDocker = options.meterDocker;
      const execute = signal && meterDocker ? (...args: string[]) => meterDocker(signal, ...args) : options.docker;
      const readings: Record<string, ResourceCounter> = Object.fromEntries(ids.map(id => [id, unavailableResourceCounter()]));
      if (!ids.length) return readings;
      for (const container of await containers(ids, execute)) {
        const id = idOf(container)!;
        if (!ids.includes(id)) continue;
        if (!container.State.Running) { readings[id] = unavailableResourceCounter("stopped"); continue; }
        try {
          const root = await cgroup(container);
          if (root) readings[id] = await readCgroupResourceCounter(root, `${container.Id}:${container.State.StartedAt ?? ""}`);
        } catch (error) { console.error("Workspace resource counters unavailable", id, error); }
      }
      return readings;
    },
    status() { return summary(); },
    recoverPending(workspaceId: string) { return workspaceTransition(workspaceId, async () => serialize("resources", async () => {
      await load();
      await recoverPendingContainerChange(workspaceId);
      return null;
    })); },
    beginContainerHandoff: beginWorkspaceContainerHandoff,
    policy() { return serialize("resources", async () => { await load(); return memoryPolicy(); }); },
    configurePolicy(input: WorkspaceMemoryPolicyChange) { return serialize("resources", async () => {
      if (closing) throw Error("System resource control is stopping");
      const changes = Value.Parse(workspaceMemoryPolicyChangeSchema, input); await load();
      const selected = <T>(change: T | null | undefined, current: T | undefined) => change === undefined ? current : change === null ? undefined : change;
      const nextPolicy = {
        maximumMemory: changes.maximumMemory ?? configuredMaximumMemory,
        defaultPids: selected(changes.defaultPids, configuredDefaultPids),
        sharedSwap: configuredSharedSwap,
        defaultMemory: selected(changes.defaultMemory, configuredDefaultMemory),
        defaultCpus: selected(changes.defaultCpus, configuredDefaultCpus),
        defaultAdditionalSwap: selected(changes.defaultAdditionalSwap, configuredDefaultAdditionalSwap),
        defaultDiskGiB: selected(changes.defaultDiskGiB, configuredDefaultDiskGiB),
      };
      if (changes.maximumMemory !== undefined && changes.maximumMemory > capacity) throw Error(`RAM cap exceeds the installation capacity of ${capacity} bytes.`);
      const nextBudget = Math.min(capacity, nextPolicy.maximumMemory ?? capacity);
      if (nextPolicy.defaultMemory !== undefined && nextPolicy.defaultMemory > nextBudget) throw Error(`Default RAM limit exceeds the per-workspace maximum of ${nextBudget} bytes.`);
      if (nextPolicy.defaultCpus !== undefined && nextPolicy.defaultCpus > options.cpus) throw Error("Default CPU limit exceeds the installation's effective CPU capacity.");
      if (nextPolicy.defaultAdditionalSwap !== undefined && ((options.swapSupported === false && nextPolicy.defaultAdditionalSwap > 0) || nextPolicy.defaultAdditionalSwap > swapBudget)) throw Error("Default additional swap exceeds the installation's shared workload swap capacity.");
      if (nextPolicy.defaultPids !== undefined && nextPolicy.defaultPids > pidsCapacity) throw Error("Default task limit exceeds the installation task budget.");
      const all = await containers();
      const conflicts = nextBudget < budget ? await conflictingSavedLimits(all, limits => limits.memory > nextBudget) : new Set<string>();
      for (const c of all) {
        // Materialise every pre-existing default before changing what new IDs receive.
        const saved = entry(c);
        if (nextBudget < budget && ((saved.managed && saved.limits.memory > nextBudget) || (c.State.Running && (c.HostConfig.Memory === 0 || c.HostConfig.Memory > nextBudget)))) conflicts.add(idOf(c)!);
      }
      if (conflicts.size) throw Error(`Lower workspace RAM limits before reducing the global cap: ${[...conflicts].sort().join(", ")}. No running limits were changed.`);
      await save();
      await savePolicy(nextPolicy);
      configuredMaximumMemory = nextPolicy.maximumMemory;
      configuredDefaultPids = nextPolicy.defaultPids;
      configuredDefaultMemory = nextPolicy.defaultMemory;
      configuredDefaultCpus = nextPolicy.defaultCpus;
      configuredDefaultAdditionalSwap = nextPolicy.defaultAdditionalSwap;
      configuredDefaultDiskGiB = nextPolicy.defaultDiskGiB;
      budget = nextBudget;
      refreshDefaults();
      return memoryPolicy();
    }); },
    configureSharedSwap(input: WorkspaceSharedSwapChange) { return serialize("resources", async () => {
      if (closing) throw new Error("System resource control is stopping");
      const control = options.swapControl;
      const { sharedSwap } = Value.Parse(workspaceSharedSwapChangeSchema, input);
      const next = sharedSwap ?? undefined;
      await load();
      if (!control) {
        if (next !== undefined) throw new Error("The Docker host does not provide Linux swap controls");
        if (configuredSharedSwap !== undefined) {
          await savePolicy({ ...storedPolicy(), sharedSwap: undefined });
          configuredSharedSwap = undefined;
        }
        return memoryPolicy();
      }
      swapBudget = await control.apply(next, {
        async check(effective) {
          if (effective >= swapBudget) return;
          if (configuredDefaultAdditionalSwap !== undefined && configuredDefaultAdditionalSwap > effective) throw new Error("Lower the default additional swap before reducing the shared workload swap pool.");
          const extra = (limits: WorkspaceResourceLimits) => limits.memorySwap === -1 ? Infinity : limits.memorySwap - limits.memory;
          const all = await containers();
          const conflicts = await conflictingSavedLimits(all, limits => extra(limits) > effective);
          for (const c of all) {
            const saved = entry(c);
            if (extra(saved.limits) > effective || ((c.State.Running || !saved.managed) && extra(actual(c)) > effective)) conflicts.add(idOf(c)!);
          }
          if (conflicts.size) throw new Error(`Lower the additional swap limits for these workspaces first: ${[...conflicts].sort().join(", ")}.`);
        },
        save: () => savePolicy({ ...storedPolicy(), sharedSwap: next }),
      });
      configuredSharedSwap = next;
      refreshDefaults();
      return memoryPolicy();
    }); },
    inspect(workspaceId: string, namespace?: string) {
      if (closing || transitionHandoff) return Promise.reject(new Error("Wait for the installation update or rollback to finish"));
      if (deviceChanges.has(workspaceId)) {
        return serialize("resources", async () => {
          const reservation = deviceChanges.get(workspaceId);
          const readCurrent = async () => {
            await load();
            await recoverPendingContainerChange(workspaceId);
            const all = await containers();
            const current = all.find(container => idOf(container) === workspaceId);
            if (!current) throw new Error("Workspace resource target not found");
            if (namespace !== undefined && (current.Config.Labels?.["com.kintsugi.namespace"] !== namespace || await identityRetired(namespace, workspaceId))) throw new Error("Workspace identity is no longer active in the requested namespace");
            return snapshot(current, all);
          };
          // The reservation can settle while this read waits for the keyed queue.
          // Recheck it here so completed cleanup cannot be reported as stale pending.
          if (!reservation || reservation.token !== deviceChanges.get(workspaceId)?.token) return readCurrent();
          const activeNamespace = activeIdentities.get(workspaceId);
          const active = activeSnapshots.get(workspaceId);
          const change = dockerChangeStates.get(workspaceId);
          const direction = reservation.dockerDirection ?? activeDockerDirections.get(workspaceId) ?? change?.direction ?? (active?.dockerSupport === "enabled" ? "disable" : active?.dockerSupport === "available" ? "enable" : undefined);
          if (direction === undefined) return readCurrent();
          await load();
          const all = await containers();
          const current = all.find(container => idOf(container) === workspaceId);
          const authoritativeNamespace = current?.Config.Labels?.["com.kintsugi.namespace"] ?? activeNamespace;
          if (activeNamespace !== undefined && current && current.Config.Labels?.["com.kintsugi.namespace"] !== activeNamespace) throw new Error("Workspace ownership changed during container replacement");
          if (authoritativeNamespace === undefined || namespace !== undefined && namespace !== authoritativeNamespace || await identityRetired(authoritativeNamespace, workspaceId)) throw new Error("Workspace identity is no longer active in the requested namespace");
          if (deviceChanges.get(workspaceId)?.token !== reservation.token) return readCurrent();
          if (active && !current) return { ...active, containerChange: { direction, pending: true as const } };
          if (!current) throw new Error("Workspace container replacement is in progress");
          const sampled = await snapshot(current, all);
          if (deviceChanges.get(workspaceId)?.token !== reservation.token) return readCurrent();
          return { ...sampled, containerChange: { direction, pending: true as const } };
        });
      }
      return workspaceTransition(workspaceId, async () => serialize("resources",async()=>{ await load(); await recoverPendingContainerChange(workspaceId); const all=await containers(),c=all.find(c=>idOf(c)===workspaceId);if(!c)throw Error("Workspace resource target not found");if(namespace !== undefined && (c.Config.Labels?.["com.kintsugi.namespace"] !== namespace || await identityRetired(namespace,workspaceId))) throw Error("Workspace identity is no longer active in the requested namespace");return snapshot(c,all); }));
    },
    configure(workspaceId: string, input: WorkspaceResourceChange) { return workspaceTransition(workspaceId, async () => serialize("resources",async()=>{
      const changes=Value.Parse(workspaceResourceChangeSchema,input);await load();await recoverPendingContainerChange(workspaceId);const all=await containers(),c=all.find(c=>idOf(c)===workspaceId);if(!c)throw Error("Workspace resource target not found");
      const e=entry(c);
      if(changes.memory>budget)throw Error(`RAM limit exceeds the per-workspace maximum of ${budget} bytes.`);
      if((options.swapSupported===false&&changes.additionalSwap>0)||changes.additionalSwap>swapBudget)throw Error("Additional swap limit exceeds the installation's shared workload swap capacity.");
      if(changes.cpus>options.cpus)throw Error("CPU limit exceeds the installation's effective CPU capacity.");
      if (changes.pids !== undefined && changes.pids > pidsCapacity) throw Error("Task limit exceeds the installation task budget.");
      const sample=await usage(c);
      const currentPids = c.HostConfig.PidsLimit ?? 0;
      if (changes.pids !== undefined && c.State.Running && (sample.tasks === undefined ? changes.pids < (currentPids > 0 ? currentPids : Infinity) : changes.pids < sample.tasks)) throw Error("Stop workspace processes before lowering the task limit below current or unknown usage.");
      if(c.State.Running && (sample.memory===undefined ? changes.memory<(c.HostConfig.Memory||Infinity) : changes.memory<sample.memory) && !changes.acknowledgeMemoryReduction)throw Error("Lowering RAM below current or unknown usage can kill processes. Confirm the reduction before applying.");
      await markPolicy(workspaceId, changes.pids === undefined ? 1 : 3);
      e.limits={memory:changes.memory,memorySwap:changes.memory+changes.additionalSwap,cpus:Math.floor(changes.cpus*1e9)/1e9,pids:changes.pids??e.limits.pids};e.managed=true;e.pending=true;delete e.applyError;await save();
      try { await apply(c,e);e.pending=false; }catch(error){console.error("Workspace resource update failed",error);e.applyError="Docker refused the resource update. Desired settings are saved; effective settings may differ. Refresh and retry, or park/unpark.";}
      await save();const fresh=await containers();return snapshot(fresh.find(v=>idOf(v)===workspaceId)??c,fresh);
    })); },
    shutdown() {
      closing = true;
      transitionHandoff = true;
      return serialize("resources", async () => {}).then(async () => {
        if (deviceChanges.size) await Promise.allSettled([...deviceChanges.values()].map(reservation => reservation.done));
        await serialize("resources", async () => {});
        await handoffDrain;
      });
    },
    reconcile(boot = false, restoreIds: readonly string[] = []) {
      if (closing) return Promise.resolve({ ...summary(), restore: [] });
      return serialize("resources", async () => {
      if (closing) return { ...summary(), restore: [] };
      await load();
      if (!transitionHandoff) await recoverOrphanedContainerChanges(); const before = JSON.stringify(state); const restore: string[] = []; const all = (await containers()).sort((a,b) => idOf(a)!.localeCompare(idOf(b)!));
      await options.pruneUsbGrants?.([...all.map(c => idOf(c)!), ...deviceChanges.keys()]);
      for (const c of all) {
        const id = idOf(c)!;
        if (await deviceChangePending(id)) continue;
        const known = Object.hasOwn(state, id);
        const e = entry(c);
        if (options.usbGrantCurrent && (c.State.Running || !e.usbDetached) && !await options.usbGrantCurrent(id, c.Config.Labels ?? {}, c.State.Running)) {
          const reason = "USB connection changed. Unpark to start without USB access.";
          const changed = !known || e.desiredRunning !== false || e.reason !== reason;
          e.desiredRunning = false;
          e.reason = reason;
          pending.delete(id);
          try { await options.releaseUsbGrant?.(id, c.State.Running); }
          catch (error) { console.error(`Could not withdraw USB grant for workspace ${id}`, error); }
          try {
            if (c.State.Running) {
              await options.docker("stop", "--time", "3", c.Id);
              await options.releaseUsbGrant?.(id);
            }
            if (c.State.Running || changed) await markParked(id);
          } catch (error) {
            // Retry still-running containers on the next pass without blocking peers.
            console.error(`Could not park workspace ${id} after losing USB access`, error);
          }
          continue;
        }
        if (e.managed) await markPolicy(idOf(c)!);
        const previousFinish = e.finishedAt;
        try {
          await observe(c,e);
          if (configuredMaximumMemory !== undefined && c.State.Running && (c.HostConfig.Memory === 0 || c.HostConfig.Memory > budget)) throw Error("Workspace RAM limit exceeds the installation-wide cap. Lower its limits before restarting.");
          if (e.managed && c.State.Running && (e.pending || !sameLimits(actual(c),e.limits) || !withinCapacity(e.limits))) {
            e.pending = true; e.applyError ??= "Docker settings differ from the saved configuration. Apply the saved limits or park/unpark to reconcile.";
            await options.docker("update", "--restart", "no", "--cpu-shares", "128", c.Id);
          } else { await apply(c,e); e.pending = false; delete e.applyError; }
        }
        catch (error) {
          e.reason = "Workspace stopped: resource control could not apply or verify its boundary.";
          console.error(e.reason, error); await save(); await markParked(idOf(c)!); await stop(c); continue;
        }
        if (e.blockedAt !== undefined) { e.desiredRunning = false; await stop(c); continue; }
        if (boot && !c.State.Running) {
          if (e.desiredRunning || (e.desiredRunning === undefined && restoreIds.includes(c.Id))) restore.push(c.Id);
          else if (!known || e.desiredRunning === false) { e.desiredRunning = false; e.reason = "Stopped workspace kept parked during recovery; explicit unpark is required."; await markParked(idOf(c)!); }
        } else if (!boot && !c.State.Running && e.desiredRunning && (!pending.has(idOf(c)!) || c.State.FinishedAt !== previousFinish)) {
          e.desiredRunning = false; e.reason = "Workspace kept parked after its container stopped; explicit unpark is required."; await markParked(idOf(c)!);
        }
        if (c.State.Running) {
          if (e.desiredRunning === false) { await markParked(id); await stop(c); continue; }
          e.desiredRunning = true; pending.delete(id);
        } else if (e.desiredRunning === false && hasWorkspaceUsbGrant(c.Config.Labels ?? {})) {
          try { await options.releaseUsbGrant?.(id); }
          catch (error) { console.error(`Could not release USB grant for workspace ${id}`, error); }
        }
      }
      if (before !== JSON.stringify(state)) await save(); return { ...summary(), restore };
    }); },
    park(workspaceId: string) { return workspaceTransition(workspaceId, async () => serialize("resources", async () => {
      await load(); await recoverPendingContainerChange(workspaceId); const c = (await containers()).find(c => idOf(c) === workspaceId); if (!c) throw new Error("Workspace resource target not found");
      const e = entry(c); e.desiredRunning = false;
      if (e.blockedAt === undefined) e.reason = "Workspace is parked; explicit unpark is required.";
      pending.delete(workspaceId); await save(); await markParked(workspaceId); return null;
    })); },
    async changeDocker(workspaceId: string, namespace: string, input: WorkspaceDockerChange, background = true) {
      const direction = input.confirm === "enable-docker-support" ? "enable" : "disable";
      const enabled = direction === "enable";
      const admission = Promise.withResolvers<void>();
      const priorState = background ? dockerChangeStates.get(workspaceId) : undefined;
      let owner: symbol | undefined;
      let admitted = false;
      const operation = workspaceTransition(workspaceId, async token => {
        owner = token;
        const reservation = deviceChanges.get(workspaceId);
        if (reservation) reservation.dockerDirection = direction;
        if (background) {
          dockerTransitionOwners.set(workspaceId, token);
          activeDockerDirections.set(workspaceId, direction);
        }
        const admit = options.admitDocker;
        const continueAccepted = options.continueDocker;
        if (!admit || !continueAccepted) throw new Error("Docker support changes require a newer Kintsugi System");
        const change = Value.Parse(workspaceDockerChangeSchema, input);
        const containerId = await serialize("resources", async () => {
          await load();
          if (await recoverPendingContainerChange(workspaceId)) throw new Error("The interrupted container change was recovered. Reopen Workspace Properties, review the current container, and confirm again.");
          const all = await containers();
          const container = all.find(c => idOf(c) === workspaceId);
          if (!container || container.State.Running || pending.has(workspaceId) || !await persistedParked(workspaceId)) throw new Error(`Park the workspace before ${enabled ? "enabling" : "disabling"} Docker support`);
          const labels = container.Config.Labels ?? {};
          if (labels["com.kintsugi.namespace"] !== namespace || await identityRetired(namespace, workspaceId)) throw new Error("This workspace no longer belongs to the current Kintsugi namespace");
          if (container.Id !== change.containerId) throw new Error("The workspace container changed. Reopen Workspace Properties and confirm again.");
          if (enabled && container.HostConfig.Privileged) throw new Error("Docker support is already enabled");
          if (!enabled && !container.HostConfig.Privileged) throw new Error("Docker support is already disabled");
          await requireWorkspaceConfigurationCheckpoint(join(options.appData ?? "/data/app", "workspaces", workspaceId, "configuration"), labels[workspaceConfigurationLabel] === "1");
          const conflict = deviceEvidence(container, entry(container));
          if (conflict) throw new Error(`Remove the existing ${conflict} before changing Docker support`);
          const savedSnapshot = background ? await snapshot(container, all) : undefined;
          const reservation = deviceChanges.get(workspaceId);
          if (!reservation || reservation.token !== token) throw new Error("The workspace container change changed owners before admission");
          const authoritative = (await containers()).find(candidate => idOf(candidate) === workspaceId);
          if (!authoritative || authoritative.Id !== container.Id || authoritative.Config.Labels?.["com.kintsugi.namespace"] !== namespace || authoritative.HostConfig.Privileged !== container.HostConfig.Privileged || authoritative.State.Running || await identityRetired(namespace, workspaceId)) throw new Error("The workspace container changed before Docker admission");
          entry(container).desiredRunning = false;
          await saveDurable();
          if (savedSnapshot) activeSnapshots.set(workspaceId, savedSnapshot);
          if (background) activeIdentities.set(workspaceId, namespace);
          return container.Id;
        });
        await admit(workspaceId, containerId, enabled);
        admitted = true;
        if (background) dockerChangeStates.set(workspaceId, { direction, pending: true });
        admission.resolve();
        try {
          await continueAccepted(workspaceId, containerId, enabled);
          return containerId;
        } catch (error) {
          if (owner && dockerTransitionOwners.get(workspaceId) === owner) dockerChangeStates.set(workspaceId, { direction, pending: false, failure: error instanceof Error ? error.message : String(error) });
          throw error;
        }
      }, direction, token => {
        if (owner !== token || dockerTransitionOwners.get(workspaceId) !== token) return;
        activeSnapshots.delete(workspaceId);
        activeIdentities.delete(workspaceId);
        activeDockerDirections.delete(workspaceId);
        dockerTransitionOwners.delete(workspaceId);
        if (dockerChangeStates.get(workspaceId)?.pending === true) dockerChangeStates.delete(workspaceId);
      }).catch(error => {
        if (background && !admitted) {
          if (owner && dockerTransitionOwners.get(workspaceId) === owner) {
            if (priorState) dockerChangeStates.set(workspaceId, priorState);
            else dockerChangeStates.delete(workspaceId);
            activeSnapshots.delete(workspaceId);
            activeIdentities.delete(workspaceId);
            activeDockerDirections.delete(workspaceId);
            dockerTransitionOwners.delete(workspaceId);
          }
          admission.reject(error);
        }
        throw error;
      });
      if (!background) return operation;
      // Validation and durable journal/marker fsync finish before this resolves.
      try { await admission.promise; }
      catch (error) { await operation.catch(() => undefined); throw error; }
      void operation.catch(() => undefined);
      return null;
    },
    async beginDockerChange(workspaceId: string, namespace: string, input: WorkspaceDockerChange) {
      return this.changeDocker(workspaceId, namespace, input, true);
    },
    async beginEnableDocker(workspaceId: string, namespace: string, input: WorkspaceDockerChange) {
      if (input.confirm !== "enable-docker-support") throw new Error("Expected Docker enable confirmation");
      return this.changeDocker(workspaceId, namespace, input, true);
    },
    async enableDocker(workspaceId: string, namespace: string, input: WorkspaceDockerChange) {
      if (input.confirm !== "enable-docker-support") throw new Error("Expected Docker enable confirmation");
      return this.changeDocker(workspaceId, namespace, input, false);
    },
    async changeDevices(workspaceId: string, change: WorkspaceDeviceChange) {
      return workspaceTransition(workspaceId, async () => {
        const replace = options.replaceDevices;
        if (!replace) throw new Error("Device changes require a newer Kintsugi System");
        const containerId = await serialize("resources", async () => {
          await load();
          if (await recoverPendingContainerChange(workspaceId)) throw new Error("The interrupted container change was recovered. Review the current grants and try again.");
          const container = (await containers()).find(c => idOf(c) === workspaceId);
          if (!container || container.State.Running || pending.has(workspaceId) || !await persistedParked(workspaceId)) throw new Error("Park the workspace before changing devices");
          if (container.HostConfig.Privileged) throw new Error("Docker-support workspaces already have broad host device access");
          await options.releaseUsbGrant?.(workspaceId);
          entry(container).desiredRunning = false;
          await save();
          return container.Id;
        });
        await replace(workspaceId, containerId, change);
        return null;
      });
    },
    admit(workspaceId: string, recover = false) { return workspaceTransition(workspaceId, async () => serialize("resources", async () => {
      await load(); await recoverPendingContainerChange(workspaceId); const all = await containers(); const c = all.find(c => idOf(c) === workspaceId); if (!c) throw new Error("Workspace resource target not found");
      const labels = c.Config.Labels ?? {};
      await requireWorkspaceConfigurationCheckpoint(join(options.appData ?? "/data/app", "workspaces", workspaceId, "configuration"), labels[workspaceConfigurationLabel] === "1");
      const e = entry(c);
      const mayDetach = !c.State.Running && options.prepareUsbGrant && (recover || e.usbDetached);
      if (options.usbGrantCurrent && !mayDetach && !await options.usbGrantCurrent(workspaceId, labels, c.State.Running)) throw new Error("USB connection changed. Unpark to start without USB access.");
      await observe(c,e);
      if (configuredMaximumMemory !== undefined && c.State.Running && (c.HostConfig.Memory === 0 || c.HostConfig.Memory > budget)) throw new Error("Running workspace exceeds the global RAM cap. Park it before applying its bounded limits.");
      if (c.State.Running && e.managed && (e.pending || !sameLimits(actual(c), e.limits))) throw new Error("Saved resource changes are pending. Apply them explicitly, or park the workspace before starting it.");
      if (e.blockedAt !== undefined) {
        if (!recover || now() - e.blockedAt < 60_000) throw new Error(e.reason);
        delete e.blockedAt; delete e.reason;
      }
      if (e.desiredRunning === false && !recover) throw new Error("Workspace is parked; explicit unpark is required.");
      for (const [id, until] of pending) if (until <= now()) pending.delete(id);
      await apply(c,e);
      if (!c.State.Running && options.prepareUsbGrant) {
        const peers = all.filter(container => container.Id !== c.Id && hasWorkspaceUsbGrant(container.Config.Labels ?? {}) && (container.State.Running || pending.has(idOf(container)!))).map(container => idOf(container)!);
        if (await options.prepareUsbGrant({ workspaceId, labels, recover, detached: e.usbDetached === true, peers })) e.usbDetached = true;
      }
      e.pending = false; delete e.applyError; e.desiredRunning = true; delete e.reason; await save(); pending.set(workspaceId, now() + 60_000);
      return null;
    })); },
  };
}
