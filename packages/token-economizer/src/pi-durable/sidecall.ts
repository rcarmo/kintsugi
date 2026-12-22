// SPDX-License-Identifier: Apache-2.0
import { Type } from "typebox";
import { Value } from "typebox/value";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { defineExtension, defineTask, type ConversationId, type Harness, type Tx } from "@earendil-works/pi-durable";
import { reserve, settle } from "../core/accounting.ts";
import { redact } from "../core/observations.ts";
import {proposalError} from "../core/microskills/distiller.ts";
import { purposeAllowed, type Policy } from "../core/config.ts";
import type { InferenceRequest, InferenceResult, SideCall, Spend } from "../core/types.ts";
import { JobsDoc, type InferenceJob } from "./documents.ts";
import type { OperationSink } from "./operations.ts";
export type JobOrigin = { sessionKey: string; account: string; runId: string | null; revision: string; digest: string; estimatedMaximumCost: number | null; expiresAt?: number };
export type JobAdmission = { accepted: boolean; reason: string; job: InferenceJob | null };
const decisionRecord = Type.Record(Type.String(),Type.Unknown());
const payloadSlots = 128;
const resultLifetimeMs = 3_600_000;
const encoder = new TextEncoder();
const bytes = (value:string|NonNullable<InferenceRequest["classification"]>) => encoder.encode(JSON.stringify(value)).byteLength;
const active = (job:InferenceJob) => job.status === "queued" || job.status === "running";
function discardRequest(job:InferenceJob) {
  if (job.request.prompt) job.request.prompt = "";
  delete job.request.classification;
  delete job.request.planBinding;
  delete job.request.cacheScope;
}

/** The request is needed for retry only before a call starts. Keep results briefly for durable consumers;
 * preserve uncertain charges, reservations and duplicate IDs independently of the payload lifetime. */
export function purgeInferencePayloads(state:{jobs:Record<string,InferenceJob>},now:number) {
  for (const [id,job] of Object.entries(state.jobs)) {
    if (active(job)) continue;
    if (job.status !== "unknown" && now-(job.finishedAt ?? job.created) >= resultLifetimeMs) {
      delete state.jobs[id];continue;
    }
    discardRequest(job);
    if (job.status !== "complete" && job.result?.text) job.result.text = "";
  }
}

function displayDecision(purpose:InferenceRequest["purpose"],text:string|undefined) {
  if (!text || !["loop-judge","tool-judge","classifier"].includes(purpose)) return null;
  const json = text.match(/\{[\s\S]*\}/)?.[0];if (!json) return null;
  try {
    const reply:unknown = JSON.parse(json);
    if (!Value.Check(decisionRecord,reply)) return null;
    if (purpose === "loop-judge") return {
      stuck:Value.Check(Type.Boolean(),reply.stuck) ? reply.stuck : null,
      confidence:Value.Check(Type.Number(),reply.confidence) ? reply.confidence : null,
    };
    if (purpose === "classifier") {
      const label = Value.Check(Type.String(),reply.label) && /^[a-z0-9_-]{1,40}$/i.test(reply.label) ? reply.label : null;
      const score = label && Value.Check(decisionRecord,reply.probabilities) ? reply.probabilities[label] : null;
      return {label,probabilities:label && Value.Check(Type.Number(),score) ? {[label]:score} : null};
    }
    return Object.fromEntries(Object.entries(reply).flatMap(([name,value]) => /^[\w.:-]{1,128}$/.test(name) && Value.Check(decisionRecord,value) && (value.load === true || value.load === false) ? [[name,{load:value.load}]] : []).slice(0,32));
  } catch {return null;}
}

