import { openAcpClientCapabilities } from "./client-capabilities.ts";
import { createNativeHistoryStore, type NativeHistoryRow } from "@kintsugi/agent/server/native-history";
import type { BackgroundActivity } from "@kintsugi/agent/server/background-activity";
import { grantedNativeMcpTools } from "@kintsugi/builtin-agent/server/native-mcp";
import { currentNotificationTurn, finishNotificationTurn, sendTurnNotification, startNotificationTurn } from "@kintsugi/builtin-agent/server/native-notifications";
import { acpPromptResultSchema, acpSessionResultSchema, type AcpAuthMethod, type AcpNotification, type AcpPromptResult } from "@kintsugi/acp/protocol";
import { AcpRpcError, initializeAcp } from "@kintsugi/acp/rpc";
import { openWorkspaceAcpTransport, type WorkspaceAcpTransport } from "@kintsugi/acp/workspace";
import { agentKey } from "@kintsugi/agent/server/render-context";
import { renderSlashCommandCatalog } from "@kintsugi/agent/server/slash-commands";
import { listPromptOnlyTemplates } from "@kintsugi/agent/server/prompt-templates";
import { prepareCliAgentConnection, publishWorkspaceAgentBusy, revokeAgentMcp } from "@kintsugi/agent/server";
import { invalidArguments, isJsonObject, type JsonValue, type KintsugiEventBus } from "@kintsugi/core";
import type { NativeAgentRecord, NativeAgentRuntime } from "@kintsugi/native-agent/server";
import { createLivePresentation, type LiveRegion, type WorkspaceAgentInput } from "@kintsugi/shared";
import { workspaceRoot } from "@kintsugi/workspace";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { tokenTelemetry, type TelemetryCounter } from "@kintsugi/llm/server";
import { AcpApprovals } from "./approvals.ts";
import type { AcpDefinition } from "./definition.ts";
import { AcpConfiguration } from "./configuration.ts";
import { acpPrompt } from "./content.ts";
import { installAcpExecutable } from "./install.ts";
import { AcpTranscript } from "./transcript.ts";

const connectDeadlineMs = 15_000;
const promptDeadlineMs = 10 * 60_000;
const stopDeadlineMs = 5_000;
const maxFrameBytes = 1024 * 1024;

export interface GenericAcpRecord extends NativeAgentRecord {
  definition: AcpDefinition;
  sessionId?: string;
  usage?: { input: number; output: number; total: number };
}

interface RuntimeOptions {
  workspaceId: string;
  record: GenericAcpRecord;
  save(): void;
  events: KintsugiEventBus;
  regions(runtime: GenericAcpRuntime): LiveRegion[];
  launch?: typeof openWorkspaceAcpTransport;
  retainHistory?: boolean;
}

interface AcpTurn { previousKeys?: Set<string>; cancelled: boolean; promptSent: boolean; work?: Promise<void>; stopTimer?: ReturnType<typeof setTimeout> }

async function deadline<Result>(pending: Promise<Result>, ms: number, message: string): Promise<Result> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
      timer.unref();
    })]);
  } finally { clearTimeout(timer); }
}

export class GenericAcpRuntime implements NativeAgentRuntime {
  private readonly notices: string[] = [];
  readonly state = { notices: this.notices };
  readonly presentation: ReturnType<typeof createLivePresentation>;
  readonly approvals: AcpApprovals;
  readonly configuration = new AcpConfiguration();
  authMethods: AcpAuthMethod[] = [];
  manualAuthMethods: AcpAuthMethod[] = [];
  authUrl?: string;
  private imageSupported = false;
  private mcpGranted = false;
  private mcpLifetime?: AbortController;
  private clientLifetime?: AbortController;
  private clientCapabilities?: Awaited<ReturnType<typeof openAcpClientCapabilities>>;
  private operation?: AbortController;
  installActivity?: BackgroundActivity;
  private stopTelemetry?: () => Promise<void>;
  transcript = new AcpTranscript();
  failure?: Error;
  completionCatalog = "";
  private connection?: WorkspaceAcpTransport;
  private connecting?: Promise<void>;
  private active?: AcpTurn;
  private restoring = false;
  private disposed = false;
  private epoch = 0;
  private readonly received = new Set<string>();
  private readonly harnessCommands = new Set<string>();

