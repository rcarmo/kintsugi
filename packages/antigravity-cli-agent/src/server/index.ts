import { createAntigravityModelSettings, createCliAgentModule, emptyAgentInput } from "@kintsugi/cli-agent/server";
import { createPiModelRuntime, installSubscriptionCli, requireProviderSubscription } from "@kintsugi/llm/server";
import { providerBrandIconHtml } from "@kintsugi/shared";
import { antigravityLaunchScript } from "./launch-command.ts";
import { prepareAntigravitySession } from "./session.ts";
import { antigravityConversationId, antigravityHistoryFiles, loadAntigravityTranscript } from "./transcript.ts";

const antigravityCliModelSettings = createAntigravityModelSettings({
  agentTypeId: "antigravity-cli",
  label: "Antigravity CLI",
});

export const kintsugiServerModule = createCliAgentModule({
  id: "antigravity-cli", label: "Antigravity CLI", iconHtml: providerBrandIconHtml("antigravity", "Antigravity"),
  requireSetup: async () => requireProviderSubscription(await createPiModelRuntime(), "antigravity", "Antigravity"),
  settings: antigravityCliModelSettings,
  prepareWorkspace: async (workspaceId) => installSubscriptionCli(workspaceId, await createPiModelRuntime()),
  prepareSession: prepareAntigravitySession,
  launchScript: antigravityLaunchScript,
  resumeScript: async (workspaceId, settings, session) => antigravityLaunchScript(emptyAgentInput(), [], settings, session, await antigravityConversationId(workspaceId, session.id)),
  loadTranscript: loadAntigravityTranscript,
  historyFiles: antigravityHistoryFiles,
});
