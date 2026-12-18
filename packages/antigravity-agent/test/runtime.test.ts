import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("applies launch model and thinking level on new sessions and saves preferences on configure", async () => {
  const directory = await mkdtemp(join(tmpdir(), "antigravity-runtime-"));
  try {
    const child = Bun.spawn([process.execPath, "-e", `
      import { expect, mock } from "bun:test";
      let currentModel = "gemini-4-neon";
      let currentThinking = "high";
      let protocolVersion = 1;
      let closes = 0;
      const rpcCalls = [];
      const preferences = [];
      const configOptions = () => [
        {
          id: "model", name: "Model", type: "select", currentValue: currentModel,
          options: [
            { value: "gemini-4-neon", name: "Gemini 4 Neon" },
            { value: "claude-opus-5-5", name: "Claude Opus 5.5" },
          ],
        },
        {
          id: "thought_level", name: "Thinking Level", type: "select", currentValue: currentThinking,
          options: currentModel === "gemini-4-neon"
            ? [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }, { value: "xhigh", name: "Extra" }]
            : [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }],
        },
      ];
      mock.module(${JSON.stringify(join(import.meta.dir, "../src/server/setup.ts"))}, () => ({
        agentTypeId: "antigravity",
        label: "Antigravity",
        prepareAntigravity: async () => ({ mcp: { url: "http://127.0.0.1:2988/mcp", token: "tok" }, instructions: "inst" }),
        settings: {
          prepare: async (parameters = {}) => ({ model: parameters.model || undefined, thinkingLevel: parameters.thinkingLevel || undefined }),
          renderFooter: async () => "",
        },
      }));
      mock.module(${JSON.stringify(join(import.meta.dir, "../src/server/transport.ts"))}, () => ({
        openAntigravityTransport: async () => ({
          rpc: {
            async request(method, params) {
              rpcCalls.push({ method, params });
              if (method === "initialize") return { protocolVersion };
              if (method === "session/new") {
                currentModel = "gemini-4-neon";
                currentThinking = "high";
                return { sessionId: "sess-" + rpcCalls.length, configOptions: configOptions() };
              }
              if (method === "session/set_config_option") {
                if (params.configId === "model") {
                  currentModel = params.value;
                  currentThinking = "high";
                }
                if (params.configId === "thought_level") currentThinking = params.value;
                return { configOptions: configOptions() };
              }
              throw new Error("Unexpected RPC: " + method);
            },
            notify() {},
          },
          async close() { closes++; },
        }),
      }));
      const rendering = await import(${JSON.stringify(join(import.meta.dir, "../src/server/render.ts"))});
      mock.module(${JSON.stringify(join(import.meta.dir, "../src/server/render.ts"))}, () => ({ ...rendering, liveRegions: () => [] }));
      mock.module("@kintsugi/agent/server/prompt-templates", () => ({ listPromptOnlyTemplates: async () => [] }));
      const llm = await import("@kintsugi/llm/server");
      mock.module("@kintsugi/llm/server", () => ({ ...llm, setAgentModelPreference: async (...args) => preferences.push(args) }));
      const events = { on() {}, async emit() {} };
      const { AntigravityRuntime, createAntigravityAgents } = await import(${JSON.stringify(join(import.meta.dir, "../src/server/runtime.ts"))});
      const agents = createAntigravityAgents(() => events);

      const agentId = await agents.create("ws-1", { model: "antigravity::claude-opus-5-5", thinkingLevel: "medium" });
      const runtime = await agents.ready("ws-1", agentId);
      expect(runtime.record.model).toBe("antigravity::claude-opus-5-5");
      expect(runtime.record.thinkingLevel).toBe("medium");
      expect(rpcCalls.filter(call => call.method === "session/set_config_option").map(call => [call.params.configId, call.params.value])).toEqual([
        ["model", "claude-opus-5-5"],
        ["thought_level", "medium"],
      ]);

      await runtime.configure({ model: "antigravity::gemini-4-neon", thinkingLevel: "xhigh" });
      expect(runtime.record.model).toBe("antigravity::gemini-4-neon");
      expect(runtime.record.thinkingLevel).toBe("xhigh");
      expect(preferences).toEqual([["antigravity", { provider: "antigravity", id: "gemini-4-neon" }, "xhigh"]]);

      rpcCalls.length = 0;
      await runtime.newConversation();
      expect(runtime.record.model).toBe("antigravity::gemini-4-neon");
      expect(runtime.record.thinkingLevel).toBe("xhigh");
      expect(rpcCalls.filter(call => call.method === "session/set_config_option").map(call => [call.params.configId, call.params.value])).toEqual([
        ["thought_level", "xhigh"],
      ]);

      await agents.disposeAll();
      const previousCloses = closes;
      protocolVersion = 2;
      rpcCalls.length = 0;
      await expect(AntigravityRuntime.open("ws-1", runtime.record, () => {}, events)).rejects.toThrow("Unsupported ACP protocol version: 2");
      expect(rpcCalls.map(call => call.method)).toEqual(["initialize"]);
      expect(closes).toBe(previousCloses + 1);
    `], { cwd: join(import.meta.dir, ".."), env: { ...process.env, KINTSUGI_DATA_DIR: directory }, stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("supports mid-turn steering, follow-up queueing, promotion, cancellation, and stranded resume", async () => {
  const directory = await mkdtemp(join(tmpdir(), "antigravity-steer-"));
  try {
    const child = Bun.spawn([process.execPath, "-e", `
      import { expect, mock } from "bun:test";
      const prompts = [];
      const cancels = [];
      const finishedEvents = [];
      const flush = () => new Promise(resolve => setTimeout(resolve, 0));
      mock.module(${JSON.stringify(join(import.meta.dir, "../src/server/setup.ts"))}, () => ({
        agentTypeId: "antigravity",
        label: "Antigravity",
        prepareAntigravity: async () => ({ mcp: { url: "http://127.0.0.1:2988/mcp", token: "tok" }, instructions: "inst" }),
        settings: {
          prepare: async (parameters = {}) => ({ model: parameters.model || undefined, thinkingLevel: parameters.thinkingLevel || undefined }),
          renderFooter: async () => "",
        },
      }));
      mock.module(${JSON.stringify(join(import.meta.dir, "../src/server/transport.ts"))}, () => ({
        openAntigravityTransport: async () => ({
          rpc: {
            request(method, params) {
              if (method === "initialize") return Promise.resolve({ protocolVersion: 1 });
              if (method === "session/new") return Promise.resolve({ sessionId: "sess-1", configOptions: [] });
              if (method === "session/prompt") {
                let resolvePrompt;
                let rejectPrompt;
                const promise = new Promise((resolve, reject) => {
                  resolvePrompt = resolve;
                  rejectPrompt = reject;
                });
                prompts.push({ text: params.prompt[0]?.text, resolve: resolvePrompt, reject: rejectPrompt });
                return promise;
              }
              throw new Error("Unexpected RPC: " + method);
            },
            notify(method, params) {
              if (method === "session/cancel") {
                cancels.push(params.sessionId);
                for (const prompt of prompts) prompt.resolve({ stopReason: "cancelled" });
              }
            },
          },
          async close() {},
        }),
      }));
      const rendering = await import(${JSON.stringify(join(import.meta.dir, "../src/server/render.ts"))});
      mock.module(${JSON.stringify(join(import.meta.dir, "../src/server/render.ts"))}, () => ({ ...rendering, liveRegions: () => [] }));
      mock.module("@kintsugi/agent/server/prompt-templates", () => ({ listPromptOnlyTemplates: async () => [] }));
      const events = {
        on() {},
        async emit(name, payload) {
          if (name === "workspace_agent_turn_finished") finishedEvents.push(payload);
        },
      };
      const { createAntigravityAgents } = await import(${JSON.stringify(join(import.meta.dir, "../src/server/runtime.ts"))});
      const agents = createAntigravityAgents(() => events);

      const agentId = await agents.create("ws-1");
      const runtime = await agents.ready("ws-1", agentId);
      const input = text => ({ text, images: [], attachmentNotes: [] });

      // Start first turn, then queue two follow-ups and cancel the second.
      await runtime.send(input("first"), "req-1", { mode: "send" });
      expect(runtime.isBusy).toBe(true);
      expect(prompts.map(p => p.text)).toEqual(["first"]);

      const q1 = await runtime.send(input("follow-1"), "req-2", { mode: "followUp" });
      const q2 = await runtime.send(input("follow-2"), "req-3", { mode: "followUp" });
      expect(q1).toEqual({ submissionId: "req-2" });
      expect(q2).toEqual({ submissionId: "req-3" });
      // Idempotent retry while queued returns the same submissionId.
      expect(await runtime.send(input("follow-1"), "req-2", { mode: "followUp" })).toEqual({ submissionId: "req-2" });
      expect(prompts.map(p => p.text)).toEqual(["first"]);
      expect(runtime.state.queuedInputs.map(item => item.id)).toEqual(["req-2", "req-3"]);

      expect(await runtime.cancelQueuedInput("req-3")).toBe(true);
      expect(await runtime.cancelQueuedInput("missing")).toBe(false);
      expect(runtime.state.queuedInputs.map(item => item.id)).toEqual(["req-2"]);

      // Promote follow-1 to steer while first is still running.
      expect(await runtime.steerQueuedInput("req-2")).toBe(true);
      expect(runtime.state.queuedInputs).toEqual([]);
      expect(prompts.map(p => p.text)).toEqual(["first", "follow-1"]);
      expect(runtime.state.turns[0].steered).toBe(true);

      // Superseded first prompt resolves; agent must stay busy until steer finishes.
      prompts[0].resolve({ stopReason: "end_turn" });
      await flush();
      expect(runtime.isBusy).toBe(true);
      expect(finishedEvents).toHaveLength(0);

      // Queue another follow-up; it should auto-dispatch on normal end_turn.
      await runtime.send(input("follow-3"), "req-4", { mode: "followUp" });
      prompts[1].resolve({ stopReason: "end_turn" });
      await flush();
      expect(runtime.isBusy).toBe(true);
      expect(prompts.map(p => p.text)).toEqual(["first", "follow-1", "follow-3"]);
      expect(runtime.state.queuedInputs).toEqual([]);
      expect(finishedEvents).toHaveLength(0);

      // Queue two more, then stop(): remaining follow-ups stay stranded.
      await runtime.send(input("stranded-1"), "req-5", { mode: "followUp" });
      await runtime.send(input("stranded-2"), "req-6", { mode: "followUp" });
      await runtime.stop();
      await flush();
      expect(cancels).toEqual(["sess-1"]);
      expect(runtime.isBusy).toBe(false);
      expect(runtime.state.queuedInputs.map(item => item.id)).toEqual(["req-5", "req-6"]);

      // Steering a stranded item resumes the queue from the front in written order.
      expect(await runtime.steerQueuedInput("req-6")).toBe(true);
      expect(runtime.isBusy).toBe(true);
      expect(prompts.at(-1).text).toBe("stranded-1");
      expect(runtime.state.queuedInputs.map(item => item.id)).toEqual(["req-6"]);

      prompts.at(-1).resolve({ stopReason: "end_turn" });
      await flush();
      expect(prompts.at(-1).text).toBe("stranded-2");
      expect(runtime.state.queuedInputs).toEqual([]);

      prompts.at(-1).resolve({ stopReason: "end_turn" });
      await flush();
      expect(runtime.isBusy).toBe(false);

      await agents.disposeAll();
    `], { cwd: join(import.meta.dir, ".."), env: { ...process.env, KINTSUGI_DATA_DIR: directory }, stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("captures and serves images read via read_file", async () => {
  const directory = await mkdtemp(join(tmpdir(), "antigravity-image-"));
  try {
    const child = Bun.spawn([process.execPath, "-e", `
      import { expect, mock } from "bun:test";
      const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
      const pngBytes = Buffer.from(pngBase64, "base64");
      let notify;
      const readRequests = [];
      mock.module(${JSON.stringify(join(import.meta.dir, "../src/server/setup.ts"))}, () => ({
        agentTypeId: "antigravity",
        label: "Antigravity",
        prepareAntigravity: async () => ({ mcp: { url: "http://127.0.0.1:2988/mcp", token: "tok" }, instructions: "inst" }),
        settings: {
          prepare: async (parameters = {}) => ({ model: parameters.model || undefined, thinkingLevel: parameters.thinkingLevel || undefined }),
          renderFooter: async () => "",
        },
      }));
      mock.module(${JSON.stringify(join(import.meta.dir, "../src/server/transport.ts"))}, () => ({
        openAntigravityTransport: async (_workspaceId, _agentId, onNotification) => {
          notify = onNotification;
          return {
            rpc: {
              async request(method) {
                if (method === "initialize") return { protocolVersion: 1 };
                if (method === "session/new") return { sessionId: "sess-img", configOptions: [] };
                throw new Error("Unexpected RPC: " + method);
              },
              notify() {},
            },
            async close() {},
          };
        },
      }));
      const workspace = await import("@kintsugi/workspace");
      mock.module("@kintsugi/workspace", () => ({
        ...workspace,
        readFileInWorkspace: async (workspaceId, file) => {
          readRequests.push({ workspaceId, file });
          return pngBytes;
        },
      }));
      const rendering = await import(${JSON.stringify(join(import.meta.dir, "../src/server/render.ts"))});
      mock.module(${JSON.stringify(join(import.meta.dir, "../src/server/render.ts"))}, () => ({ ...rendering, liveRegions: () => [] }));
      mock.module("@kintsugi/agent/server/prompt-templates", () => ({ listPromptOnlyTemplates: async () => [] }));
      const events = { on() {}, async emit() {} };
      const { createAntigravityAgents } = await import(${JSON.stringify(join(import.meta.dir, "../src/server/runtime.ts"))});
      const { antigravityRoutes } = await import(${JSON.stringify(join(import.meta.dir, "../src/server/routes.ts"))});
      const agents = createAntigravityAgents(() => events);
      const route = antigravityRoutes(agents);

      const agentId = await agents.create("ws-1");
      const runtime = await agents.ready("ws-1", agentId);
      runtime.state.startTurn("req-1", "Look at screenshot", []);

      notify({
        method: "session/update",
        sessionId: "sess-img",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call_img_1",
          name: "read_file",
          status: "in_progress",
          args: { Path: "/tmp/shot.png" },
        },
      });
      notify({
        method: "session/update",
        sessionId: "sess-img",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call_img_1",
          name: "read_file",
          status: "completed",
          args: { Path: "/tmp/shot.png" },
          rawOutput: "Showing binary file of type image/png",
        },
      });

      const url = new URL(\`http://localhost/workspaces/ws-1/antigravity-agents/\${agentId}/session-images/tool-call_img_1/0\`);
      const response = await route(new Request(url), url);
      expect(response?.status).toBe(200);
      expect(response?.headers.get("Content-Type")).toBe("image/png");
      expect(Buffer.from(await response.arrayBuffer())).toEqual(pngBytes);
      expect(readRequests).toEqual([{ workspaceId: "ws-1", file: { user: "agent", path: "/tmp/shot.png" } }]);

      const toolBlock = runtime.state.turns[0].blocks[0];
      expect(toolBlock.tool.name).toBe("read");
      expect(toolBlock.tool.resultImages).toEqual([{
        entryId: "tool-call_img_1",
        contentIndex: 0,
        mimeType: "image/png",
        width: 1,
        height: 1,
      }]);

      await agents.disposeAll();
    `], { cwd: join(import.meta.dir, ".."), env: { ...process.env, KINTSUGI_DATA_DIR: directory }, stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "", stderr: "" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
