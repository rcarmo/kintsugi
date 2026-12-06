import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createAssistantMessageEventStream, createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, isRetryableAssistantError, type Model } from "@earendil-works/pi-ai";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { openDurableAgentRuntime } from "../../src/server/durable-runtime.ts";
import { providerRetryDelay, throttleProviderModels } from "../../src/server/provider-throttle.ts";

const mercury: Model<"openai-completions"> = {
  id: "mercury", name: "Mercury", provider: "inception", api: "openai-completions",
  baseUrl: "https://never-contact.invalid/v1", input: ["text"], reasoning: false,
  contextWindow: 128_000, maxTokens: 4_000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const request = { messages: [{ role: "user" as const, content: "Hi", timestamp: 0 }] };
const limitError = { message: "Rate limit reached: input token limit exceeded", type: "rate_limit_error", param: null, code: "rate_limit_exceeded" };

function clock() {
  let time = Date.UTC(2026, 0, 1);
  const waits: number[] = [];
  return { now: () => time, waits, wait: async (ms: number) => { waits.push(ms); time += ms; } };
}

function stub() {
  const base = createModels(), sent: Model<string>[] = [], status: number[] = [];
  base.streamSimple = (model, _request, options) => {
    sent.push(model);
    const stream = createAssistantMessageEventStream();
    const code = status.shift() ?? 200;
    if (code === 429) {
      void Promise.resolve(options?.onResponse?.({ status: code, headers: {} }, model)).then(() => {
        stream.end(fauxAssistantMessage("", { stopReason: "error", errorMessage: "Request rejected" }));
      });
    } else if (code === 503) stream.end(fauxAssistantMessage("", { stopReason: "error", errorMessage: "HTTP 503" }));
    else stream.end(fauxAssistantMessage("OK"));
    return stream;
  };
  return { base, sent, status };
}

test("provider retry instructions support milliseconds, HTTP dates and token-window resets", () => {
  const now = Date.UTC(2026, 0, 1);
  expect(providerRetryDelay({ "Retry-After": "2.5", "x-ratelimit-reset-tokens": "1m" }, now)).toBe(2500);
  expect(providerRetryDelay({ "retry-after-ms": "2000" }, now)).toBe(2000);
  expect(providerRetryDelay({ "retry-after": new Date(now + 6000).toUTCString() }, now)).toBe(6000);
  expect(providerRetryDelay({ "ratelimit-reset": "17" }, now)).toBe(17000);
  expect(providerRetryDelay({ "x-ratelimit-reset": String(now / 1000 + 7) }, now)).toBe(7000);
  expect(providerRetryDelay({ "x-ratelimit-reset": String(now + 7000) }, now)).toBe(7000);
  expect(providerRetryDelay({ "x-ratelimit-reset-requests": "9m", "x-ratelimit-remaining-requests": "100", "x-ratelimit-reset-tokens": "1m2.5s", "x-ratelimit-remaining-tokens": "0" }, now)).toBe(62500);
  expect(providerRetryDelay({ "anthropic-ratelimit-input-tokens-reset": new Date(now + 1350).toISOString() }, now)).toBe(1350);
  expect(providerRetryDelay({ "retry-after": "0" }, now)).toBe(0);
  expect(providerRetryDelay({ "retry-after": "30junk", "retry-after-ms": "-7", "x-ratelimit-reset": "1e8" }, now)).toBeUndefined();
});

test("Inception's OpenAI-compatible 429 reaches the shared gate and the existing retry classifier", async () => {
  const base = createModels(), time = clock();
  base.streamSimple = (model, context, options) => streamSimple({ ...model, api: "openai-completions" }, normalizeContext(context), options);
  const models = throttleProviderModels(base, time.now, time.wait);
  expect(throttleProviderModels(base)).toBe(models);
  const statuses: number[] = [], attempts: number[] = [];
  const options = {
    apiKey: "fixture-only",
    onResponse: ({ status }: { status: number }) => { statuses.push(status); },
    fetch: Object.assign(async () => {
      attempts.push(time.now());
      if (attempts.length === 1) return Response.json(limitError, { status: 429, headers: { "retry-after": "18", "x-ratelimit-reset-tokens": "1m" } });
      return new Response(`data: ${JSON.stringify({ id: "fixture", model: "mercury", choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    }, { preconnect: fetch.preconnect }),
  };
  const failed = await models.completeSimple(mercury, request, options);
  expect(failed.errorMessage).toContain(limitError.message);
  expect(isRetryableAssistantError(failed)).toBe(true);
  expect(attempts).toHaveLength(1);
  const peer = throttleProviderModels(base);
  const result = await peer.completeSimple({ ...mercury, id: "another-model" }, request, options);
  expect(result.content).toContainEqual({ type: "text", text: "OK" });
  expect(statuses).toEqual([429, 200]);
  expect(attempts[1]! - attempts[0]!).toBe(18_000);
  expect(time.waits).toEqual([18_000]);
});

test("headerless rate limits fall back to bounded exponential waits, scoped to one provider", async () => {
  const { base, status, sent } = stub(), time = clock();
  const models = throttleProviderModels(base, time.now, time.wait);
  status.push(429, 200, 429, 429, 429, 429, 200, 429, 200, 503, 200);
  await models.completeSimple(mercury, request);
  await models.completeSimple({ ...mercury, provider: "unaffected" }, request);
  expect(time.waits).toEqual([]);
  for (let i = 0; i < 7; i++) await models.completeSimple(mercury, request);
  expect(time.waits).toEqual([5000, 15000, 45000, 60000, 60000, 5000]);
  // 503s keep the normal policy; successful chat cleared the previous cooldown.
  await models.completeSimple(mercury, request);
  await models.completeSimple(mercury, request);
  expect(time.waits).toHaveLength(6);
  expect(sent).toHaveLength(11);
});

test("a rate limit without an HTTP callback uses a provider message hint or the generic fallback", async () => {
  const base = createModels(), time = clock();
  let attempt = 0;
  base.streamSimple = () => {
    attempt++;
    const stream = createAssistantMessageEventStream();
    if (attempt === 1) {
      const message = fauxAssistantMessage("", { stopReason: "error", errorMessage: "The provider ended the response" });
      message.diagnostics = [{ type: "provider-error", timestamp: 0, details: { classifierInput: "429: Please try again in 1.3s" } }];
      stream.end(message);
    } else if (attempt === 2) stream.end(fauxAssistantMessage("", { stopReason: "error", errorMessage: `429: ${JSON.stringify(limitError)}` }));
    else stream.end(fauxAssistantMessage("OK"));
    return stream;
  };
  const models = throttleProviderModels(base, time.now, time.wait);
  for (let i = 0; i < 3; i++) await models.completeSimple(mercury, request);
  expect(time.waits).toEqual([1300, 15000]);
});

test("Stop cancels a held request before the provider is called", async () => {
  const { base, status, sent } = stub();
  const models = throttleProviderModels(base);
  status.push(429);
  await models.completeSimple(mercury, request);
  const abort = new AbortController();
  const stream = models.streamSimple(mercury, request, { signal: abort.signal });
  abort.abort();
  expect((await stream.result()).stopReason).toBe("aborted");
  expect(sent).toHaveLength(1);
});

test("Durable retries the limited request without re-running a completed tool call", async () => {
  const base = createModels(), time = clock();
  const faux = fauxProvider({ provider: "inception", models: [{ id: "mercury" }], tokensPerSecond: 100_000 });
  base.setProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("probe", {})], { stopReason: "toolUse" }),
    fauxAssistantMessage("", { stopReason: "error", errorMessage: `429: ${JSON.stringify(limitError)}` }),
    fauxAssistantMessage("Finished after throttling"),
  ]);
  let executions = 0;
  const registry = createRegistry();
  registry.install(defineExtension({ name: "rate-limit-fixture", tools: [defineTool({
    name: "probe", description: "Return fixture evidence", parameters: Type.Object({}),
    async execute() {
      executions++;
      return { output: [{ type: "text", text: "Fixture evidence" }] };
    },
  })] }));
  const models = throttleProviderModels(base, time.now, time.wait);
  const directory = await mkdtemp(join(tmpdir(), "kintsugi-provider-throttle-test-"));
  try {
    const runtime = await openDurableAgentRuntime(directory, "throttle-fixture", {}, {
      harness: async () => ({ models, registry, settings: { retry: { baseDelayMs: 1 } } }),
      prepare: async () => ({ model: { provider: "inception", modelId: "mercury" }, thinkingLevel: "off" }),
      expand: async (_workspace, text) => text,
      validateModel: async () => {},
      ready: async () => {},
    });
    try {
      const agent = await runtime.agent({ agentId: "tab", label: "Fixture", title: "Fixture" });
      const input = await agent.submit({ requestId: "one-input", text: "Use the probe" });
      expect((await input.wait(BACKGROUND_CONTEXT)).status).toBe("done");
      expect(faux.state.callCount).toBe(3);
      expect(time.waits).toEqual([5000]);
      expect(executions).toBe(1);
    } finally { await runtime.suspend(); }
  } finally { await rm(directory, { recursive: true, force: true }); }
});
