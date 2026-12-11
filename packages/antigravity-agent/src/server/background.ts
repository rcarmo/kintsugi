import { Database } from "bun:sqlite";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  antigravityStepSchema,
  antigravityTranscriptRecords,
  parseAntigravitySystemMessage,
  unwrapAntigravityArgs,
} from "@kintsugi/antigravity-cli-agent/transcript";
import { getKintsugiRuntimeContext, isNotFoundError, readTextIfExists, type JsonObject } from "@kintsugi/core";
import { nativeJsonlRows, nativeTimestamp } from "@kintsugi/cli-agent/server";
import {
  backgroundOutputHtml,
  backgroundTranscriptHtml,
  backgroundTranscriptItemResponse,
  refreshingBackgroundDetail,
  type BackgroundActivity,
} from "@kintsugi/agent/server/background-activity";
import type { AgentRenderContext } from "@kintsugi/agent/server/render-context";
import { buildTranscript, type TranscriptItem } from "@kintsugi/agent/server/transcript";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { AntigravityRuntime } from "./runtime.ts";
import type { AntigravityTurn } from "./state.ts";

const taskKeyPrefix = "task:";
const maxTaskOutputBytes = 65_536;
const safeTaskIdPattern = /^[a-zA-Z0-9._-]+$/;

const stringSchema = Type.String();
const bashArgsSchema = Type.Object({ command: Type.Optional(Type.String()), CommandLine: Type.Optional(Type.String()) });
const subagentArgsSchema = Type.Object({
  Role: Type.Optional(Type.String()),
  TypeName: Type.Optional(Type.String()),
  Model: Type.Optional(Type.String()),
  Prompt: Type.Optional(Type.String()),
});

interface SummaryRow {
  conversation_id: string;
  parent_conversation_id: string;
  agent_name: string;
  title: string;
  status: string;
  killed: number;
}

interface SubagentInvocation {
  conversationId: string;
  role?: string;
  typeName?: string;
  model?: string;
  prompt?: string;
  startedAt: number;
}

interface BackgroundTaskInfo {
  taskId: string;
  shortId: string;
  kind: "command" | "task";
  title: string;
  command?: string;
  description?: string;
  running: boolean;
  progress?: string;
  startedAt: number;
}

export function antigravityHostAppDataDirectory(agentId: string): string {
  return join(getKintsugiRuntimeContext().kintsugiDataDir, "home", ".gemini", "kintsugi", agentId);
}

function stringArg(args: JsonObject, key: string): string | undefined {
  const value = args[key];
  return Value.Check(stringSchema, value) && value.trim() ? value.trim() : undefined;
}

export function projectAntigravitySubagentTranscript(jsonl: string, running: boolean): TranscriptItem[] {
  return buildTranscript(antigravityTranscriptRecords(jsonl), { openEnded: running });
}

async function readConversationTranscriptText(appDataDirectory: string, conversationId: string): Promise<string | undefined> {
  const logsDir = join(appDataDirectory, "brain", conversationId, ".system_generated", "logs");
  return await readTextIfExists(join(logsDir, "transcript_full.jsonl"))
    ?? readTextIfExists(join(logsDir, "transcript.jsonl"));
}

function summarizeCommandTitle(command: string): string {
  const firstLine = command.split("\n").map(line => line.trim()).find(Boolean) ?? "Command";
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
}

function parseParentTranscript(jsonl: string) {
  const subagents = new Map<string, SubagentInvocation>();
  const tasks = new Map<string, BackgroundTaskInfo>();
  const pendingCalls: Array<{ name: string; args: JsonObject }> = [];

  for (const step of nativeJsonlRows(jsonl, antigravityStepSchema)) {
    const timestamp = nativeTimestamp(step.created_at);
    if (step.type === "USER_INPUT") {
      pendingCalls.length = 0;
    } else if (step.type === "PLANNER_RESPONSE") {
      for (const call of step.tool_calls ?? []) {
        pendingCalls.push({ name: call.name, args: unwrapAntigravityArgs(call.args) });
      }
    } else if (step.source === "MODEL" && pendingCalls.length) {
      const call = pendingCalls.shift()!;
      const content = step.content ?? "";
      if (call.name === "invoke_subagent") {
        const conversationId = /"conversationId"\s*:\s*"([^"]+)"/.exec(content)?.[1];
        if (conversationId) {
          subagents.set(conversationId, {
            conversationId,
            role: stringArg(call.args, "Role"),
            typeName: stringArg(call.args, "TypeName"),
            model: stringArg(call.args, "Model"),
            prompt: stringArg(call.args, "Prompt"),
            startedAt: timestamp,
          });
        }
      } else if (call.name === "manage_task" && stringArg(call.args, "Action") === "kill" && step.status === "DONE") {
        const targetId = stringArg(call.args, "TaskId");
        const task = targetId ? tasks.get(targetId) : undefined;
        if (task) {
          task.running = false;
          task.progress = "Stopped";
        }
      }

      const taskId = /Tool is running as a background task with task id:\s*(\S+)/.exec(content)?.[1];
      if (taskId) {
        const shortId = taskId.includes("/") ? taskId.slice(taskId.lastIndexOf("/") + 1) : taskId;
        if (safeTaskIdPattern.test(shortId)) {
          const command = stringArg(call.args, "CommandLine");
          const toolSummary = stringArg(call.args, "toolSummary");
          const descriptionMatch = /Task Description:\s*([^\n]+)/.exec(content)?.[1]?.trim();
          const title = toolSummary ?? (command ? summarizeCommandTitle(command) : descriptionMatch ? summarizeCommandTitle(descriptionMatch) : shortId);
          tasks.set(taskId, {
            taskId,
            shortId,
            kind: call.name === "run_command" ? "command" : "task",
            title,
            command,
            description: command ? undefined : descriptionMatch,
            running: true,
            startedAt: timestamp,
          });
        }
      }
    } else if (step.type === "SYSTEM_MESSAGE") {
      const parsed = parseAntigravitySystemMessage(step.content ?? "");
      if (parsed) {
        const task = tasks.get(parsed.sender);
        if (task && /finished with result:|terminated|killed|cancelled|failed/i.test(parsed.content)) {
          task.running = false;
          const exitCode = /Command exited with code (\d+)\./.exec(parsed.content)?.[1];
          if (exitCode && exitCode !== "0") task.progress = `Exited with code ${exitCode}`;
          else if (/killed|cancelled|terminated/i.test(parsed.content) && !exitCode) task.progress = "Stopped";
        }
      }
    }
  }

  return { subagents, tasks: [...tasks.values()] };
}

