import { resolveWorkspace, startInWorkspace, workspaceExitStatus, workspaceRoot } from "@kintsugi/workspace";
import { connectAcpStdio, type AcpStdioOptions } from "./stdio.ts";

interface WorkspaceAcpOptions extends AcpStdioOptions {
  workspaceId: string;
  argv: string[];
  env?: Record<string, string>;
}

/** Launch an argv vector as the workspace agent user, without a shell or PTY. */
export async function openWorkspaceAcpTransport(options: WorkspaceAcpOptions) {
  await resolveWorkspace(options.workspaceId);
  const child = startInWorkspace(options.workspaceId, {
    argv: options.argv,
    env: options.env,
    user: "agent",
    workdir: workspaceRoot,
    stdin: true,
  });
  return connectAcpStdio({ ...child, exited: child.exited.then(workspaceExitStatus) }, options);
}
export type WorkspaceAcpTransport = Awaited<ReturnType<typeof openWorkspaceAcpTransport>>;
