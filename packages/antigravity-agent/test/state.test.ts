import { expect, test } from "bun:test";
import { AntigravityState, projectAntigravityTurns } from "../src/server/state.ts";

test("folds streaming thoughts, tool calls, and text into working and final transcript items", () => {
  const state = new AntigravityState();
  const turn = state.startTurn("req-1", "Run echo hi", []);
  state.applyUpdate({ sessionUpdate: "usage_update", used: 1200, size: 10000 });
  state.applyUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Let me run " } });
  state.applyUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "echo hi." } });
  state.applyUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "call-1",
    name: "run_command",
    status: "in_progress",
    args: { CommandLine: "echo hi" },
  });

  const liveItems = projectAntigravityTurns(state.turns, true);
  expect(liveItems).toHaveLength(2);
  expect(liveItems[0]).toMatchObject({ type: "user", text: "Run echo hi" });
  expect(liveItems[1]).toMatchObject({
    type: "working",
    live: true,
    items: [
      { type: "thinking", text: "Let me run echo hi.", live: false },
      { type: "tool", tool: { callId: "call-1", name: "bash", args: { command: "echo hi" }, status: "running" } },
    ],
  });

  state.applyUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "call-1",
    status: "completed",
    rawOutput: { stdout: "hi\n" },
  });
  state.applyUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done: " } });
  state.applyUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "`hi`." } });
  state.finishTurn(turn, { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20, cachedReadTokens: 50, thoughtTokens: 10 } });

  expect(state.contextUsed).toBe(1200);
  expect(state.contextSize).toBe(10000);
  expect(state.inputTokens).toBe(150);
  expect(state.outputTokens).toBe(30);

  const completed = projectAntigravityTurns(state.turns, false);
  expect(completed).toHaveLength(3);
  expect(completed[1]).toMatchObject({
    type: "working",
    live: false,
    hasFinalAnswer: true,
    items: [
      { type: "thinking", text: "Let me run echo hi.", live: false },
      { type: "tool", tool: { callId: "call-1", name: "bash", status: "ok", resultText: "hi\n" } },
    ],
  });
  expect(completed[2]).toMatchObject({ type: "text", text: "Done: `hi`.", final: true, live: false });
});

test("marks failed and cancelled turns without promoting partial text as a final answer", () => {
  const state = new AntigravityState();
  const turn = state.startTurn("req-2", "Do something", []);
  state.applyUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working on it..." } });
  state.failTurn(turn, "Quota exhausted");

  const items = projectAntigravityTurns(state.turns, false);
  expect(items.map(item => item.type)).toEqual(["user", "working", "error"]);
  expect(items[1]).toMatchObject({ type: "working", hasFinalAnswer: false });
  expect(items[2]).toMatchObject({ type: "error", text: "Quota exhausted" });
});

test("closes steered turns without final answers and updates pre-steer tool calls in place", () => {
  const state = new AntigravityState();
  const first = state.startTurn("req-1", "Run a slow command", []);
  state.applyUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Starting now." } });
  state.applyUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "call-1",
    name: "run_command",
    status: "in_progress",
    args: { CommandLine: "sleep 3" },
  });

  state.markSteered(first);
  const second = state.startTurn("req-2", "Skip that and say ok", []);
  state.finishTurn(first, { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 5 } });

  state.applyUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "call-1",
    status: "completed",
    rawOutput: { stdout: "done\n" },
  });
  state.applyUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } });

  const duringSteer = projectAntigravityTurns(state.turns, true, [
    { id: "req-3", text: "After that, check git status", images: [] },
  ]);
  expect(duringSteer.map(item => item.type)).toEqual(["user", "working", "user", "working", "user"]);
  expect(duringSteer[1]).toMatchObject({
    type: "working",
    live: false,
    hasFinalAnswer: false,
    completedAt: expect.any(Number),
    items: [
      { type: "text", text: "Starting now.", final: false },
      { type: "tool", tool: { callId: "call-1", status: "ok", resultText: "done\n" } },
    ],
  });
  expect(duringSteer[1]?.type === "working" ? duringSteer[1].stoppedAt : "wrong").toBeUndefined();
  expect(duringSteer[3]).toMatchObject({
    type: "working",
    live: true,
    items: [{ type: "text", text: "ok", final: false, live: true }],
  });
  expect(duringSteer[4]).toMatchObject({
    type: "user",
    key: "queued-req-3",
    text: "After that, check git status",
    queued: { submissionId: "req-3", mode: "followUp", stranded: false },
  });

  state.finishTurn(second, { stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 3 } });
  const afterIdle = projectAntigravityTurns(state.turns, false, [
    { id: "req-3", text: "After that, check git status", images: [] },
  ]);
  expect(afterIdle.at(-1)).toMatchObject({
    type: "user",
    key: "queued-req-3",
    queued: { submissionId: "req-3", mode: "followUp", stranded: true },
  });
});

