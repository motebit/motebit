/**
 * Local memory redaction on the IndexedDB event store: a signed delete
 * leaves no content of the node in the event log, and a replayed
 * `memory_formed` for the deleted node is stored redacted.
 */
import { describe, it, expect } from "vitest";
import { EventStore } from "@motebit/event-log";
import { MemoryGraph } from "@motebit/memory-graph";
import { DeleteManager, InMemoryAuditLog } from "@motebit/privacy-layer";
import { EventType, SensitivityLevel } from "@motebit/sdk";
import type { EventLogEntry, MotebitId } from "@motebit/sdk";
import { openMotebitDB } from "../idb.js";
import { IdbEventStore } from "../event-store.js";
import { IdbMemoryStorage } from "../memory-storage.js";

const MOTEBIT_ID = "motebit-1";
const SECRET = "SECRET-DIAGNOSIS-XYZ";

describe("IdbEventStore local memory redaction", () => {
  it("a signed delete redacts the node's content from the event log; replay stays redacted", async () => {
    const db = await openMotebitDB(`test-redaction-${crypto.randomUUID()}`);
    const eventStore = new EventStore(new IdbEventStore(db));
    const storage = new IdbMemoryStorage(db);
    const graph = new MemoryGraph(storage, eventStore, MOTEBIT_ID);
    const deletes = new DeleteManager(graph, eventStore, new InMemoryAuditLog(), MOTEBIT_ID, {
      motebitId: MOTEBIT_ID as MotebitId,
      // An Ed25519 private key is a 32-byte seed.
      privateKey: crypto.getRandomValues(new Uint8Array(32)),
    });

    const node = await graph.formMemory(
      {
        content: SECRET,
        confidence: 0.9,
        sensitivity: SensitivityLevel.Medical,
        source: "user_stated",
      },
      [1, 0],
    );
    await eventStore.appendWithClock({
      event_id: "consolidated-1",
      motebit_id: MOTEBIT_ID,
      timestamp: Date.now(),
      event_type: EventType.MemoryConsolidated,
      payload: {
        action: "reject",
        existing_node_id: node.node_id,
        new_node_id: null,
        reason: `duplicate of "${SECRET}"`,
      },
      tombstoned: false,
    });
    const original = (await eventStore.query({ motebit_id: MOTEBIT_ID })).find(
      (e) => e.event_type === EventType.MemoryFormed,
    )!;
    const originalCopy: EventLogEntry = { ...original, payload: { ...original.payload } };

    await deletes.deleteMemory(node.node_id, "user_request");

    const after = await eventStore.query({ motebit_id: MOTEBIT_ID });
    expect(JSON.stringify(after)).not.toContain(SECRET);
    const formed = after.find((e) => e.event_id === original.event_id)!;
    expect(formed.version_clock).toBe(original.version_clock);
    expect(formed.payload).toMatchObject({ content: "[REDACTED]", redacted_reason: "deleted" });
    expect(after.find((e) => e.event_id === "consolidated-1")!.payload.reason).toBe("[REDACTED]");

    await eventStore.append(originalCopy);
    await eventStore.append({ ...originalCopy, event_id: "peer-copy", version_clock: 99 });
    const replayed = await eventStore.query({ motebit_id: MOTEBIT_ID });
    expect(JSON.stringify(replayed)).not.toContain(SECRET);
    expect(replayed.find((e) => e.event_id === "peer-copy")!.payload.content).toBe("[REDACTED]");
    expect(await graph.getNode(node.node_id)).toBeNull();
  });

  it("after compaction, a re-pulled memory_formed (same id and a new id) is stored redacted", async () => {
    const { store, eventStore, original } = await formed();
    await eventStore.redactMemoryEvents(MOTEBIT_ID, original.payload.node_id as string);
    await store.compact(MOTEBIT_ID, await store.getLatestClock(MOTEBIT_ID));
    expect(await store.query({ motebit_id: MOTEBIT_ID })).toHaveLength(0);
    await store.append(original);
    await store.append({ ...original, event_id: "re-pulled-new-id", version_clock: 99 });
    const after = await store.query({ motebit_id: MOTEBIT_ID });
    expect(after).toHaveLength(2);
    expect(JSON.stringify(after)).not.toContain(SECRET);
  });

  it("appendWithClock after a delete stores an event naming the node redacted", async () => {
    const { store, eventStore, original } = await formed();
    const nodeId = original.payload.node_id as string;
    await eventStore.redactMemoryEvents(MOTEBIT_ID, nodeId);
    await store.appendWithClock({
      event_id: "late-formed",
      motebit_id: MOTEBIT_ID,
      timestamp: Date.now(),
      event_type: EventType.MemoryFormed,
      payload: { node_id: nodeId, content: SECRET },
      tombstoned: false,
    });
    const after = await store.query({ motebit_id: MOTEBIT_ID });
    expect(after.some((e) => e.event_id === "late-formed")).toBe(true);
    expect(JSON.stringify(after)).not.toContain(SECRET);
  });

  it("deleting n1 does not redact n10", async () => {
    const { store, eventStore } = await formed();
    await eventStore.redactMemoryEvents(MOTEBIT_ID, "n1");
    await store.append({
      event_id: "n10",
      motebit_id: MOTEBIT_ID,
      timestamp: 1,
      version_clock: 50,
      event_type: EventType.MemoryFormed,
      payload: { node_id: "n10", content: "keep me" },
      tombstoned: false,
    });
    expect(JSON.stringify(await store.query({ motebit_id: MOTEBIT_ID }))).toContain("keep me");
  });

  it("redactMemoryContent resolves only on commit: an aborted transaction rejects", async () => {
    const db = await openMotebitDB(`test-redaction-${crypto.randomUUID()}`);
    let abortAfterCursor = false;
    // Abort the redaction's transaction the moment its cursor is exhausted.
    const wrapped = new Proxy(db, {
      get(target, prop) {
        if (prop === "transaction") {
          return (...args: Parameters<IDBDatabase["transaction"]>) => {
            const tx = target.transaction(...args);
            if (!abortAfterCursor) return tx;
            const objectStore = tx.objectStore.bind(tx);
            tx.objectStore = (name: string) => {
              const s = objectStore(name);
              const index = s.index.bind(s);
              s.index = (n: string) => {
                const i = index(n);
                const openCursor = i.openCursor.bind(i);
                i.openCursor = (...a: Parameters<IDBIndex["openCursor"]>) => {
                  const req = openCursor(...a);
                  req.addEventListener("success", () => {
                    if (req.result === null) tx.abort();
                  });
                  return req;
                };
                return i;
              };
              return s;
            };
            return tx;
          };
        }
        const v = Reflect.get(target, prop) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const store = new IdbEventStore(wrapped);
    await store.append({
      event_id: "f",
      motebit_id: MOTEBIT_ID,
      timestamp: 1,
      version_clock: 1,
      event_type: EventType.MemoryFormed,
      payload: { node_id: "n1", content: SECRET },
      tombstoned: false,
    });
    abortAfterCursor = true;
    await expect(store.redactMemoryContent(MOTEBIT_ID, "n1")).rejects.toBeDefined();
    abortAfterCursor = false;
    // Nothing committed: the content is still there, and the caller was told.
    expect(JSON.stringify(await store.query({ motebit_id: MOTEBIT_ID }))).toContain(SECRET);
  });

  it("the write-path check is a keyed lookup: an append touches deleted_memory_nodes by key and events only to add", async () => {
    // Structural, not wall-clock: record every object-store and index call
    // the append makes inside its transaction.
    const db = await openMotebitDB(`test-redaction-calls-${crypto.randomUUID()}`);
    const calls: string[] = [];
    let recording = false;
    const record = <T extends object>(target: T, label: string): T =>
      new Proxy(target, {
        get(t, prop) {
          const v = Reflect.get(t, prop) as unknown;
          if (typeof v !== "function") return v;
          return (...args: unknown[]) => {
            if (recording) calls.push(`${label}.${String(prop)}`);
            const out = (v as (...a: unknown[]) => unknown).apply(t, args);
            if (prop === "index" && out !== null && typeof out === "object") {
              return record(out, `${label}.index(${String(args[0])})`);
            }
            return out;
          };
        },
      });
    const wrapped = new Proxy(db, {
      get(target, prop) {
        if (prop === "transaction") {
          return (...args: Parameters<IDBDatabase["transaction"]>) => {
            const tx = target.transaction(...args);
            const objectStore = tx.objectStore.bind(tx);
            tx.objectStore = (name: string) => record(objectStore(name), name);
            return tx;
          };
        }
        const v = Reflect.get(target, prop) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
    const store = new IdbEventStore(wrapped);
    await store.redactMemoryContent(MOTEBIT_ID, "gone");
    for (const [i, nodeId] of ["gone", "kept"].entries()) {
      calls.length = 0;
      recording = true;
      await store.append({
        event_id: `m-${i}`,
        motebit_id: MOTEBIT_ID,
        timestamp: 1,
        version_clock: 100 + i,
        event_type: EventType.MemoryFormed,
        payload: { node_id: nodeId, content: "x" },
        tombstoned: false,
      });
      recording = false;
      expect(calls).toEqual(["deleted_memory_nodes.getKey", "events.add"]);
    }
    const rows = await store.query({ motebit_id: MOTEBIT_ID });
    expect(rows.find((e) => e.event_id === "m-0")!.payload.content).toBe("[REDACTED]");
    expect(rows.find((e) => e.event_id === "m-1")!.payload.content).toBe("x");
  });
});

async function formed() {
  const db = await openMotebitDB(`test-redaction-${crypto.randomUUID()}`);
  const store = new IdbEventStore(db);
  const eventStore = new EventStore(store);
  const graph = new MemoryGraph(new IdbMemoryStorage(db), eventStore, MOTEBIT_ID);
  await graph.formMemory(
    {
      content: SECRET,
      confidence: 0.9,
      sensitivity: SensitivityLevel.Medical,
      source: "user_stated",
    },
    [1, 0],
  );
  const event = (await store.query({ motebit_id: MOTEBIT_ID })).find(
    (e) => e.event_type === EventType.MemoryFormed,
  )!;
  const original: EventLogEntry = { ...event, payload: { ...event.payload } };
  return { store, eventStore, graph, original };
}
