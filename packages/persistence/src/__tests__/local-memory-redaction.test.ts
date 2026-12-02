/**
 * Local memory redaction on the SQLite event store, on a real database
 * FILE (never :memory:): a signed delete leaves no content of the node in
 * the event log, the redaction survives a reopen, and a replayed
 * `memory_formed` for the deleted node is stored redacted.
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMotebitDatabase, type MotebitDatabase } from "../index.js";
import { EventStore } from "@motebit/event-log";
import { MemoryGraph } from "@motebit/memory-graph";
import { DeleteManager } from "@motebit/privacy-layer";
import { EventType, SensitivityLevel } from "@motebit/sdk";
import type { EventLogEntry, MotebitId } from "@motebit/sdk";

const MOTEBIT_ID = "motebit-1";
const SECRET = "SECRET-DIAGNOSIS-XYZ";

const dirs: string[] = [];
const dbs: MotebitDatabase[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) {
    try {
      db.close();
    } catch {
      // already closed
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function open(path: string): MotebitDatabase {
  const db = createMotebitDatabase(path);
  dbs.push(db);
  return db;
}

describe("SqliteEventStore local memory redaction (file-backed)", () => {
  it("a signed delete redacts the node's content from the event log, durable across reopen; replay stays redacted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "motebit-redaction-"));
    dirs.push(dir);
    const path = join(dir, "motebit.db");
    const mdb = open(path);
    const eventStore = new EventStore(mdb.eventStore);
    const graph = new MemoryGraph(mdb.memoryStorage, eventStore, MOTEBIT_ID);
    // An Ed25519 private key is a 32-byte seed.
    const privateKey = crypto.getRandomValues(new Uint8Array(32));
    const deletes = new DeleteManager(graph, eventStore, mdb.auditLog, MOTEBIT_ID, {
      motebitId: MOTEBIT_ID as MotebitId,
      privateKey,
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

    const cert = await deletes.deleteMemory(node.node_id, "user_request");
    expect(cert.kind).toBe("mutable_pruning");

    const after = await eventStore.query({ motebit_id: MOTEBIT_ID });
    expect(JSON.stringify(after)).not.toContain(SECRET);
    const formed = after.find((e) => e.event_id === original.event_id)!;
    expect(formed.version_clock).toBe(original.version_clock);
    expect(formed.payload).toMatchObject({
      node_id: node.node_id,
      content: "[REDACTED]",
      redacted_reason: "deleted",
    });
    expect(after.find((e) => e.event_id === "consolidated-1")!.payload.reason).toBe("[REDACTED]");

    // Replay: the original event again, and a peer's copy under a new id.
    await eventStore.append(originalCopy);
    await eventStore.append({ ...originalCopy, event_id: "peer-copy", version_clock: 99 });
    mdb.close();

    const reopened = open(path);
    const persisted = await reopened.eventStore.query({ motebit_id: MOTEBIT_ID });
    expect(JSON.stringify(persisted)).not.toContain(SECRET);
    expect(persisted.find((e) => e.event_id === "peer-copy")!.payload.content).toBe("[REDACTED]");
    expect(await reopened.memoryStorage.getNode(node.node_id)).toBeNull();
  });

  it("after compaction, a re-pulled memory_formed (same id and a new id) is stored redacted", async () => {
    const { mdb, eventStore, deletes, node, original } = await deleteSetup();
    await deletes.deleteMemory(node.node_id, "user_request");
    // Compact everything, the DeleteRequested record included.
    await mdb.eventStore.compact!(MOTEBIT_ID, await eventStore.getLatestClock(MOTEBIT_ID));
    expect(await eventStore.query({ motebit_id: MOTEBIT_ID })).toHaveLength(0);

    await mdb.eventStore.append(original);
    await mdb.eventStore.append({ ...original, event_id: "re-pulled-new-id", version_clock: 99 });
    const after = await eventStore.query({ motebit_id: MOTEBIT_ID });
    expect(after.map((e) => e.event_id).sort()).toEqual(
      [original.event_id, "re-pulled-new-id"].sort(),
    );
    expect(JSON.stringify(after)).not.toContain(SECRET);
  });

  it("appendWithClock after a delete stores an event naming the node redacted", async () => {
    const { eventStore, deletes, node } = await deleteSetup();
    await deletes.deleteMemory(node.node_id, "user_request");
    await eventStore.appendWithClock({
      event_id: "late-formed",
      motebit_id: MOTEBIT_ID,
      timestamp: Date.now(),
      event_type: EventType.MemoryFormed,
      payload: { node_id: node.node_id, content: SECRET },
      tombstoned: false,
    });
    await eventStore.appendWithClock({
      event_id: "late-consolidated",
      motebit_id: MOTEBIT_ID,
      timestamp: Date.now(),
      event_type: EventType.MemoryConsolidated,
      payload: {
        action: "merge",
        existing_node_id: null,
        new_node_id: node.node_id,
        reason: SECRET,
      },
      tombstoned: false,
    });
    const after = await eventStore.query({ motebit_id: MOTEBIT_ID });
    expect(after.some((e) => e.event_id === "late-formed")).toBe(true);
    expect(after.some((e) => e.event_id === "late-consolidated")).toBe(true);
    expect(JSON.stringify(after)).not.toContain(SECRET);
  });

  it("deleting n1 does not redact n10 (the LIKE prefilter is never the authority)", async () => {
    const { mdb, eventStore } = await deleteSetup();
    await mdb.eventStore.append({
      event_id: "n10-before",
      motebit_id: MOTEBIT_ID,
      timestamp: 1,
      version_clock: 50,
      event_type: EventType.MemoryFormed,
      payload: { node_id: "n10", content: "keep-before" },
      tombstoned: false,
    });
    await eventStore.redactMemoryEvents(MOTEBIT_ID, "n1");
    await mdb.eventStore.append({
      event_id: "n10-after",
      motebit_id: MOTEBIT_ID,
      timestamp: 2,
      version_clock: 51,
      event_type: EventType.MemoryFormed,
      payload: { node_id: "n10", content: "keep-after" },
      tombstoned: false,
    });
    const text = JSON.stringify(await eventStore.query({ motebit_id: MOTEBIT_ID }));
    expect(text).toContain("keep-before");
    expect(text).toContain("keep-after");
  });

  it("the write-path check is an indexed lookup: the INSERT's plan SEARCHes deleted_memory_nodes and never SCANs events", async () => {
    // Structural, not wall-clock: the query plan of the exact statement the
    // store runs for an event naming a node (deterministic under coverage
    // instrumentation and machine load).
    const { mdb } = await deleteSetup();
    const store = mdb.eventStore;
    await store.redactMemoryContent!(MOTEBIT_ID, "gone");
    const captured: { sql: string; params: unknown[] }[] = [];
    const prepare = mdb.db.prepare.bind(mdb.db);
    mdb.db.prepare = (sql: string) => {
      const stmt = prepare(sql);
      if (!sql.includes("INSERT OR IGNORE INTO events")) return stmt;
      return {
        ...stmt,
        run: (...params: unknown[]) => {
          captured.push({ sql, params });
          return stmt.run(...params);
        },
      } as typeof stmt;
    };
    try {
      for (const [i, nodeId] of ["gone", "kept"].entries()) {
        await store.append({
          event_id: `m-${i}`,
          motebit_id: MOTEBIT_ID,
          timestamp: 1,
          version_clock: 100 + i,
          event_type: EventType.MemoryFormed,
          payload: { node_id: nodeId, content: "x" },
          tombstoned: false,
        });
      }
    } finally {
      mdb.db.prepare = prepare;
    }
    expect(captured).toHaveLength(2);
    for (const { sql, params } of captured) {
      const plan = (
        mdb.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]
      ).map((r) => r.detail);
      expect(
        plan.some((d) => /^SEARCH deleted_memory_nodes\b/.test(d)),
        plan.join(" | "),
      ).toBe(true);
      expect(
        plan.some((d) => /\bSCAN\b/.test(d)),
        plan.join(" | "),
      ).toBe(false);
    }
    // And the lookup decided correctly for both.
    const rows = await store.query({ motebit_id: MOTEBIT_ID });
    expect(rows.find((e) => e.event_id === "m-0")!.payload.content).toBe("[REDACTED]");
    expect(rows.find((e) => e.event_id === "m-1")!.payload.content).toBe("x");
  });
});

async function deleteSetup() {
  const dir = mkdtempSync(join(tmpdir(), "motebit-redaction-"));
  dirs.push(dir);
  const mdb = open(join(dir, "motebit.db"));
  const eventStore = new EventStore(mdb.eventStore);
  const graph = new MemoryGraph(mdb.memoryStorage, eventStore, MOTEBIT_ID);
  const deletes = new DeleteManager(graph, eventStore, mdb.auditLog, MOTEBIT_ID, {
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
  const formed = (await eventStore.query({ motebit_id: MOTEBIT_ID })).find(
    (e) => e.event_type === EventType.MemoryFormed,
  )!;
  const original: EventLogEntry = { ...formed, payload: { ...formed.payload } };
  return { mdb, eventStore, graph, deletes, node, original };
}
