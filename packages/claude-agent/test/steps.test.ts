import { expect, test } from "bun:test";
import type { JsonObject } from "@kintsugi/core";
import type { ClaudeRow } from "../src/server/rows.ts";
import { projectClaudeSteps } from "../src/server/steps.ts";

function userPrompt(uuid: string, text: string): ClaudeRow {
  return { kind: "user", uuid, timestamp: 1000, content: [{ type: "text", text }], meta: false };
}

function toolResult(uuid: string, toolUseId: string, content: string, isError = false): ClaudeRow {
  return { kind: "user", uuid, timestamp: 1000, content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: isError }], meta: false };
}

function toolUse(uuid: string, id: string, name: string, input: JsonObject): ClaudeRow {
  return { kind: "assistant", uuid, timestamp: 1000, messageId: uuid, content: [{ type: "tool_use", id, name, input }], stopReason: "tool_use", error: false };
}

test("projects TodoWrite lists, ignores failed calls, and clears completed lists on the next prompt", () => {
  const rows: ClaudeRow[] = [
    userPrompt("u1", "Ship it"),
    toolUse("a1", "tu1", "TodoWrite", {
      todos: [
        { content: "Read files", status: "completed", activeForm: "Reading files" },
        { content: "Apply edit", status: "in_progress", activeForm: "Applying edit" },
        { content: "Run tests", status: "pending", activeForm: "Running tests" },
      ],
    }),
    toolResult("r1", "tu1", "Todos updated"),
    toolUse("a2", "tu2", "TodoWrite", { todos: [{ content: "Broken", status: "pending", activeForm: "Breaking" }] }),
    toolResult("r2", "tu2", "Validation failed", true),
  ];

  expect(projectClaudeSteps(rows)).toEqual([
    { title: "Read files", status: "done" },
    { title: "Applying edit", status: "in_progress" },
    { title: "Run tests", status: "pending" },
  ]);

  rows.push(
    userPrompt("u2", "Keep going"),
    toolUse("a3", "tu3", "TodoWrite", {
      todos: [
        { content: "Read files", status: "completed", activeForm: "Reading files" },
        { content: "Apply edit", status: "completed", activeForm: "Applying edit" },
        { content: "Run tests", status: "completed", activeForm: "Running tests" },
      ],
    }),
    toolResult("r3", "tu3", "Todos updated"),
  );
  expect(projectClaudeSteps(rows)).toEqual([
    { title: "Read files", status: "done" },
    { title: "Apply edit", status: "done" },
    { title: "Run tests", status: "done" },
  ]);

  rows.push(userPrompt("u3", "Unrelated question"));
  expect(projectClaudeSteps(rows)).toEqual([]);
});

test("folds TaskCreate and TaskUpdate calls into an ordered checklist including deletions", () => {
  const rows: ClaudeRow[] = [
    userPrompt("u1", "Build feature"),
    toolUse("a1", "c1", "TaskCreate", { subject: "Inspect codebase", activeForm: "Inspecting codebase" }),
    toolResult("r1", "c1", JSON.stringify({ task: { id: "1", subject: "Inspect codebase" } })),
    toolUse("a2", "c2", "TaskCreate", { subject: "Write code", activeForm: "Writing code" }),
    toolResult("r2", "c2", "Task #2 created successfully: Write code"),
    toolUse("a3", "c3", "TaskCreate", { subject: "Drop me" }),
    toolResult("r3", "c3", "Task #3 created successfully: Drop me"),
    toolUse("a4", "u1", "TaskUpdate", { taskId: "1", status: "completed" }),
    toolResult("r4", "u1", "Updated task #1"),
    toolUse("a5", "u2", "TaskUpdate", { taskId: "2", status: "in_progress" }),
    toolResult("r5", "u2", "Updated task #2"),
    toolUse("a6", "u3", "TaskUpdate", { taskId: "3", status: "deleted" }),
    toolResult("r6", "u3", "Deleted task #3"),
  ];

  expect(projectClaudeSteps(rows)).toEqual([
    { title: "Inspect codebase", status: "done" },
    { title: "Writing code", status: "in_progress" },
  ]);
});
