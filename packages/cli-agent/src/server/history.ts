import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { getKintsugiRuntimeContext, isNotFoundError } from "@kintsugi/core";
import { publishSessionSnapshot, sessionShareDir, workspaceSessionShareKey } from "@kintsugi/agent/server/session-share";
import { resetPathExists, type CliAgentResetPath } from "./reset-paths.ts";

/** Copy only native conversation files, never config, MCP tokens or authentication files. */
export async function exportCliHistory(workspaceId: string, provider: string, tabId: string, slug: string, sources: string[]): Promise<void> {
  if (!sources.length) return;
  const destination = sessionShareDir(await workspaceSessionShareKey(workspaceId));
  for (const source of sources) {
    const nativeId = basename(source, ".jsonl").replace(/[^a-zA-Z0-9-]/g, "-");
    await publishSessionSnapshot(source, join(destination, `${provider}--${slug}--${workspaceId}--${tabId}--${nativeId}.jsonl`));
  }
}

/** Find only snapshots whose published filename names this exact provider/tab pair. */
export async function cliHistoryAgentIds(workspaceId: string, provider: string): Promise<string[]> {
  const dataDir = getKintsugiRuntimeContext().kintsugiDataDir;
  const directory = sessionShareDir(await workspaceSessionShareKey(workspaceId), dataDir);
  const parent: CliAgentResetPath = { base: dataDir, path: directory, kind: "directory" };
  if (!await resetPathExists(parent)) return [];
  const marker = `--${workspaceId}--`;
  const entries = await readdir(directory, { withFileTypes: true });
  const ids = new Set<string>();
  for (const entry of entries) {
    if (!entry.name.startsWith(`${provider}--`) || !entry.name.endsWith(".jsonl") || !entry.name.includes(marker)) continue;
    const suffix = entry.name.slice(entry.name.lastIndexOf(marker) + marker.length);
    const id = suffix.split("--", 1)[0] ?? "";
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      throw new Error(`Cannot safely attribute published CLI history: ${entry.name}`);
    }
    ids.add(id);
  }
  return [...ids];
}

export async function cliHistoryResetPaths(workspaceId: string, provider: string, tabId: string): Promise<CliAgentResetPath[]> {
  const dataDir = getKintsugiRuntimeContext().kintsugiDataDir;
  const directory = sessionShareDir(await workspaceSessionShareKey(workspaceId), dataDir);
  const parent: CliAgentResetPath = { base: dataDir, path: directory, kind: "directory" };
  if (!await resetPathExists(parent)) return [];
  const marker = `--${workspaceId}--${tabId}--`;
  const entries = await readdir(directory, { withFileTypes: true }).catch(error => { if (isNotFoundError(error)) return []; throw error; });
  const paths: CliAgentResetPath[] = [];
  for (const entry of entries) {
    if (!entry.name.startsWith(`${provider}--`) || !entry.name.includes(marker) || !entry.name.endsWith(".jsonl")) continue;
    paths.push({ base: dataDir, path: join(directory, entry.name), kind: "file" });
  }
  return paths;
}
