import { errorMessage } from "@kintsugi/shared";
import { resolveNewWorkspaceAgentModel } from "./model-state.ts";
import { cheapestAvailableProviderModel, claudeCodeHeaders, completeAntigravityPrompt, createPiModelRuntime, type ModelRef } from "@kintsugi/llm/server";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { clampThinkingLevel, type Api, type Model, type ThinkingLevel } from "@earendil-works/pi-ai";

/**
 * A slug needs no reasoning, so thinking is off wherever the model allows it. Models
 * that always think (such as Claude Opus 5.5) get their lowest level plus room for that
 * thinking; otherwise they spend the whole answer budget thinking and return no text.
 */
export function agentTitleRequestOptions(model: Model<Api>): { maxTokens: number; reasoning?: ThinkingLevel } {
  const reasoning = clampThinkingLevel(model, "off");
  return reasoning === "off" ? { maxTokens: 64 } : { maxTokens: 512, reasoning };
}

export function promptFor(userPrompt: string): string {
  return `Name this Agent based on its task using 2–7 meaningful lowercase words joined by hyphens. Return ONLY the slug: no explanation, reasoning, quotes, or punctuation. If the prompt does not identify a task, return exactly error.

User's task:
--
${userPrompt}
--`;
}

export function textFromResponse(response: { content: Array<{ type: string; text?: string }> }): string {
  return response.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
}

export function normalizeSlug(value: string): string | undefined {
  const firstLine = value.trim().split(/\r?\n/)[0]?.trim() ?? "";
  const withoutQuotes = firstLine.replace(/^`+|`+$/g, "").replace(/^["']|["']$/g, "").trim();
  if (!withoutQuotes || withoutQuotes.toLowerCase() === "error") return undefined;
  const slug = withoutQuotes
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
  return slug || undefined;
}

/**
 * Names come from the cheapest model of the Agent's provider, falling back to the
 * default model's provider when no provider model is specified or available.
 */
export async function titleModel(runtime: Pick<ModelRuntime, "getAvailable" | "checkAuth">, agentModel?: ModelRef): Promise<Model<Api> | undefined> {
  const agentProviderModel = agentModel && await cheapestAvailableProviderModel(runtime, agentModel.provider);
  if (agentProviderModel) return agentProviderModel;
  const defaultModel = await resolveNewWorkspaceAgentModel();
  return defaultModel && await cheapestAvailableProviderModel(runtime, defaultModel.provider);
}

export type SlugSuggestionResult =
  | { kind: "ok"; slug: string; model: ModelRef }
  | { kind: "insufficient_context"; model: ModelRef }
  | { kind: "error"; model?: ModelRef; message: string; stopReason?: string; diagnostics?: unknown; responseText?: string; error?: unknown };

type SlugSuggestionRuntime = Pick<ModelRuntime, "getAvailable" | "checkAuth" | "completeSimple" | "getProviderAuthStatus" | "listCredentials" | "getAuth">;

export async function requestAgentSlug(
  userPrompt: string,
  selectedModel?: ModelRef,
  runtime?: SlugSuggestionRuntime,
): Promise<SlugSuggestionResult> {
  runtime ??= await createPiModelRuntime();
  let modelRef = selectedModel;
  try {
    if (selectedModel?.provider === "antigravity") {
      const response = await completeAntigravityPrompt(runtime, promptFor(userPrompt));
      modelRef = { provider: "antigravity", id: response.model };
      const slug = normalizeSlug(response.text);
      if (!slug) {
        if (response.text.toLowerCase() === "error") return { kind: "insufficient_context", model: modelRef };
        return { kind: "error", model: modelRef, message: "model returned an unusable Agent title", responseText: response.text };
      }
      return { kind: "ok", slug, model: modelRef };
    }
    const model = await titleModel(runtime, selectedModel);
    if (!model) return { kind: "error", model: modelRef, message: "no connected model can name it" };
    modelRef = { provider: model.provider, id: model.id };
    if (!(await runtime.checkAuth(model.provider))) {
      return { kind: "error", model: modelRef, message: "model authentication is not configured" };
    }
    const response = await runtime.completeSimple(model, {
      messages: [{ role: "user", content: promptFor(userPrompt), timestamp: Date.now() }],
    }, { ...agentTitleRequestOptions(model), headers: claudeCodeHeaders(model), sessionId: crypto.randomUUID(), signal: AbortSignal.timeout(30_000) });
    if (response.stopReason === "error" || response.stopReason === "aborted") {
      return {
        kind: "error",
        model: modelRef,
        message: response.errorMessage ?? "model returned an error",
        stopReason: response.stopReason,
        diagnostics: response.diagnostics,
      };
    }
    const responseText = textFromResponse(response);
    const slug = normalizeSlug(responseText);
    if (!slug) {
      if (responseText.toLowerCase() === "error") return { kind: "insufficient_context", model: modelRef };
      return { kind: "error", model: modelRef, message: "model returned an unusable Agent title", responseText, stopReason: response.stopReason };
    }
    return { kind: "ok", slug, model: modelRef };
  } catch (error) {
    return { kind: "error", model: modelRef, message: errorMessage(error), error };
  }
}

export async function suggestAgentSlug(userPrompt: string, selectedModel?: ModelRef): Promise<string | undefined> {
  if (!userPrompt.trim()) return undefined;
  const result = await requestAgentSlug(userPrompt, selectedModel);
  return result.kind === "ok" ? result.slug : undefined;
}
