import type { WorkspaceSwapControl } from "./workspace-swap.ts";
import { assertResourceStateCompatible, requiredAppResourceStateVersion } from "../../../packages/shared/src/resource-compatibility.ts";
import { usbCdiDevice } from "../../../packages/shared/src/workspace-usb.ts";
import { workspaceConfigurationLabel } from "../../../packages/workspace/src/container-lifecycle.ts";
import { resourcePolicyVersionLabel, systemVersionLabel, workspaceSwapResourceVersion } from "../../../packages/shared/src/system-version.ts";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkspaceResourceControl, workspaceResourceDefaults } from "./workspace-resources.ts";
const GiB = 1024 ** 3;
function container(id: string, memory = 0) {
  const devices: Array<{ PathOnHost: string; PathInContainer: string }> = [];
  const requests: Array<{ Driver: string; DeviceIDs: string[] | null; Count?: number; Capabilities?: string[][]; Options?: Record<string, string> }> = [];
  const labels = Object.fromEntries([["com.kintsugi.type", "workspace"], ["com.kintsugi.workspace-id", id], ["com.kintsugi.namespace", "host"]]);
  return { Id: id, Name: `/kintsugi-${id}`, Config: { Labels: labels }, State: { Running: false, OOMKilled: false, Pid: 100, ExitCode: 0, FinishedAt: "" }, RestartCount: 0, HostConfig: { Privileged: false, Memory: memory, MemorySwap: memory, NanoCpus: 0, PidsLimit: 0, Devices: devices, DeviceRequests: requests } };
}
async function fixture(body: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const f = await setup(); try { await body(f); } finally { await rm(f.directory, { recursive: true, force: true }); }
}
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "kintsugi-resource-control-")); const file = join(directory, "state.json");
  const containers = [container("a"),container("b"),container("c"),container("d")];
  let time = 1000; let failUpdate=false; const kills = new Map<string,number>(); const failStops = new Set<string>(); const parked: string[] = []; const calls: string[][] = [];
  let sampleGate: Promise<void> | undefined, sampleEntered: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  let inspectionGate: Promise<void> | undefined, inspectionEntered: ReturnType<typeof Promise.withResolvers<void>> | undefined;
  async function docker(...args: string[]) {
    calls.push(args);
    if (args[0] === "ps") return containers.map(c => c.Id).join("\n");
    if (args[0] === "inspect") {
      if (inspectionGate) { inspectionEntered?.resolve(); const gate = inspectionGate; inspectionGate = undefined; await gate; }
      return JSON.stringify(containers);
    }
    const c = containers.find(c => c.Id === args.at(-1))!;
    if (args[0] === "stop") { if (failStops.has(c.Id)) throw Error("Fixture Docker stop refused"); c.State.Running = false; return c.Id; }
    if(args[0]==="update"&&args.includes("--memory")&&failUpdate)throw Error("Fixture Docker update refused");
    if (args[0] === "update") { if(args.includes("--memory")) c.HostConfig.Memory = Number(args[args.indexOf("--memory")+1]); if(args.includes("--memory-swap")) c.HostConfig.MemorySwap = Number(args[args.indexOf("--memory-swap")+1]); if(args.includes("--cpus")) c.HostConfig.NanoCpus = Number(args[args.indexOf("--cpus")+1])*1e9; if(args.includes("--pids-limit")) c.HostConfig.PidsLimit = Number(args[args.indexOf("--pids-limit")+1]); return c.Id; }
    throw Error("Unexpected Docker operation");
  }
  let meterFailure: string | undefined;
  async function meterDocker(args: string[]) {
    calls.push(args);
    const names = args.slice(3);
    const present = containers.filter(c => names.includes(c.Name.slice(1)));
    const missing = names.filter(name => !present.some(c => c.Name === `/${name}`));
    const stderr = meterFailure ?? missing.map(name => `Error response from daemon: No such container: ${name}`).join("\n");
    return { exitCode: stderr ? 1 : 0, stdout: JSON.stringify(present), stderr };
  }
  const create = (swap = 0, swapSupported = true, usbGrantCurrent?: Parameters<typeof createWorkspaceResourceControl>[0]["usbGrantCurrent"], prepareUsbGrant?: Parameters<typeof createWorkspaceResourceControl>[0]["prepareUsbGrant"], replaceDevices?: Parameters<typeof createWorkspaceResourceControl>[0]["replaceDevices"], swapControl?: WorkspaceSwapControl, enableDocker?: Parameters<typeof createWorkspaceResourceControl>[0]["enableDocker"], deviceReplacementPending?: Parameters<typeof createWorkspaceResourceControl>[0]["deviceReplacementPending"], recoverDeviceReplacement?: Parameters<typeof createWorkspaceResourceControl>[0]["recoverDeviceReplacement"], pendingDeviceReplacements?: Parameters<typeof createWorkspaceResourceControl>[0]["pendingDeviceReplacements"], admitDocker: Parameters<typeof createWorkspaceResourceControl>[0]["admitDocker"] = async () => {}, continueDocker: Parameters<typeof createWorkspaceResourceControl>[0]["continueDocker"] = enableDocker) => createWorkspaceResourceControl({ usbGrantCurrent, prepareUsbGrant, replaceDevices, admitDocker, continueDocker, enableDocker, deviceReplacementPending, pendingDeviceReplacements, recoverDeviceReplacement, swapControl, appData:join(directory,"app"), pids:4096, policyFile: swapControl ? join(directory, "app", "workspace-resource-policy.json") : join(directory, "global-policy.json"), swap, swapSupported, memory: 8*GiB, cpus: 6, cgroupParent: "/fixture/workloads", file, docker, meterDocker, now: () => time, readOom: async c => kills.get(c.Id) ?? 0, sample: async c => { if (sampleGate) { sampleEntered?.resolve(); const gate = sampleGate; sampleGate = undefined; await gate; } return c.State.Running ? {tasks:64,memory: 128*1024**2,memoryPeak:256*1024**2,swap:0,cpuCores:.5,effectiveMemory:c.HostConfig.Memory,effectiveAdditionalSwap:0,effectiveCpus:c.HostConfig.NanoCpus/1e9}: {}; }, park: async id => { parked.push(id); } });
  return { directory, file, containers, calls, kills, failStops, parked, create,
    pauseNextSample(gate: Promise<void>) { sampleGate = gate; sampleEntered = Promise.withResolvers<void>(); return sampleEntered.promise; },
    pauseNextInspection(gate: Promise<void>) { inspectionGate = gate; inspectionEntered = Promise.withResolvers<void>(); return inspectionEntered.promise; },
    refuseMeters: (message: string) => { meterFailure = message; },
    refuseUpdate: (value:boolean) => { failUpdate=value; }, advance: (ms: number) => { time += ms; } };
}
test("workspace defaults bound memory, CPU and processes on small and large installations", () => {
  expect(workspaceResourceDefaults(2*GiB,1)).toEqual({ memory: GiB, cpus: 1, pids: 1024 });
  expect(workspaceResourceDefaults(8*GiB,8)).toEqual({ memory: 4*GiB, cpus: 4, pids: 1024 });
  expect(workspaceResourceDefaults(64*GiB,64)).toEqual({ memory: 4*GiB, cpus: 4, pids: 1024 });
});
test("mixed real Docker null and count-only device fields do not break peer inspection", () => fixture(async f => {
  const [first, second, third] = f.containers;
  Reflect.set(first!.HostConfig, "Devices", null);
  Reflect.set(first!.HostConfig, "DeviceRequests", null);
  Object.assign(second!.HostConfig, { Devices: [{ PathOnHost: null, PathInContainer: null }], DeviceRequests: [{ Driver: "nvidia", DeviceIDs: null, Count: -1, Capabilities: [["gpu"]], Options: {} }] });
  Object.assign(third!.HostConfig, { Devices: undefined, DeviceRequests: undefined });
  const control = f.create();
  expect((await control.inspect("a")).workspaceId).toBe("a");
  expect((await control.inspect("b")).workspaceId).toBe("b");
}));

