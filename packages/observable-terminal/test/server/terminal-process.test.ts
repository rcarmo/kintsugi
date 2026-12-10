import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTerminalProcesses } from "../../src/server/terminal-process.ts";
import { runLocally, startLocally } from "../support/local-terminal-processes.ts";
import { describeTerminalProcesses } from "./terminal-process-scenarios.ts";

test("a fresh terminal process reports a filesystem error when its state directory cannot be created", async () => {
  const root = await mkdtemp(join(tmpdir(), "terminal-start-failure-"));
  const run = runLocally(root);
  const processes = createTerminalProcesses({
    root,
    start: startLocally(root),
    run: ({ argv, ...options }, input) => run({ ...options, argv: [argv[0]!, argv[1]!, `mkdir() {
  if [ "$1" = -p ]; then command mkdir "$@"; return; fi
  echo "mkdir: Permission denied" >&2
  return 1
}
${argv[2]}`, ...argv.slice(3)] }, input),
  });
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const id = crypto.randomUUID();
      await expect(processes.start({ id, command: "true", cwd: root }))
        .rejects.toThrow(`Could not create terminal process ${id}: mkdir: Permission denied`);
      expect(await processes.state(id)).toEqual({ state: "missing" });
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("an incomplete terminal request is not reported as a different input", async () => {
  const root = await mkdtemp(join(tmpdir(), "terminal-start-incomplete-"));
  const id = crypto.randomUUID();
  const request = join(root, id, "request");
  const processes = createTerminalProcesses({ root, run: runLocally(root), start: startLocally(root) });
  try {
    await mkdir(join(root, id));
    await writeFile(request, "");
    await expect(processes.start({ id, command: "true", cwd: root }))
      .rejects.toThrow(`Could not create terminal process ${id}: mkdir:`);
    expect(await Bun.file(request).text()).toBe("");
  } finally { await rm(root, { recursive: true, force: true }); }
});

describeTerminalProcesses("terminal processes", async (tmuxDirectory) => ({ run: runLocally(tmuxDirectory), start: startLocally(tmuxDirectory), async close() {} }));
