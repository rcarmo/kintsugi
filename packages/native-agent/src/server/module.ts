import { registerAgentToolPresentations, type AgentToolPresentation } from "@kintsugi/agent/server";
import type { KintsugiEventBus, JsonObject } from "@kintsugi/core";
import type { WorkspaceAgentSettings, WorkspaceModule } from "@kintsugi/shared";
import type { createCliModelSettings } from "@kintsugi/cli-agent/server";
import type { NativeAgentRuntime, NativeAgents } from "./agents.ts";
import type { NativeAgentRendering } from "./render.ts";
import { parseModelRef } from "@kintsugi/llm/server";

/** Path parameters of every native Agent route. */
export const nativeAgentParameters = ["id", "agentId"].map(name => ({ name, in: "path", required: true, schema: { type: "string" } }));

/** Registers a native Agent type: its tabs, launch settings, live channel and routes. */
export function createNativeAgentModule<Runtime extends NativeAgentRuntime>(options: {
  id: string; agentTypeId: string; label: string; iconHtml: string;
  createAgents(getEvents: () => KintsugiEventBus): NativeAgents<Runtime>;
  rendering: NativeAgentRendering<Runtime>;
  routes(agents: NativeAgents<Runtime>): (request: Request, url: URL) => Promise<Response | undefined>;
  requireSetup(): Promise<void>;
  settings: ReturnType<typeof createCliModelSettings>;
  openApiPaths: Record<string, JsonObject>;
  toolPresentations?: ReadonlyMap<string, AgentToolPresentation>;
}): WorkspaceModule {
  const { channelName } = options.rendering;
  let events: KintsugiEventBus;
  const agents = options.createAgents(() => events);
  const { requireSetup, settings } = options;
  const tabs = {
    async list({ workspaceId }: { workspaceId: string }) { return agents.list(workspaceId).map(record => ({ id: record.id, title: record.title })); },
    async settings({ workspaceId, agentIds }: { workspaceId: string; agentIds: readonly string[] }) {
      const records = agents.list(workspaceId);
      const projected = new Map<string, WorkspaceAgentSettings>();
      for (const agentId of agentIds) {
        const record = records.find(item => item.id === agentId);
        if (!record) continue;
        const model = record.model ? parseModelRef(record.model) : undefined;
        const agentSettings: WorkspaceAgentSettings = {};
        if (model) agentSettings.model = `${model.provider}/${model.id}`;
        if (record.thinkingLevel) agentSettings.thinkingLevel = record.thinkingLevel;
        projected.set(agentId, agentSettings);
      }
      return projected;
    },
    async render({ workspaceId, agentId }: { workspaceId: string; agentId: string }) { return options.rendering.paneHtml(await agents.ready(workspaceId, agentId)); },
    close: ({ workspaceId, agentId }: { workspaceId: string; agentId: string }) => agents.close(workspaceId, agentId),
    reset: ({ workspaceId }: { workspaceId: string }) => agents.reset(workspaceId, options.agentTypeId),
  };
  return {
    id: options.id,
    initialize(context) {
      events = context.events;
      if (options.toolPresentations) registerAgentToolPresentations(options.toolPresentations);
      context.events.on("kintsugi_host_stopping", () => agents.disposeAll());
      context.events.on("workspace_deleting", ({ workspaceId }) => agents.disposeWorkspace(workspaceId));
      context.events.on("workspace_agent_turn_finished", ({ workspaceId, agentId }) => {
        if (agents.list(workspaceId).some(record => record.id === agentId)) context.registry.requestAttention(workspaceId);
      });
      context.onWorkspaceRemoved(workspaceId => agents.disposeWorkspace(workspaceId));
    },
    cableChannels: [{
      name: channelName,
      async subscribe(identifier, listener, _events, shown) {
        if (identifier.channel !== "module" || identifier.name !== channelName || !identifier.params.agentId) throw new Error(`Invalid ${options.label} channel`);
        return (await agents.ready(identifier.workspaceId, identifier.params.agentId)).presentation.subscribe(listener, shown);
      },
    }],
    routes: [{ handle: options.routes(agents) }],
    agentType: {
      id: options.agentTypeId, label: options.label, iconHtml: options.iconHtml,
      async create({ workspaceId }) { await requireSetup(); return agents.create(workspaceId); },
      tabs,
      launch: {
        renderFooter: settings.renderFooter,
        async prepare(parameters) { await requireSetup(); return { agent: await settings.prepare(parameters) }; },
        async submit(form) {
          await requireSetup();
          const selected = await settings.prepare({ model: String(form.get("model") ?? ""), thinkingLevel: String(form.get("thinkingLevel") ?? "") });
          return { async prepare() { return { agent: selected }; } };
        },
        async prepareWorkspace(workspaceId, context) {
          await requireSetup();
          if (!agents.list(workspaceId).length) await agents.create(workspaceId, context?.agent);
        },
      },
    },
    openApiPaths: options.openApiPaths,
  };
}