test("concurrent admission accepts overlapping RAM and CPU caps before Docker starts containers", () => fixture(async f => {
  const control = f.create();
  expect((await Promise.allSettled(["a","b","c","d"].map(id => control.admit(id)))).map(r=>r.status)).toEqual(["fulfilled","fulfilled","fulfilled","fulfilled"]);
  const snapshot=await control.inspect("a");
  expect(snapshot.capacity.otherMemory+snapshot.desired.memory).toBeGreaterThan(snapshot.capacity.workspaceBudget);
  expect(snapshot.capacity.otherCpus!+snapshot.desired.cpus).toBeGreaterThan(snapshot.capacity.cpus);
  expect(f.calls.filter(c=>c[0]==="update").every(c=>c.includes("no")&&c.includes("128"))).toBe(true);
}));
test("reconciliation keeps healthy overlapping 4+2+2 GiB caps and preserves management/build headroom", () => fixture(async f => {
  f.containers[0]!.HostConfig.Memory=4*GiB;f.containers[0]!.HostConfig.MemorySwap=4*GiB;
  f.containers.slice(1,3).forEach(c=>{c.HostConfig.Memory=2*GiB;c.HostConfig.MemorySwap=2*GiB;});
  f.containers.slice(0,3).forEach(c=>{c.State.Running=true;}); const control=f.create(),result=await control.reconcile();
  await control.reconcile(true);
  expect(f.containers.filter(c=>c.State.Running)).toHaveLength(3);expect(f.parked).toEqual([]);
  expect(["a","b","c"].every(id=>control.status().workspaces[id]!.desiredRunning)).toBe(true);
  expect(result.budget).toBe(Math.floor(8*GiB*.8));expect(result.aggregateMemory).toBe(8*GiB);
  // Even caps summing above the actual parent hard cap are not reservations.
  f.containers[3]!.State.Running=true;await control.reconcile();
  expect(f.containers.every(c=>c.State.Running)).toBe(true);expect(f.parked).toEqual([]);expect(f.calls.some(c=>c[0]==="stop")).toBe(false);
}));
test("configure allows overlapping limits while peers are running and pending admission", () => fixture(async f => {
  const control=f.create(2*GiB);
  await control.configure("a",{memory:4*GiB,additionalSwap:2*GiB,cpus:6});await control.admit("a");f.containers[0]!.State.Running=true;
  await control.configure("b",{memory:2*GiB,additionalSwap:2*GiB,cpus:6});await control.admit("b");
  f.containers[2]!.State.Running=true;
  const changed=await control.configure("c",{memory:2*GiB,additionalSwap:2*GiB,cpus:6});
  expect(changed.inSync).toBe(true);expect(changed.capacity.otherMemory).toBe(6*GiB);expect(changed.capacity.otherAdditionalSwap).toBe(4*GiB);
  await control.admit("c");f.containers[1]!.State.Running=true;f.containers[2]!.State.Running=true;
  await control.reconcile();expect(f.containers.slice(0,3).every(c=>c.State.Running)).toBe(true);expect(f.parked).toEqual([]);
  const maximum=await control.configure("d",{memory:changed.capacity.workspaceBudget,additionalSwap:2*GiB,cpus:6});
  expect(maximum.inSync).toBe(true);await control.admit("d");
}));
test("a child OOM trips durable containment without restarting the app or unrelated workspace", () => fixture(async f => {
  f.containers[0]!.State.Running=true;f.containers[1]!.State.Running=true;
  const control=f.create();await control.reconcile();f.kills.set("a",1);await control.reconcile();
  expect(f.containers[0]!.State.Running).toBe(false);expect(f.containers[1]!.State.Running).toBe(true);expect(f.parked).toContain("a");
  const state=JSON.parse(await readFile(f.file,"utf8"));expect(state.a.source).toBe("child-process cgroup OOM");expect(state.a.oomKills).toBe(1);
  const restored=f.create();await expect(restored.admit("a")).rejects.toThrow("OOM");
  await expect(restored.admit("a",true)).rejects.toThrow("OOM");f.advance(60_001);
  await expect(restored.admit("a")).rejects.toThrow("OOM");await restored.admit("a",true);
}));
test("PID 1 OOM exits stay blocked across replacement and explicit retry has a cooldown", () => fixture(async f => {
  const c=f.containers[0]!;c.State.OOMKilled=true;c.State.ExitCode=137;c.State.FinishedAt="2026-10-16T19:00:00Z";
  const control=f.create();await control.reconcile();expect(control.status().workspaces.a!.source).toBe("workspace-container OOM exit");
  f.containers[0]={...c,Id:"new-a",State:{...c.State,OOMKilled:false}};
  await expect(f.create().admit("a")).rejects.toThrow("OOM");
}));
test("nonzero operator limits survive controller restart, container recreation and future Docker changes", () => fixture(async f => {
  const c=f.containers[0]!;c.HostConfig.Memory=GiB;c.HostConfig.MemorySwap=GiB;c.HostConfig.NanoCpus=1e9;c.HostConfig.PidsLimit=256;
  await f.create().reconcile();f.containers[0]=container("a");f.containers[0]!.Id="replacement-a";
  await f.create().admit("a");expect(f.containers[0]!.HostConfig.Memory).toBe(GiB);expect(f.containers[0]!.HostConfig.NanoCpus).toBe(1e9);
  f.containers[0]!.HostConfig.Memory=512*1024**2;f.containers[0]!.HostConfig.MemorySwap=512*1024**2;
  await f.create().reconcile();
  expect(JSON.parse(await readFile(f.file,"utf8")).a.limits.memory).toBe(512*1024**2);
}));
test("diagnostics omit Docker commands/environment and retain only bounded structured runtime metadata", () => fixture(async f => {
  Object.assign(f.containers[0]!.Config,{Env:["TOKEN=do-not-report"],Cmd:["secret-command"]});
  const control=f.create();await control.reconcile();const report=JSON.stringify(control.status());expect(report).not.toContain("do-not-report");expect(report).not.toContain("secret-command");
}));

test("boot recovery leaves previously stopped containers parked rather than starting them", () => fixture(async f => {
  const result=await f.create().reconcile(true);
  expect(result.restore).toEqual([]);expect(f.parked).toEqual(["a","b","c","d"]);
  expect(f.calls.some(c=>c[0]==="start")).toBe(false);
}));
test("healthy running intent survives a hard restart, but a later operator stop clears it", () => fixture(async f => {
  f.containers[0]!.State.Running=true;const control=f.create();await control.reconcile();
  f.containers[0]!.State.Running=false;
  expect((await f.create().reconcile(true)).restore).toContain("a");
  await control.reconcile();expect(f.parked).toContain("a");
  expect((await f.create().reconcile(true)).restore).not.toContain("a");
}));

test("shutdown drains the observer without turning a service stop into a parked workspace", () => fixture(async f => {
  f.containers[0]!.State.Running=true;const control=f.create();await control.reconcile();await control.shutdown();
  f.containers[0]!.State.Running=false;await control.reconcile();expect(f.parked).not.toContain("a");
  await expect(control.admit("a")).rejects.toThrow("stopping");
  expect((await f.create().reconcile(true)).restore).toContain("a");
}));

test("explicit parking blocks attention-driven or stale-restore relaunches until explicit unpark", () => fixture(async f => {
  const control=f.create();await control.park("a");
  await expect(control.admit("a")).rejects.toThrow("explicit unpark");
  expect((await f.create().reconcile(true,["a"])).restore).not.toContain("a");
  f.containers[0]!.State.Running=true;await control.reconcile();expect(f.containers[0]!.State.Running).toBe(false);
  await control.admit("a",true);
}));

test("inspection is read-only and exposes desired, applied, usage and capacity without container secrets", () => fixture(async f => {
  f.containers[0]!.State.Running=true;const control=f.create();await control.reconcile();const before=await readFile(f.file,"utf8"),index=f.calls.length;
  const snapshot=await control.inspect("a");expect(snapshot.containerId).toBe("a");expect(snapshot.usage.memoryPeak).toBe(256*1024**2);expect(snapshot.desired.memory).toBe(4*GiB);expect(snapshot.inSync).toBe(true);
  expect(snapshot.capacity.workspaceBudget).toBe(Math.floor(8*GiB*.8));expect(f.calls.slice(index).every(c=>c[0]==="ps"||c[0]==="inspect")).toBe(true);expect(await readFile(f.file,"utf8")).toBe(before);
}));
test("RAM and CPU changes apply live and survive recreation without restarting unrelated workspaces", () => fixture(async f => {
  f.containers[0]!.State.Running=true;const control=f.create();await control.reconcile();const index=f.calls.length;
  const changed=await control.configure("a",{memory:GiB,additionalSwap:0,cpus:1.5});expect(changed.inSync).toBe(true);expect(changed.applied.memory).toBe(GiB);expect(changed.applied.memorySwap).toBe(GiB);expect(changed.applied.cpus).toBe(1.5);expect(changed.state.running).toBe(true);
  expect(f.calls.slice(index).some(c=>c[0]==="start"||c[0]==="stop"||c[0]==="restart")).toBe(false);
  f.containers[0]=container("a");f.containers[0]!.Id="new-a";await f.create().admit("a");expect(f.containers[0]!.HostConfig.Memory).toBe(GiB);expect(f.containers[0]!.HostConfig.NanoCpus).toBe(1.5e9);
}));
test("unsafe reductions need acknowledgement and individual limits must be finite and within capacity", () => fixture(async f => {
  f.containers[0]!.State.Running=true;const control=f.create();await control.reconcile();const before=await readFile(f.file,"utf8");
  await expect(control.configure("a",{memory:64*1024**2,additionalSwap:0,cpus:1})).rejects.toThrow("Confirm");expect(await readFile(f.file,"utf8")).toBe(before);
  for(const memory of [0,-1,Infinity,NaN])await expect(control.configure("a",{memory,additionalSwap:0,cpus:1})).rejects.toThrow();
  await expect(control.configure("a",{memory:7*GiB,additionalSwap:0,cpus:1})).rejects.toThrow("per-workspace maximum");
  await expect(control.configure("a",{memory:GiB,additionalSwap:1024**2,cpus:1})).rejects.toThrow("swap");
  await expect(control.configure("a",{memory:GiB,additionalSwap:0,cpus:7})).rejects.toThrow("CPU");
  const applied=await control.configure("a",{memory:64*1024**2,additionalSwap:0,cpus:1,acknowledgeMemoryReduction:true});expect(applied.inSync).toBe(true);
}));

