import { isJsonObject } from "@kintsugi/core";
import { isAgentStepsFinished, type AgentStep } from "@kintsugi/agent/server/steps";
import type { ToolView, TranscriptItem, WorkingTranscriptItem } from "@kintsugi/agent/server/transcript";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import type { AcpConfigOption, AcpPromptResult, AcpSessionUpdate } from "@kintsugi/acp/protocol";

export interface StoredImage {
  data: string;
  mediaType: string;
}

type TurnBlock =
  | { kind: "thought"; key: string; text: string }
  | { kind: "text"; key: string; text: string }
  | { kind: "tool"; key: string; tool: ToolView };

export interface AntigravityTurn {
  id: string;
  userText: string;
  images: StoredImage[];
  startedAt: number;
  completedAt?: number;
  steered?: boolean;
  stopped?: boolean;
  error?: string;
  blocks: TurnBlock[];
}

export interface QueuedAntigravityInput {
  id: string;
  text: string;
  images: StoredImage[];
}

export interface AntigravityCommandInfo {
  name: string;
  description: string;
}

const commandArgsSchema = Type.Object({
  CommandLine: Type.String(),
});

const readArgsSchema = Type.Object({
  Path: Type.String(),
  StartLine: Type.Optional(Type.Number()),
  EndLine: Type.Optional(Type.Number()),
});

const stepStatusSchema = Type.Union([
  Type.Literal("pending"),
  Type.Literal("in_progress"),
  Type.Literal("done"),
  Type.Literal("skipped"),
  Type.Literal("failed"),
]);

const updateStepsArgsSchema = Type.Object({
  steps: Type.Array(Type.Object({
    title: Type.String(),
    status: stepStatusSchema,
  })),
});

export function parseUpdateStepsTool(tool: ToolView): AgentStep[] | undefined {
  if (!Value.Check(updateStepsArgsSchema, tool.args)) return undefined;
  return tool.args.steps.map(step => ({ title: step.title, status: step.status }));
}
const textBlockSchema = Type.Object({
  type: Type.Literal("text"),
  text: Type.String(),
});

const imageBlockSchema = Type.Object({
  type: Type.Literal("image"),
  data: Type.String(),
  mimeType: Type.String(),
});

const outputTextSchema = Type.Object({
  output: Type.Optional(Type.String()),
  stdout: Type.Optional(Type.String()),
  text: Type.Optional(Type.String()),
  content: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
});

const binaryImageOutputPattern = /^Showing binary file of type (image\/[a-z0-9.+-]+)$/i;

export interface ImageDimensions {
  width: number;
  height: number;
}

export function imageDimensions(data: Uint8Array, mimeType: string): ImageDimensions | undefined {
  if (mimeType === "image/png" && data.length >= 24) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (mimeType === "image/gif" && data.length >= 10) {
    return { width: data[6]! | data[7]! << 8, height: data[8]! | data[9]! << 8 };
  }
  if (mimeType === "image/bmp" && data.length >= 26) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    return { width: Math.abs(view.getInt32(18, true)), height: Math.abs(view.getInt32(22, true)) };
  }
  if (mimeType === "image/webp" && data.length >= 30 && String.fromCharCode(...data.slice(12, 16)) === "VP8X") {
    return {
      width: 1 + data[24]! + (data[25]! << 8) + (data[26]! << 16),
      height: 1 + data[27]! + (data[28]! << 8) + (data[29]! << 16),
    };
  }
  if (mimeType === "image/jpeg") {
    for (let offset = 2; offset + 8 < data.length;) {
      if (data[offset] !== 0xff) break;
      const marker = data[offset + 1]!;
      const length = data[offset + 2]! << 8 | data[offset + 3]!;
      if (marker >= 0xc0 && marker <= 0xc3) {
        return { height: data[offset + 5]! << 8 | data[offset + 6]!, width: data[offset + 7]! << 8 | data[offset + 8]! };
      }
      offset += 2 + length;
    }
  }
  return undefined;
}

export function toolImageEntryId(callId: string): string {
  return `tool-${callId}`;
}

function toolStatus(status: string | undefined): ToolView["status"] {
  if (status === "in_progress" || status === "pending") return "running";
  if (status === "failed" || status === "error" || status === "cancelled") return "error";
  return "ok";
}

type ToolUpdate = Extract<AcpSessionUpdate, { sessionUpdate: "tool_call" | "tool_call_update" }>;

