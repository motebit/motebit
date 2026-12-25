/**
 * #964: the mobile (expo-sqlite) event store assigns `version_clock`
 * atomically.
 *
 * Without an adapter-level `appendWithClock`, `EventStore.appendWithClock`
 * falls back to `getLatestClock()` then `append(max + 1)` across an await.
 * A concurrent append, or a sync that moves the push cursor, can land in
 * between; the event is then written at or below the push cursor and is
 * never pushed. These tests run the store over a mocked `expo-sqlite`
 * handle backed by a real SQLite FILE (better-sqlite3, resolved from
 * @motebit/persistence — the expo-sqlite-sync-cursor seam), and interleave
 * work between the store's database calls.
 */
import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("expo-sqlite", () => ({ openDatabaseSync: vi.fn() }));

import { ExpoSqliteEventStore } from "../adapters/expo-sqlite.js";
import { EventStore } from "@motebit/event-log";
import { EventType } from "@motebit/sdk";
import type { EventLogEntry } from "@motebit/sdk";

interface BetterDb {
  exec(sql: string): void;
  close(): void;
  prepare(sql: string): {
    run(...p: unknown[]): { changes: number };
    all(...p: unknown[]): unknown[];
    get(...p: unknown[]): unknown;
  };
}
// The mobile tsconfig carries no Node types (it targets React Native), so
// Node built-ins are loaded through non-literal specifiers.
const load = (m: string) => import(/* @vite-ignore */ m) as Promise<Record<string, unknown>>;
const { createRequire } = (await load("node:module")) as {
  createRequire: (path: string) => (id: string) => unknown;
};
const fs = (await load("node:fs")) as {
  mkdtempSync: (p: string) => string;
  rmSync: (p: string, o: { recursive: boolean; force: boolean }) => void;
};
const os = (await load("node:os")) as { tmpdir: () => string };
const requireFromPersistence = createRequire(
  decodeURIComponent(
    new URL("../../../../packages/persistence/package.json", import.meta.url).pathname,
  ),
);
const Database = requireFromPersistence("better-sqlite3") as new (path: string) => BetterDb;

const MOTEBIT_ID = "motebit-964";
const SECRET = "SECRET-DIAGNOSIS-964";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0)) f();
});

/**
 * An expo-sqlite handle over a real SQLite file. `afterNext(fn)` arms a
 * one-shot hook that runs `fn` with the raw database after the NEXT call
 * has executed — the window between two database calls of one store
 * method, where another writer on the same file can act.
 */