test("failed live applies keep desired settings durable and do not silently retry or mark them in sync", () => fixture(async f => {
  f.containers[0]!.State.Running=true;const control=f.create();await control.reconcile();f.refuseUpdate(true);
  const failed=await control.configure("a",{memory:3*GiB,additionalSwap:0,cpus:2});expect(failed.pending).toBe(true);expect(failed.inSync).toBe(false);expect(failed.applied.memory).toBe(4*GiB);expect(failed.desired.memory).toBe(3*GiB);
  f.refuseUpdate(false);const restored=f.create();await restored.reconcile();expect(f.containers[0]!.HostConfig.Memory).toBe(4*GiB);expect((await restored.inspect("a")).pending).toBe(true);
  await expect(restored.admit("a")).rejects.toThrow("pending");
  // A failed live apply is not a reservation blocking another workspace.
  expect((await restored.configure("b",{memory:4*GiB,additionalSwap:0,cpus:6})).inSync).toBe(true);await restored.admit("b");
  expect((await restored.configure("a",{memory:3*GiB,additionalSwap:0,cpus:2})).inSync).toBe(true);
}));
test("additional swap caps overlap but each is bounded by shared swap capacity", () => fixture(async f => {
  const extra=128*1024**2,control=f.create(extra);
  for(const id of ["a","b","c","d"])await control.configure(id,{memory:GiB,additionalSwap:extra,cpus:1});
  expect((await control.inspect("a")).applied.memorySwap).toBe(GiB+extra);
  expect((await Promise.allSettled(["a","b","c","d"].map(id=>control.admit(id)))).every(r=>r.status==="fulfilled")).toBe(true);
  await expect(control.configure("a",{memory:GiB,additionalSwap:extra+1,cpus:1})).rejects.toThrow("swap capacity");
  f.containers.forEach(c=>{c.State.Running=true;});await control.reconcile();expect(f.parked).toEqual([]);
}));

test("kernels without swap controls still apply RAM and CPU safely without pretending to grant swap",()=>fixture(async f=>{
  const control=f.create(0,false);await control.reconcile();
  const changed=await control.configure("a",{memory:GiB,additionalSwap:0,cpus:1});expect(changed.inSync).toBe(true);expect(changed.capacity.swapSupported).toBe(false);
  expect(f.calls.filter(c=>c[0]==="update").every(c=>!c.includes("--memory-swap"))).toBe(true);
  await expect(control.configure("a",{memory:GiB,additionalSwap:1024**2,cpus:1})).rejects.toThrow("swap");
}));
test("pending admission protects startup intent, then expires so an operator stop stays parked",()=>fixture(async f=>{
  const control=f.create();await control.admit("a");await control.reconcile();expect(control.status().workspaces.a!.desiredRunning).toBe(true);expect(f.parked).not.toContain("a");
  f.advance(60_001);await control.admit("b");await control.reconcile();expect(control.status().workspaces.a!.desiredRunning).toBe(false);expect(f.parked).toContain("a");
}));
test("admission rejects individual operator caps beyond RAM, CPU or swap capacity",()=>fixture(async f=>{
  for(const configure of [(c:ReturnType<typeof container>)=>{c.HostConfig.Memory=7*GiB;c.HostConfig.MemorySwap=7*GiB;},(c:ReturnType<typeof container>)=>{c.HostConfig.NanoCpus=7e9;},(c:ReturnType<typeof container>)=>{c.HostConfig.Memory=GiB;c.HostConfig.MemorySwap=2*GiB;}]){
    configure(f.containers[0]=container("a"));await expect(f.create().admit("a")).rejects.toThrow();
  }
}));
test("last exit metadata remains visible after a successful retry and later recreation",()=>fixture(async f=>{
  const c=f.containers[0]!;c.State.OOMKilled=true;c.State.ExitCode=137;c.State.FinishedAt="2026-10-16T19:00:00Z";const control=f.create();await control.reconcile();f.advance(60_001);await control.admit("a",true);
  c.State.Running=true;c.State.OOMKilled=false;c.State.ExitCode=0;c.State.FinishedAt="0001-01-01T00:00:00Z";await control.reconcile();const value=await control.inspect("a");expect(value.lastExit).toMatchObject({code:137,finishedAt:"2026-10-16T19:00:00Z"});
}));

test("global workspace RAM caps persist, bound defaults and reject individual limits above them", () => fixture(async f => {
  const control = f.create();
  expect((await control.policy()).maximumMemory).toBe(Math.floor(8 * GiB * .8));
  const policy = await control.configurePolicy({ maximumMemory: 2 * GiB });
  expect(policy.defaultMemory).toBe(2 * GiB);
  expect(policy.configuredMaximumMemory).toBe(2 * GiB);
  await control.admit("a");
  expect(f.containers[0]!.HostConfig.Memory).toBe(2 * GiB);
  await expect(control.configure("b", { memory: 3 * GiB, additionalSwap: 0, cpus: 1 })).rejects.toThrow("per-workspace maximum");
  const restored = f.create();
  expect((await restored.policy()).maximumMemory).toBe(2 * GiB);
  await restored.admit("c");
  expect(f.containers[2]!.HostConfig.Memory).toBe(2 * GiB);
  expect(JSON.parse(await readFile(join(f.directory, "global-policy.json"), "utf8"))).toEqual({ version: 2, maximumMemory: 2 * GiB });
}));

test("reducing the global cap refuses conflicting saved or running allocations without resizing", () => fixture(async f => {
  const control = f.create();
  await control.configurePolicy({ maximumMemory: 4 * GiB });
  await control.configure("a", { memory: 3 * GiB, additionalSwap: 0, cpus: 1 });
  const file = join(f.directory, "global-policy.json"), before = await readFile(file, "utf8"), calls = f.calls.length;
  await expect(control.configurePolicy({ maximumMemory: 2 * GiB })).rejects.toThrow("a");
  expect(await readFile(file, "utf8")).toBe(before);
  expect(f.calls.slice(calls).some(call => ["update", "stop"].includes(call[0]!))).toBe(false);
  await control.configure("a", { memory: GiB, additionalSwap: 0, cpus: 1 });
  f.containers[1]!.State.Running = true;
  await expect(control.configurePolicy({ maximumMemory: 2 * GiB })).rejects.toThrow("b");
  await control.configure("b", { memory: GiB, additionalSwap: 0, cpus: 1, acknowledgeMemoryReduction: true });
  expect((await control.configurePolicy({ maximumMemory: 2 * GiB })).maximumMemory).toBe(2 * GiB);
}));

test("a global cap fences an out-of-band oversized running container without killing peers", () => fixture(async f => {
  const control = f.create(); await control.configurePolicy({ maximumMemory: 2 * GiB });
  await control.admit("a"); await control.admit("b");
  f.containers[0]!.State.Running = true; f.containers[1]!.State.Running = true;
  f.containers[0]!.HostConfig.Memory = 3 * GiB; f.containers[0]!.HostConfig.MemorySwap = 3 * GiB;
  await control.reconcile();
  expect(f.containers[0]!.State.Running).toBe(false);
  expect(f.containers[1]!.State.Running).toBe(true);
  expect(f.parked).toEqual(["a"]);
}));

