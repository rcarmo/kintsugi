import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpConnectionStore } from "../../src/server/mcp-connections.ts";
import { grantedNativeMcpTools } from "../../src/server/native-mcp.ts";

test("native MCP stays Workspace- and agent-scoped, and revocation invalidates previously discovered tools", async () => {
  const dir = await mkdtemp(join(tmpdir(), "native-mcp-"));
  try {
    const store = new McpConnectionStore(dir);
    await store.save({ id: "fixture", name: "fixture", url: "https://example.test/mcp", bearer: "test-only-bearer", enabled: true, workspaceId: "alpha", agentIds: ["agent_a"], allowHttp: false, timeoutSeconds: 2 });
    let connections = 0;
    let invocations = 0;
    let closes = 0;
    const options: NonNullable<Parameters<typeof grantedNativeMcpTools>[3]> = {
      store,
      async connect(config) {
        expect(config.bearer).toBe("test-only-bearer");
        connections++;
        return {
          tools: [{ name: "sample", inputSchema: { type: "object" } }],
          client: { async callTool() { invocations++; return { content: [{ type: "text", text: "sample result" }] }; } },
          async close() { closes++; },
        };
      },
    };
    const lifetime = new AbortController();
    expect(await grantedNativeMcpTools("other", "agent_a", lifetime.signal, options)).toEqual([]);
    expect(await grantedNativeMcpTools("alpha", "agent_b", lifetime.signal, options)).toEqual([]);
    expect(connections).toBe(0);
    const [tool] = await grantedNativeMcpTools("alpha", "agent_a", lifetime.signal, options);
    expect(JSON.stringify(tool)).not.toContain("test-only-bearer");
    expect((await tool!.execute("one", {})).content).toEqual([{ type: "text", text: "sample result" }]);
    const saved = store.credential("fixture")!;
    await store.save({ ...saved, enabled: false }, saved.revision);
    await expect(tool!.execute("two", {})).rejects.toThrow("grant was withdrawn");
    expect([connections, invocations, closes]).toEqual([2, 1, 2]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
