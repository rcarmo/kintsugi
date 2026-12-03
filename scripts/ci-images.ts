import { imageSource } from "../packages/shared/src/publishing.ts";
import { assertSystemCompatible, parseSystemVersion, systemVersion, systemVersionLabel, requiredSystemVersion, requiredSystemVersionLabel, networkPolicyVersion, networkPolicyVersionLabel, resourcePolicyVersion, resourcePolicyVersionLabel, workspaceReplacementRecoveryAppVersion, workspaceReplacementRecoveryAppVersionLabel } from "../packages/shared/src/system-version.ts";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Run } from "./release-support.ts";

const platforms = ["linux/amd64", "linux/arm64"];

async function inspectImage(run: Run, ref: string, optional = false) {
  const result = await run(["docker", "buildx", "imagetools", "inspect", ref, "--format", "{{json .Manifest}}"], { allowFailure: optional });
  if (result.code !== 0) {
    if (optional && /manifest unknown|: not found\b/i.test(result.stderr)) return undefined;
    throw new Error(`Cannot inspect ${ref}: ${result.stderr}`);
  }
  const manifest: { digest: string; manifests: { digest: string; platform: { os: string; architecture: string } }[] } = JSON.parse(result.stdout);
  digestValue(manifest.digest);
  if (!Array.isArray(manifest.manifests) || manifest.manifests.length !== 2) throw new Error(`${ref}: expected two native slices`);
  for (const platform of platforms) {
    const slices = manifest.manifests.filter(entry => `${entry.platform.os}/${entry.platform.architecture}` === platform);
    if (slices.length !== 1) throw new Error(`${ref}: missing or duplicate ${platform}`);
    digestValue(slices[0]!.digest);
  }
  return manifest;
}

export function digestValue(value: string): string {
  if (!/^sha256:[a-f0-9]{64}$/.test(value)) throw new Error("Invalid image digest");
  return value;
}

export function sliceReferences(directory: string, image: string): string[] {
  const files = readdirSync(directory).sort();
  if (files.join(",") !== "amd64,arm64") throw new Error("Expected exactly one AMD64 and one ARM64 receipt");
  return files.map(file => `${image}@${digestValue(readFileSync(join(directory, file), "utf8").trim())}`);
}

export async function verifiedImage(run: Run, ref: string, label: string, expected: string, optional = false): Promise<string | undefined> {
  const manifest = await inspectImage(run, ref, optional);
  if (!manifest) return undefined;
  const repository = ref.split("@")[0]!.replace(/:[^/:]+$/, "");
  for (const platform of platforms) {
    const slice = manifest.manifests.find(entry => `${entry.platform.os}/${entry.platform.architecture}` === platform)!;
    const result = await run(["docker", "buildx", "imagetools", "inspect", `${repository}@${slice.digest}`, "--format", "{{json .Image}}"]);
    const config = JSON.parse(result.stdout);
    if (`${config.os}/${config.architecture}` !== platform || config.config?.Labels?.[label] !== expected)
      throw new Error(`${ref}: ${platform} label ${label} does not match ${expected}`);
    if (config.config.Labels["org.opencontainers.image.source"] !== imageSource) throw new Error(`${ref}: source label does not match the publishing configuration`);
    if (label === "com.kintsugi.system.signature" && config.config.Labels[systemVersionLabel] !== String(systemVersion)) throw new Error(`${ref}: System compatibility label does not match the source`);
    if (label === "org.opencontainers.image.revision" && config.config.Labels[resourcePolicyVersionLabel] !== String(resourcePolicyVersion)) throw new Error(`${ref}: app resource-policy label does not match the source`);
    if (label === "org.opencontainers.image.revision" && config.config.Labels[networkPolicyVersionLabel] !== String(networkPolicyVersion)) throw new Error(`${ref}: app network-policy label does not match the source`);
    if (label === "org.opencontainers.image.revision" && config.config.Labels[requiredSystemVersionLabel] !== String(requiredSystemVersion)) throw new Error(`${ref}: app compatibility label does not match the source`);
    if (label === "org.opencontainers.image.revision" && config.config.Labels[workspaceReplacementRecoveryAppVersionLabel] !== String(workspaceReplacementRecoveryAppVersion)) throw new Error(`${ref}: app replacement-recovery label does not match the source`);
    if (label === "com.kintsugi.system.signature" && config.config.Labels["kintsugi.installer-config"] !== "1")
      throw new Error(`${ref}: missing installer capability`);
    if (label === "org.opencontainers.image.revision") {
      const dependencies = JSON.parse(config.config.Labels["eagerly-preload"] ?? "[]");
      if (dependencies.length !== 1 || dependencies[0] !== config.config.Labels["com.kintsugi.workspace-image.ref"])
        throw new Error(`${ref}: workspace dependency mismatch`);
      if (!/@sha256:[a-f0-9]{64}$/.test(dependencies[0])) throw new Error(`${ref}: unpinned workspace dependency`);
      await inspectImage(run, dependencies[0]);
    }
  }
  return `${repository}@${digestValue(manifest.digest)}`;
}

