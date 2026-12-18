import { createHash } from "node:crypto";
import { posix } from "node:path";
import { publishWorkspaceAgentBusy } from "@kintsugi/agent/server";
import type { BackgroundActivity } from "@kintsugi/agent/server/background-activity";
import type { BuiltinSlashCommand } from "@kintsugi/agent/server/builtin-slash-commands";
import { listPromptOnlyTemplates } from "@kintsugi/agent/server/prompt-templates";
import { renderSlashCommandCatalog } from "@kintsugi/agent/server/slash-commands";
import { createKeyedOperationQueue, invalidArguments, type KintsugiEventBus, type JsonObject, type JsonValue } from "@kintsugi/core";
import { modelRefValue, parseModelRef, recordSubscriptionInference, setAgentModelPreference, type ComposerModelOption } from "@kintsugi/llm/server";
import { createNativeAgents, type NativeAgentRuntime, type NativeAgentSendMode, type NativeAgentSendResult } from "@kintsugi/native-agent/server";
import { createLivePresentation, type WorkspaceAgentInput } from "@kintsugi/shared";
import { readFileInWorkspace, workspaceRoot } from "@kintsugi/workspace";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { acpConfigChoices, acpConfigResultSchema, acpPromptResultSchema, acpSessionResultSchema, type AcpNotification } from "@kintsugi/acp/protocol";
import { initializeAcp } from "@kintsugi/acp/rpc";
import { antigravityHostAppDataDirectory, loadAntigravityBackgroundActivities } from "./background.ts";
import { liveRegions } from "./render.ts";
import { agentTypeId, label, prepareAntigravity, settings } from "./setup.ts";
import { AntigravityState, imageDimensions, type AntigravityTurn, type StoredImage } from "./state.ts";
import { createAntigravityStore, type AntigravityAgentRecord } from "./store.ts";
import { openAntigravityTransport, type AntigravityTransport } from "./transport.ts";

const backgroundPollIntervalMs = 5000;
const maxToolImageBytes = 20 * 1024 * 1024;
const backgroundTools = new Set(["invoke_subagent", "manage_subagents", "run_command", "manage_task", "run_workflow", "schedule"]);

function inputDigest(input: WorkspaceAgentInput): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0, 16);
}

function promptTextFromInput(input: WorkspaceAgentInput): string {
  return [input.text, ...input.attachmentNotes].filter(Boolean).join("\n\n");
}

function stripProviderPrefix(model: string): string {
  return parseModelRef(model)?.id ?? model;
}

export class AntigravityRuntime implements NativeAgentRuntime {
  readonly state = new AntigravityState();
  backgroundActivities: BackgroundActivity[] = [];
  instructions = "";
  completionCatalog = "";
  failure?: Error;
  promptSuggestion?: string;
  private transport?: AntigravityTransport;
  private connecting?: Promise<void>;
  private templateNames = new Set<string>();
  private disposed = false;
  private running = false;
  private activeTurn?: AntigravityTurn;
  private backgroundDigest = "";
  private backgroundRefreshing = false;
  private backgroundTimer?: ReturnType<typeof setInterval>;
  private readonly inflightTurns = new Set<Promise<void>>();
  private readonly loadingToolImages = new Map<string, Promise<void>>();
  private readonly serialize = createKeyedOperationQueue();
  readonly presentation = createLivePresentation(() => liveRegions(this));

  private constructor(
    readonly workspaceId: string,
    readonly record: AntigravityAgentRecord,
    private readonly save: () => void,
    private readonly events: KintsugiEventBus,
  ) {}

  get agentId(): string { return this.record.id; }
  get isBusy(): boolean { return this.running; }
  get isTurnRunning(): boolean { return this.running; }

  get contextPercent(): number | null {
    if (this.state.contextUsed === null || !this.state.contextSize) return null;
    return this.state.contextUsed / this.state.contextSize * 100;
  }

  get selectedModelName(): string | undefined {
    const modelOption = this.state.configOptions.find(option => option.id === "model");
    if (!modelOption) return this.record.model ? stripProviderPrefix(this.record.model) : undefined;
    const current = acpConfigChoices(modelOption).find(choice => choice.value === modelOption.currentValue);
    return current?.name ?? (Value.Check(Type.String(), modelOption.currentValue) ? modelOption.currentValue : undefined);
  }

