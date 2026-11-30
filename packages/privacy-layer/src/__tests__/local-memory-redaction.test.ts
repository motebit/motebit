/**
 * Local memory redaction — a signed delete leaves none of the node's
 * content in the LOCAL event log.
 *
 * Before this, `DeleteManager.deleteMemory` signed a `mutable_pruning`
 * certificate and erased the node, but the `memory_formed` event kept the
 * content (and a `memory_consolidated` reason could quote it) until the
 * retention horizon advanced; only the relay redacted its copy. These tests
 * pin: the redaction (both event types, envelope kept), its order (before
 * the certificate is signed), fail-closed when the store cannot redact, and
 * that a replayed `memory_formed` neither re-forms the node nor re-enters
 * the content.
 */
import { describe, it, expect, beforeEach } from "vitest";
import {
  DeleteManager,
  InMemoryAuditLog,
  MemoryRedactionUnavailableError,
  PrivacyLayer,
  type DeletionCertSigner,
} from "../index";
import { InMemoryMemoryStorage, MemoryGraph } from "@motebit/memory-graph";
import { EventStore, InMemoryEventStore, type EventStoreAdapter } from "@motebit/event-log";
import { EventType, SensitivityLevel } from "@motebit/sdk";
import type { EventLogEntry, MotebitId } from "@motebit/sdk";
import { generateEd25519Keypair } from "@motebit/crypto";

const MOTEBIT_ID = "motebit-1";
const SECRET = "SECRET-DIAGNOSIS-XYZ";

let privateKey: Uint8Array;
beforeEach(async () => {
  privateKey = (await generateEd25519Keypair()).privateKey;
});

function signer(onSign?: () => void): DeletionCertSigner {
  return {
    motebitId: MOTEBIT_ID as MotebitId,
    get privateKey() {
      onSign?.();
      return privateKey;
    },
  };
}

async function setup(adapter: EventStoreAdapter = new InMemoryEventStore(), onSign?: () => void) {
  const storage = new InMemoryMemoryStorage();
  const eventStore = new EventStore(adapter);
  const auditLog = new InMemoryAuditLog();
  const graph = new MemoryGraph(storage, eventStore, MOTEBIT_ID);
  const deletes = new DeleteManager(graph, eventStore, auditLog, MOTEBIT_ID, signer(onSign));
  const secret = await graph.formMemory(
    {
      content: SECRET,
      confidence: 0.9,
      sensitivity: SensitivityLevel.Medical,
      source: "user_stated",
    },
    [1, 0],
  );
  const other = await graph.formMemory(
    {
      content: "likes tea",
      confidence: 0.9,
      sensitivity: SensitivityLevel.None,
      source: "user_stated",
    },
    [0, 1],
  );
  // A consolidation decision whose free-text reason quotes the content.
  await eventStore.appendWithClock({
    event_id: "consolidated-1",
    motebit_id: MOTEBIT_ID,
    timestamp: Date.now(),
    event_type: EventType.MemoryConsolidated,
    payload: {
      action: "reject",
      existing_node_id: secret.node_id,
      new_node_id: null,
      reason: `duplicate of "${SECRET}"`,
    },
    tombstoned: false,
  });
  return { storage, eventStore, auditLog, graph, deletes, secret, other };
}

const all = (eventStore: EventStore) => eventStore.query({ motebit_id: MOTEBIT_ID });

