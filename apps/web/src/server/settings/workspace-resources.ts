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

export async function renderWorkspaceResourceSettings(error = "", saved = false, control = backend): Promise<string> {
  let policy: WorkspaceMemoryPolicySnapshot | undefined;
  let unavailable = "";
  try {
    if (await control.available()) policy = await control.inspect();
    else unavailable = "Update the installation to enable global workspace RAM limits (System compatibility version 4).";
  } catch (failure) { unavailable = errorMessage(failure); }
  const content = policy ? `<form method="post" action="/settings/workspace-resources" data-turbo="true">
    <p>This hard cap applies to every workspace, including new workspaces and individual RAM limit changes. It leaves the installation’s shared management and build budget intact.</p>
    <label class="settings-field"><span class="settings-field-label">Maximum RAM per workspace (MiB)</span><input class="text-field" name="maximumMemoryMiB" type="number" min="6" max="${policy.capacity / MiB}" step="any" value="${policy.maximumMemory / MiB}" required></label>
    ${policy.defaultPids !== undefined && policy.pidsCapacity !== undefined ? `<label class="settings-field"><span class="settings-field-label">Default task limit per workspace</span><input class="text-field" name="defaultPids" type="number" min="128" max="${policy.pidsCapacity}" step="1" value="${policy.defaultPids}" required></label><p>Tasks include processes and threads. Starts at 1,024 tasks; new workspaces inherit this setting. Existing limits stay unchanged and can be edited in Workspace Properties. Shared installation task ceiling: ${policy.pidsCapacity}. Limits do not reserve capacity.</p>` : "<p>Update System to compatibility version 5 to edit task defaults.</p>"}
    <p>Current default: ${Math.floor(policy.defaultMemory / MiB)} MiB. Installation ceiling: ${Math.floor(policy.capacity / MiB)} MiB.</p>
    <p>To lower this cap, first lower any conflicting workspace limits in Workspace Properties. Saving will not restart workspaces or silently reduce running limits.</p>
    ${buttonHtml({ type: "submit", variant: "primary", content: { kind: "caption", caption: "Save resource settings" } })}</form>${renderSharedSwap(policy.sharedSwap)}` : `<p>${escapeHtml(unavailable)}</p>`;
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
      input = { maximumMemory: Number(data.get("maximumMemoryMiB")) * MiB };
      if (data.has("defaultPids")) input.defaultPids = Number(data.get("defaultPids"));
    }
    if (!Value.Check(workspaceMemoryPolicyChangeSchema, input)) throw new Error("Enter a finite RAM cap of at least 6 MiB and a task default of at least 128. Unknown settings are not accepted.");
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
