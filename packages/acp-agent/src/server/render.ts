import { agentPath } from "@kintsugi/agent/server/render-context";
import { buttonHtml } from "@kintsugi/design-system/button";
import { Icons } from "@kintsugi/design-system/icons";
import { buttonGroupHtml } from "@kintsugi/design-system/button-group";
import { panelHtml } from "@kintsugi/design-system/panel";
import { createNativeAgentRendering } from "@kintsugi/native-agent/server";
import { domId, escapeHtml } from "@kintsugi/shared";
import type { AcpApproval } from "./approvals.ts";
import type { GenericAcpRuntime } from "./runtime.ts";

export const routeSegment = "acp-agents";

export function renderApproval(approval: AcpApproval, action: string): string {
  const captions = { allow_once: "Allow once", allow_always: "Always allow", reject_once: "Reject once", reject_always: "Always reject" };
  const choices = approval.options.map((option, index) => buttonHtml({
    type: "submit", variant: option.kind.startsWith("allow_") ? option.kind === "allow_always" ? "danger" : "primary" : "secondary",
    // Keep the trusted verb first; the peer's label distinguishes options of the same kind.
    content: { kind: "caption", caption: `${captions[option.kind]} · ${option.name.slice(0, 80)}` },
    attributesHtml: `name="choice" value="${index}"`,
  })).join(" ");
  const dismiss = buttonHtml({ type: "submit", variant: "secondary", content: { kind: "caption", caption: "Dismiss" }, attributesHtml: 'name="choice" value="dismiss"' });
  return panelHtml({
    element: { tag: "section", attributesHtml: 'aria-label="ACP permission request"' },
    headerHtml: '<strong class="panel__title">Permission requested</strong>',
    bodyLayout: "padded",
    bodyHtml: `<form class="form-stack" method="post" action="${escapeHtml(action)}"><p>${escapeHtml(approval.title)}</p>${buttonGroupHtml({ orientation: "vertical", semantics: "group", label: "Permission options", itemsHtml: choices + dismiss })}</form>`,
  });
}

function renderControls(runtime: GenericAcpRuntime, base: string): string {
  const button = (caption: string) => buttonHtml({ type: "submit", variant: "secondary", content: { kind: "caption", caption } });
  const form = (action: string, fields: string, caption: string) => `<form method="post" action="${escapeHtml(base + action)}">${fields} ${button(caption)}</form>`;
  const hidden = (name: string, value: string) => `<input type="hidden" name="${name}" value="${escapeHtml(value)}">`;
  const auth = runtime.authMethods.map(method => `<p>${escapeHtml(method.description?.slice(0, 1000) ?? "")}</p>${form("/authenticate", hidden("id", method.id), `Sign in · ${method.name.slice(0, 80)}`)}`).join("");
  const manual = runtime.manualAuthMethods.map(method => `<p><strong>${escapeHtml(method.name.slice(0, 80))}:</strong> Sign in from a Workspace Terminal, then retry. ${escapeHtml(method.description?.slice(0, 1000) ?? "")}</p>`).join("");
  const link = runtime.authUrl ? `<p><a href="${escapeHtml(runtime.authUrl)}" target="_blank" rel="noopener noreferrer">Open sign-in page</a></p>` : "";
  const selections = runtime.configuration.selections.map((selection, index) => {
    const selectId = domId("acp-option", base, String(index));
    const choices = selection.options.map(item => `<option value="${escapeHtml(item.value)}"${item.value === selection.current ? " selected" : ""}>${escapeHtml(item.label.slice(0, 100))}</option>`).join("");
    return form("/configuration", hidden("kind", selection.kind) + hidden("id", selection.id) + `<label for="${selectId}">${escapeHtml(selection.label.slice(0, 100))}</label> <select id="${selectId}" name="value">${choices}</select>`, "Apply");
  }).join("");
  const install = runtime.record.definition.installScript ? form("/install", "", "Run install script in this Workspace") : "";
  const contents = link + auth + manual + selections + install;
  const icon = runtime.record.definition.icon === "code" ? Icons.Code : Icons.Terminal;
  return contents ? `<details class="disclosure"${runtime.authUrl ? " open" : ""}><summary>${icon} ACP settings and sign-in</summary><div class="disclosure-content">${contents}</div></details>` : "";
}

export const rendering = createNativeAgentRendering<GenericAcpRuntime>({
  channelName: "acpAgent",
  permissionNotifications: true,
  backgroundControl: true,
  routeSegment,
  busyMode: "stopOnly",
  transcript(runtime) {
    return [{ type: "extension" as const, key: "acp-controls", render: (ctx: Parameters<typeof agentPath>[0]) => renderControls(runtime, agentPath(ctx, "")) }, ...runtime.transcript.items, ...runtime.approvals.views.map(approval => ({
      type: "extension" as const,
      key: `approval-${approval.id}`,
      render: (ctx: Parameters<typeof agentPath>[0]) => renderApproval(approval, agentPath(ctx, `/approvals/${approval.id}`)),
    }))];
  },
  background: {
    activities: runtime => [
      ...runtime.installActivity ? [runtime.installActivity] : [],
      ...runtime.transcript.items.flatMap(item => item.type === "tool" && item.tool.terminalProcessId ? [{
        key: item.tool.terminalProcessId, title: "ACP terminal command", kind: "terminal", running: item.tool.status === "running",
        details: {}, stoppable: item.tool.status === "running", opens: "inline" as const, result: item.tool.resultText,
        startedBy: { itemKey: item.key, label: "View terminal in transcript" },
      }] : []),
    ],
    async detail(_runtime, activity) { return `<pre>${escapeHtml(activity.result || activity.details.Status || "Running")}</pre>`; },
    async stop(runtime, activity) { if (activity.kind === "terminal") await runtime.stopTerminal(activity.key); else runtime.stopInstall(); },
  },
  steps: runtime => runtime.configuration.steps,
  stats: runtime => ({ contextPercent: runtime.configuration.context ? runtime.configuration.context.used / runtime.configuration.context.size * 100 : null, compactAvailable: false, inputTokens: runtime.record.usage?.input ?? null, outputTokens: runtime.record.usage?.output ?? null, cost: null, modelName: undefined, modelManagedByHarness: true, thinkingLevel: "", thinkingLevels: [], models: [] }),
});
