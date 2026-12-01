import { Value } from "typebox/value";
import { readJsonObject, requestAcceptsJson, type JsonObject } from "@kintsugi/core";
import { errorMessage, escapeHtml } from "@kintsugi/shared";
import { workspaceMemoryPolicyChangeSchema, workspaceSharedSwapChangeSchema, type WorkspaceSharedSwapChange, type WorkspaceMemoryPolicyChange, type WorkspaceMemoryPolicySnapshot } from "@kintsugi/shared/workspace-resources";
import { workspaceMemoryPolicyAvailable, inspectWorkspaceMemoryPolicy, configureWorkspaceMemoryPolicy, configureWorkspaceSharedSwap } from "@kintsugi/workspace";
import { buttonHtml } from "@kintsugi/design-system/button";
import { jsonResponse, response, stream, replace, wantsStream } from "@kintsugi/shared/http";

const MiB = 1024 ** 2;
export interface WorkspaceMemoryPolicyBackend {
  available(): Promise<boolean>;
  inspect(): Promise<WorkspaceMemoryPolicySnapshot>;
  configureSwap?(changes: WorkspaceSharedSwapChange): Promise<WorkspaceMemoryPolicySnapshot>;
  configure(changes: WorkspaceMemoryPolicyChange): Promise<WorkspaceMemoryPolicySnapshot>;
}
const backend: WorkspaceMemoryPolicyBackend = { available: workspaceMemoryPolicyAvailable, inspect: inspectWorkspaceMemoryPolicy, configure: configureWorkspaceMemoryPolicy, configureSwap: configureWorkspaceSharedSwap };
function renderSharedSwap(swap: WorkspaceMemoryPolicySnapshot["sharedSwap"]): string {
  if (!swap) return `<h3>Shared workload swap</h3><p>This setting needs the updated System and Linux swap controls.</p>`;
  const configured = swap.configured;
  const maximum = swap.maximum / MiB;
  const active = Math.floor(swap.effective / MiB);
  const input = configured === undefined ? active : configured / MiB;
  const action = "/settings/workspace-resources/swap";
  const reset = `<form method="post" action="${action}" data-turbo="true"><input type="hidden" name="automatic" value="1">${buttonHtml({ type: "submit", variant: "secondary", content: { kind: "caption", caption: `Use Docker default (${swap.automatic / MiB} MiB)` } })}</form>`;
  if (swap.unavailable) return `<h3>Shared workload swap</h3><p>The saved limit is ${input} MiB, but this host does not provide swap controls. You can clear the setting before moving to an older System.</p>${reset}`;
  const status = configured === undefined ? `Using the System container’s default allowance: ${active} MiB.`
    : `Saved: ${input} MiB. Effective: ${active} MiB.`;
  return `<h3>Shared workload swap</h3>
    <p>${status} The host and its cgroups allow up to ${maximum} MiB for workloads.</p>
    ${maximum === 0 ? '<p>No swap is available to workloads. Enable swap on the Docker host and check its cgroup limits.</p>' : ''}
    <form method="post" action="${action}" data-turbo="true">
      <label class="settings-field"><span class="settings-field-label">Shared workload swap (MiB)</span><input class="text-field" name="sharedSwapMiB" type="number" min="0" max="${maximum}" step="1" value="${input}" required></label>
      <p>Zero turns off workload swap. Saving applies without restarting workspaces. Per-workspace swap limits are unchanged.</p>
      ${buttonHtml({ type: "submit", variant: "primary", content: { kind: "caption", caption: "Save shared swap" } })}
    </form>
    ${configured === undefined ? "" : reset}`;
}

function defaultField(name: string, label: string, current: number | undefined, configured: number | undefined, min: number, max: number, step = "1"): string {
  const value = configured === undefined ? "" : ` value="${configured}"`;
  const placeholder = current === undefined ? "Automatic" : `Automatic (${current})`;
  const effective = configured !== undefined && current !== undefined && configured !== current
    ? `<small>Effective for new workspaces: ${current}</small>` : "";
  return `<label class="settings-field"><span class="settings-field-label">${label}</span><input class="text-field" name="${name}" type="number" min="${min}" max="${max}" step="${step}"${value} placeholder="${placeholder}">${effective}</label>`;
}