  constructor(private readonly options: RuntimeOptions) {
    this.presentation = createLivePresentation(() => options.regions(this), 50);
    this.approvals = new AcpApprovals(() => this.presentation.invalidate(), () => {
      void options.events.emit("workspace_agent_attention_requested", { workspaceId: this.workspaceId, agentId: this.agentId })
        .catch(error => console.error("Could not signal ACP permission request", error));
      this.notifyTurn("permission");
    }, options.record.definition.persistentApprovals);
  }

  get workspaceId(): string { return this.options.workspaceId; }
  get agentId(): string { return this.record.id; }
  get record(): GenericAcpRecord { return this.options.record; }
  get isTurnRunning(): boolean { return Boolean(this.active); }
  get isBusy(): boolean { return this.isTurnRunning; }

  async systemPrompt(): Promise<string> { return "This ACP agent owns its instructions. Kintsugi does not set or read its system prompt."; }

  async refreshCompletionCatalog(): Promise<void> {
    const templates = await listPromptOnlyTemplates(this.workspaceId);
    const reserved = new Set(["new", "park", "name", "land", ...templates.map(template => template.name)]);
    const commands = this.configuration.commands.filter(command => !reserved.has(command.name)).map(command => ({
      kind: "builtin" as const, source: "acp" as const, name: command.name, trigger: `/${command.name}`, description: command.description ?? "ACP command", preserveArguments: true,
    }));
    this.harnessCommands.clear();
    for (const command of commands) this.harnessCommands.add(command.name);
    this.completionCatalog = renderSlashCommandCatalog(templates, [], "cli", commands);
    this.presentation.invalidate();
  }

  isHarnessCommand(text: string): boolean {
    const name = text.trim().match(/^\/(\S+)/)?.[1];
    return Boolean(name && this.harnessCommands.has(name));
  }

  async registerTelemetry(): Promise<void> {
    this.stopTelemetry = await tokenTelemetry().register({
      id: `acp:${this.workspaceId}:${this.agentId}`,
      read: async (): Promise<TelemetryCounter[]> => this.record.usage ? [{ id: this.agentId, provider: "acp", model: this.record.definition.name, usage: this.record.usage }] : [],
    });
  }

  delivered(requestId: string): boolean { return this.received.has(requestId); }

  private notice(message: string): void { if (this.state.notices.length < 20 && !this.state.notices.includes(message)) this.state.notices.push(message); }

  private onNotification(notification: AcpNotification): void {
    if (notification.method === "client/unsupportedRequest") {
      if (this.state.notices.length < 20) this.state.notices.push(`The ACP agent requested ${notification.requestMethod.slice(0, 100)}, which Kintsugi does not support.`);
    } else if (notification.sessionId === this.record.sessionId) {
      if (this.active?.promptSent || this.restoring) this.transcript.update(notification.update, this.restoring);
      this.configuration.update(notification.update);
      if (notification.update.sessionUpdate === "available_commands_update") void this.refreshCompletionCatalog().catch(error => console.error("Could not load ACP completions", error));
    }
    this.presentation.invalidate();
  }

  private async disconnect(): Promise<void> {
    this.epoch++;
    this.approvals.cancelAll();
    this.clientLifetime?.abort();
    this.clientLifetime = undefined;
    const client = this.clientCapabilities;
    this.clientCapabilities = undefined;
    const connection = this.connection;
    this.connection = undefined;
    this.mcpLifetime?.abort();
    this.mcpLifetime = undefined;
    const revokeMcp = this.mcpGranted;
    this.mcpGranted = false;
    try { await Promise.all([connection?.close(), client?.release()]); }
    finally { if (revokeMcp) await revokeAgentMcp(this.workspaceId, this.agentId); }
  }

