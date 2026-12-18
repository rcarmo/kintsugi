import { agentKey } from "@kintsugi/agent/server/render-context";
import { Icons } from "@kintsugi/design-system/icons";
import { createNativeAgentModule, createNativeAgents, createNativeAgentStore, type NativeAgents } from "@kintsugi/native-agent/server";
import type { WorkspaceModule } from "@kintsugi/shared";
import { Value } from "typebox/value";
import { Type } from "typebox";
import { acpDefinitionSchema, definitionForWorkspace, requireAcpSetup } from "./definition.ts";
import { rendering } from "./render.ts";
import { genericAcpRoutes } from "./routes.ts";
import { GenericAcpRuntime, type GenericAcpRecord } from "./runtime.ts";
import { acpSettings, prepareAcpLaunch, renderAcpLaunchFooter } from "./settings.ts";

const records = Type.Object({ agents: Type.Array(Type.Object({
  id: Type.String(), title: Type.String(), definition: acpDefinitionSchema, sessionId: Type.Optional(Type.String()),
  usage: Type.Optional(Type.Object({ input: Type.Integer({ minimum: 0 }), output: Type.Integer({ minimum: 0 }), total: Type.Integer({ minimum: 0 }) })),
})) });
const settings = { async prepare() { await requireAcpSetup(); return {}; }, renderFooter: renderAcpLaunchFooter };
const createInput = Type.Object({ definitionId: Type.String({ pattern: "^[a-zA-Z0-9_-]{1,128}$" }) }, { additionalProperties: false });
let agents: NativeAgents<GenericAcpRuntime>;
const module = createNativeAgentModule({
  id: "acp-agent", agentTypeId: "acp", label: "ACP", iconHtml: Icons.Terminal,
  createAgents(events) {
    agents = createNativeAgents<GenericAcpRecord, GenericAcpRuntime>({
      store: () => createNativeAgentStore("acp-agents.json", "ACP", value => Value.Parse(records, value).agents),
      settings,
      reconnectOnReady: false,
      async newRecord(_selected, workspaceId, parameters) {
        const definition = await definitionForWorkspace(workspaceId, parameters.acpDefinitionId);
        return { id: crypto.randomUUID(), title: definition.name, definition };
      },
      async open(workspaceId, record, save, events) {
        const runtime = new GenericAcpRuntime({ workspaceId, record, save, events, regions: rendering.liveRegions, retainHistory: true });
        await runtime.registerTelemetry();
        if (record.sessionId || !record.definition.installScript) {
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
  requireSetup: requireAcpSetup,
  settings,
  openApiPaths: {},
});

export const kintsugiServerModule: WorkspaceModule = {
  ...module,
  settingsContributions: [acpSettings],
  commands: [{
    id: "acp.create", inputSchema: createInput,
    async execute({ workspaceId, input }) {
      const { definitionId } = Value.Parse(createInput, input);
      return { createdAgentId: await agents.create(workspaceId, { acpDefinitionId: definitionId }) };
    },
  }],
  attachToWorkspace() {
    return { commands: [{ id: "acp.create", label: "New ACP agent from definition", scope: "workspace", inputSchema: createInput }] };
  },
  agentType: {
    ...module.agentType!,
    launch: {
      ...module.agentType!.launch,
      async prepare(parameters) {
        const id = parameters?.acpDefinitionId;
        return prepareAcpLaunch(Value.Check(Type.String(), id) ? id : undefined);
      },
      async submit(form) {
        const prepared = await prepareAcpLaunch(String(form.get("acpDefinitionId") ?? ""));
        return { async prepare() { return prepared; } };
      },
    },
  },
  initialize(context) {
    module.initialize?.(context);
    context.events.on("workspace_suspending", ({ workspaceId }) => agents.disposeWorkspace(workspaceId));
    context.events.on("workspace_agent_attention_requested", ({ workspaceId, agentId }) => {
      if (agents.list(workspaceId).some(record => record.id === agentId)) context.registry.requestSurfaceAttention(workspaceId, agentKey(agentId));
    });
  },
};
