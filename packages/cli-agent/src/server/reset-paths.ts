import { isNotFoundError } from "@kintsugi/core";
import { constants } from "node:fs";
import { lstat, open, readlink, rm, type FileHandle } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep, join } from "node:path";
import { workspaceDiskRoot } from "@kintsugi/shared/workspace-disk";

export interface CliAgentResetPath {
  /** Existing trusted root from which symlink traversal is forbidden. */
  base: string;
  path: string;
  kind: "file" | "directory";
}

function inside(base: string, path: string): string {
  if (!isAbsolute(base) || !isAbsolute(path)) throw new Error(`Cannot safely reset non-absolute path: ${base} -> ${path}`);
  const relation = relative(resolve(base), resolve(path));
  if (relation === ".." || relation.startsWith(`..${sep}`) || isAbsolute(relation)) throw new Error(`Cannot safely reset path outside its root: ${path}`);
  return relation;
}

function managedHomeTarget(base: string, path: string): string | undefined {
  const parts = relative(base, path).split(sep);
  if (parts.length !== 3 || parts[0] !== "workspaces" || parts[2] !== "home-local") return undefined;
  return join(workspaceDiskRoot, parts[1]!, "home");
}

/** Resolve an exact cleanup path without following any workspace-owned symlink. */
export async function resolveCliResetPath(candidate: CliAgentResetPath): Promise<string | undefined> {
  const base = resolve(candidate.base);
  const target = resolve(candidate.path);
  const relation = inside(base, target);
  const segments = relation ? relation.split(sep) : [];
  let current = base;
  let lexical = base;
  const root = await lstat(current).catch(error => { if (isNotFoundError(error)) return undefined; throw error; });
  if (root?.isSymbolicLink()) throw new Error(`Cannot safely reset through symlinked root: ${current}`);
  if (root && !root.isDirectory()) throw new Error(`Cannot safely reset through non-directory root: ${current}`);
  for (const [index, segment] of segments.entries()) {
    lexical = resolve(lexical, segment);
    const next = resolve(current, segment);
    const entry = await lstat(next).catch(error => { if (isNotFoundError(error)) return undefined; throw error; });
    if (!entry) return undefined;
    const final = index === segments.length - 1;
    if (entry.isSymbolicLink()) {
      const managed = managedHomeTarget(base, lexical);
      if (!managed || final || await readlink(next) !== managed) throw new Error(`Cannot safely reset through symlink: ${next}`);
      const targetEntry = await lstat(managed);
      if (!targetEntry.isDirectory() || targetEntry.isSymbolicLink()) throw new Error(`Cannot safely reset through unexpected managed workspace home: ${managed}`);
      current = managed;
      continue;
    }
    if (!final && !entry.isDirectory()) throw new Error(`Cannot safely reset through non-directory path: ${next}`);
    if (final) {
      const correct = candidate.kind === "directory" ? entry.isDirectory() : entry.isFile();
      if (!correct) throw new Error(`Cannot safely reset ${candidate.kind} with unexpected type: ${next}`);
    }
    current = next;
  }
  return segments.length === 0 && !root ? undefined : current;
}

export async function resetPathExists(candidate: CliAgentResetPath): Promise<boolean> {
  return await resolveCliResetPath(candidate) !== undefined;
}

export async function validateCliResetPaths(paths: readonly CliAgentResetPath[]): Promise<void> {
  const unique = new Map(paths.map(candidate => [`${candidate.base}\0${candidate.path}\0${candidate.kind}`, candidate]));
  for (const candidate of unique.values()) await resetPathExists(candidate);
}

async function openResetParent(candidate: CliAgentResetPath): Promise<{ parent: FileHandle; name: string } | undefined> {
  const base = resolve(candidate.base);
  const target = resolve(candidate.path);
  const relation = inside(base, target);
  const segments = relation ? relation.split(sep) : [];
  if (!segments.length) throw new Error(`Cannot safely reset the trusted root itself: ${target}`);
  const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  let lexical = base;
  let parent: FileHandle;
  try { parent = await open(base, directoryFlags); } catch (error) { if (isNotFoundError(error)) return undefined; throw error; }
  try {
    for (const segment of segments.slice(0, -1)) {
      lexical = resolve(lexical, segment);
      const child = `/proc/self/fd/${parent.fd}/${segment}`;
      const entry = await lstat(child).catch(error => { if (isNotFoundError(error)) return undefined; throw error; });
      if (!entry) { await parent.close(); return undefined; }
      if (entry.isSymbolicLink()) {
        const managed = managedHomeTarget(base, lexical);
        if (!managed || await readlink(child) !== managed) throw new Error(`Cannot safely reset through symlink: ${lexical}`);
        const previous = parent;
        parent = await open(managed, directoryFlags);
        await previous.close();
      } else {
        const previous = parent;
        parent = await open(child, directoryFlags);
        await previous.close();
      }
    }
    return { parent, name: segments.at(-1)! };
  } catch (error) {
    await parent.close().catch(() => {});
    throw error;
  }
}

export async function removeCliResetPaths(paths: readonly CliAgentResetPath[]): Promise<void> {
  const unique = new Map(paths.map(candidate => [`${candidate.base}\0${candidate.path}\0${candidate.kind}`, candidate]));
  const existing = [...unique.values()].sort((left, right) => right.path.length - left.path.length);
  for (const candidate of existing) {
    const opened = await openResetParent(candidate);
    if (!opened) continue;
    try {
      const target = `/proc/self/fd/${opened.parent.fd}/${opened.name}`;
      const entry = await lstat(target).catch(error => { if (isNotFoundError(error)) return undefined; throw error; });
      if (!entry) continue;
      if (entry.isSymbolicLink()) throw new Error(`Cannot safely reset symlinked target: ${candidate.path}`);
      const correct = candidate.kind === "directory" ? entry.isDirectory() : entry.isFile();
      if (!correct) throw new Error(`Cannot safely reset ${candidate.kind} with unexpected type: ${candidate.path}`);
      await rm(target, { recursive: candidate.kind === "directory", force: true });
    } finally {
      await opened.parent.close();
    }
  }
}

const maxResetMetadataBytes = 64 * 1024;

/** Read app-owned metadata only after rejecting symlink traversal and bounding the FD read. */
export async function readCliResetFile(candidate: CliAgentResetPath): Promise<string | undefined> {
  if (candidate.kind !== "file") throw new Error("Reset metadata must be a file");
  const opened = await openResetParent(candidate);
  if (!opened) return undefined;
  try {
    const file = await open(`/proc/self/fd/${opened.parent.fd}/${opened.name}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => { if (isNotFoundError(error)) return undefined; throw error; });
    if (!file) return undefined;
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw new Error(`Cannot safely read reset metadata from a non-regular file: ${candidate.path}`);
      if (stat.size > maxResetMetadataBytes) throw new Error(`Cannot safely read oversized reset metadata: ${candidate.path}`);
      const bytes = Buffer.allocUnsafe(maxResetMetadataBytes + 1);
      let total = 0;
      while (total < bytes.length) {
        const { bytesRead } = await file.read(bytes, total, bytes.length - total, null);
        if (bytesRead === 0) break;
        total += bytesRead;
      }
      if (total > maxResetMetadataBytes) throw new Error(`Cannot safely read oversized reset metadata: ${candidate.path}`);
      return bytes.subarray(0, total).toString("utf8");
    } finally {
      await file.close();
    }
  } finally {
    await opened.parent.close();
  }
}
