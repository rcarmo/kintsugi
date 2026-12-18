import { createInterface } from "node:readline";
import type { JsonObject } from "@kintsugi/core";

const sessionId = "fixture-session";
const mode = process.argv[2];
let promptId: number | undefined;
let denied = false;
const auth = mode === "auth" || mode === "auth-web";
let signedIn = !auth;
let effort = "normal";
const config = () => [{ id: "effort", name: "Thinking level", category: "thought_level", type: "select", currentValue: effort, options: [{ group: "levels", name: "Levels", options: [{ value: "normal", name: "Normal" }, { value: "deep", name: "Deep" }] }] }];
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
      reply({ protocolVersion: 1, agentCapabilities: { loadSession: mode !== "no-load", promptCapabilities: { image: mode === "auth" } }, authMethods: auth ? [
        { id: "oauth", name: "Fixture sign-in" }, { id: "terminal", type: "terminal", name: "Do not invoke automatically" },
      ] : [] });
      break;
    }
    case "authenticate": {
      if (message.params.methodId !== "oauth") throw new Error("Unexpected authentication method");
      signedIn = true;
      reply({ _meta: { authorizationUrl: "https://example.test/authorize" } });
      break;
    }
    case "session/new":
      if (!signedIn) send({ id: message.id, error: { code: -32000, message: "Sign in first" } });
      else reply({ sessionId, configOptions: config() });
      break;
    case "session/set_config_option": {
      if (message.params.sessionId !== sessionId || message.params.configId !== "effort" || message.params.value !== "deep") throw new Error("Unexpected ACP configuration");
      effort = "deep";
      reply({ configOptions: config() });
      break;
    }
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
      if (auth) {
        if (effort !== "deep" || (mode === "auth" && (!message.params.prompt.some((entry: JsonObject) => entry.type === "image") || !message.params.prompt.some((entry: JsonObject) => entry.type === "resource_link")))) throw new Error("Missing selected effort or attachment content");
        update({ sessionUpdate: "plan", entries: [{ content: "Check the fixture", status: "completed" }] });
        send({ id: "forbidden-file", method: "fs/read_text_file", params: { sessionId, path: "/etc/passwd" } });
        send({ id: "forbidden-terminal", method: "terminal/create", params: { sessionId, command: "true" } });
      }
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
      if (message.id === "forbidden-file" || message.id === "forbidden-terminal") {
        if (message.error?.code !== -32601) throw new Error("Unsupported capability did not fail closed");
        break;
      }
      if (message.id !== "approval" || promptId === undefined) throw new Error("Unexpected protocol message");
      const allowed = outcome?.optionId === "allow" || (auth && outcome?.optionId === "always");
      if (!auth && outcome?.optionId === "always") throw new Error("Persistent permission should not be granted by default");
      update({ sessionUpdate: "tool_call_update", toolCallId: "fixture-tool", status: allowed ? "completed" : "failed", rawOutput: allowed ? "Approved value" : "Permission denied" });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: allowed ? "Approved ✓" : "Did not read the file" } });
      send({ id: promptId, result: { stopReason: denied ? "cancelled" : "end_turn", usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } } });
    }
  }
}