async function readSubagentSummaries(appDataDirectory: string, rootSessionId: string): Promise<SummaryRow[]> {
  const dbPath = join(appDataDirectory, "conversation_summaries.db");
  if (!await Bun.file(dbPath).exists()) return [];
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.query<SummaryRow, []>(
      `SELECT conversation_id, parent_conversation_id, agent_name, title, status, killed
       FROM conversation_summaries
       WHERE parent_conversation_id != ''`,
    ).all();
    const byId = new Map(rows.map(row => [row.conversation_id, row]));
    const isDescendant = (row: SummaryRow): boolean => {
      const visited = new Set<string>([row.conversation_id]);
      let parentId = row.parent_conversation_id;
      while (parentId) {
        if (parentId === rootSessionId) return true;
        if (visited.has(parentId)) return false;
        visited.add(parentId);
        parentId = byId.get(parentId)?.parent_conversation_id ?? "";
      }
      return false;
    };
    return rows.filter(isDescendant);
  } finally {
    db.close();
  }
}

function findTurnToolCalls(turns: readonly AntigravityTurn[]) {
  const subagentCalls: Array<{ key: string; role?: string; prompt?: string }> = [];
  const commandCalls: Array<{ key: string; command?: string }> = [];
  for (const turn of turns) {
    for (const block of turn.blocks) {
      if (block.kind !== "tool") continue;
      if (block.tool.name === "invoke_subagent" && Value.Check(subagentArgsSchema, block.tool.args)) {
        subagentCalls.push({
          key: block.key,
          role: block.tool.args.Role?.trim() || undefined,
          prompt: block.tool.args.Prompt?.trim() || undefined,
        });
      } else if ((block.tool.name === "bash" || block.tool.name === "run_command") && Value.Check(bashArgsSchema, block.tool.args)) {
        commandCalls.push({ key: block.key, command: block.tool.args.command ?? block.tool.args.CommandLine });
      }
    }
  }
  return { subagentCalls, commandCalls };
}

function claimCall<Call extends { key: string }>(
  calls: readonly Call[],
  used: Set<string>,
  match: (call: Call) => boolean,
  fallbackFirst = false,
): string | undefined {
  const found = calls.find(call => !used.has(call.key) && match(call))
    ?? (fallbackFirst ? calls.find(call => !used.has(call.key)) : undefined);
  if (found) used.add(found.key);
  return found?.key;
}