test("global cap input and capacity validation leave policy unchanged", () => fixture(async f => {
  const control = f.create(); await control.configurePolicy({ maximumMemory: GiB });
  for (const maximumMemory of [0, -1, NaN, Infinity, 7 * GiB]) await expect(control.configurePolicy({ maximumMemory })).rejects.toThrow();
  expect((await control.policy()).maximumMemory).toBe(GiB);
}));

test("global RAM cap includes managed allocations whose containers are temporarily absent", () => fixture(async f => {
  const control = f.create(); await control.configure("a", { memory: 3 * GiB, additionalSwap: 0, cpus: 1 });
  f.containers.shift();
  await expect(control.configurePolicy({ maximumMemory: GiB })).rejects.toThrow("a");
  await Bun.write(join(f.directory, "app", "workspaces", "identity-tombstones.json"), JSON.stringify(["host\0a"]));
  await expect(control.configurePolicy({ maximumMemory: GiB })).resolves.toMatchObject({ maximumMemory: GiB });
}));

test("global resource defaults apply only to new workspaces and preserve an automatic RAM cap", () => fixture(async f => {
  const MiB = 1024 ** 2;
  const control = f.create(512 * MiB);
  await control.reconcile();
  const before = await control.inspect("a");
  const policy = await control.configurePolicy({ defaultMemory: 2 * GiB, defaultCpus: 2, defaultAdditionalSwap: 256 * MiB, defaultDiskGiB: 12, defaultPids: 2048 });
  expect(policy).toMatchObject({ maximumMemory: Math.floor(8 * GiB * .8), configuredMaximumMemory: undefined, defaultMemory: 2 * GiB, configuredDefaultMemory: 2 * GiB, defaultCpus: 2, configuredDefaultCpus: 2, cpuCapacity: 6, defaultAdditionalSwap: 256 * MiB, configuredDefaultAdditionalSwap: 256 * MiB, defaultDiskGiB: 12, configuredDefaultDiskGiB: 12, defaultPids: 2048, configuredDefaultPids: 2048 });
  expect((await control.inspect("a")).desired).toEqual(before.desired);
  f.containers.push(container("new"));
  await control.admit("new");
  expect(f.containers.at(-1)!.HostConfig).toMatchObject({ Memory: 2 * GiB, MemorySwap: 2 * GiB + 256 * MiB, NanoCpus: 2e9, PidsLimit: 2048 });
  const saved = JSON.parse(await readFile(join(f.directory, "global-policy.json"), "utf8"));
  expect(saved).toEqual({ version: 6, defaultMemory: 2 * GiB, defaultCpus: 2, defaultAdditionalSwap: 256 * MiB, defaultDiskGiB: 12, defaultPids: 2048 });
  expect(await f.create(512 * MiB).policy()).toMatchObject({ configuredMaximumMemory: undefined, defaultMemory: 2 * GiB, defaultCpus: 2, defaultAdditionalSwap: 256 * MiB, defaultDiskGiB: 12, defaultPids: 2048 });
  const precise = await control.configurePolicy({ defaultCpus: 1.1234567899 });
  expect(precise).toMatchObject({ defaultCpus: 1.123456789, configuredDefaultCpus: 1.1234567899 });
  f.containers.push(container("precise"));
  await control.admit("precise");
  expect(f.containers.at(-1)!.HostConfig.NanoCpus).toBe(1123456789);
}));

test("null restores Automatic resource defaults without pinning a RAM cap or changing existing allocations", () => fixture(async f => {
  const MiB = 1024 ** 2;
  const control = f.create(512 * MiB);
  await control.configurePolicy({ defaultMemory: 2 * GiB, defaultCpus: 2, defaultAdditionalSwap: 256 * MiB, defaultDiskGiB: 16, defaultPids: 2048 });
  f.containers.push(container("new"));
  await control.admit("new");
  const before = await control.inspect("new");
  const automatic = await control.configurePolicy({ defaultMemory: null, defaultCpus: null, defaultAdditionalSwap: null, defaultDiskGiB: null, defaultPids: null });
  expect(automatic).toMatchObject({ configuredMaximumMemory: undefined, defaultMemory: 4 * GiB, configuredDefaultMemory: undefined, defaultCpus: 4, configuredDefaultCpus: undefined, defaultAdditionalSwap: 0, configuredDefaultAdditionalSwap: undefined, defaultDiskGiB: 8, configuredDefaultDiskGiB: undefined, defaultPids: 1024, configuredDefaultPids: undefined });
  expect((await control.inspect("new")).desired).toEqual(before.desired);
  expect(await Bun.file(join(f.directory, "global-policy.json")).exists()).toBe(false);
}));

test("global defaults reject RAM, CPU and shared-swap values that new workspaces cannot use", () => fixture(async f => {
  const control = f.create(512 * 1024 ** 2);
  await expect(control.configurePolicy({ defaultMemory: 7 * GiB })).rejects.toThrow("per-workspace maximum");
  await expect(control.configurePolicy({ defaultCpus: 7 })).rejects.toThrow("effective CPU capacity");
  await expect(control.configurePolicy({ defaultAdditionalSwap: 513 * 1024 ** 2 })).rejects.toThrow("shared workload swap capacity");
  expect((await control.policy()).defaultAdditionalSwap).toBe(0);
  await control.configurePolicy({ maximumMemory: 3 * GiB, defaultMemory: 2 * GiB });
  await expect(control.configurePolicy({ maximumMemory: GiB })).rejects.toThrow("Default RAM limit");
}));

test("task defaults persist for new workspaces without resizing existing containers", () => fixture(async f => {
  const control=f.create();await control.reconcile();const before=f.calls.length;
  const policy=await control.configurePolicy({maximumMemory:4*GiB,defaultPids:2048});
  expect(policy.defaultPids).toBe(2048);expect(policy.pidsCapacity).toBe(4096);
  expect(f.calls.slice(before).some(c=>c[0]==="update"||c[0]==="stop")).toBe(false);
  expect((await control.inspect("a")).desired.pids).toBe(1024);
  f.containers.push(container("new"));await control.admit("new");
  expect(f.containers.at(-1)!.HostConfig.PidsLimit).toBe(2048);
  const restored=f.create();expect((await restored.policy()).defaultPids).toBe(2048);
  await restored.configurePolicy({maximumMemory:4*GiB});
  expect((await restored.policy()).defaultPids).toBe(2048);
  expect(JSON.parse(await readFile(join(f.directory,"global-policy.json"),"utf8"))).toEqual({version:3,maximumMemory:4*GiB,defaultPids:2048});
}));
test("task overrides apply live, survive restart and do not restart or resize peers",()=>fixture(async f=>{
  const control=f.create();await control.reconcile();f.containers[0]!.State.Running=true;
  const before=f.calls.length,changed=await control.configure("a",{memory:4*GiB,additionalSwap:0,cpus:4,pids:2048});
  expect(changed.applied.pids).toBe(2048);expect(changed.desired.pids).toBe(2048);expect(changed.inSync).toBe(true);
  expect(f.calls.slice(before).filter(c=>c[0]==="update").every(c=>c.at(-1)==="a")).toBe(true);
  expect(f.calls.slice(before).some(c=>c[0]==="stop"||c[0]==="start")).toBe(false);
  expect((await f.create().inspect("a")).desired.pids).toBe(2048);
  f.refuseUpdate(true);const failed=await control.configure("a",{memory:4*GiB,additionalSwap:0,cpus:4,pids:3072});
  expect(failed.pending).toBe(true);expect(failed.desired.pids).toBe(3072);expect(failed.applied.pids).toBe(2048);
}));
test("task validation refuses zero, tiny, fractional and over-budget defaults and overrides",()=>fixture(async f=>{
  const control=f.create();await control.configurePolicy({maximumMemory:4*GiB,defaultPids:1024});
  for(const pids of [0,127,-1,128.5,NaN,Infinity,4097]){
    await expect(control.configurePolicy({maximumMemory:4*GiB,defaultPids:pids})).rejects.toThrow();
    await expect(control.configure("a",{memory:GiB,additionalSwap:0,cpus:1,pids})).rejects.toThrow();
  }
  expect((await control.policy()).defaultPids).toBe(1024);
}));
test("task overrides refuse reductions below current usage before Docker is changed",()=>fixture(async f=>{
  const control=f.create();await control.reconcile();f.containers[0]!.State.Running=true;
  // A cgroup snapshot with a real task count is independent of process names or terminal markup.
  const busy=createWorkspaceResourceControl({memory:8*GiB,cpus:6,pids:4096,file:f.file,policyFile:join(f.directory,"global-policy.json"),cgroupParent:"/fixture/workloads",docker:async(...args)=>{f.calls.push(args);if(args[0]==="ps")return"a";if(args[0]==="inspect")return JSON.stringify([f.containers[0]]);throw Error("Docker must not be updated");},sample:async()=>({tasks:300,memory:128*1024**2})});
  await expect(busy.configure("a",{memory:4*GiB,additionalSwap:0,cpus:4,pids:256})).rejects.toThrow("Stop workspace processes");
}));

