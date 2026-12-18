import { parseModelRef } from "@kintsugi/llm/server";
import { renderIdleSeparator, renderLazyTranscriptEntry, renderTranscriptItem } from "@kintsugi/agent/server/render-transcript";
import { ids, type AgentRenderContext } from "@kintsugi/agent/server/render-context";
import type { TranscriptItem } from "@kintsugi/agent/server/transcript";
import { renderBackgroundActivities, type BackgroundActivity } from "@kintsugi/agent/server/background-activity";
import { renderAgentSteps, type AgentStep } from "@kintsugi/agent/server/steps";
import { renderAgentPane, renderAgentPaneComposerFooter, renderPromptActions, type AgentStatsView } from "@kintsugi/builtin-agent/server/render-composer";
import { escapeHtml, liveCollection, type LiveRegion } from "@kintsugi/shared";
import { notificationControlId, renderNotificationControl } from "@kintsugi/builtin-agent/server/native-notifications";
import type { NativeAgentRuntime } from "./agents.ts";

/** A native Agent's pane: its projected transcript, then notices and a lost connection. */
export function createNativeAgentRendering<Runtime extends NativeAgentRuntime>(options: {
  channelName: string;
  permissionNotifications?: boolean;
  backgroundControl?: boolean;
  /** Path segment under the workspace for this Agent type's routes, such as `codex-agents`. */
  routeSegment: string;
  busyMode?: "steer" | "followUp" | "stopOnly";
  transcript(runtime: Runtime): TranscriptItem[];
  steps?(runtime: Runtime): readonly AgentStep[];
  stats(runtime: Runtime): AgentStatsView;
  /** Work the harness runs beside the conversation, shown in a bar above it. */
  background?: {
    activities(runtime: Runtime): BackgroundActivity[];
    /** An activity's own detail, such as command output or a subagent's transcript, beneath its facts. */
    detail(runtime: Runtime, activity: BackgroundActivity, ctx: AgentRenderContext): Promise<string>;
    /** Anything else under the activity's path, such as lazy frames inside its detail. */
    route?(runtime: Runtime, activity: BackgroundActivity, path: string, url: URL, ctx: AgentRenderContext): Promise<Response | undefined>;
    /** For Agents whose activities can be stopped one by one. */
    stop?(runtime: Runtime, activity: BackgroundActivity): Promise<void>;
  };
}) {
  function renderContext(runtime: Runtime): AgentRenderContext {
    return { workspaceId: runtime.workspaceId, agentId: runtime.agentId, inlineWorkingItems: true, lazyCompletedWorkingItems: true, model: runtime.record.model ? parseModelRef(runtime.record.model) : undefined, transcriptBasePath: `/workspaces/${encodeURIComponent(runtime.workspaceId)}/${options.routeSegment}/${encodeURIComponent(runtime.agentId)}` };
  }
  function transcriptItems(runtime: Runtime): TranscriptItem[] {
    return [
      ...options.transcript(runtime),
      ...runtime.state.notices.map((text, index) => ({ type: "note" as const, key: `notice:${index}`, text, tone: "warning" as const })),
      ...runtime.failure ? [{ type: "error" as const, key: "connection-error", text: runtime.failure.message }] : [],
    ];
  }
  function transcriptRegion(ctx: AgentRenderContext, runtime: Runtime): LiveRegion {
    const target = ids.transcript(ctx);
    const items = transcriptItems(runtime);
    const occurrences = new Map<string, number>();
    const rows = items.map(item => {
      const occurrence = occurrences.get(item.key) ?? 0;
      occurrences.set(item.key, occurrence + 1);
      // DOM ID sanitising would alias distinct harness keys, for example `turn:1` and `turn_1`.
      const key = Buffer.from(JSON.stringify(item.key)).toString("base64url");
      return { id: `${target}_row_${key}_${occurrence}_region`, html: renderTranscriptItem(ctx, item) };
    });
    const region = liveCollection(target, [
      // Connecting the harness leaves the lazy prompt entry and its frame mounted.
      { id: `${target}_context`, html: renderLazyTranscriptEntry(ctx, "system-prompt", "System prompt") },
      ...rows,
      { id: `${target}_idle`, html: renderIdleSeparator(items, runtime.isBusy) },
    ]);
    // Notices inserted by the browser are independent of transcript updates.
    region.html += `<div class="agent-notices" id="${escapeHtml(ids.notices(ctx))}" data-turbo-permanent></div>`;
    return region;
  }
  function liveRegions(runtime: Runtime): LiveRegion[] {
    const ctx = renderContext(runtime);
    return [
      transcriptRegion(ctx, runtime),
      { target: ids.background(ctx), html: renderBackgroundActivities(ctx, options.background?.activities(runtime) ?? []) },
      { target: ids.steps(ctx), html: renderAgentSteps(ctx, options.steps?.(runtime) ?? [], runtime.isTurnRunning) },
      { target: ids.actions(ctx), html: renderPromptActions(ctx, runtime.isTurnRunning, runtime.isBusy, options.busyMode) },
      { target: ids.stats(ctx), html: renderAgentPaneComposerFooter(ctx, options.stats(runtime)), morph: false },
      { target: ids.completionCatalog(ctx), html: runtime.completionCatalog },
      ...(options.permissionNotifications ? [{ target: notificationControlId(ctx), html: renderNotificationControl(ctx, runtime.isTurnRunning, true), action: "replace" as const }] : []),
    ];
  }
  async function paneHtml(runtime: Runtime) {
    await runtime.refreshCompletionCatalog();
    return renderAgentPane(renderContext(runtime), { agentId: runtime.agentId }, { regions: () => liveRegions(runtime) }, { moduleChannel: options.channelName, notifications: options.permissionNotifications ?? false, background: options.backgroundControl ?? false, initialPromptDraft: false });
  }
  return { channelName: options.channelName, routeSegment: options.routeSegment, background: options.background, renderContext, transcriptItems, liveRegions, paneHtml };
}
export type NativeAgentRendering<Runtime extends NativeAgentRuntime> = ReturnType<typeof createNativeAgentRendering<Runtime>>;
