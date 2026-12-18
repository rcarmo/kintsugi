import { acpPromptResultSchema, acpSessionResultSchema, type AcpNotification } from "@kintsugi/acp/protocol";
import { initializeAcp } from "@kintsugi/acp/rpc";
import { openWorkspaceAcpTransport, type WorkspaceAcpTransport } from "@kintsugi/acp/workspace";
import { agentKey } from "@kintsugi/agent/server/render-context";
import { renderSlashCommandCatalog } from "@kintsugi/agent/server/slash-commands";
import { listPromptOnlyTemplates } from "@kintsugi/agent/server/prompt-templates";
import { publishWorkspaceAgentBusy } from "@kintsugi/agent/server";
import { invalidArguments, type KintsugiEventBus } from "@kintsugi/core";
import type { NativeAgentRecord, NativeAgentRuntime } from "@kintsugi/native-agent/server";
import { createLivePresentation, type LiveRegion, type WorkspaceAgentInput } from "@kintsugi/shared";
import { workspaceRoot } from "@kintsugi/workspace";
import { Value } from "typebox/value";
import { AcpApprovals } from "./approvals.ts";
import type { AcpDefinition } from "./definition.ts";
import { AcpTranscript } from "./transcript.ts";

const connectDeadlineMs = 15_000;
const promptDeadlineMs = 10 * 60_000;
const stopDeadlineMs = 5_000;
const maxFrameBytes = 1024 * 1024;

export interface GenericAcpRecord extends NativeAgentRecord {
  definition: AcpDefinition;
  sessionId?: string;
}

interface RuntimeOptions {
  workspaceId: string;
  record: GenericAcpRecord;
  save(): void;
  events: KintsugiEventBus;
  regions(runtime: GenericAcpRuntime): LiveRegion[];
  launch?: typeof openWorkspaceAcpTransport;
}

