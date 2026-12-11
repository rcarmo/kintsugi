import { agentKey } from "@kintsugi/agent/server/render-context";
import { publishWorkspaceAgentBusy, prepareCliAgentConnection, revokeAgentMcp, type AgentTurnFinishReason } from "@kintsugi/agent/server";
import { suggestAgentSlug } from "@kintsugi/agent/server/slug-suggestion";
import { parseModelRef } from "@kintsugi/llm/server";
import { cliHistoryAgentIds, cliHistoryResetPaths, exportCliHistory } from "./history.ts";
import { agentAttachmentDraftId } from "@kintsugi/prompt/server";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { removeCliResetPaths, resetPathExists, validateCliResetPaths, type CliAgentResetPath } from "./reset-paths.ts";
import { emptyAgentInput } from "./launch-script.ts";
import { KintsugiCoreError, createKeyedOperationQueue, getKintsugiRuntimeContext, shellQuote } from "@kintsugi/core";
import type { TerminalProcessState } from "@kintsugi/observable-terminal/server";
import { imageMimeByExtension } from "@kintsugi/shared/file-metadata";
import { errorMessage, type AgentWorkspaceParameters, type WorkspaceAgentInput } from "@kintsugi/shared";
import { createWorkspaceMetadataState, execWorkspaceShell, getWorkspaceTitle, setWorkspaceTitle, workspaceRoot, workspaceTerminalProcesses } from "@kintsugi/workspace";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { CliAgentAdapter, CliAgentSession } from "./adapter.ts";

const inputSchema = Type.Object({ text: Type.String(), images: Type.Array(Type.Object({ mimeType: Type.String(), data: Type.String() })), attachmentNotes: Type.Array(Type.String()) });
const agentSchema = Type.Object({
  // An Agent runs as the terminal process with its id. Ones started before
  // terminal processes ran in this tmux session instead, until they are restored.
  id: Type.String(), title: Type.String(), tmuxSession: Type.Optional(Type.String()), input: inputSchema,
  // Older CLI tabs have no kind. Reading them must never execute their saved prompts.
  kind: Type.Optional(Type.String()), error: Type.Optional(Type.String()),
  model: Type.Optional(Type.String()), thinkingLevel: Type.Optional(Type.String()),
  historySlug: Type.Optional(Type.String()),
});
const stateSchema = Type.Object({ agents: Type.Array(agentSchema) });
const previousStateSchema = Type.Object({ sessions: Type.Array(agentSchema) });
type CliAgentRecord = Static<typeof agentSchema>;
/** An Agent's terminal: its process, or still being started. */
export type CliAgentTerminal = { state: "starting" } | TerminalProcessState;
const turnSettleTimeoutMs = 10_000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const workspaceSegment = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

function assertResetWorkspace(workspaceId: string): void {
  if (!workspaceSegment.test(workspaceId)) throw new Error(`Cannot safely reset invalid workspace id: ${workspaceId}`);
}

function assertResetAgent(agentId: string): void {
  if (!uuid.test(agentId)) throw new Error(`Cannot safely reset ${agentId}: exact provider ownership cannot be established`);
}

function cliAgentPrivateRoot(workspaceId: string): string {
  return join(getKintsugiRuntimeContext().kintsugiDataDir, "workspaces", workspaceId, "home-local", ".local", "share", "kintsugi-agents");
}

function cliSession(workspaceId: string, id: string): CliAgentSession {
  return { id, directory: cliAgentPrivateRoot(workspaceId) + "/" + id, turnSignalCommand: cliAgentPrivateRoot(workspaceId) + "/" + id + "/turn-signal.sh" };
}

export async function checkedWorkspaceShell(workspaceId: string, command: string, stdin?: string): Promise<void> {
  const result = await execWorkspaceShell(workspaceId, command, { stdin });
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || `Command failed (exit ${result.exitCode})`);
}

const sessionsHomePath = ".local/share/kintsugi-agents";

export function cliSessionHostDirectory(workspaceId: string, id: string): string {
  return join(getKintsugiRuntimeContext().kintsugiDataDir, "workspaces", workspaceId, "home-local", sessionsHomePath, id);
}

