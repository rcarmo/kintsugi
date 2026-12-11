import { prepareCliAgentConnection } from "@kintsugi/agent/server";
import { kintsugiSystemPrompt } from "@kintsugi/agent/server/system-prompt";
import { checkedWorkspaceShell, createAntigravityModelSettings, managedCliLaunchScript } from "@kintsugi/cli-agent/server";
import { createPiModelRuntime, installAntigravitySubscriptionAuth, requireProviderSubscription } from "@kintsugi/llm/server";

export const agentTypeId = "antigravity";
export const label = "Antigravity";
export const agyExecutable = "/home/agent/.local/bin/agy";

export const renderedTranscriptInstructions = "Your replies are rendered as rich Markdown in Kintsugi's web transcript, not in a terminal. Where Antigravity's guidance about terminal output conflicts with this, follow Kintsugi's guidance.";

export const settings = createAntigravityModelSettings({ agentTypeId, label });

export async function requireSetup(): Promise<void> {
  await requireProviderSubscription(await createPiModelRuntime(), "antigravity", "Antigravity");
}

export function antigravityAppDataName(agentId: string): string {
  return `kintsugi/${agentId}`;
}

export function antigravityAppDataDirectory(agentId: string): string {
  return `/home/agent/.gemini/${antigravityAppDataName(agentId)}`;
}

export async function prepareAntigravity(workspaceId: string, agentId: string): Promise<{ mcp: { url: string; token: string }; instructions: string }> {
  const [, connection] = await Promise.all([
    installAntigravitySubscriptionAuth(workspaceId, antigravityAppDataDirectory(agentId), await createPiModelRuntime()),
    prepareCliAgentConnection(workspaceId, agentId, kintsugiSystemPrompt),
    checkedWorkspaceShell(workspaceId, managedCliLaunchScript({ agent: "agy", args: ["--version"] })),
  ]);
  return {
    mcp: { url: connection.url, token: connection.token },
    instructions: [connection.instructions, renderedTranscriptInstructions].join("\n\n"),
  };
}