test("explicit task settings retain their version-3 downgrade fence after later RAM-only changes",()=>fixture(async f=>{
  await mkdir(join(f.directory,"app/workspaces/a"),{recursive:true});
  const control=f.create();
  await control.configure("a",{memory:GiB,additionalSwap:0,cpus:1,pids:2048});
  const marker=join(f.directory,"app/workspaces/a/metadata/resource-policy.json");
  expect(JSON.parse(await readFile(marker,"utf8"))).toEqual({version:3});
  await control.configure("a",{memory:2*GiB,additionalSwap:0,cpus:1});
  expect(JSON.parse(await readFile(marker,"utf8"))).toEqual({version:3});
  expect((await f.create().inspect("a")).desired.pids).toBe(2048);
}));

test("meter counters do not admit, start, reconfigure or persist parked/missing workspaces", () => fixture(async f => {
  const control = f.create();
  expect(await control.counters([])).toEqual({}); expect(f.calls).toEqual([]);
  const result = await control.counters(["a", "missing"]);
  expect(Object.keys(result).sort()).toEqual(["a", "missing"]);
  expect(result.a!.state).toBe("stopped"); expect(result.a!.cpuUsec).toBeNull();
  expect(result.missing!.state).toBe("unavailable");
  expect(f.calls).toEqual([["inspect", "--type", "container", "kintsugi-a", "kintsugi-missing"]]);
  expect((await control.counters(["missing"])).missing!.state).toBe("unavailable");
  expect(await Bun.file(f.file).exists()).toBe(false);
}));

test("meter inspection does not treat an unexpected Docker failure as a missing workspace", () => fixture(async f => {
  f.refuseMeters("Cannot connect to the Docker daemon");
  await expect(f.create().counters(["a", "missing"])).rejects.toThrow("Docker container inspection failed (exit 1)");
}));

test("a stale USB grant stops and parks only its workspace and cannot be restored or readmitted", () => fixture(async f => {
  const [usb, ordinary] = f.containers;
  usb!.State.Running = ordinary!.State.Running = true;
  let connected = true;
  const control = f.create(0, true, async id => id !== "a" || connected);
  await control.reconcile();
  expect(usb!.State.Running).toBe(true);
  connected = false;
  await control.reconcile();
  expect(f.parked).toContain("a");
  expect(f.parked).not.toContain("b");
  expect(f.calls).toContainEqual(["stop", "--time", "3", "a"]);
  expect(ordinary!.State.Running).toBe(true);
  expect((await control.reconcile(true, ["a"])).restore).not.toContain("a");
  await expect(control.admit("a")).rejects.toThrow("USB connection changed");
}));

test("a failed USB stop is retried without blocking resource reconciliation for peers", () => fixture(async f => {
  const [usb, ordinary] = f.containers;
  usb!.State.Running = ordinary!.State.Running = true;
  f.failStops.add("a");
  const control = f.create(0, true, async id => id !== "a");
  await control.reconcile();
  expect(usb!.State.Running).toBe(true);
  expect(control.status().workspaces.b!.desiredRunning).toBe(true);
  expect(control.status().workspaces.a!.desiredRunning).toBe(false);
  f.failStops.delete("a");
  await control.reconcile();
  expect(usb!.State.Running).toBe(false);
  expect(f.parked).toContain("a");
  expect(ordinary!.State.Running).toBe(true);
}));

test("explicit unpark can recover a stale USB workspace detached and safely restore it on the next System boot", () => fixture(async f => {
  const container = f.containers[0]!;
  Object.assign(container.Config.Labels, { "com.kintsugi.usb": "adapter", "com.kintsugi.usb-grant": "receipt" });
  const calls: boolean[] = [];
  const current = async (id: string) => id !== "a";
  const prepare: NonNullable<Parameters<typeof createWorkspaceResourceControl>[0]["prepareUsbGrant"]> = async input => {
    calls.push(input.detached);
    return true;
  };
  const first = f.create(0, true, current, prepare);
  await expect(first.admit("a")).rejects.toThrow("Unpark to start without USB");
  await first.admit("a", true);
  expect((await first.inspect("a")).hardware).toMatchObject({ usbProfile: "adapter", usbDetached: true });
  const restarted = f.create(0, true, current, prepare);
  expect((await restarted.reconcile(true, ["a"])).restore).toContain("a");
  await restarted.admit("a");
  expect(calls).toEqual([false, true]);
}));

test("device changes require parking, exclude admission and edits, and leave other workspaces responsive", () => fixture(async f => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const control = f.create(0, true, undefined, undefined, async (id, source, change) => {
    expect([id, source, change]).toEqual(["a", "a", { gpu: "mali" }]);
    entered.resolve();
    await release.promise;
  });
  await expect(control.changeDevices("a", { gpu: "mali" })).rejects.toThrow("Park the workspace");
  const limits = { memory: 2 * GiB, additionalSwap: 0, cpus: 2, pids: 512 };
  const before = await control.configure("a", limits);
  await control.park("a");
  const parked = join(f.directory, "app", "workspaces", "a", "metadata", "parked");
  await Bun.write(parked, "");
  const changed = control.changeDevices("a", { gpu: "mali" });
  try {
    await entered.promise;
    await expect(control.admit("a", true)).rejects.toThrow("container change");
    await expect(control.configure("a", limits)).rejects.toThrow("container change");
    await expect(control.changeDevices("a", { gpu: null })).rejects.toThrow("already in progress");
    await control.admit("b");
  } finally { release.resolve(); await changed; }
  expect((await control.inspect("a")).desired).toEqual(before.desired);
  expect(control.status().workspaces.a?.desiredRunning).toBe(false);
}));

test("Docker enablement requires a persisted park and exact active container, rejects grants, and fences lifecycle", () => fixture(async f => {
  const source = f.containers[0]!;
  source.Id = "a".repeat(64);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const enabled: string[][] = [];
  const control = f.create(0, true, undefined, undefined, undefined, undefined, async (id, containerId) => {
    enabled.push([id, containerId]);
    entered.resolve();
    await release.promise;
  });
  const request = { containerId: source.Id, confirm: "enable-docker-support" as const };
  await expect(control.enableDocker("a", "host", request)).rejects.toThrow("Park the workspace");
  await control.park("a");
  await mkdir(join(f.directory, "app", "workspaces", "a", "metadata"), { recursive: true });
  await Bun.write(join(f.directory, "app", "workspaces", "a", "metadata", "parked"), "");
  await expect(control.enableDocker("a", "host", { ...request, containerId: "b".repeat(64) })).rejects.toThrow("container changed");
  Object.assign(source.Config.Labels, { "com.kintsugi.gpu": "mali" });
  await expect(control.enableDocker("a", "host", request)).rejects.toThrow("limited device grant metadata");
  delete source.Config.Labels["com.kintsugi.gpu"];
  const changing = control.enableDocker("a", "host", request);
  await expect(control.enableDocker("a", "host", request)).rejects.toThrow("already in progress");
  try {
    await entered.promise;
    await expect(control.admit("a", true)).rejects.toThrow("container change");
    await expect(control.configure("a", { memory: 2 * GiB, additionalSwap: 0, cpus: 1 })).rejects.toThrow("container change");
    await expect(control.enableDocker("a", "host", request)).rejects.toThrow("already in progress");
    await control.admit("b");
  } finally { release.resolve(); await changing; }
  expect(enabled).toEqual([["a", source.Id]]);
  expect(control.status().workspaces.a?.desiredRunning).toBe(false);
  expect((await control.inspect("a")).dockerSupport).toBe("available");
}));

