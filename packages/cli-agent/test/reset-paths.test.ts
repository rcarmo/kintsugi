import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readCliResetFile } from "../src/server/reset-paths.ts";

async function fixture<T>(run: (root: string, file: string) => Promise<T>): Promise<T> {
  const root = await mkdtemp(join(tmpdir(), "cli-reset-file-"));
  try {
    await mkdir(join(root, "metadata"), { recursive: true });
    return await run(root, join(root, "metadata", "session.json"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("reset metadata reads are bounded and ignore missing targets", async () => {
  await fixture(async (root, file) => {
    const candidate = { base: root, path: file, kind: "file" as const };
    expect(await readCliResetFile(candidate)).toBeUndefined();
    await writeFile(file, JSON.stringify({ id: "tab" }));
    expect(await readCliResetFile(candidate)).toBe('{"id":"tab"}');
    await writeFile(file, Buffer.alloc(64 * 1024 + 1));
    await expect(readCliResetFile(candidate)).rejects.toThrow("oversized reset metadata");
  });
});

test("reset metadata rejects a FIFO without waiting for a writer", async () => {
  await fixture(async (root, file) => {
    const result = Bun.spawnSync(["mkfifo", file]);
    if (result.exitCode !== 0) throw new Error("mkfifo is required for this regression");
    const outcome = await Promise.race([
      readCliResetFile({ base: root, path: file, kind: "file" }).then(
        () => ({ completed: true }),
        error => ({ completed: true, error }),
      ),
      Bun.sleep(1000).then(() => ({ completed: false })),
    ]);
    expect(outcome.completed).toBe(true);
    if (!("error" in outcome)) throw new Error("FIFO reset metadata did not fail closed");
    if (!(outcome.error instanceof Error)) throw new Error("FIFO reset metadata returned a non-Error failure");
    expect(outcome.error.message).toContain("non-regular file");
  });
});