function renderDefaults(policy: WorkspaceMemoryPolicySnapshot): string {
  if (policy.defaultCpus === undefined || policy.defaultDiskGiB === undefined || policy.defaultAdditionalSwap === undefined) {
    const notice = `<h3>Defaults for new workspaces</h3><p>Default RAM: ${Math.floor(policy.defaultMemory / MiB)} MiB. Update System to edit RAM, CPU, per-workspace swap and storage defaults.</p>`;
    if (policy.defaultPids === undefined || policy.pidsCapacity === undefined) return notice;
    return `${notice}<form method="post" action="/settings/workspace-resources" data-turbo="true">
      <input type="hidden" name="maximumMemoryMiB" value="${policy.maximumMemory / MiB}">
      <label class="settings-field"><span class="settings-field-label">Default task limit per workspace</span><input class="text-field" name="defaultPids" type="number" min="128" max="${policy.pidsCapacity}" step="1" value="${policy.defaultPids}" required></label>
      ${buttonHtml({ type: "submit", variant: "primary", content: { kind: "caption", caption: "Save task default" } })}</form>`;
  }
  const inMiB = (bytes: number | undefined) => bytes === undefined ? undefined : bytes / MiB;
  return `<h3>Defaults for new workspaces</h3>
    <p>Leave a field blank to use its automatic setting. These defaults do not change existing workspaces or reserve capacity. Use Workspace Properties to change an existing workspace.</p>
    <form method="post" action="/settings/workspace-resources" data-turbo="true">
      ${defaultField("defaultMemoryMiB", "RAM (MiB)", inMiB(policy.defaultMemory), inMiB(policy.configuredDefaultMemory), 6, 1024 ** 2, "any")}
      ${defaultField("defaultCpus", "CPU limit (cores)", policy.defaultCpus, policy.configuredDefaultCpus, 0.01, 1024, "any")}
      ${defaultField("defaultPids", "Task limit (processes and threads)", policy.defaultPids, policy.configuredDefaultPids, 128, 1048576)}
      ${defaultField("defaultAdditionalSwapMiB", "Additional swap (MiB)", inMiB(policy.defaultAdditionalSwap), inMiB(policy.configuredDefaultAdditionalSwap), 0, 1024 ** 2, "any")}
      ${defaultField("defaultDiskGiB", "Initial managed storage for files (GiB)", policy.defaultDiskGiB, policy.configuredDefaultDiskGiB, 1, 1024)}
      <p>Additional swap draws from the shared workload swap below. The storage setting sizes new managed disks; it does not resize existing disks or limit the number of files.</p>
      ${buttonHtml({ type: "submit", variant: "primary", content: { kind: "caption", caption: "Save workspace defaults" } })}</form>`;
}