/** Check the candidate pair on both architectures before any mutable or version tag is written. */
export async function verifyImagePair(run: Run, appRef: string, systemRef: string): Promise<void> {
  const app = await inspectImage(run, appRef);
  const system = await inspectImage(run, systemRef);
  const requirements = new Set<number>();
  const versions = new Set<number>();
  for (const platform of platforms) {
    const image = async (ref: string, manifest: NonNullable<typeof app>) => {
      const repository = ref.split("@")[0]!.replace(/:[^/:]+$/, "");
      const slice = manifest.manifests.find(entry => `${entry.platform.os}/${entry.platform.architecture}` === platform)!;
      const result = await run(["docker", "buildx", "imagetools", "inspect", `${repository}@${slice.digest}`, "--format", "{{json .Image}}"]);
      return JSON.parse(result.stdout);
    };
    const appImage = await image(appRef, app!);
    const systemImage = await image(systemRef, system!);
    if (`${appImage.os}/${appImage.architecture}` !== platform || `${systemImage.os}/${systemImage.architecture}` !== platform) throw new Error("Compatibility image architecture mismatch");
    const required = parseSystemVersion(appImage.config?.Labels?.[requiredSystemVersionLabel]);
    const available = parseSystemVersion(systemImage.config?.Labels?.[systemVersionLabel]);
    assertSystemCompatible(available, required);
    requirements.add(required); versions.add(available);
  }
  if (requirements.size !== 1 || versions.size !== 1) throw new Error("Native slices disagree on compatibility versions");
}

export function releaseTag(value: string): string {
  if (!/^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(value)) throw new Error("Expected a release tag such as v0.0.1");
  return value;
}

export async function publishVersion(run: Run, ref: string, tag: string, checkOnly = false): Promise<void> {
  releaseTag(tag);
  const [repository, digest] = ref.split("@");
  digestValue(digest ?? "");
  const existing = await inspectImage(run, `${repository}:${tag}`, true);
  if (existing && existing.digest !== digest) throw new Error(`${repository}:${tag}: immutable release tag already points to another digest`);
  if (existing || checkOnly) return;
  await run(["docker", "buildx", "imagetools", "create", "--tag", `${repository}:${tag}`, ref]);
  const published = await inspectImage(run, `${repository}:${tag}`);
  if (published?.digest !== digest) throw new Error(`${repository}:${tag}: published digest mismatch`);
}

export async function channelMatches(run: Run, ref: string, tag = "latest"): Promise<boolean> {
  if (tag !== "latest") releaseTag(tag);
  const [repository, digest] = ref.split("@");
  digestValue(digest ?? "");
  const manifest = await inspectImage(run, `${repository}:${tag}`, true);
  return manifest?.digest === digest;
}

if (import.meta.main) {
  const run: Run = async (args, options) => {
    const process = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    const [stdout, stderr, code] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited]);
    if (code && !options?.allowFailure) throw new Error(`${args.slice(0, 4).join(" ")}: ${stderr}`);
    return { stdout, stderr, code };
  };
  const [command, ...args] = process.argv.slice(2);
  if (command === "reuse" || command === "verify") {
    if (args.length !== 3) throw new Error("Usage: ci-images.ts reuse|verify REF LABEL VALUE");
    const ref = await verifiedImage(run, args[0]!, args[1]!, args[2]!, command === "reuse");
    console.log(`exists=${Boolean(ref)}`);
    console.log(`ref=${ref ?? ""}`);
  } else if (command === "pair") {
    if (args.length !== 2) throw new Error("Usage: ci-images.ts pair APP_REF SYSTEM_REF");
    await verifyImagePair(run, args[0]!, args[1]!);
  } else if (command === "current") {
    if (args.length < 1 || args.length > 2) throw new Error("Usage: ci-images.ts current PINNED_REF [RELEASE_TAG]");
    console.log(`matches=${await channelMatches(run, args[0]!, args[1])}`);
  } else if (command === "release" || command === "release-check") {
    if (args.length !== 2) throw new Error("Usage: ci-images.ts release|release-check PINNED_REF RELEASE_TAG");
    await publishVersion(run, args[0]!, args[1]!, command === "release-check");
  } else if (command === "merge") {
    if (args.length !== 3) throw new Error("Usage: ci-images.ts merge RECEIPTS IMAGE TAG");
    await run(["docker", "buildx", "imagetools", "create", "--tag", `${args[1]}:${args[2]}`, ...sliceReferences(args[0]!, args[1]!)]);
  } else throw new Error("Unknown CI image command");
}
