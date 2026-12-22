import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { defaultPolicy } from "../../../token-economizer/src/core/config.ts";
import type { Observation } from "../../../token-economizer/src/core/types.ts";
import { JobsDoc, type InferenceJob } from "../../../token-economizer/src/pi-durable/documents.ts";
import { trimObservations } from "../../../token-economizer/src/pi-durable/observations.ts";
import { createInferenceQueue } from "../../../token-economizer/src/pi-durable/sidecall.ts";
import { openBunDurableStorage } from "../../src/server/durable-sqlite.ts";

test("observation retention bounds UTF-8 bytes and replay IDs before folding", () => {
  const observations:Observation[] = [], ids:string[] = [], state = {observations,ids};
  for (let i = 0;i < 1200;i++) {
    const id = `observation-${i}`;
    state.ids.push(id);
    state.observations.push({id,sessionId:"session",runId:"run",tool:"tool",semantic:"shell",command:"bun test",targets:[],output:"中".repeat(6000),outcome:"failure",exitCode:1,coverage:"complete",nested:false,parentId:null,readOnly:true,verification:null,at:i});
    trimObservations(state);
  }
  expect(state.ids).toHaveLength(256);
  expect(state.observations.length).toBeLessThan(30);
  expect(state.observations.at(-1)?.id).toBe("observation-1199");
  expect(Buffer.byteLength(JSON.stringify(state.observations))).toBeLessThanOrEqual(512*1024+2);
});

test("SQLite checkout purges expired inference bodies without forgetting active work or accounting", async () => {
  const directory = await mkdtemp(join(tmpdir(),"optimizer-retention-")), file = join(directory,"agent.sqlite");
  let harness:Harness|undefined;
  const models = createModels(), registry = createRegistry(), policy = {...defaultPolicy(),enabled:true,mode:"active" as const,pruning:"propose" as const,toolJudge:"generative" as const};
  const now = Date.now(), queue = createInferenceQueue({harness:()=>harness!,policy:()=>policy,now:()=>now,sideCall:async()=>{throw new Error("No provider call expected");}});
  registry.install(queue.extension);
  const open = async () => Harness.open(await openBunDurableStorage(file),{models,registry},context);
  try {
    harness = await open();
    const conversationId = (await harness.commit(tx=>tx.createConversation({ownership:{kind:"ownerless"}}),context)).id;
    const model = {provider:"fixture",id:"fixture"}, origin = {sessionKey:"session",account:"account",runId:null,revision:"revision",digest:"digest",estimatedMaximumCost:0};
    const seed = (id:string,status:InferenceJob["status"],created:number):InferenceJob => ({...origin,id,conversationId,request:{id,purpose:"tool-judge",model,prompt:`REQUEST-${id}`,maxOutputTokens:128,deadlineMs:1000},created,deadline:created+1000,taskId:null,status,result:status === "complete" ? {text:`RESULT-${id}`,model,usage:null,cost:1,error:null,authUnavailable:false,durationMs:1} : null,error:null});
    await harness.commit(async tx=>{
      const state = await tx.doc(JobsDoc);
      for (let i=0;i<126;i++) {const row = seed(`expired-${i}`,"complete",now-7_200_000);state.jobs[row.id] = row;}
      state.jobs.recent = seed("recent","complete",now-1000);
      state.jobs.active = seed("active","running",now-7_200_000);
      state.jobs.uncertain = seed("uncertain","unknown",now-7_200_000);
      state.budget.calls.session = 126;
      state.budget.reserved.uncertain = {session:"session",day:new Date(now).toISOString().slice(0,10),cost:1};
      state.budget.unknown.push("uncertain");
      state.budget.ledger.push({id:"expired-0",sessionId:"session",purpose:"tool-judge",model,usage:null,cost:1,durationMs:1,status:"complete"});
    },context);
    await queue.purge();
    await harness.close(context);harness = await open();
    const state = (await harness.snapshot(JobsDoc,context))!;
    expect(Object.keys(state.jobs).sort()).toEqual(["active","recent","uncertain"]);
    expect(state.jobs.active?.request.prompt).toBe("REQUEST-active");
    expect(state.jobs.recent?.request.prompt).toBe("");
    expect(state.jobs.recent?.result?.text).toBe("RESULT-recent");
    expect(state.jobs.uncertain?.request.prompt).toBe("");
    expect(state.budget.reserved.uncertain?.cost).toBe(1);
    expect(state.budget.unknown).toEqual(["uncertain"]);
    expect(state.budget.ledger.map(row=>row.id)).toEqual(["expired-0"]);
    expect(state.budget.calls.session).toBe(126);
    const duplicate = await queue.enqueue(conversationId,seed("expired-0","queued",now).request,origin);
    expect(duplicate).toMatchObject({accepted:false,reason:"duplicate"});
    const db = new Database(file,{readonly:true});
    try {
      const revisions = db.query<{content:string},[string]>("SELECT r.content FROM timeline_document_revisions r JOIN timeline_documents d ON r.document_id=d.id WHERE d.kind=?").all(JSON.stringify(JobsDoc.definition.kind));
      expect(revisions).toHaveLength(1);
      expect(revisions[0]?.content).not.toContain("RESULT-expired");
      expect(revisions[0]?.content).not.toContain("REQUEST-uncertain");
      expect(revisions[0]?.content).toContain("RESULT-recent");
    } finally {db.close();}
    await harness.commit(async tx=>{
      const state = await tx.doc(JobsDoc);
      for (let i=0;i<125;i++) {const row = seed(`fresh-${i}`,"complete",now);state.jobs[row.id] = row;}
    },context);
    const refused = await queue.enqueue(conversationId,seed("new","queued",now).request,origin);
    expect(refused).toMatchObject({accepted:false,reason:"retention_full"});
    expect((await harness.snapshot(JobsDoc,context))?.jobs["fresh-0"]?.result?.text).toBe("RESULT-fresh-0");
  } finally {if (harness) await harness.close(context);await rm(directory,{recursive:true,force:true});}
});
