import { expect, test } from "bun:test";
import { openAcpClientCapabilities, workspaceAcpPath } from "../src/server/client-capabilities.ts";

const sessionId = "active";
const definition = { name: "Fixture", command: "/work/agent", args: [], fileAccess: true, terminalAccess: true };

function fixture(available: boolean) {
  let editorOpen = false;
  const commands: string[][] = [];
  const writes: string[] = [];
  const started: string[] = [];
  const released: string[] = [];
  const controller = new AbortController();
  const exited = { state: "exited" as const, exitCode: 0, aborted: false, timedOut: false, output: { ansi: "abcdef", text: "abcdef" } };
  const capabilities = openAcpClientCapabilities({
    workspaceId: "fixture", definition,
    allows: id => id === sessionId,
    terminalStarted(id) { started.push(id); }, terminalEnded() {},
  }, controller.signal, {
    async run(_workspace, start, options) {
      commands.push(start.argv);
      if (options?.stdin !== undefined) writes.push(options.stdin.toString());
      return { exitCode: available ? 0 : 1, durationMs: 1, stdout: Buffer.from("one\ntwo\n"), stderr: "" };
    },
    hasOpenEditor: () => editorOpen,
    terminalProcesses: {
      async start() {}, async state() { return exited; }, async waitForExit() { return exited; },
      async stop() {}, async release(id) { released.push(id); },
    },
  });
  return { capabilities, commands, writes, started, released, controller, openEditor() { editorOpen = true; } };
}

test("capabilities fail closed if either required helper probe fails", async () => {
  const { capabilities } = fixture(false);
  expect((await capabilities).clientCapabilities).toEqual({});
  expect((await capabilities).requests.size).toBe(0);
});

test("file capability requires the active session, normalized rooted paths and closed Files editors", async () => {
  const f = fixture(true);
  const { requests, clientCapabilities } = await f.capabilities;
  expect(clientCapabilities.fs).toEqual({ readTextFile: true, writeTextFile: true });
  const read = requests.get("fs/read_text_file")!;
  const write = requests.get("fs/write_text_file")!;
  const signal = f.controller.signal;
  expect(() => workspaceAcpPath("/work/../etc/passwd")).toThrow("under /work");
  await expect(read({ sessionId: "other", path: "/work/test" }, signal)).rejects.toThrow("active Workspace session");
  expect(await read({ sessionId, path: "/work/test", line: 2, limit: 1 }, signal)).toEqual({ content: "two" });
  await write({ sessionId, path: "/work/test", content: "value" }, signal);
  expect(f.writes).toEqual(["value"]);
  f.openEditor();
  await expect(write({ sessionId, path: "/work/test", content: "other" }, signal)).rejects.toThrow("close open Files editors");
  expect(f.writes).toEqual(["value"]);
});

test("terminals are scoped, use a literal sandbox command, truncate and release", async () => {
  const f = fixture(true);
  const { requests, release, clientCapabilities } = await f.capabilities;
  expect(clientCapabilities.terminal).toBe(true);
  const signal = f.controller.signal;
  await requests.get("terminal/create")!({ sessionId, command: "printf", args: ["%s", "$(ignored)"], outputByteLimit: 3 }, signal);
  const terminalId = f.started[0]!;
  const output = requests.get("terminal/output")!;
  await expect(output({ sessionId, terminalId: "someone else's ID" }, signal)).rejects.toThrow("not owned");
  expect(await output({ sessionId, terminalId }, signal)).toEqual({ output: "def", truncated: true, exitStatus: { exitCode: 0 } });
  expect(await requests.get("terminal/wait_for_exit")!({ sessionId, terminalId }, signal)).toEqual({ exitCode: 0 });
  await release();
  expect(f.released).toEqual([terminalId]);
  await expect(output({ sessionId, terminalId }, signal)).rejects.toThrow("not owned");
});
