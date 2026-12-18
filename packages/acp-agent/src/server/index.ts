import { agentKey } from "@kintsugi/agent/server/render-context";
import { Icons } from "@kintsugi/design-system/icons";
import { createNativeAgentModule, createNativeAgents, createNativeAgentStore, type NativeAgents } from "@kintsugi/native-agent/server";
import { escapeHtml, type WorkspaceModule } from "@kintsugi/shared";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { acpDefinitionSchema, acpDefinitions, requireAcpDefinition } from "./definition.ts";
import { rendering } from "./render.ts";
import { genericAcpRoutes } from "./routes.ts";
import { GenericAcpRuntime, type GenericAcpRecord } from "./runtime.ts";
import { acpSettings } from "./settings.ts";

const records = Type.Object({ agents: Type.Array(Type.Object({
  id: Type.String(), title: Type.String(), definition: acpDefinitionSchema, sessionId: Type.Optional(Type.String()),
})) });
const settings = {
  async prepare() { await requireAcpDefinition(); return {}; },
  async renderFooter() {
    const definition = await acpDefinitions().read();
    return definition ? `<p>${escapeHtml(definition.name)} · Text prompts</p>` : '<p>Configure an executable in <a href="/settings?section=acp-agent">Settings → ACP agent</a> first.</p>';
  },
};
let agents: NativeAgents<GenericAcpRuntime>;
const module = createNativeAgentModule({
  id: "acp-agent", agentTypeId: "acp", label: "ACP", iconHtml: Icons.Terminal,
  createAgents(events) {
    agents = createNativeAgents<GenericAcpRecord, GenericAcpRuntime>({
      store: () => createNativeAgentStore("acp-agents.json", "ACP", value => Value.Parse(records, value).agents),
      settings,
      async newRecord() {
        const definition = await requireAcpDefinition();
        return { id: crypto.randomUUID(), title: definition.name, definition };
      },
      async open(workspaceId, record, save, events) {
        const runtime = new GenericAcpRuntime({ workspaceId, record, save, events, regions: rendering.liveRegions });
        if (record.sessionId) {
          // Connect in the background so a slow or unavailable agent cannot hold the Workspace pane.
          void runtime.reconnect().catch(() => {}); // The runtime publishes the failure in the transcript.
        }
        return runtime;
      },
    }, events);
    return agents;
  },
  rendering,
  routes: genericAcpRoutes,
  async requireSetup() { await requireAcpDefinition(); },
  settings,
  openApiPaths: {},
});

export const kintsugiServerModule: WorkspaceModule = {
  ...module,
  settingsContributions: [acpSettings],
  initialize(context) {
    module.initialize?.(context);
    context.events.on("workspace_suspending", ({ workspaceId }) => agents.disposeWorkspace(workspaceId));
    context.events.on("workspace_agent_attention_requested", ({ workspaceId, agentId }) => {
      if (agents.list(workspaceId).some(record => record.id === agentId)) context.registry.requestSurfaceAttention(workspaceId, agentKey(agentId));
    });
  },
};
