import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GiB } from "../../../packages/shared/src/workspace-disk.ts";
import { createWorkspaceDisks } from "./workspace-disks.ts";

test("managed disk creation sizes a sparse image from the current installation default before formatting", async () => {
  const imageRoot = await mkdtemp(join(tmpdir(), "workspace-disk-default-"));
  try {
    const lengths: number[] = [];
    let defaultDiskGiB = 12;
    const disks = createWorkspaceDisks({
      imageRoot,
      mountRoot: join(imageRoot, "mounts"),
      defaultDiskGiB: async () => defaultDiskGiB,
      containerExists: async id => id === "legacy",
      async command(args) {
        expect(args[0]).toBe("mkfs.ext4");
        lengths.push((await stat(args.at(-1)!)).size);
        throw new Error("Synthetic format refusal"); // No formatting, mounts or loop devices are used.
      },
    });
    await expect(disks.prepare("first")).rejects.toThrow("Synthetic format refusal");
    defaultDiskGiB = 3;
    await expect(disks.prepare("second")).rejects.toThrow("Synthetic format refusal");
    await expect(disks.prepare("legacy")).rejects.toThrow("Existing workspaces are not migrated");
    expect(lengths).toEqual([12 * GiB, 3 * GiB]);
    expect(await readdir(imageRoot)).toEqual([]);
  } finally { await rm(imageRoot, { recursive: true, force: true }); }
});