export function createInferenceQueue(options: { harness: () => Harness; backgroundOwner?:() => ConversationId; policy: (sessionKey: string) => Policy; sideCall: SideCall; currentPlan?:(job:InferenceJob) => Promise<boolean>; maximumCost?:(request:InferenceRequest) => number|null;onAuthPause?:(account:string,revision:number,key:string) => Promise<void>; now?:() => number;onOperation?:OperationSink }) {
  async function report(tx:Tx,job:InferenceJob,at:number) {
    if (!options.onOperation || job.conversationId === undefined) return;
    await options.onOperation(tx,job.conversationId,{
      id:`inference:${job.id}`,name:`optimizer.${job.request.purpose}`,status:job.status,startedAt:job.created,at,
      input:{model:job.request.model},
      output:job.status === "queued" || job.status === "running" ? null : {status:job.status,decision:job.status === "complete" ? displayDecision(job.request.purpose,job.result?.text) : null,usage:job.result?.usage ?? null,cost:job.result?.cost ?? null,durationMs:job.result?.durationMs ?? null,error:job.error === null ? null : "Optimizer request did not complete"},
    });
  }
  function checkedResult(request:InferenceRequest,reply:InferenceResult):InferenceResult {
    if (reply.cost !== null && (!Number.isFinite(reply.cost) || reply.cost < 0) || !Number.isFinite(reply.durationMs) || reply.durationMs < 0) throw new Error("Invalid optimization billing metadata");
    const overLimit = reply.text.length > 64_000 || bytes(reply.text) > 64_000;
    const text = overLimit ? "" : redact(reply.text);
    const invalidProposal = reply.error === null && (request.purpose === "proposer" || request.purpose === "audit" && request.auditFor === "proposer") ? proposalError(text) : null;
    return {...reply,text,error:overLimit ? "Optimization output limit exceeded" : reply.error !== null ? redact(reply.error).slice(0,1024) : invalidProposal ? `Invalid fact proposal: ${invalidProposal}` : null};
  }
  async function finish(tx:Tx,job:InferenceJob,at:number) {
    job.finishedAt = at;
    await report(tx,job,at);
    discardRequest(job);
    if (job.status !== "complete" && job.result?.text) job.result.text = "";
  }
  const controllers = new Map<string, AbortController>();
  const task = defineTask<{ id: string }, { phase: "queued" | "invoke" }, null>({
    name: "token-economizer.inference", version: 1, initial: () => ({ phase: "queued" }),
    phases: {
      async queued(current, runtime, context) {
        await runtime.commit(async tx => {
          const state = await tx.doc(JobsDoc), job = state.jobs[current.input.id];
          if (!job) throw new Error("Missing inference job");
          if (job.status !== "queued") return { status: "terminal", outcome: { status: "completed", result: null } };
          if (!purposeAllowed(options.policy(job.sessionKey),job.request) || state.paused.includes(job.account) || runtime.now() >= job.deadline) {
            job.status = "cancelled"; job.error = "Policy, authentication or deadline prevents execution";
            settle(state.budget, spend(job, null, "failed"));
            await finish(tx,job,runtime.now());
            return { status: "terminal", outcome: { status: "completed", result: null } };
          }
          const priority = (row:InferenceJob) => ["loop-judge","writer","output-summary"].includes(row.request.purpose) || row.request.classification?.purpose === "loop";
          const guardWaiting = Object.values(state.jobs).some(row => row.status === "queued" && priority(row));
          if (state.worker !== null || guardWaiting && !priority(job)) return { status: "sleeping", until: runtime.now()+50, checkpoint: { phase: "queued" } };
          state.worker = job.id; job.status = "running";
          await report(tx,job,runtime.now());
          return { status: "running", checkpoint: { phase: "invoke" } };
        }, context);
      },
      async invoke(current, runtime, context) {
        const id = current.input.id, invocation = crypto.randomUUID();
        const first = await runtime.memo("provider-invocation", invocation, context);
        const snapshot = await runtime.snapshot(JobsDoc, context), job = snapshot!.jobs[id];
        if (!job) throw new Error("Missing running inference job");
        if (first !== invocation) {
          await runtime.commit(async tx => {
            const state = await tx.doc(JobsDoc), row = state.jobs[id];
            row.status = "unknown"; row.error = "Restart interrupted a provider attempt; not retried";
            state.budget.ledger.push(spend(row, null, "unknown")); state.budget.unknown.push(id);
            if (state.worker === id) state.worker = null;
            await finish(tx,row,runtime.now());
            return { status: "terminal", outcome: { status: "completed", result: null } };
          }, context);
          return;
        }
        const controller = new AbortController(); controllers.set(id, controller);
        const signal = AbortSignal.any([controller.signal, runtime.signal]);
        const remaining = Math.max(1, job.deadline-runtime.now());
        const clear = runtime.setTimer(() => controller.abort(new Error("Optimisation deadline exceeded")), remaining);
        let result: InferenceResult | null = null, error: string | null = null, attempted = false;
        const checkBeforeSend = async () => {
          try {
            if (job.request.includesPlan && !await options.currentPlan?.(job)) throw new Error("Active plan changed before the judge could run");
            signal.throwIfAborted();
            if (!purposeAllowed(options.policy(job.sessionKey),job.request)) throw new Error("Optimisation disabled");
            if (runtime.now() >= job.deadline) throw new Error("Optimisation deadline exceeded before invocation");
          } catch (cause) {
            attempted = false;error = redact(Error.isError(cause) ? cause.message : String(cause)).slice(0,1024);throw cause;
          }
        };
        try {
          await checkBeforeSend();
          const aborted = new Promise<never>((_, reject) => {
            if (signal.aborted) reject(signal.reason);
            else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
          attempted = true;
          const reply = await Promise.race([options.sideCall({...job.request,cacheScope:job.sessionKey},signal,job.request.includesPlan ? checkBeforeSend : undefined),aborted]);
          if (attempted) result = checkedResult(job.request,reply);
        } catch (cause) { error = redact(Error.isError(cause) ? cause.message : String(cause)); }
        finally { clear(); controllers.delete(id); }
        // A close cancels this invocation. The next invocation records unknown billing, never retries.
        runtime.signal.throwIfAborted();
        let pauseRevision:number|null = null;
        await runtime.commit(async tx => {
          const state = await tx.doc(JobsDoc), row = state.jobs[id];
          row.result = result; row.error = error ?? result?.error ?? null;
          row.status = result ? row.error ? "failed" : "complete" : attempted ? "unknown" : "cancelled";
          if (result?.authUnavailable && !state.paused.includes(row.account)) {state.paused.push(row.account);pauseRevision = (state.pauseRevisions[row.account] ?? 0)+1;state.pauseRevisions[row.account] = pauseRevision;}
          const usage = spend(row, result, result ? row.status === "complete" ? "complete" : "failed" : attempted ? "unknown" : "failed");
          if (usage.status === "unknown") { state.budget.ledger.push(usage); state.budget.unknown.push(id); }
          else settle(state.budget, usage);
          if (state.worker === id) state.worker = null;
          await finish(tx,row,runtime.now());
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, context);
        if (pauseRevision !== null) await options.onAuthPause?.(job.account,pauseRevision,job.sessionKey);
      },
    },
    async abort(current, runtime, context) {
      controllers.get(current.input.id)?.abort(new Error("Optimisation cancelled"));
      await runtime.commit(async tx => {
        const state = await tx.doc(JobsDoc), row = state.jobs[current.input.id];
        if (row && ["queued","running"].includes(row.status)) {
          const uncertain = row.status === "running";
          row.status = uncertain ? "unknown" : "cancelled"; row.error = "Optimisation cancelled";
          if (!state.budget.ledger.some(item => item.id === row.id)) {
            if (uncertain) { state.budget.ledger.push(spend(row,null,"unknown")); state.budget.unknown.push(row.id); }
            else settle(state.budget, spend(row,null,"failed"));
          }
        }
        if (state.worker === current.input.id) state.worker = null;
        if (row && !active(row)) await finish(tx,row,runtime.now());
        return { status: "terminal", outcome: { status: "aborted", result: null, reason: "Optimisation cancelled" } };
      }, context);
    },
  });
  function spend(job: InferenceJob, result: InferenceResult | null, status: Spend["status"]): Spend {
    return { id: job.id, sessionId: job.sessionKey, purpose: job.request.purpose, model: result?.model ?? job.request.model,
      usage: result?.usage ?? null, cost: result?.cost ?? (job.status === "cancelled" ? 0 : null), durationMs: result?.durationMs ?? 0, status };
  }
  return {
    extension: defineExtension({ name: "token-economizer.inference", tasks: [task] }),
    async enqueue(conversationId: ConversationId, request: InferenceRequest, origin: JobOrigin): Promise<JobAdmission> {
      return options.harness().commit(async tx => {
        const state = await tx.doc(JobsDoc);
        const now = (options.now ?? Date.now)();
        purgeInferencePayloads(state,now);
        if (Object.hasOwn(state.jobs,request.id)) return { accepted: false, reason: "duplicate", job: state.jobs[request.id] };
        const policy = options.policy(origin.sessionKey);
        if (request.prompt.length > 64_000 || bytes(request.prompt) > 64_000 || request.classification && bytes(request.classification) > 64_000) return {accepted:false,reason:"input_limit",job:null};
        if (!purposeAllowed(policy,request)) return { accepted: false, reason: "disabled", job: null };
        if (state.paused.includes(origin.account)) return { accepted: false, reason: "auth_paused", job: null };
        if (Object.values(state.jobs).filter(row => ["queued","running"].includes(row.status)).length >= 32) return { accepted: false, reason: "queue_full", job: null };
        // Reserve a result slot before sending. Never evict a recent result or an uncertain charge to make room.
        if (Object.keys(state.jobs).length >= payloadSlots)
          return { accepted:false,reason:"retention_full",job:null };
        const deadlineMs = Math.min(policy.budget.deadlineMs,request.deadlineMs,origin.expiresAt === undefined ? Infinity : origin.expiresAt-now);
        if (deadlineMs <= 0) return {accepted:false,reason:"expired",job:null};
        const admission = reserve(state.budget, request.id, origin.sessionKey, new Date(now).toISOString().slice(0,10), origin.estimatedMaximumCost ?? options.maximumCost?.(request) ?? null, policy);
        if (!admission.accepted) return { accepted: false, reason: admission.reason, job: null };
        const job: InferenceJob = { id: request.id, sessionKey: origin.sessionKey, account: origin.account, runId: origin.runId, revision: origin.revision, digest: origin.digest,
          conversationId,request: { ...request, prompt:redact(request.prompt), maxOutputTokens: Math.min(request.maxOutputTokens,policy.budget.maxOutputTokens), deadlineMs }, created: now, deadline: now+deadlineMs, taskId: null, status: "queued", result: null, error: null };
        job.taskId = await tx.createTask(task, { id: job.id }, { ownership: { kind: "conversation" }, conversationId:options.backgroundOwner?.() ?? conversationId, background: true });
        state.jobs[job.id] = job;
        await report(tx,job,now);
        return { accepted: true, reason: "queued", job };
      }, BACKGROUND_CONTEXT);
    },
    async purge() {
      if (!await options.harness().snapshot(JobsDoc,BACKGROUND_CONTEXT)) return;
      await options.harness().commit(async tx => {purgeInferencePayloads(await tx.doc(JobsDoc),(options.now ?? Date.now)());},BACKGROUND_CONTEXT);
    },
    async cancelDisabled() {
      for (const [id, controller] of controllers) {
        const state = await options.harness().snapshot(JobsDoc, BACKGROUND_CONTEXT), job = state?.jobs[id];
        if (job && !purposeAllowed(options.policy(job.sessionKey),job.request)) controller.abort(new Error("Optimisation disabled"));
      }
      const state = await options.harness().snapshot(JobsDoc, BACKGROUND_CONTEXT);
      for (const job of Object.values(state?.jobs ?? {})) if (job.taskId && job.status === "queued" && !purposeAllowed(options.policy(job.sessionKey),job.request)) await options.harness().abortTask(job.taskId, BACKGROUND_CONTEXT);
    },
    async retry(account: string) { await options.harness().commit(async tx => { const state = await tx.doc(JobsDoc); state.paused = state.paused.filter(key => key !== account); }, BACKGROUND_CONTEXT); },
    async reconcile(id: string, result: InferenceResult) {
      await options.harness().commit(async tx => {
        const state = await tx.doc(JobsDoc), job = state.jobs[id];
        if (!job || job.status !== "unknown") throw new Error("Only uncertain jobs may be reconciled");
        state.budget.ledger = state.budget.ledger.filter(row => row.id !== id);
        if (!state.budget.reserved[id]) state.budget.reserved[id] = { session: job.sessionKey, day: new Date(job.created).toISOString().slice(0,10), cost: null };
        const checked = checkedResult(job.request,result);
        job.result = checked; job.status = checked.error ? "failed" : "complete"; job.error = checked.error;
        settle(state.budget, spend(job, checked, job.status === "complete" ? "complete" : "failed"));
        state.budget.unknown = state.budget.unknown.filter(key => key !== id);
        await finish(tx,job,(options.now ?? Date.now)());
      }, BACKGROUND_CONTEXT);
    },
  };
}
