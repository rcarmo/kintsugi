import { attachedImageNotes, managedCliLaunchScript, cliPromptText, type CliAgentSession, type CliModelSettings } from "@kintsugi/cli-agent/server";
import { parseModelRef } from "@kintsugi/llm/server";
import type { WorkspaceAgentInput } from "@kintsugi/shared";
import { workspaceRoot } from "@kintsugi/workspace";
import { antigravityPluginScript } from "./plugin.ts";

export function antigravityLaunchScript(input: WorkspaceAgentInput, imagePaths: string[], settings: CliModelSettings, session: CliAgentSession, conversationId?: string): string {
  const prompt = cliPromptText(input, attachedImageNotes(imagePaths));
  const cliSettings = { trustedWorkspaces: [workspaceRoot] };
  const args = [
    "--dangerously-skip-permissions",
    "--settings", JSON.stringify(cliSettings),
    ...(settings.model ? ["--model", parseModelRef(settings.model)?.id ?? settings.model] : []),
    ...(settings.thinkingLevel ? ["--effort", settings.thinkingLevel] : []),
    ...(conversationId ? ["--conversation", conversationId] : []),
    ...(prompt ? [`--prompt-interactive=${prompt}`] : []),
  ];
  return managedCliLaunchScript({ agent: "agy", args, setup: antigravityPluginScript() });
}
