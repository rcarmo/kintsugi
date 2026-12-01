import { expect, test } from "bun:test";
import type { Model } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/api/openai-completions";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";

const model: Model<"openai-completions"> = {
  id: "fixture-chat", name: "Fixture chat", provider: "openrouter", api: "openai-completions",
  baseUrl: "https://never-contact.invalid/v1", reasoning: false, input: ["text"],
  contextWindow: 10000, maxTokens: 1000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const apiKey = "fixture-private-api-key";
const authToken = "fixture-private-header-token";

type RunOptions = {
  id?: string;
  requestId?: string;
  headers?: Record<string, string>;
  modelHeaders?: Record<string, string>;
};

function run(choices: object[], {
  id = "gen-fixture",
  requestId = "req-fixture",
  headers = { "CF-AIG-Authorization": `Bearer ${authToken}` },
  modelHeaders,
}: RunOptions = {}) {
  const body = choices.map(choice => `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model: model.id, choices: [{ index: 0, delta: {}, ...choice }] })}\n\n`).join("") + "data: [DONE]\n\n";
  return stream({ ...model, headers: modelHeaders }, normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 0 }] }), {
    apiKey,
    headers,
    fetch: Object.assign(async () => new Response(body, { headers: { "content-type": "text/event-stream", "x-request-id": requestId } }), { preconnect: fetch.preconnect }),
  }).result();
}

test("stream finish errors retain the provider's message, code and references without dumping credentials or raw metadata", async () => {
  const result = await run([
    { finish_reason: null, delta: { content: "Partial answer" } },
    { finish_reason: "error", native_finish_reason: "UPSTREAM_FAILURE", error: {
      message: `Upstream capacity exhausted for ${apiKey} and ${authToken}.`,
      code: 503,
      metadata: { raw: "private upstream payload" },
    } },
    { finish_reason: "error" }, // A trailing frame repeats the flag without the detail.
  ]);
  expect(result).toMatchObject({ stopReason: "error", rawStopReason: "error.UPSTREAM_FAILURE", responseId: "gen-fixture", content: [{ type: "text", text: "Partial answer" }] });
  expect(result.errorMessage).toBe([
    "Upstream capacity exhausted for [redacted] and [redacted]. · Provider error code: 503",
    "Provider finish_reason: error (native_finish_reason: UPSTREAM_FAILURE)",
    "Provider: openrouter · Model: fixture-chat · Request ID: req-fixture · Response ID: gen-fixture",
  ].join("\n"));
});

test("a finish flag without an explanation identifies the provider and model without inventing a cause", async () => {
  const result = await run([{ finish_reason: "error" }], { requestId: "not a request identifier" });
  expect(result).toMatchObject({ stopReason: "error", rawStopReason: "error" });
  expect(result.errorMessage).toBe([
    "The provider did not send an error message.",
    "Provider finish_reason: error",
    "Provider: openrouter · Model: fixture-chat · Response ID: gen-fixture",
  ].join("\n"));
});

test("a compatible gateway's delta error is bounded, and a successful stop remains successful", async () => {
  const detail = "Details ".repeat(200);
  expect((await run([{ finish_reason: "error", delta: { error: detail } }])).errorMessage?.split("\n")[0]).toHaveLength(1000);
  expect(await run([{ finish_reason: "stop", delta: { content: "Success" } }])).toMatchObject({
    stopReason: "stop", rawStopReason: "stop", content: [{ type: "text", text: "Success" }],
  });
});

test("stream finish errors merge structured fields across terminal frames", async () => {
  const result = await run([
    { finish_reason: null, delta: { error: { code: "provider_capacity", metadata: { request_id: "provider-request" } } } },
    { finish_reason: "error", error: { message: "The upstream provider is overloaded" } },
  ]);
  expect(result.errorMessage).toContain("Provider error code: provider_capacity");
  expect(result.errorMessage).toContain("Request ID: provider-request");
  expect(isRetryableAssistantError(result)).toBe(true);
});

test("stream finish diagnostics retain retry and overflow classification", async () => {
  const overloaded = await run([{ finish_reason: "error", error: { message: "The provider returned an error", code: "insufficient_quota" } }]);
  expect(isRetryableAssistantError(overloaded)).toBe(false);

  const overflow = await run([{ finish_reason: "error", delta: { error: "413 Request exceeds the maximum size" } }]);
  expect(isContextOverflow(overflow)).toBe(true);
});

test("presentation metadata cannot change retry or overflow classification", async () => {
  const permanent = await run([
    { finish_reason: "error", error: { message: "Permanent provider rejection" } },
  ], { requestId: "overloaded" });
  expect(permanent.errorMessage).toContain("Request ID: overloaded");
  expect(isRetryableAssistantError(permanent)).toBe(false);

  const notOverflow = await run([
    { finish_reason: "error", error: { message: "Permanent provider rejection" } },
  ], { requestId: "request_too_large" });
  expect(notOverflow.errorMessage).toContain("Request ID: request_too_large");
  expect(isContextOverflow(notOverflow)).toBe(false);
});

test("raw finish-reason messages and complete diagnostics are bounded", async () => {
  const result = await run([{ finish_reason: `error.${"raw-provider-message".repeat(250)}` }]);
  expect(result.errorMessage?.split("\n")[1]).toHaveLength(1000);
  expect(result.errorMessage?.length).toBeLessThanOrEqual(4000);
  expect(result.rawStopReason?.length).toBeLessThanOrEqual(128);
});

test("configured header credentials are redacted by name or value without dropping benign references", async () => {
  const namedSecret = "fixture-private-custom-credential";
  const opaqueSecret = "opaque-header-value-1234567890";
  const result = await run([
    { finish_reason: "error", error: {
      message: `Rejected ${namedSecret} and ${opaqueSecret}`,
      metadata: { request_id: "debug", raw: "private upstream metadata" },
    } },
  ], {
    headers: {
      "X-Custom-Credential": namedSecret,
      "X-Trace-Context": "debug",
    },
    modelHeaders: { "X-Gateway-Hint": opaqueSecret },
  });
  expect(result.errorMessage).not.toContain(namedSecret);
  expect(result.errorMessage).not.toContain(opaqueSecret);
  expect(result.errorMessage).toContain("Request ID: debug");
  expect(result.errorMessage).not.toContain("private upstream metadata");
});

test("stream finish diagnostics redact credentials from the raw stop reason", async () => {
  const result = await run([{
    finish_reason: "error",
    native_finish_reason: `FAILED_${apiKey}`,
    error: { message: `Rejected ${apiKey}` },
  }]);
  expect(result.rawStopReason).toBe("error.FAILED_[redacted]");
  expect(result.errorMessage).not.toContain(apiKey);
});
