import { isJsonObject } from "@kintsugi/core";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { AcpSessionUpdate } from "@kintsugi/acp/protocol";
import type { TranscriptItem, ToolView } from "@kintsugi/agent/server/transcript";

const maxItems = 240;
const maxText = 24_000;

export class AcpTranscript {
  private next = 0;
  readonly items: TranscriptItem[] = [];
  private readonly tools = new Map<string, ToolView>();

  private append(item: TranscriptItem): void {
    this.items.push(item);
    const overflow = this.items.length - maxItems;
    if (overflow > 0) {
      for (const removed of this.items.splice(0, overflow)) {
        if (removed.type === "tool") this.tools.delete(removed.tool.callId);
      }
    }
  }

  user(text: string): void { this.append({ key: `prompt-${++this.next}`, type: "user", text: text.slice(0, maxText), images: [] }); }

  update(update: AcpSessionUpdate, replay = false): void {
    switch (update.sessionUpdate) {
      case "user_message_chunk": {
        if (!replay) return; // the live prompt is already recorded at the send boundary
        const tail = this.items.at(-1);
        if (tail?.type === "user") tail.text = (tail.text + update.content.text).slice(0, maxText);
        else this.user(update.content.text);
        break;
      }
      case "agent_message_chunk":
      case "agent_thought_chunk": {
        const type = update.sessionUpdate === "agent_message_chunk" ? "text" : "thinking";
        const tail = this.items.at(-1);
        if (tail?.type === type && tail.live) tail.text = (tail.text + update.content.text).slice(0, maxText);
        else this.append({ key: `prose-${++this.next}`, type, live: true, final: type === "text", text: update.content.text.slice(0, maxText) });
        break;
      }
      case "tool_call":
      case "tool_call_update": {
        let tool = this.tools.get(update.toolCallId);
        if (!tool) {
          tool = { callId: update.toolCallId, name: "ACP tool", status: "running", args: {} };
          this.tools.set(update.toolCallId, tool);
          this.append({ key: `tool-${++this.next}`, type: "tool", tool });
        }
        if (update.title || update.name) tool.name = `ACP: ${(update.title || update.name)!.slice(0, 256)}`;
        if (update.status) tool.status = update.status === "completed" ? "ok" : update.status === "failed" ? "error" : "running";
        const input = update.rawInput ?? update.args;
        const output = update.rawOutput ?? update.content;
        if (input !== undefined) {
          const text = JSON.stringify(input);
          tool.args = text.length <= maxText && isJsonObject(input) ? input : { input: text.slice(0, maxText) };
        }
        if (output !== undefined) tool.resultText = (Value.Check(Type.String(), output) ? output : JSON.stringify(output)).slice(0, maxText);
        if (update.locations?.length) {
          const locations = update.locations.slice(0, 30).map(location => `${location.path.slice(0, 600)}${location.line === undefined ? "" : `:${location.line}`}`);
          tool.resultText = [tool.resultText, `Locations:\n${locations.join("\n")}`].filter(Boolean).join("\n\n").slice(0, maxText);
        }
        break;
      }
    }
  }

  terminalStarted(id: string, command: string): void {
    this.append({ key: id, type: "tool", tool: { callId: id, name: "bash", args: { command }, status: "running", terminalProcessId: id } });
  }

  terminalEnded(id: string, output: string, exitCode: number): void {
    const item = this.items.find(row => row.key === id);
    if (item?.type !== "tool" || item.tool.status !== "running") return;
    item.tool.status = exitCode === 0 ? "ok" : "error";
    item.tool.resultText = output;
  }

  settle(): void {
    for (const item of this.items) {
      if (item.type === "text" || item.type === "thinking") item.live = false;
      if (item.type === "tool" && item.tool.status === "running" && !item.tool.terminalProcessId) item.tool.status = "error";
    }
  }
}
