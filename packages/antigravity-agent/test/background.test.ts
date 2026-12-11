import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadAntigravityBackgroundActivities,
  projectAntigravitySubagentTranscript,
  readAntigravityTaskOutput,
} from "../src/server/background.ts";
import { AntigravityState } from "../src/server/state.ts";

function createSummariesDb(appDataDir: string, rows: Array<{
  conversation_id: string;
  parent_conversation_id: string;
  nesting_depth?: number;
  agent_name?: string;
  title?: string;
  status?: string;
  not_fully_idle?: number;
  killed?: number;
  step_count?: number;
  last_modified_time?: string;
}>) {
  const db = new Database(join(appDataDir, "conversation_summaries.db"));
  try {
    db.run(`CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY,
      title text NOT NULL DEFAULT '',
      preview text NOT NULL DEFAULT '',
      step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL DEFAULT '',
      workspace_uris text NOT NULL DEFAULT '[]',
      status text NOT NULL DEFAULT '',
      source text NOT NULL DEFAULT '',
      project_id text NOT NULL DEFAULT '',
      agent_name text NOT NULL DEFAULT '',
      parent_conversation_id text NOT NULL DEFAULT '',
      nesting_depth integer NOT NULL DEFAULT 0,
      battle_id text NOT NULL DEFAULT '',
      winning_conversation_id text NOT NULL DEFAULT '',
      not_fully_idle numeric NOT NULL DEFAULT 0,
      killed numeric NOT NULL DEFAULT 0,
      last_user_input_time datetime NOT NULL DEFAULT '',
      last_user_input_step_index integer NOT NULL DEFAULT -1,
      app_data_dir text NOT NULL DEFAULT '',
      raw_summary blob,
      group_id text NOT NULL DEFAULT ''
    )`);
    const insert = db.prepare(`INSERT INTO conversation_summaries (
      conversation_id, parent_conversation_id, nesting_depth, agent_name, title, status, not_fully_idle, killed, step_count, last_modified_time
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const row of rows) {
      insert.run(
        row.conversation_id,
        row.parent_conversation_id,
        row.nesting_depth ?? 1,
        row.agent_name ?? "research",
        row.title ?? "",
        row.status ?? "CASCADE_RUN_STATUS_IDLE",
        row.not_fully_idle ?? 0,
        row.killed ?? 0,
        row.step_count ?? 1,
        row.last_modified_time ?? "2026-12-09 11:01:41+00:00",
      );
    }
  } finally {
    db.close();
  }
}

async function writeTranscript(appDataDir: string, conversationId: string, steps: object[]) {
  const dir = join(appDataDir, "brain", conversationId, ".system_generated", "logs");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "transcript_full.jsonl"), steps.map(step => JSON.stringify(step)).join("\n") + "\n");
}

test("discovers direct and nested subagents with metadata and parent tool-call links", async () => {
  const appDataDir = await mkdtemp(join(tmpdir(), "antigravity-bg-"));
  try {
    createSummariesDb(appDataDir, [
      { conversation_id: "root-1", parent_conversation_id: "", nesting_depth: 0, status: "CASCADE_RUN_STATUS_RUNNING" },
      { conversation_id: "child-1", parent_conversation_id: "root-1", nesting_depth: 1, agent_name: "research", status: "CASCADE_RUN_STATUS_RUNNING" },
      { conversation_id: "grandchild-1", parent_conversation_id: "child-1", nesting_depth: 2, agent_name: "self", status: "CASCADE_RUN_STATUS_IDLE", killed: 1 },
      { conversation_id: "other-child", parent_conversation_id: "unrelated-root", nesting_depth: 1, agent_name: "research", status: "CASCADE_RUN_STATUS_RUNNING" },
    ]);

    await writeTranscript(appDataDir, "root-1", [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-09T11:01:35Z",
        tool_calls: [{
          name: "invoke_subagent",
          args: {
            TypeName: '"research"',
            Role: '"Package Reader"',
            Model: '"flash_lite"',
            Prompt: '"Read package.json"',
          },
        }],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-09T11:01:39Z",
        content: 'Created At: 2026-12-09T11:01:39Z\nCreated the following subagent:\n{\n  "conversationId": "child-1"\n}',
      },
    ]);

    await writeTranscript(appDataDir, "child-1", [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-09T11:01:40Z",
        tool_calls: [{
          name: "invoke_subagent",
          args: {
            TypeName: '"self"',
            Role: '"Nested Helper"',
            Prompt: '"Double check version"',
          },
        }],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-09T11:01:41Z",
        content: 'Created the following subagent:\n{\n  "conversationId": "grandchild-1"\n}',
      },
    ]);

    const state = new AntigravityState();
    state.startTurn("turn-1", "Check package", []);
    state.applyUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call-sub-1",
      name: "invoke_subagent",
      status: "completed",
      args: { TypeName: "research", Role: "Package Reader", Model: "flash_lite", Prompt: "Read package.json" },
    });

    const activities = await loadAntigravityBackgroundActivities(appDataDir, "root-1", state.turns);
    expect(activities).toEqual([
      {
        key: "child-1",
        kind: "subagent",
        title: "Package Reader",
        running: true,
        startedAt: Date.parse("2026-12-09T11:01:39Z"),
        progress: undefined,
        details: { Type: "research", Model: "flash_lite", Task: "Read package.json" },
        startedBy: { itemKey: "tool:call-sub-1", label: "Tool call" },
        parentKey: undefined,
        stoppable: false,
        opens: "drill-in",
      },
      {
        key: "grandchild-1",
        kind: "subagent",
        title: "Nested Helper",
        running: false,
        startedAt: Date.parse("2026-12-09T11:01:41Z"),
        progress: "Stopped",
        details: { Type: "self", Task: "Double check version" },
        startedBy: undefined,
        parentKey: "child-1",
        stoppable: false,
        opens: "drill-in",
      },
    ]);
  } finally {
    await rm(appDataDir, { recursive: true, force: true });
  }
});

test("discovers backgrounded commands and tracks completion and kill state", async () => {
  const appDataDir = await mkdtemp(join(tmpdir(), "antigravity-tasks-"));
  try {
    await writeTranscript(appDataDir, "root-1", [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-09T11:01:30Z",
        tool_calls: [
          { name: "run_command", args: { CommandLine: '"sleep 5 && echo ok"', toolSummary: '"Long sleep"' } },
          { name: "run_command", args: { CommandLine: '"exit 2"', toolSummary: '"Failing task"' } },
          { name: "run_command", args: { CommandLine: '"tail -f /dev/null"', toolSummary: '"Killed daemon"' } },
        ],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-09T11:01:31Z",
        content: "Tool is running as a background task with task id: root-1/task-2\nTask Description: sleep 5 && echo ok",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-09T11:01:32Z",
        content: "Tool is running as a background task with task id: root-1/task-3\nTask Description: exit 2",
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "RUNNING",
        created_at: "2026-12-09T11:01:33Z",
        content: "Tool is running as a background task with task id: root-1/task-4\nTask Description: tail -f /dev/null",
      },
      {
        step_index: 5,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-12-09T11:01:36Z",
        content: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-09T11:01:36Z sender=root-1/task-3 priority=MESSAGE_PRIORITY_HIGH content=Task id "root-1/task-3" finished with result:\nCommand exited with code 2.\n</SYSTEM_MESSAGE>',
      },
      {
        step_index: 6,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-12-09T11:01:37Z",
        tool_calls: [{ name: "manage_task", args: { Action: '"kill"', TaskId: '"root-1/task-4"' } }],
      },
      {
        step_index: 7,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-12-09T11:01:38Z",
        content: "Task killed.",
      },
    ]);

    const state = new AntigravityState();
    state.startTurn("turn-1", "Run tasks", []);
    state.applyUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "call-cmd-1",
      name: "run_command",
      status: "completed",
      args: { CommandLine: "sleep 5 && echo ok" },
    });

    const activities = await loadAntigravityBackgroundActivities(appDataDir, "root-1", state.turns);
    expect(activities).toEqual([
      {
        key: "task:task-2",
        kind: "command",
        title: "Long sleep",
        running: true,
        startedAt: Date.parse("2026-12-09T11:01:31Z"),
        progress: undefined,
        details: { Command: "sleep 5 && echo ok" },
        startedBy: { itemKey: "tool:call-cmd-1", label: "Tool call" },
        stoppable: false,
        opens: "inline",
      },
      {
        key: "task:task-3",
        kind: "command",
        title: "Failing task",
        running: false,
        startedAt: Date.parse("2026-12-09T11:01:32Z"),
        progress: "Exited with code 2",
        details: { Command: "exit 2" },
        startedBy: undefined,
        stoppable: false,
        opens: "inline",
      },
      {
        key: "task:task-4",
        kind: "command",
        title: "Killed daemon",
        running: false,
        startedAt: Date.parse("2026-12-09T11:01:33Z"),
        progress: "Stopped",
        details: { Command: "tail -f /dev/null" },
        startedBy: undefined,
        stoppable: false,
        opens: "inline",
      },
    ]);
  } finally {
    await rm(appDataDir, { recursive: true, force: true });
  }
});

test("projects subagent JSONL transcript with unwrapped tool args and system prompt message", () => {
  const jsonl = [
    {
      step_index: 0,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: "2026-12-09T11:01:39Z",
      content: "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-09T11:01:39Z sender=root-1 priority=MESSAGE_PRIORITY_HIGH content=Read /work/package.json\n</SYSTEM_MESSAGE>",
    },
    {
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-09T11:01:39Z",
      thinking: "Let me read the file.",
      tool_calls: [{ name: "read_file", args: { Path: '"/work/package.json"', StartLine: "1", EndLine: "20" } }],
    },
    {
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      created_at: "2026-12-09T11:01:40Z",
      content: 'Created At: 2026-12-09T11:01:40Z\nCompleted At: 2026-12-09T11:01:40Z\n{"name":"kintsugi"}',
    },
    {
      step_index: 3,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-09T11:01:41Z",
      content: "kintsugi",
    },
  ].map(step => JSON.stringify(step)).join("\n");

  const items = projectAntigravitySubagentTranscript(jsonl, false);
  expect(items[0]).toMatchObject({ type: "user", text: "Read /work/package.json" });
  expect(items[1]).toMatchObject({
    type: "working",
    hasFinalAnswer: true,
    items: [
      { type: "thinking", text: "Let me read the file." },
      {
        type: "tool",
        tool: {
          name: "read",
          args: { path: "/work/package.json", offset: 1, limit: 20 },
          status: "ok",
          resultText: '{"name":"kintsugi"}',
        },
      },
    ],
  });
  expect(items[2]).toMatchObject({ type: "text", text: "kintsugi", final: true });
});

test("reads and tails large task log files", async () => {
  const appDataDir = await mkdtemp(join(tmpdir(), "antigravity-log-"));
  try {
    const tasksDir = join(appDataDir, "brain", "sess-1", ".system_generated", "tasks");
    await mkdir(tasksDir, { recursive: true });
    await writeFile(join(tasksDir, "task-1.log"), "hello\nworld\n");
    expect(await readAntigravityTaskOutput(appDataDir, "sess-1", "task-1")).toEqual({
      output: "hello\nworld\n",
      truncated: false,
    });

    const large = `${"a".repeat(70_000)}\nlast-line\n`;
    await writeFile(join(tasksDir, "task-2.log"), large);
    const tailed = await readAntigravityTaskOutput(appDataDir, "sess-1", "task-2");
    expect(tailed.truncated).toBe(true);
    expect(tailed.output).toBe("last-line\n");
  } finally {
    await rm(appDataDir, { recursive: true, force: true });
  }
});
