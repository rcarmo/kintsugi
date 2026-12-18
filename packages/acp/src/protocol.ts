import { Type, type Static } from "typebox";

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

export const acpSessionUpdateParamsSchema = Type.Object({
  sessionId: Type.String(),
  update: acpSessionUpdateSchema,
});

export type AcpNotification =
  | { method: "session/update"; sessionId: string; update: AcpSessionUpdate }
  | { method: "client/unsupportedRequest"; requestMethod: string };

export const acpProtocolVersion = 1;

export const acpInitializeResultSchema = Type.Object({
  protocolVersion: Type.Integer(),
  agentCapabilities: Type.Optional(Type.Object({ loadSession: Type.Optional(Type.Boolean()) })),
});

export const acpPermissionRequestSchema = Type.Object({
  sessionId: Type.String(),
  toolCall: Type.Object({ toolCallId: Type.String(), title: Type.Optional(Type.String()) }),
  options: Type.Array(Type.Object({
    optionId: Type.String(),
    name: Type.String(),
    kind: Type.Union([Type.Literal("allow_once"), Type.Literal("allow_always"), Type.Literal("reject_once"), Type.Literal("reject_always")]),
  })),
});
export type AcpPermissionRequest = Static<typeof acpPermissionRequestSchema>;
