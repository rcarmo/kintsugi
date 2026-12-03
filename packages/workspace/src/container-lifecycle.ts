import { cp, mkdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { createKeyedOperationQueue, readTextIfExists, requireDocker, writeJsonAtomic } from "@kintsugi/core";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { WorkspaceDockerContainerFile } from "./types.ts";

export const workspaceConfigurationLabel = "com.kintsugi.configuration-checkpoint";

const serialize = createKeyedOperationQueue();

export const workspaceConfigurationCheckpointSchema = Type.Object({
  // Earlier checkpoints recorded "running"; runtime state now belongs to Docker.
  phase: Type.Union([Type.Literal("configuring"), Type.Literal("configured"), Type.Literal("running")]),
  files: Type.Array(Type.Object({ source: Type.String({ minLength: 1 }), target: Type.String({ minLength: 1 }) }, { additionalProperties: false })),
}, { additionalProperties: false });

/** Configuration is committed before the first start. Recovery replays only file
 * copies, never plan preparation or repository hooks. Runtime preparation runs
 * after every start, independently of the configuration checkpoint. */
export function createWorkspaceContainerLifecycle(options: {
  directory: string;
  container: string;
  checkpointRequired: boolean;
  waitForStartup(): Promise<string>;
  beforeStart?(): Promise<void>;
  started?(): Promise<void>;
  docker?: typeof requireDocker;
}) {
  const docker = options.docker ?? requireDocker;
  const checkpointPath = join(options.directory, "checkpoint.json");
  return {
    /** Freeze sources as well as destinations: later settings edits cannot change recovery. */
    snapshot(files: WorkspaceDockerContainerFile[]): Promise<void> {
      return serialize(options.directory, async () => {
        await mkdir(options.directory, { recursive: true, mode: 0o700 });
        const saved: WorkspaceDockerContainerFile[] = [];
        for (const [index, file] of files.entries()) {
          // Preserve directory names: docker cp directory:/etc creates /etc/<basename>.
          const directory = join(options.directory, "files", String(index));
          const source = join(directory, basename(file.source));
          await mkdir(directory, { recursive: true, mode: 0o700 });
          await cp(file.source, source, { recursive: true, dereference: true, preserveTimestamps: true });
          saved.push({ source, target: file.target });
        }
        await writeJsonAtomic(checkpointPath, { phase: "configuring", files: saved }, { mode: 0o600 });
      });
    },
    ensureStarted(): Promise<string> {
      return serialize(options.directory, async () => {
        const text = await readTextIfExists(checkpointPath);
        if (text === undefined) {
          if (options.checkpointRequired) throw new Error(`Missing configuration checkpoint for ${options.container}`);
          // Existing workspaces predate checkpoints; preserve their normal start path.
          await options.beforeStart?.();
          await docker(["start", options.container]);
          await options.started?.();
          return "";
        }
        const checkpoint = parseWorkspaceConfigurationCheckpoint(text);
        if (checkpoint.phase === "configuring") {
          for (const file of checkpoint.files) await docker(["cp", file.source, `${options.container}:${file.target}`]);
          checkpoint.phase = "configured";
          await writeJsonAtomic(checkpointPath, checkpoint, { mode: 0o600 });
        }
        await options.beforeStart?.();
        await docker(["start", options.container]);
        await options.started?.();
        return options.waitForStartup();
      });
    },
  };
}

export function parseWorkspaceConfigurationCheckpoint(text: string) {
  return Value.Parse(workspaceConfigurationCheckpointSchema, JSON.parse(text));
}

/** Distinguish a legacy container from a new checkpointed one. Privilege-changing
 * replacement may only snapshot a checkpointed workspace after configuration is complete. */
export async function requireWorkspaceConfigurationCheckpoint(directory: string, required: boolean): Promise<"legacy" | "complete"> {
  const text = await readTextIfExists(join(directory, "checkpoint.json"));
  if (text === undefined) {
    if (required) throw new Error("Missing configuration checkpoint for this workspace");
    return "legacy";
  }
  let checkpoint: ReturnType<typeof parseWorkspaceConfigurationCheckpoint>;
  try { checkpoint = parseWorkspaceConfigurationCheckpoint(text); }
  catch (error) { throw new Error("Workspace configuration checkpoint is invalid", { cause: error }); }
  if (checkpoint.phase === "configuring") throw new Error("Workspace configuration is incomplete. Resume its original provisioning before enabling Docker.");
  return "complete";
}
