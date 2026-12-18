import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import type { AcpNotification } from "../../src/protocol.ts";
import { initializeAcp } from "../../src/rpc.ts";

import { connectAcpStdio, type AcpStdioOptions } from "../../src/stdio.ts";

const peer = fileURLToPath(new URL("./peer.ts", import.meta.url));
function launch(mode: string, options: Omit<AcpStdioOptions, "label">) {
  const child = Bun.spawn([process.execPath, "--smol", peer, mode], { env: {}, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  return connectAcpStdio({
    stdout: child.stdout,
    stderr: child.stderr,
    exited: child.exited,
    write(line) { child.stdin.write(line); child.stdin.flush(); },
    closeStdin() { child.stdin.end(); },
    cancel() { cancelCount++; child.kill(); },
  }, { label: "Fixture ACP agent", ...options });
}

let cancelCount = 0;
const failures: Error[] = [];
const updates: AcpNotification[] = [];
const approval = Promise.withResolvers<string>();
const waiting = Promise.withResolvers<void>();
const first = launch("normal", {
  onNotification(note) { updates.push(note); waiting.resolve(); },
  onFailed(error) { failures.push(error); },
  async requestPermission(request) {
    assert.equal(request.sessionId, "fixture-session");
    assert.equal(request.options[0]?.optionId, "allow");
    return approval.promise;
  },
});
try {
  assert.equal((await initializeAcp(first.rpc)).agentCapabilities?.loadSession, true);
  assert.deepEqual(await first.rpc.request("session/new", { cwd: "/work", mcpServers: [] }), { sessionId: "fixture-session" });
  const prompting = first.rpc.request("session/prompt", { sessionId: "fixture-session", prompt: [{ type: "text", text: "Review a file" }] });
  await waiting.promise;
  assert.deepEqual(updates, [{ method: "session/update", sessionId: "fixture-session", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Waiting for approval" } } }]);
  approval.resolve("allow");
  assert.deepEqual(await prompting, { stopReason: "end_turn" });
} finally { await first.close(); }
assert.equal(failures.length, 0);
assert.equal(cancelCount, 0);

const restored = launch("normal", { onNotification: note => updates.push(note), onFailed: error => failures.push(error) });
try {
  assert.equal((await initializeAcp(restored.rpc)).agentCapabilities?.loadSession, true);
  assert.deepEqual(await restored.rpc.request("session/load", { sessionId: "fixture-session", cwd: "/work", mcpServers: [] }), {});
  assert.deepEqual(updates.at(-1), { method: "session/update", sessionId: "fixture-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Restored ✓" } } });
} finally { await restored.close(); }
assert.equal(failures.length, 0);
assert.equal(cancelCount, 0);

for (const [mode, error] of [["malformed", /Invalid ACP error response/], ["exits", /Fixture ACP agent exited \(23\): fixture stderr excerpt/]] as const) {
  const reported = Promise.withResolvers<Error>();
  const transport = launch(mode, { onNotification: () => {}, onFailed: reported.resolve });
  try {
    await initializeAcp(transport.rpc);
    await assert.rejects(transport.rpc.request("session/prompt", {}), error);
    assert.match((await reported.promise).message, error);
  } finally { await transport.close(); }
}
assert.equal(cancelCount, 1, "malformed replies cancel the process, normal exits do not");

const uncooperative = launch("ignores-eof", { onNotification: () => {}, onFailed: error => failures.push(error) });
await initializeAcp(uncooperative.rpc);
await Promise.all([uncooperative.close(), uncooperative.close()]);
assert.equal(cancelCount, 2, "closing a child that ignores EOF cancels it once");
assert.equal(failures.length, 0);
console.log("ACP stdio: approval round trip, reload, malformed reply, process exit/stderr and bounded close verified");
