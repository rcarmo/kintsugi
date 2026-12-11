import { Type } from "typebox";
import { Value } from "typebox/value";
import { invalidArguments, type JsonObject } from "@kintsugi/core";
import { getAgentModelPreference, setAgentModelPreference, getAgentModelThinkingLevel, getAntigravityModelCatalog, createPiModelRuntime, modelUnavailableReason, providerAvailability, getEnabledModels, hasConnectedModelProvider, modelRefValue, modelThinkingLevels, parseModelRef, renderLaunchModelSettings, renderReadOnlyLaunchModelSettings, type ComposerModelOption, type ModelRef } from "@kintsugi/llm/server";
import type { AgentLaunchFooterContext } from "@kintsugi/shared";

const settingsSchema = Type.Object({ model: Type.Optional(Type.String()), thinkingLevel: Type.Optional(Type.String()) });

export interface CliModelSettings { model?: string; thinkingLevel?: string }

interface LaunchModelCatalog {
  models: ComposerModelOption[];
  connectedProvider: boolean;
  fallbackModel?: (models: readonly ComposerModelOption[]) => ComposerModelOption | undefined;
  thinkingLevels(selected: ComposerModelOption): Promise<string[]> | string[];
}

function createLaunchModelSettings(options: {
  agentTypeId: string;
  label: string;
  invalidModelMessage: string;
  normalizeModel?: (model?: string) => string | undefined;
  readOnlyModelName?: (ref: ModelRef) => Promise<string | undefined>;
  loadCatalog(): Promise<LaunchModelCatalog>;
}) {
  async function choices(requestedModel?: string, requestedLevel?: string) {
    const [remembered, catalog] = await Promise.all([
      getAgentModelPreference(options.agentTypeId),
      options.loadCatalog(),
    ]);
    const preferredModel = (options.normalizeModel ? options.normalizeModel(requestedModel) : requestedModel || undefined)
      ?? (remembered ? modelRefValue(remembered) : undefined);
    const available = catalog.models.filter((model) => model.available !== false);
    const selected = available.find((model) => modelRefValue(model) === preferredModel)
      ?? catalog.fallbackModel?.(available)
      ?? available[0];
    if (selected) selected.selected = true;
    const selectedValue = selected ? modelRefValue(selected) : "";
    const thinkingLevels = selected ? await catalog.thinkingLevels(selected) : [];
    const preferredLevel = requestedLevel?.trim() || (selected ? await getAgentModelThinkingLevel(options.agentTypeId, selected) : undefined);
    const selectedThinkingLevel = preferredLevel && thinkingLevels.includes(preferredLevel) ? preferredLevel
      : thinkingLevels.includes("medium") ? "medium" : thinkingLevels[0] ?? "";
    return { models: catalog.models, selected, selectedValue, thinkingLevels, selectedThinkingLevel, connectedProvider: catalog.connectedProvider };
  }

  async function renderFooter(context: AgentLaunchFooterContext): Promise<string> {
    if (context.readOnly) {
      const rawModel = context.query.get("model") ?? undefined;
      const modelValue = options.normalizeModel ? options.normalizeModel(rawModel) : rawModel;
      const ref = modelValue ? parseModelRef(modelValue) : undefined;
      const modelName = ref && options.readOnlyModelName ? await options.readOnlyModelName(ref) : undefined;
      return renderReadOnlyLaunchModelSettings(modelValue, context.query.get("thinkingLevel") ?? undefined, modelName);
    }
    return renderLaunchModelSettings({
      ...context,
      agentTypeId: options.agentTypeId,
      ...await choices(context.query.get("model") ?? undefined, context.query.get("thinkingLevel") ?? undefined),
    });
  }

  /** Only available enabled models and supported thinking levels may reach the CLI. */
  async function prepare(parameters: JsonObject = {}): Promise<CliModelSettings> {
    const settings = { model: parameters.model, thinkingLevel: parameters.thinkingLevel };
    if (!Value.Check(settingsSchema, settings)) throw invalidArguments(`${options.label} model and thinkingLevel must be strings`);
    const model = options.normalizeModel ? options.normalizeModel(settings.model) : settings.model || undefined;
    const level = settings.thinkingLevel?.trim() || undefined;
    const selection = await choices(model, level);
    if (model && !selection.models.some((item) => modelRefValue(item) === model && item.available !== false)) {
      throw invalidArguments(options.invalidModelMessage);
    }
    if (level && !selection.thinkingLevels.includes(level)) {
      throw invalidArguments(`Unsupported ${options.label} thinking level`);
    }
    if (selection.selected) {
      await setAgentModelPreference(options.agentTypeId, { provider: selection.selected.provider, id: selection.selected.id }, selection.selectedThinkingLevel);
    }
    return { model: selection.selectedValue || undefined, thinkingLevel: selection.selectedThinkingLevel || undefined };
  }

  return { renderFooter, prepare };
}

