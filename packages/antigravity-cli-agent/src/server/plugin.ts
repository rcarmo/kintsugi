import { shellQuote } from "@kintsugi/core";

/**
 * Antigravity has no per-invocation flags for MCP servers, instructions or hooks, so a
 * plugin in the shared home provides them. It is inert in sessions Kintsugi did not
 * start: those have no session directory in their environment.
 */
export const antigravitySessionEnvironment = "AGENTS_IN_THE_CLOUD_AGY_SESSION";
const pluginDirectory = "$HOME/.gemini/config/plugins/kintsugi";

const manifest = JSON.stringify({ name: "kintsugi", version: "1.0.0", description: "Connects Antigravity sessions started by Kintsugi to their workspace." }, null, 2);

const hooks = JSON.stringify({
  "kintsugi": {
    SessionStart: [{ command: "node ./hooks.cjs session-start" }],
    PreInvocation: [{ command: "node ./hooks.cjs started" }],
    Stop: [{ command: "node ./hooks.cjs stop" }],
  },
}, null, 2);

/*
 * Antigravity names MCP tools mcp_<plugin>_<server>_<tool> and drops any longer than 64
 * characters, so the server name stays short. MCP configs do not expand variables; the
 * shell finds the bridge through the PLUGIN_ROOT that plugin MCP servers get.
 */
const mcpConfig = JSON.stringify({
  mcpServers: { workspace: { command: "sh", args: ["-c", 'exec node "$PLUGIN_ROOT/mcp-bridge.cjs"'], timeoutSeconds: 3600 } },
}, null, 2);

// Subagents run the same hooks. Only the conversation the user sees records the
// native session, receives the instructions and drives the Agent's turns.
const hooksScript = `const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const directory = process.env.${antigravitySessionEnvironment};
const event = process.argv[2];
const input = JSON.parse(fs.readFileSync(0, "utf8"));
let output = {};
if (directory && input.conversationId === input.rootConversationId) {
  if (event === "session-start") {
    if (!/^[0-9a-f-]{36}$/.test(input.conversationId)) throw new Error("Invalid Antigravity conversation ID");
    const target = path.join(directory, "antigravity", "native-session.json");
    const previous = fs.existsSync(target) ? JSON.parse(fs.readFileSync(target, "utf8")).id : undefined;
    const temporary = target + "." + process.pid;
    fs.writeFileSync(temporary, JSON.stringify({ id: input.conversationId }), { mode: 0o600 });
    fs.renameSync(temporary, target);
    // A resumed conversation already carries the instructions from its first start.
    if (previous !== input.conversationId) {
      output = { injectSteps: [{ systemMessage: { systemMessage: fs.readFileSync(path.join(directory, "antigravity", "instructions.txt"), "utf8") } }] };
    }
  } else {
    const boundary = event === "started" ? "started" : input.terminationReason === "ERROR" ? "failed" : "finished";
    execFileSync("sh", [path.join(directory, "turn-signal.sh"), boundary], { stdio: "ignore" });
  }
}
process.stdout.write(JSON.stringify(output));
`;

// Antigravity's MCP configuration cannot read a per-session bearer token, so this stdio
// server forwards each JSON-RPC message to the Agent's own Kintsugi MCP endpoint.
const mcpBridgeScript = `const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const readline = require("node:readline");
const directory = process.env.${antigravitySessionEnvironment};
const connection = directory ? JSON.parse(fs.readFileSync(path.join(directory, "antigravity", "mcp.json"), "utf8")) : undefined;
let sessionId;
let initialized;
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");

function post(message) {
  return new Promise((resolve, reject) => {
    const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer " + connection.token };
    if (sessionId) headers["mcp-session-id"] = sessionId;
    const request = http.request(connection.url, { method: "POST", headers }, (response) => {
      sessionId = response.headers["mcp-session-id"] || sessionId;
      const stream = String(response.headers["content-type"] || "").includes("text/event-stream");
      let buffer = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        buffer += chunk;
        if (!stream) return;
        let end;
        while ((end = buffer.indexOf("\\n\\n")) !== -1) {
          const data = buffer.slice(0, end).split("\\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\\n");
          buffer = buffer.slice(end + 2);
          if (data) write(JSON.parse(data));
        }
      });
      response.on("end", () => {
        const status = response.statusCode || 0;
        if (status >= 400 && "id" in message) write({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "Kintsugi MCP request failed (" + status + "): " + buffer } });
        else if (!stream && buffer.trim()) write(JSON.parse(buffer));
        resolve();
      });
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end(JSON.stringify(message));
  });
}

// Without a session, such as when someone runs agy by hand, offer no tools.
function answerAlone(message) {
  if (!("id" in message)) return;
  if (message.method === "initialize") write({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "kintsugi", version: "1.0.0" } } });
  else if (message.method === "tools/list") write({ jsonrpc: "2.0", id: message.id, result: { tools: [] } });
  else write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Kintsugi tools are only available in Agents started by Kintsugi" } });
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (!connection) return answerAlone(message);
  // Every later request needs the session the initialize response establishes.
  const sent = message.method === "initialize" ? (initialized = post(message)) : Promise.resolve(initialized).then(() => post(message));
  sent.catch((error) => {
    if ("id" in message) write({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: "Kintsugi MCP request failed: " + error.message } });
    else process.stderr.write(String(error.stack || error) + "\\n");
  });
});
`;

const pluginFiles = {
  "plugin.json": manifest,
  "hooks.json": hooks,
  "mcp_config.json": mcpConfig,
  "hooks.cjs": hooksScript,
  "mcp-bridge.cjs": mcpBridgeScript,
};

/**
 * Shell lines that install the plugin, rewritten on every launch so changes ship with
 * Kintsugi. Each file is replaced atomically because concurrently starting Agents
 * share it.
 */
export function antigravityPluginScript(): string {
  return `mkdir -p "${pluginDirectory}"
${Object.entries(pluginFiles).map(([name, content]) => `printf '%s' ${shellQuote(content)} > "${pluginDirectory}/${name}.$$"
mv -f "${pluginDirectory}/${name}.$$" "${pluginDirectory}/${name}"`).join("\n")}`;
}
