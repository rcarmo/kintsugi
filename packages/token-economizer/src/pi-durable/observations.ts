import { runIdentity } from "./run-identity.ts";
// SPDX-License-Identifier: Apache-2.0
import type { Tx } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { runnerVerdict, statusOfTests } from "../core/loopguard/verification.ts";
import { contentText } from "@earendil-works/pi-ai";
import { defineExtension, hook, LiveDoc, NestedCallDoc, ToolResultEntry, ToolTask, type ConversationId, type Harness, type LiveState, type TaskId } from "@earendil-works/pi-durable";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { observingWork, type Policy } from "../core/config.ts";
import { makeObservation, redact } from "../core/observations.ts";
import { sessionKey } from "../core/sessions.ts";
import type { Observation } from "../core/types.ts";
import { ObservationsDoc, ToolMetadataBuffer, ToolMetadataDoc, type ToolMetadata } from "./documents.ts";
import type { HostDomain, HostSession, ToolResultData } from "./domain.ts";
const liveResultSchema = Type.Array(Type.Object({taskId:Type.Optional(Type.Number()),details:Type.Optional(Type.Unknown())}));
const nestedSchema = Type.Object({isError:Type.Boolean(),structuredOutput:Type.Optional(Type.Unknown()),details:Type.Optional(Type.Unknown()),diagnostics:Type.Array(Type.Object({message:Type.String(),code:Type.Optional(Type.String())}))});
const observationLimit = 256;
const observationBytes = 512 * 1024;
const encoder = new TextEncoder();
const metadataLifetimeMs = 3_600_000;
const metadataLimit = 64;

/** Keep recent receipts for recovery; learning gets the canonical transcript separately. */
export function trimObservations(state:{observations:Observation[];ids:string[]}) {
  let bytes = 0, first = state.observations.length;
  for (let i = first-1;i >= Math.max(0,state.observations.length-observationLimit);i--) {
    bytes += encoder.encode(JSON.stringify(state.observations[i])).byteLength+1;
    if (bytes > observationBytes) break;
    first = i;
  }
  if (first) state.observations = state.observations.slice(first);
  if (state.ids.length > observationLimit) state.ids = state.ids.slice(-observationLimit);
}

