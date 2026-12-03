import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { durableMediaDatabase, initializeDurableMedia, clearAbandonedDurableUploads } from "./durable-media.ts";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { agentDatabase, agentDatabaseName, closeAgentDatabaseFile } from "./agent-database.ts";

/** Durable tables never collide with the derived history, output and recall tables. */
export const durableSqlitePrefix = "timeline_";
export const durableSqliteName = agentDatabaseName;

/** Retained App images use Pi Durable 1.7. Keep schema 2 for both new and existing stores. */
export function openWritableDurableStorage(db: SqliteDatabase) {
  return SqliteStorage.open(db, { prefix: durableSqlitePrefix, preserveSchema2: true });
}

export async function openBunDurableStorage(path: string) {
  const db = await agentDatabase(async () => path)();
  try {
  await initializeDurableMedia(db);
  await clearAbandonedDurableUploads(db);
  // Storage owns the shared file's lifetime; all cache operations use this same queue.
  const storage = await openWritableDurableStorage(durableMediaDatabase({
    exec: db.exec.bind(db), run: db.run.bind(db), runCounted: db.runCounted.bind(db),
    get: db.get.bind(db), all: db.all.bind(db), transaction: db.transaction.bind(db),
    close: () => closeAgentDatabaseFile(path),
  }));
  return storage;
  } catch (error) {await closeAgentDatabaseFile(path);throw error;}
}

/** Passive history reads support either schema without changing the store. */
export async function openReadOnlyDurableStorage(path: string) {
  const { openBunSqliteDatabase } = await import("@kintsugi/core/bun-sqlite");
  const db = await openBunSqliteDatabase(path, { mode: "read-only" });
  return SqliteStorage.open(durableMediaDatabase(db), { prefix: durableSqlitePrefix, readOnly: true });
}
