import { randomUUID } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { createKeyedOperationQueue, getKintsugiRuntimeContext, KintsugiCoreError, readTextIfExists, writeJsonAtomic } from "@kintsugi/core";
import { agentAttachmentDraftId, removeAttachmentDraft } from "@kintsugi/prompt/server";
import { execWorkspaceShell } from "@kintsugi/workspace";
import { workspaceDurableJournalDirectory } from "./durable-storage.ts";
import { removeWorkspaceInitialPromptDrafts } from "./initial-prompt-draft.ts";

const resetSchema = Type.Object({
  version: Type.Literal(1),
  generation: Type.String(),
  pending: Type.Boolean(),
  agentIds: Type.Array(Type.String()),
});
type WorkspaceAgentReset = { version: 1; generation: string; pending: boolean; agentIds: string[] };
const initialReset: WorkspaceAgentReset = { version: 1, generation: "0", pending: false, agentIds: [] };
const serializeResetOperation = createKeyedOperationQueue();
const serializeResetRecovery = createKeyedOperationQueue();

export function serializeBuiltinWorkspaceAgentReset<T>(workspaceId: string, operation: () => Promise<T>): Promise<T> {
  return serializeResetOperation(workspaceId, operation);
}

function validateWorkspaceId(workspaceId: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(workspaceId)) throw new Error(`Invalid workspace id: ${workspaceId}`);
}

function resetPath(workspaceId: string): string {
  validateWorkspaceId(workspaceId);
  return join(getKintsugiRuntimeContext().kintsugiDataDir, "workspaces", workspaceId, "metadata", "builtin-agent-reset.json");
}

async function readReset(workspaceId: string): Promise<WorkspaceAgentReset> {
  const content = await readTextIfExists(resetPath(workspaceId));
  return content === undefined ? initialReset : Value.Parse(resetSchema, JSON.parse(content));
}

export async function builtinWorkspaceAgentGeneration(workspaceId: string): Promise<string> {
  const reset = await readReset(workspaceId);
  if (reset.pending) throw new KintsugiCoreError("agent_reset_pending", "Agent context is being reset. Reload this page before continuing.");
  return reset.generation;
}

/** Browser mutations must echo the generation rendered with their Agent view. */
export async function assertBuiltinWorkspaceAgentGeneration(workspaceId: string, generation: string): Promise<void> {
  const reset = await readReset(workspaceId);
  if (reset.pending) throw new KintsugiCoreError("agent_reset_pending", "Agent context is being reset. Reload this page before continuing.");
  if (generation !== reset.generation) throw new KintsugiCoreError("agent_context_changed", "This Agent view is out of date. Reload the page and try again.");
}

/** Persist recovery intent before deleting anything from a live journal. */
export async function beginBuiltinWorkspaceAgentReset(workspaceId: string, agentIds: readonly string[]): Promise<string> {
  const existing = await readReset(workspaceId);
  const generation = existing.pending ? existing.generation : randomUUID();
  await writeJsonAtomic(resetPath(workspaceId), { version: 1, generation, pending: true, agentIds: [...new Set([...existing.agentIds, ...agentIds])] });
  return generation;
}

export async function finishBuiltinWorkspaceAgentReset(workspaceId: string): Promise<void> {
  const reset = await readReset(workspaceId);
  if (!reset.pending) return;
  await writeJsonAtomic(resetPath(workspaceId), { ...reset, pending: false, agentIds: [] });
}

const legacyWorkspaceSession = /^(?:builtin--)?[a-z0-9][a-z0-9-]*--([A-Za-z0-9][A-Za-z0-9_.-]*)--agent-[1-9]\d*--([0-9a-f-]{36})(?:(?:\.archived)?\.jsonl|\.title)$/;