interface AcpTurn { cancelled: boolean; promptSent: boolean; work?: Promise<void>; stopTimer?: ReturnType<typeof setTimeout> }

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

  constructor(private readonly options: RuntimeOptions) {
    this.presentation = createLivePresentation(() => options.regions(this), 50);
    this.approvals = new AcpApprovals(() => this.presentation.invalidate(), () => {
      void options.events.emit("workspace_agent_attention_requested", { workspaceId: this.workspaceId, agentId: this.agentId })
        .catch(error => console.error("Could not signal ACP permission request", error));
    });
  }

  get workspaceId(): string { return this.options.workspaceId; }
  get agentId(): string { return this.record.id; }
  get record(): GenericAcpRecord { return this.options.record; }
  get isTurnRunning(): boolean { return Boolean(this.active); }
  get isBusy(): boolean { return this.isTurnRunning; }

  async systemPrompt(): Promise<string> { return "This ACP agent owns its instructions. Kintsugi does not set or read its system prompt."; }

  async refreshCompletionCatalog(): Promise<void> {
    this.completionCatalog = renderSlashCommandCatalog(await listPromptOnlyTemplates(this.workspaceId), [], "cli");
    this.presentation.invalidate();
  }

  delivered(requestId: string): boolean { return this.received.has(requestId); }

  private onNotification(notification: AcpNotification): void {
    if (notification.method === "client/unsupportedRequest") {
      if (this.state.notices.length < 20) this.state.notices.push(`The ACP agent requested ${notification.requestMethod.slice(0, 100)}, which Kintsugi does not support.`);
    } else if (notification.sessionId === this.record.sessionId && (this.active?.promptSent || this.restoring)) {
      this.transcript.update(notification.update, this.restoring);
    }
    this.presentation.invalidate();
  }

  private async disconnect(): Promise<void> {
    this.epoch++;
    this.approvals.cancelAll();
    const connection = this.connection;
    this.connection = undefined;
    await connection?.close();
  }

  reconnect(): Promise<void> {
    if (this.disposed) return Promise.reject(new Error("ACP agent is closed"));
    if (this.connecting) return this.connecting;
    if (this.connection && !this.failure) return Promise.resolve();
    const connect = this.connect();
    this.connecting = connect;
    void connect.then(() => { this.connecting = undefined; }, () => { this.connecting = undefined; });
    return connect;
  }

  private async connect(): Promise<void> {
    await this.disconnect();
    if (this.disposed) throw new Error("ACP agent is closed");
    const epoch = this.epoch;
    const { definition } = this.record;
    this.failure = undefined;
    this.presentation.invalidate();
    const previousTranscript = this.transcript;
    try {
      const launch = this.options.launch ?? openWorkspaceAcpTransport;
      const connection = await launch({
        workspaceId: this.workspaceId,
        label: definition.name,
        argv: [definition.command, ...definition.args],
        maxFrameBytes,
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
      const init = await deadline(initializeAcp(connection.rpc), connectDeadlineMs, "ACP initialization timed out");
      const params = { cwd: workspaceRoot, mcpServers: [] };
      if (this.record.sessionId) {
        if (!init.agentCapabilities?.loadSession) throw invalidArguments("This agent cannot restore its previous session. Open a new ACP agent tab to start again.");
        this.restoring = true;
        this.transcript = new AcpTranscript();
        await deadline(connection.rpc.request("session/load", { ...params, sessionId: this.record.sessionId }), connectDeadlineMs, "Loading the ACP session timed out");
        this.transcript.settle();
      } else {
        const result = await deadline(connection.rpc.request("session/new", params), connectDeadlineMs, "Creating the ACP session timed out");
        this.record.sessionId = Value.Parse(acpSessionResultSchema, result).sessionId;
        this.options.save();
      }
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.failure = failure;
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
    if (this.active) throw invalidArguments("Wait for this ACP turn to finish or stop it first");
    if (input.images.length || input.attachmentNotes.length || input.files?.length) throw invalidArguments("This ACP agent currently accepts text only");
    if (!input.text.trim() || input.text.length > 24_000) throw invalidArguments("Enter a text prompt of up to 24,000 characters");
    const turn: AcpTurn = { cancelled: false, promptSent: false };
    this.active = turn;
    this.publishBusy(true);
    try {
      await this.reconnect();
      if (turn.cancelled || this.disposed) { this.finish(turn); return; }
      const connection = this.connection!;
      this.received.add(requestId);
      if (this.received.size > 256) this.received.delete(this.received.values().next().value!);
      this.transcript.user(input.text);
      this.presentation.invalidate();
      turn.promptSent = true;
      const prompt = connection.rpc.request("session/prompt", { sessionId: this.record.sessionId!, prompt: [{ type: "text", text: input.text }] });
      turn.work = this.awaitResult(turn, prompt);
    } catch (error) {
      this.finish(turn);
      throw error;
    }
  }

  private async awaitResult(turn: AcpTurn, pending: ReturnType<WorkspaceAcpTransport["rpc"]["request"]>): Promise<void> {
    try {
      Value.Parse(acpPromptResultSchema, await deadline(pending, promptDeadlineMs, "ACP prompt timed out"));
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
  }

  private publishBusy(busy: boolean): void {
    publishWorkspaceAgentBusy({ workspaceId: this.workspaceId, agentKey: agentKey(this.agentId), busy });
    this.presentation.invalidate();
  }

  private finish(turn: AcpTurn): void {
    if (this.active !== turn) return;
    clearTimeout(turn.stopTimer);
    this.active = undefined;
    this.approvals.cancelAll();
    this.transcript.settle();
    this.publishBusy(false);
    if (!this.disposed) void this.options.events.emit("workspace_agent_turn_finished", { workspaceId: this.workspaceId, agentId: this.agentId })
      .catch(error => console.error("Could not publish ACP turn completion", error));
  }

  async configure(): Promise<void> { throw invalidArguments("Configure the model in the ACP executable; Kintsugi does not control it yet"); }
  async rename(title: string): Promise<void> { this.record.title = title; this.options.save(); }
  close(): Promise<void> { return this.dispose(); }
  async dispose(): Promise<void> {
    this.disposed = true;
    const turn = this.active;
    if (turn) { turn.cancelled = true; clearTimeout(turn.stopTimer); }
    await this.disconnect();
    // Await a launcher that started before close; its epoch check closes the resulting child.
    await this.connecting?.catch(() => {});
    await turn?.work;
    if (turn) this.finish(turn);
    this.presentation.dispose();
  }
}
