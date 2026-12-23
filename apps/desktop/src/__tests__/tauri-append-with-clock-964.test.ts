/**
 * #964: the Tauri event store assigns `version_clock` atomically.
 *
 * Without an adapter-level `appendWithClock`, `EventStore.appendWithClock`
 * falls back to `getLatestClock()` then `append(max + 1)` — two IPC calls.
 * A concurrent append, or a sync that moves the push cursor, can land in
 * between; the event is then written at or below the push cursor and is
 * never pushed. These tests run the store over the same SQL the Rust
 * backend runs, on a real SQLite file, and interleave work between the
 * store's IPC calls.
 */
import { describe, it, expect, afterEach } from "vitest";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TauriEventStore, type InvokeFn } from "../tauri-storage";
import { EventStore } from "@motebit/event-log";
import { EventType } from "@motebit/sdk";
import type { EventLogEntry } from "@motebit/sdk";

const MOTEBIT_ID = "motebit-964";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanup.splice(0)) f();
});

/**
 * An invoke over a real SQLite file. `afterNext(fn)` arms a one-shot hook
 * that runs `fn` after the NEXT IPC call has executed against the database
 * and before its result reaches the caller — the window between two IPC
 * calls of one store method.
 */
function fileInvoke(): { invoke: InvokeFn; afterNext(fn: () => Promise<void>): void } {
  const dir = mkdtempSync(join(tmpdir(), "motebit-tauri-clock-"));
  const db = new Database(join(dir, "motebit.db"));
  cleanup.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.exec(`CREATE TABLE events (
    event_id TEXT PRIMARY KEY, motebit_id TEXT NOT NULL, device_id TEXT,
    event_type TEXT NOT NULL, payload TEXT NOT NULL, version_clock INTEGER NOT NULL,
    timestamp INTEGER NOT NULL, tombstoned INTEGER NOT NULL DEFAULT 0
  )`);
  let hook: (() => Promise<void>) | null = null;
  const invoke = async <T>(cmd: string, args?: Record<string, unknown>): Promise<T> => {
    const stmt = db.prepare(args!.sql as string);
    const params = (args!.params as unknown[]) ?? [];
    let result: unknown;
    if (cmd === "db_query") result = stmt.all(...params);
    else if (cmd === "db_execute") result = stmt.run(...params).changes;
    else throw new Error(`Unknown command: ${cmd}`);
    const h = hook;
    hook = null;
    if (h) await h();
    return result as T;
  };
  return { invoke: invoke as InvokeFn, afterNext: (fn) => (hook = fn) };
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

describe("TauriEventStore appendWithClock (#964)", () => {
  it("an append racing a concurrent append and a push-cursor advance is still pushed", async () => {
    const { invoke, afterNext } = fileInvoke();
    const store = new EventStore(new TauriEventStore(invoke));
    await store.appendWithClock(entry("e1"));

    // A push cursor over the local log, as the sync engine keeps it: push
    // every event above the cursor, then move the cursor to the highest
    // clock pushed.
    let cursor = 0;
    const pushed = new Set<string>();
    const push = async (): Promise<void> => {
      const events = await store.query({ motebit_id: MOTEBIT_ID, after_version_clock: cursor });
      for (const e of events) {
        pushed.add(e.event_id);
        cursor = Math.max(cursor, e.version_clock);
      }
    };
    await push();
    expect(cursor).toBe(1);

    // X's first IPC runs; before it returns, a concurrent local append
    // lands and a sync pushes it and advances the cursor.
    afterNext(async () => {
      await store.appendWithClock(entry("y"));
      await push();
    });
    const xClock = await store.appendWithClock(entry("x"));
    await push();

    const all = await store.query({ motebit_id: MOTEBIT_ID });
    expect(new Set(all.map((e) => e.event_id))).toEqual(new Set(["e1", "x", "y"]));
    expect([...pushed].sort()).toEqual(["e1", "x", "y"]);
    expect(new Set(all.map((e) => e.version_clock)).size).toBe(all.length);
    expect(all.find((e) => e.event_id === "x")!.version_clock).toBe(xClock);
  });

  it("two concurrent appends take distinct clocks", async () => {
    const { invoke } = fileInvoke();
    const store = new EventStore(new TauriEventStore(invoke));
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
    const { invoke } = fileInvoke();
    const store = new EventStore(new TauriEventStore(invoke));
    expect(await store.appendWithClock(entry("a"))).toBe(1);
    expect(await store.appendWithClock(entry("b"))).toBe(2);
    expect(await store.appendWithClock(entry("a"))).toBe(1);
    expect(await store.getLatestClock(MOTEBIT_ID)).toBe(2);
    expect(await store.query({ motebit_id: MOTEBIT_ID })).toHaveLength(2);
  });

  it("clocks are per motebit", async () => {
    const { invoke } = fileInvoke();
    const store = new EventStore(new TauriEventStore(invoke));
    expect(await store.appendWithClock(entry("a"))).toBe(1);
    expect(await store.appendWithClock({ ...entry("other"), motebit_id: "motebit-other" })).toBe(1);
    expect(await store.appendWithClock(entry("b"))).toBe(2);
  });
});
