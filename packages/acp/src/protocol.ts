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
  currentValue: Type.Union([Type.String(), Type.Boolean()]),
  options: Type.Optional(Type.Array(Type.Union([configOptionChoiceSchema, Type.Object({
    group: Type.String(), name: Type.String(), options: Type.Array(configOptionChoiceSchema),
  })]))),
});
export type AcpConfigOption = Static<typeof acpConfigOptionSchema>;

export function acpConfigChoices(option?: AcpConfigOption) {
  return (option?.options ?? []).flatMap(choice => "group" in choice ? choice.options : [choice]);
}

const acpModesSchema = Type.Object({
  currentModeId: Type.String(),
  availableModes: Type.Array(Type.Object({ id: Type.String(), name: Type.String() })),
});
const acpModelsSchema = Type.Object({
  currentModelId: Type.String(),
  availableModels: Type.Array(Type.Object({ modelId: Type.String(), name: Type.String() })),
});
export const acpSessionOptionsSchema = Type.Object({
  configOptions: Type.Optional(Type.Array(acpConfigOptionSchema)),
  modes: Type.Optional(acpModesSchema),
  models: Type.Optional(acpModelsSchema),
});
export type AcpSessionOptions = Static<typeof acpSessionOptionsSchema>;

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

const toolLocations = Type.Optional(Type.Array(Type.Object({ path: Type.String(), line: Type.Optional(Type.Integer()) })));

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
    locations: toolLocations,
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
    locations: toolLocations,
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
  Type.Object({ sessionUpdate: Type.Literal("current_mode_update"), currentModeId: Type.String() }),
  Type.Object({ sessionUpdate: Type.Literal("plan"), entries: Type.Array(Type.Object({
    content: Type.String(), status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed")]),
  })) }),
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

const acpAuthMethodSchema = Type.Object({
  id: Type.String(), name: Type.String(), description: Type.Optional(Type.String()), type: Type.Optional(Type.String()),
});
export type AcpAuthMethod = Static<typeof acpAuthMethodSchema>;

export const acpInitializeResultSchema = Type.Object({
  protocolVersion: Type.Integer(),
  agentCapabilities: Type.Optional(Type.Object({
    loadSession: Type.Optional(Type.Boolean()),
    promptCapabilities: Type.Optional(Type.Object({ image: Type.Optional(Type.Boolean()) })),
    mcpCapabilities: Type.Optional(Type.Object({ http: Type.Optional(Type.Boolean()), sse: Type.Optional(Type.Boolean()) })),
  })),
  authMethods: Type.Optional(Type.Array(acpAuthMethodSchema)),
});
export type AcpInitializeResult = Static<typeof acpInitializeResultSchema>;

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