  get selection() {
    const modelOption = this.state.configOptions.find(option => option.id === "model");
    const thoughtOption = this.state.configOptions.find(option => option.id === "thought_level");
    const models: ComposerModelOption[] = acpConfigChoices(modelOption).map(choice => ({
      provider: "antigravity",
      id: choice.value,
      name: choice.name,
      selected: choice.value === modelOption?.currentValue,
    }));
    const thinkingLevels = acpConfigChoices(thoughtOption).map(choice => choice.value);
    const thinkingLevel = Value.Check(Type.String(), thoughtOption?.currentValue) ? thoughtOption.currentValue : this.record.thinkingLevel ?? "";
    return { models, thinkingLevels, thinkingLevel };
  }

  async systemPrompt(): Promise<string> {
    return this.instructions;
  }

  private setRunning(running: boolean): void {
    if (this.running === running) return;
    this.running = running;
    publishWorkspaceAgentBusy({ workspaceId: this.workspaceId, agentKey: `agent:${this.agentId}`, busy: running });
    this.syncBackgroundPolling();
    void this.refreshBackground();
    if (!running) {
      void this.events.emit("workspace_agent_turn_finished", { workspaceId: this.workspaceId, agentId: this.agentId })
        .catch(error => console.error("Could not publish Antigravity turn completion", error));
      void this.refreshCompletionCatalog()
        .catch(error => console.error("Could not refresh Antigravity completions", error));
    }
    this.presentation.invalidate();
  }

  private clearBackgroundPolling(): void {
    if (!this.backgroundTimer) return;
    clearInterval(this.backgroundTimer);
    this.backgroundTimer = undefined;
  }

  private syncBackgroundPolling(): void {
    const shouldPoll = !this.disposed && Boolean(this.record.sessionId) && (this.running || this.backgroundActivities.some(activity => activity.running));
    if (shouldPoll && !this.backgroundTimer) {
      this.backgroundTimer = setInterval(() => {
        void this.refreshBackground();
      }, backgroundPollIntervalMs);
      this.backgroundTimer.unref();
    } else if (!shouldPoll) {
      this.clearBackgroundPolling();
    }
  }

  async refreshBackground(): Promise<void> {
    if (this.disposed || !this.record.sessionId || this.backgroundRefreshing) return;
    this.backgroundRefreshing = true;
    try {
      const activities = await loadAntigravityBackgroundActivities(
        antigravityHostAppDataDirectory(this.agentId),
        this.record.sessionId,
        this.state.turns,
      );
      if (this.disposed) return;
      const digest = JSON.stringify(activities);
      if (digest !== this.backgroundDigest) {
        this.backgroundActivities = activities;
        this.backgroundDigest = digest;
        this.presentation.invalidate();
      }
    } catch (error) {
      console.error("Could not refresh Antigravity background activities", error);
    } finally {
      this.backgroundRefreshing = false;
      this.syncBackgroundPolling();
    }
  }

  async refreshCompletionCatalog(): Promise<void> {
    const templates = await listPromptOnlyTemplates(this.workspaceId);
    this.templateNames = new Set(templates.map(template => template.name));
    const handledElsewhere = new Set(["new", "name", "park"]);
    const nativeCommands: BuiltinSlashCommand[] = this.state.commands
      .filter(command => !handledElsewhere.has(command.name) && !this.templateNames.has(command.name))
      .map(command => ({
        kind: "builtin",
        source: "antigravity",
        name: command.name,
        trigger: `/${command.name}`,
        description: command.description,
        preserveArguments: true,
      }));
    this.completionCatalog = renderSlashCommandCatalog(templates, [], "cli", nativeCommands);
    this.presentation.invalidate();
  }

  isAntigravityCommand(text: string): boolean {
    const name = text.trim().match(/^\/(\S+)/)?.[1];
    return Boolean(name && !this.templateNames.has(name) && this.state.commands.some(command => command.name === name));
  }

  static async open(workspaceId: string, record: AntigravityAgentRecord, save: () => void, events: KintsugiEventBus): Promise<AntigravityRuntime> {
    const runtime = new AntigravityRuntime(workspaceId, record, save, events);
    await runtime.connect();
    return runtime;
  }

  async reconnect(): Promise<void> {
    await this.connect();
  }

