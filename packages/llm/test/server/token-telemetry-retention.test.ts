import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { maxTelemetrySpoolBytes, telemetryRetention, TokenTelemetryStore } from "../../src/server/token-telemetry-store.ts";

const directories: string[] = [];
afterEach(async () => { for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function databasePath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "telemetry-retention-"));
  directories.push(dir);
  return join(dir, "usage.sqlite");
}
const start = Date.UTC(2026, 9, 17);
const record = (id: string, total: number) => ({ id, provider: "fixture", model: "model", usage: { input: total, output: 0, total } });
const cursor = { offset: 1, identity: "file", metadata: "{}", skipping: false };

function rowCounts(store: TokenTelemetryStore) {
  const count = (table: "events" | "files" | "counters" | "state") => store.db.query<{ n: number }, []>(`SELECT count(*) AS n FROM ${table}${table === "state" ? " WHERE key LIKE 'source:%'" : ""}`).get()!.n;
  return { events: count("events"), files: count("files"), counters: count("counters"), sources: count("state") };
}

function pendingTotal(store: TokenTelemetryStore): number {
  return JSON.parse(store.db.query<{ usage: string }, []>("SELECT usage FROM pending").get()?.usage ?? "{}").total ?? 0;
}

function legacySchema(path: string) {
  const db = new Database(path, { strict: true });
  db.exec(`PRAGMA auto_vacuum=NONE;
    CREATE TABLE events (id TEXT PRIMARY KEY, usage TEXT NOT NULL);
    CREATE TABLE counters (source TEXT NOT NULL, id TEXT NOT NULL, usage TEXT NOT NULL, PRIMARY KEY(source,id));
    CREATE TABLE files (path TEXT PRIMARY KEY, offset INTEGER NOT NULL, identity TEXT NOT NULL, skipping INTEGER NOT NULL, metadata TEXT NOT NULL);
    CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  db.query("INSERT INTO events VALUES (?,?)").run("old", JSON.stringify(record("old", 5).usage));
  db.query("INSERT INTO counters VALUES (?,?,?)").run("legacy", "branch", JSON.stringify(record("branch", 5).usage));
  db.query("INSERT INTO files VALUES (?,?,?,?,?)").run("legacy.jsonl", 42, "old", 0, "{}");
  db.exec("INSERT INTO state VALUES ('source:legacy','1')");
  db.close();
}

test("inactive rows expire and their replay does not add a lifetime total", async () => {
  let now = start;
  const path = await databasePath();
  const store = new TokenTelemetryStore(path, () => now);
  try {
    store.event(record("old", 5), now);
    store.counter("inactive", record("branch", 5));
    store.markSource("inactive"); store.saveCursor("inactive.jsonl", cursor);
    store.discard();
    now += telemetryRetention.idleAgeMs + 1;
    store.maintain(now);
    expect(rowCounts(store)).toEqual({ events: 0, counters: 0, files: 0, sources: 0 });
    const floor = store.nativeReplayFloor();
    store.maintain(now - 1000);
    expect(store.nativeReplayFloor()).toBe(floor);
    store.event(record("old", 5), start);
    store.counter("inactive", record("branch", 100));
    expect(store.pending()).toBe(0);
    store.counter("inactive", record("branch", 103));
    store.event(record("fresh", 7), now);
    expect(pendingTotal(store)).toBe(10);
  } finally { store.close(); }
});

test("large legacy lookup tables are capped without replaying evicted native IDs", async () => {
  const store = new TokenTelemetryStore(await databasePath(), () => start);
  try {
    // Simulate the sizes an older, unbounded App could leave on disk.
    store.transaction(() => {
      const addEvent = store.db.query("INSERT INTO events VALUES (?,?)");
      const addCounter = store.db.query("INSERT INTO counters VALUES (?,?,?)");
      const encoded = JSON.stringify(record("fixture", 5).usage);
      for (let i = 0; i <= telemetryRetention.events; i++) addEvent.run(`event-${i}`, encoded);
      for (let i = 0; i <= telemetryRetention.counters; i++) addCounter.run("origin", `counter-${i}`, encoded);
      for (let i = 0; i <= telemetryRetention.files; i++) { store.saveCursor(`file-${i}`, cursor); store.markSource(`source-${i}`); }
    });
    store.maintain(start);
    expect(rowCounts(store)).toEqual({ events: 0, counters: telemetryRetention.counters, files: telemetryRetention.files, sources: telemetryRetention.sources });
    expect(store.nativeReplayFloor()).toBe(start);
    store.event(record("event-0", 5), start);
    store.counter("origin", record("counter-0", 100));
    expect(store.pending()).toBe(0);
    expect(rowCounts(store).counters).toBe(telemetryRetention.counters);
  } finally { store.close(); }
});

for (const legacy of [false, true]) {
  test(`${legacy ? "legacy" : "new"} database returns freed spool pages while preserving baselines`, async () => {
    const path = await databasePath();
    if (legacy) legacySchema(path);
    const store = new TokenTelemetryStore(path, () => start);
    try {
      store.maintain(start);
      if (legacy) {
        expect(store.cursor("legacy.jsonl")?.offset).toBe(42);
        expect(store.hasSource("legacy")).toBe(true);
        store.event(record("old", 5), start);
        expect(store.pending()).toBe(0);
      }
      const block = "x".repeat(1024 * 1024);
      store.transaction(() => {
        for (let i = 0; i < maxTelemetrySpoolBytes / block.length; i++) store.db.query("INSERT INTO batches(created,payload) VALUES (?,?)").run(start, block);
      });
      const filled = (await stat(path)).size;
      expect(filled).toBeGreaterThanOrEqual(maxTelemetrySpoolBytes);
      store.discard(); store.reclaimSpace();
      expect((await stat(path)).size).toBeLessThan(1024 * 1024);
      expect(store.queued()).toBe(0);
      if (legacy) expect(rowCounts(store)).toEqual({ events: 1, counters: 1, files: 1, sources: 1 });
      // A retained older App can still use its positional INSERT statements.
      store.db.query("INSERT INTO counters VALUES (?,?,?)").run("older-app", "new", JSON.stringify(record("new", 0).usage));
    } finally { store.close(); }
  });
}