function readArgs(args: Static<typeof readArgsSchema>) {
  const path = args.Path;
  if (args.StartLine === undefined) return { path };
  if (args.EndLine === undefined) return { path, offset: args.StartLine };
  return { path, offset: args.StartLine, limit: args.EndLine - args.StartLine + 1 };
}

function normalizeToolCall(update: ToolUpdate) {
  const args = update.args ?? update.rawInput;
  if (update.name === "run_command" && Value.Check(commandArgsSchema, args)) {
    return { name: "bash", args: { command: args.CommandLine } };
  }
  if (update.name === "read_file" && Value.Check(readArgsSchema, args)) {
    return { name: "read", args: readArgs(args) };
  }
  return { name: update.name ?? update.title ?? "tool", args: args ?? {} };
}

function formatToolOutput(update: ToolUpdate): string {
  const { rawOutput, content } = update;
  if (Value.Check(Type.String(), rawOutput)) return rawOutput;
  if (Value.Check(outputTextSchema, rawOutput)) {
    const parts = [rawOutput.output, rawOutput.stdout, rawOutput.text, rawOutput.content, rawOutput.error].filter((part): part is string => Boolean(part));
    if (parts.length) return parts.join("\n");
  }
  if (Array.isArray(content) && content.length) {
    const texts = content.flatMap(entry => {
      if (Value.Check(textBlockSchema, entry)) return [entry.text];
      if (isJsonObject(entry) && Value.Check(textBlockSchema, entry.content)) return [entry.content.text];
      return [];
    });
    if (texts.length) return texts.join("\n");
  }
  if (rawOutput === undefined || rawOutput === null) return "";
  return JSON.stringify(rawOutput, null, 2);
}

function extractToolImages(update: ToolUpdate): StoredImage[] {
  if (!Array.isArray(update.content) || !update.content.length) return [];
  return update.content.flatMap(entry => {
    if (Value.Check(imageBlockSchema, entry)) return [{ data: entry.data, mediaType: entry.mimeType }];
    if (isJsonObject(entry) && Value.Check(imageBlockSchema, entry.content)) {
      return [{ data: entry.content.data, mediaType: entry.content.mimeType }];
    }
    return [];
  });
}

function binaryImageMimeType(resultText: string | undefined): string | undefined {
  const match = binaryImageOutputPattern.exec((resultText ?? "").trim());
  return match?.[1]?.toLowerCase();
}

function readImagePath(tool: ToolView): string | undefined {
  if (tool.name !== "read" || !isJsonObject(tool.args)) return undefined;
  return Value.Check(Type.String(), tool.args.path) && tool.args.path.trim() ? tool.args.path : undefined;
}

export class AntigravityState {
  turns: AntigravityTurn[] = [];
  queuedInputs: QueuedAntigravityInput[] = [];
  toolImages = new Map<string, StoredImage[]>();
  notices: string[] = [];
  configOptions: AcpConfigOption[] = [];
  commands: AntigravityCommandInfo[] = [];
  contextUsed: number | null = null;
  contextSize: number | null = null;
  inputTokens: number | null = null;
  outputTokens: number | null = null;
  private blockSequence = 0;

  reset(clearQueued = true): void {
    this.turns = [];
    if (clearQueued) this.queuedInputs = [];
    this.toolImages.clear();
    this.notices = [];
    this.contextUsed = null;
    this.contextSize = null;
    this.inputTokens = null;
    this.outputTokens = null;
  }

  readImageSource(callId: string): { path: string; mimeType: string } | undefined {
    const tool = this.findToolBlock(callId)?.tool;
    if (!tool || tool.status !== "ok") return undefined;
    const path = readImagePath(tool);
    const mimeType = binaryImageMimeType(tool.resultText);
    return path && mimeType ? { path, mimeType } : undefined;
  }

  setToolImage(callId: string, image: StoredImage, dimensions?: ImageDimensions): void {
    const tool = this.findToolBlock(callId)?.tool;
    if (!tool) return;
    this.toolImages.set(callId, [image]);
    tool.resultImages = [{
      entryId: toolImageEntryId(callId),
      contentIndex: 0,
      mimeType: image.mediaType,
      width: dimensions?.width,
      height: dimensions?.height,
    }];
  }

  startTurn(id: string, userText: string, images: StoredImage[]): AntigravityTurn {
    const turn: AntigravityTurn = { id, userText, images, startedAt: Date.now(), blocks: [] };
    this.turns.push(turn);
    return turn;
  }

