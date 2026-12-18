import { normalizeMcpInputSchema, toLlmContent } from "@earendil-works/pi-mcp";
import type { JsonObject } from "@kintsugi/core";
import { defineWorkspaceTool, type WorkspaceTool } from "@kintsugi/agent/server/workspace-tool";
import { Type } from "typebox";
import { mcpConnections, type McpConnection, type McpConnectionStore } from "./mcp-connections.ts";
import { connectMcp } from "./mcp-connect.ts";
import { mcpToolAlias } from "./mcp-client.ts";
import { mcpAgentAllowed } from "./mcp-policy.ts";

type Connection = Awaited<ReturnType<typeof connectMcp>>;
interface NativeMcpConnection {
  tools: Connection["tools"];
  client: Pick<Connection["client"], "callTool">;
  close(): Promise<void>;
}
interface NativeMcpOptions {
  store?: McpConnectionStore;
  connect?: (config: McpConnection, signal: AbortSignal) => Promise<NativeMcpConnection>;
}

/** Host-side adapter: the Workspace receives tool contracts, never upstream credentials. */
export async function grantedNativeMcpTools(workspaceId: string, agentId: string, lifetime: AbortSignal, options: NativeMcpOptions = {}): Promise<WorkspaceTool[]> {
  const store = options.store ?? await mcpConnections();
  const connect = options.connect ?? connectMcp;
  const tools: WorkspaceTool[] = [];
  const eligible = store.list().filter(entry => mcpAgentAllowed(entry, workspaceId, agentId)
    && (entry.transport !== "stdio" || entry.workspaceId === workspaceId)).slice(0, 8);
  for (const entry of eligible) {
    if (lifetime.aborted) break;
    function current() {
      const config = store.credential(entry.id);
      if (!config || config.revision !== entry.revision || !mcpAgentAllowed(config, workspaceId, agentId)) throw new Error("This MCP grant changed. Reconnect the ACP agent.");
      return config;
    }
    try {
      const config = current();
      const discovery = await connect(config, AbortSignal.any([lifetime, AbortSignal.timeout(Math.min(5, config.timeoutSeconds) * 1000)]));
      try {
        current();
        for (const tool of discovery.tools.slice(0, 40)) {
          tools.push(defineWorkspaceTool({
            name: mcpToolAlias(config, "tool", tool.name), label: `${config.name}: ${tool.name}`, description: tool.description ?? tool.name,
            parameters: Type.Unsafe<JsonObject>(normalizeMcpInputSchema(tool.inputSchema)),
            async execute(_id, args, requestSignal) {
              const abort = new AbortController();
              const signal = AbortSignal.any([lifetime, abort.signal, AbortSignal.timeout(config.timeoutSeconds * 1000), ...(requestSignal ? [requestSignal] : [])]);
              const stop = store.watch(async () => { try { current(); } catch { abort.abort(); } });
              try {
                signal.throwIfAborted();
                const connection = await connect(current(), signal);
                try {
                  current();
                  signal.throwIfAborted();
                  const result = await connection.client.callTool(tool.name, args, { signal });
                  if (result.isError) throw new Error("The external MCP tool reported an error");
                  return { content: toLlmContent(result), details: {} };
                } finally { await connection.close(); }
              } catch {
                throw new Error("External MCP tool failed or its grant was withdrawn");
              } finally { stop(); }
            },
          }));
        }
      } finally { await discovery.close(); }
    } catch {
      // A server failure must not block other Workspace tools. Don't log upstream credentials or error bodies.
      if (!lifetime.aborted) console.warn("Could not discover ACP MCP tools", entry.id);
    }
  }
  return tools;
}
