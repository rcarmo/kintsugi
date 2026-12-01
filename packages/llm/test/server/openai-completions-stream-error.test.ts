import { expect, test } from "bun:test";
import type { Model } from "@earendil-works/pi-ai";
import { stream } from "@earendil-works/pi-ai/api/openai-completions";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";

const model: Model<"openai-completions"> = {
  id: "fixture-chat", name: "Fixture chat", provider: "openrouter", api: "openai-completions",
  baseUrl: "https://never-contact.invalid/v1", reasoning: false, input: ["text"],
  contextWindow: 10000, maxTokens: 1000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const apiKey = "fixture-private-api-key";
const authToken = "fixture-private-header-token";

function run(choices: object[], { id = "gen-fixture", requestId = "req-fixture" } = {}) {
  const body = choices.map(choice => `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model: model.id, choices: [{ index: 0, delta: {}, ...choice }] })}\n\n`).join("") + "data: [DONE]\n\n";
  return stream(model, normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 0 }] }), {
    apiKey,
    headers: { "CF-AIG-Authorization": `Bearer ${authToken}` },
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
    "Provider finish_reason: error (native_finish_reason: UPSTREAM_FAILURE)",
    "Upstream capacity exhausted for [redacted] and [redacted]. · Provider error code: 503",
    "Provider: openrouter · Model: fixture-chat · Request ID: req-fixture · Response ID: gen-fixture",
  ].join("\n"));
});

test("a finish flag without an explanation identifies the provider and model without inventing a cause", async () => {
  const result = await run([{ finish_reason: "error" }], { requestId: "not a request identifier" });
  expect(result).toMatchObject({ stopReason: "error", rawStopReason: "error" });
  expect(result.errorMessage).toBe([
    "Provider finish_reason: error",
    "The provider did not send an error message.",
    "Provider: openrouter · Model: fixture-chat · Response ID: gen-fixture",
  ].join("\n"));
});

test("a compatible gateway's delta error is bounded, and a successful stop remains successful", async () => {
  const detail = "Details ".repeat(200);
  expect((await run([{ finish_reason: "error", delta: { error: detail } }])).errorMessage?.split("\n")[1]).toHaveLength(1000);
  expect(await run([{ finish_reason: "stop", delta: { content: "Success" } }])).toMatchObject({
    stopReason: "stop", rawStopReason: "stop", content: [{ type: "text", text: "Success" }],
  });
});
