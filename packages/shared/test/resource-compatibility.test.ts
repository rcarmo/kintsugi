import { expect,test } from "bun:test";
import { mkdir,mkdtemp,rm,truncate,writeFile } from "node:fs/promises";
import {join} from "node:path";
import {tmpdir} from "node:os";
import { GiB, MiB } from "../src/workspace-disk.ts";
import { requiredWorkspaceReplacementSystemVersion, assertWorkspaceReplacementStateCompatible, requiredAppResourceStateVersion,requiredResourceStateVersion,assertResourceStateCompatible } from "../src/resource-compatibility.ts";
import {resourcePolicyVersionLabel,systemVersionLabel,workspaceReplacementRecoveryAppVersionLabel,workspaceReplacementRecoverySystemVersion,workspaceResourceDefaultsResourceVersion,workspaceResourceDefaultsSystemVersion} from "../src/system-version.ts";

test("configured resource markers require a reader without changing network format or empty-install compatibility",async()=>{
  const root=await mkdtemp(join(tmpdir(),"resource-compatibility-"));const app=join(root,"app"),directory=join(app,"workspaces","fixture","metadata");
  try{
    expect(await requiredResourceStateVersion(root)).toBe(0);await mkdir(directory,{recursive:true});await writeFile(join(directory,"resource-policy.json"),JSON.stringify({version:1}));
    expect(await requiredResourceStateVersion(root)).toBe(1);expect(await requiredAppResourceStateVersion(app)).toBe(1);
    expect(()=>assertResourceStateCompatible(0,{},{})).not.toThrow();
    expect(()=>assertResourceStateCompatible(1,{[resourcePolicyVersionLabel]:"1"},{[systemVersionLabel]:"3"})).not.toThrow();
    expect(()=>assertResourceStateCompatible(1,{}, {[systemVersionLabel]:"3"})).toThrow("resource-aware");
    expect(()=>assertResourceStateCompatible(1,{[resourcePolicyVersionLabel]:"1"},{[systemVersionLabel]:"2"})).toThrow("resource-aware");
    await rm(join(app,"workspaces","fixture"),{recursive:true});expect(await requiredResourceStateVersion(root)).toBe(0);
  }finally{await rm(root,{recursive:true,force:true});}
});
test("malformed markers do not silently authorise a downgrade",async()=>{
  const root=await mkdtemp(join(tmpdir(),"resource-compatibility-invalid-"));const directory=join(root,"workspaces","fixture","metadata");
  try{await mkdir(directory,{recursive:true});await writeFile(join(directory,"resource-policy.json"),'{"version":0}');await expect(requiredAppResourceStateVersion(root)).rejects.toThrow();}finally{await rm(root,{recursive:true,force:true});}
});