async function legacyWorkspaceShares(workspaceId: string): Promise<{ directory: string; entries: import("node:fs").Dirent[] }[]> {
  const root = join(getKintsugiRuntimeContext().kintsugiDataDir, "session-shares");
  const shares = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const result: { directory: string; entries: import("node:fs").Dirent[] }[] = [];
  for (const share of shares) {
    if (!share.isDirectory()) continue;
    const directory = join(root, share.name);
    const entries = await readdir(directory, { withFileTypes: true });
    if (entries.some(entry => entry.isFile() && legacyWorkspaceSession.exec(entry.name)?.[1] === workspaceId)
      || await Bun.file(join(directory, "subagents", workspaceId, "state.json")).exists()) result.push({ directory, entries });
  }
  return result;
}

async function legacyWorkspaceAgentIds(workspaceId: string): Promise<string[]> {
  const ids: string[] = [];
  for (const share of await legacyWorkspaceShares(workspaceId)) {
    for (const entry of share.entries) {
      if (!entry.isFile()) continue;
      const match = legacyWorkspaceSession.exec(entry.name);
      if (match?.[1] === workspaceId) ids.push(match[2]!);
    }
    const statePath = join(share.directory, "subagents", workspaceId, "state.json");
    const state = await readFile(statePath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (state !== undefined) {
      const value = Value.Parse(Type.Object({ agents: Type.Array(Type.Object({ id: Type.String() })) }, { additionalProperties: true }), JSON.parse(state));
      ids.push(...value.agents.map(agent => agent.id));
    }
  }
  return ids;
}

/** Remove only Kintsugi-owned conversation data from the workspace container, never repository or global settings. */
export async function purgeBuiltinWorkspaceContainerState(workspaceId: string): Promise<void> {
  const result = await execWorkspaceShell(workspaceId, "rm -rf -- /home/agent/.local/state/kintsugi/agent-bash /tmp/kintsugi-attachments");
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || result.stdout.trim() || "Could not remove workspace Agent data");
}

/** Delete current and legacy Builtin Agent storage without touching plans or workspace data. */
export async function deleteBuiltinWorkspaceAgentFiles(workspaceId: string, agentIds: readonly string[] = []): Promise<string[]> {
  validateWorkspaceId(workspaceId);
  const legacyIds = await legacyWorkspaceAgentIds(workspaceId);
  const allIds = [...new Set([...agentIds, ...legacyIds])];
  const directory = await workspaceDurableJournalDirectory(workspaceId);
  await rm(directory, { recursive: true, force: true });
  await removeWorkspaceInitialPromptDrafts(workspaceId);
  for (const agentId of allIds) await removeAttachmentDraft(agentAttachmentDraftId(workspaceId, agentId));
  const workspaceRoot = join(getKintsugiRuntimeContext().kintsugiDataDir, "workspaces", workspaceId);
  await rm(join(workspaceRoot, "agent-sessions"), { recursive: true, force: true });
  await rm(join(workspaceRoot, "metadata", "agents.json"), { force: true });
  await rm(join(workspaceRoot, "metadata", "agent-conversations.json"), { force: true });
  for (const share of await legacyWorkspaceShares(workspaceId)) {
    for (const entry of share.entries) {
      if (!entry.isFile()) continue;
      const match = legacyWorkspaceSession.exec(entry.name);
      if (match?.[1] === workspaceId) await rm(join(share.directory, entry.name), { force: true });
    }
    await rm(join(share.directory, "subagents", workspaceId), { recursive: true, force: true });
  }
  return allIds;
}

/** Retry a crash-interrupted reset before reopening its journal. Only one caller can replay it. */
export function recoverPendingBuiltinWorkspaceAgentReset(
  workspaceId: string,
  purge = purgeBuiltinWorkspaceContainerState,
  beforeRecovery?: () => void,
): Promise<boolean> {
  return serializeResetRecovery(workspaceId, async () => {
    const reset = await readReset(workspaceId);
    if (!reset.pending) return false;
    beforeRecovery?.();
    try {
      await purge(workspaceId);
      await deleteBuiltinWorkspaceAgentFiles(workspaceId, reset.agentIds);
      await finishBuiltinWorkspaceAgentReset(workspaceId);
      return true;
    } catch (error) {
      throw new KintsugiCoreError("agent_reset_pending", `Agent reset did not finish. Retry it from Workspace Properties. ${error instanceof Error ? error.message : String(error)}`);
    }
  });
}
