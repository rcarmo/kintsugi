import type { AcpNotification } from "@kintsugi/acp/protocol";
import { openWorkspaceAcpTransport, type WorkspaceAcpTransport } from "@kintsugi/acp/workspace";
import { agyExecutable, antigravityAppDataName } from "./setup.ts";

export function openAntigravityTransport(
  workspaceId: string,
  agentId: string,
  onNotification: (notification: AcpNotification) => void,
  onFailed: (error: Error) => void,
): Promise<AntigravityTransport> {
  return openWorkspaceAcpTransport({
    workspaceId,
    label: "Antigravity",
    argv: [agyExecutable, "acp", "--dangerously-skip-permissions", "--app-data-dir", antigravityAppDataName(agentId)],
    onNotification,
    onFailed,
  });
}
export type AntigravityTransport = WorkspaceAcpTransport;
