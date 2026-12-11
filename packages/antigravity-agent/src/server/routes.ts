import { nativeImageResponse } from "@kintsugi/cli-agent/server";
import { createNativeAgentRoutes, type NativeAgents } from "@kintsugi/native-agent/server";
import { rendering } from "./render.ts";
import type { AntigravityRuntime } from "./runtime.ts";
import { label } from "./setup.ts";

export function antigravityRoutes(agents: NativeAgents<AntigravityRuntime>) {
  return createNativeAgentRoutes<AntigravityRuntime, never, { kind: "done" }>(agents, rendering, {
    unknownCommand: "Unknown Antigravity command",
    parseCommand: () => undefined,
    runCommand: async () => ({ kind: "done" }),
    renderCommandDialog: () => "",
    untitledTitle: label,
    promptText: runtime => runtime.state.turns.map(turn => turn.userText).filter(Boolean).join("\n\n"),
    delivered: (runtime, requestId) => runtime.record.submissions.some(entry => entry.id === requestId),
    isHarnessCommand: (runtime, text) => runtime.isAntigravityCommand(text),
    newConversation: runtime => runtime.newConversation(),
    async sessionImage(runtime, entryId, index) {
      if (entryId.startsWith("tool-")) {
        const image = await runtime.readToolImage(entryId.slice("tool-".length), index);
        return image ? nativeImageResponse(image.data, image.mediaType) : new Response("Image not found", { status: 404 });
      }
      const queuedId = entryId.startsWith("queued-") ? entryId.slice("queued-".length) : undefined;
      const image = queuedId
        ? runtime.state.queuedInputs.find(entry => entry.id === queuedId)?.images[index]
        : runtime.state.turns.find(entry => entry.id === entryId)?.images[index];
      return image ? nativeImageResponse(image.data, image.mediaType) : new Response("Image not found", { status: 404 });
    },
  });
}
