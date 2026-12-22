import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, defineEntry, type ConversationView } from "@earendil-works/pi-durable";
import { fingerprint, redact } from "@kintsugi/token-economizer/core";
import type { OperationSink, OptimizerOperation } from "@kintsugi/token-economizer/pi-durable";
import { renderToolCard } from "@kintsugi/agent/server/render-tool";
import { type TranscriptItem, type ToolView } from "@kintsugi/agent/server/transcript";
import { operationFacts, withCurrentFactReviews, optimizerNeedsReview, optimizerHasChanges, optimizerSummary } from "./token-optimizer-presentation.ts";
import { buttonHtml } from "@kintsugi/design-system/button";
import { ids } from "@kintsugi/agent/server/render-context";
import { transcriptRow } from "@kintsugi/agent/server/render-markup";
import { isJsonObject } from "@kintsugi/core";

/** Display-only entries: never carry model messages, receipts or executable tools. */
export const OptimizerOperationEntry = defineEntry<OptimizerOperation>("kintsugi.token-optimizer.operation");
const OperationWrites = defineDoc<{ recent: Record<string, string> }>({kind:"kintsugi.token-optimizer.operation-writes",version:1,scope:"conversation",history:"latest",fork:"initial",initial:() => ({recent:{}}),checkpointWhen:() => true});

const encoder = new TextEncoder();
const displayLimit = 12 * 1024;
const omitted = "[display truncated]";

/** Charge each encoded key, scalar and delimiter before accepting it. Never build a huge intermediate tree. */
function displayData(value:JsonValue,budget:{remaining:number},depth = 0):JsonValue {
  const take = (value:JsonValue) => {
    const size = encoder.encode(JSON.stringify(value)).byteLength;
    if (size > budget.remaining) {budget.remaining -= 4;return null;}
    budget.remaining -= size;return value;
  };
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Strict JSON sanitisation boundary.
  if (typeof value === "string") {const text = redact(value);return take(text.length > 2048 ? text.slice(0,2048)+omitted : text);}
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- Distinguish JSON containers from scalars.
  if (value === null || typeof value !== "object") return take(value);
  if (depth >= 8) return take(omitted);
  budget.remaining -= 2;
  if (Array.isArray(value)) {
    const items:JsonValue[] = [];
    for (const item of value.slice(0,64)) {
      if (budget.remaining < 5) break;
      budget.remaining--;items.push(displayData(item,budget,depth+1));
    }
    return items;
  }
  const entries:[string,JsonValue][] = [];
  for (const [key,item] of Object.entries(value).slice(0,64)) {
    if (key.length > 128 || redact(key) !== key) continue;
    const cost = encoder.encode(JSON.stringify(key)).byteLength+2;
    if (budget.remaining < cost+4) break;
    budget.remaining -= cost;
    const sensitive = !redact(JSON.stringify({[key]:"kintsugi_sensitive_value"})).includes("kintsugi_sensitive_value");
    entries.push([key,displayData(sensitive ? "[REDACTED]" : item,budget,depth+1)]);
  }
  return Object.fromEntries(entries);
}

/** Written in the same transaction as the operation's state change, including failures and replay recovery. */
export const recordOptimizerOperation:OperationSink = async (tx,conversationId,operation) => {
  const writes = await tx.doc(OperationWrites,conversationId), key = fingerprint(operation.id);
  if (operation.status === "cancelled" && !writes.recent[key]) return; // No row for work that never started.
  const input = displayData(operation.input,{remaining:displayLimit/2}), output = displayData(operation.output,{remaining:displayLimit/2});
  if (!isJsonObject(input)) throw new Error("Optimizer operation input must be an object");
  const signature = fingerprint(JSON.stringify([operation.name,operation.status,input,output]));
  if (writes.recent[key] === signature) return;
  await tx.appendEntry(OptimizerOperationEntry,conversationId,{data:{...operation,id:operation.id.length > 256 ? key : operation.id,input,output}});
  writes.recent[key] = signature;
  // Only live/recent transitions need replay deduplication; the transcript retains the actual history.
  const keys = Object.keys(writes.recent);
  for (const old of keys.slice(0,Math.max(0,keys.length-256))) delete writes.recent[old];
};

export function optimizerOperationRows(view:ConversationView,currentRunId:string|null = null):Extract<TranscriptItem,{type:"extension"}>[] {
  const grouped = new Map<string,{first:OptimizerOperation;latest:OptimizerOperation}>();
  const currentFacts = new Map<string,ReturnType<typeof operationFacts>[number]>();
  for (const entry of view.entries) if (OptimizerOperationEntry.is(entry)) {
    for (const fact of operationFacts(entry.data)) currentFacts.set(fact.source+":"+fact.id,fact);
    const previous = grouped.get(entry.data.id);
    if (previous) previous.latest = entry.data;
    else grouped.set(entry.data.id,{first:entry.data,latest:entry.data});
  }
  return [...grouped.values()].filter(({latest}) => optimizerHasChanges(latest)).map(({first,latest}) => {
    const key = `optimizer:${fingerprint(first.id)}`, active = latest.status === "queued" || latest.status === "running";
    // Later transitions may omit inputs (for example a cancellation); keep the first, complete request.
    const operation = withCurrentFactReviews({...latest,startedAt:first.startedAt,input:Object.keys(latest.input).length ? latest.input : first.input},currentFacts);
    const tool:ToolView = {callId:first.id,name:latest.name,args:operation.input,status:active ? "running" : latest.status === "complete" || latest.status === "cancelled" ? "ok" : "error",issuedAt:first.startedAt,details:{operation}};
    // Position by the first receipt, not a session boundary or the start of a completed-only operation.
    // Keep that position as later transitions update the same row.
    return {type:"extension",key,timestamp:first.at,render:ctx => {
      const stop = !ctx.readOnly && currentRunId !== null && operation.name === "optimizer.nudge" && operation.input.runId === currentRunId && isJsonObject(operation.output) && operation.output.action === "notice" && operation.output.delivery !== "simulated"
        ? buttonHtml({type:"submit",variant:"secondary",content:{kind:"caption",caption:"Stop"},attributesHtml:`form="${ids.abortForm(ctx)}"`}) : "";
      return transcriptRow(renderToolCard(ctx,key,tool,{nested:true,tone:"info",summary:optimizerSummary(operation),open:optimizerNeedsReview(operation),autoOpen:false,actionsHtml:stop}));
    }};
  });
}
