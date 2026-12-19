// Run as root in a disposable mount namespace: sudo unshare --mount bun images/system/test-resources/disks.ts
import { strict as assert } from "node:assert";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GiB, MiB, MiBPerGiB } from "../../../packages/shared/src/workspace-disk.ts";
import { requiredAppResourceStateVersion } from "../../../packages/shared/src/resource-compatibility.ts";
import { workspaceDiskMiBResourceVersion } from "../../../packages/shared/src/system-version.ts";
import { createWorkspaceDisks } from "../src/workspace-disks.ts";

if (process.getuid?.() !== 0 || await readFile("/proc/self/mountinfo", "utf8") === await readFile("/proc/1/mountinfo", "utf8")) {
  throw new Error("Run in a private mount namespace as root");
}
const fixture = await mkdtemp(join(tmpdir(), "kintsugi-disk-integration-"));
const mountRoot = join(fixture, "mounts"), imageRoot = join(fixture, "images"), appRoot = join(fixture, "app");
const disk = join(mountRoot, "fixture"), checkout = join(disk, "checkout"), cache = join(disk, "docker", "cache");
async function command(args: string[]): Promise<string> {
  const child = Bun.spawn(args, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (code) throw new Error(`${args.join(" ")}: ${err}`);
  return out;
}
let containerExists = true, failResize = false;
const appData = join(fixture, "app-data");
const options = { mountRoot, imageRoot, appData,
  command: async (args: string[]) => {
    if (failResize && args[0] === "resize2fs") throw new Error("Fixture interrupted resize");
    return command(args);
  },
  containerExists: async (id: string) => id === "fixture" && containerExists,
};
const disks = createWorkspaceDisks({ ...options, defaultDiskGiB: async () => 9 });
let reader: Bun.Subprocess<"ignore", "pipe", "inherit"> | undefined;
try {
  await chmod(fixture, 0o755);
  await disks.initialize((_id, error) => { throw error; });
  assert.equal(await disks.inspect("fixture"), null);
  await assert.rejects(disks.prepare("fixture"), /Existing workspaces/);
  await assert.rejects(disks.prepare("../../fixture"), /Invalid/);
  await mkdir(appRoot);
  await mkdir(join(appData, "workspaces", "fixture", "metadata"), { recursive: true });
  // An app-like child binds the shared parent before the workspace is provisioned.
  reader = Bun.spawn(["unshare", "--mount", "--propagation", "unchanged", "sh", "-ec", `
    mount --rbind "$1" "$2"; mount --make-rslave "$2"; touch "$3/ready"
    while [ ! -e "$3/view" ]; do sleep .05; done
    stat -c %d "$2/fixture/checkout"
  `, "fixture", mountRoot, appRoot, fixture], { stdin: "ignore", stdout: "pipe", stderr: "inherit" });
  for (let i = 0; i < 100 && !await Bun.file(join(fixture, "ready")).exists(); i++) await Bun.sleep(30);
  assert.ok(await Bun.file(join(fixture, "ready")).exists());
  containerExists = false;
  const state = await disks.prepare("fixture");
  assert.equal(state.limitGiB, 9);
  assert.ok(state.availableBytes > 8 * GiB);
  await writeFile(join(fixture, "view"), "");
  assert.equal(await reader.exited, 0);
  assert.equal((await new Response(reader.stdout).text()).trim(), String((await lstat(checkout)).dev));
  await writeFile(join(checkout, "retained.txt"), "retained");
  await command(["runuser", "-u", "agent", "--", "fallocate", "-l", "6G", join(checkout, "local")]);
  await assert.rejects(command(["fallocate", "-l", "3G", cache]), /No space left/);
  await rm(cache);
  assert.ok((await disks.inspect("fixture"))!.usedBytes >= 6 * GiB);
  await assert.rejects(disks.grow("fixture", 7 * MiBPerGiB), /only grow/);
  const targetMiB = 10 * MiBPerGiB + 1;
  const targetGiB = targetMiB / MiBPerGiB;
  failResize = true;
  await assert.rejects(disks.grow("fixture", targetMiB), /Fixture interrupted resize/);
  const pending = await disks.inspect("fixture");
  assert.equal(pending?.limitGiB, 9);
  assert.equal(pending?.requestedLimitGiB, targetGiB);
  assert.equal(await requiredAppResourceStateVersion(appData), workspaceDiskMiBResourceVersion);
  failResize = false;
  // Online resize can advance by a subset of block groups before a host I/O error.
  const device = (await command(["findmnt", "-nr", "-o", "SOURCE", "--mountpoint", disk])).trim();
  await command(["resize2fs", device, "9728M"]);
  const partial = await disks.inspect("fixture");
  assert.equal(partial?.limitGiB, 9.5);
  assert.equal(partial?.requestedLimitGiB, targetGiB);
  const grown = await disks.grow("fixture", targetMiB);
  assert.equal(grown.limitGiB, targetGiB);
  assert.equal(grown.resizeStepMiB, 1);
  await assert.rejects(disks.grow("fixture", targetMiB - 1), /only grow/);
  assert.ok(grown.availableBytes > 3 * GiB);
  assert.equal(grown.requestedLimitGiB, undefined);
  const observed = await disks.inspect("fixture");
  assert.equal(observed?.limitGiB, targetGiB);
  assert.equal(observed?.unusedTailBytes, grown.unusedTailBytes);
  assert.equal(observed?.requestedLimitGiB, undefined);
  if (grown.unusedTailBytes) console.log(`ext4 leaves ${grown.unusedTailBytes / MiB} MiB unused at the requested limit.`);
  const testFile = join(checkout, "discard-me");
  // Actual writes allocate blocks on the backing filesystem; discard must punch those holes again.
  await command(["dd", "if=/dev/zero", `of=${testFile}`, "bs=1M", "count=24", "conv=fsync", "status=none"]);
  const image = join(imageRoot, "fixture.ext4");
  const imageStats = await lstat(image);
  assert.equal(imageStats.size, targetMiB * MiB);
  const allocated = imageStats.blocks;
  await rm(testFile);
  await command(["sync", "-f", checkout]);
  assert.ok((await lstat(image)).blocks < allocated - 16 * 1024 ** 2 / 512);
  await command(["fallocate", "-l", "3G", cache]);
  console.log(`Configured 9 GiB default enforced across checkout and Docker paths; exact ${targetMiB} MiB online growth; app mount propagation verified.`);

  await command(["umount", disk]);
  const restored = createWorkspaceDisks({ ...options, defaultDiskGiB: () => 1 });
  await restored.initialize((_id, error) => { throw error; });
  const rootMounts = (await readFile("/proc/self/mountinfo", "utf8")).split("\n").filter(line => line.split(" ")[4] === mountRoot);
  assert.equal(rootMounts.length, 1);
  const restoredSize = await restored.inspect("fixture");
  assert.equal(restoredSize?.limitGiB, targetGiB);
  assert.equal(restoredSize?.unusedTailBytes, grown.unusedTailBytes);
  // The earlier completion record cannot hide a failed resize to a different size.
  const nextMiB = targetMiB + 16;
  failResize = true;
  await assert.rejects(restored.grow("fixture", nextMiB), /Fixture interrupted resize/);
  assert.equal((await restored.inspect("fixture"))?.requestedLimitGiB, nextMiB / MiBPerGiB);
  failResize = false;
  const next = await restored.grow("fixture", nextMiB);
  assert.equal(next.limitGiB, nextMiB / MiBPerGiB);
  assert.equal(next.unusedTailBytes, undefined);
  assert.equal((await lstat(image)).size, nextMiB * MiB);
  console.log(`Recovered a second resize to ${nextMiB} MiB, with no unused ext4 tail.`);
  assert.equal(await readFile(join(checkout, "retained.txt"), "utf8"), "retained");
  assert.equal((await lstat(cache)).size, 3 * GiB);
  containerExists = true;
  await assert.rejects(restored.remove("fixture"), /Remove the workspace container/);
  containerExists = false;
  await restored.remove("fixture");
  assert.equal(await restored.inspect("fixture"), null);
  assert.equal(await lstat(`${image}.resize`, { throwIfNoEntry: false }), undefined);
  const orphan = join(imageRoot, "interrupted.ext4.new");
  await writeFile(orphan, "fixture unpublished image");
  await restored.remove("interrupted");
  assert.equal(await lstat(orphan, { throwIfNoEntry: false }), undefined);
  console.log("Interrupted resize, trim, remount and unpublished-image cleanup verified; removal refused with a container.");
} finally {
  if (reader && reader.exitCode === null) { reader.kill(); await reader.exited; }
  containerExists = false;
  await disks.remove("fixture");
  await command(["umount", "--recursive", mountRoot]);
  await rm(fixture, { recursive: true, force: true });
}
