import { agentPath } from "@kintsugi/agent/server/render-context";
import { buttonHtml } from "@kintsugi/design-system/button";
import { buttonGroupHtml } from "@kintsugi/design-system/button-group";
import { panelHtml } from "@kintsugi/design-system/panel";
import { createNativeAgentRendering } from "@kintsugi/native-agent/server";
import { escapeHtml } from "@kintsugi/shared";
import type { AcpApproval } from "./approvals.ts";
import type { GenericAcpRuntime } from "./runtime.ts";

export const routeSegment = "acp-agents";

export function renderApproval(approval: AcpApproval, action: string): string {
  const choices = approval.options.map((option, index) => buttonHtml({
    type: "submit", variant: option.kind === "allow_once" ? "primary" : "secondary",
    // Keep the trusted verb first; the peer's label distinguishes options of the same kind.
    content: { kind: "caption", caption: `${option.kind === "allow_once" ? "Allow once" : "Reject once"} · ${option.name.slice(0, 80)}` },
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

export const rendering = createNativeAgentRendering<GenericAcpRuntime>({
  channelName: "acpAgent",
  routeSegment,
  busyMode: "stopOnly",
  transcript(runtime) {
    return [...runtime.transcript.items, ...runtime.approvals.views.map(approval => ({
      type: "extension" as const,
      key: `approval-${approval.id}`,
      render: (ctx: Parameters<typeof agentPath>[0]) => renderApproval(approval, agentPath(ctx, `/approvals/${approval.id}`)),
    }))];
  },
  stats: () => ({ contextPercent: null, compactAvailable: false, inputTokens: null, outputTokens: null, cost: null, modelName: undefined, modelManagedByHarness: true, thinkingLevel: "", thinkingLevels: [], models: [] }),
});
