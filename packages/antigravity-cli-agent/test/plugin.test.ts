import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { antigravityPluginScript, antigravitySessionEnvironment } from "../src/server/plugin.ts";

let home: string;
let plugin: string;
let session: string;
const conversationId = "11111111-2222-3333-4444-555555555555";

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "antigravity-plugin-"));
  plugin = join(home, ".gemini/config/plugins/kintsugi");
  session = join(home, "session");
  await mkdir(join(session, "antigravity"), { recursive: true });
  await writeFile(join(session, "antigravity/instructions.txt"), "Use Kintsugi tools.");
  await writeFile(join(session, "turn-signal.sh"), `printf '%s\\n' "$1" >> ${JSON.stringify(join(session, "signals"))}\n`);
  const install = Bun.spawn(["bash", "-c", antigravityPluginScript()], { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" });
  expect(await install.exited).toBe(0);
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

interface HookInput { conversationId: string; rootConversationId: string; hookEventName?: string; terminationReason?: string }

async function hook(event: string, input: HookInput, environment: Record<string, string> = { [antigravitySessionEnvironment]: session }) {
  const child = Bun.spawn(["node", "./hooks.cjs", event], { cwd: plugin, env: { PATH: process.env.PATH, ...environment }, stdin: new Blob([JSON.stringify(input)]), stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect({ code, stderr }).toEqual({ code: 0, stderr: "" });
  return JSON.parse(stdout);
}

test("the plugin installs as an Antigravity plugin with hooks and an MCP server", async () => {
  expect(JSON.parse(await readFile(join(plugin, "plugin.json"), "utf8")).name).toBe("kintsugi");
  expect(Object.keys(JSON.parse(await readFile(join(plugin, "hooks.json"), "utf8"))["kintsugi"])).toEqual(["SessionStart", "PreInvocation", "Stop"]);
  expect(Object.keys(JSON.parse(await readFile(join(plugin, "mcp_config.json"), "utf8")).mcpServers)).toEqual(["workspace"]);
});

test("a new conversation is recorded and given the instructions once, even when resumed", async () => {
  const start = { conversationId, rootConversationId: conversationId, hookEventName: "SessionStart" };
  expect(await hook("session-start", start)).toEqual({ injectSteps: [{ systemMessage: { systemMessage: "Use Kintsugi tools." } }] });
  expect(JSON.parse(await readFile(join(session, "antigravity/native-session.json"), "utf8"))).toEqual({ id: conversationId });
  expect(await hook("session-start", start)).toEqual({});
});

test("model calls and stops signal the Agent's turn boundaries", async () => {
  const input = { conversationId, rootConversationId: conversationId };
  await hook("started", input);
  await hook("stop", { ...input, terminationReason: "NO_TOOL_CALL" });
  await hook("stop", { ...input, terminationReason: "USER_CANCELED" });
  await hook("stop", { ...input, terminationReason: "ERROR" });
  expect(await readFile(join(session, "signals"), "utf8")).toBe("started\nfinished\nfinished\nfailed\n");
});

test("subagents and sessions Kintsugi did not start leave the Agent alone", async () => {
  const subagent = { conversationId: "99999999-2222-3333-4444-555555555555", rootConversationId: conversationId };
  expect(await hook("session-start", subagent)).toEqual({});
  expect(await hook("stop", subagent)).toEqual({});
  expect(await hook("session-start", { conversationId, rootConversationId: conversationId }, {})).toEqual({});
  expect(await Bun.file(join(session, "signals")).exists()).toBe(false);
  expect(await Bun.file(join(session, "antigravity/native-session.json")).exists()).toBe(false);
});

async function bridge(lines: unknown[], environment: Record<string, string>, expected: number) {
  const child = Bun.spawn(["sh", "-c", 'exec node "$PLUGIN_ROOT/mcp-bridge.cjs"'], { env: { PATH: process.env.PATH, PLUGIN_ROOT: plugin, ...environment }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  for (const line of lines) child.stdin.write(`${JSON.stringify(line)}\n`);
  await child.stdin.flush();
  const messages: unknown[] = [];
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of child.stdout) {
    buffer += decoder.decode(chunk);
    const complete = buffer.split("\n");
    buffer = complete.pop()!;
    messages.push(...complete.filter(Boolean).map((line) => JSON.parse(line)));
    if (messages.length >= expected) break;
  }
  child.kill();
  return messages;
}

test("the MCP bridge forwards to the Agent's endpoint with its own token and MCP session", async () => {
  const requests: Array<{ auth: string | null; session: string | null; method: string }> = [];
  const server = Bun.serve({ port: 0, async fetch(request) {
    const message = await request.json();
    requests.push({ auth: request.headers.get("authorization"), session: request.headers.get("mcp-session-id"), method: message.method });
    if (message.method === "initialize") {
      return new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { serverInfo: { name: "kintsugi" } } })}\n\n`, { headers: { "content-type": "text/event-stream", "mcp-session-id": "mcp-session" } });
    }
    if (!("id" in message)) return new Response(null, { status: 202 });
    if (message.method === "tools/call") return new Response("Unknown MCP session", { status: 404 });
    return Response.json({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "open_url" }] } });
  } });
  try {
    await writeFile(join(session, "antigravity/mcp.json"), JSON.stringify({ url: `http://127.0.0.1:${server.port}/mcp`, token: "agent-token" }));
    const messages = await bridge([
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "open_url" } },
    ], { [antigravitySessionEnvironment]: session }, 3);
    expect(messages).toContainEqual({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "kintsugi" } } });
    expect(messages).toContainEqual({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "open_url" }] } });
    expect(messages).toContainEqual({ jsonrpc: "2.0", id: 3, error: { code: -32603, message: "Kintsugi MCP request failed (404): Unknown MCP session" } });
    expect(requests[0]).toEqual({ auth: "Bearer agent-token", session: null, method: "initialize" });
    expect(requests.slice(1).every((request) => request.auth === "Bearer agent-token" && request.session === "mcp-session")).toBe(true);
  } finally { server.stop(true); }
});

test("outside an Agent the MCP server offers no tools", async () => {
  expect(await bridge([
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ], {}, 2)).toEqual([
    { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "kintsugi", version: "1.0.0" } } },
    { jsonrpc: "2.0", id: 2, result: { tools: [] } },
  ]);
});
