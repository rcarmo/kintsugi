import { expect, test } from "bun:test";
import { antigravityTranscriptRecords } from "../src/server/transcript.ts";

const rows = [
  { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-05T16:16:15Z", content: "<USER_REQUEST>\nplease use a tool\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-05T16:16:15Z.\n</ADDITIONAL_METADATA>" },
  { step_index: 1, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", status: "DONE", created_at: "2026-12-05T16:16:15Z", content: "The following system message was injected by a SessionStart hook:\nKintsugi instructions" },
  { step_index: 2, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-05T16:16:15Z", model: "gemini-4-neon", thinking: "I should run a command.", tool_calls: [
    { name: "run_command", args: { CommandLine: "echo hello-from-tool", WaitMsBeforeAsync: 5000, toolSummary: "echo" } },
    { name: "read_file", args: { Path: "/work/README.md", StartLine: 3, EndLine: 7 } },
  ] },
  { step_index: 3, source: "MODEL", type: "GENERIC", status: "DONE", created_at: "2026-12-05T16:16:16Z", content: "Created At: 2026-12-05T16:16:15Z\nCompleted At: 2026-12-05T16:16:16Z\nCommand exited with code 0.\n\nCommand output:\nhello-from-tool\r\n" },
  { step_index: 4, source: "MODEL", type: "GENERIC", status: "INVALID", created_at: "2026-12-05T16:16:16Z", error: "invalid arguments", content: "Created At: 2026-12-05T16:16:16Z\nCompleted At: 2026-12-05T16:16:16Z\nError invalid tool call: invalid arguments" },
  { step_index: 5, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-05T16:16:17Z", content: "Hello from **Neon**", thinking: "Done." },
];

test("Antigravity steps become the user's prompts, the model's replies and paired tool results", () => {
  const time = (value: string) => Date.parse(value);
  expect(antigravityTranscriptRecords(rows.map((row) => JSON.stringify(row)).join("\n"))).toEqual([
    { kind: "user", id: "step-0", text: "please use a tool", images: [], timestamp: time("2026-12-05T16:16:15Z"), rewindable: false },
    { kind: "assistant", id: "step-2", stopReason: "toolUse", timestamp: time("2026-12-05T16:16:15Z"), parts: [
      { type: "thinking", text: "I should run a command." },
      { type: "toolCall", callId: "step-2-0", name: "bash", args: { command: "echo hello-from-tool" } },
      { type: "toolCall", callId: "step-2-1", name: "read", args: { path: "/work/README.md", offset: 3, limit: 5 } },
    ] },
    { kind: "toolResult", callId: "step-2-0", text: "Command exited with code 0.\n\nCommand output:\nhello-from-tool", images: [], isError: false, timestamp: time("2026-12-05T16:16:16Z") },
    { kind: "toolResult", callId: "step-2-1", text: "Error invalid tool call: invalid arguments", images: [], isError: true, timestamp: time("2026-12-05T16:16:16Z") },
    { kind: "assistant", id: "step-5", stopReason: "stop", timestamp: time("2026-12-05T16:16:17Z"), parts: [
      { type: "thinking", text: "Done." },
      { type: "text", text: "Hello from **Neon**" },
    ] },
  ]);
});

test("an error outside a tool call, such as an exhausted quota, ends the turn with its message", () => {
  const error = { step_index: 1, source: "MODEL", type: "GENERIC", status: "ERROR", created_at: "2026-12-05T16:16:16Z", error: "Quota exceeded" };
  expect(antigravityTranscriptRecords([rows[0], error].map((row) => JSON.stringify(row)).join("\n")).at(-1))
    .toEqual({ kind: "assistant", id: "step-1", parts: [], stopReason: "error", errorMessage: "Quota exceeded", timestamp: Date.parse("2026-12-05T16:16:16Z") });
});

test("a step Antigravity is still writing does not hide the earlier transcript", () => {
  const jsonl = `${JSON.stringify(rows[0])}\n{"step_index":1,"source":"MO`;
  expect(antigravityTranscriptRecords(jsonl).map((record) => record.kind)).toEqual(["user"]);
});
