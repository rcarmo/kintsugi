import { readDurableHistoryPage } from "./durable-history-page.ts";
import { storeDurableAttachments,readDurableAttachmentBytes } from "./durable-upload-store.ts";
import { join } from "node:path";
import { agentDatabaseName } from "./agent-database.ts";
import type { TreeFilterMode } from "./session-tree.ts";
import { FactContextEntry } from "@kintsugi/token-economizer/pi-durable";
import { appliedFactSnapshot } from "./token-optimizer-fact-snapshot.ts";
import { durableAttachmentEndpoint } from "./durable-attachments.ts";
import { forgetAgentCopies, workspaceAgentDatabase } from "./agent-database.ts";
import { collectDescendantUsage } from "./durable-usage.ts";
import { registerDurableTelemetry } from "./durable-telemetry.ts";
import { enabledModelOptionViews } from "@kintsugi/agent/server/model-state";
import { getAgentModelThinkingLevel } from "@kintsugi/llm/server";
import { publishWorkspaceAgentBusy } from "@kintsugi/agent/server";
import { startNotificationTurn, finishNotificationTurn } from "./turn-notifications.ts";
import { sendTurnNotification } from "./web-push.ts";
import { durableTimingEntry } from "./durable-timing.ts";
import { KintsugiCoreError } from "@kintsugi/core";
import { prepareWorkspaceRuntime } from "@kintsugi/workspace";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { contentText, getSupportedThinkingLevels, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { LiveDoc, InboxDoc, AgentDoc, UsageDoc, ProviderDoc, defineDoc, type Cursor, type EntryId, type EntryRecord, type EntryDraft, type AgentChange, type Conversation, type ConversationId, type ConversationView, type HarnessOptions, type LiveState } from "@earendil-works/pi-durable";
import { createDurableHarnessOptions, prepareDurableAgent, type DurableHarnessOptions } from "./durable-assembly.ts";
import { durableQueueResumeEntry, durableStopScope, commitDurableStop, markGatedDurableWork, settleStoppedDurableWork, WorkspaceAdmission, WorkspaceStops } from "./durable-lifecycle.ts";
import { durableImageEndpoint } from "./durable-images.ts";
import { isDurableUserEntry, submitDurableInput, unavailableDurableModel, type DurableInput } from "./durable-input.ts";
import { openDurableWorkspace, WorkspaceAgents, type DurableAgentRecord } from "./durable-workspace.ts";
import { expandWorkspaceSkillCommand } from "@kintsugi/agent/server/skills";
import type { WorkspaceAgentToolOptions } from "@kintsugi/agent/server/tools";
import { onValues } from "./durable-watch.ts";
import { purgeBuiltinWorkspaceContainerState } from "./builtin-agent-reset-storage.ts";

const context = BACKGROUND_CONTEXT;
const DurableHistoryLabels = defineDoc<{ labels: Record<string, string[]> }>({
  kind: "kintsugi.history-labels", version: 1, scope: "session", initial: () => ({ labels: {} }), checkpointWhen: () => false,
});
type AgentIdentity = Omit<DurableAgentRecord, "durableId">;
type SettingsChange = Pick<AgentChange, "model"> & { thinkingLevel?: string };

const dependencies = {
  harness: createDurableHarnessOptions,
  purge: purgeBuiltinWorkspaceContainerState,
  prepare: prepareDurableAgent,
  expand: expandWorkspaceSkillCommand,
  ready: prepareWorkspaceRuntime,
  async validateModel(ref: AgentChange["model"]) {
    if (!ref) throw new KintsugiCoreError("invalid_arguments", "Choose a connected model in Models");
    const selected = { provider: ref.provider, id: ref.modelId };
    const model = (await enabledModelOptionViews(selected)).find(item => item.provider === selected.provider && item.id === selected.id);
    if (!model?.available) throw unavailableDurableModel(ref, model?.unavailableReason);
  },
};
type DurableRuntimeDependencies = Omit<typeof dependencies, "purge"> & { purge?: typeof dependencies.purge };

/**
 * Native execution owner, not an AgentSession adapter. One instance per workspace.
 * Reads/attachment are passive; execution checks workspace readiness first.
 * Close/delete gates are durable; production must persist them before removing
 * tabs or disposing execution workspaces.
 */
export async function openDurableAgentRuntime(
  directory: string,
  workspaceId: string,
  options: WorkspaceAgentToolOptions = {},
  load: DurableRuntimeDependencies = dependencies,
) {
  const harnessOptions: DurableHarnessOptions = await load.harness(workspaceId, options, async (id, entry, context) => {
    await workspace.harness.commit(async tx => { await tx.appendEntry(durableTimingEntry, id, entry); }, context);
  }, () => workspace.harness);
  const workspace = await openDurableWorkspace(directory, workspaceId, harnessOptions);
  const { harness } = workspace;
  const tokenOptimizer = harnessOptions.tokenOptimizer;
  await tokenOptimizer?.attach();
  await harnessOptions.mcp?.attach();
  const agents = new Map<string, Promise<Awaited<ReturnType<typeof controller>>>>();
  // Host inputs may still be preparing outside the journal when Stop is saved.
  const inputEpochs = new Map<string, number>();
  const observers = new Set<() => Promise<void>>();
  observers.add(await registerDurableTelemetry(harness, workspaceId));
  const commandDrains = new Set<() => Promise<void>>();
  const usageListeners = new Set<() => void>();
  const workListeners = new Set<() => void>();
  const taskWatch = await harness.watchTaskGraph(context);
  taskWatch.start(async () => { for (const listener of workListeners) listener(); });
  observers.add(() => taskWatch.stop().then(() => {}));
  let suspended = false;
  const gates = await harness.snapshot(WorkspaceAdmission, context);
  let deleted = gates?.deleted ?? false;
  const closed = new Set(gates?.closed ?? []);
  let deleting: Promise<void> | undefined;
  let readiness: Promise<void> | undefined;

  // Share concurrent probes, not a permanent ready flag: a workspace can have
  // stopped since the previous command. A failed probe rejects before admission
  // and a later command can retry after the host repairs the workspace.
  async function checkReady() {
    assertOpen();
    readiness ??= load.ready(workspaceId).finally(() => { readiness = undefined; });
    await readiness;
    assertOpen();
  }

  async function readyForExecution() {
    await checkReady();
    // A close/delete may have fenced another root while readiness was pending.
    // Mark its work before any command enables this workspace-wide scheduler.
    await persistGates();
    // Native abort ends its run without admitting a new inbox boundary. Join
    // saved Stop cleanup before admitting later genuine input into that root.
    await settleStoppedDurableWork(harness);
    assertOpen();
  }

  async function settleTasks(conversationId?: ConversationId) {
    const inspection = await harness.inspect(context);
    const tasks = inspection.tasks.filter(({ record }) => conversationId === undefined || record.conversationId === conversationId);
    if (!tasks.length) return;
    await readyForExecution();
    await Promise.all(tasks.map(({ record }) => harness.waitForTask(record.id, context)));
  }

  async function persistGates() {
    await harness.commit(async (tx) => {
      const admission = await tx.doc(WorkspaceAdmission);
      admission.deleted = deleted;
      const records = (await tx.doc(WorkspaceAgents)).agents;
      const closedRoots = new Set(records.filter(record => (record.branches ?? [record.durableId]).some(id => closed.has(id))).map(record => record.agentId));
      for (const record of records) if (record.rootId && closedRoots.has(record.rootId)) for (const id of record.branches ?? [record.durableId]) closed.add(id);
      admission.closed = [...closed];
    }, context);
    await markGatedDurableWork(harness);
  }

  function assertOpen() {
    if (suspended) throw new Error("Durable agent runtime is suspended");
  }

  async function controller(conversation: Conversation, identity: AgentIdentity) {
    await tokenOptimizer?.start(conversation,identity);
    // Only host commands queue here, never generation/tool execution. Different
    // roots prepare independently, while model changes cannot race image sizing
    // and skill expansion for this root's next admission.
    let tail: Promise<void> = Promise.resolve();
    let closing: Promise<void> | undefined;
    const selectionListeners = new Set<() => Promise<void>>();
    const statusListeners = new Set<() => void>();
    const renderContext = { workspaceId, agentId: identity.agentId };
    let busy = false;
    let observation: Awaited<ReturnType<Conversation["watch"]>> | undefined;
    function statusChanged() { for (const listener of statusListeners) listener(); }
    function publishBusy(value: boolean) {
      busy = value;
      publishWorkspaceAgentBusy({ workspaceId, agentKey: `agent:${identity.agentId}`, busy });
      statusChanged();
    }
    async function committed(view: ConversationView) {
      for (const listener of usageListeners) listener();
      // SAFETY: Harness owns and versions the LiveDoc in this committed view.
      const live = view.docs[LiveDoc.definition.kind] as LiveState | undefined;
      const nextBusy = Boolean(live?.run || live?.compactions?.length);
      if (nextBusy === busy) return;
      if (nextBusy) startNotificationTurn(renderContext, statusChanged);
      publishBusy(nextBusy);
      if (!nextBusy) {
        const subscription = finishNotificationTurn(renderContext);
        if (subscription) void sendTurnNotification(renderContext, subscription).catch(error => console.error("Could not send Agent notification", error));
        // Completion consumers (Changes refresh, catalog loading, etc.) do not own
        // execution observation. Report their failure without terminating the watch.
        await options.events?.emit("workspace_agent_turn_finished", renderContext)
          .catch(error => console.error("Could not publish Agent turn completion", error));
      }
    }
    async function observe() {
      if (identity.readOnly) return;
      const previous = observation;
      observation = undefined;
      await previous?.stop();
      assertOpen();
      // Only the documents matter here, not the transcript.
      const watch = await conversation.watch(context, { min: 1 });
      if (suspended) { await watch.stop(); assertOpen(); }
      observation = watch;
      await committed(watch.value);
      watch.start(onValues(committed));
      void watch.closed.then(result => {
        if (observation !== watch || suspended) return;
        console.error("Agent execution observation ended", result);
        finishNotificationTurn(renderContext);
        publishBusy(false);
      });
    }
    observers.add(async () => {
      const watch = observation;
      observation = undefined;
      await watch?.stop();
      finishNotificationTurn(renderContext);
      if (busy) publishBusy(false);
    });
    async function record() {
      return (await harness.snapshot(WorkspaceAgents, context))!.agents.find(item => item.agentId === identity.agentId)!;
    }
    async function branches() {
      const current = await record();
      return current.branches ?? [current.durableId];
    }
    async function visibleNode(value: string) {
      const numeric = Number(value);
      if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(numeric)) return undefined;
      // SAFETY: validated positive entry bound; each scan below establishes fork visibility before use.
      const entryId = numeric as EntryId;
      for (const id of await branches()) {
        const branch = (await harness.conversation(id,context))!;
        const page = await branch.entries({maxEntryId:entryId},2,undefined,context);
        if (page.items[0]?.id === entryId) return {entry:page.items[0],parentId:page.items[1]?.id,branch:id};
      }
      return undefined;
    }
    async function tree(options?: {filter:TreeFilterMode;query:string;limit:number}) {
      assertOpen();
      const labels = (await harness.snapshot(DurableHistoryLabels,context))?.labels ?? {};
      type TreeEntry = EntryRecord | (Pick<EntryRecord,"id"|"kind"|"conversationId"> & {model?:{role:NonNullable<EntryRecord["model"]>[number]["role"];content:string}[]});
      const nodes = new Map<EntryId,{entry:TreeEntry;parentId?:EntryId;branch:ConversationId}>(),seen = new Set<EntryId>();
      const tokens = options?.query.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
      let totalMatches = 0;
      for (const id of await branches()) {
        const branch = (await harness.conversation(id,context))!;let cursor:Cursor|undefined,parentId:EntryId|undefined;
        do {
          const page = await branch.entries({order:"ascending"},options ? 8 : 32,cursor,context);cursor = page.next;
          for (const source of page.items) {
            const previous = parentId;parentId = source.id;
            if (seen.has(source.id)) continue;seen.add(source.id);
            let entry:TreeEntry = source;
            if (options) {
              const facts = FactContextEntry.is(source) ? appliedFactSnapshot(source.data.section) : undefined;
              const role = facts ? "toolResult" : source.model?.[0]?.role;
              const text = facts?.summary ?? (source.model?.map(message=>contentText(message.content)).join("\n") || source.kind);
              if (options.filter === "user-only" && role !== "user" || options.filter === "labeled-only" && !labels[String(source.id)]?.length || ["default","no-tools"].includes(options.filter) && role === "system" || options.filter === "no-tools" && role === "toolResult") continue;
              if (!tokens.every(token=>`${role} ${text} ${(labels[String(source.id)] ?? []).join(" ")}`.toLowerCase().includes(token))) continue;
              // UI navigation needs only a short text/role projection, never file bytes, tool details or reasoning.
              const preview = text.replace(/\s+/g," ").slice(0,240);
              entry = {id:source.id,kind:source.kind,conversationId:source.conversationId,model:role ? [{role,content:preview}] : undefined};
            }
            totalMatches++;nodes.set(entry.id,{entry,parentId:previous,branch:id});
            if (options && nodes.size > options.limit) nodes.delete([...nodes.keys()].reduce((a,b)=>a<b?a:b));
          }
        } while (cursor);
      }
      const active = (await conversation.entries({},1,undefined,context)).items[0]?.id;
      return {nodes:[...nodes.values()].sort((a,b)=>a.entry.id-b.entry.id),active,labels:Object.fromEntries([...nodes.keys()].flatMap(id=>labels[String(id)] ? [[String(id),labels[String(id)]!]] : [])),filtered:!!options,totalMatches};
    }
    async function assertIdle() {
      const live = await harness.snapshot(LiveDoc, conversation.id, context);
      const inbox = await harness.snapshot(InboxDoc, conversation.id, context);
      const records = (await harness.snapshot(WorkspaceAgents, context))!.agents;
      const scope = new Set(durableStopScope(records, conversation.id, !identity.parentId));
      const tasks = (await harness.inspect(context)).tasks;
      if (live?.run || live?.compactions?.length || inbox?.items.length || tasks.some(item => scope.has(item.record.conversationId) && item.record.kind !== "kintsugi.delegation-anchor")) {
        throw new Error("Stop the agent and wait for its work to finish before navigating history.");
      }
    }
    async function navigate(entryId: string, before: boolean) {
      await assertIdle();
      const selected = await visibleNode(entryId);
      if (!selected) throw new Error("History entry no longer exists.");
      const target = before ? selected.parentId ? await visibleNode(String(selected.parentId)) : undefined : selected;
      if (!target) throw new Error("Cannot rewind past the first history entry.");
      const next = await harness.commit(async tx => {
        assertAdmission();
        const catalog = await tx.doc(WorkspaceAgents);
        const current = catalog.agents.find(item => item.agentId === identity.agentId)!;
        const fork = await tx.forkConversation(target.branch, target.entry.id, { ownership: { kind: "ownerless" } });
        current.branches = [...(current.branches ?? [current.durableId]), fork.id];
        current.durableId = fork.id;
        return fork.id;
      }, context);
      const group = tokenOptimizer?.lookup(conversation.id)?.classificationGroup;
      await tokenOptimizer?.end(conversation.id);
      conversation = (await harness.conversation(next, context))!;
      await tokenOptimizer?.start(conversation,identity,"fork",group);
      await observe();
      await Promise.all([...selectionListeners].map(listener => listener()));
    }
    function stopScope() {
      return new Set(durableStopScope(catalogWatch!.value.agents, conversation.id, !identity.parentId));
    }
    function assertAdmission() {
      assertOpen();
      if (deleted) throw new Error("Durable workspace is deleted");
      if (closed.has(conversation.id)) throw new Error("Durable conversation is closed");
    }
    function command<T>(run: () => Promise<T>, metadataOnly = false): Promise<T> {
      const result = tail.then(() => {
        assertAdmission();
        if (identity.readOnly && !metadataOnly) throw new KintsugiCoreError("invalid_arguments", "This conversation is read-only. Start a new Agent to continue.");
        return run();
      });
      // The caller receives the rejection; a rejected command must not poison
      // the command line and prevent a later correction or Stop.
      tail = result.then(() => {}, () => {});
      return result;
    }

    async function known(requestId: string) {
      for (const id of await branches()) {
        const found = await harness.commit(tx => tx.submissionByRequest(id, requestId), context);
        if (found) return found;
      }
      return undefined;
    }
    async function configure(change: SettingsChange) {
      const current = await conversation.agent(context);
      const ref = change.model === undefined ? current.model : change.model;
      const model = ref ? harnessOptions.models.getModel(ref.provider, ref.modelId) : undefined;
      if (ref && !model) throw unavailableDurableModel(ref);
      if (change.model !== undefined) await load.validateModel(ref);
      const levels = model ? getSupportedThinkingLevels(model) : [];
      const requested = change.thinkingLevel ?? (change.model ? await getAgentModelThinkingLevel("builtin", { provider: change.model.provider, id: change.model.modelId }) : undefined);
      const thinkingLevel = levels.find(level => level === requested);
      if (change.thinkingLevel !== undefined && !thinkingLevel) throw new KintsugiCoreError("invalid_arguments", `Unsupported thinking level: ${change.thinkingLevel}`);
      await conversation.configure({ ...change, thinkingLevel }, context);
    }
    commandDrains.add(() => tail);
    await observe();
    return {
      subscribeSelection(listener: () => Promise<void>) { selectionListeners.add(listener); return () => { selectionListeners.delete(listener); }; },
      subscribeStatus(listener: () => void) { statusListeners.add(listener); return () => { statusListeners.delete(listener); }; },
      /** The token optimizer's footer status for this Agent; absent while it is off. */
      optimizerChip() { return tokenOptimizer?.chip(conversation.id); },
      subscribeOptimizer(listener: () => void) { return tokenOptimizer ? tokenOptimizer.subscribeChips(id => { if (id === conversation.id) listener(); }) : () => {}; },
      settings: () => conversation.agent(context),
      get hasStoppableWork() {
        const scope = stopScope();
        return Object.values(taskWatch.value.tasks).some(task => scope.has(task.conversationId) && task.kind !== "kintsugi.delegation-anchor");
      },
      subscribeWork(listener: () => void) { workListeners.add(listener); return () => { workListeners.delete(listener); }; },
      subscribeUsage(listener: () => void) { usageListeners.add(listener); return () => { usageListeners.delete(listener); }; },
      async descendantUsage() {
        const records = (await harness.snapshot(WorkspaceAgents, context))!.agents;
        return collectDescendantUsage(records, identity.agentId, id => harness.snapshot(UsageDoc, id, context));
      },
      async descendantCost() {
        const records = (await harness.snapshot(WorkspaceAgents, context))!.agents;
        return (await collectDescendantUsage(records, identity.agentId, id => harness.snapshot(UsageDoc, id, context)))?.cost;
      },
      async userMessages() {
        const { entries } = await conversation.context(context);
        return entries.filter(isDurableUserEntry).flatMap(entry => (entry.model ?? []).flatMap(message => message.role === "user" ? [contentText(message.content)] : []));
      },
      get id() { return conversation.id; },
      readOnly: Boolean(identity.readOnly),
      tree,
      async historyView(branchId?: string,before?:number) {
        const ids = await branches();
        const id = branchId === undefined ? conversation.id : ids.find(id => String(id) === branchId);
        if (id === undefined) throw new Error("History branch no longer exists.");
        return harness.commit(async tx => {
          // SAFETY: the HTTP boundary validates this positive cursor; it is the excluded overflow entry from the prior page.
          const maxEntryId = before as EntryId | undefined;
          const page = await readDurableHistoryPage(cursor=>tx.scanEntries({conversationId:id,maxEntryId},1,cursor));
          // SAFETY: These native JSON documents are typed by Harness. Detach transaction
          // overlays before commit settles; returning their proxies would invalidate the view.
          return JSON.parse(JSON.stringify({
            conversation: (await tx.conversation(id))!, entries: page.entries,before:page.before,
            docs: {
              [AgentDoc.definition.kind]: await tx.doc(AgentDoc, id),
              [LiveDoc.definition.kind]: before ? {} : await tx.doc(LiveDoc, id),
              [InboxDoc.definition.kind]: before ? {} : await tx.doc(InboxDoc, id),
              [UsageDoc.definition.kind]: await tx.doc(UsageDoc, id),
            },
          })) as ConversationView;
        }, context);
      },
      navigate(entryId: string, before = false) { return command(() => navigate(entryId, before)); },
      label(entryId: string, label: string, operation: "add" | "remove") {
        return command(async () => {
          const node = await visibleNode(entryId);
          if (!node) throw new Error("History entry no longer exists.");
          await harness.commit(async tx => {
            const doc = await tx.doc(DurableHistoryLabels);
            const existing = doc.labels[entryId] ?? [];
            doc.labels[entryId] = operation === "add" ? [...new Set([...existing, label.trim()])] : existing.filter(value => value !== label.trim());
          }, context);
        });
      },
      /** Fence immediately, persist before cancellation, retain passive history. */
      close() {
        assertOpen();
        closed.add(conversation.id);
        return closing ??= (async () => {
          await tail;
          await tokenOptimizer?.end(conversation.id);
          for (const id of await branches()) closed.add(id);
          await persistGates();
          for (const id of closed) await settleTasks(id);
        })().catch((error) => {
          closing = undefined;
          throw error;
        });
      },
      /** Canonical committed state, including partials and queued input. No scheduling. */
      watch: (...args: Parameters<Conversation["watch"]>) => conversation.watch(...args),
      history: (...args: Parameters<Conversation["entries"]>) => conversation.entries(...args),
      context: (...args: Parameters<Conversation["context"]>) => conversation.context(...args),
      async attachment(entryId: string, index: number) {
        if (entryId.startsWith("queued-")) return durableAttachmentEndpoint(conversation,entryId,index,context,id=>readDurableAttachmentBytes(join(directory,agentDatabaseName),id));
        for (const id of await branches()) {
          const response = await durableAttachmentEndpoint((await harness.conversation(id,context))!,entryId,index,context,id=>readDurableAttachmentBytes(join(directory,agentDatabaseName),id));
          if (response.status !== 404) return response;
        }
        return new Response("not found",{status:404});
      },
      image(entryId: string, contentIndex: number) {
        return (async () => {
          if (entryId.startsWith("queued-")) return durableImageEndpoint(conversation, entryId, contentIndex, context);
          for (const id of await branches()) {
            const response = await durableImageEndpoint((await harness.conversation(id, context))!, entryId, contentIndex, context);
            if (response.status !== 404) return response;
          }
          return new Response("not found", { status: 404 });
        })();
      },
      /** Commit searchable metadata without creating a second history file. */
      setTitle(title: string) {
        return command(() => harness.commit(async (tx) => {
          const catalog = await tx.doc(WorkspaceAgents);
          const record = catalog.agents.find((item) => item.durableId === conversation.id)!;
          record.title = title;
          const result = { ...record };
          if (record.branches) result.branches = [...record.branches];
          return result;
        }, context), true);
      },
      knownRequest(requestId: string) {
        return command(async () => Boolean(await known(requestId)));
      },
      submit(input: DurableInput) {
        const epoch = inputEpochs.get(identity.agentId) ?? 0;
        // Capture the durable boundary before joining the host command line.
        // A background Stop can commit while this input is still queued there.
        const submitted = harness.snapshot(WorkspaceStops, context).then(value => ({ value }), error => ({ error }));
        function assertInputAdmission() {
          assertAdmission();
          if ((inputEpochs.get(identity.agentId) ?? 0) !== epoch) throw new Error("Input was stopped before admission");
        }
        return command(async () => {
          assertInputAdmission();
          if (!input.requestId.trim()) throw new Error("A request ID is required for durable input");
          const boundary = await submitted;
          if ("error" in boundary) throw boundary.error;
          const branch = String(conversation.id);
          const savedEpoch = boundary.value?.inputEpochs?.[branch] ?? 0;
          function assertStopEpoch(epochs?: Record<string, number>) {
            if ((epochs?.[branch] ?? 0) !== savedEpoch) throw new Error("Input was stopped before admission");
          }
          const existing = await known(input.requestId);
          // The original admission wins even if the skill or model has gone
          // away, or a retry arrives with different text/attachments/settings.
          if (existing) return (await harness.submission(existing.id, context))!;
          assertStopEpoch((await harness.snapshot(WorkspaceStops, context))?.inputEpochs);
          await load.validateModel((await conversation.agent(context)).model);
          await readyForExecution();
          assertInputAdmission();
          // The task judge sees what the Agent will: the prompt, attachment notes and attached file types.
          if (!identity.readOnly) await tokenOptimizer?.preparePrompt(conversation.id, [input.text, ...input.attachmentNotes ?? []].join("\n\n"), (input.images ?? []).map(image => ({ extension: image.mimeType.split("/")[1] ?? "", mimeType: image.mimeType })));
          assertInputAdmission();
          return submitDurableInput(conversation, workspaceId, harnessOptions.models, input, context, async (id, text) => {
            const expanded = await load.expand(id, text);
            assertInputAdmission();
            return expanded;
          }, assertInputAdmission,files=>storeDurableAttachments(directory,files), async draft => {
            const id = await harness.commit(async tx => {
              assertInputAdmission();
              assertStopEpoch((await tx.doc(WorkspaceStops)).inputEpochs);
              return conversation.admit(tx, draft);
            }, context);
            return (await harness.submission(id, context))!;
          });
        });
      },
      configure(change: SettingsChange) {
        return command(() => configure(change));
      },
      /** Setup may fill an empty selection, but must never replace a user's choice. */
      configureDefaultModel(model: NonNullable<AgentChange["model"]>) {
        return command(async () => {
          if ((await conversation.agent(context)).model) return;
          await configure({ model });
        });
      },
      /** Withdraw only this inbox input; consumption and cancellation race atomically. */
      cancelQueuedInput(submissionId: string) {
        return command(async () => {
          const inbox = await harness.snapshot(InboxDoc, conversation.id, context);
          const input = inbox?.items.find(item => String(item.id) === submissionId && item.mode !== "write");
          return input ? await harness.abortSubmission(input.id, context, conversation.id) === "aborted" : false;
        });
      },
      /**
       * Promote a queued follow-up to steering in place, keeping its submission and queue position. A turn that ends in
       * an error leaves its queue behind on an idle agent; there, this resumes the queue from its start instead.
       */
      steerQueuedInput(submissionId: string) {
        return command(async () => {
          const outcome = await harness.commit(async tx => {
            const input = (await tx.doc(InboxDoc, conversation.id)).items.find(item => String(item.id) === submissionId);
            if (!input || input.mode === "write") return "gone";
            // Steering on an idle agent would place this input ahead of older follow-ups.
            if (!(await tx.doc(LiveDoc, conversation.id)).run) return "stranded";
            if (input.mode !== "followUp") return "gone";
            input.mode = "steer";
            return "steered";
          }, context);
          if (outcome === "gone") return false;
          if (outcome === "stranded") {
            await load.validateModel((await conversation.agent(context)).model);
            await readyForExecution();
            assertAdmission();
            // An idle conversation with queued items runs a boundary for the next submission, placing queued input in order.
            await conversation.submit({ type: "write", entry: { kind: durableQueueResumeEntry.kind, model: [] } }, context);
          }
          return true;
        });
      },
      /** Cancel one live tool and its owned work, without withdrawing the turn or queued input. */
      async abortTool(callId: string, note?: string) {
        // Cancellation must not queue behind admission or depend on Docker/image
        // readiness. The native abort mark owns cleanup and survives recovery.
        assertOpen();
        assertAdmission();
        if (identity.readOnly && !identity.oneShotCallId) throw new KintsugiCoreError("invalid_arguments", "This conversation is read-only. Start a new Agent to continue.");
        const selected = conversation.id;
        const taskId = await harness.commit(async tx => {
          assertAdmission();
          const slot = (await tx.doc(LiveDoc, selected)).tools?.find(tool => tool.callId === callId);
          if (!slot?.taskId || slot.status === "done") return;
          const task = await tx.task(slot.taskId);
          if (!task || task.conversationId !== selected || task.state.status === "terminal") return;
          const message = note?.trim();
          if (message) {
            slot.diagnostics ??= [];
            slot.diagnostics.push({ severity: "error", code: "cancelled_by_user", message: `The user manually cancelled this tool with the following note:\n${message}` });
          }
          return slot.taskId;
        }, context);
        if (taskId === undefined) return false;
        await harness.abortTask(taskId, context);
        return true;
      },
      /** Explicit Stop bypasses preparation, withdraws queued input and cancels owned work. */
      async stop() {
        assertAdmission();
        if (identity.readOnly) throw new KintsugiCoreError("invalid_arguments", "This conversation is read-only. Start a new Agent to continue.");
        const selected = conversation.id;
        const scope = stopScope();
        for (const record of catalogWatch!.value.agents) if (scope.has(record.durableId)) {
          inputEpochs.set(record.agentId, (inputEpochs.get(record.agentId) ?? 0) + 1);
        }
        // Persist before probing Docker/providers. Recovery applies this exact
        // scope before any progress; later genuine admissions remain allowed.
        await harness.commit(tx => commitDurableStop(tx, selected, !identity.parentId), context);
        await markGatedDurableWork(harness);
        try {
          const stopped = new Set(Object.values((await harness.snapshot(WorkspaceStops, context))?.tasks ?? {}).flat());
          if ((await harness.inspect(context)).tasks.some(({ record }) => stopped.has(record.id))) await readyForExecution();
        } catch (cause) {
          throw new Error("Stop saved. Workspace cleanup is pending until execution is available.", { cause });
        }
      },
      compact(instructions?: string) {
        return command(async () => {
          await load.validateModel((await conversation.agent(context)).model);
          await readyForExecution();
          assertAdmission();
          return conversation.compact(instructions, context);
        });
      },
      /** Reset context, retaining searchable history and the current settings. */
      reset() {
        return command(async () => {
          await assertIdle();
          await readyForExecution();
          assertAdmission();
          await conversation.reset(undefined, context);
          await tokenOptimizer?.reset(conversation,identity);
        });
      },
    };
  }

  const catalogWatch = await harness.watchDoc(WorkspaceAgents, context);
  catalogWatch!.start(onValues(async value => {
    if (suspended) return;
    for (const listener of workListeners) listener();
    for (const record of value.agents) {
      if (!record.parentId || record.readOnly || agents.has(record.agentId)) continue;
      const pending = (async () => controller((await harness.conversation(record.durableId, context))!, record))();
      agents.set(record.agentId, pending);
      await pending;
    }
  }));
  observers.add(async () => { await catalogWatch!.stop(); });

  return {
    /** Atomic passive import. No prompts, submissions, model calls, or task replay. */
    async importHistory(identity: Pick<DurableAgentRecord, "agentId" | "label" | "title">, entries: readonly EntryDraft[]) {
      assertOpen();
      return harness.commit(async tx => {
        assertOpen();
        const catalog = await tx.doc(WorkspaceAgents);
        const existing = catalog.agents.find(record => record.agentId === identity.agentId);
        if (existing) return existing.durableId;
        if (deleted) throw new Error("Durable workspace is deleted");
        const created = await tx.createConversation({ ownership: { kind: "ownerless" } });
        for (const entry of entries) await tx.appendEntry(created.id, entry);
        catalog.agents.push({ agentId: identity.agentId, label: identity.label, title: identity.title, durableId: created.id, readOnly: true });
        return created.id;
      }, context);
    },
    async admission() { assertOpen(); return harness.snapshot(WorkspaceAdmission, context); },
    /** Trusted native module access; public routes expose only scoped operations. */
    get harness() { return harness; },
    /** Discover retained histories without preparing prompts or starting work. */
    async catalog() {
      assertOpen();
      return (await harness.snapshot(WorkspaceAgents, context))!.agents;
    },
    /** Reuse one host command line per Kintsugi UUID; reopening never rebuilds its prompt. */
    agent(record: AgentIdentity, initial: Pick<AgentChange, "model" | "thinkingLevel"> = {}) {
      assertOpen();
      let pending = agents.get(record.agentId);
      if (!pending) {
        pending = (async () => {
          const catalog = await harness.snapshot(WorkspaceAgents, context);
          const existing = catalog?.agents.find((item) => item.agentId === record.agentId);
          if (!existing && deleted) throw new Error("Durable workspace is deleted");
          if (!existing) {
            await checkReady();
            if (deleted) throw new Error("Durable workspace is deleted");
          }
          const prepared = existing ? {} : await load.prepare(workspaceId, record.agentId, options, initial);
          assertOpen();
          if (!existing && deleted) throw new Error("Durable workspace is deleted");
          return controller(await workspace.agent(record, prepared), existing ?? record);
        })().catch((error) => {
          agents.delete(record.agentId);
          throw error;
        });
        agents.set(record.agentId, pending);
      }
      return pending;
    },
    /** Remove workspace-container receipts and delivered attachments after execution has been fenced. */
    async purgeWorkspaceData() { await load.purge?.(workspaceId); },
    /** Persist the permanent admission fence and abort all owned work without requiring workspace readiness. */
    async discard() {
      assertOpen();
      deleted = true;
      return deleting ??= persistGates().catch((error) => {
        deleting = undefined;
        throw error;
      });
    },
    /** Permanent admission fence; journal remains available for history and recovery. */
    async delete() {
      deleted = true;
      // New attachment/admission is fenced before waiting for in-flight preparation.
      await Promise.allSettled([...agents.values()]);
      await Promise.all([...commandDrains].map((drain) => drain()));
      await this.discard();
      await settleTasks();
      // The journal is retained; bounded copies of tool and MCP results are not.
      await forgetAgentCopies(workspaceAgentDatabase(workspaceId));
    },
    /** Host restart resumes durable tasks, never submits a synthetic user prompt. */
    async resume() {
      const catalog = (await harness.snapshot(WorkspaceAgents, context))!;
      await Promise.all(catalog.agents.filter(record => !record.readOnly && !closed.has(record.durableId)).map(record => this.agent(record)));
      await readyForExecution();
      // Passive opening stays non-blocking; recovered scripts need their tool definitions first.
      await harnessOptions.mcp?.ready();
      harness.resume();
    },
    /** Host shutdown/unload: stop observation and scheduling, not the task's effects. */
    async suspend() {
      suspended = true;
      await harnessOptions.mcp?.close();
      await tokenOptimizer?.close();
      await Promise.all([...observers].map(stop => stop()));
      await workspace.close();
    },
  };
}

export type DurableAgentRuntime = Awaited<ReturnType<typeof openDurableAgentRuntime>>;
export type DurableAgentController = Awaited<ReturnType<DurableAgentRuntime["agent"]>>;
