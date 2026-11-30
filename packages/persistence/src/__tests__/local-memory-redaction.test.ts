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
});
