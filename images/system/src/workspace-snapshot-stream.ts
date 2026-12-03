import { request, type IncomingMessage } from "node:http";
import { text } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { Type } from "typebox";
import { Value } from "typebox/value";

const importMessageSchema = Type.Object({ error: Type.Optional(Type.String()) });

/** Stream the parked root filesystem without an intermediate tar or Bun fetch's shorter deadline. */
export async function streamWorkspaceSnapshot(socketPath: string, sourceId: string, destination: URLSearchParams, timeoutMs: number): Promise<void> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const cancel = new AbortController();
  const signal = AbortSignal.any([deadline, cancel.signal]);
  const start = (method: "GET" | "POST", path: string) => {
    const reply = Promise.withResolvers<IncomingMessage>();
    const client = request({ socketPath, path, method, agent: false, signal, timeout: timeoutMs }, reply.resolve);
    client.on("error", reply.reject);
    return { client, reply: reply.promise };
  };
  let phase = "opening the parked workspace archive";
  try {
    const exported = start("GET", `/containers/${encodeURIComponent(sourceId)}/export`);
    exported.client.end();
    const archive = await exported.reply;
    if (archive.statusCode !== 200) {
      archive.destroy();
      throw new Error(`Could not export the parked workspace (HTTP ${archive.statusCode})`);
    }

    phase = "transferring the parked workspace archive";
    const imported = start("POST", `/images/create?${destination}`);
    const upload = pipeline(archive, imported.client, { signal }).then(() => {
      phase = "waiting for Docker to finish importing the workspace image";
    });
    const readResult = async () => {
      const result = await imported.reply;
      if (result.statusCode !== 200) {
        result.destroy();
        throw new Error(`Could not import the private workspace image (HTTP ${result.statusCode})`);
      }
      // Docker reports streaming import failures as JSON even under HTTP 200.
      for (const line of (await text(result)).split("\n").filter(Boolean)) {
        const message = Value.Parse(importMessageSchema, JSON.parse(line));
        if (message.error) throw new Error(`Could not import the private workspace image: ${message.error.slice(0, 500)}`);
      }
    };
    await Promise.all([upload, readResult()]);
  } catch (error) {
    if (deadline.aborted) throw new Error(`Timed out after ${timeoutMs / 1000}s while ${phase}`, { cause: error });
    throw error;
  } finally {
    cancel.abort();
  }
}