export async function renderWorkspaceResourceSettings(error = "", saved = false, control = backend): Promise<string> {
  let policy: WorkspaceMemoryPolicySnapshot | undefined;
  let unavailable = "";
  try {
    if (await control.available()) policy = await control.inspect();
    else unavailable = "Update the installation to enable global workspace RAM limits (System compatibility version 4).";
  } catch (failure) { unavailable = errorMessage(failure); }
  const content = policy ? `${renderDefaults(policy)}<h3>Installation RAM ceiling</h3>
    <form method="post" action="/settings/workspace-resources" data-turbo="true">
    <p>This cap limits the RAM that can be configured for any workspace. To lower it, first lower any conflicting workspace limits in Workspace Properties. Saving will not restart workspaces or reduce their limits.</p>
    <label class="settings-field"><span class="settings-field-label">Maximum RAM per workspace (MiB)</span><input class="text-field" name="maximumMemoryMiB" type="number" min="6" max="${policy.capacity / MiB}" step="any" value="${policy.maximumMemory / MiB}" required></label>
    <p>The installation currently allows up to ${Math.floor(policy.capacity / MiB)} MiB per workspace.</p>
    ${buttonHtml({ type: "submit", variant: "primary", content: { kind: "caption", caption: "Save RAM ceiling" } })}</form>${renderSharedSwap(policy.sharedSwap)}` : `<p>${escapeHtml(unavailable)}</p>`;
  return `<section class="settings-sec" id="workspace_resource_settings">${error ? `<p class="settings-error" role="alert">${escapeHtml(error)}</p>` : saved ? '<p role="status">Workspace resource settings saved.</p>' : ""}${content}</section>`;
}
export async function handleWorkspaceResourceSettings(request: Request, url: URL, control = backend): Promise<Response | undefined> {
  const swap = url.pathname === "/settings/workspace-resources/swap";
  if (!swap && url.pathname !== "/settings/workspace-resources") return;
  if (swap && request.method !== "POST") return response("Method not allowed", { status: 405, headers: { allow: "POST" } });
  if (!["GET", "POST"].includes(request.method)) return response("Method not allowed", { status: 405, headers: { allow: "GET, POST" } });
  if (request.method === "GET") {
    if (!requestAcceptsJson(request)) return response(await renderWorkspaceResourceSettings("", false, control));
    if (!await control.available()) return jsonResponse({ error: { code: "workspace_resource_policy_unavailable", message: "Update System to compatibility version 4." } }, { status: 503 });
    return jsonResponse({ workspaceMemoryPolicy: await control.inspect() });
  }
  if (swap) return handleSharedSwap(request, control);
  let changes: WorkspaceMemoryPolicyChange;
  try {
    let input: JsonObject;
    if (request.headers.get("content-type")?.includes("application/json")) input = await readJsonObject(request);
    else {
      const data = await request.formData();
      input = {};
      for (const [name, property, unit] of [
        ["maximumMemoryMiB", "maximumMemory", MiB],
        ["defaultMemoryMiB", "defaultMemory", MiB],
        ["defaultCpus", "defaultCpus", 1],
        ["defaultPids", "defaultPids", 1],
        ["defaultAdditionalSwapMiB", "defaultAdditionalSwap", MiB],
        ["defaultDiskGiB", "defaultDiskGiB", 1],
      ] as const) {
        const value = data.get(name);
        if (value === null) continue;
        if (value instanceof File) throw new Error("Resource limits must be numbers.");
        input[property] = value.trim() ? Number(value) * unit : null;
      }
    }
    if (!Object.keys(input).length || !Value.Check(workspaceMemoryPolicyChangeSchema, input)) throw new Error("Enter valid resource limits or leave defaults blank for Automatic. The RAM ceiling must be at least 6 MiB.");
    changes = input;
  } catch (error) {
    const message = errorMessage(error);
    if (requestAcceptsJson(request)) return jsonResponse({ error: { code: "invalid_workspace_resource_policy", message } }, { status: 400 });
    return workspacePolicyRefused(request, message, control);
  }
  try {
    const policy = await control.configure(changes);
    return workspacePolicySaved(request, policy, control);
  } catch (error) {
    return workspacePolicyRefused(request, errorMessage(error), control);
  }
}


async function handleSharedSwap(request: Request, control: WorkspaceMemoryPolicyBackend): Promise<Response> {
  let input: JsonObject;
  try {
    if (request.headers.get("content-type")?.includes("application/json")) input = await readJsonObject(request);
    else {
      const data = await request.formData();
      const size = data.get("sharedSwapMiB");
      if (data.get("automatic") === "1") input = { sharedSwap: null };
      else if (size === null || size === "" || size instanceof File) throw new Error("Enter a whole number of MiB.");
      else input = { sharedSwap: Number(size) * MiB };
    }
    if (!Value.Check(workspaceSharedSwapChangeSchema, input)) throw new Error("Enter a whole number of MiB, from zero to 1 TiB.");
  } catch (error) {
    const message = errorMessage(error);
    if (requestAcceptsJson(request)) return jsonResponse({ error: { code: "invalid_workspace_swap", message } }, { status: 400 });
    return workspacePolicyRefused(request, message, control);
  }
  try {
    if (!control.configureSwap) throw new Error("Update System to configure shared swap.");
    return workspacePolicySaved(request, await control.configureSwap(input), control);
  } catch (error) {
    return workspacePolicyRefused(request, errorMessage(error), control);
  }
}

async function workspacePolicySaved(request: Request, policy: WorkspaceMemoryPolicySnapshot, control: WorkspaceMemoryPolicyBackend): Promise<Response> {
  if (requestAcceptsJson(request)) return jsonResponse({ workspaceMemoryPolicy: policy });
  return wantsStream(request) ? stream(replace("workspace_resource_settings", await renderWorkspaceResourceSettings("", true, control))) : Response.redirect(new URL("/settings?section=workspace-resources", request.url), 303);
}

async function workspacePolicyRefused(request: Request, message: string, control: WorkspaceMemoryPolicyBackend): Promise<Response> {
  if (requestAcceptsJson(request)) return jsonResponse({ error: { code: "workspace_resource_policy_refused", message } }, { status: 409 });
  const html = await renderWorkspaceResourceSettings(message, false, control);
  return wantsStream(request) ? stream(replace("workspace_resource_settings", html), { status: 422 }) : response(html, { status: 422 });
}