test("normalizes read_file calls and attaches image refs for live and replayed image reads", () => {
  const state = new AntigravityState();
  state.startTurn("req-1", "Inspect files", []);

  state.applyUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "read-text",
    name: "read_file",
    status: "in_progress",
    args: { Path: "/work/package.json", StartLine: 1, EndLine: 5 },
  });
  state.applyUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "read-text",
    name: "read_file",
    status: "completed",
    args: { Path: "/work/package.json", StartLine: 1, EndLine: 5 },
    rawOutput: "1: {\n2: }",
  });

  state.applyUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "read-img",
    name: "read_file",
    status: "in_progress",
    args: { Path: "/tmp/shot.png" },
  });
  state.applyUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "read-img",
    name: "read_file",
    status: "completed",
    args: { Path: "/tmp/shot.png" },
    rawOutput: "Showing binary file of type image/png",
  });

  state.applyUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "replay-img",
    name: "read_file",
    status: "completed",
    args: { Path: "/work/diagram.webp" },
    rawOutput: "Showing binary file of type image/webp",
  });

  expect(state.readImageSource("read-text")).toBeUndefined();
  expect(state.readImageSource("read-img")).toEqual({ path: "/tmp/shot.png", mimeType: "image/png" });
  expect(state.readImageSource("replay-img")).toEqual({ path: "/work/diagram.webp", mimeType: "image/webp" });

  state.setToolImage("read-img", { data: "iVBORw0KGgo=", mediaType: "image/png" }, { width: 320, height: 200 });

  const items = projectAntigravityTurns(state.turns, false);
  expect(items[1]).toMatchObject({
    type: "working",
    items: [
      { type: "tool", tool: { callId: "read-text", name: "read", args: { path: "/work/package.json", offset: 1, limit: 5 }, resultText: "1: {\n2: }" } },
      {
        type: "tool",
        tool: {
          callId: "read-img",
          name: "read",
          args: { path: "/tmp/shot.png" },
          resultText: "Showing binary file of type image/png",
          resultImages: [{ entryId: "tool-read-img", contentIndex: 0, mimeType: "image/png", width: 320, height: 200 }],
        },
      },
      {
        type: "tool",
        tool: {
          callId: "replay-img",
          name: "read",
          args: { path: "/work/diagram.webp" },
          resultText: "Showing binary file of type image/webp",
          resultImages: [{ entryId: "tool-replay-img", contentIndex: 0, mimeType: "image/webp" }],
        },
      },
    ],
  });
});

test("derives currentSteps from update_steps calls, ignores failures, and clears finished checklists on the next turn", () => {
  const state = new AntigravityState();
  expect(state.currentSteps).toEqual([]);

  const first = state.startTurn("req-1", "Implement feature", []);
  state.applyUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "steps-1",
    name: "update_steps",
    status: "in_progress",
    args: {
      steps: [
        { title: "Inspect code", status: "done" },
        { title: "Edit files", status: "in_progress" },
        { title: "Run tests", status: "pending" },
      ],
    },
  });
  state.applyUpdate({ sessionUpdate: "tool_call_update", toolCallId: "steps-1", status: "completed", rawOutput: "OK" });
  expect(state.currentSteps).toEqual([
    { title: "Inspect code", status: "done" },
    { title: "Edit files", status: "in_progress" },
    { title: "Run tests", status: "pending" },
  ]);

  state.applyUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "steps-bad",
    name: "update_steps",
    status: "in_progress",
    args: { steps: [{ title: "Broken", status: "pending" }] },
  });
  state.applyUpdate({ sessionUpdate: "tool_call_update", toolCallId: "steps-bad", status: "failed", rawOutput: "Validation error" });
  expect(state.currentSteps).toHaveLength(3);
  expect(state.currentSteps[1]?.title).toBe("Edit files");

  state.finishTurn(first, { stopReason: "end_turn" });
  const second = state.startTurn("req-2", "Continue", []);
  expect(state.currentSteps).toHaveLength(3);

  state.applyUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "steps-2",
    name: "update_steps",
    status: "completed",
    rawInput: {
      steps: [
        { title: "Inspect code", status: "done" },
        { title: "Edit files", status: "done" },
        { title: "Run tests", status: "skipped" },
      ],
    },
  });
  state.finishTurn(second, { stopReason: "end_turn" });
  expect(state.currentSteps).toEqual([
    { title: "Inspect code", status: "done" },
    { title: "Edit files", status: "done" },
    { title: "Run tests", status: "skipped" },
  ]);

  state.startTurn("req-3", "Quick question", []);
  expect(state.currentSteps).toEqual([]);
});
