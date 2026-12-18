import { resolveWorkspace, startInWorkspace, workspaceExitStatus, workspaceRoot } from "@kintsugi/workspace";
import type { AcpDefinition } from "./definition.ts";

/** An operator explicitly runs their own script. ACP peers cannot nominate an installer. */
export async function installAcpExecutable(workspaceId: string, definition: AcpDefinition, signal: AbortSignal): Promise<string> {
  await resolveWorkspace(workspaceId);
  const child = startInWorkspace(workspaceId, {
    argv: ["/bin/sh", "-c", definition.installScript!],
    user: "agent", workdir: workspaceRoot, env: definition.env,
  }, { signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) });
  const tail = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    let output = "";
    for await (const bytes of stream) output = (output + decoder.decode(bytes, { stream: true })).slice(-4000);
    return (output + decoder.decode()).trim();
  };
  const [exit, stdout, stderr] = await Promise.all([child.exited, tail(child.stdout), tail(child.stderr)]);
  const status = workspaceExitStatus(exit);
  if (status !== 0) throw new Error(`ACP install exited (${status})${stderr || stdout ? `: ${stderr || stdout}` : ""}`);
  return stdout;
}
