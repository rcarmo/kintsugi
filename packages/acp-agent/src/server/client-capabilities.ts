import { terminalProcessSession, type TerminalProcesses } from "@kintsugi/observable-terminal/server";
import { posix } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { AcpRpcOptions } from "@kintsugi/acp/rpc";
import { invalidArguments, shellQuote, withCommandSignal, type JsonObject } from "@kintsugi/core";
import { listFilesViews } from "@kintsugi/files/server/view-state";
import { runInWorkspace, workspaceRoot, workspaceTerminalProcesses } from "@kintsugi/workspace";
import type { AcpDefinition } from "./definition.ts";

const helper = "/opt/kintsugi/bin/kintsugi-workspace-helper";
const limit = 256 * 1024;
const pathSchema = Type.String({ minLength: 1, maxLength: 4096, pattern: "^[^\\x00]+$" });
const fileSchema = Type.Object({ sessionId: Type.String(), path: pathSchema, line: Type.Optional(Type.Integer({ minimum: 1 })), limit: Type.Optional(Type.Integer({ minimum: 0 })) });
const writeSchema = Type.Object({ sessionId: Type.String(), path: pathSchema, content: Type.String({ maxLength: limit, pattern: "^[^\\x00]*$" }) });
const terminalSchema = Type.Object({
  sessionId: Type.String(), command: pathSchema, cwd: Type.Optional(pathSchema),
  args: Type.Optional(Type.Array(Type.String({ maxLength: 4096, pattern: "^[^\\x00]*$" }), { maxItems: 64 })),
  env: Type.Optional(Type.Array(Type.Object({ name: Type.String(), value: Type.String() }), { maxItems: 0 })),
  outputByteLimit: Type.Optional(Type.Integer({ minimum: 1 })),
});
const terminalIdSchema = Type.Object({ sessionId: Type.String(), terminalId: Type.String() });

export function workspaceAcpPath(path: string): string {
  const normalized = posix.normalize(path);
  if (!posix.isAbsolute(path) || (normalized !== workspaceRoot && !normalized.startsWith(`${workspaceRoot}/`))) throw invalidArguments("ACP paths must be under /work");
  return normalized;
}

interface CapabilityOptions {
  workspaceId: string;
  definition: AcpDefinition;
  allows(sessionId: string): boolean;
  terminalStarted(id: string, command: string): void;
  terminalEnded(id: string, output: string, exitCode: number): void;
}

interface CapabilityServices {
  run?: typeof runInWorkspace;
  terminalProcesses?: Pick<TerminalProcesses, "start" | "state" | "waitForExit" | "stop" | "release">;
  hasOpenEditor?: (workspaceId: string) => boolean;
}