  markSteered(turn: AntigravityTurn): void {
    turn.steered = true;
    turn.completedAt ??= Date.now();
  }

  private settleRunningTools(turn: AntigravityTurn, status: "ok" | "error"): void {
    for (const entry of this.turns) {
      if (entry !== turn && !entry.steered) continue;
      for (const block of entry.blocks) {
        if (block.kind === "tool" && block.tool.status === "running") {
          block.tool.status = status;
        }
      }
    }
  }

  finishTurn(turn: AntigravityTurn, result: AcpPromptResult): void {
    turn.completedAt ??= Date.now();
    if (!turn.steered) {
      if (result.stopReason === "cancelled") turn.stopped = true;
      this.settleRunningTools(turn, turn.stopped ? "error" : "ok");
    }
    if (result.usage) {
      const input = (result.usage.inputTokens ?? 0) + (result.usage.cachedReadTokens ?? 0) + (result.usage.cachedWriteTokens ?? 0);
      const output = (result.usage.outputTokens ?? 0) + (result.usage.thoughtTokens ?? 0);
      this.inputTokens = (this.inputTokens ?? 0) + input;
      this.outputTokens = (this.outputTokens ?? 0) + output;
    }
  }

  failTurn(turn: AntigravityTurn, error: string): void {
    turn.completedAt = Date.now();
    turn.error = error;
    this.settleRunningTools(turn, "error");
  }

  addNotice(notice: string): void {
    if (!this.notices.includes(notice)) this.notices.push(notice);
  }

  setConfigOptions(options: AcpConfigOption[] | undefined): void {
    if (options) this.configOptions = options;
  }

  applyUpdate(update: AcpSessionUpdate): boolean {
    switch (update.sessionUpdate) {
      case "current_mode_update":
      case "plan": return false;
      case "available_commands_update":
        this.commands = update.availableCommands.map(command => ({ name: command.name, description: command.description ?? "" }));
        return true;
      case "config_option_update":
        this.configOptions = update.configOptions;
        return false;
      case "usage_update":
        this.contextUsed = update.used;
        this.contextSize = update.size;
        return false;
      case "session_info_update":
        return false;
      case "user_message_chunk": {
        const last = this.turns.at(-1);
        if (last && last.blocks.length === 0 && last.completedAt === undefined) {
          last.userText += update.content.text;
        } else {
          if (last && last.completedAt === undefined) last.completedAt = Date.now();
          this.startTurn(`replay-${this.turns.length + 1}`, update.content.text, []);
        }
        return false;
      }
      case "agent_thought_chunk": {
        const turn = this.currentTurn();
        const last = turn.blocks.at(-1);
        if (last?.kind === "thought") last.text += update.content.text;
        else turn.blocks.push({ kind: "thought", key: `${turn.id}:thought:${++this.blockSequence}`, text: update.content.text });
        return false;
      }
      case "agent_message_chunk": {
        const turn = this.currentTurn();
        const last = turn.blocks.at(-1);
        if (last?.kind === "text") last.text += update.content.text;
        else turn.blocks.push({ kind: "text", key: `${turn.id}:text:${++this.blockSequence}`, text: update.content.text });
        return false;
      }
      case "tool_call":
      case "tool_call_update": {
        const existing = this.findToolBlock(update.toolCallId);
        const turn = this.currentTurn();
        const normalized = normalizeToolCall(update);
        const now = Date.now();
        let tool: ToolView;
        if (existing) {
          tool = existing.tool;
          if (update.name || (update.title && tool.name === "tool")) tool.name = normalized.name;
          if (update.args !== undefined || update.rawInput !== undefined) tool.args = normalized.args;
          if (update.status) tool.status = toolStatus(update.status);
          if (tool.status !== "running" && tool.issuedAt !== undefined && tool.durationMs === undefined) {
            tool.durationMs = Math.max(0, now - tool.issuedAt);
          }
        } else {
          tool = {
            callId: update.toolCallId,
            name: normalized.name,
            args: normalized.args,
            status: toolStatus(update.status ?? "in_progress"),
            issuedAt: now,
          };
          turn.blocks.push({ kind: "tool", key: `tool:${update.toolCallId}`, tool });
        }
        const output = formatToolOutput(update);
        if (output) tool.resultText = output;
        const inlineImages = extractToolImages(update);
        if (inlineImages.length) {
          this.toolImages.set(tool.callId, inlineImages);
          tool.resultImages = inlineImages.map((image, index) => {
            const dimensions = imageDimensions(Buffer.from(image.data.slice(0, 87_384), "base64"), image.mediaType);
            return {
              entryId: toolImageEntryId(tool.callId),
              contentIndex: index,
              mimeType: image.mediaType,
              width: dimensions?.width,
              height: dimensions?.height,
            };
          });
        } else if (tool.status === "ok" && !tool.resultImages?.length) {
          const mimeType = binaryImageMimeType(tool.resultText);
          if (mimeType && readImagePath(tool)) {
            tool.resultImages = [{ entryId: toolImageEntryId(tool.callId), contentIndex: 0, mimeType }];
          }
        }
        return false;
      }
    }
  }

