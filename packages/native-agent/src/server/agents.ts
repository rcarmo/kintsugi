import { KintsugiCoreError, createKeyedOperationQueue, getKintsugiRuntimeContext, isNotFoundError, type KintsugiEventBus, type JsonValue } from "@kintsugi/core";
import { createWorkspaceMetadataState, getWorkspaceTitle, setWorkspaceTitle } from "@kintsugi/workspace";
import { revokeAgentMcp } from "@kintsugi/agent/server";
import { agentAttachmentDraftId, removeAttachmentDraft } from "@kintsugi/prompt/server";
import type { AgentWorkspaceParameters, createLivePresentation, WorkspaceAgentInput } from "@kintsugi/shared";
import { workspaceDiskRoot } from "@kintsugi/shared/workspace-disk";
import { constants } from "node:fs";
import { lstat, open, readlink, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { CliModelSettings, createCliModelSettings } from "@kintsugi/cli-agent/server";

export interface NativeAgentRecord { id: string; title: string; model?: string; thinkingLevel?: string }

export type NativeAgentSendMode = "send" | "steer" | "followUp";
export type NativeAgentSendResult = void | { submissionId?: string };

/** A harness that runs in the workspace and renders into Kintsugi's own transcript and composer. */
export interface NativeAgentRuntime {
  readonly workspaceId: string;
  readonly agentId: string;
  readonly record: NativeAgentRecord;
  readonly state: { readonly notices: readonly string[] };
  readonly failure?: Error;
  /** Not yet settled: in a turn, or waiting on work it will report on. */
  readonly isBusy: boolean;
  /** In a turn. Work outside one can still be stopped while the conversation takes prompts. */
  readonly isTurnRunning: boolean;
  /** Waits for a connecting harness. */
  systemPrompt(): Promise<string>;
  readonly completionCatalog: string;
  readonly presentation: ReturnType<typeof createLivePresentation>;
  refreshCompletionCatalog(): Promise<void>;
  reconnect(): Promise<void>;
  send(input: WorkspaceAgentInput, requestId: string, options?: { mode?: NativeAgentSendMode }): Promise<NativeAgentSendResult>;
  cancelQueuedInput?(submissionId: string): Promise<boolean>;
  steerQueuedInput?(submissionId: string): Promise<boolean>;
  stop(): Promise<void>;
  configure(parameters: { model?: string; thinkingLevel?: string }): Promise<void>;
  rename(title: string): Promise<void>;
  close(): Promise<void>;
  dispose(): Promise<void>;
}

/** Each workspace keeps its native Agents of one type in one metadata file. */
export function createNativeAgentStore<Record extends NativeAgentRecord>(filename: string, label: string, parse: (value: JsonValue) => Record[]) {
  const metadata = createWorkspaceMetadataState(filename, value => ({ agents: parse(value) }), () => ({ agents: [] }));
  const list = (workspaceId: string) => metadata.read(workspaceId).agents;
  return {
    list,
    get(workspaceId: string, id: string) {
      const record = list(workspaceId).find(record => record.id === id);
      if (!record) throw new KintsugiCoreError("agent_not_found", `${label} Agent not found: ${id}`);
      return record;
    },
    save(workspaceId: string) { metadata.write(workspaceId, { agents: list(workspaceId) }); },
    add(workspaceId: string, record: Record) { metadata.write(workspaceId, { agents: [...list(workspaceId), record] }); },
    remove(workspaceId: string, id: string) { metadata.write(workspaceId, { agents: list(workspaceId).filter(record => record.id !== id) }); },
    clear(workspaceId: string) { metadata.delete(workspaceId); },
  };
}
export type NativeAgentStore<Record extends NativeAgentRecord> = ReturnType<typeof createNativeAgentStore<Record>>;

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const workspaceSegment = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

function assertAgentId(agentId: string): void {
  if (!uuid.test(agentId)) throw new Error(`Cannot safely reset native Agent state with invalid id: ${agentId}`);
}

function assertResetProvider(provider: string): void {
  if (provider !== "claude" && provider !== "codex") throw new Error(`Cannot safely reset unknown native Agent provider: ${provider}`);
}

async function withAgentStateRoot<T>(workspaceId: string, operation: (root: string | undefined) => Promise<T>): Promise<T> {
  if (!workspaceSegment.test(workspaceId)) throw new Error(`Cannot safely reset invalid workspace id: ${workspaceId}`);
  let home = join(getKintsugiRuntimeContext().kintsugiDataDir, "workspaces", workspaceId, "home-local");
  const entry = await lstat(home, { throwIfNoEntry: false });
  if (entry?.isSymbolicLink()) {
    // Managed disks use one app-created link. No workspace-controlled link is followed.
    const managedHome = join(workspaceDiskRoot, workspaceId, "home");
    if (await readlink(home) !== managedHome) throw new Error("Cannot safely reset Agents: unexpected workspace home link");
    home = managedHome;
  }
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let parent: Awaited<ReturnType<typeof open>> | undefined;
  try {
    let next = home;
    for (const segment of [".local", "share", "kintsugi-agents", ""]) {
      const directory = await open(next, flags).catch(error => { if (isNotFoundError(error)) return undefined; throw error; });
      await parent?.close();
      parent = directory;
      if (!directory) return await operation(undefined);
      // Anchor every lookup even if the workspace renames an ancestor during reset.
      next = join(`/proc/self/fd/${directory.fd}`, segment);
    }
    return await operation(next);
  } finally { await parent?.close(); }
}

async function realDirectory(path: string): Promise<boolean> {
  const entry = await lstat(path).catch(error => { if (isNotFoundError(error)) return undefined; throw error; });
  return entry?.isDirectory() === true && !entry.isSymbolicLink();
}

/** Finds closed native sessions too. CLI Agents have distinct on-disk markers and remain owned by their reset hook. */
async function nativeProviderAgentIds(root: string | undefined, provider: string): Promise<string[]> {
  if (!root) return [];
  const entries = await readdir(root, { withFileTypes: true });
  const ids: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !uuid.test(entry.name)) continue;
    const directory = join(root, entry.name);
    if (provider === "claude") {
      if (await realDirectory(join(directory, "claude"))) ids.push(entry.name);
    } else {
      const codex = join(directory, "codex");
      if (!await realDirectory(codex)) continue;
      const cliMarkers = ["session-start.cjs", "native-session.json", "http-headers.json", "mcp.override", "instructions.override"];
      if ((await Promise.all(cliMarkers.map(name => Bun.file(join(codex, name)).exists()))).some(Boolean)) continue;
      ids.push(entry.name);
    }
  }
  return ids;
}

