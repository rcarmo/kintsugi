import { expect, test } from "bun:test";
import type { TranscriptItem } from "@kintsugi/agent/server/transcript";
import { createLivePresentation } from "@kintsugi/shared";
import type { NativeAgentRuntime } from "../src/server/agents.ts";
import { createNativeAgentRendering } from "../src/server/render.ts";

test("native transcript region addresses distinguish harness keys and remain stable on updates", () => {
  const noop = async () => {};
  const runtime: NativeAgentRuntime = {
    workspaceId: "fixture", agentId: "native", record: { id: "native", title: "Native" }, state: { notices: [] },
    isBusy: true, isTurnRunning: true, completionCatalog: "", presentation: createLivePresentation(() => []),
    systemPrompt: async () => "", refreshCompletionCatalog: noop, reconnect: noop, send: noop,
    stop: noop, configure: noop, rename: noop, close: noop, dispose: noop,
  };
  const items: TranscriptItem[] = [
    { type: "text", key: "turn:1", text: "one", final: true },
    { type: "text", key: "turn_1", text: "two", final: true },
    { type: "text", key: "turn:1", text: "repeated key", final: true },
  ];
  const rendering = createNativeAgentRendering({
    channelName: "fixture", routeSegment: "native", transcript: () => items,
    stats: () => ({ contextPercent: null, compactAvailable: false, inputTokens: null, outputTokens: null, cost: null,
      modelName: undefined, thinkingLevel: "off", thinkingLevels: [], models: [] }),
  });
  const addresses = () => rendering.liveRegions(runtime)[0]!.children!.map(region => region.target);
  const initial = addresses();
  expect(new Set(initial).size).toBe(5); // Three rows, the lazy prompt entry and the idle region.
  items[1] = { type: "text", key: "turn_1", text: "two, updated", final: false, live: true };
  expect(addresses()).toEqual(initial);
  [items[0], items[1]] = [items[1]!, items[0]!];
  expect(addresses()).toEqual([initial[0]!, initial[2]!, initial[1]!, initial[3]!, initial[4]!]);
});
