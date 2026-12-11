import { join } from "node:path";
import { getKintsugiRuntimeContext, isJsonObject, type JsonObject, type JsonValue } from "@kintsugi/core";
import { cliSessionHostDirectory, loadNativeTranscriptFiles, nativeJsonlRows, nativeTimestamp } from "@kintsugi/cli-agent/server";
import type { TranscriptRecord } from "@kintsugi/agent/server/transcript";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const toolCallSchema = Type.Object({ name: Type.String(), args: Type.Optional(Type.Record(Type.String(), Type.Unknown())) });
export const antigravityStepSchema = Type.Object({
  step_index: Type.Number(), source: Type.String(), type: Type.String(), status: Type.String(), created_at: Type.Optional(Type.String()),
  content: Type.Optional(Type.String()), thinking: Type.Optional(Type.String()), error: Type.Optional(Type.String()),
  tool_calls: Type.Optional(Type.Array(toolCallSchema)),
});
const stringSchema = Type.String();
const jsonPrimitiveSchema = Type.Union([Type.Null(), Type.Boolean(), Type.Number(), Type.String()]);
const commandArgsSchema = Type.Object({ CommandLine: Type.String() });
const writeArgsSchema = Type.Object({ Path: Type.String(), Content: Type.String() });
const editArgsSchema = Type.Object({ Path: Type.String(), Target: Type.String(), Replacement: Type.String() });
const readArgsSchema = Type.Object({ Path: Type.String(), StartLine: Type.Optional(Type.Number()), EndLine: Type.Optional(Type.Number()) });

function parseEncodedArg(value: string): JsonValue {
  const trimmed = value.trim();
  if (!trimmed) return value;
  const first = trimmed[0];
  if (first !== '"' && first !== "{" && first !== "[" && trimmed !== "true" && trimmed !== "false" && trimmed !== "null" && !/^-?\d+(\.\d+)?$/.test(trimmed)) {
    return value;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return Value.Check(jsonPrimitiveSchema, parsed) || isJsonObject(parsed) ? parsed : value;
  } catch {
    return value;
  }
}

export function unwrapAntigravityArgs(args: Static<typeof toolCallSchema>["args"]): JsonObject {
  if (!args || !isJsonObject(args)) return {};
  const result: JsonObject = {};
  for (const [key, value] of Object.entries(args)) {
    result[key] = Value.Check(stringSchema, value) ? parseEncodedArg(value) : value;
  }
  return result;
}

export function parseAntigravitySystemMessage(content: string): { timestamp?: string; sender: string; content: string } | undefined {
  const match = /<SYSTEM_MESSAGE>\s*\[Message\]\s+timestamp=(\S+)\s+sender=(\S+)\s+priority=\S+\s+content=([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/.exec(content);
  if (!match) return undefined;
  return { timestamp: match[1], sender: match[2]!, content: match[3]!.trim() };
}

function readArgs(args: Static<typeof readArgsSchema>) {
  const path = args.Path;
  if (args.StartLine === undefined) return { path };
  if (args.EndLine === undefined) return { path, offset: args.StartLine };
  return { path, offset: args.StartLine, limit: args.EndLine - args.StartLine + 1 };
}

function antigravityToolCall(call: Static<typeof toolCallSchema>) {
  const args = unwrapAntigravityArgs(call.args);
  if (call.name === "run_command" && Value.Check(commandArgsSchema, args)) return { name: "bash", args: { command: args.CommandLine } };
  if (call.name === "write_file" && Value.Check(writeArgsSchema, args)) return { name: "write", args: { path: args.Path, content: args.Content } };
  if (call.name === "edit_file" && Value.Check(editArgsSchema, args)) return { name: "edit", args: { path: args.Path, oldText: args.Target, newText: args.Replacement } };
  if (call.name === "read_file" && Value.Check(readArgsSchema, args)) return { name: "read", args: readArgs(args) };
  return { name: call.name, args };
}

function userRequest(content: string): string {
  const match = /<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/.exec(content);
  return match ? match[1]! : content;
}

function withoutTimingHeader(content: string): string {
  return content.replace(/^Created At: .*\n(Completed At: .*\n)?/, "").trim();
}

export function antigravityTranscriptRecords(jsonl: string): TranscriptRecord[] {
  const records: TranscriptRecord[] = [];
  const callsAwaitingResults: string[] = [];
  for (const step of nativeJsonlRows(jsonl, antigravityStepSchema)) {
    const id = `step-${step.step_index}`;
    const timestamp = nativeTimestamp(step.created_at);
    if (step.type === "USER_INPUT") {
      callsAwaitingResults.length = 0;
      records.push({ kind: "user", id, text: userRequest(step.content ?? ""), images: [], timestamp, rewindable: false });
    } else if (step.type === "SYSTEM_MESSAGE") {
      const parsed = parseAntigravitySystemMessage(step.content ?? "");
      if (parsed?.content) {
        callsAwaitingResults.length = 0;
        records.push({ kind: "user", id, text: parsed.content, images: [], timestamp, rewindable: false });
      }
    } else if (step.type === "PLANNER_RESPONSE") {
      const parts: Extract<TranscriptRecord, { kind: "assistant" }>["parts"] = [];
      if (step.thinking) parts.push({ type: "thinking", text: step.thinking });
      if (step.content) parts.push({ type: "text", text: step.content });
      for (const [index, call] of (step.tool_calls ?? []).entries()) {
        const callId = `${id}-${index}`;
        callsAwaitingResults.push(callId);
        parts.push({ type: "toolCall", callId, ...antigravityToolCall(call) });
      }
      if (parts.length) records.push({ kind: "assistant", id, parts, stopReason: step.tool_calls?.length ? "toolUse" : "stop", timestamp });
    } else if (step.source === "MODEL" && callsAwaitingResults.length) {
      const failed = step.status !== "DONE";
      records.push({ kind: "toolResult", callId: callsAwaitingResults.shift()!, text: withoutTimingHeader(step.content ?? "") || (step.error ?? ""), images: [], isError: failed, timestamp });
    } else if (step.status === "ERROR" && step.error) {
      records.push({ kind: "assistant", id, parts: [], stopReason: "error", errorMessage: step.error, timestamp });
    }
  }
  return records;
}

function sessionFile(workspaceId: string, sessionId: string): string {
  return join(cliSessionHostDirectory(workspaceId, sessionId), "antigravity", "native-session.json");
}

export async function antigravityConversationId(workspaceId: string, sessionId: string): Promise<string | undefined> {
  const file = Bun.file(sessionFile(workspaceId, sessionId));
  if (!await file.exists()) return undefined;
  const session = Value.Parse(Type.Object({ id: Type.String({ pattern: "^[0-9a-f-]{36}$" }) }), await file.json());
  return session.id;
}

export async function antigravityHistoryFiles(workspaceId: string, sessionId: string): Promise<string[]> {
  const id = await antigravityConversationId(workspaceId, sessionId);
  if (!id) return [];
  const file = join(getKintsugiRuntimeContext().kintsugiDataDir, "home", ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
  return await Bun.file(file).exists() ? [file] : [];
}

export async function loadAntigravityTranscript(workspaceId: string, sessionId: string): Promise<TranscriptRecord[] | undefined> {
  return loadNativeTranscriptFiles(await antigravityHistoryFiles(workspaceId, sessionId), antigravityTranscriptRecords);
}