describe("local memory redaction on a signed delete", () => {
  it("leaves no content of the deleted node in the event log, envelope intact", async () => {
    const { eventStore, deletes, secret } = await setup();
    const before = await all(eventStore);
    const formedBefore = before.find(
      (e) => e.event_type === EventType.MemoryFormed && e.payload.node_id === secret.node_id,
    )!;

    await deletes.deleteMemory(secret.node_id, "user_request");

    const after = await all(eventStore);
    expect(JSON.stringify(after)).not.toContain(SECRET);
    const formed = after.find((e) => e.event_id === formedBefore.event_id)!;
    expect(formed.version_clock).toBe(formedBefore.version_clock);
    expect(formed.payload).toMatchObject({
      node_id: secret.node_id,
      content: "[REDACTED]",
      redacted: true,
      redacted_reason: "deleted",
      sensitivity: SensitivityLevel.Medical,
    });
    const consolidated = after.find((e) => e.event_id === "consolidated-1")!;
    expect(consolidated.payload).toMatchObject({
      existing_node_id: secret.node_id,
      reason: "[REDACTED]",
      redacted: true,
    });
    // Another node's content is untouched.
    expect(JSON.stringify(after)).toContain("likes tea");
  });

  it("redacts the event log before the certificate is signed", async () => {
    const log: string[] = [];
    const inner = new InMemoryEventStore();
    const adapter: EventStoreAdapter = {
      append: (e) => inner.append(e),
      appendWithClock: (e) => inner.appendWithClock(e),
      query: (f) => inner.query(f),
      getLatestClock: (m) => inner.getLatestClock(m),
      tombstone: (id, m) => inner.tombstone(id, m),
      redactMemoryContent: async (m, n) => {
        log.push("redact");
        return inner.redactMemoryContent(m, n);
      },
    };
    const { deletes, secret } = await setup(adapter, () => log.push("sign"));

    await deletes.deleteMemory(secret.node_id, "user_request");

    expect(log).toContain("sign");
    expect(log.indexOf("redact")).toBeGreaterThanOrEqual(0);
    expect(log.lastIndexOf("redact")).toBeLessThan(log.indexOf("sign"));
  });

  it("an event written between the first redaction and the intent record is redacted too", async () => {
    const inner = new InMemoryEventStore();
    let interleaved = false;
    let nodeId = "";
    const adapter: EventStoreAdapter = {
      append: (e) => inner.append(e),
      appendWithClock: (e) => inner.appendWithClock(e),
      query: (f) => inner.query(f),
      getLatestClock: (m) => inner.getLatestClock(m),
      tombstone: (id, m) => inner.tombstone(id, m),
      redactMemoryContent: async (m, n) => {
        const changed = await inner.redactMemoryContent(m, n);
        if (!interleaved) {
          // A concurrent writer (a consolidation log) lands right after the
          // first redaction, before the DeleteRequested record exists.
          interleaved = true;
          await inner.appendWithClock({
            event_id: "interleaved",
            motebit_id: MOTEBIT_ID,
            timestamp: Date.now(),
            event_type: EventType.MemoryConsolidated,
            payload: {
              action: "merge",
              existing_node_id: nodeId,
              new_node_id: null,
              reason: SECRET,
            },
            tombstoned: false,
          });
        }
        return changed;
      },
    };
    const { eventStore, deletes, secret } = await setup(adapter);
    nodeId = secret.node_id;

    await deletes.deleteMemory(secret.node_id, "user_request");

    expect(interleaved).toBe(true);
    expect(JSON.stringify(await all(eventStore))).not.toContain(SECRET);
  });

  it("fails closed with a typed error when the store cannot redact: no cert, nothing written", async () => {
    const inner = new InMemoryEventStore();
    const adapter: EventStoreAdapter = {
      append: (e) => inner.append(e),
      appendWithClock: (e) => inner.appendWithClock(e),
      query: (f) => inner.query(f),
      getLatestClock: (m) => inner.getLatestClock(m),
      tombstone: (id, m) => inner.tombstone(id, m),
    };
    let signed = false;
    const { eventStore, auditLog, graph, deletes, secret } = await setup(adapter, () => {
      signed = true;
    });

    await expect(deletes.deleteMemory(secret.node_id, "user_request")).rejects.toBeInstanceOf(
      MemoryRedactionUnavailableError,
    );
    expect(signed).toBe(false);
    const events = await all(eventStore);
    expect(events.some((e) => e.event_type === EventType.DeleteRequested)).toBe(false);
    expect(await graph.getNode(secret.node_id)).not.toBeNull();
    expect((await auditLog.query(MOTEBIT_ID)).some((r) => r.action === "delete_memory")).toBe(
      false,
    );
  });

  it("PrivacyLayer surfaces the typed refusal as the cause of its fail-closed error", async () => {
    const inner = new InMemoryEventStore();
    const adapter: EventStoreAdapter = {
      append: (e) => inner.append(e),
      query: (f) => inner.query(f),
      getLatestClock: (m) => inner.getLatestClock(m),
      tombstone: (id, m) => inner.tombstone(id, m),
    };
    const storage = new InMemoryMemoryStorage();
    const eventStore = new EventStore(adapter);
    const graph = new MemoryGraph(storage, eventStore, MOTEBIT_ID);
    const layer = new PrivacyLayer(
      storage,
      graph,
      eventStore,
      new InMemoryAuditLog(),
      MOTEBIT_ID,
      signer(),
    );
    const node = await graph.formMemory(
      {
        content: SECRET,
        confidence: 0.9,
        sensitivity: SensitivityLevel.None,
        source: "user_stated",
      },
      [1, 0],
    );
    const err = await layer.deleteMemory(node.node_id, "user_request").catch((e: unknown) => e);
    expect((err as Error).cause).toBeInstanceOf(MemoryRedactionUnavailableError);
  });

  it("a replayed memory_formed for the deleted node neither re-forms it nor restores its content", async () => {
    const { eventStore, graph, deletes, secret } = await setup();
    const original = (await all(eventStore)).find(
      (e) => e.event_type === EventType.MemoryFormed && e.payload.node_id === secret.node_id,
    )!;
    const originalCopy: EventLogEntry = {
      ...original,
      payload: { ...original.payload, content: SECRET },
    };

    await deletes.deleteMemory(secret.node_id, "user_request");

    // Sync replay: the same event again, and a peer's copy under a new
    // event_id (a re-pull after compaction, another relay's stream).
    await eventStore.append(originalCopy);
    await eventStore.append({ ...originalCopy, event_id: "peer-copy", version_clock: 99 });
    // A late consolidation log naming the node.
    await eventStore.appendWithClock({
      event_id: "late-consolidation",
      motebit_id: MOTEBIT_ID,
      timestamp: Date.now(),
      event_type: EventType.MemoryConsolidated,
      payload: {
        action: "merge",
        existing_node_id: null,
        new_node_id: secret.node_id,
        reason: `merged "${SECRET}"`,
      },
      tombstoned: false,
    });
    await eventStore.replay(MOTEBIT_ID, async () => {});

    const after = await all(eventStore);
    expect(JSON.stringify(after)).not.toContain(SECRET);
    expect(after.find((e) => e.event_id === "peer-copy")!.payload).toMatchObject({
      content: "[REDACTED]",
      redacted_reason: "deleted",
    });
    expect(await graph.getNode(secret.node_id)).toBeNull();
  });
});
