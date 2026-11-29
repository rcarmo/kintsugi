import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, Harness, MemoryStorage, UserEntry, type Conversation, type ConversationView, type EntryRecord } from "@earendil-works/pi-durable";
import { DurableAgentPresentation, recentTranscript } from "../../src/server/durable-presentation.ts";
import { durableHistoryPageBytes } from "../../src/server/durable-history-page.ts";

const bytes = (entry: EntryRecord) => Buffer.byteLength(JSON.stringify(entry));
test("recent transcript is UTF-8 byte bounded, keeps one oversized entry, and preserves paging boundaries", async () => {
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
  try {
    const conversation = await harness.root(context);
    await conversation.commit(async tx => {
      for (let i = 0; i < 7; i++) await tx.appendEntry(UserEntry, conversation.id, { model: [{ role: "user", timestamp: i, content: `${i}:${"界".repeat(300_000)}` }] });
    }, context);
    const watch = await conversation.watch(context, { min: 10, max: 10 });
    try {
      const recent = recentTranscript(watch.value);
      expect(recent.entries).toHaveLength(2);
      expect(recent.entries.reduce((sum, entry) => sum + bytes(entry), 0)).toBeLessThanOrEqual(durableHistoryPageBytes);
      expect(recent.before).toBe(watch.value.entries.at(-3)!.id);
      expect(recentTranscript({ ...watch.value, entries: [], before: recent.before })).toEqual({ ...watch.value, entries: [], before: recent.before });
      const huge: ConversationView = { ...watch.value, entries: [{ ...watch.value.entries.at(-1)!, model: [{ role: "user", timestamp: 0, content: "界".repeat(800_000) }] }] };
      expect(recentTranscript(huge)).toBe(huge);
    } finally { await watch.stop(); }
  } finally { await harness.close(context); }
});

test("presentation never reconstructs provider context, pages once per boundary and resets stale pages on window rollover", async () => {
  const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
  try {
    const conversation = await harness.root(context);
    await conversation.commit(async tx => {
      for (let i = 0; i < 100; i++) await tx.appendEntry(UserEntry, conversation.id, { model: [{ role: "user", timestamp: i, content: `record-${i}-end` }] });
    }, context);
    let reads = 0, initial: ConversationView | undefined;
    const rolled = Promise.withResolvers<ConversationView>();
    const owner = {
      id: conversation.id,
      watch: async (...args: Parameters<Conversation["watch"]>) => {
        const watch = await conversation.watch(...args);
        initial = watch.value;
        return watch;
      },
      history: (...args: Parameters<Conversation["entries"]>) => { reads++; return conversation.entries(...args); },
    };
    const presentation = await DurableAgentPresentation.attach(owner, { workspaceId: "fixture", agentId: "root", branchId: String(conversation.id) }, context, frame => {
      if (frame.before !== initial?.before) rolled.resolve(frame);
    });
    try {
      expect(initial!.entries).toHaveLength(24);
      expect(initial!.before).toBeDefined();
      expect(reads).toBe(0);
      expect(presentation.displayedContextTokens).toBeUndefined();
      const before = initial!.before!;
      await presentation.loadEarlier(String(conversation.id), before, context);
      expect(presentation.displayedContextTokens).toBeGreaterThan(0);
      const previousReads = reads;
      await presentation.loadEarlier(String(conversation.id), before, context);
      expect(reads).toBe(previousReads);
      await conversation.commit(async tx => {
        for (let i = 100; i < 126; i++) await tx.appendEntry(UserEntry, conversation.id, { model: [{ role: "user", timestamp: i, content: `record-${i}-end` }] });
      }, context);
      const next = await rolled.promise;
      expect(next.entries).toHaveLength(24);
      expect(presentation.displayedContextTokens).toBeUndefined();
      await presentation.loadEarlier(String(conversation.id), next.before!, context);
      expect(reads).toBeGreaterThan(previousReads);
      expect(presentation.displayedContextTokens).toBeGreaterThan(0);
    } finally { await presentation.dispose(); }
    // Detaching presentation is passive; it must not close the execution owner.
    await conversation.commit(tx => tx.appendEntry(UserEntry, conversation.id, { model: [{ role: "user", timestamp: 126, content: "still writable" }] }), context);
  } finally { await harness.close(context); }
});