test("Docker enablement rejects incomplete checkpoints, namespace changes, retirement and partial device evidence", () => fixture(async f => {
  const source = f.containers[0]!;
  source.Id = "a".repeat(64);
  const control = f.create(0, true, undefined, undefined, undefined, undefined, async () => {});
  const request = { containerId: source.Id, confirm: "enable-docker-support" as const };
  await control.park("a");
  await mkdir(join(f.directory, "app", "workspaces", "a", "metadata"), { recursive: true });
  await Bun.write(join(f.directory, "app", "workspaces", "a", "metadata", "parked"), "");
  Object.assign(source.Config.Labels, { [workspaceConfigurationLabel]: "1" });
  await expect(control.enableDocker("a", "host", request)).rejects.toThrow("Missing configuration");
  const checkpoint = join(f.directory, "app", "workspaces", "a", "configuration", "checkpoint.json");
  await mkdir(join(f.directory, "app", "workspaces", "a", "configuration"), { recursive: true });
  await Bun.write(checkpoint, JSON.stringify({ phase: "configuring", files: [] }));
  await expect(control.enableDocker("a", "host", request)).rejects.toThrow("incomplete");
  await Bun.write(checkpoint, JSON.stringify({ phase: "configured", files: [] }));
  await expect(control.enableDocker("a", "another", request)).rejects.toThrow("namespace");
  await Bun.write(join(f.directory, "app", "workspaces", "identity-tombstones.json"), JSON.stringify(["host\0a"]));
  await expect(control.enableDocker("a", "host", request)).rejects.toThrow("namespace");
  await Bun.write(join(f.directory, "app", "workspaces", "identity-tombstones.json"), "[]");
  const evidence = [
    { labels: { "com.kintsugi.usb-grant": "receipt-only" }, expected: "limited device grant" },
    { labels: { "com.kintsugi.gpu-cdi": "fixture.dev/gpu=render" }, expected: "limited device grant" },
    { requests: [{ Driver: "cdi", DeviceIDs: [usbCdiDevice("a")] }], expected: "unattributed device request" },
    { requests: [{ Driver: "cdi", DeviceIDs: ["vendor.dev/gpu=unlabelled"] }], expected: "unattributed device request" },
    { requests: [{ Driver: "cdi", DeviceIDs: null, Count: -1, Capabilities: [["gpu"]], Options: {} }], expected: "unattributed device request" },
    { devices: [{ PathOnHost: "/dev/mali0", PathInContainer: "/dev/mali0" }], expected: "direct device mapping" },
  ];
  for (const partial of evidence) {
    Object.assign(source.Config.Labels, partial.labels ?? {});
    source.HostConfig.DeviceRequests = partial.requests ?? [];
    source.HostConfig.Devices = partial.devices ?? [];
    await expect(control.enableDocker("a", "host", request)).rejects.toThrow(partial.expected);
    for (const key of ["com.kintsugi.usb-grant", "com.kintsugi.gpu-cdi"]) delete source.Config.Labels[key];
    source.HostConfig.DeviceRequests = [];
    source.HostConfig.Devices = [];
  }
  const state = JSON.parse(await readFile(f.file, "utf8"));
  state.a.usbDetached = true;
  await Bun.write(f.file, JSON.stringify(state));
  const detached = f.create(0, true, undefined, undefined, undefined, undefined, async () => {});
  await expect(detached.enableDocker("a", "host", request)).rejects.toThrow("limited device grant metadata");
}));

test("System admission refuses required incomplete configuration before Docker start", () => fixture(async f => {
  const source = f.containers[0]!;
  Object.assign(source.Config.Labels, { [workspaceConfigurationLabel]: "1" });
  const control = f.create();
  await expect(control.admit("a", true)).rejects.toThrow("Missing configuration");
  const checkpoint = join(f.directory, "app", "workspaces", "a", "configuration", "checkpoint.json");
  await mkdir(join(f.directory, "app", "workspaces", "a", "configuration"), { recursive: true });
  await Bun.write(checkpoint, JSON.stringify({ phase: "configuring", files: [] }));
  await expect(control.admit("a", true)).rejects.toThrow("incomplete");
  expect(f.calls.some(call => call[0] === "start")).toBe(false);
  await Bun.write(checkpoint, JSON.stringify({ phase: "configured", files: [] }));
  await control.admit("a", true);
}));

test("pending replacement recovery runs before eligibility and stale confirmations cannot mutate the recovered target", () => fixture(async f => {
  const source = f.containers[0]!;
  source.Id = "a".repeat(64);
  const request = { containerId: source.Id, confirm: "enable-docker-support" as const };
  let pending = true;
  const recovered: string[] = [];
  const control = f.create(0, true, undefined, undefined, undefined, undefined, async () => {}, async () => pending, async id => { recovered.push(id); pending = false; source.Id = "b".repeat(64); });
  await mkdir(join(f.directory, "app", "workspaces", "a", "metadata"), { recursive: true });
  await Bun.write(join(f.directory, "app", "workspaces", "a", "metadata", "parked"), "");
  await expect(control.enableDocker("a", "host", request)).rejects.toThrow("recovered");
  expect(recovered).toEqual(["a"]);
  await expect(control.enableDocker("a", "host", request)).rejects.toThrow("container changed");
}));

test("App handoff closes admission, waits for accepted work, fences periodic recovery and releases on failure paths", () => fixture(async f => {
  const source = f.containers[0]!;
  source.Id = "a".repeat(64);
  await controlPark(f, "a");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let recoveries = 0;
  const control = f.create(0, true, undefined, undefined, undefined, undefined, async () => { entered.resolve(); await release.promise; }, async () => false, async () => { recoveries++; }, async () => []);
  const request = { containerId: source.Id, confirm: "enable-docker-support" as const };
  const changing = control.enableDocker("a", "host", request);
  await entered.promise;
  let handoffReady = false;
  const handoff = control.beginContainerHandoff().then(releaseHandoff => { handoffReady = true; return releaseHandoff; });
  await Bun.sleep(5);
  expect(handoffReady).toBe(false);
  await expect(control.inspect("a")).rejects.toThrow("installation update or rollback");
  await expect(control.enableDocker("a", "host", request)).rejects.toThrow("installation update or rollback");
  const beforeReconcile = f.calls.length;
  await control.reconcile();
  expect(recoveries).toBe(0);
  expect(f.calls.slice(beforeReconcile).some(call => call[0] === "update")).toBe(true);
  release.resolve();
  await changing;
  const releaseHandoff = await handoff;
  await expect(control.inspect("a")).rejects.toThrow("installation update or rollback");
  releaseHandoff();
  expect((await control.inspect("a")).workspaceId).toBe("a");
}));

async function controlPark(f: Awaited<ReturnType<typeof setup>>, id: string) {
  await mkdir(join(f.directory, "app", "workspaces", id, "metadata"), { recursive: true });
  await Bun.write(join(f.directory, "app", "workspaces", id, "metadata", "parked"), "");
}


test("shutdown drains an App-only replacement handoff before System teardown can finish", () => fixture(async f => {
  const control = f.create();
  const release = await control.beginContainerHandoff();
  let finished = false;
  const shutdown = control.shutdown().then(() => { finished = true; });
  await Bun.sleep(5);
  expect(finished).toBe(false);
  release();
  await shutdown;
  expect(finished).toBe(true);
}));

test("a recovery-capable App handoff keeps an unresolved journal fenced to its workspace instead of blocking peers", () => fixture(async f => {
  let pending = true;
  const control = f.create(0, true, undefined, undefined, undefined, undefined, undefined, async id => id === "a" && pending, async () => { if (pending) throw new Error("recovery refused"); }, async () => pending ? ["a"] : []);
  const release = await control.beginContainerHandoff();
  release();
  await expect(control.inspect("a")).rejects.toThrow("recovery refused");
  expect((await control.inspect("b")).workspaceId).toBe("b");
  pending = false;
  expect((await control.inspect("a")).workspaceId).toBe("a");
}));

test("reconciliation retries orphaned durable journals but never recovers an active local operation", () => fixture(async f => {
  const orphaned = new Set(["a"]);
  const recovered: string[] = [];
  const control = f.create(0, true, undefined, undefined, undefined, undefined, undefined, async id => orphaned.has(id), async id => { recovered.push(id); orphaned.delete(id); }, async () => [...orphaned]);
  await control.reconcile();
  expect(recovered).toEqual(["a"]);

  const markerOnly = new Set(["marker-only"]);
  const markerRecovery: string[] = [];
  const markerControl = f.create(0, true, undefined, undefined, undefined, undefined, undefined, async () => false, async id => { markerRecovery.push(id); markerOnly.delete(id); }, async () => [...markerOnly]);
  await markerControl.reconcile();
  expect(markerRecovery).toEqual(["marker-only"]);

  const source = f.containers[1]!;
  source.Id = "b".repeat(64);
  await control.park("b");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let activePending = false;
  const active = f.create(0, true, undefined, undefined, undefined, undefined, async () => { activePending = true; entered.resolve(); await release.promise; }, async id => activePending && id === "b", async () => { throw new Error("active recovery must not run"); }, async () => activePending ? ["b"] : []);
  await mkdir(join(f.directory, "app", "workspaces", "b", "metadata"), { recursive: true });
  await Bun.write(join(f.directory, "app", "workspaces", "b", "metadata", "parked"), "");
  const changing = active.enableDocker("b", "host", { containerId: source.Id, confirm: "enable-docker-support" });
  let shutdownFinished = false;
  try {
    await entered.promise;
    const stopping = active.shutdown().then(() => { shutdownFinished = true; });
    await Bun.sleep(5);
    expect(shutdownFinished).toBe(false);
    await active.reconcile();
  } finally { activePending = false; release.resolve(); await changing; await active.shutdown(); }
  expect(shutdownFinished).toBe(true);
}));

