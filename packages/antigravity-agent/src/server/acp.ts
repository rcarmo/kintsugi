import { isJsonObject, type JsonObject, type JsonValue } from "@kintsugi/core";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const configOptionChoiceSchema = Type.Object({
  value: Type.String(),
  name: Type.String(),
  description: Type.Optional(Type.String()),
});

export const acpConfigOptionSchema = Type.Object({
  id: Type.String(),
  name: Type.String(),
  category: Type.Optional(Type.String()),
  type: Type.String(),
  currentValue: Type.String(),
  options: Type.Optional(Type.Array(configOptionChoiceSchema)),
});
export type AcpConfigOption = Static<typeof acpConfigOptionSchema>;

export const acpSessionResultSchema = Type.Object({
  sessionId: Type.String(),
  configOptions: Type.Optional(Type.Array(acpConfigOptionSchema)),
});
export type AcpSessionResult = Static<typeof acpSessionResultSchema>;

export const acpConfigResultSchema = Type.Object({
  configOptions: Type.Optional(Type.Array(acpConfigOptionSchema)),
});

export const acpPromptUsageSchema = Type.Object({
  inputTokens: Type.Optional(Type.Number()),
  outputTokens: Type.Optional(Type.Number()),
  cachedReadTokens: Type.Optional(Type.Number()),
  cachedWriteTokens: Type.Optional(Type.Number()),
  thoughtTokens: Type.Optional(Type.Number()),
  totalTokens: Type.Optional(Type.Number()),
});

export const acpPromptResultSchema = Type.Object({
  stopReason: Type.String(),
  usage: Type.Optional(acpPromptUsageSchema),
});
export type AcpPromptResult = Static<typeof acpPromptResultSchema>;

const contentTextSchema = Type.Object({
  type: Type.Literal("text"),
  text: Type.String(),
});

const availableCommandSchema = Type.Object({
  name: Type.String(),
  description: Type.Optional(Type.String()),
});

export const acpSessionUpdateSchema = Type.Union([
  Type.Object({ sessionUpdate: Type.Literal("agent_message_chunk"), content: contentTextSchema }),
  Type.Object({ sessionUpdate: Type.Literal("agent_thought_chunk"), content: contentTextSchema }),
  Type.Object({ sessionUpdate: Type.Literal("user_message_chunk"), content: contentTextSchema }),
  Type.Object({
    sessionUpdate: Type.Literal("tool_call"),
    toolCallId: Type.String(),
    name: Type.Optional(Type.String()),
    title: Type.Optional(Type.String()),
    status: Type.Optional(Type.String()),
    kind: Type.Optional(Type.String()),
    args: Type.Optional(Type.Unknown()),
    rawInput: Type.Optional(Type.Unknown()),
    rawOutput: Type.Optional(Type.Unknown()),
    content: Type.Optional(Type.Array(Type.Unknown())),
  }),
  Type.Object({
    sessionUpdate: Type.Literal("tool_call_update"),
    toolCallId: Type.String(),
    name: Type.Optional(Type.String()),
    title: Type.Optional(Type.String()),
    status: Type.Optional(Type.String()),
    kind: Type.Optional(Type.String()),
    args: Type.Optional(Type.Unknown()),
    rawInput: Type.Optional(Type.Unknown()),
    rawOutput: Type.Optional(Type.Unknown()),
    content: Type.Optional(Type.Array(Type.Unknown())),
  }),
  Type.Object({
    sessionUpdate: Type.Literal("usage_update"),
    used: Type.Number(),
    size: Type.Number(),
  }),
  Type.Object({
    sessionUpdate: Type.Literal("available_commands_update"),
    availableCommands: Type.Array(availableCommandSchema),
  }),
  Type.Object({
    sessionUpdate: Type.Literal("session_info_update"),
    title: Type.Optional(Type.String()),
  }),
  Type.Object({
    sessionUpdate: Type.Literal("config_option_update"),
    configOptions: Type.Array(acpConfigOptionSchema),
  }),
]);
export type AcpSessionUpdate = Static<typeof acpSessionUpdateSchema>;

const sessionUpdateParamsSchema = Type.Object({
  sessionId: Type.String(),
  update: acpSessionUpdateSchema,
});

export type AcpNotification =
  | { method: "session/update"; sessionId: string; update: AcpSessionUpdate }
  | { method: "client/unsupportedRequest"; requestMethod: string };

export class AcpRpcError extends Error {}

export class AcpRpc {
  private nextId = 0;
  private readonly pending = new Map<number, { resolve(value: JsonValue): void; reject(error: Error): void }>();
  private failure?: Error;

  constructor(
    private readonly write: (line: string) => void,
    private readonly onNotification: (notification: AcpNotification) => void,
  ) {}

  request(method: string, params: JsonObject): Promise<JsonValue> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.nextId;
    const result = new Promise<JsonValue>((resolve, reject) => this.pending.set(id, { resolve, reject }));
    try {
      this.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
    }
    return result;
  }

  notify(method: string, params: JsonObject): void {
    if (this.failure) return;
    this.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }

  receive(line: string): void {
    const message: unknown = JSON.parse(line);
    if (!isJsonObject(message)) throw new Error("Invalid Antigravity ACP message");
    if (Value.Check(Type.String(), message.method)) {
      if (message.id !== undefined) {
        this.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Kintsugi does not support ${message.method} yet` } }) + "\n");
        this.onNotification({ method: "client/unsupportedRequest", requestMethod: message.method });
        return;
      }
      if (message.method === "session/update" && Value.Check(sessionUpdateParamsSchema, message.params)) {
        this.onNotification({ method: "session/update", sessionId: message.params.sessionId, update: message.params.update });
      }
      return;
    }
    if (!Value.Check(Type.Number(), message.id)) throw new Error("Invalid Antigravity ACP response ID");
    const pending = this.pending.get(message.id);
    if (!pending) throw new Error(`Unknown Antigravity ACP response: ${message.id}`);
    this.pending.delete(message.id);
    if (message.error !== undefined) {
      if (!isJsonObject(message.error) || !Value.Check(Type.String(), message.error.message)) throw new Error("Invalid Antigravity ACP error");
      pending.reject(new AcpRpcError(message.error.message));
    } else {
      if (!("result" in message)) throw new Error("Missing Antigravity ACP result");
      pending.resolve(message.result);
    }
  }

  fail(error: Error): void {
    this.failure = error;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}
