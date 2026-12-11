import type { JsonObject } from "@kintsugi/core";
import { ModelsError } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { antigravityCloudCodeBaseUrl, antigravityCloudCodeHeaders } from "./antigravity-oauth.ts";
import { usesProviderSubscription } from "./subscription.ts";
import type { Fetcher } from "./subscription-usage.ts";

const cacheTtlMs = 5 * 60_000;

const loadCodeAssistSchema = Type.Object({
  cloudaicompanionProject: Type.Optional(Type.String({ minLength: 1 })),
});

const thinkingLevelSchema = Type.Object({
  thinkingSuffix: Type.String({ minLength: 1 }),
});

const groupedModelSchema = Type.Object({
  displayName: Type.String({ minLength: 1 }),
  supportedThinkingLevels: Type.Optional(Type.Array(thinkingLevelSchema)),
});

const modelEntrySchema = Type.Object({
  displayName: Type.Optional(Type.String()),
});

const sortGroupSchema = Type.Object({
  modelIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
});

const modelSortSchema = Type.Object({
  groups: Type.Optional(Type.Array(sortGroupSchema)),
});

const fetchAvailableModelsSchema = Type.Object({
  models: Type.Optional(Type.Record(Type.String(), modelEntrySchema)),
  defaultAgentModelId: Type.Optional(Type.String({ minLength: 1 })),
  agentModelSorts: Type.Optional(Type.Array(modelSortSchema)),
  groupedModels: Type.Optional(Type.Record(Type.String(), groupedModelSchema)),
});

export interface AntigravityCatalogModel {
  id: string;
  name: string;
  thinkingLevels: string[];
}

export interface AntigravityModelCatalog {
  models: AntigravityCatalogModel[];
  defaultModelId?: string;
}

export interface AntigravityAvailableModels extends AntigravityModelCatalog {
  connected: boolean;
}

async function fetchAntigravityJson<Schema extends TSchema>(
  url: string,
  body: JsonObject,
  accessToken: string,
  schema: Schema,
  fetcher: Fetcher,
): Promise<Static<Schema>> {
  const response = await fetcher(url, {
    method: "POST",
    headers: antigravityCloudCodeHeaders(accessToken),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error(`Antigravity models request failed (HTTP ${response.status}).`);
  const payload: unknown = await response.json().catch(() => null);
  if (!Value.Check(schema, payload)) throw new Error("Antigravity returned an unrecognized models response.");
  return payload;
}

function normalizeAntigravityModelCatalog(payload: Static<typeof fetchAvailableModelsSchema>): AntigravityModelCatalog {
  const groupedModels = payload.groupedModels ?? {};
  const variantToBase = new Map<string, string>();
  for (const [baseId, group] of Object.entries(groupedModels)) {
    for (const level of group.supportedThinkingLevels ?? []) {
      variantToBase.set(`${baseId}-${level.thinkingSuffix}`, baseId);
    }
  }

  const defaultModelId = payload.defaultAgentModelId ? variantToBase.get(payload.defaultAgentModelId) ?? payload.defaultAgentModelId : undefined;
  const orderedIds = (payload.agentModelSorts ?? []).flatMap((sort) =>
    (sort.groups ?? []).flatMap((group) => group.modelIds ?? []),
  );
  const seen = new Map<string, AntigravityCatalogModel>();
  const addGroupedModel = (baseId: string) => {
    if (seen.has(baseId)) return;
    const group = groupedModels[baseId];
    if (!group) return;
    const thinkingLevels = [...new Set((group.supportedThinkingLevels ?? []).map((level) => level.thinkingSuffix))];
    seen.set(baseId, { id: baseId, name: group.displayName, thinkingLevels });
  };

  if (orderedIds.length) {
    for (const variantId of orderedIds) {
      const baseId = variantToBase.get(variantId);
      if (baseId) {
        addGroupedModel(baseId);
      } else if (!seen.has(variantId)) {
        const entry = payload.models?.[variantId];
        seen.set(variantId, { id: variantId, name: entry?.displayName?.trim() || variantId, thinkingLevels: [] });
      }
    }
  } else {
    for (const baseId of Object.keys(groupedModels)) addGroupedModel(baseId);
  }

  return {
    models: [...seen.values()],
    defaultModelId: defaultModelId && seen.has(defaultModelId) ? defaultModelId : undefined,
  };
}

export async function fetchAntigravityModelCatalog(accessToken: string, fetcher: Fetcher = fetch): Promise<AntigravityModelCatalog> {
  const codeAssist = await fetchAntigravityJson(
    `${antigravityCloudCodeBaseUrl}/v1internal:loadCodeAssist`,
    { metadata: { ideType: "ANTIGRAVITY" } },
    accessToken,
    loadCodeAssistSchema,
    fetcher,
  );
  const project = codeAssist.cloudaicompanionProject;
  const available = await fetchAntigravityJson(
    `${antigravityCloudCodeBaseUrl}/v1internal:fetchAvailableModels`,
    project ? { project } : {},
    accessToken,
    fetchAvailableModelsSchema,
    fetcher,
  );
  return normalizeAntigravityModelCatalog(available);
}

type AntigravityCatalogRuntime = Pick<ModelRuntime, "getProviderAuthStatus" | "listCredentials" | "getAuth">;

let cachedCatalog: { token: string; expiresAt: number; promise: Promise<AntigravityModelCatalog> } | undefined;

export function forgetAntigravityModelCatalog(): void {
  cachedCatalog = undefined;
}

export async function getAntigravityModelCatalog(
  runtime: AntigravityCatalogRuntime,
  options: { fetcher?: Fetcher; now?: () => number } = {},
): Promise<AntigravityAvailableModels> {
  if (!runtime.getProviderAuthStatus("antigravity").configured || !await usesProviderSubscription(runtime, "antigravity")) {
    return { connected: false, models: [] };
  }
  let token: string | undefined;
  try {
    token = (await runtime.getAuth("antigravity", { signal: AbortSignal.timeout(10_000) }))?.auth.apiKey;
  } catch (error) {
    if (error instanceof ModelsError && error.code === "oauth") return { connected: false, models: [] };
    throw error;
  }
  if (!token) return { connected: false, models: [] };

  const now = options.now ?? Date.now;
  if (cachedCatalog && cachedCatalog.token === token && now() < cachedCatalog.expiresAt) {
    return { connected: true, ...await cachedCatalog.promise };
  }
  const entry = {
    token,
    expiresAt: now() + cacheTtlMs,
    promise: fetchAntigravityModelCatalog(token, options.fetcher),
  };
  cachedCatalog = entry;
  entry.promise.catch(() => {
    if (cachedCatalog === entry) cachedCatalog = undefined;
  });
  return { connected: true, ...await entry.promise };
}