async function purgeNativeAgent(workspaceId: string, agentId: string, root: string | undefined): Promise<void> {
  assertAgentId(agentId);
  await removeAttachmentDraft(agentAttachmentDraftId(workspaceId, agentId));
  if (root) await rm(join(root, agentId), { recursive: true, force: true });
}

/** One connected runtime per Agent, opened on first use and reconnected after a failure. */
export function createNativeAgents<Record extends NativeAgentRecord, Runtime extends NativeAgentRuntime>(options: {
  store: () => NativeAgentStore<Record>;
  settings: Pick<ReturnType<typeof createCliModelSettings>, "prepare">;
  newRecord(selected: CliModelSettings, workspaceId: string, parameters: AgentWorkspaceParameters): Record | Promise<Record>;
  open(workspaceId: string, record: Record, save: () => void, events: KintsugiEventBus): Promise<Runtime>;
  /** Interactive auth/install routes must be reachable while the backend is disconnected. */
  reconnectOnReady?: boolean;
  activate?(runtime: Runtime): Promise<void>;
}, getEvents: () => KintsugiEventBus) {
  let metadata: NativeAgentStore<Record> | undefined;
  const store = () => metadata ??= options.store();
  const runtimes = new Map<string, Promise<Runtime>>();
  const resetting = new Set<string>();
  const serialize = createKeyedOperationQueue();
  async function ready(workspaceId: string, agentId: string) {
    if (resetting.has(workspaceId)) throw new Error("Workspace Agent context is being reset");
    const record = store().get(workspaceId, agentId);
    let runtime = runtimes.get(agentId);
    if (!runtime) {
      runtime = options.open(workspaceId, record, () => store().save(workspaceId), getEvents());
      runtimes.set(agentId, runtime);
      void runtime.catch(() => { if (runtimes.get(agentId) === runtime) runtimes.delete(agentId); });
    }
    const opened = await runtime;
    if (opened.failure && options.reconnectOnReady !== false) await opened.reconnect();
    return opened;
  }
  async function create(workspaceId: string, parameters: AgentWorkspaceParameters = {}) {
    return serialize(workspaceId, async () => {
      const record = await options.newRecord(await options.settings.prepare({ model: parameters.model ?? "", thinkingLevel: parameters.thinkingLevel ?? "" }), workspaceId, parameters);
      store().add(workspaceId, record);
      const runtime = await ready(workspaceId, record.id);
      await options.activate?.(runtime);
      const input = parameters.input;
      if (input && (input.text.trim() || input.images.length || input.attachmentNotes.length)) await runtime.send(input, `launch-${record.id}`);
      return record.id;
    });
  }
  async function close(workspaceId: string, agentId: string) {
    return serialize(workspaceId, async () => {
      store().get(workspaceId, agentId);
      const runtime = runtimes.get(agentId);
      if (runtime) await (await runtime).close();
      runtimes.delete(agentId);
      await revokeAgentMcp(workspaceId, agentId);
      store().remove(workspaceId, agentId);
    });
  }
  async function rename(runtime: Runtime, title: string, expectedTitle?: string) {
    const workspaceNamed = await serialize(runtime.workspaceId, async () => {
      store().get(runtime.workspaceId, runtime.agentId);
      const previousTitle = runtime.record.title;
      if (expectedTitle !== undefined && expectedTitle !== previousTitle) return false;
      await runtime.rename(title);
      // Like other Agents, an unnamed Workspace (or one still named after this Agent) follows the Agent's name.
      const workspaceTitle = await getWorkspaceTitle(runtime.workspaceId);
      const follows = workspaceTitle === null || workspaceTitle === previousTitle;
      if (follows) await setWorkspaceTitle(runtime.workspaceId, title);
      return follows;
    });
    if (workspaceNamed) await getEvents().emit("workspace_title_changed", { workspaceId: runtime.workspaceId, title });
  }
  async function disposeWorkspace(workspaceId: string) {
    for (const record of store().list(workspaceId)) {
      const runtime = runtimes.get(record.id);
      if (runtime) { await (await runtime).dispose(); runtimes.delete(record.id); }
      await revokeAgentMcp(workspaceId, record.id);
    }
  }
  async function reset(workspaceId: string, provider: string) {
    assertResetProvider(provider);
    return serialize(workspaceId, async () => {
      resetting.add(workspaceId);
      try {
        await withAgentStateRoot(workspaceId, async root => {
          const agentIds = new Set([...store().list(workspaceId).map(record => record.id), ...await nativeProviderAgentIds(root, provider)]);
          for (const agentId of agentIds) assertAgentId(agentId);
          for (const agentId of agentIds) {
            // Opening runtimes clean themselves up on failure; their saved records are still purged.
            const runtime = await runtimes.get(agentId)?.catch(() => undefined);
            if (runtime?.workspaceId === workspaceId) await runtime.close();
            if (!runtime || runtime.workspaceId === workspaceId) runtimes.delete(agentId);
          }
          for (const agentId of agentIds) await revokeAgentMcp(workspaceId, agentId);
          for (const agentId of agentIds) await purgeNativeAgent(workspaceId, agentId, root);
          store().clear(workspaceId);
        });
      } finally {
        resetting.delete(workspaceId);
      }
    });
  }
  async function disposeAll() {
    await Promise.all([...runtimes.values()].map(async runtime => (await runtime).dispose()));
    runtimes.clear();
  }
  return { list: (workspaceId: string) => store().list(workspaceId), ready, create, rename, close, reset, disposeWorkspace, disposeAll };
}
export type NativeAgents<Runtime extends NativeAgentRuntime> = ReturnType<typeof createNativeAgents<NativeAgentRecord, Runtime>>;
