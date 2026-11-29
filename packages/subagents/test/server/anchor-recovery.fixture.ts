import { BACKGROUND_CONTEXT as context, awaitWithContext } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { Harness, createRegistry, defineExtension, defineTask, type Task } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openBunSqliteDatabase } from "@kintsugi/core/bun-sqlite";
import { createNativeDelegationExtension } from "../../src/server/native-runtime.ts";
import { anchorTaskName } from "../../src/server/native-state.ts";
const db = await openBunSqliteDatabase(process.argv[2], { checkpointIntervalMs: 0 });
const registry = createRegistry();
let harness: Harness;
const extension = createNativeDelegationExtension(() => harness, async () => undefined, () => undefined);
const legacy = process.argv[3] === "seed-legacy";
// Seed the old implementation under its unchanged durable name and version.
registry.install(legacy ? defineExtension({ ...extension, tasks: extension.tasks!.map(task => task.definition.name !== anchorTaskName ? task : defineTask<Record<string, never>, { phase: "alive" }, null>({
  name: anchorTaskName, version: 1, initial: () => ({ phase: "alive" }),
  phases: { async alive(_task, _runtime, ctx) { await awaitWithContext(new Promise<never>(() => {}), ctx); } },
  async abort(_task, runtime, ctx) { await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted", result: null } }), ctx); },
})) }) : extension);
const running = defineTask<Record<string, never>, { phase: "run" }, null>({ name: "test.interrupted", version: 1, initial: () => ({ phase: "run" }), phases: { async run(_task, _runtime, ctx) { await awaitWithContext(new Promise<never>(() => {}), ctx); } }, async abort(_task, runtime, ctx) { await runtime.commit(() => ({status: "terminal", outcome: {status: "aborted",result: null}}), ctx); } });
registry.install(defineExtension({ name: "test.interrupted", tasks: [running] }));
harness = await Harness.open(await SqliteStorage.open(db), { models: createModels(), registry, onReport: () => {} }, context);
if (process.argv[3].startsWith("seed")) {
  const root = await harness.root(context);
  // SAFETY: The private token is selected by its stable production name and checkpoint shape.
  const anchor = extension.tasks!.find(task => task.definition.name === anchorTaskName)! as Task<Record<string, never>, { phase: "alive" }, null, object>;
  await harness.commit(async tx => {
    const owner = await tx.createTask(anchor, {}, { conversationId: root.id, ownership: { kind: "conversation" }, background: true });
    const child = await tx.createConversation({ ownership: { kind: "task", taskId: owner } });
    await tx.createTask(running, {}, { conversationId: child.id, ownership: { kind: "conversation" } });
  }, context);
}
harness.resume();
let records: { record: string }[] = [];
for (let i = 0; i < 100; i++) {
  records = await db.all("SELECT record FROM tasks ORDER BY id");
  const tasks = records.map(row => JSON.parse(row.record));
  if (tasks.length === 2 && tasks.some(task => task.kind === anchorTaskName && task.state.status === (legacy ? "running" : "sleeping")) && tasks.some(task => task.kind === running.definition.name && ["running", "terminal"].includes(task.state.status))) break;
  if (i === 99) throw new Error("Crash recovery fixture did not reach the expected task states");
  await Bun.sleep(10);
}
console.log(JSON.stringify(records.map(row => JSON.parse(row.record))));
// Deliberately skip Harness.close: the next process must recover a genuine
// persisted running task, not the graceful-close pending transition.
process.exit(0);