export async function openAcpClientCapabilities(options: CapabilityOptions, lifetime: AbortSignal, services: CapabilityServices = {}) {
  const { workspaceId, definition } = options;
  const processes = services.terminalProcesses ?? workspaceTerminalProcesses(workspaceId);
  const run = services.run ?? runInWorkspace;
  const hasOpenEditor = services.hasOpenEditor ?? (id => listFilesViews(id).some(view => view.path));
  const terminals = new Map<string, number>();
  const clientCapabilities: JsonObject = {};
  const requests: NonNullable<AcpRpcOptions["clientRequests"]> = new Map();
  const execute = (args: string[], signal: AbortSignal, stdin?: string) => run(workspaceId, {
    argv: [helper, ...args], workdir: workspaceRoot, user: "agent",
  }, { stdin, signal: AbortSignal.any([signal, lifetime, AbortSignal.timeout(10_000)]) });
  const probe = async (args: string[]) => {
    try { return (await execute(args, lifetime)).exitCode === 0; }
    catch { return false; } // A missing/older helper or unsupported sandbox grants no capability.
  };
  const allow = (sessionId: string) => {
    lifetime.throwIfAborted();
    if (!options.allows(sessionId)) throw invalidArguments("ACP client operations require the active Workspace session");
  };
  const file = (path: string) => {
    const absolute = workspaceAcpPath(path);
    // Native editor drafts live in the browser. Decline file RPCs while a Files editor
    // is open, including possible symlink aliases; never claim to read unsaved text.
    if (hasOpenEditor(workspaceId)) throw invalidArguments("Save and close open Files editors before using ACP file access");
    if (absolute === workspaceRoot) throw invalidArguments("Choose a text file under /work");
    return absolute.slice(workspaceRoot.length + 1);
  };
  const handlers = new Map(requests);
  if (definition.fileAccess && await probe(["acp-file-probe"])) {
    clientCapabilities.fs = { readTextFile: true, writeTextFile: true };
    handlers.set("fs/read_text_file", async (params, signal) => {
      const input = Value.Parse(fileSchema, params);
      allow(input.sessionId);
      const result = await execute(["acp-file-read", file(input.path)], signal);
      if (result.exitCode !== 0) throw invalidArguments("Could not read a bounded, UTF-8 Workspace text file");
      const content = result.stdout.toString();
      const from = (input.line ?? 1) - 1;
      return { content: input.line === undefined && input.limit === undefined ? content : content.split("\n").slice(from, input.limit === undefined ? undefined : from + input.limit).join("\n") };
    });
    handlers.set("fs/write_text_file", async (params, signal) => {
      const input = Value.Parse(writeSchema, params);
      allow(input.sessionId);
      if (Buffer.byteLength(input.content) > limit) throw invalidArguments("ACP text exceeds 256 KiB");
      if ((await execute(["acp-file-write", file(input.path)], signal, input.content)).exitCode !== 0) throw invalidArguments("Could not write a Workspace text file");
      return {};
    });
  }
  if (definition.terminalAccess && await probe(["acp-terminal", workspaceRoot, "/usr/bin/true"])) {
    clientCapabilities.terminal = true;
    handlers.set("terminal/create", async (params, signal) => {
      const input = Value.Parse(terminalSchema, params);
      allow(input.sessionId);
      signal.throwIfAborted();
      if (terminals.size >= 4) throw invalidArguments("Release an ACP terminal before creating another");
      const id = `acp-${crypto.randomUUID()}`;
      terminals.set(id, Math.min(input.outputByteLimit ?? limit, limit));
      const command = [helper, "acp-terminal", workspaceAcpPath(input.cwd ?? workspaceRoot), input.command, ...input.args ?? []].map(shellQuote).join(" ");
      try {
        await processes.start({ id, command, cwd: workspaceRoot, deadline: Date.now() + 10 * 60_000 });
        signal.throwIfAborted(); lifetime.throwIfAborted();
        options.terminalStarted(id, [input.command, ...input.args ?? []].join(" "));
        void exit(id, lifetime).catch(() => {
          if (!lifetime.aborted && terminals.has(id)) options.terminalEnded(id, "The terminal ended without a recorded exit", 1);
        });
        return { terminalId: id };
      } catch (error) {
        // A concurrent disconnect can release the ID before start finishes.
        terminals.delete(id);
        await processes.release(id);
        throw error;
      }
    });
    const terminal = (input: { sessionId: string; terminalId: string }) => {
      allow(input.sessionId);
      if (!terminals.has(input.terminalId)) throw invalidArguments("ACP terminal is not owned by this connection");
      return input.terminalId;
    };
    const exit = async (id: string, signal: AbortSignal) => {
      const ended = await withCommandSignal(AbortSignal.any([signal, lifetime]), () => processes.waitForExit(id));
      const status = ended.exitCode ?? (ended.aborted ? 130 : 1);
      options.terminalEnded(id, ended.output.text.slice(-limit), status);
      return { exitCode: status };
    };
    handlers.set("terminal/output", async params => {
      const id = terminal(Value.Parse(terminalIdSchema, params));
      const state = await processes.state(id);
      const capture = state.state === "running" ? await run(workspaceId, { argv: ["tmux", "capture-pane", "-p", "-S", "-1000", "-t", `${terminalProcessSession(id)}:0.0`], user: "agent" }) : undefined;
      const data = Buffer.from(state.state === "exited" ? state.output.text : capture?.stdout ?? "");
      const max = terminals.get(id) ?? limit;
      let start = Math.max(0, data.length - max);
      while (start < data.length && (data[start]! & 0xc0) === 0x80) start++;
      if (state.state !== "running" && state.state !== "exited") throw invalidArguments("ACP terminal is no longer available");
      const output: JsonObject = { output: data.subarray(start).toString(), truncated: state.state === "running" || data.length > max };
      if (state.state === "exited") {
        const exitCode = state.exitCode ?? (state.aborted ? 130 : 1);
        output.exitStatus = { exitCode };
        options.terminalEnded(id, state.output.text.slice(-limit), exitCode);
      }
      return output;
    });
    handlers.set("terminal/wait_for_exit", (params, signal) => exit(terminal(Value.Parse(terminalIdSchema, params)), signal));
    handlers.set("terminal/kill", async (params, signal) => { const id = terminal(Value.Parse(terminalIdSchema, params)); await processes.stop(id); await exit(id, signal); return {}; });
    handlers.set("terminal/release", async params => {
      const id = terminal(Value.Parse(terminalIdSchema, params));
      try { await processes.stop(id); await exit(id, lifetime); }
      finally { if (terminals.delete(id)) await processes.release(id); }
      return {};
    });
  }
  return {
    clientCapabilities, requests: handlers,
    async stopTerminal(id: string) {
      if (!terminals.has(id)) throw invalidArguments("ACP terminal is not owned by this connection");
      await processes.stop(id);
      const ended = await processes.state(id);
      if (ended.state === "exited") options.terminalEnded(id, ended.output.text.slice(-limit), ended.exitCode ?? 130);
    },
    async release() {
      const ids = [...terminals.keys()];
      terminals.clear();
      await Promise.all(ids.map(async id => { await processes.release(id); options.terminalEnded(id, "", 130); }));
    },
  };
}
