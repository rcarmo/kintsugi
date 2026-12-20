import { expect, test } from "bun:test";
import { ModelsError } from "@earendil-works/pi-ai";
import { completeAntigravityPrompt, fetchAntigravityModelCatalog, forgetAntigravityModelCatalog, getAntigravityModelCatalog } from "../../src/server/antigravity-models.ts";

test("normalizes Antigravity model catalog in recommended order with thinking levels and defaults", async () => {
  const calls: Array<{ url: string; body: unknown; userAgent: string | null; auth: string | null }> = [];
  const catalog = await fetchAntigravityModelCatalog("ya29.token", async (url, init) => {
    const headers = new Headers(init.headers);
    calls.push({
      url,
      body: JSON.parse(String(init.body)),
      userAgent: headers.get("user-agent"),
      auth: headers.get("authorization"),
    });
    if (url.endsWith(":loadCodeAssist")) {
      return Response.json({ cloudaicompanionProject: "aicode-consumers" });
    }
    return Response.json({
      defaultAgentModelId: "gemini-4-neon-high",
      agentModelSorts: [{
        groups: [{
          modelIds: [
            "gemini-4-neon-high",
            "gemini-4-neon-low",
            "claude-opus-5-5-low",
            "claude-opus-5-5-high",
            "gemini-pro-orchestrator-neon",
          ],
        }],
      }],
      models: {
        "gemini-pro-orchestrator-neon": { displayName: "Orchestrator (Neon)" },
      },
      groupedModels: {
        "claude-opus-5-5": {
          displayName: "Claude Opus 5.5",
          supportedThinkingLevels: [
            { thinkingSuffix: "low", thinkingDisplayName: "Low" },
            { thinkingSuffix: "medium", thinkingDisplayName: "Medium" },
            { thinkingSuffix: "high", thinkingDisplayName: "High" },
          ],
        },
        "gemini-4-neon": {
          displayName: "Gemini 4 Neon",
          supportedThinkingLevels: [
            { thinkingSuffix: "low", thinkingDisplayName: "Low" },
            { thinkingSuffix: "medium", thinkingDisplayName: "Medium" },
            { thinkingSuffix: "high", thinkingDisplayName: "High" },
            { thinkingSuffix: "xhigh", thinkingDisplayName: "Extra High" },
          ],
        },
      },
    });
  });

  expect(calls).toHaveLength(2);
  expect(calls[0]!.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist");
  expect(calls[0]!.body).toEqual({ metadata: { ideType: "ANTIGRAVITY" } });
  expect(calls[0]!.auth).toBe("Bearer ya29.token");
  expect(calls[0]!.userAgent).toMatch(/^antigravity\/cli\//);
  expect(calls[1]!.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels");
  expect(calls[1]!.body).toEqual({ project: "aicode-consumers" });

  expect(catalog).toEqual({
    defaultModelId: "gemini-4-neon",
    models: [
      { id: "gemini-4-neon", name: "Gemini 4 Neon", thinkingLevels: ["low", "medium", "high", "xhigh"] },
      { id: "claude-opus-5-5", name: "Claude Opus 5.5", thinkingLevels: ["low", "medium", "high"] },
      { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", thinkingLevels: [] },
    ],
  });
});

test("caches Antigravity model catalog per token and handles disconnected or expired OAuth", async () => {
  forgetAntigravityModelCatalog();
  let fetches = 0;
  const fetcher = async (url: string) => {
    fetches += 1;
    if (url.endsWith(":loadCodeAssist")) return Response.json({ cloudaicompanionProject: "aicode-consumers" });
    return Response.json({
      defaultAgentModelId: "gemini-4-neon-high",
      groupedModels: {
        "gemini-4-neon": {
          displayName: "Gemini 4 Neon",
          supportedThinkingLevels: [{ thinkingSuffix: "high" }],
        },
      },
    });
  };

  const disconnected = {
    getProviderAuthStatus: () => ({ configured: false }),
    listCredentials: async () => [],
    getAuth: async () => undefined,
  };
  expect(await getAntigravityModelCatalog(disconnected, { fetcher })).toEqual({ connected: false, models: [] });
  expect(fetches).toBe(0);

  const expired = {
    getProviderAuthStatus: () => ({ configured: true, source: "stored" as const }),
    listCredentials: async () => [{ providerId: "antigravity", type: "oauth" as const }],
    getAuth: async () => { throw new ModelsError("oauth", "expired"); },
  };
  expect(await getAntigravityModelCatalog(expired, { fetcher })).toEqual({ connected: false, models: [] });
  expect(fetches).toBe(0);

  let now = 1_000;
  const connected = {
    getProviderAuthStatus: () => ({ configured: true, source: "stored" as const }),
    listCredentials: async () => [{ providerId: "antigravity", type: "oauth" as const }],
    getAuth: async () => ({ source: "OAuth", auth: { apiKey: "ya29.ok" } }),
  };

  const first = await getAntigravityModelCatalog(connected, { fetcher, now: () => now });
  const second = await getAntigravityModelCatalog(connected, { fetcher, now: () => now + 10_000 });
  expect(first).toEqual({
    connected: true,
    defaultModelId: "gemini-4-neon",
    models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", thinkingLevels: ["high"] }],
  });
  expect(second).toEqual(first);
  expect(fetches).toBe(2);

  forgetAntigravityModelCatalog();
  await getAntigravityModelCatalog(connected, { fetcher, now: () => now + 10_000 });
  expect(fetches).toBe(4);
  forgetAntigravityModelCatalog();
});

test("completes prompts through Antigravity Cloud Code using a flash-lite model and ignoring thought parts", async () => {
  forgetAntigravityModelCatalog();
  const requests: Array<{ url: string; body: unknown }> = [];
  const fetcher = async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(String(init.body)) });
    if (url.endsWith(":loadCodeAssist")) return Response.json({ cloudaicompanionProject: "aicode-consumers" });
    if (url.endsWith(":fetchAvailableModels")) {
      return Response.json({
        defaultAgentModelId: "gemini-4-neon-high",
        models: {
          "tab_flash_lite_preview": { displayName: "Tab" },
          "gemini-3.5-flash-lite": { displayName: "Gemini 3.5 Flash Lite" },
          "gemini-4-neon-high": { displayName: "Gemini 4 Neon" },
        },
      });
    }
    return Response.json({
      response: {
        candidates: [{
          content: {
            role: "model",
            parts: [
              { thought: true, text: "thinking about a slug" },
              { text: "calendar-app" },
            ],
          },
        }],
      },
    });
  };
  const connected = {
    getProviderAuthStatus: () => ({ configured: true, source: "stored" as const }),
    listCredentials: async () => [{ providerId: "antigravity", type: "oauth" as const }],
    getAuth: async () => ({ source: "OAuth", auth: { apiKey: "ya29.ok" } }),
  };

  try {
    const result = await completeAntigravityPrompt(connected, "Name this task", { fetcher, now: () => 1_000 });
    expect(result).toEqual({ model: "gemini-3.5-flash-lite", text: "calendar-app" });
    expect(requests.map((request) => request.url)).toEqual([
      "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
      "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
      "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    ]);
    expect(requests[2]!.body).toEqual({
      project: "aicode-consumers",
      model: "gemini-3.5-flash-lite",
      request: {
        contents: [{ role: "user", parts: [{ text: "Name this task" }] }],
        generationConfig: { maxOutputTokens: 512 },
      },
    });
  } finally {
    forgetAntigravityModelCatalog();
  }
});
