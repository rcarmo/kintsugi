import { describe, expect, spyOn, test } from "bun:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import * as llm from "@kintsugi/llm/server";
import * as modelState from "../../src/server/model-state.ts";
import { requestAgentSlug, titleModel } from "../../src/server/slug-suggestion.ts";

const catalogueModel = (provider: string, id: string, input: number): Model<Api> => ({ provider, id, name: id, api: "openai-completions", baseUrl: "https://example.test", reasoning: false, input: ["text"], cost: { input, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 });
const runtime = {
  getAvailable: async (provider?: string) => provider === "anthropic" ? [catalogueModel("anthropic", "claude-opus", 5), catalogueModel("anthropic", "claude-haiku", 1)] : [],
  checkAuth: async () => ({ type: "oauth" as const }),
};

describe("title model", () => {
  test("names with the cheapest model of the Agent's provider", async () => {
    expect((await titleModel(runtime, { provider: "anthropic", id: "claude-opus" }))?.id).toBe("claude-haiku");
  });

  test("falls back to the default model's provider when the Agent's provider has no models", async () => {
    const resolve = spyOn(modelState, "resolveNewWorkspaceAgentModel").mockResolvedValue({ provider: "anthropic", id: "claude-opus" });
    try {
      expect((await titleModel(runtime, { provider: "unknown", id: "custom" }))?.id).toBe("claude-haiku");
    } finally {
      resolve.mockRestore();
    }
  });
});

describe("requestAgentSlug", () => {
  test("names Antigravity prompts directly through Antigravity without requiring another provider", async () => {
    const complete = spyOn(llm, "completeAntigravityPrompt").mockResolvedValue({ model: "gemini-3.5-flash-lite", text: "build-calendar-app" });
    const resolve = spyOn(modelState, "resolveNewWorkspaceAgentModel").mockResolvedValue(undefined);
    try {
      const emptyRuntime = {
        getAvailable: async () => [],
        checkAuth: async () => undefined,
        completeSimple: async () => { throw new Error("unexpected Pi completion"); },
        getProviderAuthStatus: () => ({ configured: true, source: "stored" as const }),
        listCredentials: async () => [],
        getAuth: async () => undefined,
      };
      expect(await requestAgentSlug("Build a calendar", { provider: "antigravity", id: "gemini-4-neon" }, emptyRuntime)).toEqual({
        kind: "ok",
        slug: "build-calendar-app",
        model: { provider: "antigravity", id: "gemini-3.5-flash-lite" },
      });
      expect(complete).toHaveBeenCalledTimes(1);
    } finally {
      complete.mockRestore();
      resolve.mockRestore();
    }
  });
});