  get currentSteps(): AgentStep[] {
    for (let turnIndex = this.turns.length - 1; turnIndex >= 0; turnIndex--) {
      const turn = this.turns[turnIndex]!;
      for (let blockIndex = turn.blocks.length - 1; blockIndex >= 0; blockIndex--) {
        const block = turn.blocks[blockIndex]!;
        if (block.kind !== "tool" || block.tool.name !== "update_steps" || block.tool.status === "error") continue;
        const steps = parseUpdateStepsTool(block.tool);
        if (!steps) continue;
        if (turnIndex < this.turns.length - 1 && isAgentStepsFinished(steps)) return [];
        return steps;
      }
    }
    return [];
  }

  private findToolBlock(toolCallId: string): Extract<TurnBlock, { kind: "tool" }> | undefined {
    for (let index = this.turns.length - 1; index >= 0; index--) {
      const found = this.turns[index]!.blocks.find((block): block is Extract<TurnBlock, { kind: "tool" }> => block.kind === "tool" && block.tool.callId === toolCallId);
      if (found) return found;
    }
    return undefined;
  }

  private currentTurn(): AntigravityTurn {
    const last = this.turns.at(-1);
    if (last) return last;
    return this.startTurn(`turn-${this.turns.length + 1}`, "", []);
  }
}

export function projectAntigravityTurns(
  turns: readonly AntigravityTurn[],
  running: boolean,
  queuedInputs: readonly QueuedAntigravityInput[] = [],
): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  turns.forEach((turn, turnIndex) => {
    const live = running && turn.completedAt === undefined && turnIndex === turns.length - 1;
    if (turn.userText || turn.images.length) {
      items.push({
        type: "user",
        key: `${turn.id}:user`,
        text: turn.userText,
        images: turn.images.map((_, index) => ({ entryId: turn.id, contentIndex: index })),
        timestamp: turn.startedAt,
      });
    }
    const activity: TranscriptItem[] = [];
    for (const [blockIndex, block] of turn.blocks.entries()) {
      const blockLive = live && blockIndex === turn.blocks.length - 1;
      if (block.kind === "thought") {
        if (block.text.trim()) activity.push({ type: "thinking", key: block.key, text: block.text, live: blockLive });
      } else if (block.kind === "text") {
        if (block.text.trim()) activity.push({ type: "text", key: block.key, text: block.text, final: false, live: blockLive });
      } else {
        activity.push({ type: "tool", key: block.key, tool: block.tool });
      }
    }
    const lastIndex = activity.findLastIndex(item => item.type !== "note");
    const final = !live && !turn.steered && !turn.stopped && !turn.error && activity[lastIndex]?.type === "text"
      ? activity.splice(lastIndex, 1)[0]
      : undefined;
    if (final?.type === "text") final.final = true;

    const working: WorkingTranscriptItem = {
      type: "working",
      key: `${turn.id}:working`,
      startedAt: turn.startedAt,
      items: activity,
      hasFinalAnswer: Boolean(final),
      live,
    };
    if (!live) {
      const endedAt = turn.completedAt ?? turn.startedAt;
      if (turn.stopped || turn.error) working.stoppedAt = endedAt;
      else working.completedAt = endedAt;
    }
    if (activity.length || live) items.push(working);
    if (final) items.push(final);
    if (turn.error) items.push({ type: "error", key: `${turn.id}:error`, text: turn.error });
  });
  for (const queued of queuedInputs) {
    items.push({
      type: "user",
      key: `queued-${queued.id}`,
      text: queued.text,
      images: queued.images.map((_, index) => ({ entryId: `queued-${queued.id}`, contentIndex: index })),
      queued: { submissionId: queued.id, mode: "followUp", stranded: !running },
    });
  }
  return items;
}