  reconnect(authMethod?: string): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("ACP agent is closed"));
    if (this.connecting) return this.connecting;
    if (this.connection && !this.failure && !authMethod) return Promise.resolve();
    const connect = this.connect(authMethod);
    this.connecting = connect;
    void connect.then(() => { this.connecting = undefined; }, () => { this.connecting = undefined; });
    return connect;
  }

  private async connect(authMethod?: string): Promise<void> {
    await this.disconnect();
    if (this.disposed) throw new Error("ACP agent is closed");
    const epoch = this.epoch;
    const { definition } = this.record;
    this.failure = undefined;
    this.authUrl = undefined;
    this.configuration.reset();
    this.harnessCommands.clear();
    this.presentation.invalidate();
    const previousTranscript = this.transcript;
    try {
      const launch = this.options.launch ?? openWorkspaceAcpTransport;
      if (definition.fileAccess || definition.terminalAccess) {
        const lifetime = new AbortController();
        this.clientLifetime = lifetime;
        const capabilities = await openAcpClientCapabilities({
          workspaceId: this.workspaceId, definition,
          allows: sessionId => epoch === this.epoch && this.active?.promptSent === true && !this.active.cancelled && this.record.sessionId === sessionId,
          terminalStarted: (id, command) => { this.transcript.terminalStarted(id, command); this.presentation.invalidate(); },
          terminalEnded: (id, output, status) => { this.transcript.terminalEnded(id, output, status); this.presentation.invalidate(); },
        }, lifetime.signal);
        if (lifetime.signal.aborted) { await capabilities.release(); throw new Error("ACP agent is closed"); }
        this.clientCapabilities = capabilities;
        if (definition.terminalAccess && !capabilities.clientCapabilities.terminal) this.notice("The ACP terminal sandbox could not start. Terminal access is disabled.");
        if (definition.fileAccess && !capabilities.clientCapabilities.fs) this.notice("The rooted Workspace file helper is unavailable. ACP file access is disabled.");
      }
      const connection = await launch({
        workspaceId: this.workspaceId,
        label: definition.name,
        argv: [definition.command, ...definition.args],
        env: definition.env,
        maxFrameBytes,
        clientRequests: this.clientCapabilities?.requests,
        onNotification: note => { if (epoch === this.epoch) this.onNotification(note); },
        onFailed: error => {
          if (epoch !== this.epoch) return;
          this.failure = error;
          this.presentation.invalidate();
        },
        requestPermission: (request, signal) => epoch === this.epoch && this.active?.promptSent && !this.active.cancelled && request.sessionId === this.record.sessionId
          ? this.approvals.request(request, signal) : Promise.resolve(undefined),
      });
      if (epoch !== this.epoch || this.disposed) {
        await connection.close();
        throw new Error("ACP agent is closed");
      }
      this.connection = connection;
      const init = await deadline(initializeAcp(connection.rpc, this.clientCapabilities?.clientCapabilities), connectDeadlineMs, "ACP initialization timed out");
      const methods = (init.authMethods ?? []).slice(0, 20);
      this.authMethods = methods.filter(method => !method.type || method.type === "agent");
      this.manualAuthMethods = methods.filter(method => method.type === "terminal");
      this.imageSupported = init.agentCapabilities?.promptCapabilities?.image === true;
      if (authMethod) {
        if (!this.authMethods.some(method => method.id === authMethod)) throw invalidArguments("Choose an advertised ACP sign-in method");
        this.authUrl = authenticationLink(await deadline(connection.rpc.request("authenticate", { methodId: authMethod }), 120_000, "ACP authentication timed out"));
      }
      const mcpServers: JsonValue[] = [];
      if (definition.workspaceMcp && init.agentCapabilities?.mcpCapabilities?.http) {
        const lifetime = new AbortController();
        this.mcpLifetime = lifetime;
        const tools = await grantedNativeMcpTools(this.workspaceId, this.agentId, lifetime.signal);
        if (lifetime.signal.aborted) throw new Error("ACP agent is closed");
        this.mcpGranted = true;
        const mcp = await prepareCliAgentConnection(this.workspaceId, this.agentId, undefined, tools);
        if (epoch !== this.epoch || this.disposed) { await revokeAgentMcp(this.workspaceId, this.agentId); throw new Error("ACP agent is closed"); }
        mcpServers.push({ type: "http", name: "kintsugi", url: mcp.url, headers: [{ name: "Authorization", value: `Bearer ${mcp.token}` }] });
      }
      const params = { cwd: workspaceRoot, mcpServers };
      if (this.record.sessionId) {
        if (!init.agentCapabilities?.loadSession) throw invalidArguments("This agent cannot restore its previous session. Open a new ACP agent tab to start again.");
        this.restoring = true;
        this.transcript = new AcpTranscript();
        this.configuration.read(await deadline(connection.rpc.request("session/load", { ...params, sessionId: this.record.sessionId }), connectDeadlineMs, "Loading the ACP session timed out"));
        this.transcript.settle();
      } else {
        const result = await deadline(connection.rpc.request("session/new", params), connectDeadlineMs, "Creating the ACP session timed out");
        this.record.sessionId = Value.Parse(acpSessionResultSchema, result).sessionId;
        this.configuration.read(result);
        this.options.save();
      }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.failure = failure;
      if (failure instanceof AcpRpcError && failure.code === -32000) this.authUrl ??= authenticationLink(failure.data);
      this.transcript = previousTranscript;
      await this.disconnect().catch(closeError => console.error("Could not close the failed ACP connection", closeError));
      throw failure;
    } finally {
      this.restoring = false;
      this.presentation.invalidate();
    }
  }

  async send(input: WorkspaceAgentInput, requestId: string): Promise<void> {
    if (this.delivered(requestId)) return;
    if (this.active || this.operation) throw invalidArguments("Wait for the current ACP operation to finish");
    const turn: AcpTurn = { cancelled: false, promptSent: false };
    this.active = turn;
    startNotificationTurn(this, () => this.presentation.invalidate());
    this.publishBusy(true);
    try {
      await this.reconnect();
      if (turn.cancelled || this.disposed) { this.finish(turn); return; }
      const connection = this.connection!;
      const content = acpPrompt(input, this.imageSupported);
      this.received.add(requestId);
      if (this.received.size > 256) this.received.delete(this.received.values().next().value!);
      turn.previousKeys = new Set(this.transcript.items.map(item => item.key));
      this.transcript.user(content.text);
      this.presentation.invalidate();
      turn.promptSent = true;
      const prompt = connection.rpc.request("session/prompt", { sessionId: this.record.sessionId!, prompt: content.blocks });
      turn.work = this.awaitResult(turn, prompt);
    } catch (error) {
      this.finish(turn);
      throw error;
    }
  }

  private async awaitResult(turn: AcpTurn, pending: ReturnType<WorkspaceAcpTransport["rpc"]["request"]>): Promise<void> {
    try {
      const result = Value.Parse(acpPromptResultSchema, await deadline(pending, promptDeadlineMs, "ACP prompt timed out"));
      this.recordUsage(result);
      if (this.options.retainHistory && !turn.cancelled && result.stopReason !== "cancelled") {
        try { this.recordHistory(turn); } catch { console.error("Could not retain ACP search history"); }
      }
    } catch (error) {
      if (!this.disposed && !turn.cancelled) this.failure = error instanceof Error ? error : new Error(String(error));
      await this.disconnect().catch(closeError => console.error("Could not close the ACP connection", closeError));
    } finally { this.finish(turn); }
  }

  async stop(): Promise<void> {
    const turn = this.active;
    if (!turn || turn.cancelled) return;
    turn.cancelled = true;
    this.approvals.cancelAll();
    if (turn.work && this.record.sessionId) {
      this.connection?.rpc.notify("session/cancel", { sessionId: this.record.sessionId });
      turn.stopTimer = setTimeout(() => {
        void this.disconnect().catch(error => console.error("Could not stop the ACP process", error));
      }, stopDeadlineMs);
      turn.stopTimer.unref();
    }
    await this.clientCapabilities?.release().catch(error => console.error("Could not stop ACP terminals", error));
  }

  private publishBusy(busy: boolean): void {
    publishWorkspaceAgentBusy({ workspaceId: this.workspaceId, agentKey: agentKey(this.agentId), busy });
    this.presentation.invalidate();
  }

  private notifyTurn(reason: "permission" | "finished"): void {
    if (reason === "permission" && !currentNotificationTurn(this)?.armed) return;
    const subscription = finishNotificationTurn(this);
    if (subscription && !this.disposed) void sendTurnNotification(this, subscription, reason).catch(error => console.error("Could not send ACP notification", error));
  }

  private finish(turn: AcpTurn): void {
    if (this.active !== turn) return;
    clearTimeout(turn.stopTimer);
    this.active = undefined;
    this.approvals.cancelAll();
    this.transcript.settle();
    this.notifyTurn("finished");
    this.publishBusy(false);
    if (!this.disposed) void this.options.events.emit("workspace_agent_turn_finished", { workspaceId: this.workspaceId, agentId: this.agentId })
      .catch(error => console.error("Could not publish ACP turn completion", error));
  }

  private async exclusive<Result>(work: (signal: AbortSignal) => Promise<Result>): Promise<Result> {
    if (this.disposed || this.active || this.operation) throw invalidArguments("Wait for the current ACP operation to finish");
    const operation = new AbortController();
    this.operation = operation;
    try { return await work(operation.signal); }
    finally { this.operation = undefined; this.presentation.invalidate(); }
  }

  async authenticate(method: string): Promise<void> {
    if (!this.authMethods.some(option => option.id === method)) throw invalidArguments("Choose an advertised ACP sign-in method");
    return this.exclusive(async () => {
      await this.connecting?.catch(() => {}); // Retry the new connection with the selected method.
      await this.reconnect(method);
    });
  }

  async install(signal: AbortSignal): Promise<void> {
    if (!this.record.definition.installScript) throw invalidArguments("No install script is configured for this ACP agent");
    await this.exclusive(async abort => {
      await this.connecting?.catch(() => {});
      await this.disconnect();
      const activity: BackgroundActivity = { key: crypto.randomUUID(), kind: "install", title: "ACP install script", running: true, startedAt: Date.now(), details: {}, stoppable: true, opens: "inline" };
      this.installActivity = activity;
      this.presentation.invalidate();
      try {
        activity.result = await installAcpExecutable(this.workspaceId, this.record.definition, AbortSignal.any([signal, abort]));
        activity.details.Status = "Completed";
      } catch (error) {
        activity.details.Status = abort.aborted || signal.aborted ? "Stopped" : "Failed";
        throw error;
      } finally { activity.running = false; activity.stoppable = false; this.presentation.invalidate(); }
      this.state.notices.push("The ACP install script finished.");
      void this.reconnect().catch(() => {}); // Show sign-in or connection errors in the pane.
    });
  }

  async changeOption(kind: string, id: string, value: string): Promise<void> {
    await this.exclusive(async () => {
      await this.reconnect();
      const { method, params } = this.configuration.request(this.record.sessionId!, kind, id, value);
      const result = await deadline(this.connection!.rpc.request(method, params), connectDeadlineMs, "ACP configuration timed out")
        .catch(async error => { await this.disconnect(); throw error; });
      this.configuration.applied(kind, value, result);
    });
  }

  async stopTerminal(id: string): Promise<void> {
    if (!this.clientCapabilities) throw invalidArguments("ACP terminal is no longer available");
    await this.clientCapabilities.stopTerminal(id);
  }

  stopInstall(): void { if (this.installActivity?.running) this.operation?.abort(); }

  async configure(parameters: { model?: string; thinkingLevel?: string }): Promise<void> {
    const kind = parameters.model ? "model" : "thought_level";
    const value = parameters.model || parameters.thinkingLevel;
    const option = this.configuration.selections.find(selection => selection.id === kind);
    if (!option || !value) throw invalidArguments("Choose a configuration option advertised by the ACP agent");
    return this.changeOption(option.kind, option.id, value);
  }

  private recordHistory(turn: AcpTurn): void {
    const base = { agentId: this.agentId, title: this.record.title };
    createNativeHistoryStore().record(this.workspaceId, this.transcript.items.flatMap<NativeHistoryRow>(item => {
      if (turn.previousKeys?.has(item.key)) return [];
      if (item.type === "user" || item.type === "text") return [{ ...base, role: item.type === "user" ? "user" as const : "assistant" as const, text: item.text.slice(0, 12_000) }];
      if (item.type === "tool" && item.tool.resultText && (item.tool.status === "ok" || item.tool.status === "error")) return [{ ...base, role: "tool" as const, text: item.tool.resultText.slice(0, 12_000) }];
      return [];
    }));
  }

  private recordUsage(result: AcpPromptResult): void {
    const reported = result.usage;
    if (!reported) return;
    const count = (value?: number) => value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : 0;
    const usage = this.record.usage ?? { input: 0, output: 0, total: 0 };
    const input = count(reported.inputTokens);
    const output = count(reported.outputTokens);
    this.record.usage = { input: usage.input + input, output: usage.output + output, total: usage.total + (count(reported.totalTokens) || input + output) };
    this.options.save();
  }
  async rename(title: string): Promise<void> { this.record.title = title; this.options.save(); }
  close(): Promise<void> { return this.dispose(); }
  async dispose(): Promise<void> {
    this.disposed = true;
    this.operation?.abort();
    const turn = this.active;
    if (turn) { turn.cancelled = true; clearTimeout(turn.stopTimer); }
    await this.disconnect();
    // Await a launcher that started before close; its epoch check closes the resulting child.
    await this.connecting?.catch(() => {});
    await turn?.work;
    if (turn) this.finish(turn);
    await this.stopTelemetry?.();
    this.presentation.dispose();
  }
}

function authenticationLink(value: JsonValue | undefined): string | undefined {
  if (!isJsonObject(value)) return;
  const meta = isJsonObject(value._meta) ? value._meta : {};
  const candidate = value.authorizationUrl ?? value.url ?? meta.authorizationUrl ?? meta.url;
  if (!Value.Check(Type.String({ maxLength: 4096 }), candidate)) return;
  const url = URL.parse(candidate);
  return url?.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
}