test("background Docker enablement waits for durable admission before acknowledgement and rejects invalid input without admission", () => fixture(async f => {
  const source = f.containers[0]!;
  source.Id = "a".repeat(64);
  await controlPark(f, "a");
  const admissionEntered = Promise.withResolvers<void>();
  const admissionRelease = Promise.withResolvers<void>();
  const continuationEntered = Promise.withResolvers<void>();
  const continuationRelease = Promise.withResolvers<void>();
  let admissions = 0, continuations = 0;
  const control = f.create(0, true, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    async () => { admissions++; admissionEntered.resolve(); await admissionRelease.promise; },
    async () => { continuations++; continuationEntered.resolve(); await continuationRelease.promise; },
  );
  let acknowledged = false;
  const request = control.beginEnableDocker("a", "host", { containerId: source.Id, confirm: "enable-docker-support" }).then(value => { acknowledged = true; return value; });
  await admissionEntered.promise;
  await Bun.sleep(5);
  expect(acknowledged).toBe(false);
  expect((await control.inspect("a")).containerChange).toEqual({ direction: "enable", pending: true });
  expect(admissions).toBe(1);
  expect(continuations).toBe(0);
  admissionRelease.resolve();
  await continuationEntered.promise;
  expect(await request).toBeNull();
  expect((await control.inspect("a")).containerChange).toEqual({ direction: "enable", pending: true });
  await expect(control.beginEnableDocker("a", "host", { containerId: source.Id, confirm: "enable-docker-support" })).rejects.toThrow("already in progress");
  expect((await control.inspect("a")).containerChange).toEqual({ direction: "enable", pending: true });
  expect(continuations).toBe(1);
  const successor = control.beginEnableDocker("a", "host", { containerId: source.Id, confirm: "enable-docker-support" });
  continuationRelease.resolve();
  await expect(successor).rejects.toThrow("already in progress");
  await Bun.sleep(5);
  expect((await control.inspect("a")).containerChange).toBeUndefined();

  source.State.Running = true;
  const invalid = f.create(0, true, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    async () => { admissions++; },
    async () => { continuations++; },
  );
  await expect(invalid.beginEnableDocker("a", "host", { containerId: source.Id, confirm: "enable-docker-support" })).rejects.toThrow("Park");
  expect((await invalid.inspect("a")).containerChange).toBeUndefined();
  expect(admissions).toBe(1);
  expect(continuations).toBe(1);
  source.State.Running = false;
  let retried = false;
  const retry = f.create(0, true, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    async () => {}, async () => { retried = true; });
  await retry.beginEnableDocker("a", "host", { containerId: source.Id, confirm: "enable-docker-support" });
  expect(retried).toBe(true);
}));

test("snapshot cannot outlive the reserved ownership and container identity", () => fixture(async f => {
  const source = f.containers[0]!;
  source.Id = "a".repeat(64);
  await controlPark(f, "a");
  const sample = Promise.withResolvers<void>();
  const entered = f.pauseNextSample(sample.promise);
  const control = f.create(0, true, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    async () => {}, async () => {},
  );
  const changing = control.beginEnableDocker("a", "host", { containerId: source.Id, confirm: "enable-docker-support" });
  await entered;
  source.Config.Labels["com.kintsugi.namespace"] = "other";
  sample.resolve();
  await expect(changing).rejects.toThrow("changed before Docker admission");
}));

test("durable admission persists parked restart intent before continuation", () => fixture(async f => {
  const source = f.containers[0]!;
  source.Id = "a".repeat(64);
  await controlPark(f, "a");
  const admission = Promise.withResolvers<void>();
  const continuation = Promise.withResolvers<void>();
  const stateAtAdmission: boolean[] = [];
  const control = f.create(0, true, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    async () => {
      stateAtAdmission.push(JSON.parse(await readFile(f.file, "utf8")).a.desiredRunning);
      admission.resolve();
    },
    async () => { await continuation.promise; },
  );
  await control.beginEnableDocker("a", "host", { containerId: source.Id, confirm: "enable-docker-support" });
  await admission.promise;
  expect(stateAtAdmission).toEqual([false]);
  continuation.resolve();
}));

test("background Docker disable reports disable direction while the unprivileged replacement is pending", () => fixture(async f => {
  const source = f.containers[0]!;
  source.Id = "a".repeat(64);
  source.HostConfig.Privileged = true;
  await controlPark(f, "a");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const control = f.create(0, true, undefined, undefined, undefined, undefined, async () => {}, undefined, undefined, undefined,
    async () => {}, async () => { entered.resolve(); await release.promise; source.HostConfig.Privileged = false; });
  await control.beginDockerChange("a", "host", { containerId: source.Id, confirm: "disable-docker-support" });
  await entered.promise;
  expect((await control.inspect("a")).containerChange).toEqual({ direction: "disable", pending: true });
  release.resolve();
  for (let attempt = 0; attempt < 50; attempt++) {
    if (!(await control.inspect("a")).containerChange) break;
    await Bun.sleep(2);
  }
  expect((await control.inspect("a"))).toMatchObject({ dockerSupport: "available" });
}));

test("background Docker enablement acknowledges after admission and exposes pending then authoritative outcome", () => fixture(async f => {
  const source = f.containers[0]!;
  source.Id = "a".repeat(64);
  await controlPark(f, "a");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let conversions = 0;
  const control = f.create(0, true, undefined, undefined, undefined, undefined, async () => {
    conversions++;
    entered.resolve();
    await release.promise;
    source.HostConfig.Privileged = true;
  });
  const request = { containerId: source.Id, confirm: "enable-docker-support" as const };
  await expect(control.beginEnableDocker("a", "host", request)).resolves.toBeNull();
  await entered.promise;
  expect((await control.inspect("a")).containerChange).toEqual({ direction: "enable", pending: true });
  source.Config.Labels["com.kintsugi.namespace"] = "other";
  await expect(control.inspect("a", "host")).rejects.toThrow("ownership changed");
  source.Config.Labels["com.kintsugi.namespace"] = "host";
  release.resolve();
  for (let attempt = 0; attempt < 50; attempt++) {
    const snapshot = await control.inspect("a");
    if (snapshot.dockerSupport === "enabled" && !snapshot.containerChange) break;
    await Bun.sleep(2);
  }
  expect((await control.inspect("a"))).toMatchObject({ dockerSupport: "enabled" });
  expect(conversions).toBe(1);
}));

test("an inspect that settles during sampled snapshot returns authoritative state instead of stale pending", () => fixture(async f => {
  const source = f.containers[0]!;
  source.Id = "a".repeat(64);
  await controlPark(f, "a");
  const converting = Promise.withResolvers<void>();
  const releaseConversion = Promise.withResolvers<void>();
  const sampleGate = Promise.withResolvers<void>();
  const control = f.create(0, true, undefined, undefined, undefined, undefined, async () => {
    converting.resolve();
    await releaseConversion.promise;
    source.HostConfig.Privileged = true;
  });
  await control.beginEnableDocker("a", "host", { containerId: source.Id, confirm: "enable-docker-support" });
  await converting.promise;
  const sampleEntered = f.pauseNextSample(sampleGate.promise);
  const inspecting = control.inspect("a");
  await sampleEntered;
  releaseConversion.resolve();
  await Bun.sleep(5);
  sampleGate.resolve();
  const result = await inspecting;
  expect(result.dockerSupport).toBe("enabled");
  expect(result.containerChange).toBeUndefined();
}));

test("an inspect that spans terminal settlement returns authoritative state instead of stale pending", () => fixture(async f => {
  const source = f.containers[0]!;
  source.Id = "a".repeat(64);
  await controlPark(f, "a");
  const converting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const control = f.create(0, true, undefined, undefined, undefined, undefined, async () => {
    converting.resolve();
    await release.promise;
    source.HostConfig.Privileged = true;
  });
  await control.beginEnableDocker("a", "host", { containerId: source.Id, confirm: "enable-docker-support" });
  await converting.promise;
  const inspectionGate = Promise.withResolvers<void>();
  const entered = f.pauseNextInspection(inspectionGate.promise);
  const inspecting = control.inspect("a");
  await entered;
  release.resolve();
  await Bun.sleep(5);
  inspectionGate.resolve();
  const result = await inspecting;
  expect(result.dockerSupport).toBe("enabled");
  expect(result.containerChange).toBeUndefined();
}));

