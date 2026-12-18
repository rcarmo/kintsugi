import { acpConfigChoices, acpSessionOptionsSchema, type AcpSessionOptions, type AcpSessionUpdate } from "@kintsugi/acp/protocol";
import { invalidArguments, type JsonObject, type JsonValue } from "@kintsugi/core";
import type { AgentStep } from "@kintsugi/agent/server/steps";
import { Type } from "typebox";
import { Value } from "typebox/value";

interface ConfigRequest { method: string; params: JsonObject }

interface Selection {
  kind: "config" | "model" | "mode";
  id: string;
  label: string;
  current: string;
  options: { value: string; label: string }[];
  boolean?: boolean;
}

export class AcpConfiguration {
  private state: AcpSessionOptions = {};
  steps: AgentStep[] = [];
  commands: { name: string; description?: string }[] = [];
  context: { used: number; size: number } | undefined;

  reset() { this.state = {}; this.steps = []; this.commands = []; this.context = undefined; }

  read(result: JsonValue): void {
    if (Value.Check(acpSessionOptionsSchema, result)) this.state = { ...this.state, ...result };
  }

  update(update: AcpSessionUpdate): void {
    switch (update.sessionUpdate) {
      case "config_option_update": this.state.configOptions = update.configOptions; break;
      case "current_mode_update": if (this.state.modes) this.state.modes.currentModeId = update.currentModeId; break;
      case "available_commands_update": this.commands = update.availableCommands.filter(command => /^[A-Za-z0-9_-]{1,64}$/.test(command.name)).slice(0, 100); break;
      case "plan": this.steps = update.entries.slice(0, 64).map(entry => ({ title: entry.content.slice(0, 360), status: entry.status === "completed" ? "done" : entry.status })); break;
      case "usage_update": this.context = update.size > 0 && update.used >= 0 ? { used: update.used, size: update.size } : undefined; break;
    }
  }

  get selections(): Selection[] {
    const configured: Selection[] = (this.state.configOptions ?? []).slice(0, 24).flatMap(option => {
      const boolean = Value.Check(Type.Boolean(), option.currentValue);
      if (!boolean && option.type !== "select") return [];
      const options = boolean
        ? [{ value: "true", label: "On" }, { value: "false", label: "Off" }]
        : acpConfigChoices(option).slice(0, 200).map(choice => ({ value: choice.value, label: choice.name }));
      return options.length ? [{ kind: "config", id: option.id, label: option.name, current: String(option.currentValue), options, boolean }] : [];
    });
    const { modes, models, configOptions } = this.state;
    if (models && !configOptions?.some(option => option.category === "model" || option.id === "model")) configured.push({ kind: "model", id: "model", label: "Model", current: models.currentModelId, options: models.availableModels.slice(0, 200).map(model => ({ value: model.modelId, label: model.name })) });
    if (modes && !configOptions?.some(option => option.category === "mode" || option.id === "mode")) configured.push({ kind: "mode", id: "mode", label: "Mode", current: modes.currentModeId, options: modes.availableModes.slice(0, 200).map(mode => ({ value: mode.id, label: mode.name })) });
    return configured;
  }

  request(sessionId: string, kind: string, id: string, value: string): ConfigRequest {
    const selected = this.selections.find(item => item.kind === kind && item.id === id);
    if (!selected || !selected.options.some(option => option.value === value)) throw invalidArguments("Choose an advertised ACP configuration option");
    switch (selected.kind) {
      case "mode": return { method: "session/set_mode", params: { sessionId, modeId: value } };
      case "model": return { method: "session/set_model", params: { sessionId, modelId: value } };
      case "config": return { method: "session/set_config_option", params: { sessionId, configId: id, value: selected.boolean ? value === "true" : value } };
    }
  }

  applied(kind: string, value: string, result: JsonValue) {
    this.read(result);
    if (kind === "mode" && this.state.modes) this.state.modes.currentModeId = value;
    if (kind === "model" && this.state.models) this.state.models.currentModelId = value;
  }
}