/** Write private session files in one workspace command, keeping contents off its command line. */
export async function writeCliSessionFiles(workspaceId: string, session: Pick<CliAgentSession, "directory">, files: Record<string, string>): Promise<void> {
  const entries = Object.entries(files);
  const commands = entries.map(([name, content], index) => {
    const path = shellQuote(`${session.directory}/${name}`);
    const write = index === entries.length - 1 ? `cat > ${path}` : `dd bs=1 count=${Buffer.byteLength(content)} of=${path} status=none`;
    return `mkdir -p "$(dirname ${path})"\n${write}`;
  });
  await checkedWorkspaceShell(workspaceId, `set -eu\numask 077\n${commands.join("\n")}`, entries.map(([, content]) => content).join(""));
}

export function createCliAgents(adapter: CliAgentAdapter, onTitleChanged: (workspaceId: string, id: string, title: string, workspaceNamed: boolean) => Promise<void>) {
  let state: ReturnType<typeof createStore> | undefined;
  function createStore() {
    return createWorkspaceMetadataState(`${adapter.legacyId ?? adapter.id}-agents.json`, (value) => {
      // Previous saved CLI Agent metadata called its Agent collection "sessions".
      if (Value.Check(previousStateSchema, value)) return { agents: value.sessions };
      return Value.Parse(stateSchema, value);
    }, () => ({ agents: [] }));
  }
  function store() { return state ??= createStore(); }
  const serialize = createKeyedOperationQueue();
  // Runtime readiness is separate from the durable claim. After a host restart,
  // inspect tmux; never replay a claimed initial prompt.
  const starting = new Map<string, Promise<void>>();
  const resetting = new Set<string>();

  function list(workspaceId: string): CliAgentRecord[] { return store().read(workspaceId).agents; }
  function get(workspaceId: string, id: string): CliAgentRecord {
    const agent = list(workspaceId).find((agent) => agent.id === id);
    if (!agent) throw new KintsugiCoreError("agent_not_found", `${adapter.label} Agent not found: ${id}`);
    return agent;
  }

  // Called only inside the workspace queue, including the provisioning claim check.
  async function launch(workspaceId: string, input: WorkspaceAgentInput, settings: AgentWorkspaceParameters): Promise<string> {
    await adapter.requireSetup();
    const id = crypto.randomUUID();
    const agent: CliAgentRecord = { id, title: adapter.label, input, kind: adapter.id, model: settings.model, thinkingLevel: settings.thinkingLevel };
    // Claim before side effects. Recovery must never submit the initial prompt twice.
    store().write(workspaceId, { agents: [...list(workspaceId), agent] });
    await start(workspaceId, agent, settings, input);
    if (!agent.error && input.text.trim()) void nameFromPrompt(workspaceId, agent).catch((error) => console.error(`Could not publish ${adapter.label} agent title ${id}`, error));
    return id;
  }

  async function start(workspaceId: string, agent: CliAgentRecord, settings: AgentWorkspaceParameters, input?: WorkspaceAgentInput): Promise<void> {
    const { id } = agent;
    const ready = Promise.withResolvers<void>();
    starting.set(id, ready.promise);
    // A claimed prompt is already work, even while the CLI is installing. Native
    // turn hooks take over this same busy state once the first turn begins.
    const pendingPrompt = !!input && !!(input.text.trim() || input.images.length || input.attachmentNotes.length);
    if (pendingPrompt) publishWorkspaceAgentBusy({ workspaceId, agentKey: agentKey(id), busy: true });
    try {
      await adapter.prepareWorkspace?.(workspaceId);
      const directory = `/tmp/kintsugi-attachments/${adapter.id}-${id}`;
      const imagePaths: string[] = [];
      for (const [index, image] of (input?.images ?? []).entries()) {
        const extension = Object.entries(imageMimeByExtension).find(([, mime]) => mime === image.mimeType)?.[0];
        if (!extension) throw new Error(`Unsupported image type: ${image.mimeType}`);
        const path = `${directory}/${index}.${extension}`;
        await checkedWorkspaceShell(workspaceId, `mkdir -p ${shellQuote(directory)} && base64 -d > ${shellQuote(path)}`, image.data);
        imagePaths.push(path);
      }
      const connection = await prepareCliAgentConnection(workspaceId, id);
      const sessionDirectory = `/home/agent/${sessionsHomePath}/${id}`;
      const turnSignalCommand = `${sessionDirectory}/turn-signal.sh`;
      const launchSession: CliAgentSession = { id, directory: sessionDirectory, turnSignalCommand };
      // $1 is the TurnBoundary the CLI reports.
      await writeCliSessionFiles(workspaceId, launchSession, { "turn-signal.sh": `#!/bin/sh
exec curl --noproxy '*' --fail --silent --show-error --max-time 10 -X POST -H ${shellQuote("Authorization: Bearer " + connection.token)} ${shellQuote(new URL("/agent-turn-", connection.url).href)}"$1"
` });
      const env = { HOME: "/home/agent", ...await adapter.prepareSession(workspaceId, launchSession, connection) };
      const script = input
        ? adapter.launchScript(input, imagePaths, settings, launchSession)
        : await adapter.resumeScript!(workspaceId, settings, launchSession);
      // The launch script has its own diagnostic traps. Keep the lifecycle trap
      // in an outer shell so installation failures (before any native hook) also
      // finish the pending work. Normal turns still finish through native hooks.
      const exitSignal = `code=$?; if [ "$code" -eq 0 ]; then sh ${shellQuote(turnSignalCommand)} finished; else sh ${shellQuote(turnSignalCommand)} failed; fi`;
      const command = pendingPrompt ? `trap ${shellQuote(exitSignal)} EXIT\n/bin/bash -c ${shellQuote(script)}` : script;
      await workspaceTerminalProcesses(workspaceId).start({ id, command, cwd: workspaceRoot, env, interactive: true });
      delete agent.error;
      store().write(workspaceId, { agents: list(workspaceId) });
    } catch (error) {
      // Startup failure is durable agent state, shown in its tab rather than discarded.
      agent.error = errorMessage(error);
      store().write(workspaceId, { agents: list(workspaceId) });
      await revokeAgentMcp(workspaceId, id);
      if (pendingPrompt) publishWorkspaceAgentBusy({ workspaceId, agentKey: agentKey(id), busy: false });
    } finally {
      starting.delete(id);
      ready.resolve();
    }
  }

  // The turn ends once its native history is complete, not when the CLI signals it,
  // and no later than the timeout so a CLI that never completes it cannot stay busy.
  async function settleTurn(workspaceId: string, id: string, signal: AbortSignal, reason: AgentTurnFinishReason): Promise<void> {
    if (!list(workspaceId).some((agent) => agent.id === id)) return;
    const deadline = Date.now() + turnSettleTimeoutMs;
    while (!signal.aborted && !await adapter.turnSettled!(workspaceId, id)) {
      if (Date.now() >= deadline) {
        // StopFailure may never write the normal stop marker; its timeout is expected.
        if (reason !== "stopFailure") console.error(`${adapter.label} history for ${id} did not settle within ${turnSettleTimeoutMs / 1000}s of its finished turn`);
        return;
      }
      await Bun.sleep(100);
    }
  }

  function restoreWorkspace(workspaceId: string): Promise<void> {
    return serialize(workspaceId, async () => {
      if (!adapter.resumeScript) return;
      const processes = workspaceTerminalProcesses(workspaceId);
      for (const agent of list(workspaceId)) {
        // Legacy placeholders are not runnable agents.
        if (agent.kind !== adapter.id && agent.kind !== adapter.legacyId) continue;
        // Its terminal gone, say after the workspace restarted, the Agent resumes. One that is
        // running belongs to this runtime, and one that ended stays ended until closed.
        if (agent.tmuxSession) await retireTmuxSession(workspaceId, agent);
        const terminal = await terminalState(workspaceId, agent);
        if (terminal.state !== "lost" && terminal.state !== "missing") continue;
        await processes.release(agent.id);
        await start(workspaceId, agent, { model: agent.model, thinkingLevel: agent.thinkingLevel });
      }
    });
  }

  async function suggestSlug(agent: CliAgentRecord): Promise<string | undefined> {
    try {
      return await suggestAgentSlug(agent.input.text, agent.model ? parseModelRef(agent.model) : undefined);
    } catch (error) {
      console.error(`Could not name ${adapter.label} agent ${agent.id}`, error);
      return undefined;
    }
  }

  async function applyTitle(workspaceId: string, id: string, title: string, onlyIfUntitled: boolean): Promise<void> {
    const result = await serialize(workspaceId, async () => {
      const agent = list(workspaceId).find((item) => item.id === id);
      if (!agent && onlyIfUntitled) return undefined;
      const current = agent ?? get(workspaceId, id);
      if (onlyIfUntitled && (current.title !== adapter.label || current.historySlug)) return undefined;
      const previousTitle = current.title;
      current.title = title;
      current.historySlug = title;
      store().write(workspaceId, { agents: list(workspaceId) });
      // Like Builtin Agents, an unnamed Workspace (or one still named after this Agent) follows the Agent's name.
      const workspaceTitle = await getWorkspaceTitle(workspaceId);
      const workspaceNamed = workspaceTitle === null || workspaceTitle === previousTitle;
      if (workspaceNamed) await setWorkspaceTitle(workspaceId, title);
      return { workspaceNamed };
    });
    if (result) await onTitleChanged(workspaceId, id, title, result.workspaceNamed);
  }

  // The launch prompt names the tab; the same slug later names the exported history.
  async function nameFromPrompt(workspaceId: string, agent: CliAgentRecord): Promise<void> {
    const slug = await suggestSlug(agent);
    if (slug) await applyTitle(workspaceId, agent.id, slug, true);
  }

  function setTitle(workspaceId: string, id: string, title: string): Promise<void> {
    return applyTitle(workspaceId, id, title, false);
  }

  function suggestTitle(workspaceId: string, id: string): Promise<string | undefined> {
    return suggestSlug(get(workspaceId, id));
  }

  function create(workspaceId: string, settings: AgentWorkspaceParameters = {}): Promise<string> {
    return serialize(workspaceId, () => launch(workspaceId, settings.input ?? emptyAgentInput(), settings));
  }
  function prepareWorkspace(workspaceId: string, settings: AgentWorkspaceParameters = {}): Promise<void> {
    return serialize(workspaceId, async () => {
      if (!list(workspaceId).length) await launch(workspaceId, settings.input ?? emptyAgentInput(), settings);
    });
  }
  async function ready(workspaceId: string, id: string): Promise<CliAgentRecord> {
    if (resetting.has(workspaceId)) throw new Error("Workspace Agent context is being reset");
    get(workspaceId, id);
    await starting.get(id);
    if (resetting.has(workspaceId)) throw new Error("Workspace Agent context is being reset");
    return get(workspaceId, id);
  }
  async function terminalState(workspaceId: string, agent: CliAgentRecord): Promise<CliAgentTerminal> {
    if (starting.has(agent.id)) return { state: "starting" };
    return workspaceTerminalProcesses(workspaceId).state(agent.id);
  }
  /** An Agent started before terminal processes: its CLI stops, so that it can resume as a terminal process. */
  async function retireTmuxSession(workspaceId: string, agent: CliAgentRecord): Promise<void> {
    await checkedWorkspaceShell(workspaceId, `tmux kill-session -t ${shellQuote(`=${agent.tmuxSession}`)} 2>/dev/null || true`);
    delete agent.tmuxSession;
    store().write(workspaceId, { agents: list(workspaceId) });
  }
  async function recordNamingPrompt(workspaceId: string, id: string, text: string): Promise<void> {
    await serialize(workspaceId, async () => {
      const agent = get(workspaceId, id);
      if (agent.input.text.trim()) return;
      agent.input = { ...agent.input, text };
      store().write(workspaceId, { agents: list(workspaceId) });
    });
  }
  async function exportHistory(workspaceId: string, id: string): Promise<void> {
    const historyFiles = adapter.historyFiles;
    if (!historyFiles) return;
    await serialize(workspaceId, async () => {
      const agent = list(workspaceId).find((item) => item.id === id);
      if (!agent || agent.error) return;
      if (!agent.historySlug) {
        agent.historySlug = await suggestSlug(agent);
        if (!agent.historySlug) return;
        store().write(workspaceId, { agents: list(workspaceId) });
      }
      await exportCliHistory(workspaceId, adapter.id, agent.id, agent.historySlug, await historyFiles(workspaceId, agent.id));
    });
  }
  async function close(workspaceId: string, id: string): Promise<void> {
    await exportHistory(workspaceId, id);
    await serialize(workspaceId, async () => {
      const agent = get(workspaceId, id);
      await revokeAgentMcp(workspaceId, id);
      if (agent.tmuxSession) await retireTmuxSession(workspaceId, agent);
      await workspaceTerminalProcesses(workspaceId).release(id);
      store().write(workspaceId, { agents: list(workspaceId).filter((agent) => agent.id !== id) });
    });
  }

  async function ownedClosedAgentIds(workspaceId: string): Promise<string[]> {
    const root = cliAgentPrivateRoot(workspaceId);
    const dataDir = getKintsugiRuntimeContext().kintsugiDataDir;
    if (!await resetPathExists({ base: dataDir, path: root, kind: "directory" })) return [];
    if (!adapter.resetMarker) return [];
    const entries = await readdir(root, { withFileTypes: true });
    const ids: string[] = [];
    for (const entry of entries) {
      if (!uuid.test(entry.name)) continue;
      if (entry.isSymbolicLink()) throw new Error(`Cannot safely reset symlinked CLI Agent directory: ${join(root, entry.name)}`);
      if (!entry.isDirectory()) throw new Error(`Cannot safely reset unexpected CLI Agent entry: ${join(root, entry.name)}`);
      const marker = { base: dataDir, path: join(root, entry.name, adapter.resetMarker), kind: "file" as const };
      if (await resetPathExists(marker)) ids.push(entry.name);
    }
    return ids;
  }

  function workspaceAttachmentCommand(id: string, remove: boolean): string {
    const basename = `${adapter.id}-${id}`;
    return `set -eu
base=/tmp/kintsugi-attachments
if [ -L "$base" ]; then echo "Unsafe symlink in Agent attachment path: $base" >&2; exit 1; fi
if [ ! -e "$base" ]; then exit 0; fi
[ -d "$base" ] || { echo "Unexpected Agent attachment path: $base" >&2; exit 1; }
exec 9<"$base"
cd -P /proc/self/fd/9
[ "$(pwd -P)" = "$base" ] || { echo "Agent attachment root changed during reset" >&2; exit 1; }
[ ! -L ${shellQuote(basename)} ] || { echo "Unsafe Agent attachment symlink: ${basename}" >&2; exit 1; }
${remove ? `rm -rf -- ${shellQuote(basename)}` : `[ ! -e ${shellQuote(basename)} ] || [ -d ${shellQuote(basename)} ] || { echo "Unexpected Agent attachment path: ${basename}" >&2; exit 1; }`}`;
  }

  async function validateWorkspaceAttachmentPaths(workspaceId: string, ids: readonly string[]): Promise<void> {
    for (const id of ids) await checkedWorkspaceShell(workspaceId, workspaceAttachmentCommand(id, false));
  }

  async function removeWorkspaceAttachmentPaths(workspaceId: string, ids: readonly string[]): Promise<void> {
    for (const id of ids) await checkedWorkspaceShell(workspaceId, workspaceAttachmentCommand(id, true));
  }

  async function reset(workspaceId: string): Promise<void> {
    assertResetWorkspace(workspaceId);
    return serialize(workspaceId, async () => {
      resetting.add(workspaceId);
      try {
        const records = list(workspaceId);
        for (const record of records) assertResetAgent(record.id);
        const ids = new Set(records.map(record => record.id));
        for (const id of await ownedClosedAgentIds(workspaceId)) ids.add(id);
        for (const id of await cliHistoryAgentIds(workspaceId, adapter.id)) ids.add(id);
        const dataDir = getKintsugiRuntimeContext().kintsugiDataDir;
        const paths: CliAgentResetPath[] = [];
        for (const id of ids) {
          const session = cliSession(workspaceId, id);
          paths.push({ base: dataDir, path: join(dataDir, "agent-attachment-drafts", agentAttachmentDraftId(workspaceId, `${adapter.id}:${id}`)), kind: "directory" });
          paths.push(...await cliHistoryResetPaths(workspaceId, adapter.id, id));
          paths.push(...(await adapter.resetPaths?.(workspaceId, session) ?? []));
          paths.push({ base: dataDir, path: session.directory, kind: "directory" });
        }
        // Complete every host and workspace path preflight before stopping work or deleting anything.
        await validateCliResetPaths(paths);
        await validateWorkspaceAttachmentPaths(workspaceId, [...ids]);
        for (const record of records) if (record.tmuxSession) await retireTmuxSession(workspaceId, record);
        for (const id of ids) await workspaceTerminalProcesses(workspaceId).release(id);
        for (const id of ids) {
          await revokeAgentMcp(workspaceId, id);
          publishWorkspaceAgentBusy({ workspaceId, agentKey: agentKey(id), busy: false });
        }
        await removeWorkspaceAttachmentPaths(workspaceId, [...ids]);
        await removeCliResetPaths(paths);
        store().delete(workspaceId);
      } finally {
        resetting.delete(workspaceId);
      }
    });
  }

  async function exportWorkspaceHistory(workspaceId: string): Promise<void> {
    for (const agent of list(workspaceId)) await exportHistory(workspaceId, agent.id);
  }
  return { list, get, ready, settleTurn, create, prepareWorkspace, restoreWorkspace, terminalState, recordNamingPrompt, suggestTitle, setTitle, close, reset, exportHistory, exportWorkspaceHistory };
}

export type CliAgents = ReturnType<typeof createCliAgents>;
