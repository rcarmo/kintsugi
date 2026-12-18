import { expect, test } from "bun:test";
import { connectAcpStdio } from "@kintsugi/acp/stdio";
import { createKintsugiEventBus } from "@kintsugi/core";
import { fileURLToPath } from "node:url";
import { GenericAcpRuntime, type GenericAcpRecord } from "../src/server/runtime.ts";

const executable = fileURLToPath(new URL("./fixtures/agent.ts", import.meta.url));
function fixture(mode: string, sessionId?: string) {
  let saved: string | undefined;
  let launches = 0;
  const events = createKintsugiEventBus();
  const attention = Promise.withResolvers<string>();
  const completed = Promise.withResolvers<string>();
  events.on("workspace_agent_attention_requested", event => { attention.resolve(event.agentId); });
  events.on("workspace_agent_turn_finished", event => { completed.resolve(event.agentId); });
  const record: GenericAcpRecord = {
    id: "agent-one", title: "Fixture", definition: { name: "Fixture", command: "/work/agent", args: ["--acp", "two words"], persistentApprovals: mode === "auth" }, sessionId,
  };
  const runtime = new GenericAcpRuntime({
    workspaceId: "fixture", record, events, regions: () => [], save() { saved = record.sessionId; },
    async launch(options) {
      expect(options.argv).toEqual(["/work/agent", "--acp", "two words"]);
      expect(options.workspaceId).toBe("fixture");
      launches++;
      const child = Bun.spawn([process.execPath, "--smol", executable, mode], { env: {}, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      return connectAcpStdio({
        stdout: child.stdout, stderr: child.stderr, exited: child.exited,
        write(line) { child.stdin.write(line); child.stdin.flush(); },
        closeStdin() { child.stdin.end(); },
        cancel() { child.kill(); },
      }, options);
    },
  });
  return { runtime, attention: attention.promise, completed: completed.promise, saved: () => saved, launches: () => launches };
}
const textInput = { text: "Read the file", images: [], attachmentNotes: [] };

test("a configured ACP runtime prompts, exposes only temporary decisions, and restores a saved session", async () => {
  const first = fixture("normal");
  try {
    await first.runtime.send(textInput, "req");
    expect(await first.attention).toBe("agent-one");
    expect(first.runtime.approvals.views).toHaveLength(1);
    const [approval] = first.runtime.approvals.views;
    expect(approval!.options.map(option => option.optionId)).toEqual(["allow", "deny"]);
    expect(first.runtime.approvals.decide(approval!.id, "always")).toBe(false);
    expect(first.runtime.approvals.decide(approval!.id, "allow")).toBe(true);
    expect(first.runtime.approvals.decide(approval!.id, "allow")).toBe(false);
    expect(await first.completed).toBe("agent-one");
    expect(first.runtime.transcript.items.find(item => item.type === "tool")?.tool.resultText).toBe("Approved value");
    expect(first.runtime.transcript.items.at(-1)).toMatchObject({ type: "text", text: "Approved ✓", live: false });
    expect(first.runtime.isBusy).toBe(false);
    await first.runtime.send(textInput, "req");
    expect(first.launches()).toBe(1);
    expect(first.saved()).toBe("fixture-session");
  } finally { await first.runtime.close(); }

  const resumed = fixture("normal", first.saved());
  try {
    await resumed.runtime.reconnect();
    expect(resumed.runtime.transcript.items.map(item => item.type)).toEqual(["user", "text"]);
    expect(resumed.runtime.transcript.items.at(-1)).toMatchObject({ text: "Previous reply ✓", live: false });
    expect(resumed.runtime.approvals.views).toHaveLength(0);
  } finally { await resumed.runtime.close(); }
});

test("a concurrent turn is rejected and Stop cancels a stale approval", async () => {
  const { runtime, attention, completed } = fixture("normal");
  try {
    await runtime.send(textInput, "req");
    await attention;
    const id = runtime.approvals.views[0]!.id;
    await expect(runtime.send(textInput, "other")).rejects.toThrow("Wait for the current ACP operation");
    await runtime.stop();
    expect(runtime.approvals.decide(id, "allow")).toBe(false);
    await completed;
    expect(runtime.transcript.items.at(-1)).toMatchObject({ text: "Did not read the file" });
  } finally { await runtime.close(); }
});

test("unadvertised restore fails instead of silently starting another session", async () => {
  const { runtime, launches } = fixture("no-load", "fixture-session");
  try {
    expect(launches()).toBe(0);
    await expect(runtime.reconnect()).rejects.toThrow("cannot restore its previous session");
    expect(runtime.record.sessionId).toBe("fixture-session");
  } finally { await runtime.close(); }
});

test("a peer cannot tie up the host with an oversized unterminated frame", async () => {
  const { runtime, completed } = fixture("oversize");
  try {
    await runtime.send(textInput, "req");
    await completed;
    expect(runtime.failure?.message).toContain("frame size limit");
    expect(runtime.isBusy).toBe(false);
  } finally { await runtime.close(); }
});

test("ACP login, advertised configuration, content, usage and explicit persistent decisions interoperate", async () => {
  const { runtime, attention, completed } = fixture("auth");
  try {
    await expect(runtime.reconnect()).rejects.toThrow("Sign in first");
    expect(runtime.authMethods.map(method => method.id)).toEqual(["oauth"]);
    await expect(runtime.authenticate("terminal")).rejects.toThrow("advertised ACP sign-in method");
    await runtime.authenticate("oauth");
    expect(runtime.authUrl).toBe("https://example.test/authorize");
    await runtime.changeOption("config", "effort", "deep");
    expect(runtime.configuration.selections.find(option => option.id === "effort")?.current).toBe("deep");
    await runtime.send({ text: "Review", images: [{ mimeType: "image/png", data: "AAAA" }], attachmentNotes: ["[Attached file copied into the workspace at /tmp/kintsugi-attachments/report.txt]"] }, "req");
    await attention;
    const [approval] = runtime.approvals.views;
    expect(approval!.options.map(option => option.optionId)).toEqual(["allow", "always", "deny"]);
    expect(runtime.approvals.decide(approval!.id, "always")).toBe(true);
    await completed;
    expect(runtime.record.usage).toEqual({ input: 10, output: 4, total: 14 });
    expect(runtime.configuration.steps).toEqual([{ title: "Check the fixture", status: "done" }]);
    expect(runtime.state.notices.join("\n")).toContain("fs/read_text_file");
    expect(runtime.state.notices.join("\n")).toContain("terminal/create");
  } finally { await runtime.close(); }
});