  private connect(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("Antigravity Agent is closed"));
    if (this.transport && !this.failure) return Promise.resolve();
    return this.connecting ??= (async () => {
      try {
        const previous = this.transport;
        this.transport = undefined;
        await previous?.close();
        this.failure = undefined;

        const prepared = await prepareAntigravity(this.workspaceId, this.agentId);
        this.instructions = prepared.instructions;

        const transport = await openAntigravityTransport(
          this.workspaceId,
          this.agentId,
          notification => this.handleNotification(notification),
          error => {
            if (this.disposed || this.transport !== transport) return;
            this.failure = error;
            this.activeTurn = undefined;
            this.setRunning(false);
            this.presentation.invalidate();
          },
        );
        this.transport = transport;

        await initializeAcp(transport.rpc);

        const mcpServers: JsonValue[] = [{
          type: "http",
          name: "kintsugi",
          url: prepared.mcp.url,
          headers: [{ name: "Authorization", value: `Bearer ${prepared.mcp.token}` }],
        }];

        if (this.record.sessionId) {
          this.state.reset(false);
          const loaded = await transport.rpc.request("session/load", {
            sessionId: this.record.sessionId,
            cwd: workspaceRoot,
            mcpServers,
          });
          if (Value.Check(acpConfigResultSchema, loaded)) {
            this.state.setConfigOptions(loaded.configOptions);
          }
          const last = this.state.turns.at(-1);
          if (last && last.completedAt === undefined) last.completedAt = Date.now();
        } else {
          await this.startSession(transport, mcpServers);
        }

        await this.syncSavedSelections(transport);
        await this.refreshCompletionCatalog();
        await this.refreshBackground();
        this.presentation.invalidate();
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        const transport = this.transport;
        this.transport = undefined;
        this.failure = failure;
        this.presentation.invalidate();
        await transport?.close().catch(closeError => console.error("Could not close the failed Antigravity connection", closeError));
        throw failure;
      } finally {
        this.connecting = undefined;
      }
    })();
  }

  private async startSession(transport: AntigravityTransport, mcpServers: JsonValue[]): Promise<void> {
    const result = Value.Parse(acpSessionResultSchema, await transport.rpc.request("session/new", {
      cwd: workspaceRoot,
      mcpServers,
      _meta: { antigravity: { systemPrompt: { append: this.instructions } } },
    }));
    this.record.sessionId = result.sessionId;
    this.state.setConfigOptions(result.configOptions);
    this.save();
  }

  private async syncSavedSelections(transport: AntigravityTransport): Promise<void> {
    if (this.record.model) {
      const targetModel = stripProviderPrefix(this.record.model);
      const modelOption = this.state.configOptions.find(option => option.id === "model");
      if (modelOption && modelOption.currentValue !== targetModel && acpConfigChoices(modelOption).some(choice => choice.value === targetModel)) {
        const updated = Value.Parse(acpConfigResultSchema, await transport.rpc.request("session/set_config_option", {
          sessionId: this.record.sessionId,
          configId: "model",
          value: targetModel,
        }));
        this.state.setConfigOptions(updated.configOptions);
      }
    }
    if (this.record.thinkingLevel) {
      const thoughtOption = this.state.configOptions.find(option => option.id === "thought_level");
      if (thoughtOption && thoughtOption.currentValue !== this.record.thinkingLevel && acpConfigChoices(thoughtOption).some(choice => choice.value === this.record.thinkingLevel)) {
        const updated = Value.Parse(acpConfigResultSchema, await transport.rpc.request("session/set_config_option", {
          sessionId: this.record.sessionId,
          configId: "thought_level",
          value: this.record.thinkingLevel,
        }));
        this.state.setConfigOptions(updated.configOptions);
      }
    }
    this.syncRecordFromConfigOptions();
    this.save();
  }

  private syncRecordFromConfigOptions(): void {
    const modelOption = this.state.configOptions.find(option => option.id === "model");
    const thoughtOption = this.state.configOptions.find(option => option.id === "thought_level");
    if (Value.Check(Type.String({ minLength: 1 }), modelOption?.currentValue)) this.record.model = modelRefValue({ provider: "antigravity", id: modelOption.currentValue });
    if (Value.Check(Type.String({ minLength: 1 }), thoughtOption?.currentValue)) this.record.thinkingLevel = thoughtOption.currentValue;
    else if (modelOption) delete this.record.thinkingLevel;
  }

  private handleNotification(notification: AcpNotification): void {
    if (notification.method === "client/unsupportedRequest") {
      this.state.addNotice(`Antigravity requested ${notification.requestMethod}, which Kintsugi does not support yet.`);
      this.presentation.invalidate();
      return;
    }
    if (notification.sessionId !== this.record.sessionId) return;
    const commandsChanged = this.state.applyUpdate(notification.update);
    if (commandsChanged) void this.refreshCompletionCatalog().catch(() => {});
    if (notification.update.sessionUpdate === "tool_call" || notification.update.sessionUpdate === "tool_call_update") {
      if (notification.update.name && backgroundTools.has(notification.update.name)) {
        void this.refreshBackground();
      }
      this.ensureReadImageLoaded(notification.update.toolCallId);
    }
    this.presentation.invalidate();
  }

  private ensureReadImageLoaded(callId: string): Promise<void> | undefined {
    if (this.disposed || this.state.toolImages.has(callId)) return undefined;
    const existing = this.loadingToolImages.get(callId);
    if (existing) return existing;
    const source = this.state.readImageSource(callId);
    if (!source) return undefined;
    const resolved = posix.isAbsolute(source.path) ? source.path : posix.resolve(workspaceRoot, source.path);
    const task = (async () => {
      try {
        const bytes = await readFileInWorkspace(this.workspaceId, { user: "agent", path: resolved }, { maxBytes: maxToolImageBytes });
        if (this.disposed) return;
        this.state.setToolImage(callId, { data: bytes.toString("base64"), mediaType: source.mimeType }, imageDimensions(bytes, source.mimeType));
        this.presentation.invalidate();
      } catch (error) {
        console.error(`Could not read Antigravity tool image ${resolved}`, error);
      } finally {
        this.loadingToolImages.delete(callId);
      }
    })();
    this.loadingToolImages.set(callId, task);
    return task;
  }

  async readToolImage(callId: string, index: number): Promise<StoredImage | undefined> {
    const cached = this.state.toolImages.get(callId)?.[index];
    if (cached) return cached;
    if (index !== 0) return undefined;
    await this.ensureReadImageLoaded(callId);
    return this.state.toolImages.get(callId)?.[index];
  }

  private async requireTransport(): Promise<AntigravityTransport> {
    await this.connect();
    if (!this.transport) throw new Error("Antigravity is not connected");
    return this.transport;
  }

  private dispatchPrompt(transport: AntigravityTransport, id: string, text: string, images: StoredImage[], steering: boolean): void {
    if (steering && this.activeTurn) this.state.markSteered(this.activeTurn);

    const prompt: JsonObject[] = [];
    if (text) prompt.push({ type: "text", text });
    for (const image of images) prompt.push({ type: "image", data: image.data, mimeType: image.mediaType });

    const turn = this.state.startTurn(id, text, images);
    this.activeTurn = turn;
    this.setRunning(true);
    this.presentation.invalidate();

    const run = (async () => {
      try {
        const result = Value.Parse(acpPromptResultSchema, await transport.rpc.request("session/prompt", {
          sessionId: this.record.sessionId,
          prompt,
        }));
        recordSubscriptionInference("antigravity");
        this.state.finishTurn(turn, result);
        if (this.activeTurn === turn && result.stopReason !== "cancelled" && !this.disposed && !this.failure && this.transport === transport) {
          const next = this.state.queuedInputs.shift();
          if (next) this.dispatchPrompt(transport, next.id, next.text, next.images, false);
        }
      } catch (error) {
        this.state.failTurn(turn, error instanceof Error ? error.message : String(error));
      } finally {
        if (this.activeTurn === turn) {
          this.activeTurn = undefined;
          this.setRunning(false);
        } else {
          this.presentation.invalidate();
        }
      }
    })();
    this.inflightTurns.add(run);
    void run.finally(() => this.inflightTurns.delete(run));
  }

  async rename(title: string): Promise<void> {
    this.record.title = title;
    this.save();
    await this.events.emit("workspace_agent_title_changed", { workspaceId: this.workspaceId, agentId: this.agentId, title });
  }

  async send(input: WorkspaceAgentInput, requestId: string, options: { mode?: NativeAgentSendMode } = {}): Promise<NativeAgentSendResult> {
    return this.serialize("input", async () => {
      const digest = inputDigest(input);
      const previous = this.record.submissions.find(entry => entry.id === requestId);
      if (previous) {
        if (previous.digest !== digest) throw invalidArguments("Request ID was already used with a different message");
        return this.state.queuedInputs.some(entry => entry.id === requestId) ? { submissionId: requestId } : {};
      }

      const transport = await this.requireTransport();

      const text = promptTextFromInput(input);
      const images: StoredImage[] = input.images.map(image => ({ data: image.data, mediaType: image.mimeType }));
      const mode = options.mode ?? "steer";

      this.record.submissions.push({ id: requestId, digest });
      this.save();

      if (this.running && mode !== "steer") {
        this.state.queuedInputs.push({ id: requestId, text, images });
        this.presentation.invalidate();
        return { submissionId: requestId };
      }

      this.dispatchPrompt(transport, requestId, text, images, this.running);
      return {};
    });
  }

  async cancelQueuedInput(submissionId: string): Promise<boolean> {
    return this.serialize("input", async () => {
      const index = this.state.queuedInputs.findIndex(entry => entry.id === submissionId);
      if (index === -1) return false;
      this.state.queuedInputs.splice(index, 1);
      this.presentation.invalidate();
      return true;
    });
  }

  async steerQueuedInput(submissionId: string): Promise<boolean> {
    return this.serialize("input", async () => {
      if (!this.state.queuedInputs.some(entry => entry.id === submissionId)) return false;
      const transport = await this.requireTransport();
      const index = this.state.queuedInputs.findIndex(entry => entry.id === submissionId);
      if (index === -1) return false;
      if (this.running) {
        const [item] = this.state.queuedInputs.splice(index, 1);
        this.dispatchPrompt(transport, item!.id, item!.text, item!.images, true);
        return true;
      }
      const next = this.state.queuedInputs.shift()!;
      this.dispatchPrompt(transport, next.id, next.text, next.images, false);
      return true;
    });
  }

  async stop(): Promise<void> {
    if (!this.running || !this.transport || !this.record.sessionId) return;
    this.transport.rpc.notify("session/cancel", { sessionId: this.record.sessionId });
    await Promise.allSettled([...this.inflightTurns]);
  }

  async configure(parameters: { model?: string; thinkingLevel?: string }): Promise<void> {
    await this.serialize("configure", async () => {
      if (this.running) throw invalidArguments("Wait for Antigravity to finish before changing model settings");
      const transport = await this.requireTransport();

      if (parameters.model) {
        const target = stripProviderPrefix(parameters.model.trim());
        const modelOption = this.state.configOptions.find(option => option.id === "model");
        if (!acpConfigChoices(modelOption).some(choice => choice.value === target)) {
          throw invalidArguments(`Unsupported Antigravity model: ${target}`);
        }
        const updated = Value.Parse(acpConfigResultSchema, await transport.rpc.request("session/set_config_option", {
          sessionId: this.record.sessionId,
          configId: "model",
          value: target,
        }));
        this.state.setConfigOptions(updated.configOptions);
      }
      if (parameters.thinkingLevel) {
        const target = parameters.thinkingLevel.trim();
        const thoughtOption = this.state.configOptions.find(option => option.id === "thought_level");
        if (!acpConfigChoices(thoughtOption).some(choice => choice.value === target)) {
          throw invalidArguments(`Unsupported Antigravity thinking level: ${target}`);
        }
        const updated = Value.Parse(acpConfigResultSchema, await transport.rpc.request("session/set_config_option", {
          sessionId: this.record.sessionId,
          configId: "thought_level",
          value: target,
        }));
        this.state.setConfigOptions(updated.configOptions);
      }
      this.syncRecordFromConfigOptions();
      const savedModel = this.record.model ? parseModelRef(this.record.model) : undefined;
      if (savedModel) await setAgentModelPreference(agentTypeId, savedModel, this.record.thinkingLevel);
      this.save();
      this.presentation.invalidate();
    });
  }

  async newConversation(): Promise<void> {
    await this.serialize("new", async () => {
      if (this.running) throw invalidArguments("Wait for Antigravity to finish before starting a new conversation");
      const transport = await this.requireTransport();
      const prepared = await prepareAntigravity(this.workspaceId, this.agentId);
      this.instructions = prepared.instructions;
      this.state.reset();
      this.backgroundActivities = [];
      this.backgroundDigest = "";
      this.clearBackgroundPolling();
      await this.startSession(transport, [{
        type: "http",
        name: "kintsugi",
        url: prepared.mcp.url,
        headers: [{ name: "Authorization", value: `Bearer ${prepared.mcp.token}` }],
      }]);
      await this.syncSavedSelections(transport);
      this.presentation.invalidate();
    });
  }

  async close(): Promise<void> {
    await this.dispose();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.clearBackgroundPolling();
    const transport = this.transport;
    this.transport = undefined;
    this.setRunning(false);
    await transport?.close();
  }
}

export function createAntigravityAgents(getEvents: () => KintsugiEventBus) {
  return createNativeAgents<AntigravityAgentRecord, AntigravityRuntime>({
    store: createAntigravityStore,
    settings,
    newRecord: selected => ({
      id: crypto.randomUUID(),
      title: label,
      sessionId: "",
      model: selected.model,
      thinkingLevel: selected.thinkingLevel,
      submissions: [],
    }),
    open: (workspaceId, record, save, events) => AntigravityRuntime.open(workspaceId, record, save, events),
  }, getEvents);
}