export async function loadAntigravityBackgroundActivities(
  appDataDirectory: string,
  rootSessionId: string,
  turns: readonly AntigravityTurn[] = [],
): Promise<BackgroundActivity[]> {
  if (!rootSessionId) return [];
  const [summaries, parentJsonl] = await Promise.all([
    readSubagentSummaries(appDataDirectory, rootSessionId),
    readConversationTranscriptText(appDataDirectory, rootSessionId),
  ]);

  const parsedParent = parentJsonl ? parseParentTranscript(parentJsonl) : { subagents: new Map<string, SubagentInvocation>(), tasks: [] };
  const invocations = new Map(parsedParent.subagents);

  const nestedParentIds = new Set(
    summaries.map(row => row.parent_conversation_id).filter(parentId => parentId !== rootSessionId),
  );
  for (const parentId of nestedParentIds) {
    const nestedJsonl = await readConversationTranscriptText(appDataDirectory, parentId);
    if (!nestedJsonl) continue;
    for (const [id, info] of parseParentTranscript(nestedJsonl).subagents) {
      if (!invocations.has(id)) invocations.set(id, info);
    }
  }

  const { subagentCalls, commandCalls } = findTurnToolCalls(turns);
  const usedCalls = new Set<string>();
  const activities: BackgroundActivity[] = [];

  for (const row of summaries) {
    const invocation = invocations.get(row.conversation_id);
    const title = invocation?.role || row.title || row.agent_name || "Subagent";
    const details: Record<string, string> = {};
    const typeName = invocation?.typeName || row.agent_name;
    if (typeName && typeName !== title) details.Type = typeName;
    if (invocation?.model) details.Model = invocation.model;
    if (invocation?.prompt) details.Task = invocation.prompt;
    const isDirectChild = row.parent_conversation_id === rootSessionId;
    const startedByKey = isDirectChild && invocation
      ? claimCall(subagentCalls, usedCalls, call => (!invocation.role || call.role === invocation.role) && (!invocation.prompt || call.prompt === invocation.prompt), true)
      : undefined;
    activities.push({
      key: row.conversation_id,
      kind: "subagent",
      title,
      running: row.status === "CASCADE_RUN_STATUS_RUNNING" && !row.killed,
      startedAt: invocation?.startedAt,
      progress: row.killed ? "Stopped" : undefined,
      details,
      startedBy: startedByKey ? { itemKey: startedByKey, label: "Tool call" } : undefined,
      parentKey: isDirectChild ? undefined : row.parent_conversation_id,
      stoppable: false,
      opens: "drill-in",
    });
  }

  for (const task of parsedParent.tasks) {
    const details: Record<string, string> = {};
    if (task.command) details.Command = task.command;
    else if (task.description) details.Description = task.description;
    const startedByKey = task.command ? claimCall(commandCalls, usedCalls, call => call.command === task.command) : undefined;
    activities.push({
      key: `${taskKeyPrefix}${task.shortId}`,
      kind: task.kind,
      title: task.title,
      running: task.running,
      startedAt: task.startedAt,
      progress: task.progress,
      details,
      startedBy: startedByKey ? { itemKey: startedByKey, label: "Tool call" } : undefined,
      stoppable: false,
      opens: "inline",
    });
  }

  return activities;
}

export async function readAntigravityTaskOutput(
  appDataDirectory: string,
  sessionId: string,
  taskShortId: string,
): Promise<{ output: string; truncated: boolean }> {
  if (!safeTaskIdPattern.test(taskShortId)) return { output: "", truncated: false };
  const logPath = join(appDataDirectory, "brain", sessionId, ".system_generated", "tasks", `${taskShortId}.log`);
  const info = await stat(logPath).catch(error => {
    if (isNotFoundError(error)) return undefined;
    throw error;
  });
  if (!info || info.size === 0) return { output: "", truncated: false };
  const file = Bun.file(logPath);
  if (info.size <= maxTaskOutputBytes) return { output: await file.text(), truncated: false };
  const text = await file.slice(info.size - maxTaskOutputBytes).text();
  const firstNewline = text.indexOf("\n");
  return { output: firstNewline === -1 ? text : text.slice(firstNewline + 1), truncated: true };
}

export async function readAntigravitySubagentTranscript(
  appDataDirectory: string,
  conversationId: string,
  running: boolean,
): Promise<TranscriptItem[]> {
  const jsonl = await readConversationTranscriptText(appDataDirectory, conversationId);
  return jsonl ? projectAntigravitySubagentTranscript(jsonl, running) : [];
}

export function antigravityBackgroundActivities(runtime: AntigravityRuntime): BackgroundActivity[] {
  return runtime.backgroundActivities;
}

export async function antigravityBackgroundDetail(
  runtime: AntigravityRuntime,
  activity: BackgroundActivity,
  ctx: AgentRenderContext,
): Promise<string> {
  const appDataDirectory = antigravityHostAppDataDirectory(runtime.agentId);
  if (activity.key.startsWith(taskKeyPrefix)) {
    const shortId = activity.key.slice(taskKeyPrefix.length);
    const { output, truncated } = await readAntigravityTaskOutput(appDataDirectory, runtime.record.sessionId, shortId);
    return refreshingBackgroundDetail(activity, backgroundOutputHtml(output, truncated ? "Output · the last part" : "Output"));
  }
  const items = await readAntigravitySubagentTranscript(appDataDirectory, activity.key, activity.running);
  return refreshingBackgroundDetail(activity, backgroundTranscriptHtml(ctx, activity, items));
}

export async function antigravityBackgroundRoute(
  runtime: AntigravityRuntime,
  activity: BackgroundActivity,
  path: string,
  url: URL,
  ctx: AgentRenderContext,
): Promise<Response | undefined> {
  if (activity.opens !== "drill-in") return undefined;
  const appDataDirectory = antigravityHostAppDataDirectory(runtime.agentId);
  return backgroundTranscriptItemResponse(ctx, activity, path, url, () =>
    readAntigravitySubagentTranscript(appDataDirectory, activity.key, activity.running),
  );
}