function fileHandle() {
  const dir = fs.mkdtempSync(`${os.tmpdir()}/motebit-expo-clock-`);
  const db = new Database(`${dir}/motebit.db`);
  cleanup.push(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  db.exec(`CREATE TABLE events (
    event_id TEXT PRIMARY KEY, motebit_id TEXT NOT NULL, device_id TEXT,
    event_type TEXT NOT NULL, payload TEXT NOT NULL, version_clock INTEGER NOT NULL,
    timestamp INTEGER NOT NULL, tombstoned INTEGER NOT NULL DEFAULT 0
  )`);
  let hook: ((raw: BetterDb) => void) | null = null;
  const after = <T>(result: T): T => {
    const h = hook;
    hook = null;
    if (h) h(db);
    return result;
  };
  return {
    handle: {
      runSync: (sql: string, params: unknown[] = []) => after(db.prepare(sql).run(...params)),
      getAllSync: (sql: string, params: unknown[] = []) => after(db.prepare(sql).all(...params)),
      getFirstSync: (sql: string, params: unknown[] = []) =>
        after(db.prepare(sql).get(...params) ?? null),
    },
    afterNext: (fn: (raw: BetterDb) => void) => (hook = fn),
    raw: db,
  };
}

function entry(id: string): Omit<EventLogEntry, "version_clock"> {
  return {
    event_id: id,
    motebit_id: MOTEBIT_ID,
    timestamp: Date.now(),
    event_type: EventType.StateUpdated,
    payload: { id },
    tombstoned: false,
  };
}

describe("ExpoSqliteEventStore appendWithClock (#964)", () => {
  it("an append racing a concurrent append and a push-cursor advance is still pushed", async () => {
    const { handle, afterNext } = fileHandle();
    const store = new EventStore(new ExpoSqliteEventStore(handle as never));
    await store.appendWithClock(entry("e1"));

    // A push cursor over the local log, as the sync engine keeps it: push
    // every event above the cursor, then move the cursor to the highest
    // clock pushed.
    let cursor = 0;
    const pushed = new Set<string>();
    const pushRows = (rows: { event_id: string; version_clock: number }[]): void => {
      for (const r of rows) {
        pushed.add(r.event_id);
        cursor = Math.max(cursor, r.version_clock);
      }
    };
    pushRows(await store.query({ motebit_id: MOTEBIT_ID, after_version_clock: cursor }));
    expect(cursor).toBe(1);

    // X's first database call runs; before X's next one, another writer on
    // the file appends y (atomically, at max + 1) and a sync pushes it and
    // advances the cursor.
    afterNext((raw) => {
      raw
        .prepare(
          `INSERT INTO events (event_id, motebit_id, device_id, event_type, payload, version_clock, timestamp, tombstoned)
           VALUES ('y', ?, NULL, ?, '{}', (SELECT COALESCE(MAX(version_clock), 0) + 1 FROM events WHERE motebit_id = ?), ?, 0)`,
        )
        .run(MOTEBIT_ID, EventType.StateUpdated, MOTEBIT_ID, Date.now());
      pushRows(
        raw
          .prepare(
            "SELECT event_id, version_clock FROM events WHERE motebit_id = ? AND version_clock > ?",
          )
          .all(MOTEBIT_ID, cursor) as { event_id: string; version_clock: number }[],
      );
    });
    const xClock = await store.appendWithClock(entry("x"));
    pushRows(await store.query({ motebit_id: MOTEBIT_ID, after_version_clock: cursor }));

    const all = await store.query({ motebit_id: MOTEBIT_ID });
    expect(new Set(all.map((e) => e.event_id))).toEqual(new Set(["e1", "x", "y"]));
    expect([...pushed].sort()).toEqual(["e1", "x", "y"]);
    expect(new Set(all.map((e) => e.version_clock)).size).toBe(all.length);
    expect(all.find((e) => e.event_id === "x")!.version_clock).toBe(xClock);
  });

  it("two concurrent appends take distinct clocks", async () => {
    const { handle } = fileHandle();
    const store = new EventStore(new ExpoSqliteEventStore(handle as never));
    const clocks = await Promise.all([
      store.appendWithClock(entry("a")),
      store.appendWithClock(entry("b")),
      store.appendWithClock(entry("c")),
    ]);
    expect([...clocks].sort()).toEqual([1, 2, 3]);
    const stored = (await store.query({ motebit_id: MOTEBIT_ID })).map((e) => e.version_clock);
    expect(stored.sort()).toEqual([1, 2, 3]);
  });

  it("a duplicate event_id is ignored and returns the clock it already holds", async () => {
    const { handle } = fileHandle();
    const store = new EventStore(new ExpoSqliteEventStore(handle as never));
    expect(await store.appendWithClock(entry("a"))).toBe(1);
    expect(await store.appendWithClock(entry("b"))).toBe(2);
    expect(await store.appendWithClock(entry("a"))).toBe(1);
    expect(await store.getLatestClock(MOTEBIT_ID)).toBe(2);
    expect(await store.query({ motebit_id: MOTEBIT_ID })).toHaveLength(2);
  });

  it("clocks are per motebit", async () => {
    const { handle } = fileHandle();
    const store = new EventStore(new ExpoSqliteEventStore(handle as never));
    expect(await store.appendWithClock(entry("a"))).toBe(1);
    expect(await store.appendWithClock({ ...entry("other"), motebit_id: "motebit-other" })).toBe(1);
    expect(await store.appendWithClock(entry("b"))).toBe(2);
  });

  // The clock path decides the stored payload in the same INSERT, as `append`
  // does (storedPayloadSql), and keeps the tombstoned flag it was given.
  it("an appendWithClock for a deleted node stores it redacted, with the tombstoned flag append stores", async () => {
    const { handle, raw } = fileHandle();
    const adapter = new ExpoSqliteEventStore(handle as never);
    const store = new EventStore(adapter);
    await adapter.redactMemoryContent(MOTEBIT_ID, "n1");

    const formed = (id: string, tombstoned: boolean) => ({
      event_id: id,
      motebit_id: MOTEBIT_ID,
      timestamp: Date.now(),
      event_type: EventType.MemoryFormed,
      payload: { node_id: "n1", content: SECRET },
      tombstoned,
    });
    await store.appendWithClock(formed("clock-live", false));
    await store.appendWithClock(formed("clock-tomb", true));
    await store.append({ ...formed("append-live", false), version_clock: 50 });
    await store.append({ ...formed("append-tomb", true), version_clock: 51 });

    const stored = raw
      .prepare("SELECT event_id, payload, tombstoned FROM events WHERE motebit_id = ?")
      .all(MOTEBIT_ID) as { event_id: string; payload: string; tombstoned: number }[];
    expect(stored).toHaveLength(4);
    expect(JSON.stringify(stored)).not.toContain(SECRET);
    const byId = new Map(stored.map((r) => [r.event_id, r]));
    for (const kind of ["live", "tomb"]) {
      const viaClock = byId.get(`clock-${kind}`)!;
      const viaAppend = byId.get(`append-${kind}`)!;
      expect(JSON.parse(viaClock.payload)).toMatchObject({
        content: "[REDACTED]",
        redacted_reason: "deleted",
      });
      expect(viaClock.payload).toBe(viaAppend.payload);
      expect(viaClock.tombstoned).toBe(viaAppend.tombstoned);
    }
    expect(byId.get("clock-live")!.tombstoned).toBe(0);
    expect(byId.get("clock-tomb")!.tombstoned).toBe(1);
  });

  // No migration-created tombstone table: the store's own ensure must run
  // before the INSERT that reads deleted_memory_nodes.
  it("appendWithClock on a database with no tombstone table creates it first", async () => {
    const { handle } = fileHandle();
    const store = new EventStore(new ExpoSqliteEventStore(handle as never));
    const clock = await store.appendWithClock({
      event_id: "first",
      motebit_id: MOTEBIT_ID,
      timestamp: Date.now(),
      event_type: EventType.MemoryFormed,
      payload: { node_id: "n1", content: "kept" },
      tombstoned: false,
    });
    expect(clock).toBe(1);
    const rows = await store.query({ motebit_id: MOTEBIT_ID });
    expect(rows.map((e) => e.payload.content)).toEqual(["kept"]);
  });
});
