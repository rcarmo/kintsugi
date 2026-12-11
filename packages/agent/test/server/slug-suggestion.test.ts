import { describe, expect, spyOn, test } from "bun:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import * as modelState from "../../src/server/model-state.ts";
import { titleModel } from "../../src/server/slug-suggestion.ts";

const catalogueModel = (provider: string, id: string, input: number): Model<Api> => ({ provider, id, name: id, api: "openai-completions", baseUrl: "https://example.test", reasoning: false, input: ["text"], cost: { input, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 });
const runtime = {
  getAvailable: async (provider?: string) => provider === "anthropic" ? [catalogueModel("anthropic", "claude-opus", 5), catalogueModel("anthropic", "claude-haiku", 1)] : [],
  checkAuth: async () => ({ type: "oauth" as const }),
};

describe("title model", () => {
  test("names with the cheapest model of the Agent's provider", async () => {
    expect((await titleModel(runtime, { provider: "anthropic", id: "claude-opus" }))?.id).toBe("claude-haiku");
  });

  test("names CLI-only providers such as Antigravity with the default model's provider", async () => {
    const resolve = spyOn(modelState, "resolveNewWorkspaceAgentModel").mockResolvedValue({ provider: "anthropic", id: "claude-opus" });
    try {
      expect((await titleModel(runtime, { provider: "antigravity", id: "gemini-3-pro" }))?.id).toBe("claude-haiku");
    } finally {
      resolve.mockRestore();
    }
  });
});
