import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentMcpCredentials } from "../../agent/src/server/mcp-credentials.ts";
import { createKintsugiEventBus, type JsonValue } from "@kintsugi/core";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { createLivePresentation } from "@kintsugi/shared";
import { agentAttachmentDraftId, stageAttachment } from "@kintsugi/prompt/server";
import { createNativeAgents, createNativeAgentStore, type NativeAgentRecord, type NativeAgentRuntime } from "../src/server/agents.ts";

let root: string | undefined;
const uuid = () => crypto.randomUUID();

afterEach(async () => {
  delete process.env.KINTSUGI_DATA_DIR;
  if (root) await rm(root, { recursive: true, force: true });
  root = undefined;
});

async function setup() {
  root = await mkdtemp(join(tmpdir(), "native-agent-reset-"));
  process.env.KINTSUGI_DATA_DIR = root;
}

function runtime(record: NativeAgentRecord, workspaceId: string, closed: string[]): NativeAgentRuntime {
  return {
    workspaceId,
    agentId: record.id,
    record,
    state: { notices: [] },
    isBusy: true,
    isTurnRunning: true,
    systemPrompt: async () => "",
    completionCatalog: "",
    presentation: createLivePresentation(() => [], 1),
    refreshCompletionCatalog: async () => {},
    reconnect: async () => {},
    send: async () => {},
    stop: async () => {},
    configure: async () => {},
    rename: async () => {},
    close: async () => { closed.push(record.id); },
    dispose: async () => {},
  };
}

function fixture() {
  const closed: string[] = [];
  const schema = Type.Object({ agents: Type.Array(Type.Object({ id: Type.String(), title: Type.String() })) });
  const parse = (value: JsonValue) => Value.Parse(schema, value).agents;
  const agents = createNativeAgents<NativeAgentRecord, NativeAgentRuntime>({
    store: () => createNativeAgentStore("fixture-agents.json", "Fixture", parse),
    settings: { prepare: async () => ({}) },
    newRecord: () => ({ id: uuid(), title: "Fixture" }),
    open: async (workspaceId, record) => runtime(record, workspaceId, closed),
  }, createKintsugiEventBus);
  return { agents, closed };
}

async function write(path: string, content = path) {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, content);
}

function agentRoot(workspaceId: string, agentId: string) {
  return join(root!, "workspaces", workspaceId, "home-local", ".local", "share", "kintsugi-agents", agentId);
}

async function draft(workspaceId: string, agentId: string) {
  const id = agentAttachmentDraftId(workspaceId, agentId);
  await stageAttachment(id, new File(["attachment"], "note.txt"));
  return id;
}

