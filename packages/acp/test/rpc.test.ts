import { expect, test } from "bun:test";
import { AcpRpc, AcpRpcError, initializeAcp } from "../src/rpc.ts";
import type { AcpNotification } from "../src/protocol.ts";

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

function permissionRequest(id: number | string, sessionId = "sess-1") {
  return JSON.stringify({
    jsonrpc: "2.0",
    method: "session/request_permission",
    id,
    params: {
      sessionId,
      toolCall: { toolCallId: "tool-1", title: "Read a workspace file" },
      options: [
        { optionId: "approve", name: "Allow once", kind: "allow_once" },
        { optionId: "deny", name: "Reject once", kind: "reject_once" },
      ],
    },
  });
}

test("explicit permission choices reply on the peer's IDs without blocking the prompt or updates", async () => {
  const sent: string[] = [];
  const notifications: AcpNotification[] = [];
  const decide = Promise.withResolvers<string>();
  const rpc = new AcpRpc(line => sent.push(line), note => notifications.push(note), {
    requestPermission: async (request, signal) => {
      expect(request.sessionId).toBe("sess-1");
      expect(request.toolCall.toolCallId).toBe("tool-1");
      expect(signal.aborted).toBe(false);
      return decide.promise;
    },
  });
  const prompt = rpc.request("session/prompt", { sessionId: "sess-1", prompt: [] });
  rpc.receive(permissionRequest(1)); // Both peers can have request ID 1 in flight.
  rpc.receive('{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"sess-1","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"waiting"}}}}');
  expect(sent).toHaveLength(1);
  expect(notifications).toHaveLength(1);
  decide.resolve("approve");
  await Bun.sleep(0);
  expect(JSON.parse(sent[1]!)).toEqual({ jsonrpc: "2.0", id: 1, result: { outcome: { outcome: "selected", optionId: "approve" } } });
  rpc.receive('{"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}}');
  expect(await prompt).toEqual({ stopReason: "end_turn" });
});

test("rejects malformed or ambiguous approval options and cancels unoffered choices or handler failures", async () => {
  const sent: string[] = [];
  const rpc = new AcpRpc(line => sent.push(line), () => {}, {
    requestPermission: async ({ sessionId }) => {
      if (sessionId === "failing") throw new Error("Prompt owner disconnected");
      return "not-offered";
    },
  });
  rpc.receive(permissionRequest("malformed").replace("allow_once", "always"));
  rpc.receive(permissionRequest("ambiguous").replace('"deny"', '"approve"'));
  rpc.receive(permissionRequest("unoffered"));
  rpc.receive(permissionRequest("failed", "failing"));
  await Bun.sleep(0);
  const answers = sent.map(line => JSON.parse(line));
  expect(answers.slice(0, 2).map(answer => [answer.id, answer.error.code])).toEqual([["malformed", -32602], ["ambiguous", -32602]]);
  expect(answers.slice(2).map(answer => [answer.id, answer.result.outcome])).toEqual([
    ["unoffered", { outcome: "cancelled" }], ["failed", { outcome: "cancelled" }],
  ]);
});

test("session cancellation and disconnect withdraw pending approvals without accepting stale answers", async () => {
  const sent: string[] = [];
  const decisions = new Map<string, { signal: AbortSignal; decide: ReturnType<typeof Promise.withResolvers<string>> }>();
  const rpc = new AcpRpc(line => sent.push(line), () => {}, {
    requestPermission: ({ sessionId }, signal) => {
      const decide = Promise.withResolvers<string>();
      decisions.set(sessionId, { signal, decide });
      return decide.promise;
    },
  });
  rpc.receive(permissionRequest("c1", "first"));
  rpc.receive(permissionRequest("c2", "second"));
  await Bun.sleep(0);
  rpc.notify("session/cancel", { sessionId: "first" });
  expect(decisions.get("first")?.signal.aborted).toBe(true);
  expect(decisions.get("second")?.signal.aborted).toBe(false);
  expect(JSON.parse(sent[1]!)).toEqual({ jsonrpc: "2.0", id: "c1", result: { outcome: { outcome: "cancelled" } } });
  decisions.get("first")?.decide.resolve("approve");
  rpc.fail(new Error("disconnected"));
  expect(decisions.get("second")?.signal.aborted).toBe(true);
  decisions.get("second")?.decide.resolve("approve");
  await Bun.sleep(0);
  expect(sent).toHaveLength(2);
});

test("unknown client capabilities never run and produce only one notice per method", () => {
  const sent: string[] = [];
  const notifications: AcpNotification[] = [];
  const rpc = new AcpRpc(line => sent.push(line), note => notifications.push(note));
  for (const method of ["fs/read_text_file", "fs/write_text_file", "terminal/create", "session/request_permission"]) {
    for (const id of [1, 2]) rpc.receive(JSON.stringify({ jsonrpc: "2.0", id, method, params: {} }));
  }
  expect(sent.map(line => JSON.parse(line).error.code)).toEqual(Array(8).fill(-32601));
  expect(notifications.map(note => note.method)).toEqual(Array(4).fill("client/unsupportedRequest"));
});

test("a malformed response leaves the request pending for connection failure to reject", async () => {
  const rpc = new AcpRpc(() => {}, () => {});
  const pending = rpc.request("session/prompt", {});
  expect(() => rpc.receive('{"jsonrpc":"2.0","id":1,"error":{"message":"missing error code"}}')).toThrow("Invalid ACP error response");
  rpc.fail(new Error("protocol ended"));
  await expect(pending).rejects.toThrow("protocol ended");
});

test("initialize negotiates v1 and advertises no file or terminal capabilities", async () => {
  expect(await initializeAcp({ async request(method, params) {
    expect(method).toBe("initialize");
    expect(params).toMatchObject({ protocolVersion: 1, clientCapabilities: {} });
    return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
  } })).toEqual({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  await expect(initializeAcp({ request: async () => ({ protocolVersion: 2 }) })).rejects.toThrow("Unsupported ACP protocol version: 2");
});
