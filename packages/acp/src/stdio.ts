import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import type { AcpNotification } from "./protocol.ts";
import { AcpRpc, type AcpPermissionHandler } from "./rpc.ts";

const gracefulCloseMs = 3_000;

interface AcpStdioProcess {
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  write(line: string): void;
  closeStdin(): void;
  cancel(): void;
}

export interface AcpStdioOptions {
  label: string;
  onNotification(notification: AcpNotification): void;
  onFailed(error: Error): void;
  requestPermission?: AcpPermissionHandler;
}

/** Bind the ACP client to a subprocess with an owned lifetime. */
export function connectAcpStdio(child: AcpStdioProcess, options: AcpStdioOptions) {
  let closing = false;
  let closed: Promise<void> | undefined;
  let exited = false;
  const rpc = new AcpRpc(line => child.write(line), options.onNotification, {
    requestPermission: options.requestPermission,
    onFailed(error) {
      if (closing) return;
      if (!exited) child.cancel();
      options.onFailed(error);
    },
  });
  let stderr = "";
  const stderrDecoder = new TextDecoder();
  const stderrDrain = (async () => {
    for await (const chunk of child.stderr) {
      stderr = (stderr + stderrDecoder.decode(chunk, { stream: true })).slice(-16000);
    }
    stderr = (stderr + stderrDecoder.decode()).slice(-16000);
  })().catch(() => {}); // The process exit promise reports helper/transport failures.
  const lines = createInterface({ input: Readable.from(child.stdout), crlfDelay: Infinity });
  const reading = (async () => {
    try {
      for await (const line of lines) if (line.trim()) rpc.receive(line);
    } catch (error) {
      rpc.fail(error instanceof Error ? error : new Error(String(error)));
    }
  })();
  const finished = child.exited.then(async exit => {
    exited = true;
    // The helper may report exit before readline has drained the final reply.
    await Promise.all([reading, stderrDrain]);
    rpc.fail(new Error(`${options.label} exited (${exit})${stderr ? `: ${stderr}` : ""}`));
  }, error => {
    exited = true;
    rpc.fail(error instanceof Error ? error : new Error(String(error)));
  });
  return {
    rpc,
    close() {
      return closed ??= (async () => {
        closing = true;
        rpc.fail(new Error(`${options.label} connection closed`));
        if (exited) return finished;
        child.closeStdin();
        const timer = setTimeout(() => child.cancel(), gracefulCloseMs);
        try { await finished; }
        finally { clearTimeout(timer); }
      })();
    },
  };
}
