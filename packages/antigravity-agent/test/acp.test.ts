import { expect, test } from "bun:test";
import { AcpRpc, AcpRpcError, type AcpNotification } from "../src/server/acp.ts";

test("sends JSON-RPC requests, resolves results, and routes session updates", async () => {
  const sent: string[] = [];
  const notifications: AcpNotification[] = [];
  const rpc = new AcpRpc(line => sent.push(line), notification => notifications.push(notification));

  const pending = rpc.request("initialize", { protocolVersion: 1 });
  expect(JSON.parse(sent[0]!)).toEqual({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1 } });

  rpc.receive(JSON.stringify({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId: "sess-1",
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } },
    },
  }));
  rpc.receive(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }));

  expect(await pending).toEqual({ protocolVersion: 1 });
  expect(notifications).toEqual([{
    method: "session/update",
    sessionId: "sess-1",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } },
  }]);
});

test("rejects RPC errors and answers unsupported server requests cleanly", async () => {
  const sent: string[] = [];
  const notifications: AcpNotification[] = [];
  const rpc = new AcpRpc(line => sent.push(line), notification => notifications.push(notification));

  const pending = rpc.request("session/prompt", { sessionId: "sess-1", prompt: [] });
  rpc.receive(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "Quota exceeded" } }));
  await expect(pending).rejects.toThrow(AcpRpcError);

  rpc.receive(JSON.stringify({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: {} }));
  expect(JSON.parse(sent.at(-1)!)).toEqual({
    jsonrpc: "2.0",
    id: 99,
    error: { code: -32601, message: "Kintsugi does not support session/request_permission yet" },
  });
  expect(notifications).toEqual([{ method: "client/unsupportedRequest", requestMethod: "session/request_permission" }]);
});
