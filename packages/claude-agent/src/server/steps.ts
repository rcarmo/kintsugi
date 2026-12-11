import { isAgentStepsFinished, type AgentStep } from "@kintsugi/agent/server/steps";
import type { ToolView } from "@kintsugi/agent/server/transcript";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { claudeToolResultText, claudeUserIntent, type ClaudeRow } from "./rows.ts";

const claudeTaskStatusSchema = Type.Union([
  Type.Literal("pending"),
  Type.Literal("in_progress"),
  Type.Literal("completed"),
]);
type ClaudeTaskStatus = Static<typeof claudeTaskStatusSchema>;

const todoWriteInputSchema = Type.Object({
  todos: Type.Array(Type.Object({
    content: Type.String(),
    status: claudeTaskStatusSchema,
    activeForm: Type.Optional(Type.String()),
  })),
});

const taskCreateInputSchema = Type.Object({
  subject: Type.String(),
  activeForm: Type.Optional(Type.String()),
});

const taskUpdateInputSchema = Type.Object({
  taskId: Type.String(),
  subject: Type.Optional(Type.String()),
  activeForm: Type.Optional(Type.String()),
  status: Type.Optional(Type.Union([claudeTaskStatusSchema, Type.Literal("deleted")])),
});

const taskCreateOutputSchema = Type.Object({
  task: Type.Object({ id: Type.String() }),
});

interface TrackedTask {
  subject: string;
  activeForm?: string;
  status: ClaudeTaskStatus;
}

function mapClaudeStatus(status: ClaudeTaskStatus): AgentStep["status"] {
  return status === "completed" ? "done" : status;
}

function stepTitle(subject: string, activeForm: string | undefined, status: ClaudeTaskStatus): string {
  return status === "in_progress" && activeForm?.trim() ? activeForm.trim() : subject;
}

function mapTodoItems(todos: Static<typeof todoWriteInputSchema>["todos"]): AgentStep[] {
  return todos.map(todo => ({
    title: stepTitle(todo.content, todo.activeForm, todo.status),
    status: mapClaudeStatus(todo.status),
  }));
}

export function parseClaudeTodoWriteTool(tool: ToolView): AgentStep[] | undefined {
  return Value.Check(todoWriteInputSchema, tool.args) ? mapTodoItems(tool.args.todos) : undefined;
}

function extractCreatedTaskId(resultText: string | undefined, fallbackId: string): string {
  if (!resultText) return fallbackId;
  const trimmed = resultText.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Value.Check(taskCreateOutputSchema, parsed)) return parsed.task.id;
    } catch {}
  }
  const match = /\bTask\s+#([^\s:]+)/i.exec(trimmed);
  return match?.[1] ?? fallbackId;
}

function projectTrackedTasks(tasks: ReadonlyMap<string, TrackedTask>): AgentStep[] {
  return [...tasks.values()].map(task => ({
    title: stepTitle(task.subject, task.activeForm, task.status),
    status: mapClaudeStatus(task.status),
  }));
}

export function projectClaudeSteps(rows: readonly ClaudeRow[]): AgentStep[] {
  const results = new Map<string, { isError: boolean; text: string }>();
  for (const row of rows) {
    if (row.kind !== "user") continue;
    for (const block of row.content) {
      if (block.type === "tool_result" && block.tool_use_id) {
        results.set(block.tool_use_id, { isError: block.is_error === true, text: claudeToolResultText(block) });
      }
    }
  }

  let steps: AgentStep[] = [];
  const tasks = new Map<string, TrackedTask>();
  let nextTaskNumber = 0;

  for (const row of rows) {
    if (row.kind === "user") {
      if (claudeUserIntent(row)?.kind === "prompt" && isAgentStepsFinished(steps)) {
        tasks.clear();
        steps = [];
      }
      continue;
    }
    if (row.kind !== "assistant") continue;
    for (const block of row.content) {
      if (block.type !== "tool_use" || !block.id) continue;
      const result = results.get(block.id);
      if (result?.isError) continue;

      if (block.name === "TodoWrite" && Value.Check(todoWriteInputSchema, block.input)) {
        tasks.clear();
        steps = mapTodoItems(block.input.todos);
      } else if (block.name === "TaskCreate" && Value.Check(taskCreateInputSchema, block.input)) {
        const id = extractCreatedTaskId(result?.text, String(++nextTaskNumber));
        tasks.set(id, { subject: block.input.subject, activeForm: block.input.activeForm, status: "pending" });
        steps = projectTrackedTasks(tasks);
      } else if (block.name === "TaskUpdate" && Value.Check(taskUpdateInputSchema, block.input)) {
        const { taskId, subject, activeForm, status } = block.input;
        if (status === "deleted") {
          if (tasks.delete(taskId)) steps = projectTrackedTasks(tasks);
        } else {
          const existing = tasks.get(taskId);
          if (existing) {
            if (subject !== undefined) existing.subject = subject;
            if (activeForm !== undefined) existing.activeForm = activeForm;
            if (status !== undefined) existing.status = status;
            steps = projectTrackedTasks(tasks);
          }
        }
      }
    }
  }

  return steps;
}