export function createCliModelSettings(options: {
  agentTypeId: string; label: string;
  provider?: string;
  unavailableReason?(runtime: Awaited<ReturnType<typeof createPiModelRuntime>>, model: ModelRef): Promise<string | undefined>;
  mapThinkingLevel(level: string, mapped: string | null | undefined): string | undefined;
}) {
  return createLaunchModelSettings({
    agentTypeId: options.agentTypeId,
    label: options.label,
    invalidModelMessage: `Choose an available enabled ${options.label} model`,
    async loadCatalog() {
      const runtime = await createPiModelRuntime();
      const enabledModels = (await getEnabledModels()).filter((model) => !options.provider || model.provider === options.provider);
      const availability = await providerAvailability(runtime, enabledModels.map((model) => model.provider));
      const models: ComposerModelOption[] = await Promise.all(enabledModels.map(async (model) => {
        const unavailableReason = modelUnavailableReason(availability.get(model.provider)!, model, runtime)
          ?? await options.unavailableReason?.(runtime, model);
        return { ...model, name: model.label, selected: false, available: !unavailableReason, unavailableReason };
      }));
      return {
        models,
        connectedProvider: options.provider ? runtime.getProviderAuthStatus(options.provider).configured : hasConnectedModelProvider(runtime),
        async thinkingLevels(selected) {
          const selectedModel = runtime.getModel(selected.provider, selected.id);
          if (!selectedModel) return [];
          return [...new Set((await modelThinkingLevels(selected)).flatMap((level) => {
            const mapped = selectedModel.thinkingLevelMap?.[level];
            const thinkingLevel = options.mapThinkingLevel(level, mapped);
            return thinkingLevel === undefined ? [] : [thinkingLevel];
          }))];
        },
      };
    },
  });
}

function normalizeAntigravityModelRef(model?: string): string | undefined {
  const trimmed = model?.trim();
  if (!trimmed) return undefined;
  return trimmed.includes("::") ? trimmed : modelRefValue({ provider: "antigravity", id: trimmed });
}

export function createAntigravityModelSettings(options: { agentTypeId: string; label: string }) {
  return createLaunchModelSettings({
    agentTypeId: options.agentTypeId,
    label: options.label,
    invalidModelMessage: `Choose an available ${options.label} model`,
    normalizeModel: normalizeAntigravityModelRef,
    async readOnlyModelName(ref) {
      const catalog = await getAntigravityModelCatalog(await createPiModelRuntime());
      return catalog.models.find((model) => model.id === ref.id)?.name;
    },
    async loadCatalog() {
      const catalog = await getAntigravityModelCatalog(await createPiModelRuntime());
      return {
        models: catalog.models.map((model) => ({
          provider: "antigravity",
          id: model.id,
          name: model.name,
          selected: false,
          available: true,
        })),
        connectedProvider: catalog.connected,
        fallbackModel: (models) => models.find((model) => model.id === "gemini-4-neon")
          ?? (catalog.defaultModelId ? models.find((model) => model.id === catalog.defaultModelId) : undefined),
        thinkingLevels: (selected) => catalog.models.find((model) => model.id === selected.id)?.thinkingLevels ?? [],
      };
    },
  });
}
