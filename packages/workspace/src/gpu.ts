import { workspaceGpuCdiLabel, workspaceGpuLabel } from "@kintsugi/shared/workspace-devices";
import { KintsugiCoreError, readTextIfExists } from "@kintsugi/core";
import { parseWorkspaceGpuCatalogue, workspaceGpuCatalogue, workspaceMaliGpu as mali, type WorkspaceGpuProfile } from "@kintsugi/shared/workspace-gpu";
import type { WorkspaceDockerPlan } from "./types.ts";

export async function workspaceGpuProfiles(): Promise<WorkspaceGpuProfile[]> {
  const text = await readTextIfExists(workspaceGpuCatalogue);
  return text === undefined ? [] : parseWorkspaceGpuCatalogue(text);
}

export function requireWorkspaceGpuProfile(profiles: WorkspaceGpuProfile[], id: string, privileged: boolean): WorkspaceGpuProfile {
  if (privileged) throw new KintsugiCoreError("workspace_gpu_conflict", "Turn off Docker support for this template to use a limited GPU grant.");
  const profile = profiles.find(profile => profile.id === id);
  if (!profile) throw new KintsugiCoreError("workspace_gpu_unavailable", "This GPU profile isn’t available on this host.");
  return profile;
}

export function applyWorkspaceGpuGrant(plan: WorkspaceDockerPlan, id: string | undefined, profiles: WorkspaceGpuProfile[]): void {
  if (id === undefined) return;
  const profile = requireWorkspaceGpuProfile(profiles, id, plan.privileged === true);
  if ("cdi" in profile) {
    plan.extraArgs.push("--device", profile.cdi);
    plan.labels[workspaceGpuCdiLabel] = profile.cdi;
  } else {
    for (const path of profile.devices) plan.extraArgs.push("--device", `${path}:${path}:rw`);
    plan.gpuGroups = profile.groups;
    if (profile.runtime === "mali-r53p0") plan.mounts.push(
      { type: "bind", source: mali.librarySource, target: mali.libraryTarget, readonly: true },
      { type: "bind", source: mali.icdSource, target: mali.icdTarget, readonly: true },
    );
  }
  plan.labels[workspaceGpuLabel] = profile.id;
}

const gpuMembershipFile = "/etc/kintsugi/gpu-memberships";

/** Put device groups in the agent's account before systemd starts tmux (Docker --group-add only affects PID 1). */
export function workspaceGpuGroupsScript(groups: number[], replace = false, clearLegacyGroups = false): string {
  const remove = replace ? `if [ -f ${gpuMembershipFile} ]; then
  while IFS= read -r gpu_group; do
    if getent group "$gpu_group" | grep -Eq '(^|[,:])agent(,|$)'; then gpasswd -d agent "$gpu_group"; fi
  done < ${gpuMembershipFile}
  rm -f ${gpuMembershipFile}
fi` : "";
  // Legacy profiles did not record pre-existing render/video memberships.
  // Only the generated kintsugi-gpu-* names can be retired unambiguously.
  const legacy = clearLegacyGroups ? `getent group | awk -F: '$1 == "kintsugi-gpu-" $3 { print $1 }' | while IFS= read -r gpu_group; do
  if getent group "$gpu_group" | grep -Eq '(^|[,:])agent(,|$)'; then gpasswd -d agent "$gpu_group"; fi
done` : "";
  const add = groups.map(gid => `case " $(id -G agent) " in
  *" ${gid} "*) ;;
  *)
    gpu_group=$(getent group ${gid} | cut -d: -f1)
    case "$gpu_group" in
      '') gpu_group=kintsugi-gpu-${gid}; groupadd -g ${gid} "$gpu_group" ;;
      render|video|kintsugi-gpu-${gid}) ;;
      *) echo 'GPU device group ${gid} conflicts with an existing workspace group. Use a CDI profile with explicit device permissions.' >&2; exit 1 ;;
    esac
    install -d /etc/kintsugi
    printf '%s\\n' "$gpu_group" >> ${gpuMembershipFile}
    usermod -aG "$gpu_group" agent ;;
esac`);
  return [remove, legacy, ...add].filter(Boolean).join("\n");
}
