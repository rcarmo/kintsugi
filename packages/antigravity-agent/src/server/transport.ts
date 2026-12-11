import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { resolveWorkspace, startInWorkspace, workspaceExitStatus, workspaceRoot } from "@kintsugi/workspace";
import { AcpRpc, type AcpNotification } from "./acp.ts";
import { agyExecutable, antigravityAppDataName } from "./setup.ts";

export async function openAntigravityTransport(
  workspaceId: string,
  agentId: string,
  onNotification: (notification: AcpNotification) => void,
  onFailed: (error: Error) => void,
) {
  await resolveWorkspace(workspaceId);
  const child = startInWorkspace(workspaceId, {
    argv: [agyExecutable, "acp", "--dangerously-skip-permissions", "--app-data-dir", antigravityAppDataName(agentId)],
    user: "agent",
    workdir: workspaceRoot,
    stdin: true,
  });
  let closing: Promise<void> | undefined;
  const rpc = new AcpRpc(line => child.write(line), onNotification);
  let stderr = "";
  const stderrDecoder = new TextDecoder();
  const stderrDrain = (async () => {
    for await (const chunk of child.stderr) {
      stderr = (stderr + stderrDecoder.decode(chunk, { stream: true })).slice(-16000);
    }
    stderr = (stderr + stderrDecoder.decode()).slice(-16000);
  })().catch(() => {});
  let reported = false;
  const report = (error: Error) => {
    rpc.fail(error);
    if (closing || reported) return;
    reported = true;
    onFailed(error);
  };
  const lines = createInterface({ input: Readable.from(child.stdout), crlfDelay: Infinity });
  const reading = (async () => {
    try {
      for await (const line of lines) if (line.trim()) rpc.receive(line);
    } catch (error) {
      report(error instanceof Error ? error : new Error(String(error)));
      child.closeStdin();
    }
  })();
  void child.exited.then(async exit => {
    await stderrDrain;
    report(new Error(`Antigravity exited (${workspaceExitStatus(exit)})${stderr ? `: ${stderr}` : ""}`));
  }, report);
  return {
    rpc,
    close() {
      return closing ??= (async () => {
        rpc.fail(new Error("Antigravity connection closed"));
        child.closeStdin();
        await child.exited.catch(() => {});
        await reading;
        await stderrDrain;
      })();
    },
  };
}
export type AntigravityTransport = Awaited<ReturnType<typeof openAntigravityTransport>>;