test("native reset stops live Agents and purges only this workspace's app-owned Claude state", async () => {
  await setup();
  const { agents, closed } = fixture();
  const targetId = await agents.create("target");
  const otherId = await agents.create("other");
  const orphanId = uuid();
  const cliCodexId = uuid();

  await write(join(agentRoot("target", targetId), "claude", "projects", "session.jsonl"), "transcript");
  await write(join(agentRoot("target", orphanId), "claude", "projects", "closed.jsonl"), "closed transcript");
  await write(join(agentRoot("target", cliCodexId), "codex", "session-start.cjs"), "CLI marker");
  await write(join(agentRoot("other", otherId), "claude", "projects", "session.jsonl"), "other transcript");
  await write(join(root!, "home", ".claude", "settings.json"), "global config");
  await write(join(root!, "workspaces", "target", "work", "keep.txt"), "work file");
  await write(join(root!, "workspaces", "target", "metadata", "agent-plans.json"), "{}\n");
  await write(join(root!, "workspaces", "target", "metadata", "settings.json"), "{}\n");

  const targetDraft = await draft("target", targetId);
  const orphanDraft = await draft("target", orphanId);
  const otherDraft = await draft("other", otherId);
  const credentials = createAgentMcpCredentials();
  const targetGrant = credentials.issue({ workspaceId: "target", agentId: targetId });
  const otherGrant = credentials.issue({ workspaceId: "other", agentId: otherId });

  await agents.reset("target", "claude");

  expect(closed).toEqual([targetId]);
  expect(agents.list("target")).toEqual([]);
  expect(await Bun.file(join(agentRoot("target", targetId), "claude", "projects", "session.jsonl")).exists()).toBe(false);
  expect(await Bun.file(join(agentRoot("target", orphanId), "claude", "projects", "closed.jsonl")).exists()).toBe(false);
  expect(await Bun.file(join(root!, "agent-attachment-drafts", targetDraft)).exists()).toBe(false);
  expect(await Bun.file(join(root!, "agent-attachment-drafts", orphanDraft)).exists()).toBe(false);
  expect(await Bun.file(join(agentRoot("target", cliCodexId), "codex", "session-start.cjs")).text()).toBe("CLI marker");
  expect(await Bun.file(join(agentRoot("other", otherId), "claude", "projects", "session.jsonl")).text()).toBe("other transcript");
  expect((await stat(join(root!, "agent-attachment-drafts", otherDraft))).isDirectory()).toBe(true);
  expect(await readFile(join(root!, "home", ".claude", "settings.json"), "utf8")).toBe("global config");
  expect(await readFile(join(root!, "workspaces", "target", "work", "keep.txt"), "utf8")).toBe("work file");
  expect(await readFile(join(root!, "workspaces", "target", "metadata", "agent-plans.json"), "utf8")).toBe("{}\n");
  expect(await readFile(join(root!, "workspaces", "target", "metadata", "settings.json"), "utf8")).toBe("{}\n");
  const freshCredentials = createAgentMcpCredentials();
  expect(freshCredentials.authenticate(targetGrant)).toBeUndefined();
  expect(freshCredentials.authenticate(otherGrant)).toEqual({ workspaceId: "other", agentId: otherId });

  await expect(agents.reset("target", "claude")).resolves.toBeUndefined();
});

test("native reset recognises native Codex homes without deleting CLI Codex homes", async () => {
  await setup();
  const nativeId = uuid();
  const cliId = uuid();
  const { agents } = fixture();
  await write(join(agentRoot("target", nativeId), "codex", "sessions", "thread.jsonl"), "native thread");
  await write(join(agentRoot("target", cliId), "codex", "session-start.cjs"), "CLI marker");

  await agents.reset("target", "codex");

  expect(await Bun.file(join(agentRoot("target", nativeId), "codex", "sessions", "thread.jsonl")).exists()).toBe(false);
  expect(await Bun.file(join(agentRoot("target", cliId), "codex", "session-start.cjs")).text()).toBe("CLI marker");
});

test("native reset refuses a workspace-local symlink in the storage path", async () => {
  await setup();
  const { agents } = fixture();
  const id = await agents.create("target");
  const home = join(agentRoot("target", id), "..", "..", "..", "..");
  const protectedDirectory = join(home, "protected");
  const sentinel = join(protectedDirectory, "share", "kintsugi-agents", id, "claude", "keep.txt");
  await write(sentinel, "preserve unrelated files");
  await symlink(protectedDirectory, join(home, ".local"));
  await expect(agents.reset("target", "claude")).rejects.toThrow();
  expect(await Bun.file(sentinel).text()).toBe("preserve unrelated files");
  expect(agents.list("target")).toHaveLength(1);
});

test("native reset fails before deletion when provider ownership is unknown", async () => {
  await setup();
  const { agents } = fixture();
  const id = await agents.create("target");
  await write(join(agentRoot("target", id), "unknown", "session"), "keep");

  await expect(agents.reset("target", "unknown")).rejects.toThrow("unknown native Agent provider");
  expect(await Bun.file(join(agentRoot("target", id), "unknown", "session")).text()).toBe("keep");
  expect(agents.list("target")).toHaveLength(1);
});
