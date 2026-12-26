/**
 * `IdbEventStore.appendWithClock` on an `event_id` the store already holds
 * returns the clock THAT event holds, as every other event store does
 * (InMemoryEventStore, SqliteEventStore, TauriEventStore,
 * ExpoSqliteEventStore), never the motebit's current max; and writes nothing.
 *
 * fake-indexeddb runs the spec's transaction scheduling in one process. It is
 * not evidence about a real browser engine's auto-commit timing or about two
 * tabs over one database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventType } from "@motebit/sdk";
import type { EventLogEntry } from "@motebit/sdk";
import { InMemoryEventStore } from "@motebit/event-log";
import { openMotebitDB } from "../idb.js";
import { IdbEventStore } from "../event-store.js";

type NewEvent = Omit<EventLogEntry, "version_clock">;

const MOTE = "mote-1";
const OTHER = "mote-2";

function event(event_id: string, overrides: Partial<NewEvent> = {}): NewEvent {
  return {
    event_id,
    motebit_id: MOTE,
    timestamp: 1_000,
    event_type: EventType.StateUpdated,
    payload: { from: event_id },
    tombstoned: false,
    ...overrides,
  };
}

describe("IdbEventStore appendWithClock duplicate", () => {
  let store: IdbEventStore;

  /** One motebit's rows in clock order (`query` orders by timestamp). */
  async function rows(motebit_id: string): Promise<EventLogEntry[]> {
    const stored = await store.query({ motebit_id });
    return stored.sort((x, y) => x.version_clock - y.version_clock);
  }

  beforeEach(async () => {
    store = new IdbEventStore(await openMotebitDB(`test-append-dup-${crypto.randomUUID()}`));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("a duplicate after later events returns the original clock, not the max", async () => {
    expect(await store.appendWithClock(event("a"))).toBe(1);
    expect(await store.appendWithClock(event("b"))).toBe(2);
    expect(await store.appendWithClock(event("c"))).toBe(3);

    expect(await store.appendWithClock(event("a"))).toBe(1);
    expect(await store.appendWithClock(event("b"))).toBe(2);
  });

  it("a duplicate leaves the stored row and the count unchanged, and the next new event takes max+1", async () => {
    await store.appendWithClock(event("a"));
    await store.appendWithClock(event("b"));
    const before = await rows(MOTE);

    const clock = await store.appendWithClock(
      event("a", { payload: { from: "impostor" }, timestamp: 9_999, tombstoned: true }),
    );

    expect(await rows(MOTE)).toEqual(before);
    expect(await store.countEvents(MOTE)).toBe(2);
    expect(await store.getLatestClock(MOTE)).toBe(2);
    expect(await store.appendWithClock(event("c"))).toBe(3);
    expect(clock).toBe(1);
  });

  it("a duplicate of a tombstoned event returns its original clock and leaves the tombstone", async () => {
    await store.appendWithClock(event("a"));
    await store.appendWithClock(event("b"));
    await store.tombstone("a", MOTE);
    const before = await rows(MOTE);
    expect(before[0]).toMatchObject({ event_id: "a", tombstoned: true });

    expect(await store.appendWithClock(event("a"))).toBe(1);
    expect(await rows(MOTE)).toEqual(before);
  });

  it("concurrent appends with a duplicate among them: new events take distinct clocks, the duplicate its own", async () => {
    await store.appendWithClock(event("a"));
    await store.appendWithClock(event("b"));

    const clocks = await Promise.all([
      store.appendWithClock(event("c")),
      store.appendWithClock(event("a")),
      store.appendWithClock(event("d")),
      store.appendWithClock(event("b")),
      store.appendWithClock(event("e")),
    ]);

    expect(clocks).toEqual([3, 1, 4, 2, 5]);
    const stored = await rows(MOTE);
    expect(stored.map((e) => [e.event_id, e.version_clock])).toEqual([
      ["a", 1],
      ["b", 2],
      ["c", 3],
      ["d", 4],
      ["e", 5],
    ]);
  });

  it("concurrent appends of one new event_id store it once and agree on its clock", async () => {
    await store.appendWithClock(event("a"));

    const clocks = await Promise.all([
      store.appendWithClock(event("same")),
      store.appendWithClock(event("later")),
      store.appendWithClock(event("same")),
    ]);

    expect(clocks).toEqual([2, 3, 2]);
    expect(await store.countEvents(MOTE)).toBe(3);
  });

  it("an event_id held under another motebit_id returns that event's clock and writes nothing", async () => {
    await store.appendWithClock(event("a"));
    await store.appendWithClock(event("b"));
    await store.appendWithClock(event("shared"));
    await store.appendWithClock(event("other-1", { motebit_id: OTHER }));

    // SqliteEventStore looks the clock up by event_id alone.
    const clock = await store.appendWithClock(event("shared", { motebit_id: OTHER }));

    expect(await store.countEvents(OTHER)).toBe(1);
    expect(await store.countEvents(MOTE)).toBe(3);
    expect(await store.appendWithClock(event("other-2", { motebit_id: OTHER }))).toBe(2);
    expect(clock).toBe(3);
  });

  it("returns what InMemoryEventStore returns for the same sequence", async () => {
    const memory = new InMemoryEventStore();
    const sequence = [
      event("a"),
      event("b"),
      event("a"),
      event("x", { motebit_id: OTHER }),
      event("b", { motebit_id: OTHER }),
      event("c"),
      event("x"),
      event("c"),
      event("d"),
    ];
    const idbClocks: number[] = [];
    const memoryClocks: number[] = [];
    for (const e of sequence) {
      idbClocks.push(await store.appendWithClock(e));
      memoryClocks.push(await memory.appendWithClock(e));
    }
    expect(idbClocks).toEqual(memoryClocks);
  });

  it("a new event naming a deleted node is stored redacted, and its duplicate changes nothing", async () => {
    await store.appendWithClock(event("a"));
    await store.redactMemoryContent(MOTE, "node-1");
    const formed = event("formed", {
      event_type: EventType.MemoryFormed,
      payload: { node_id: "node-1", content: "the secret" },
    });

    expect(await store.appendWithClock(formed)).toBe(2);
    const stored = await rows(MOTE);
    expect(stored[1]!.payload).toMatchObject({ node_id: "node-1", content: "[REDACTED]" });

    await store.appendWithClock(event("b"));
    const duplicateClock = await store.appendWithClock(formed);
    const after = await rows(MOTE);
    expect(after.slice(0, 2)).toEqual(stored);
    expect(JSON.stringify(after)).not.toContain("the secret");
    expect(duplicateClock).toBe(2);
  });

  it("an add that fails throws, a ConstraintError included, and never returns a clock", async () => {
    await store.appendWithClock(event("a"));

    await expect(
      store.appendWithClock(event("uncloneable", { payload: { fn: () => 1 } })),
    ).rejects.toMatchObject({ name: "DataCloneError" });

    // Unreachable for a duplicate (found by the lookup), so a ConstraintError
    // here is a store fault, not idempotency.
    vi.spyOn(IDBObjectStore.prototype, "add").mockImplementation(() => {
      throw new DOMException("forced", "ConstraintError");
    });
    await expect(store.appendWithClock(event("b"))).rejects.toMatchObject({
      name: "ConstraintError",
    });
    vi.restoreAllMocks();

    expect(await store.countEvents(MOTE)).toBe(1);
    expect(await store.appendWithClock(event("b"))).toBe(2);
  });
});
