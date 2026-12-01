/**
 * The shared deleted-memory redaction rule (deleted-memory.ts) and the
 * in-memory adapter's use of it: both content-carrying event types are
 * redacted in the relay's shapes, and the write path's tombstone set stores
 * a deleted node's content redacted — after compaction too.
 */
import { describe, it, expect } from "vitest";
import {
  EventStore,
  InMemoryEventStore,
  redactPayloadForDeletedNode,
  memoryNodeIdsCarried,
  storedPayloadSql,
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

  it("treats a missing or non-object payload as carrying nothing", () => {
    for (const payload of [null, undefined, "content", 7]) {
      expect(redactPayloadForDeletedNode(EventType.MemoryFormed, payload, "n1")).toBeNull();
      expect(memoryNodeIdsCarried(EventType.MemoryFormed, payload)).toEqual([]);
    }
    expect(
      memoryNodeIdsCarried(EventType.MemoryFormed, { _encrypted: true, node_id: "n1" }),
    ).toEqual([]);
  });

  it("names carried nodes, once each", () => {
    expect(
      memoryNodeIdsCarried(EventType.MemoryConsolidated, {
        existing_node_id: "a",
        new_node_id: "b",
      }),
    ).toEqual(["a", "b"]);
    expect(
      memoryNodeIdsCarried(EventType.MemoryConsolidated, {
        existing_node_id: "a",
        new_node_id: "a",
      }),
    ).toEqual(["a"]);
    expect(memoryNodeIdsCarried(EventType.MemoryPinned, { node_id: "a" })).toEqual([]);
  });

  it("storedPayloadSql: plain `?` for events naming no node; a CASE over every carried subset otherwise", () => {
    expect(
      storedPayloadSql({ motebit_id: M, event_type: EventType.StateUpdated, payload: { a: 1 } }),
    ).toEqual({ expr: "?", params: [JSON.stringify({ a: 1 })] });
    const two = storedPayloadSql({
      motebit_id: M,
      event_type: EventType.MemoryConsolidated,
      payload: { action: "merge", existing_node_id: "a", new_node_id: "b", reason: "r" },
    });
    expect(two.expr.match(/WHEN/g)).toHaveLength(3);
    // {a,b} first (2 lookups), then {a}, then {b}: 4 + 2 + 2 lookup params, 3 payloads, 1 plain.
    expect(two.params).toHaveLength(12);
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
    await store.redactMemoryEvents(M, "n1");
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
    // Another tenant's deletion does not redact this tenant's node.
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

  it("the tombstone set survives compaction: a re-pulled event (same id or new) is stored redacted", async () => {
    const adapter = new InMemoryEventStore();
    const store = new EventStore(adapter);
    const formed = {
      ...base,
      event_id: "f",
      version_clock: 1,
      event_type: EventType.MemoryFormed,
      payload: { node_id: "n1", content: "secret" },
    };
    await adapter.append(formed);
    await store.redactMemoryEvents(M, "n1");
    await store.compact(M, 100);
    await adapter.append({ ...formed, event_id: "re-pulled-new-id", version_clock: 101 });
    expect(JSON.stringify(await store.query({ motebit_id: M }))).not.toContain("secret");
  });

  it("deleting n1 does not redact n10", async () => {
    const adapter = new InMemoryEventStore();
    const store = new EventStore(adapter);
    await store.redactMemoryEvents(M, "n1");
    await adapter.append({
      ...base,
      event_id: "n10",
      version_clock: 1,
      event_type: EventType.MemoryFormed,
      payload: { node_id: "n10", content: "keep me" },
    });
    expect((await store.query({ motebit_id: M }))[0]!.payload.content).toBe("keep me");
  });
});
