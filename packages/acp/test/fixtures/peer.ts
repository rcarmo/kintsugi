import type { JsonObject } from "@kintsugi/core";
import { createInterface } from "node:readline";
const mode = process.argv[2];
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (payload: JsonObject) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...payload }) + "\n");
let promptId: number | undefined;
for await (const line of lines) {
  const message = JSON.parse(line);
  const reply = (result: JsonObject) => send({ id: message.id, result });
  switch (message.method) {
    case "initialize": reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } }); break;
    case "session/new": reply({ sessionId: "fixture-session" }); break;
    case "session/load": {
      if (message.params.sessionId !== "fixture-session") throw new Error("Wrong stored session ID");
      send({ method: "session/update", params: { sessionId: "fixture-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Restored ✓" } } } });
      reply({});
      break;
    }
    case "session/prompt": {
      if (mode === "malformed") {
        send({ id: message.id, error: { message: "missing error code" } });
      } else if (mode === "exits") {
        console.error("fixture stderr excerpt");
        process.exit(23);
      } else {
        promptId = message.id;
        send({ id: "approval", method: "session/request_permission", params: {
          sessionId: "fixture-session",
          toolCall: { toolCallId: "read-1" },
          options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
        } });
        send({ method: "session/update", params: { sessionId: "fixture-session", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Waiting for approval" } } } });
      }
      break;
    }
    default: {
      if (promptId === undefined || message.id !== "approval" || message.result?.outcome?.optionId !== "allow") throw new Error("Wrong approval reply");
      send({ id: promptId, result: { stopReason: "end_turn" } });
    }
  }
}
if (mode === "ignores-eof") await Bun.sleep(8_000);