test("global RAM policy fences old app/System images even with no workspaces", async () => {
  const root = await mkdtemp(join(tmpdir(), "global-resource-compatibility-"));
  try {
    await writeFile(join(root, "workspace-resource-policy.json"), JSON.stringify({ version: 2, maximumMemory: 2 * 1024 ** 3 }));
    expect(await requiredAppResourceStateVersion(root)).toBe(2);
    expect(() => assertResourceStateCompatible(2, { [resourcePolicyVersionLabel]: "2" }, { [systemVersionLabel]: "4" })).not.toThrow();
    expect(() => assertResourceStateCompatible(2, { [resourcePolicyVersionLabel]: "1" }, { [systemVersionLabel]: "4" })).toThrow();
    expect(() => assertResourceStateCompatible(2, { [resourcePolicyVersionLabel]: "2" }, { [systemVersionLabel]: "3" })).toThrow();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("saved task defaults and overrides fence pre-task-policy app and System images",async()=>{
 const root=await mkdtemp(join(tmpdir(),"task-resource-compatibility-"));
 try{
  await writeFile(join(root,"workspace-resource-policy.json"),JSON.stringify({version:3,maximumMemory:2*1024**3,defaultPids:2048}));
  expect(await requiredAppResourceStateVersion(root)).toBe(3);
  expect(()=>assertResourceStateCompatible(3,{[resourcePolicyVersionLabel]:"3"},{[systemVersionLabel]:"5"})).not.toThrow();
  expect(()=>assertResourceStateCompatible(3,{[resourcePolicyVersionLabel]:"2"},{[systemVersionLabel]:"5"})).toThrow();
  expect(()=>assertResourceStateCompatible(3,{[resourcePolicyVersionLabel]:"3"},{[systemVersionLabel]:"4"})).toThrow();
  await rm(join(root,"workspace-resource-policy.json"));await mkdir(join(root,"workspaces/one/metadata"),{recursive:true});
  await writeFile(join(root,"workspaces/one/metadata/resource-policy.json"),JSON.stringify({version:3}));
  expect(await requiredAppResourceStateVersion(root)).toBe(3);
 }finally{await rm(root,{recursive:true,force:true});}
});

test("saved installation defaults prevent either image from downgrading without a compatible reader", async () => {
  const root = await mkdtemp(join(tmpdir(), "workspace-defaults-compatibility-"));
  try {
    await writeFile(join(root, "workspace-resource-policy.json"), JSON.stringify({ version: workspaceResourceDefaultsResourceVersion, defaultCpus: 1.5, defaultDiskGiB: 16 }));
    const required = await requiredAppResourceStateVersion(root);
    expect(required).toBe(workspaceResourceDefaultsResourceVersion);
    const app = { [resourcePolicyVersionLabel]: String(required) };
    const system = { [systemVersionLabel]: String(workspaceResourceDefaultsSystemVersion) };
    expect(() => assertResourceStateCompatible(required, app, system)).not.toThrow();
    expect(() => assertResourceStateCompatible(required, { [resourcePolicyVersionLabel]: String(required - 1) }, system)).toThrow();
    expect(() => assertResourceStateCompatible(required, app, { [systemVersionLabel]: String(workspaceResourceDefaultsSystemVersion - 1) })).toThrow();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("published workspace disk images fence downgrades even without app metadata", async () => {
  const root = await mkdtemp(join(tmpdir(), "orphan-disk-compatibility-"));
  try {
    const images = join(root, "supervisor/workspace-disks");
    await mkdir(images, { recursive: true });
    await writeFile(join(images, "workspace.ext4.new"), "unpublished");
    await writeFile(join(images, "unrelated.txt"), "unrelated");
    expect(await requiredResourceStateVersion(root)).toBe(0);
    await writeFile(join(images, "workspace.ext4"), "published image fixture");
    expect(await requiredResourceStateVersion(root)).toBe(4);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("pending workspace replacement journals explicitly require recovery-aware System images", async () => {
  const root = await mkdtemp(join(tmpdir(), "workspace-replacement-compatibility-"));
  try {
    const journals = join(root, "supervisor/device-replacements");
    expect(await requiredWorkspaceReplacementSystemVersion(root)).toBe(0);
    await mkdir(journals, { recursive: true });
    await writeFile(join(journals, "existing.json"), JSON.stringify({ source: "a".repeat(64), nonce: "1".repeat(32) }));
    const required = await requiredWorkspaceReplacementSystemVersion(root);
    expect(required).toBe(workspaceReplacementRecoverySystemVersion);
    const app = { [workspaceReplacementRecoveryAppVersionLabel]: "1" };
    expect(() => assertWorkspaceReplacementStateCompatible(required, app, { [systemVersionLabel]: "8" })).toThrow("unfinished");
    expect(() => assertWorkspaceReplacementStateCompatible(required, {}, { [systemVersionLabel]: "10" })).toThrow("unfinished");
    expect(() => assertWorkspaceReplacementStateCompatible(required, app, { [systemVersionLabel]: "10" })).not.toThrow();
    expect(() => assertWorkspaceReplacementStateCompatible(0, {}, { [systemVersionLabel]: "8" })).not.toThrow();
    await writeFile(join(journals, "existing.json"), "{}");
    await expect(requiredWorkspaceReplacementSystemVersion(root)).rejects.toThrow();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("managed disk state requires disk-aware app and System images", async () => {
  const root = await mkdtemp(join(tmpdir(), "disk-resource-compatibility-"));
  try {
    const metadata = join(root, "app/workspaces/new/metadata");
    await mkdir(metadata, { recursive: true });
    await writeFile(join(metadata, "resource-policy.json"), JSON.stringify({ version: 4 }));
    const required = await requiredResourceStateVersion(root);
    expect(required).toBe(4);
    expect(() => assertResourceStateCompatible(required, { [resourcePolicyVersionLabel]: "3" })).toThrow();
    expect(() => assertResourceStateCompatible(required, { [resourcePolicyVersionLabel]: "4" }, { [systemVersionLabel]: "7" })).toThrow();
    expect(() => assertResourceStateCompatible(required, { [resourcePolicyVersionLabel]: "4" }, { [systemVersionLabel]: "8" })).not.toThrow();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a MiB-sized disk requires reader 7 and System 13 even without its original workspace record", async () => {
  const root = await mkdtemp(join(tmpdir(), "mib-disk-compatibility-"));
  const diskRoot = join(root, "supervisor/workspace-disks");
  const image = join(diskRoot, "orphan.ext4");
  try {
    await mkdir(diskRoot, { recursive: true });
    await writeFile(image, "");
    await truncate(image, 8 * GiB);
    expect(await requiredResourceStateVersion(root)).toBe(4);
    await truncate(image, 8 * GiB + MiB);
    expect(await requiredResourceStateVersion(root)).toBe(7);
    const metadata = join(root, "app/workspaces/existing/metadata");
    await mkdir(metadata, { recursive: true });
    await writeFile(join(metadata, "resource-policy.json"), '{"version":7}');
    expect(await requiredAppResourceStateVersion(join(root, "app"))).toBe(7);
    expect(() => assertResourceStateCompatible(7, { [resourcePolicyVersionLabel]: "6" })).toThrow();
    expect(() => assertResourceStateCompatible(7, { [resourcePolicyVersionLabel]: "7" }, { [systemVersionLabel]: "12" })).toThrow();
    expect(() => assertResourceStateCompatible(7, { [resourcePolicyVersionLabel]: "7" }, { [systemVersionLabel]: "13" })).not.toThrow();
  } finally { await rm(root, { recursive: true, force: true }); }
});