export function createCommittedObservations(options: {harness:() => Harness;domain:HostDomain;policy:(key:string) => Policy;onObservation:(host:HostSession,observation:Observation,live:boolean) => Promise<void>;onLive?:(conversationId:ConversationId,live:LiveState) => Promise<void>;onActivity?:(conversationId:ConversationId,at:number) => Promise<void>;onError:(error:Error) => void}) {
  let tail: Promise<void> = Promise.resolve();
  const tracked = new Set<TaskId>();
  function track(id:TaskId) {
    tracked.add(id);
    if (tracked.size > metadataLimit) tracked.delete(tracked.values().next().value!);
  }
  function trimMetadata(items:Record<string,ToolMetadata>,now:number) {
    let total = 0;
    const newest = Object.entries(items).reverse();
    for (const [index,[id,item]] of newest.entries()) {
      total += encoder.encode(JSON.stringify(item)).byteLength+32;
      if (index >= metadataLimit || total > 512*1024 || now-item.at >= metadataLifetimeMs) delete items[id];
    }
  }
  async function takeMetadata(tx:Tx,id:TaskId,recovering:boolean) {
    const buffer = await tx.doc(ToolMetadataBuffer), current = buffer.items[String(id)];
    if (current) {delete buffer.items[String(id)];return current;}
    if (!recovering) return null;
    const legacy = (await tx.doc(ToolMetadataDoc,String(id),null)).value;
    if (legacy) await tx.retireDoc(ToolMetadataDoc,String(id));
    return legacy;
  }
  async function readMetadata(id:TaskId) {
    const buffer = await options.harness().snapshot(ToolMetadataBuffer,BACKGROUND_CONTEXT);
    return buffer?.items[String(id)] ?? (await options.harness().snapshot(ToolMetadataDoc,String(id),BACKGROUND_CONTEXT))?.value;
  }
  const liveSignatures = new Map<ConversationId,string>();
  function queue(taskId: TaskId,result:ToolResultData,liveBoundary = true) {
    if (!tracked.has(taskId)) return;
    // The publication's exact result is retained before its source can retire. Queueing the SDK commit happens
    // in the next microtask, never from inside a synchronous observer. SDK dispatch precedes tool waiters.
    queueMicrotask(() => {
      const receipt = options.harness().commit(async tx => {
        const metadata = await takeMetadata(tx,taskId,!liveBoundary);
        if (!metadata) return null;
        const key = sessionKey(metadata.host.scope,metadata.host.id);
        if (!observingWork(options.policy(key)) || metadata.mapping.semantic === "wrapper") return null;
        const decoded = options.domain.decode({...result,name:metadata.name}), truncated = decoded.output.length > 16_384;
        const status = metadata.mapping.semantic === "shell" ? statusOfTests(metadata.command) : null, verdict = runnerVerdict(decoded.output);
        const verification = status === null ? null : verdict !== null ? verdict ? "failed" : "passed" : status === "own" && decoded.exitCode !== null ? decoded.exitCode === 0 ? "passed" : "failed" : null;
        const observation = makeObservation({source:{conversation:String(metadata.host.conversationId),outerCall:String(metadata.outerTask),nestedKey:metadata.key,phase:"result"},sessionId:metadata.host.id,runId:metadata.runId,tool:metadata.name,mapping:metadata.mapping,completedNonProcess:metadata.mapping.semantic !== "shell",command:metadata.command,targets:metadata.targets,output:decoded.output.slice(-16_384),isError:result.isError,exitCode:decoded.exitCode,timedOut:decoded.timedOut,aborted:decoded.aborted,coverage:truncated || metadata.partial ? "partial" : decoded.coverage,at:metadata.at,verification});
        const state = await tx.doc(ObservationsDoc,key,null);
        if (state.ids.includes(observation.id)) return null;
        state.ids.push(observation.id);state.observations.push(observation);
        trimObservations(state);
        return {host:{...metadata.host,scope:{...metadata.host.scope}},observation};
      },BACKGROUND_CONTEXT);
      const processed = tail.then(async () => {const recorded = await receipt;tracked.delete(taskId);if (recorded) await options.onObservation(recorded.host,recorded.observation,liveBoundary);});
      // Observe failures immediately even while an earlier guard event owns the processing line.
      void receipt.catch(() => {});
      tail = processed.catch(error => {options.onError(Error.isError(error) ? error : new Error(String(error)));});
    });
  }
  return {
    extension:defineExtension({name:"token-economizer.observations",hooks:[hook(ToolTask,{
      async afterTool(call,result,api,context) {
        const host = await options.domain.session(api.conversationId);
        if (!host || host.delegated || !observingWork(options.policy(sessionKey(host.scope,host.id)))) return result;
        const args = options.domain.arguments(call.name,call.arguments), mapping = options.domain.tool(call.name);
        if (mapping.semantic === "wrapper") return result;
        const stored = await options.harness().commit(async tx => {
          const live = await tx.doc(LiveDoc,api.conversationId);
          if (!observingWork(options.policy(sessionKey(host.scope,host.id)))) return false;
          const {items} = await tx.doc(ToolMetadataBuffer);
          items[String(api.taskId)] = {host,key:call.parent ? call.id.split("/").at(-1)! : null,outerTask:call.parent?.taskId ?? api.taskId,taskId:api.taskId,runId:live.run ? runIdentity(live.run) ?? "unanchored" : "ended",name:call.name,command:redact(args.command).slice(0,16_384),targets:args.targets.slice(0,128).map(target => redact(target).slice(0,1024)),partial:args.coverage === "partial" || args.command.length > 16_384 || args.targets.length > 128 || args.targets.some(target => target.length > 1024),mapping,at:Date.now()};
          trimMetadata(items,Date.now());
          return Object.hasOwn(items,String(api.taskId));
        },context);
        if (stored) track(api.taskId);
        return result;
      },
    })]}),
    async purge() {
      if (!await options.harness().snapshot(ToolMetadataBuffer,BACKGROUND_CONTEXT)) return;
      await options.harness().commit(async tx => {trimMetadata((await tx.doc(ToolMetadataBuffer)).items,Date.now());},BACKGROUND_CONTEXT);
    },
    attach() {
      return options.harness().observeCommits({
        advance(publication) {
          for (const change of publication.changes) {
            if (change.type === "document" && change.kind === "change" && change.record.kind === NestedCallDoc.definition.kind && Object.hasOwn(change.value,"result")) {
              const raw = change.value.result;Value.Assert(nestedSchema,raw);
              const task = publication.changes.find(candidate => candidate.type === "task" && candidate.value.id === change.value.taskId);
              if (!task || task.type !== "task") throw new Error("Nested result publication lacks its task receipt");
              // SAFETY: The SDK committed result contains only strict JSON; schema validation above preserves those values.
              const structured = (raw.structuredOutput ?? null) as JsonValue;
              // SAFETY: As above, details come from the SDK's strict-JSON document value.
              const details = (raw.details ?? null) as JsonValue;
              queue(task.value.id,{name:"",structured,details,output:"",isError:raw.isError,diagnostics:raw.diagnostics.map(diagnostic => ({code:diagnostic.code ?? "",message:diagnostic.message}))});
            }
            if (change.type === "entry" && ToolResultEntry.is(change.value)) {
              const message = change.value.model?.find(message => message.role === "toolResult");if (!message || message.role !== "toolResult") continue;
              const taskId = change.value.byTaskId;if (!taskId) continue;
              const live = publication.changes.find(candidate => candidate.type === "document" && candidate.kind === "change" && candidate.record.kind === LiveDoc.definition.kind);
              let details: JsonValue = message.details === undefined ? null : JSON.parse(JSON.stringify(message.details));
              if (details === null && live?.type === "document" && live.kind === "change" && live.value.tools !== undefined) {
                const slots = live.value.tools;Value.Assert(liveResultSchema,slots);
                // SAFETY: Public LiveDoc publication data is strict JSON; only its shape is narrowed above.
                details = (slots.find(slot => slot.taskId === taskId)?.details ?? null) as JsonValue;
              }
              queue(taskId,{name:message.toolName,structured:null,details,output:contentText(message.content),isError:message.isError,diagnostics:change.value.data.diagnostics.map(d => ({code:d.code ?? "",message:d.message}))});
            }
          }
          if (options.onActivity) for (const change of publication.changes) if (change.type === "entry") {
            const id = change.value.conversationId, at = Date.now();
            queueMicrotask(() => {tail = tail.then(() => options.onActivity!(id,at)).catch(error => options.onError(Error.isError(error) ? error : new Error(String(error))));});
          }
          if (options.onLive) for (const change of publication.changes) if (change.type === "document" && change.kind === "change" && change.record.kind === LiveDoc.definition.kind && change.conversationId !== undefined) {
            const id = change.conversationId;
            // SAFETY: This is the immutable public LiveDoc value published by the pinned SDK, selected by its definition kind.
            const live = change.value as LiveState;
            const signature = JSON.stringify([live.run?.taskId ?? null,live.run?.inputs ?? [],Boolean(live.run?.afterRun),live.runFailure?.taskId ?? null]);
            if (liveSignatures.get(id) === signature) continue;
            liveSignatures.set(id,signature);
            queueMicrotask(() => {tail = tail.then(() => options.onLive!(id,live)).catch(error => options.onError(Error.isError(error) ? error : new Error(String(error))));});
          }
        },end() {},
      });
    },
    async recover(host:HostSession) {
      const key = sessionKey(host.scope,host.id);
      if (!observingWork(options.policy(key)) || host.delegated) return;
      const prior = await options.harness().snapshot(ObservationsDoc,key,BACKGROUND_CONTEXT);
      if (prior && (prior.observations.length || prior.ids.length)) await options.harness().commit(async tx => {trimObservations(await tx.doc(ObservationsDoc,key,null));},BACKGROUND_CONTEXT);
      const recent = await options.harness().snapshot(ObservationsDoc,key,BACKGROUND_CONTEXT);
      for (const observation of recent?.observations ?? []) await options.onObservation(host,observation,false);
      const live = await options.harness().snapshot(LiveDoc,host.conversationId,BACKGROUND_CONTEXT);
      for (const slot of live?.tools ?? []) {
        if (slot.status !== "done" || !slot.taskId || !slot.entry) continue;
        const metadata = await readMetadata(slot.taskId);
        if (!metadata) continue;
        const entry = await options.harness().commit(tx => tx.entry(ToolResultEntry,slot.entry!),BACKGROUND_CONTEXT);
        const message = entry?.model?.find(message => message.role === "toolResult");
        if (!entry || !message || message.role !== "toolResult") continue;
        track(slot.taskId);
        queue(slot.taskId,{name:slot.name,structured:null,details:message.details === undefined ? slot.details ?? null : JSON.parse(JSON.stringify(message.details)),output:contentText(message.content),isError:message.isError,diagnostics:entry.data.diagnostics.map(d => ({code:d.code ?? "",message:d.message}))},false);
      }
      for (const slot of live?.nestedTools ?? []) {
        if (slot.status !== "done") continue;
        const metadata = await readMetadata(slot.taskId);
        if (!metadata?.key) continue;
        const source = await options.harness().snapshot(NestedCallDoc,slot.parentTaskId,metadata.key,BACKGROUND_CONTEXT);
        if (!source?.result) continue;
        track(slot.taskId);
        queue(slot.taskId,{name:slot.name,structured:source.result.structuredOutput ?? null,details:source.result.details ?? null,output:"",isError:source.result.isError,diagnostics:source.result.diagnostics.map(d => ({code:d.code ?? "",message:d.message}))},false);
      }
      // A crash can occur after the run's idle commit but before its observer queued learning.
      // Reconcile the saved live boundary after receipt recovery; run identity deduplicates it.
      await this.drained();
      if (live) await options.onLive?.(host.conversationId,live);
    },
    async drained() {await new Promise<void>(resolve => queueMicrotask(resolve));await tail;},
  };
}
