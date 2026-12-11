import { createAgentStepsToolPresentation } from "@kintsugi/agent/server/steps";
import { createNativeAgentRendering } from "@kintsugi/native-agent/server";
import { antigravityBackgroundActivities, antigravityBackgroundDetail, antigravityBackgroundRoute } from "./background.ts";
import type { AntigravityRuntime } from "./runtime.ts";
import { parseUpdateStepsTool, projectAntigravityTurns } from "./state.ts";

export const antigravityToolPresentations = new Map([
  ["update_steps", createAgentStepsToolPresentation(parseUpdateStepsTool)],
]);

export const rendering = createNativeAgentRendering<AntigravityRuntime>({
  channelName: "antigravity-agent",
  routeSegment: "antigravity-agents",
  busyMode: "followUp",
  transcript: runtime => projectAntigravityTurns(runtime.state.turns, runtime.isTurnRunning, runtime.state.queuedInputs),
  steps: runtime => runtime.state.currentSteps,
  background: {
    activities: antigravityBackgroundActivities,
    detail: antigravityBackgroundDetail,
    route: antigravityBackgroundRoute,
  },
  stats(runtime) {
    const selection = runtime.selection;
    return {
      contextPercent: runtime.contextPercent,
      compactAvailable: !runtime.isTurnRunning,
      inputTokens: runtime.state.inputTokens,
      outputTokens: runtime.state.outputTokens,
      cost: null,
      modelName: runtime.selectedModelName,
      thinkingLevel: selection.thinkingLevel,
      thinkingLevels: selection.thinkingLevels,
      models: selection.models,
      connectedProvider: true,
    };
  },
});

export const liveRegions = (runtime: AntigravityRuntime) => rendering.liveRegions(runtime);
