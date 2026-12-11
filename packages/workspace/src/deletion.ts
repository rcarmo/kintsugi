import { existsSync } from "node:fs";
import { kintsugiDataPath, dockerHostKintsugiDataPath, getKintsugiRuntimeContext, requireDocker, type KintsugiEventBus } from "@kintsugi/core";
import { workspaceDiskIdPattern } from "@kintsugi/shared/workspace-disk";

const workspaceFileDirectories = ["workspace-sockets", "workspaces"] as const;

/** Workspaces leave root-owned and read-only files behind, which this non-root process can't
 * delete. A root helper container from `image` removes them, staying on the workspace's own
 * filesystem so it never follows a mount out of it. */
export async function removeWorkspaceFiles(id: string, image: string, docker = requireDocker): Promise<void> {
  if (!workspaceDiskIdPattern.test(id)) throw new Error("Invalid workspace id for file removal");
  const runtime = getKintsugiRuntimeContext();
  const directories = workspaceFileDirectories.filter(directory => existsSync(kintsugiDataPath(runtime, directory, id)));
  if (!directories.length) return;
  await docker([
    "run", "--rm", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--cap-add=DAC_OVERRIDE", "--cap-add=FOWNER", "--security-opt=no-new-privileges", "--user", "root", "--entrypoint", "rm",
    ...directories.flatMap(directory => ["--mount", `type=bind,src=${dockerHostKintsugiDataPath(runtime, directory)},dst=/remove/${directory}`]),
    image, "--recursive", "--force", "--one-file-system", "--", ...directories.map(directory => `/remove/${directory}/${id}`),
  ]);
}

export async function removeWorkspaceResources(id: string, options: {
  containerExists: boolean;
  container: string;
  network: string;
  docker: typeof requireDocker;
  removeContainer?(): Promise<void>;
  retire(): Promise<void>;
  disconnect(): void;
  removeFiles(): Promise<void>;
  events?: KintsugiEventBus;
}): Promise<void> {
  await options.events?.emit("workspace_deleting", { workspaceId: id });
  if (options.containerExists) {
    if (options.removeContainer) await options.removeContainer();
    else await options.docker(["rm", "-f", "--volumes", options.container]);
  }
  const networks = await options.docker(["network", "ls", "--quiet", "--filter", `name=^${options.network.replaceAll(".", "\\.")}$`]);
  if (networks.stdout.trim()) await options.docker(["network", "rm", options.network]);
  await options.retire();
  options.disconnect();
  await options.removeFiles();
  await options.events?.emit("workspace_deleted", { workspaceId: id });
}
