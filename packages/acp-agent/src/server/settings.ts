import { buttonHtml } from "@kintsugi/design-system/button";
import { copyButtonHtml } from "@kintsugi/design-system/copy-button";
import { Icons } from "@kintsugi/design-system/icons";
import { escapeHtml, turboStream, turboStreamResponse, type SettingsContribution, type WorkspaceAgentLaunch } from "@kintsugi/shared";
import { listWorkspaceTemplates } from "@kintsugi/workspace-templates";
import { acpDefinitions, parseAcpDefinition, requireAcpSetup, validateAcpTemplate, type SavedAcpDefinition } from "./definition.ts";
import { invalidArguments } from "@kintsugi/core";

const path = "/settings/acp-agent";
const sectionId = "settings-sec-acp-agent";
type TemplateChoice = { id: string; name: string };
const definitionIcon = (definition: SavedAcpDefinition) => definition.icon === "code" ? Icons.Code : Icons.Terminal;
const option = (value: string, caption: string, selected = false) => `<option value="${escapeHtml(value)}"${selected ? " selected" : ""}>${escapeHtml(caption)}</option>`;

function definitionForm(templates: readonly TemplateChoice[], definition?: SavedAcpDefinition): string {
  const key = definition?.id ?? "new";
  const save = buttonHtml({ type: "submit", variant: "primary", content: { kind: "caption", caption: definition ? "Save changes" : "Add ACP definition" } });
  const remove = buttonHtml({ type: "submit", variant: "secondary", content: { kind: "caption", caption: "Remove definition" } });
  const id = (field: string) => `acp-${key}-${field}`;
  return `<form class="form-stack" method="post" action="${path}">
      ${definition ? `<input type="hidden" name="id" value="${escapeHtml(key)}">` : ""}
      <label for="${id("name")}">Display name<input id="${id("name")}" class="text-field" name="name" required maxlength="80" value="${escapeHtml(definition?.name ?? "")}"></label>
      <label for="${id("command")}">Executable path<input id="${id("command")}" class="text-field" name="command" required maxlength="1024" placeholder="/work/bin/example-agent" value="${escapeHtml(definition?.command ?? "")}"></label>
      <label for="${id("icon")}">Icon<select id="${id("icon")}" name="icon">${option("terminal", "Terminal", definition?.icon !== "code")}${option("code", "Code", definition?.icon === "code")}</select></label>
      <label for="${id("scope")}">Available in<select id="${id("scope")}" name="templateId">${option("", "All Workspaces", !definition?.templateId)}${templates.map(template => option(template.id, template.name, template.id === definition?.templateId)).join("")}${definition?.templateId && !templates.some(template => template.id === definition.templateId) ? option(definition.templateId, "Removed template", true) : ""}</select></label>
      <label for="${id("args")}">Arguments (JSON array)<textarea id="${id("args")}" class="textarea" name="args" rows="2" maxlength="8192" spellcheck="false">${escapeHtml(JSON.stringify(definition?.args ?? []))}</textarea></label>
      <label for="${id("env")}">Environment (JSON object)<textarea id="${id("env")}" class="textarea" name="env" rows="2" maxlength="8192" spellcheck="false">${escapeHtml(JSON.stringify(definition?.env ?? {}))}</textarea></label>
      <label for="${id("install")}">Manual install script (optional)<textarea id="${id("install")}" class="textarea" name="installScript" rows="2" maxlength="8192" spellcheck="false">${escapeHtml(definition?.installScript ?? "")}</textarea></label>
      <label><input type="checkbox" name="workspaceMcp"${definition?.workspaceMcp ? " checked" : ""}> Grant Kintsugi Workspace MCP tools when HTTP transport is supported</label>
      <label><input type="checkbox" name="fileAccess"${definition?.fileAccess ? " checked" : ""}> Allow ACP to read and write text under /work</label>
      <label><input type="checkbox" name="terminalAccess"${definition?.terminalAccess ? " checked" : ""}> Allow sandboxed ACP terminal commands (requires bubblewrap)</label>
      <label><input type="checkbox" name="persistentApprovals"${definition?.persistentApprovals ? " checked" : ""}> Show the agent’s “always” permission choices</label>
      <div class="form-actions">${save}</div>
    </form>${definition ? `<form method="post" action="${path}"><input type="hidden" name="id" value="${escapeHtml(key)}"><input type="hidden" name="action" value="remove">${remove}</form>` : ""}`;
}

export async function renderAcpSettings(message?: string): Promise<string> {
  const [definitions, { workspaceTemplates }] = await Promise.all([acpDefinitions().list(), listWorkspaceTemplates()]);
  return `<section id="${sectionId}" class="settings-sec"><h2>ACP agents</h2>
    <p>Run a trusted ACP-compatible executable as the Workspace user. Arguments are literal. Put credentials in Workspace Secrets, not in this form.</p>
    <p>Changes apply to new ACP tabs. Close existing tabs to stop them. An install script runs only when you choose Install in the Agent tab.</p>
    ${message ? `<p role="status">${escapeHtml(message)}</p>` : ""}
    ${definitions.map(definition => `<details><summary>${definitionIcon(definition)} ${escapeHtml(definition.name)}</summary>${definitionForm(workspaceTemplates, definition)}<p>Definition ID: <code>${escapeHtml(definition.id)}</code> ${copyButtonHtml({ label: "Copy ACP definition ID", copyText: definition.id })}</p></details>`).join("")}
    <details${definitions.length ? "" : " open"}><summary>Add definition</summary>${definitionForm(workspaceTemplates)}</details>
  </section>`;
}

export const acpSettings: SettingsContribution = {
  id: "acp-agent", label: "ACP agents", order: 44,
  render: renderAcpSettings,
  async handleAction({ request, url }) {
    if (url.pathname !== path || request.method !== "POST") return undefined;
    const form = await request.formData();
    const id = String(form.get("id") ?? "");
    const remove = form.get("action") === "remove";
    if (remove) {
      if (!id) throw invalidArguments("Choose an ACP definition to remove");
      await acpDefinitions().remove(id);
    } else {
      const definition = parseAcpDefinition(form);
      await validateAcpTemplate(definition);
      await acpDefinitions().save(definition, id || undefined);
    }
    return turboStreamResponse(turboStream("replace", sectionId, await renderAcpSettings(remove ? "ACP definition removed." : "ACP definition saved.")));
  },
};

export async function renderAcpLaunchFooter(context: Parameters<WorkspaceAgentLaunch["renderFooter"]>[0]) {
  const definitions = await acpDefinitions().list();
  if (!definitions.length) return '<p>Configure an executable in <a href="/settings?section=acp-agent">Settings → ACP agents</a> first.</p>';
  return `<label>ACP definition <select name="acpDefinitionId" form="${escapeHtml(context.formId)}"${context.readOnly ? " disabled" : ""}>${option("", "Use Workspace default")}${definitions.map(definition => option(definition.id, definition.name, definition.id === context.query.get("acpDefinitionId"))).join("")}</select></label>`;
}

export async function prepareAcpLaunch(id?: string) {
  await requireAcpSetup();
  if (id && !(await acpDefinitions().list()).some(item => item.id === id)) throw invalidArguments("This ACP definition no longer exists");
  return { agent: { acpDefinitionId: id || undefined } };
}
