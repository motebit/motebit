/**
 * The shared deleted-memory redaction rule (deleted-memory.ts) and the
 * in-memory adapter's use of it: both content-carrying event types are
 * redacted in the relay's shapes, and the write path's tombstone check
 * stores a deleted node's content redacted.
 */
import { describe, it, expect } from "vitest";
import {
  EventStore,
  InMemoryEventStore,
  redactPayloadForDeletedNode,
  memoryNodeIdsCarried,
  deletedMemoryNodeId,
  rowDeletesNode,
} from "../index";
import { EventType } from "@motebit/protocol";

const M = "m1";
const base = { motebit_id: M, timestamp: 1, tombstoned: false };

describe("redactPayloadForDeletedNode", () => {
  it("redacts memory_formed content with the deletion tombstone shape, idempotent", () => {
    const out = redactPayloadForDeletedNode(
      EventType.MemoryFormed,
      { node_id: "n1", content: "s", sensitivity: "medical" },
      "n1",
    );
    expect(out).toEqual({
      node_id: "n1",
      content: "[REDACTED]",
      sensitivity: "medical",
      redacted: true,
      redacted_reason: "deleted",
    });
    expect(redactPayloadForDeletedNode(EventType.MemoryFormed, out, "n1")).toBeNull();
    // Sensitivity-redacted (no redacted_reason) is upgraded to the deletion tombstone.
    expect(
      redactPayloadForDeletedNode(
        EventType.MemoryFormed,
        { node_id: "n1", content: "[REDACTED]", redacted: true, redacted_sensitivity: "medical" },
        "n1",
      )?.redacted_reason,
    ).toBe("deleted");
  });

  it("redacts a memory_consolidated reason naming the node on either side; keeps structure", () => {
    for (const ids of [
      { existing_node_id: "n1", new_node_id: null },
      { existing_node_id: null, new_node_id: "n1" },
    ]) {
      const out = redactPayloadForDeletedNode(
        EventType.MemoryConsolidated,
        { action: "merge", ...ids, reason: "quotes s" },
        "n1",
      );
      expect(out).toEqual({ action: "merge", ...ids, reason: "[REDACTED]", redacted: true });
      expect(redactPayloadForDeletedNode(EventType.MemoryConsolidated, out, "n1")).toBeNull();
    }
  });

  it("leaves other nodes, other types and ciphertext alone", () => {
    expect(
      redactPayloadForDeletedNode(EventType.MemoryFormed, { node_id: "n2", content: "x" }, "n1"),
    ).toBeNull();
    expect(
      redactPayloadForDeletedNode(
        EventType.MemoryConsolidated,
        { existing_node_id: "n2", new_node_id: "n3", reason: "x" },
        "n1",
      ),
    ).toBeNull();
    expect(
      redactPayloadForDeletedNode(EventType.StateUpdated, { node_id: "n1", content: "x" }, "n1"),
    ).toBeNull();
    expect(
      redactPayloadForDeletedNode(EventType.MemoryFormed, { _encrypted: true, _data: "ct" }, "n1"),
    ).toBeNull();
  });

  it("names carried and deleted nodes", () => {
    expect(
      memoryNodeIdsCarried(EventType.MemoryConsolidated, {
        existing_node_id: "a",
        new_node_id: "b",
      }),
    ).toEqual(["a", "b"]);
    expect(memoryNodeIdsCarried(EventType.MemoryPinned, { node_id: "a" })).toEqual([]);
    expect(
      deletedMemoryNodeId(EventType.DeleteRequested, { target_type: "memory", target_id: "a" }),
    ).toBe("a");
    expect(
      deletedMemoryNodeId(EventType.DeleteRequested, {
        target_type: "conversation",
        target_id: "a",
      }),
    ).toBeNull();
    expect(
      rowDeletesNode(
        {
          event_type: "delete_requested",
          payload: JSON.stringify({ target_type: "memory", target_id: "a" }),
        },
        "a",
      ),
    ).toBe(true);
    expect(rowDeletesNode({ event_type: "delete_requested", payload: "{" }, "a")).toBe(false);
  });
});

describe("InMemoryEventStore deleted-memory redaction", () => {
  it("redactMemoryContent covers memory_consolidated as well as memory_formed", async () => {
    const store = new EventStore(new InMemoryEventStore());
    await store.appendWithClock({
      ...base,
      event_id: "f",
      event_type: EventType.MemoryFormed,
      payload: { node_id: "n1", content: "secret" },
    });
    await store.appendWithClock({
      ...base,
      event_id: "c",
      event_type: EventType.MemoryConsolidated,
      payload: { action: "reject", existing_node_id: "n1", new_node_id: null, reason: "secret" },
    });
    expect(await store.redactMemoryEvents(M, "n1")).toEqual({ supported: true, changed: 2 });
    expect(JSON.stringify(await store.query({ motebit_id: M }))).not.toContain("secret");
  });

  it("stores an event carrying a deleted node's content redacted (append and appendWithClock)", async () => {
    const adapter = new InMemoryEventStore();
    const store = new EventStore(adapter);
    await store.appendWithClock({
      ...base,
      event_id: "del",
      event_type: EventType.DeleteRequested,
      payload: { target_type: "memory", target_id: "n1" },
    });
    await adapter.append({
      ...base,
      event_id: "pulled",
      version_clock: 7,
      event_type: EventType.MemoryFormed,
      payload: { node_id: "n1", content: "secret" },
    });
    await store.appendWithClock({
      ...base,
      event_id: "late",
      event_type: EventType.MemoryConsolidated,
      payload: { action: "merge", existing_node_id: null, new_node_id: "n1", reason: "secret" },
    });
    // Another tenant's delete record does not redact this tenant's node.
    await store.appendWithClock({
      ...base,
      motebit_id: "m2",
      event_id: "other-tenant",
      event_type: EventType.MemoryFormed,
      payload: { node_id: "n1", content: "kept" },
    });
    expect(JSON.stringify(await store.query({ motebit_id: M }))).not.toContain("secret");
    expect((await store.query({ motebit_id: "m2" }))[0]!.payload.content).toBe("kept");
  });
});
