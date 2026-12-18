import { buttonHtml } from "@kintsugi/design-system/button";
import { escapeHtml, turboStream, turboStreamResponse, type SettingsContribution } from "@kintsugi/shared";
import { acpDefinitions, parseAcpDefinition, type AcpDefinition } from "./definition.ts";

const path = "/settings/acp-agent";
const sectionId = "settings-sec-acp-agent";

export function renderAcpSettings(definition?: AcpDefinition, saved = false): string {
  const save = buttonHtml({ type: "submit", variant: "primary", content: { kind: "caption", caption: "Save ACP agent" } });
  const remove = buttonHtml({ type: "submit", variant: "secondary", content: { kind: "caption", caption: "Remove definition" } });
  return `<section id="${sectionId}" class="settings-sec"><h2>ACP agent</h2>
    <p>Run a trusted ACP-compatible executable already installed in your Workspace. It runs with the same access as your Workspace user.</p>
    <p>Changes apply to new ACP agents. Close existing ACP agent tabs to stop them.</p>
    ${saved ? `<p role="status">${definition ? "ACP definition saved." : "ACP definition removed."}</p>` : ""}
    <form class="form-stack" method="post" action="${path}">
      <p><label for="acp-name">Display name</label> <input id="acp-name" class="text-field" name="name" required maxlength="80" value="${escapeHtml(definition?.name ?? "")}"></p>
      <p><label for="acp-command">Executable path</label> <input id="acp-command" class="text-field" name="command" required maxlength="1024" placeholder="/work/bin/example-agent" value="${escapeHtml(definition?.command ?? "")}"></p>
      <p><label for="acp-args">Arguments (JSON array)</label> <textarea id="acp-args" class="textarea" name="args" rows="3" maxlength="8192" spellcheck="false">${escapeHtml(JSON.stringify(definition?.args ?? []))}</textarea></p>
      <p>Arguments are passed as written. Do not enter credentials.</p>
      ${save}
    </form>${definition ? `<form method="post" action="${path}"><input type="hidden" name="action" value="remove">${remove}</form>` : ""}
  </section>`;
}

export const acpSettings: SettingsContribution = {
  id: "acp-agent", label: "ACP agent", order: 44,
  async render() { return renderAcpSettings(await acpDefinitions().read()); },
  async handleAction({ request, url }) {
    if (url.pathname !== path || request.method !== "POST") return undefined;
    const form = await request.formData();
    const definition = form.get("action") === "remove" ? undefined : parseAcpDefinition(form);
    await acpDefinitions().save(definition);
    return turboStreamResponse(turboStream("replace", sectionId, renderAcpSettings(definition, true)));
  },
};
