import { expect, test } from "bun:test";
import { parseWorkspaceGpuCatalogue, workspaceMaliGpu as mali, type WorkspaceGpuProfile } from "@kintsugi/shared/workspace-gpu";
import { applyWorkspaceGpuGrant, requireWorkspaceGpuProfile } from "./gpu.ts";
import type { WorkspaceDockerPlan } from "./types.ts";

const plan = (privileged = false): WorkspaceDockerPlan => ({ privileged, labels: {}, env: {}, mounts: [], extraArgs: [], initScripts: [], preloadImages: [], cleanup: [], containerFiles: [] });
const profiles: WorkspaceGpuProfile[] = [
  { id: "amd0", label: "Render GPU", devices: ["/dev/dri/renderD128", "/dev/kfd"], groups: [108] },
  { id: "mali", label: "Mali", devices: ["/dev/mali0"], groups: [], runtime: "mali-r53p0" },
  { id: "nvidia0", label: "NVIDIA", cdi: "nvidia.com/gpu=0" },
];

test("no selection grants nothing; inaccessible and privileged selections fail closed", () => {
  const current = plan();
  applyWorkspaceGpuGrant(current, undefined, profiles);
  expect(current).toEqual(plan());
  expect(() => applyWorkspaceGpuGrant(current, "unknown", profiles)).toThrow("isn’t available");
  expect(() => applyWorkspaceGpuGrant(plan(true), "mali", profiles)).toThrow("Turn off Docker support");
  expect(() => requireWorkspaceGpuProfile([], "amd0", false)).toThrow("isn’t available");
});

test("direct devices map exactly with rw, supplementary groups, and no privilege", () => {
  const current = plan();
  applyWorkspaceGpuGrant(current, "amd0", profiles);
  expect(current.extraArgs).toEqual(["--device", "/dev/dri/renderD128:/dev/dri/renderD128:rw", "--device", "/dev/kfd:/dev/kfd:rw"]);
  expect(current.mounts).toEqual([]);
  expect(current.gpuGroups).toEqual([108]);
  expect(current.labels["com.kintsugi.gpu"]).toBe("amd0");
  expect(current.privileged).toBe(false);
});

test("optional runtimes are private to the selected profile", () => {
  const maliPlan = plan();
  applyWorkspaceGpuGrant(maliPlan, "mali", profiles);
  expect(maliPlan.mounts).toEqual([
    { type: "bind", source: mali.librarySource, target: mali.libraryTarget, readonly: true },
    { type: "bind", source: mali.icdSource, target: mali.icdTarget, readonly: true },
  ]);
  const nvidia = plan();
  applyWorkspaceGpuGrant(nvidia, "nvidia0", profiles);
  expect(nvidia.extraArgs).toEqual(["--device", "nvidia.com/gpu=0"]);
  expect(nvidia.mounts).toEqual([]);
});

test("rejects malformed or ambiguous System catalogues", () => {
  const encode = (profiles: object[]) => JSON.stringify({ version: 1, profiles });
  expect(parseWorkspaceGpuCatalogue(encode(profiles))).toEqual(profiles);
  expect(() => parseWorkspaceGpuCatalogue(encode([profiles[0]!, profiles[0]!]))).toThrow();
  expect(() => parseWorkspaceGpuCatalogue(encode([{ ...profiles[0], groups: [0] }]))).toThrow();
});
