import type { JsonObject } from "@kintsugi/core";
import { expect, test } from "bun:test";
import { handleWorkspaceResourceSettings, type WorkspaceMemoryPolicyBackend } from "../src/server/settings/workspace-resources.ts";
import { matchAdminRoute } from "../src/server/admin/routes.ts";

const GiB = 1024 ** 3;
const request = (method: string, input?: JsonObject) => new Request("https://management.example/settings/workspace-resources", { method, headers: { accept: "application/json", "content-type": "application/json" }, body: input ? JSON.stringify(input) : undefined });
const policy = { maximumMemory: 2 * GiB, capacity: 6 * GiB, defaultMemory: 2 * GiB };

test("global RAM API parses finite caps and rejects arbitrary configuration fields", async () => {
  const calls: number[] = [];
  const backend: WorkspaceMemoryPolicyBackend = { available: async () => true, inspect: async () => policy, configure: async changes => {
    const maximumMemory = changes.maximumMemory ?? policy.maximumMemory;
    calls.push(maximumMemory);
    return { ...policy, maximumMemory };
  } };
  expect((await handleWorkspaceResourceSettings(request("GET"), new URL(request("GET").url), backend))!.status).toBe(200);
  const invalid: JsonObject[] = [{ maximumMemory: 0 }, { maximumMemory: "2048" }, { maximumMemory: GiB, command: "resize-all" }, { maximumMemory: -1 }];
  for (const input of invalid) {
    expect((await handleWorkspaceResourceSettings(request("POST", input), new URL(request("GET").url), backend))!.status).toBe(400);
  }
  expect(calls).toEqual([]);
  const response = (await handleWorkspaceResourceSettings(request("POST", { maximumMemory: GiB }), new URL(request("GET").url), backend))!;
  expect(response.status).toBe(200);
  expect((await response.json()).workspaceMemoryPolicy.maximumMemory).toBe(GiB);
  expect(calls).toEqual([GiB]);
});

test("global defaults convert form units and clear blank values without changing the RAM ceiling", async () => {
  const calls: unknown[] = [];
  const backend: WorkspaceMemoryPolicyBackend = { available: async () => true, inspect: async () => policy, configure: async input => { calls.push(input); return policy; } };
  const base = request("GET").url;
  const form = new Request(base, { method: "POST", headers: { accept: "application/json" }, body: new URLSearchParams({ defaultMemoryMiB: "640", defaultCpus: "1.5", defaultPids: "", defaultAdditionalSwapMiB: "256", defaultDiskGiB: "" }) });
  expect((await handleWorkspaceResourceSettings(form, new URL(base), backend))?.status).toBe(200);
  expect(calls).toEqual([{ defaultMemory: 640 * 1024 ** 2, defaultCpus: 1.5, defaultPids: null, defaultAdditionalSwap: 256 * 1024 ** 2, defaultDiskGiB: null }]);
  const json = request("POST", { defaultCpus: null, defaultDiskGiB: 16 });
  expect((await handleWorkspaceResourceSettings(json, new URL(base), backend))?.status).toBe(200);
  expect(calls.at(-1)).toEqual({ defaultCpus: null, defaultDiskGiB: 16 });
  const invalid: JsonObject[] = [{}, { defaultCpus: 0 }, { defaultMemory: -1 }, { defaultDiskGiB: 4.5 }, { defaultAdditionalSwap: "0" }, { maxFiles: 10 }];
  for (const bad of invalid) {
    expect((await handleWorkspaceResourceSettings(request("POST", bad), new URL(base), backend))?.status).toBe(400);
  }
  expect(calls).toHaveLength(2);
});

test("global RAM API reports conflicts and requires explicit security scope", async () => {
  const backend: WorkspaceMemoryPolicyBackend = { available: async () => true, inspect: async () => policy, configure: async () => { throw Error("Lower conflicting workspace limits first"); } };
  const response = (await handleWorkspaceResourceSettings(request("POST", { maximumMemory: GiB }), new URL(request("GET").url), backend))!;
  expect(response.status).toBe(409);
  expect((await response.json()).error.message).toContain("conflicting");
  expect(matchAdminRoute("POST", "/settings/workspace-resources")?.scopes).toEqual(["security"]);
  expect(matchAdminRoute("GET", "/settings/workspace-resources")?.scopes).toEqual(["security"]);
  backend.available = async () => false;
  expect((await handleWorkspaceResourceSettings(request("GET"), new URL(request("GET").url), backend))!.status).toBe(503);
});

test("task defaults use the same strict JSON and form boundary as RAM policy",async()=>{
 const calls:unknown[]=[];
 const backend:WorkspaceMemoryPolicyBackend={available:async()=>true,inspect:async()=>({...policy,defaultPids:1024,pidsCapacity:4096}),configure:async input=>{calls.push(input);return {...policy,defaultPids:input.defaultPids ?? 1024,pidsCapacity:4096};}};
 const response=(await handleWorkspaceResourceSettings(request("POST",{maximumMemory:GiB,defaultPids:2048}),new URL(request("GET").url),backend))!;
 expect(response.status).toBe(200);expect((await response.json()).workspaceMemoryPolicy.defaultPids).toBe(2048);
 const form=new Request(request("GET").url,{method:"POST",headers:{accept:"application/json"},body:new URLSearchParams({maximumMemoryMiB:"1024",defaultPids:"3072"})});
 expect((await handleWorkspaceResourceSettings(form,new URL(form.url),backend))!.status).toBe(200);
 expect(calls).toEqual([{maximumMemory:GiB,defaultPids:2048},{maximumMemory:GiB,defaultPids:3072}]);
 for(const defaultPids of [0,127,1.5,"2048"]){expect((await handleWorkspaceResourceSettings(request("POST",{maximumMemory:GiB,defaultPids}),new URL(request("GET").url),backend))!.status).toBe(400);}
});
