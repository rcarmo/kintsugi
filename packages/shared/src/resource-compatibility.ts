import { lstat, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { isNotFoundError } from "@kintsugi/core";
import { GiB, MiB, workspaceDiskIdPattern, workspaceDiskImageDirectory, workspaceDiskImageSuffix } from "./workspace-disk.ts";
import { parseSystemVersion, resourcePolicyVersionLabel, resourceControlSystemVersion, workspaceMemoryPolicySystemVersion, workspaceTaskLimitsSystemVersion, workspaceDiskSystemVersion, workspaceDiskResourceVersion, workspaceDiskMiBSystemVersion, workspaceDiskMiBResourceVersion, workspaceSwapResourceVersion, workspaceSwapSystemVersion, workspaceResourceDefaultsResourceVersion, workspaceResourceDefaultsSystemVersion, workspaceReplacementRecoverySystemVersion, workspaceReplacementRecoveryAppVersion, workspaceReplacementRecoveryAppVersionLabel, systemVersionLabel } from "./system-version.ts";

const markerSchema=Type.Object({version:Type.Integer({minimum:1,maximum:2147483647})},{additionalProperties:false});
export async function requiredAppResourceStateVersion(appData:string):Promise<number>{
  let required=0;
  try {
    const policy=JSON.parse(await readFile(join(appData,"workspace-resource-policy.json"),"utf8"));
    required=Value.Parse(Type.Object({version:Type.Integer({minimum:2,maximum:2147483647})}),policy).version;
  } catch(error) { if(!isNotFoundError(error))throw error; }
  let directories;
  try{directories=await readdir(join(appData,"workspaces"),{withFileTypes:true});}catch(error){if(isNotFoundError(error))return required;throw error;}
  for(const directory of directories){if(!directory.isDirectory())continue;
    try{const data=await readFile(join(appData,"workspaces",directory.name,"metadata","resource-policy.json"),"utf8");required=Math.max(required,Value.Parse(markerSchema,JSON.parse(data)).version);}catch(error){if(!isNotFoundError(error))throw error;}
  }
  return required;
}
export async function requiredResourceStateVersion(systemData: string): Promise<number> {
  let required = await requiredAppResourceStateVersion(join(systemData, "app"));
  if (required >= workspaceDiskMiBResourceVersion) return required;
  // Published disks can outlive the app's workspace records. A .new image has never held workspace data.
  const diskRoot = join(systemData, "supervisor", workspaceDiskImageDirectory);
  try {
    const entries = await readdir(diskRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(workspaceDiskImageSuffix) || !workspaceDiskIdPattern.test(entry.name.slice(0, -workspaceDiskImageSuffix.length))) continue;
      const image = await lstat(join(diskRoot, entry.name), { throwIfNoEntry: false });
      if (!image?.isFile()) continue;
      if (image.size % MiB === 0 && image.size % GiB !== 0) return workspaceDiskMiBResourceVersion;
      required = Math.max(required, workspaceDiskResourceVersion);
    }
  } catch (error) { if (!isNotFoundError(error)) throw error; }
  return required;
}
export async function requiredWorkspaceReplacementSystemVersion(systemData: string): Promise<number> {
  let entries;
  try { entries = await readdir(join(systemData, "supervisor", "device-replacements"), { withFileTypes: true }); }
  catch (error) { if (isNotFoundError(error)) return 0; throw error; }
  const journals = entries.filter(entry => entry.isFile() && entry.name.endsWith(".json"));
  if (!journals.length) return 0;
  for (const journal of journals) {
    const value = JSON.parse(await readFile(join(systemData, "supervisor", "device-replacements", journal.name), "utf8"));
    Value.Parse(Type.Object({ source: Type.String({ pattern: "^[0-9a-f]{64}$" }), target: Type.Optional(Type.String({ pattern: "^[0-9a-f]{64}$" })), nonce: Type.String({ pattern: "^[0-9a-f]{32}$" }), previousSnapshot: Type.Optional(Type.String()) }), value);
  }
  return workspaceReplacementRecoverySystemVersion;
}

export function assertWorkspaceReplacementStateCompatible(required: number, appLabels: Readonly<Record<string, string>> | null | undefined, systemLabels: Readonly<Record<string, string>> | null | undefined): void {
  if (!required) return;
  if (parseSystemVersion(systemLabels?.[systemVersionLabel]) < required || parseSystemVersion(appLabels?.[workspaceReplacementRecoveryAppVersionLabel]) < workspaceReplacementRecoveryAppVersion) throw Error(`A workspace container replacement is unfinished. Select an App with replacement recovery version ${workspaceReplacementRecoveryAppVersion} and System version ${required}; retry after recovery or keep a compatible pair. No images were replaced.`);
}

export function assertResourceStateCompatible(required:number,appLabels:Readonly<Record<string,string>>|null|undefined,systemLabels?:Readonly<Record<string,string>>|null):void{
  if(required===0)return;
  const minimumSystem = required >= workspaceDiskMiBResourceVersion ? workspaceDiskMiBSystemVersion
    : required >= workspaceResourceDefaultsResourceVersion ? workspaceResourceDefaultsSystemVersion
    : required >= workspaceSwapResourceVersion ? workspaceSwapSystemVersion
    : required >= workspaceDiskResourceVersion ? workspaceDiskSystemVersion
    : required >= 3 ? workspaceTaskLimitsSystemVersion
    : required >= 2 ? workspaceMemoryPolicySystemVersion : resourceControlSystemVersion;
  if (parseSystemVersion(appLabels?.[resourcePolicyVersionLabel]) < required || (systemLabels !== undefined && parseSystemVersion(systemLabels?.[systemVersionLabel]) < minimumSystem)) {
    throw Error("Saved workspace resource limits require resource-aware app and System images. Select compatible images; desired allocations were not changed. Image rollback does not restore configuration.");
  }
}