test("failed background Docker enablement is reported without an automatic retry", () => fixture(async f => {
  const source = f.containers[0]!;
  source.Id = "a".repeat(64);
  await controlPark(f, "a");
  let conversions = 0, pending = false;
  const control = f.create(0, true, undefined, undefined, undefined, undefined, undefined,
    async () => pending, async () => { pending = false; }, async () => pending ? ["a"] : [],
    async () => {}, async () => { conversions++; throw new Error("fixture replacement refused"); },
  );
  await control.beginEnableDocker("a", "host", { containerId: source.Id, confirm: "enable-docker-support" });
  for (let attempt = 0; attempt < 50; attempt++) {
    const snapshot = await control.inspect("a");
    if (snapshot.containerChange?.pending === false) break;
    await Bun.sleep(2);
  }
  expect((await control.inspect("a")).containerChange).toEqual({ direction: "enable", pending: false, failure: "fixture replacement refused" });
  expect(conversions).toBe(1);
  pending = true;
  expect((await control.inspect("a")).containerChange).toBeUndefined();
}));

test("disable and re-enable pass explicit direction through durable admission and continuation", () => fixture(async f => {
  const source = f.containers[0]!;
  source.Id = "a".repeat(64);
  source.HostConfig.Privileged = true;
  await controlPark(f, "a");
  const admissions: boolean[] = [];
  const continuations: boolean[] = [];
  const control = f.create(0, true, undefined, undefined, undefined, undefined, async () => {}, undefined, undefined, undefined,
    async (_id, _container, enabled) => { admissions.push(enabled); },
    async (_id, _container, enabled) => { continuations.push(enabled); },
  );
  await control.beginDockerChange("a", "host", { containerId: source.Id, confirm: "disable-docker-support" });
  expect(admissions).toEqual([false]);
  expect(continuations).toEqual([false]);
  expect(JSON.parse(await readFile(f.file, "utf8")).a.desiredRunning).toBe(false);
  source.HostConfig.Privileged = false;
  await control.beginDockerChange("a", "host", { containerId: source.Id, confirm: "enable-docker-support" });
  expect(admissions).toEqual([false, true]);
  expect(continuations).toEqual([false, true]);
}));

test("disable refuses an already-unprivileged source and stale container identity", () => fixture(async f => {
  const source = f.containers[0]!;
  source.Id = "a".repeat(64);
  await controlPark(f, "a");
  const control = f.create(0, true, undefined, undefined, undefined, undefined, async () => {}, undefined, undefined, undefined,
    async () => {}, async () => {},
  );
  await expect(control.beginDockerChange("a", "host", { containerId: source.Id, confirm: "disable-docker-support" })).rejects.toThrow("already disabled");
  source.HostConfig.Privileged = true;
  await expect(control.beginDockerChange("a", "host", { containerId: "b".repeat(64), confirm: "disable-docker-support" })).rejects.toThrow("container changed");
}));

test("Docker enablement snapshots only advertise the capability from supporting Systems", () => fixture(async f => {
  const source = f.containers[0]!;
  expect((await f.create().inspect("a")).dockerSupport).toBeUndefined();
  const supported = f.create(0, true, undefined, undefined, undefined, undefined, async () => {});
  expect((await supported.inspect("a")).dockerSupport).toBe("available");
  source.HostConfig.Privileged = true;
  expect((await supported.inspect("a")).dockerSupport).toBe("enabled");
}));

test("shared swap changes preserve RAM, task defaults and individual swap limits; resetting removes the newer policy version", () => fixture(async f => {
  const MiB = 1024 ** 2;
  let effective = 0;
  const swapControl: WorkspaceSwapControl = {
    systemLimit: () => effective,
    async inspect() { return { maximum: 1024 * MiB, automatic: 0, effective }; },
    async apply(next, change) {
      const limit = next ?? 0;
      await change?.check(limit);
      await change?.save();
      effective = limit;
      return limit;
    },
  };
  const control = f.create(0, true, undefined, undefined, undefined, swapControl);
  const path = join(f.directory, "app", "workspace-resource-policy.json");
  await control.configurePolicy({ maximumMemory: 2 * GiB, defaultPids: 512 });
  const before = await control.inspect("a");
  expect((await control.configureSharedSwap({ sharedSwap: 1024 * MiB })).sharedSwap).toMatchObject({ configured: 1024 * MiB, effective: 1024 * MiB });
  expect((await control.inspect("a")).desired).toEqual(before.desired);
  await control.configure("a", { memory: 512 * MiB, additionalSwap: 512 * MiB, cpus: 1, pids: 512 });
  await expect(control.configureSharedSwap({ sharedSwap: 128 * MiB })).rejects.toThrow("these workspaces first: a");
  expect((await control.policy()).sharedSwap?.effective).toBe(1024 * MiB);
  expect(await requiredAppResourceStateVersion(join(f.directory, "app"))).toBe(workspaceSwapResourceVersion);
  expect(() => assertResourceStateCompatible(workspaceSwapResourceVersion, { [resourcePolicyVersionLabel]: String(workspaceSwapResourceVersion) }, { [systemVersionLabel]: "8" })).toThrow("resource-aware");
  const restarted = f.create(0, true, undefined, undefined, undefined, swapControl);
  expect((await restarted.policy()).sharedSwap?.configured).toBe(1024 * MiB);
  f.containers.shift();
  await expect(restarted.configureSharedSwap({ sharedSwap: null })).rejects.toThrow("these workspaces first: a");
  await Bun.write(join(f.directory, "app", "workspaces", "identity-tombstones.json"), JSON.stringify(["host\0a"]));
  const legacy = f.containers[0]!;
  legacy.HostConfig.Memory = 512 * MiB;
  legacy.HostConfig.MemorySwap = 640 * MiB;
  await expect(restarted.configureSharedSwap({ sharedSwap: null })).rejects.toThrow("these workspaces first: b");
  await restarted.configure("b", { memory: 512 * MiB, additionalSwap: 0, cpus: 1, pids: 512 });
  await restarted.configureSharedSwap({ sharedSwap: null });
  const saved = await restarted.policy();
  expect(saved).toMatchObject({ maximumMemory: 2 * GiB, defaultPids: 512, sharedSwap: { effective: 0 } });
  expect(saved.sharedSwap?.configured).toBeUndefined();
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ version: 3, maximumMemory: 2 * GiB, defaultPids: 512 });
}));


test("reducing shared swap also protects the configured default for new workspaces", () => fixture(async f => {
  const MiB = 1024 ** 2;
  let effective = 0;
  const swapControl: WorkspaceSwapControl = {
    systemLimit: () => effective,
    async inspect() { return { maximum: 1024 * MiB, automatic: 0, effective }; },
    async apply(next, change) {
      const limit = next ?? 0;
      await change?.check(limit);
      await change?.save();
      effective = limit;
      return limit;
    },
  };
  const control = f.create(0, true, undefined, undefined, undefined, swapControl);
  await control.configureSharedSwap({ sharedSwap: 512 * MiB });
  await control.configurePolicy({ defaultAdditionalSwap: 256 * MiB });
  await expect(control.configureSharedSwap({ sharedSwap: 128 * MiB })).rejects.toThrow("default additional swap");
  await control.configurePolicy({ defaultAdditionalSwap: null });
  expect((await control.configureSharedSwap({ sharedSwap: 128 * MiB })).defaultAdditionalSwap).toBe(0);
}));

test("reset clears a persisted swap policy on a host without swap controls", () => fixture(async f => {
  // Use the fixture's policy path when the platform provides no swap controller.
  await Bun.write(join(f.directory, "global-policy.json"), JSON.stringify({ version: workspaceSwapResourceVersion, maximumMemory: GiB, sharedSwap: GiB }));
  const control = f.create(0, false);
  expect((await control.policy()).sharedSwap).toMatchObject({ configured: GiB, effective: 0, unavailable: true });
  await expect(control.configureSharedSwap({ sharedSwap: 0 })).rejects.toThrow("does not provide Linux swap controls");
  const saved = await control.configureSharedSwap({ sharedSwap: null });
  expect(saved.sharedSwap).toBeUndefined();
  expect(saved.configuredMaximumMemory).toBe(GiB);
  expect(JSON.parse(await readFile(join(f.directory, "global-policy.json"), "utf8"))).toEqual({ version: 2, maximumMemory: GiB });
}));
