import { createOptimizerOutputExtension, createToolOutputTools } from "./token-optimizer-output.ts";
import { createToolOutputStore } from "./tool-output-store.ts";
import { readSavedWorkspaceOutput, type SavedOutputReader } from "./history-search.ts";
import { captureMark, conversationLineage, workspaceAgentDatabase, type AgentDatabase } from "./agent-database.ts";
import { codemodeTemplateRunEndEntry } from "./durable-codemode-templates.ts";
import { durablePlanContextEntry } from "./durable-plan.ts";
import { isFinalAssistantMessage } from "@kintsugi/agent/server/transcript";
import { OptimizerPlanBinding, optimizerPlanTask } from "./optimizer-plan-binding.ts";
import { createOptimizerGoalsExtension, GoalContextEntry } from "./token-optimizer-goals.ts";
import { agentPlanStore } from "@kintsugi/agent/server/plan";
import { contextSection, fingerprint, judgeGoal, scopeKey, sessionKey, type AttachmentType, type LearningSession } from "@kintsugi/token-economizer/core";
import { createSdkModelTransport, createTokenEconomizer, decodeArguments, decodeResult, detach, KnowledgeDoc, RunDoc, runIdentity, SessionsDoc, SteeringEntry, FactContextEntry, type HostDomain, type HostSession, type Knowledge } from "@kintsugi/token-economizer/pi-durable";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { AgentDoc, AssistantEntry, CompactionEntry, ResetEntry, ToolResultEntry, defineDoc, defineEntry, LiveDoc, SystemEntry, type LiveState, type AgentState, type Conversation, type ConversationId, type EntryRecord, type Harness, type RegistryReader, type Tx } from "@earendil-works/pi-durable";
import { errorMessage, escapeHtml } from "@kintsugi/shared";
import type { BuiltinAgentIntegration } from "./integrations.ts";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { carriedSnapshotIds, lastAssistantEntry, latestOptimizerEntry, nativeOptimizerTool, nativeOptimizerTrajectory, optimizerSections, optimizerWatermark } from "./token-optimizer-source.ts";
import { tokenOptimizerConfiguration, type TokenOptimizerConfiguration } from "./token-optimizer-config.ts";
import { WorkspaceAdmission, durableStopEntry } from "./durable-lifecycle.ts";
import { WorkspaceAgents } from "./durable-workspace.ts";
import { readWorkspaceTitle } from "@kintsugi/workspace";
import {actionLinkHtml} from "@kintsugi/design-system/action-link";
import { buttonHtml } from "@kintsugi/design-system/button";
import { ids } from "@kintsugi/agent/server/render-context";
import { transcriptRow } from "@kintsugi/agent/server/render-markup";
import { OptimizerOperationEntry, optimizerOperationRows, recordOptimizerOperation } from "./token-optimizer-operations.ts";
import type { DurableAgentRecord } from "./durable-workspace.ts";
const NativeNotices = defineDoc<{ids:string[]}>({kind:"kintsugi.token-optimizer.notices",version:1,scope:"session",initial:() => ({ids:[]}),checkpointWhen:() => false});
/** `code` and `runId` were added later; older notices render as plain text. */
export const OptimizerNotice = defineEntry<{id:string;text:string;at:number;code?:string;runId?:string|null}>("kintsugi.token-optimizer.notice");
export const tokenOptimizerIntegration:BuiltinAgentIntegration = {id:"token-optimizer",transcript:view => {
  // SAFETY: Harness owns and versions the LiveDoc in this committed view.
  const live = view.docs[LiveDoc.definition.kind] as LiveState | undefined, current = live?.run && !live.run.afterRun ? runIdentity(live.run) : null;
  const operations = new Set(view.entries.flatMap(entry => OptimizerOperationEntry.is(entry) ? [entry.data.id] : []));
  const order = new Map<string,number>();
  const inputs = view.entries.flatMap((entry,index) => {
    if (SteeringEntry.is(entry) || FactContextEntry.is(entry) || GoalContextEntry.is(entry) || durablePlanContextEntry.is(entry) || CompactionEntry.is(entry) || ResetEntry.is(entry)) return [];
    return (entry.model ?? []).flatMap((message,offset) => message.role === "user" ? [{index,key:offset === 0 ? String(entry.id) : `${entry.id}:message:${offset}`}] : []);
  });
  const inputAt = new Map(inputs.map(input => [input.index,input]));
  const owners = new Map<string,string>();
  let previousInput:string|undefined, idle=true;
  const endingCalls = new Set<string>();
  const preparation = new Set(["optimizer.prepare-tools","optimizer.tool-judge","optimizer.apply-tools"]);
  view.entries.forEach((entry,index) => {
    const key = OptimizerOperationEntry.is(entry) ? `optimizer:${fingerprint(entry.data.id)}` : `${entry.id}:optimizer`;
    if (!order.has(key)) {
      order.set(key,index);
      if (OptimizerOperationEntry.is(entry) || OptimizerNotice.is(entry)) {
        const next = inputs.find(input => input.index > index);
        const owner = OptimizerOperationEntry.is(entry) && preparation.has(entry.data.name) && idle ? next?.key : previousInput ?? next?.key;
        if (owner) owners.set(key,owner);
      }
    }
    const input = inputAt.get(index);
    if (input) {previousInput=input.key;idle=false;}
    if (ResetEntry.is(entry)) {previousInput=undefined;idle=true;}
    if (codemodeTemplateRunEndEntry.is(entry)) endingCalls.add(entry.data.callId);
    if (ToolResultEntry.is(entry) && !entry.data.diagnostics?.some(item => item.code === "aborted") && entry.model?.some(message => message.role === "toolResult" && endingCalls.has(message.toolCallId))) idle=true;
    if (durableStopEntry.is(entry) || entry.model?.some(message => message.role === "assistant" && (isFinalAssistantMessage(message.content,message.stopReason) || message.stopReason === "aborted" || message.stopReason === "error"))) idle=true;
  });
  return {rows:[...optimizerOperationRows(view,current),...view.entries.flatMap(entry => OptimizerNotice.is(entry) && !(entry.data.code === "still-stuck" && operations.has(`nudge:${entry.data.id}`)) ? [{type:"extension" as const,key:String(entry.id)+":optimizer",timestamp:entry.data.at,render:(ctx:Parameters<typeof ids.abortForm>[0]) => {
    // Offer Stop only while the run the notice is about is still going; the composer owns the abort form.
    const stop = entry.data.code === "still-stuck" && current !== null && entry.data.runId === current ? buttonHtml({type:"submit",variant:"secondary",content:{kind:"caption",caption:"Stop"},attributesHtml:`form="${ids.abortForm(ctx)}"`}) : "";
    return transcriptRow(`<div class="agent-note system token-optimizer-note" role="status"><p>${escapeHtml(entry.data.text)}</p>${stop}${entry.data.code === "optimizer-command" ? actionLinkHtml({href:`/settings?section=token-optimizer&focus=${encodeURIComponent(JSON.stringify([ctx.workspaceId,ctx.agentId]))}`,variant:"secondary",content:{kind:"caption",caption:"Settings"}}) : ""}</div>`);
  }}] : [])].sort((a,b) => order.get(a.key)!-order.get(b.key)!).flatMap(row => {
    const owner=owners.get(row.key);
    // Preparation can precede admission. Keep it with the eventual prompt, never above it.
    return owner ? [{...row,afterInputEntryId:owner}] : row.key.endsWith(":optimizer") ? [row] : [];
  })};
}};
export const NativeOptimizerSessions = defineDoc<{sessions:Record<string,{host:HostSession;begin:number;end:number|null}>}>({kind:"kintsugi.token-optimizer.sessions",version:1,scope:"session",initial:() => ({sessions:{}}),checkpointWhen:() => false});
const NativeEpoch = defineDoc<{id:string|null}>({kind:"kintsugi.token-optimizer.epoch",version:1,scope:"conversation",history:"latest",fork:"initial",initial:() => ({id:null}),checkpointWhen:() => false});
type Filter = NonNullable<AgentState["tools"]>|null;
const NativeMask = defineDoc<{initialized:boolean;baseline:Filter;rendered:Filter;owned:string[]}>({kind:"kintsugi.token-optimizer.mask",version:1,scope:"conversation",history:"latest",fork:"current",initial:() => ({initialized:false,baseline:null,rendered:null,owned:[]}),checkpointWhen:() => false});
/** Footer chips refresh at most this often while optimizer state changes. */
const chipDelayMs = 250;
/** What an Agent's composer footer shows; `focus` opens that Agent's row in Settings. */
export type OptimizerChip = {mode:"observe"|"active";facts:number;hidden:number;suggestions:number;nudged:boolean;focus:string};
/** Automatic picks wait this long before a prompt goes ahead without them. */
const promptPickLimitMs = 20_000;
const actorSchema = Type.Tuple([Type.String(),Type.String()]);
function actor(host:HostSession) {const value:unknown = JSON.parse(host.id);Value.Assert(actorSchema,value);return value[0];}
const active = new Map<string,ReturnType<typeof createNativeTokenOptimizer>>();
export function nativeTokenOptimizers() {return [...active.entries()];}
export function createNativeTokenOptimizer(options:{workspaceId:string;harness:() => Harness;models:Models;registry:RegistryReader;configuration:TokenOptimizerConfiguration;workspaceTitle?:() => Promise<string|null>;readSavedOutput?:SavedOutputReader;database?:AgentDatabase}) {
  const hosts = new Map<ConversationId,HostSession>(), subagents = new Map<ConversationId,HostSession>(), excluded = new Set<ConversationId>(), modelFree = new Map<ConversationId,boolean>(), preparing = new Set<ConversationId>();let maintenance:ConversationId|undefined, stop:(() => void)|undefined, observer:(() => void)|undefined;
  let events = Promise.resolve();
  const chips = new Map<ConversationId,OptimizerChip>(), chipListeners = new Set<(id:ConversationId) => void>();
  let chipRefresh:Promise<void>|null = null, chipAgain = false, detached = false;
  /** Reads only the session, repository and run records the chip needs, once per refresh pass. */
  async function summarize(host:HostSession,sessions:Record<string,LearningSession>,knowledge:Knowledge|undefined):Promise<OptimizerChip|null> {
    const policy = options.configuration.policy(options.workspaceId,actor(host));
    if (!policy.enabled || policy.mode === "off") return null;
    const session = sessions[sessionKey(host.scope,host.parent ?? host.id)], run = await options.harness().snapshot(RunDoc,sessionKey(host.scope,host.id),context);
    const current = run && !run.closed ? run.decisions.filter(decision => decision.runId === run.guard?.runId) : [];
    const nudged = current.some(decision => decision.status === "queued" || decision.status === "consumed" || decision.status === "simulated");
    return {mode:policy.mode,facts:session?.injectedIds.length ?? 0,hidden:host.parent ? 0 : session?.frozenMask.length ?? 0,suggestions:host.parent ? 0 : knowledge?.tools.proposal.length ?? 0,nudged,focus:JSON.stringify([options.workspaceId,actor(host)])};
  }
  /** Recomputes attached Agents' chips after a short pause; overlapping requests coalesce into one more pass. */
  function refreshChips() {
    if (detached) return Promise.resolve();
    if (chipRefresh) {chipAgain = true;return chipRefresh;}
    chipRefresh = (async () => {
      do {
        chipAgain = false;
        await new Promise(resolve => setTimeout(resolve,chipDelayMs));
        if (detached) return;
        const sessions = (await options.harness().snapshot(SessionsDoc,context))?.sessions ?? {}, scope = [...hosts.values()][0]?.scope;
        const knowledge = scope ? await options.harness().snapshot(KnowledgeDoc,scopeKey(scope),context) : undefined;
        for (const [id,host] of [...hosts,...subagents]) {
          const next = await summarize(host,sessions,knowledge), previous = chips.get(id);
          if (JSON.stringify(next ?? null) === JSON.stringify(previous ?? null)) continue;
          if (next) chips.set(id,next);else chips.delete(id);
          for (const listener of chipListeners) listener(id);
        }
      } while (chipAgain);
    })().catch(error => console.error("Token optimizer status refresh failed",error)).finally(() => {chipRefresh = null;});
    return chipRefresh;
  }
  const picks = new Map<ConversationId,{at:number;ms:number;hidden:string[]|null;note:string|null}>();
  async function prepare(host:HostSession,task:string,requestId:string,attachments:AttachmentType[] = [],expiresAt?:number) {
    if ((await options.harness().snapshot(LiveDoc,host.conversationId,context))?.run) throw new Error("Wait for the Agent to become idle before picking tools for a task");
    return optimizer.prepareTools(host,task,attachments,requestId,{index:0,reauditEvery:0,expiresAt},async () => (expiresAt === undefined || Date.now() < expiresAt) && hosts.get(host.conversationId)?.id === host.id && !(await options.harness().snapshot(LiveDoc,host.conversationId,context))?.run);
  }
  /**
   * Subagents are recognised from the Agent catalogue the first time their conversation is seen, which is no later than
   * their first request. One-shot and read-only Agents are not subagents here; their tool use still counts as evidence.
   */
  async function subagentHost(id:ConversationId):Promise<HostSession|null> {
    if (subagents.has(id)) return subagents.get(id)!;
    if (excluded.has(id)) return null;
    const record = (await options.harness().snapshot(WorkspaceAgents,context))?.agents.find(row => row.durableId === id || row.branches?.includes(id));
    if (!record || !record.parentId || record.readOnly || record.oneShotCallId) {excluded.add(id);return null;}
    const parent = [...hosts.values()].find(host => actor(host) === record.rootId);if (!parent) return null;
    // The subagent's actor is its root Agent, so it follows that Agent's Settings override.
    const host:HostSession = {...parent,id:JSON.stringify([actor(parent),`subagent:${record.agentId}:${parent.id}`]),conversationId:id,parent:parent.id};
    subagents.set(id,host);return host;
  }
  const domain:HostDomain = {integrationId:"kintsugi.builtin",session:async id => {
    const host = hosts.get(id);if (!host) return subagentHost(id);
    if (modelFree.get(id)) return {...host,delegated:true};
    return host;
  },tool:nativeOptimizerTool,arguments:(_name,args) => decodeArguments(args),decode:decodeResult,
    async catalogue(host) {
      const conversation = await options.harness().conversation(host.conversationId,context);if (!conversation) throw new Error("Optimizer conversation is absent");
      const agent = await conversation.agent(context), stored = await options.harness().snapshot(NativeMask,host.conversationId,context), settings = await options.harness().snapshot(AgentDoc,host.conversationId,context), baseline = stored?.initialized ? stored.baseline : settings?.tools ?? null;
      const extensions = new Set(agent.extensions.map(extension => extension.name)), exposed = new Set([...agent.tools,...agent.callable,...agent.deferred].map(tool => tool.name));
      const tools = [...new Map(options.registry.snapshot().tools().filter(item => extensions.has(item.extension.name)).map(item => [item.tool.name,item.tool])).values()].filter(tool => Array.isArray(baseline) ? baseline.includes(tool.name) : !baseline?.remove.includes(tool.name)).map(tool => ({name:tool.name,description:tool.description.slice(0,4096),revision:fingerprint(JSON.stringify([tool.name,tool.description,tool.parameters,tool.callers])),protected:/plan|user|ask|permission|agent|delegat|message|stop|cancel|credential|recover|codemode|tool_search|tool_output|history/i.test(tool.name),highRisk:!nativeOptimizerTool(tool.name).readOnly,exposed:exposed.has(tool.name)}));
      return {revision:fingerprint(JSON.stringify(tools.map(({exposed:_exposed,...tool}) => tool))),source:"native-registry-and-agent-filter",complete:true,tools};
    },
    async setTools(host,excluded,expiresAt) {
      const catalogue = await domain.catalogue(host), safe = excluded.filter(name => catalogue.tools.some(tool => tool.name === name && !tool.protected));
      await options.harness().commit(async tx => {
        const owner = await tx.doc(NativeMask,host.conversationId), agent = await tx.doc(AgentDoc,host.conversationId), current:Filter = agent.tools === undefined ? null : detach({value:agent.tools}).value;
        if (!owner.initialized) {owner.baseline = current;owner.rendered = current;owner.initialized = true;}
        if (JSON.stringify(current) !== JSON.stringify(owner.rendered)) throw new Error("The tool filter changed outside the optimizer; refusing to overwrite another owner's restrictions");
        const baseline:Filter = detach({value:owner.baseline}).value, next:Filter = Array.isArray(baseline) ? baseline.filter(name => !safe.includes(name)) : safe.length ? {remove:[...new Set([...(baseline?.remove ?? []),...safe])]} : baseline;
        if (JSON.stringify(current) !== JSON.stringify(next) && !preparing.has(host.conversationId) && (await tx.doc(LiveDoc,host.conversationId)).run) throw new Error("Task preparation expired while the Agent started work");
        if (expiresAt !== undefined && Date.now() >= expiresAt) throw new Error("Task preparation expired before tool changes committed");
        if (JSON.stringify(current) !== JSON.stringify(next)) {if (next === null) delete agent.tools;else agent.tools = next;}
        owner.rendered = next;owner.owned = safe;
      },context);
    },
    incrementalLearning:true,
    async learningOwner(id) {
      return options.harness().commit(async tx => {
        const {agents}=await tx.doc(WorkspaceAgents);
        const child=agents.find(row=>row.parentId && (row.durableId===id || row.branches?.includes(id)));
        if (!child) return null;
        const root=agents.find(row=>!row.parentId && row.agentId===child.rootId);
        if (!root) return null;
        const {id:epoch}=await tx.doc(NativeEpoch,root.durableId);
        if (!epoch) return null;
        const owner=(await tx.doc(NativeOptimizerSessions)).sessions[epoch]?.host;
        return owner ? detach(owner) : null;
      },context);
    },
    async trajectory(host,cutoff,after) {
      const record = (await options.harness().snapshot(NativeOptimizerSessions,context))?.sessions[host.id];if (!record) return {kind:"absent",reason:"No native logical session record"};
      return nativeOptimizerTrajectory(options.harness(),host,record.begin,record.end,cutoff,tx=>learningChildren(tx,host),after);
    },
  };
  async function learningChildren(tx:Tx,host:HostSession):Promise<Iterable<ConversationId>> {
    const rootAgent=actor(host), {agents}=await tx.doc(WorkspaceAgents);
    return (function* () {
      for (const row of agents) if (row.parentId && row.rootId===rootAgent) {
        yield row.durableId;
        if (row.branches) yield* row.branches;
      }
    })();
  }
  const transport = createSdkModelTransport(options.models);
  async function planFor(host:HostSession) {
    // Child Agents have separate plans/tasks; never borrow the root's objective.
    const child = host.parent ? (await options.harness().snapshot(WorkspaceAgents,context))?.agents.find(record => record.durableId === host.conversationId || record.branches?.includes(host.conversationId)) : undefined;
    if (host.parent && !child) return null;
    const plan = agentPlanStore().read(options.workspaceId,child?.agentId ?? actor(host));return plan.revision ? {revision:plan.revision,steps:plan.plan} : null;
  }
  async function goalFor(host:HostSession) {
    const binding = await options.harness().snapshot(OptimizerPlanBinding,host.conversationId,context);
    const task = optimizerPlanTask((await options.harness().snapshot(LiveDoc,host.conversationId,context))?.run);
    if (task === null || binding?.task !== task) return null;
    const plan = await planFor(host);
    const goal = plan?.revision === binding.revision ? judgeGoal(plan) : null;
    return goal ? {plan:goal,task} : null;
  }
  const optimizer = createTokenEconomizer({harness:options.harness,backgroundOwner:() => {if (maintenance === undefined) throw new Error("Optimizer maintenance owner is not attached");return maintenance;},domain,...transport,goal:goalFor,onOperation:recordOptimizerOperation,policy:host => options.configuration.policy(options.workspaceId,actor(host)),onNotice:async notice => {if (["tools-applied","tools-restored","tool-publication-refused","still-stuck"].includes(notice.code)) return;const rows = (await options.harness().snapshot(NativeOptimizerSessions,context))?.sessions, host = rows?.[notice.sessionId]?.host ?? [...subagents.values()].find(row => row.id === notice.sessionId);if (host) await options.harness().commit(async tx => {const state = await tx.doc(NativeNotices);if (state.ids.includes(notice.id)) return;await tx.appendEntry(OptimizerNotice,host.conversationId,{data:{id:notice.id,text:notice.text,at:Date.now(),code:notice.code,runId:notice.runId}});state.ids.push(notice.id);},context);},onError:error => console.error("Token optimizer observation failed",error)});
  const outputStore = createToolOutputStore(options.database ?? workspaceAgentDatabase(options.workspaceId));
  const outputScope = async (id:ConversationId) => {const host = await domain.session(id);return host ? {owner:actor(host),lineage:await conversationLineage(options.harness(),id,context)} : null;};
  const outputExtension = createOptimizerOutputExtension({
    policyFor:async id => {const host = await domain.session(id);return host && !host.delegated ? options.configuration.policy(options.workspaceId,actor(host)) : null;},
    scope:outputScope,mark:id => captureMark(options.harness(),id,context),store:outputStore,readSaved:options.readSavedOutput ?? (path => readSavedWorkspaceOutput(options.workspaceId,path)),
    summarize:(id,input,timeoutMs) => optimizer.summarizeOutput(id,input,timeoutMs),
  });
  let pruneTimer:ReturnType<typeof setInterval>|undefined,pruning:Promise<void>|undefined;
  const prune = () => pruning ??= Promise.allSettled([outputStore.prune(),optimizer.purge()]).then(results => {
    for (const result of results) if (result.status === "rejected") console.error("Could not prune Token Optimizer storage",result.reason);
  }).finally(()=>{pruning=undefined;});
  const goalExtension = createOptimizerGoalsExtension({harness:options.harness,host:domain.session,policy:host => options.configuration.policy(options.workspaceId,actor(host)),drained:optimizer.drained,goal:goalFor,plan:planFor});
  optimizer.extension = {...optimizer.extension,tools:[...optimizer.extension.tools ?? [],...createToolOutputTools(outputStore,outputScope)],hooks:[...optimizer.extension.hooks ?? [],...outputExtension.hooks ?? [],...goalExtension.hooks ?? []]};
  async function start(conversation:Conversation,record:Pick<DurableAgentRecord,"agentId"|"parentId"|"readOnly"|"oneShotCallId">,event:"startup"|"new"|"resume"|"fork" = "startup",parentGroup?:string) {
    if (record.parentId || record.readOnly || record.oneShotCallId) return;
    if (event === "startup" && hosts.has(conversation.id)) return hosts.get(conversation.id)!
    const scope = {host:"kintsugi.builtin",repository:options.workspaceId,environment:"native-v1"}, known = (await options.harness().snapshot(NativeEpoch,conversation.id,context))?.id ?? null;
    // A known session keeps its frozen context. When a fresh session needs a context read, keep only its summary.
    const resumed = known !== null && Boolean((await options.harness().snapshot(SessionsDoc,context))?.sessions[sessionKey(scope,known)]);
    const isModelFree = (entry:EntryRecord|undefined) => entry?.model?.some(message => message.role === "assistant" && message.provider === "kintsugi" && message.model === "codemode-template") ?? false;
    let carried:Record<string,string> = {}, visibleHistory = true, inheritedModelFree = false;
    if (!resumed) {
      const {entries} = await conversation.context(context);
      carried = optimizerSections(entries);
      visibleHistory = entries.some(entry => (entry.model?.length ?? 0) > 0);
      inheritedModelFree = isModelFree(entries.findLast(entry => AssistantEntry.is(entry)));
    }
    const latest = resumed ? null : await latestOptimizerEntry(conversation);
    const host = await options.harness().commit(async tx => {
      const epoch = await tx.doc(NativeEpoch,conversation.id), sessions = await tx.doc(NativeOptimizerSessions);
      if (epoch.id === null) {
        epoch.id = JSON.stringify([record.agentId,crypto.randomUUID()]);
        const host:HostSession = {id:epoch.id,conversationId:conversation.id,scope,repositoryRoot:"/work",environmentRevision:"native-v1",classificationGroup:parentGroup ?? epoch.id,delegated:false};
        // Installing the adapter over old history never imports that history as live learning.
        const ancestors = parentGroup ? Object.values(sessions.sessions).filter(row => row.host.classificationGroup === parentGroup) : [];
        if (event === "fork" && !ancestors.length) throw new Error("Fork classification group has no native source boundary");
        sessions.sessions[epoch.id] = {host,begin:event === "fork" ? Math.min(...ancestors.map(row => row.begin)) : latest ?? 0,end:null};
      }
      const row = sessions.sessions[epoch.id];if (!row) throw new Error("Missing native optimizer epoch");row.end = null;return detach(row.host);
    },context);
    hosts.set(conversation.id,host);
    modelFree.set(conversation.id,resumed ? isModelFree(await lastAssistantEntry(conversation)) : inheritedModelFree);
    const existing = (await options.harness().snapshot(SessionsDoc,context))?.sessions[sessionKey(host.scope,host.id)];
    const carriedIds = existing ? existing.injectedIds : carried[contextSection] ? await carriedSnapshotIds(conversation,carried[contextSection]) : [];
    // Legacy forks may predate incremental learning. Read the actual fork bound
    // without scanning history so their inherited observations cannot earn new votes.
    const inheritedAt = !existing?.learning && !existing?.folded && host.classificationGroup !== host.id
      ? await options.harness().commit(async tx => (await tx.conversation(host.conversationId))?.parent?.at,context) : undefined;
    const live = await options.harness().snapshot(LiveDoc,conversation.id,context), mask = await options.harness().snapshot(NativeMask,conversation.id,context);
    const runningMask = live?.run && !live.run.afterRun && live.run.inputs.length > 0 ? existing?.frozenMask ?? mask?.owned ?? [] : undefined;
    preparing.add(conversation.id);
    queueMicrotask(() => void refreshChips());
    try {await optimizer.sessionStarted(host,{event,visibleHistory,carriedSections:carried,carriedIds,runningMask,learningAfter:inheritedAt !== undefined ? String(inheritedAt) : event === "fork" ? String(latest ?? 0) : undefined});} finally {preparing.delete(conversation.id);}
    return host;
  }
  async function end(id:ConversationId) {
    const host = hosts.get(id);if (!host) return;
    const normal = await options.harness().commit(async tx => {
      const row=(await tx.doc(NativeOptimizerSessions)).sessions[host.id];
      row.end ??= await optimizerWatermark(tx,id,await learningChildren(tx,host),row.begin,true);
      const live=await tx.doc(LiveDoc,id);
      return (!live.run || Boolean(live.run.afterRun)) && !live.runFailure;
    },context);
    await optimizer.sessionEnded(host,normal);hosts.delete(id);
  }
  return {optimizer,domain,start,end,
    async attach() {
      detached = false;
      maintenance = (await options.harness().root(context)).id;await optimizer.attach();
      // Expired outputs are never returned; this also removes them while nobody is using the workspace.
      await prune();clearInterval(pruneTimer);pruneTimer = setInterval(prune,900_000);pruneTimer.unref?.();
      const catalogue = await options.harness().snapshot(WorkspaceAgents,context), gates = await options.harness().snapshot(WorkspaceAdmission,context);
      if (!gates?.deleted) for (const record of catalogue?.agents ?? []) if (!record.readOnly && !record.parentId && !record.oneShotCallId && !gates?.closed.includes(record.durableId)) await start((await options.harness().conversation(record.durableId,context))!,record,"resume");
      stop = options.configuration.watch(async () => {await optimizer.updatePolicy(true);void refreshChips();});active.set(options.workspaceId,this);
      const source = options.harness().observeCommits({advance(publication) {
        // Optimizer state changed: refresh the footer chips after this publication, never inside it.
        if (publication.changes.some(change => change.type === "document" && /^(token-economizer|kintsugi\.token-optimizer)\./.test(change.record.kind))) queueMicrotask(() => void refreshChips());
        for (const change of publication.changes) if (change.type === "entry" && AssistantEntry.is(change.value)) modelFree.set(change.value.conversationId,change.value.model?.some(message => message.role === "assistant" && message.provider === "kintsugi" && message.model === "codemode-template") ?? false);
        for (const change of publication.changes) if (change.type === "entry" && (SystemEntry.is(change.value) || CompactionEntry.is(change.value))) {
          const entry = change.value, host = hosts.get(entry.conversationId);if (!host) continue;
          events = events.then(async () => {
            const compacted = CompactionEntry.is(entry), sections = compacted ? optimizerSections((await (await options.harness().conversation(host.conversationId,context))!.context(context)).entries) : optimizerSections([entry]);
            await optimizer.replaySections(host,sections,compacted);
          }).catch(error => console.error("Token optimizer section replay failed",error));
        }
      },end() {}});observer = () => source.detach();
    },
    async reset(conversation:Conversation,record:Pick<DurableAgentRecord,"agentId"|"parentId"|"readOnly">) {await end(conversation.id);await options.harness().commit(async tx => {(await tx.doc(NativeEpoch,conversation.id)).id = null;},context);return start(conversation,record,"new");},
    async optimizerSessions() {return [...hosts.values()];},
    prepare,
    lookup(id:ConversationId) {return hosts.get(id);},
    /** The footer chip for an Agent or subagent conversation; absent while the optimizer is off for it. */
    chip(id:ConversationId) {return chips.get(id);},
    /** Called with a conversation ID whenever that Agent's chip changes. */
    subscribeChips(listener:(id:ConversationId) => void) {chipListeners.add(listener);void refreshChips();return () => {chipListeners.delete(listener);};},
    /** Subagents seen for a root session, with their catalogue labels, for Settings. */
    async subagentsOf(host:HostSession) {const agents = (await options.harness().snapshot(WorkspaceAgents,context))?.agents ?? [];return [...subagents.values()].filter(row => row.parent === host.id).map(row => ({host:row,label:agents.find(agent => agent.durableId === row.conversationId || agent.branches?.includes(row.conversationId))?.label ?? "Subagent"}));},
    /** Display name for Settings; the catalogue is the source of Agent titles. */
    async title(host:HostSession) {const record = (await options.harness().snapshot(WorkspaceAgents,context))?.agents.find(row => row.durableId === host.conversationId || row.branches?.includes(host.conversationId));return record?.title || record?.label || actor(host);},
    agentId:actor,
    async workspaceTitle() {return await options.workspaceTitle?.() || options.workspaceId;},
    /** The most recent automatic tool pick for each Agent, for Settings. Not persisted. */
    lastPick(id:ConversationId) {return picks.get(id);},
    /**
     * Picks tools for a new prompt before it is admitted, while the Agent is idle. A slow or failed pick never
     * blocks the prompt: it is recorded for Settings and the prompt goes ahead with the current toolset.
     */
    async preparePrompt(id:ConversationId,task:string,attachments:AttachmentType[] = []) {
      const host = hosts.get(id);if (!host || !task.trim()) return;
      const policy = options.configuration.policy(options.workspaceId,actor(host));
      if (!policy.autoToolPicks || policy.toolJudge === "none" || policy.pruning === "off" || !(policy.mode === "active" || policy.mode === "observe" && policy.inferenceInObserve)) return;
      if ((await options.harness().snapshot(LiveDoc,id,context))?.run) return;
      const began = Date.now(), work = prepare(host,task,crypto.randomUUID(),attachments,began+promptPickLimitMs).then(mask => ({mask}),error => ({error:errorMessage(error)}));
      let timer:ReturnType<typeof setTimeout>|undefined;
      const timeout = new Promise<null>(resolve => {timer=setTimeout(resolve,promptPickLimitMs,null);});
      const outcome = await Promise.race([work,timeout]).finally(() => clearTimeout(timer));
      picks.set(id,{at:Date.now(),ms:Date.now()-began,hidden:outcome && "mask" in outcome ? outcome.mask : null,note:outcome === null ? "Took too long, so the prompt went ahead with the current tools." : "error" in outcome ? outcome.error : null});
    },
    async hostForAgent(agentId:string) {const record=(await options.harness().snapshot(WorkspaceAgents,context))?.agents.find(record=>record.agentId===agentId);const host=record&&hosts.get(record.durableId);if(!host)throw new Error("This Agent has no optimizer session.");return host;},
    async commandNotice(host:HostSession,id:string,text:string) {await options.harness().commit(async tx=>{const state=await tx.doc(NativeNotices);const key=`command:${host.id}:${id}`;if(state.ids.includes(key))return;state.ids.push(key);await tx.appendEntry(OptimizerNotice,host.conversationId,{data:{id:key,text,at:Date.now(),code:"optimizer-command"}});},context);},
    host(id:ConversationId) {const host = hosts.get(id);if (!host) throw new Error("This Agent has no optimizer logical session");return host;},
    async detach() {detached = true;clearInterval(pruneTimer);pruneTimer = undefined;await pruning;await events;stop?.();observer?.();await optimizer.close();await chipRefresh;if (active.get(options.workspaceId) === this) active.delete(options.workspaceId);},
    async close() {await events;for (const id of [...hosts.keys()]) await end(id);await this.detach();},
  };
}
export async function nativeOptimizerOptions(workspaceId:string,harness:() => Harness,models:Models,registry:RegistryReader) {const configuration = tokenOptimizerConfiguration();await configuration.load();return createNativeTokenOptimizer({workspaceId,harness,models,registry,configuration,workspaceTitle:() => readWorkspaceTitle(workspaceId)});}
