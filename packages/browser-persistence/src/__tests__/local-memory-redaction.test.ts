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
});
