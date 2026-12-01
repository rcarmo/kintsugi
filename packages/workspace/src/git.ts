import { execWorkspaceCommandBuffer } from "./index.ts";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { createWorkspaceRepository, RepositoryBoundaryError, validateWorkspaceRepositoryPath, type Repository } from "./git-repository.ts";
import { workspaceRoot } from "./index.ts";

export { parseGitStatus, parseGitNumstat } from "./git-output.ts";
export type { GitStatusEntry, GitNumstat } from "./git-output.ts";
export { git, repositoryPaths, readRepositoryBlob, validateWorkspaceRepositoryPath } from "./git-repository.ts";
export { RepositoryBoundaryError } from "./git-repository.ts";
export type { Repository, RepositoryContent, WorkingFileRevision } from "./git-repository.ts";

/** Repository operations execute only inside the workspace, as its regular user.
 * Reuse an instance and issue independent operations together to share one exec.
 */
export function workspaceRepository(workspaceId: string, relativePath = ""): Repository {
  return createWorkspaceRepository(workspaceId, relativePath, execWorkspaceCommandBuffer);
}


const discoveredPath = Type.String({ maxLength: 4096 });
export function parseWorkspaceRepositoryPaths(output: Buffer): string[] {
  const paths = output.toString("utf8").split("\0").filter(Boolean).map(value => {
    const relative = value.startsWith("./") ? value.slice(2) : value;
    if (relative === ".git") return "";
    if (!relative.endsWith("/.git")) throw new Error("Git discovery returned an unexpected path");
    const path = relative.slice(0, -5);
    try { validateWorkspaceRepositoryPath(path); }
    catch { throw new Error("Git discovery returned an unsafe path"); }
    return path;
  });
  const valid = [...new Set(paths)];
  for (const path of valid) Value.Parse(discoveredPath, path);
  if (valid.length > 256) throw new Error("Git discovery found too many repositories");
  return valid.sort((a, b) => a === "" ? -1 : b === "" ? 1 : a.localeCompare(b));
}

/** Bounded discovery of root and nested Git worktrees, including uninitialised submodules and independent checkouts. */
export async function discoverWorkspaceRepositories(workspaceId: string): Promise<string[]> {
  const result = await execWorkspaceCommandBuffer(workspaceId, [
    "find", ".", "-mindepth", "1", "-maxdepth", "12",
    "(", "-type", "d", "(", "-name", "node_modules", "-o", "-name", ".cache", "-o", "-name", ".bun", ")", "-prune", ")",
    "-o", "(", "-name", ".git", "(", "-type", "d", "-o", "-type", "f", ")", "-print0", "-prune", ")",
  ], { workdir: workspaceRoot, user: "agent", maxOutputBytes: 256 * 1024 });
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Could not discover Git repositories");
  const candidates = ["", ...parseWorkspaceRepositoryPaths(result.stdout)];
  const checked: Array<string | undefined> = new Array(candidates.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(4, candidates.length) }, async () => {
    while (cursor < candidates.length) {
      const position = cursor++, path = candidates[position]!;
      try {
        const top = await workspaceRepository(workspaceId, path).gitResult(["rev-parse", "--show-toplevel"]);
        const expected = path ? `${workspaceRoot}/${path}\n` : `${workspaceRoot}\n`;
        if (top.exitCode === 0 && top.stdout.toString("utf8") === expected) checked[position] = path;
      } catch (error) {
        if (!(error instanceof RepositoryBoundaryError)) throw error;
      }
    }
  }));
  return [...new Set(checked.filter((path): path is string => path !== undefined))];
}
