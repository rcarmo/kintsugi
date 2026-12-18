import { createInterface } from "node:readline";
import type { JsonObject } from "@kintsugi/core";

const sessionId = "fixture-session";
const mode = process.argv[2];
let promptId: number | undefined;
let denied = false;
const send = (payload: JsonObject) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n");
const update = (update: JsonObject) => send({ method: "session/update", params: { sessionId, update } });
const ask = (id: string, session: string) => send({ id, method: "session/request_permission", params: {
  sessionId: session, toolCall: { toolCallId: "fixture-tool", title: "Read the sample workspace file" },
  options: [
    { optionId: "allow", name: "This file", kind: "allow_once" },
    { optionId: "always", name: "All files", kind: "allow_always" },
    { optionId: "deny", name: "This file", kind: "reject_once" },
  ],
} });
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const message = JSON.parse(line);
  const reply = (result: JsonObject) => send({ id: message.id, result });
  switch (message.method) {
    case "initialize": {
      if (Object.keys(message.params.clientCapabilities).length) throw new Error("Unexpected client capabilities");
      ask("early", sessionId);
      reply({ protocolVersion: 1, agentCapabilities: { loadSession: mode !== "no-load" } });
      break;
    }
    case "session/new": reply({ sessionId }); break;
    case "session/load": {
      if (message.params.sessionId !== sessionId || mode === "no-load") throw new Error("Unexpected restore");
      update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "Previous prompt" } });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Previous reply ✓" } });
      reply({});
      break;
    }
    case "session/prompt": {
      promptId = message.id;
      if (mode === "oversize") { process.stdout.write("x".repeat(1_048_577)); break; }
      update({ sessionUpdate: "tool_call", toolCallId: "fixture-tool", title: "Read file", status: "pending", rawInput: { path: "sample.txt" } });
      ask("foreign", "foreign-session");
      ask("approval", sessionId);
      break;
    }
    case "session/cancel": denied = true; break;
    default: {
      const outcome = message.result?.outcome;
      if (message.id === "early" || message.id === "foreign") {
        if (outcome?.outcome !== "cancelled") throw new Error("Permission was granted outside the active session");
        break;
      }
      if (message.id !== "approval" || promptId === undefined) throw new Error("Unexpected protocol message");
      const allowed = outcome?.optionId === "allow";
      if (outcome?.optionId === "always") throw new Error("Persistent permission should not be granted");
      update({ sessionUpdate: "tool_call_update", toolCallId: "fixture-tool", status: allowed ? "completed" : "failed", rawOutput: allowed ? "Approved value" : "Permission denied" });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: allowed ? "Approved ✓" : "Did not read the file" } });
      send({ id: promptId, result: { stopReason: denied ? "cancelled" : "end_turn" } });
    }
  }
}
