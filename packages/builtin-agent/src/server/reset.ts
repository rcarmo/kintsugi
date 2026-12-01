import { resetWorkspaceAgentRuntimes } from "./runtime.ts";
import { serializeBuiltinWorkspaceAgentReset } from "./builtin-agent-reset-storage.ts";
/** Permanently discard one workspace's Builtin Agent and Subagent context while retaining saved plans. */
export function resetBuiltinWorkspaceAgents(workspaceId: string): Promise<void> {
  return serializeBuiltinWorkspaceAgentReset(workspaceId, () => resetWorkspaceAgentRuntimes(workspaceId));
}
