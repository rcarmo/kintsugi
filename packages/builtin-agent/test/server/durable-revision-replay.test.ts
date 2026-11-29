import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { createRegistry, defineDoc, Harness } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openBunSqliteDatabase } from "@kintsugi/core/bun-sqlite";

const Payload = defineDoc<{ index: number; text: string }>({ kind: "test.replay", version: 1, scope: "session", initial: () => ({ index: 0, text: "" }), checkpointWhen: () => false });
test("SQLite document replay pages revision tails and yields without changing state or delta counts", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kintsugi-replay-"));
  const path = join(directory, "agent.sqlite");
  let harness: Harness | undefined;
  try {
    const registry = createRegistry();
    harness = await Harness.open(await SqliteStorage.open(await openBunSqliteDatabase(path)), { models: createModels(), registry }, context);
    for (let index = 1; index <= 33; index++) await harness.commit(async tx => {
      const doc = await tx.doc(Payload); doc.index = index; doc.text = `${index}:` + "x".repeat(64 * 1024);
    }, context);
    const expected = await harness.snapshot(Payload, context);
    await harness.close(context); harness = undefined;
    const db = await openBunSqliteDatabase(path);
    let pages = 0, maximum = 0;
    const storage = await SqliteStorage.open({
      exec: db.exec.bind(db), run: db.run.bind(db), runCounted: db.runCounted.bind(db), get: db.get.bind(db), all: db.all.bind(db), close: db.close.bind(db),
      transaction: callback => db.transaction(tx => callback({
        exec: tx.exec.bind(tx), run: tx.run.bind(tx), runCounted: tx.runCounted.bind(tx), get: tx.get.bind(tx),
        async all<T extends object>(sql: string, ...params: Parameters<typeof tx.all>[1][]) {
          const rows = await tx.all<T>(sql, ...params);
          if (sql.includes("document_revisions") && sql.includes("seq >")) { pages++; maximum = Math.max(maximum, rows.length); expect(sql).toContain("LIMIT ?"); }
          return rows;
        },
      })),
    });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 0);
    try {
      harness = await Harness.open(storage, { models: createModels(), registry }, context);
      expect(await harness.snapshot(Payload, context)).toEqual(expected);
      expect(pages).toBeGreaterThan(4);
      expect(maximum).toBeLessThanOrEqual(8);
      expect(ticks).toBeGreaterThan(0);
    } finally { clearInterval(timer); }
  } finally {
    await harness?.close(context);
    await rm(directory, { recursive: true, force: true });
  }
});
