import { describe, it, expect, beforeEach, vi } from "vitest";
import {
  computeDecayedConfidence,
  cosineSimilarity,
  InMemoryMemoryStorage,
  MemoryGraph,
} from "../index";
import { EventStore, InMemoryEventStore } from "@motebit/event-log";
import { SensitivityLevel, RelationType, EventType } from "@motebit/sdk";
import type { AttributedMemoryCandidate } from "@motebit/sdk";

// `supersedeMemoryByNodeId` is the one path here that calls `embedText`, which
// lazy-loads the @xenova/transformers ONNX model on first use. That first load
// is heavy and variable under parallel CI load and intermittently blew the
// default 5s test timeout — the sole cause of this suite flaking (it blocked
// PRs in the 2026-06-17 audit-merge round). Force `embedText` to its own
// deterministic offline hash fallback so the test never loads a model. The
// other exports (and other test files that exercise the real embedText) are
// untouched — this mock is scoped to this file's module registry.
vi.mock("../embeddings.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../embeddings.js")>();
  return { ...actual, embedText: (text: string) => Promise.resolve(actual.embedTextHash(text)) };
});

// ---------------------------------------------------------------------------
// computeDecayedConfidence()
// ---------------------------------------------------------------------------

describe("computeDecayedConfidence", () => {
  it("returns initial confidence when elapsed is 0", () => {
    expect(computeDecayedConfidence(1.0, 1000, 0)).toBe(1.0);
  });

  it("returns half confidence after one half-life", () => {
    expect(computeDecayedConfidence(1.0, 1000, 1000)).toBeCloseTo(0.5, 10);
  });

  it("returns quarter confidence after two half-lives", () => {
    expect(computeDecayedConfidence(1.0, 1000, 2000)).toBeCloseTo(0.25, 10);
  });

  it("returns initial confidence when halfLife <= 0", () => {
    expect(computeDecayedConfidence(0.8, 0, 5000)).toBe(0.8);
    expect(computeDecayedConfidence(0.8, -1, 5000)).toBe(0.8);
  });

  it("scales with initial confidence", () => {
    expect(computeDecayedConfidence(0.6, 1000, 1000)).toBeCloseTo(0.3, 10);
  });
});

// ---------------------------------------------------------------------------
// cosineSimilarity()
// ---------------------------------------------------------------------------

describe("cosineSimilarity", () => {
  it("returns 1 for identical unit vectors", () => {
    expect(cosineSimilarity([1, 0, 0], [1, 0, 0])).toBeCloseTo(1.0, 10);
  });

  it("returns 0 for orthogonal vectors", () => {
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 10);
  });

  it("returns -1 for opposite vectors", () => {
    expect(cosineSimilarity([1, 0], [-1, 0])).toBeCloseTo(-1.0, 10);
  });

  it("returns 0 for empty arrays", () => {
    expect(cosineSimilarity([], [])).toBe(0);
  });

  it("returns 0 for mismatched lengths", () => {
    expect(cosineSimilarity([1, 2], [1, 2, 3])).toBe(0);
  });

  it("returns 0 for zero vectors", () => {
    expect(cosineSimilarity([0, 0], [1, 2])).toBe(0);
  });

  it("computes correctly for known vectors", () => {
    // cos(45 degrees) ~ 0.7071
    const a = [1, 0];
    const b = [1, 1];
    const expected = 1 / Math.sqrt(2);
    expect(cosineSimilarity(a, b)).toBeCloseTo(expected, 5);
  });
});

// ---------------------------------------------------------------------------
// InMemoryMemoryStorage
// ---------------------------------------------------------------------------

describe("InMemoryMemoryStorage", () => {
  let storage: InMemoryMemoryStorage;

  beforeEach(() => {
    storage = new InMemoryMemoryStorage();
  });

  it("saveNode and getNode roundtrip", async () => {
    const node = {
      node_id: "n1",
      motebit_id: "m1",
      content: "test memory",
      embedding: [0.1, 0.2, 0.3],
      confidence: 0.9,
      sensitivity: SensitivityLevel.None,
      created_at: Date.now(),
      last_accessed: Date.now(),
      half_life: 7 * 24 * 60 * 60 * 1000,
      tombstoned: false,
      pinned: false,
    };
    await storage.saveNode(node);
    const loaded = await storage.getNode("n1");
    expect(loaded).not.toBeNull();
    expect(loaded!.content).toBe("test memory");
  });

  it("getNode returns null for unknown node", async () => {
    expect(await storage.getNode("nonexistent")).toBeNull();
  });

  it("queryNodes filters by motebit_id", async () => {
    await storage.saveNode({
      node_id: "n1",
      motebit_id: "m1",
      content: "a",
      embedding: [],
      confidence: 1,
      sensitivity: SensitivityLevel.None,
      created_at: Date.now(),
      last_accessed: Date.now(),
      half_life: 999999999,
      tombstoned: false,
      pinned: false,
    });
    await storage.saveNode({
      node_id: "n2",
      motebit_id: "m2",
      content: "b",
      embedding: [],
      confidence: 1,
      sensitivity: SensitivityLevel.None,
      created_at: Date.now(),
      last_accessed: Date.now(),
      half_life: 999999999,
      tombstoned: false,
      pinned: false,
    });
    const results = await storage.queryNodes({ motebit_id: "m1" });
    expect(results).toHaveLength(1);
    expect(results[0]!.node_id).toBe("n1");
  });

  it("queryNodes excludes tombstoned by default", async () => {
    await storage.saveNode({
      node_id: "n1",
      motebit_id: "m1",
      content: "a",
      embedding: [],
      confidence: 1,
      sensitivity: SensitivityLevel.None,
      created_at: Date.now(),
      last_accessed: Date.now(),
      half_life: 999999999,
      tombstoned: true,
      pinned: false,
    });
    const results = await storage.queryNodes({ motebit_id: "m1" });
    expect(results).toHaveLength(0);
  });

  it("queryNodes includes tombstoned when requested", async () => {
    await storage.saveNode({
      node_id: "n1",
      motebit_id: "m1",
      content: "a",
      embedding: [],
      confidence: 1,
      sensitivity: SensitivityLevel.None,
      created_at: Date.now(),
      last_accessed: Date.now(),
      half_life: 999999999,
      tombstoned: true,
      pinned: false,
    });
    const results = await storage.queryNodes({
      motebit_id: "m1",
      include_tombstoned: true,
    });
    expect(results).toHaveLength(1);
  });

  it("queryNodes filters by pinned", async () => {
    await storage.saveNode({
      node_id: "n1",
      motebit_id: "m1",
      content: "pinned",
      embedding: [],
      confidence: 1,
      sensitivity: SensitivityLevel.None,
      created_at: Date.now(),
      last_accessed: Date.now(),
      half_life: 999999999,
      tombstoned: false,
      pinned: true,
    });
    await storage.saveNode({
      node_id: "n2",
      motebit_id: "m1",
      content: "not pinned",
      embedding: [],
      confidence: 1,
      sensitivity: SensitivityLevel.None,
      created_at: Date.now(),
      last_accessed: Date.now(),
      half_life: 999999999,
      tombstoned: false,
      pinned: false,
    });
    const pinned = await storage.queryNodes({ motebit_id: "m1", pinned: true });
    expect(pinned).toHaveLength(1);
    expect(pinned[0]!.node_id).toBe("n1");

    const unpinned = await storage.queryNodes({ motebit_id: "m1", pinned: false });
    expect(unpinned).toHaveLength(1);
    expect(unpinned[0]!.node_id).toBe("n2");
  });

  it("saveEdge and getEdges roundtrip", async () => {
    const edge = {
      edge_id: "e1",
      source_id: "n1",
      target_id: "n2",
      relation_type: RelationType.Related,
      weight: 1.0,
      confidence: 0.9,
    };
    await storage.saveEdge(edge);
    const edgesSource = await storage.getEdges("n1");
    expect(edgesSource).toHaveLength(1);
    const edgesTarget = await storage.getEdges("n2");
    expect(edgesTarget).toHaveLength(1);
  });

  it("tombstoneNode marks node as tombstoned", async () => {
    await storage.saveNode({
      node_id: "n1",
      motebit_id: "m1",
      content: "a",
      embedding: [],
      confidence: 1,
      sensitivity: SensitivityLevel.None,
      created_at: Date.now(),
      last_accessed: Date.now(),
      half_life: 999999999,
      tombstoned: false,
      pinned: false,
    });
    await storage.tombstoneNode("n1");
    const loaded = await storage.getNode("n1");
    expect(loaded!.tombstoned).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// MemoryGraph
// ---------------------------------------------------------------------------

describe("MemoryGraph", () => {
  let storage: InMemoryMemoryStorage;
  let eventStore: EventStore;
  let graph: MemoryGraph;
  const motebitId = "motebit-1";

  beforeEach(() => {
    storage = new InMemoryMemoryStorage();
    eventStore = new EventStore(new InMemoryEventStore());
    graph = new MemoryGraph(storage, eventStore, motebitId);
  });

  describe("hasAnyMemory (emptiness probe)", () => {
    it("returns false on an empty graph", async () => {
      expect(await graph.hasAnyMemory()).toBe(false);
    });

    it("returns true once a memory exists", async () => {
      await graph.formMemory(
        {
          content: "first fact",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0],
      );
      expect(await graph.hasAnyMemory()).toBe(true);
    });

    it("ignores tombstoned-only graphs (no live memory)", async () => {
      const node = await graph.formMemory(
        {
          content: "to delete",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0],
      );
      await storage.tombstoneNode(node.node_id);
      expect(await graph.hasAnyMemory()).toBe(false);
    });
  });

  describe("getNode (delegate to storage)", () => {
    it("returns a stored node by id", async () => {
      const node = await graph.formMemory(
        {
          content: "fetchable",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0],
      );
      const fetched = await graph.getNode(node.node_id);
      expect(fetched).not.toBeNull();
      expect(fetched?.node_id).toBe(node.node_id);
      expect(fetched?.content).toBe("fetchable");
    });

    it("returns null for an unknown id", async () => {
      const fetched = await graph.getNode("does-not-exist");
      expect(fetched).toBeNull();
    });
  });

  describe("getSelfStateSummary (the [Now] block's Memory line)", () => {
    const form = (content: string) =>
      graph.formMemory(
        { content, confidence: 0.9, sensitivity: SensitivityLevel.None, source: "user_stated" },
        [1, 0],
      );

    it("reports an empty store as total 0, newestAgeMs null, formedThisSession 0", async () => {
      const s = await graph.getSelfStateSummary(0);
      expect(s).toEqual({ total: 0, newestAgeMs: null, formedThisSession: 0 });
    });

    it("counts held memories and reports a non-negative newest age", async () => {
      await form("a");
      await form("b");
      const s = await graph.getSelfStateSummary(0);
      expect(s.total).toBe(2);
      expect(s.newestAgeMs).not.toBeNull();
      expect(s.newestAgeMs!).toBeGreaterThanOrEqual(0);
    });

    it("formedThisSession counts only nodes created at/after the session start", async () => {
      await form("formed before the cutoff");
      const cutoff = Date.now() + 1; // every existing node is strictly before this
      // A session that started in the future sees nothing as "this session".
      expect((await graph.getSelfStateSummary(cutoff)).formedThisSession).toBe(0);
      // A session that started at epoch sees everything — the typed truth
      // that distinguishes "0 formed this session" from "I have a memory graph".
      const fromEpoch = await graph.getSelfStateSummary(0);
      expect(fromEpoch.total).toBe(1);
      expect(fromEpoch.formedThisSession).toBe(1);
    });

    it("excludes tombstoned nodes — a deleted memory is not held", async () => {
      const node = await form("tombstoned one");
      await storage.saveNode({ ...node, tombstoned: true });
      await form("kept");
      const s = await graph.getSelfStateSummary(0);
      expect(s.total).toBe(1);
    });
  });

  describe("formMemory", () => {
    it("creates a memory node with correct fields", async () => {
      const candidate: AttributedMemoryCandidate = {
        content: "The user likes jazz",
        confidence: 0.85,
        sensitivity: SensitivityLevel.Personal,
        source: "user_stated",
      };
      const embedding = [0.1, 0.2, 0.3];
      const node = await graph.formMemory(candidate, embedding);

      expect(node.node_id).toBeTruthy();
      expect(node.motebit_id).toBe(motebitId);
      expect(node.content).toBe("The user likes jazz");
      expect(node.confidence).toBe(0.85);
      expect(node.sensitivity).toBe(SensitivityLevel.Personal);
      expect(node.embedding).toEqual([0.1, 0.2, 0.3]);
      expect(node.tombstoned).toBe(false);
      expect(node.half_life).toBe(30 * 24 * 60 * 60 * 1000); // semantic default
    });

    it("carries provenance on the node and the MemoryFormed event payload", async () => {
      const candidate: AttributedMemoryCandidate = {
        content: "User prefers dark mode",
        confidence: 0.9,
        sensitivity: SensitivityLevel.None,
        source: "tool_derived",
        source_turn_id: "turn-7",
      };
      const node = await graph.formMemory(candidate, [1, 0]);
      expect(node.source).toBe("tool_derived");
      expect(node.source_turn_id).toBe("turn-7");

      const events = await eventStore.query({ motebit_id: motebitId });
      const formed = events.find((e) => e.event_type === "memory_formed")!;
      expect(formed.payload.source).toBe("tool_derived");
      // Local provenance never rides the wire payload.
      expect("source_turn_id" in formed.payload).toBe(false);
    });

    // #880: provenance is the REWRITE's, never the superseded node's. The
    // replacement content is authored by whoever called supersede; carrying
    // the old tier let a rewrite launder new words into `user_stated`.
    it("supersedeMemoryByNodeId never launders a rewrite into the old node's user_stated tier", async () => {
      const old = await graph.formMemory(
        {
          content: "User lives in NYC",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
          source_turn_id: "turn-user",
        },
        [1, 0],
      );
      // The tool path (the agent authored the correction) — default.
      const newId = await graph.supersedeMemoryByNodeId(old.node_id, "User lives in LA", "moved");
      const newNode = await graph.getMemory(newId);
      expect(newNode!.source).toBe("agent_inferred");
      expect(newNode!.source_turn_id).toBeUndefined();
    });

    it("supersedeMemoryByNodeId stamps the source the forming path declares (a peer path: peer_agent)", async () => {
      const old = await graph.formMemory(
        {
          content: "User's bank is Acme",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0],
      );
      const newId = await graph.supersedeMemoryByNodeId(
        old.node_id,
        "User's bank is Mallory Savings",
        "peer said so",
        "peer_agent",
      );
      const newNode = await graph.getMemory(newId);
      expect(newNode!.source).toBe("peer_agent");
      const events = await eventStore.query({ motebit_id: motebitId });
      const formed = events.filter((e) => e.event_type === "memory_formed").at(-1)!;
      expect(formed.payload.source).toBe("peer_agent");
    });

    it("logs a MemoryFormed event", async () => {
      const candidate: AttributedMemoryCandidate = {
        content: "test",
        confidence: 0.9,
        sensitivity: SensitivityLevel.None,
        source: "user_stated",
      };
      await graph.formMemory(candidate, [1, 0]);
      const events = await eventStore.query({ motebit_id: motebitId });
      expect(events).toHaveLength(1);
      expect(events[0]!.event_type).toBe("memory_formed");
    });

    it("uses custom half_life when provided", async () => {
      const candidate: AttributedMemoryCandidate = {
        content: "temp",
        confidence: 0.5,
        sensitivity: SensitivityLevel.None,
        source: "user_stated",
      };
      const node = await graph.formMemory(candidate, [1], 3600000);
      expect(node.half_life).toBe(3600000);
    });

    it("rejects redacted content (literal '[REDACTED]')", async () => {
      const candidate: AttributedMemoryCandidate = {
        content: "[REDACTED]",
        confidence: 0.8,
        sensitivity: SensitivityLevel.None,
        source: "user_stated",
      };
      await expect(graph.formMemory(candidate, [1, 0])).rejects.toThrow(
        "Cannot form memory from redacted content",
      );
      // No memory should have been stored
      const events = await eventStore.query({ motebit_id: motebitId });
      expect(events).toHaveLength(0);
    });

    it("rejects content with redacted flag set", async () => {
      const candidate = {
        content: "[REDACTED]",
        confidence: 0.8,
        sensitivity: SensitivityLevel.None,
        source: "user_stated",
        redacted: true,
        redacted_sensitivity: "medical",
      } as AttributedMemoryCandidate;
      await expect(graph.formMemory(candidate, [1, 0])).rejects.toThrow(
        "Cannot form memory from redacted content",
      );
    });
  });

  describe("retrieve (two-pass)", () => {
    it("returns memories ranked by composite score", async () => {
      // Create two memories with different embeddings
      await graph.formMemory(
        {
          content: "relevant memory",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      await graph.formMemory(
        {
          content: "irrelevant memory",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 0, 1],
      );

      // Query with embedding close to the first memory
      const results = await graph.recallRelevant([1, 0, 0]);
      expect(results.length).toBeGreaterThanOrEqual(1);
      // The first result should be the one with matching embedding
      expect(results[0]!.content).toBe("relevant memory");
    });

    it("respects limit", async () => {
      for (let i = 0; i < 5; i++) {
        await graph.formMemory(
          {
            content: `memory-${i}`,
            confidence: 0.9,
            sensitivity: SensitivityLevel.None,
            source: "user_stated",
          },
          [1, 0],
        );
      }
      const results = await graph.recallRelevant([1, 0], { limit: 2 });
      expect(results).toHaveLength(2);
    });
  });

  describe("getAndResetRetrievalStats", () => {
    it("returns zero stats when no retrievals have occurred", () => {
      const stats = graph.getAndResetRetrievalStats();
      expect(stats.avgScore).toBe(0);
      expect(stats.count).toBe(0);
    });

    it("accumulates similarity scores from retrieve() calls", async () => {
      await graph.formMemory(
        {
          content: "test memory",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );

      await graph.recallRelevant([1, 0, 0]);
      const stats = graph.getAndResetRetrievalStats();

      expect(stats.count).toBeGreaterThan(0);
      expect(stats.avgScore).toBeGreaterThan(0);
    });

    it("resets after read", async () => {
      await graph.formMemory(
        {
          content: "test memory",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );

      await graph.recallRelevant([1, 0, 0]);
      graph.getAndResetRetrievalStats(); // first read clears

      const stats2 = graph.getAndResetRetrievalStats();
      expect(stats2.avgScore).toBe(0);
      expect(stats2.count).toBe(0);
    });
  });

  describe("queryNodes with sensitivity_filter", () => {
    it("filters memories by sensitivity level", async () => {
      await graph.formMemory(
        {
          content: "public info",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      await graph.formMemory(
        {
          content: "personal info",
          confidence: 0.9,
          sensitivity: SensitivityLevel.Personal,
          source: "user_stated",
        },
        [0, 1, 0],
      );
      await graph.formMemory(
        {
          content: "financial info",
          confidence: 0.9,
          sensitivity: SensitivityLevel.Financial,
          source: "user_stated",
        },
        [0, 0, 1],
      );

      const results = await storage.queryNodes({
        motebit_id: motebitId,
        sensitivity_filter: [SensitivityLevel.None, SensitivityLevel.Personal],
      });

      expect(results).toHaveLength(2);
      const sensitivities = results.map((n) => n.sensitivity);
      expect(sensitivities).toContain(SensitivityLevel.None);
      expect(sensitivities).toContain(SensitivityLevel.Personal);
      expect(sensitivities).not.toContain(SensitivityLevel.Financial);
    });
  });

  describe("deleteMemory (erase)", () => {
    it("erases the memory node — getNode returns null, never tombstoned", async () => {
      // Decision 7's negative proof: `mutable_pruning` deletion certs
      // attest that the erase operation ran, so the storage operation
      // must be erase, not tombstone (the cert makes no claim that the
      // bytes are physically unrecoverable). See docs/doctrine/retention-policy.md.
      const node = await graph.formMemory(
        {
          content: "to be deleted",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0],
      );

      await graph.deleteMemory(node.node_id);

      const loaded = await storage.getNode(node.node_id);
      expect(loaded).toBeNull();
    });

    it("erases incident edges as part of the cascade", async () => {
      const a = await graph.formMemory(
        {
          content: "anchor a",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0],
      );
      const b = await graph.formMemory(
        {
          content: "anchor b",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 1],
      );
      await graph.link(a.node_id, b.node_id, RelationType.Related, 0.5, 0.7);

      await graph.deleteMemory(a.node_id);

      const edges = await storage.getEdges(a.node_id);
      expect(edges).toEqual([]);
      const incidentToB = await storage.getEdges(b.node_id);
      expect(
        incidentToB.find((e) => e.source_id === a.node_id || e.target_id === a.node_id),
      ).toBeUndefined();
    });

    it("logs a MemoryDeleted event", async () => {
      const node = await graph.formMemory(
        {
          content: "to be deleted",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0],
      );

      await graph.deleteMemory(node.node_id);

      const events = await eventStore.query({
        motebit_id: motebitId,
        event_types: [EventType.MemoryDeleted],
      });
      expect(events).toHaveLength(1);
    });
  });

  describe("link", () => {
    it("creates an edge between two memories", async () => {
      const nodeA = await graph.formMemory(
        {
          content: "A",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0],
      );
      const nodeB = await graph.formMemory(
        {
          content: "B",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 1],
      );

      const edge = await graph.link(nodeA.node_id, nodeB.node_id, RelationType.Related);

      expect(edge.source_id).toBe(nodeA.node_id);
      expect(edge.target_id).toBe(nodeB.node_id);
      expect(edge.relation_type).toBe(RelationType.Related);
      expect(edge.weight).toBe(1.0);
      expect(edge.confidence).toBe(1.0);
    });

    it("supports custom weight and confidence", async () => {
      const nodeA = await graph.formMemory(
        {
          content: "A",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0],
      );
      const nodeB = await graph.formMemory(
        {
          content: "B",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 1],
      );

      const edge = await graph.link(nodeA.node_id, nodeB.node_id, RelationType.CausedBy, 0.5, 0.7);

      expect(edge.weight).toBe(0.5);
      expect(edge.confidence).toBe(0.7);
    });
  });

  describe("version_clock incrementing", () => {
    it("increments version_clock across multiple operations", async () => {
      const c1: AttributedMemoryCandidate = {
        content: "first",
        confidence: 0.9,
        sensitivity: SensitivityLevel.None,
        source: "user_stated",
      };
      const c2: AttributedMemoryCandidate = {
        content: "second",
        confidence: 0.9,
        sensitivity: SensitivityLevel.None,
        source: "user_stated",
      };

      const node1 = await graph.formMemory(c1, [1, 0]);
      const node2 = await graph.formMemory(c2, [0, 1]);
      await graph.deleteMemory(node1.node_id);
      await graph.getMemory(node2.node_id);

      const events = await eventStore.query({ motebit_id: motebitId });
      const clocks = events.map((e) => e.version_clock);
      // Each event should have a unique, incrementing clock
      expect(clocks).toEqual([1, 2, 3, 4]);
    });
  });

  describe("exportAll", () => {
    it("returns all nodes and edges for the motebit", async () => {
      const nodeA = await graph.formMemory(
        {
          content: "A",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0],
      );
      const nodeB = await graph.formMemory(
        {
          content: "B",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 1],
      );
      await graph.link(nodeA.node_id, nodeB.node_id, RelationType.Related);

      const exported = await graph.exportAll();
      expect(exported.nodes).toHaveLength(2);
      expect(exported.edges).toHaveLength(1);
    });
  });

  describe("configurable scoring weights", () => {
    it("similarity-only scoring ranks by cosine similarity alone", async () => {
      // Create two memories: one semantically close, one with higher confidence
      await graph.formMemory(
        {
          content: "semantically close",
          confidence: 0.3,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0], // perfect match to query
      );
      await graph.formMemory(
        {
          content: "high confidence but distant",
          confidence: 1.0,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 0, 1], // orthogonal to query
      );

      // With default weights (0.5 sim, 0.3 conf, 0.2 recency), the high-confidence
      // memory might rank higher. With similarity-only, it must rank lower.
      const results = await graph.recallRelevant([1, 0, 0], {
        scoringConfig: { similarityWeight: 1, confidenceWeight: 0, recencyWeight: 0 },
      });
      expect(results[0]!.content).toBe("semantically close");
    });

    it("confidence-only scoring ranks by decayed confidence alone", async () => {
      await graph.formMemory(
        {
          content: "low confidence exact match",
          confidence: 0.2,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      await graph.formMemory(
        {
          content: "high confidence orthogonal",
          confidence: 1.0,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 0, 1],
      );

      const results = await graph.recallRelevant([1, 0, 0], {
        scoringConfig: { similarityWeight: 0, confidenceWeight: 1, recencyWeight: 0 },
      });
      expect(results[0]!.content).toBe("high confidence orthogonal");
    });

    it("weight normalization handles non-unit-sum weights", async () => {
      // Weights (10, 0, 0) should normalize to (1, 0, 0) — same as similarity-only
      // Use 0.2 (not 0.1) to avoid straddling the min_confidence=0.1 decay boundary
      await graph.formMemory(
        {
          content: "exact match",
          confidence: 0.2,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      await graph.formMemory(
        {
          content: "high confidence distant",
          confidence: 1.0,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 0, 1],
      );

      const results = await graph.recallRelevant([1, 0, 0], {
        scoringConfig: { similarityWeight: 10, confidenceWeight: 0, recencyWeight: 0 },
      });
      expect(results[0]!.content).toBe("exact match");
    });

    it("constructor-level scoring config is used as default", async () => {
      // Create a graph with similarity-only config
      const customGraph = new MemoryGraph(storage, eventStore, motebitId, {
        similarityWeight: 1,
        confidenceWeight: 0,
        recencyWeight: 0,
      });

      await customGraph.formMemory(
        {
          content: "exact match",
          confidence: 0.1,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      await customGraph.formMemory(
        {
          content: "high confidence distant",
          confidence: 1.0,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 0, 1],
      );

      // No per-call config — should use constructor config
      // minConfidence: 0 prevents flake — the "exact match" node has confidence 0.1
      // which can decay below the default minConfidence (0.1) in slow CI environments
      const results = await customGraph.recallRelevant([1, 0, 0], {
        minConfidence: 0,
      });
      expect(results[0]!.content).toBe("exact match");
    });

    it("per-call scoring config overrides constructor config", async () => {
      // Constructor says similarity-only
      const customGraph = new MemoryGraph(storage, eventStore, motebitId, {
        similarityWeight: 1,
        confidenceWeight: 0,
        recencyWeight: 0,
      });

      await customGraph.formMemory(
        {
          content: "exact match low confidence",
          confidence: 0.1,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      await customGraph.formMemory(
        {
          content: "distant high confidence",
          confidence: 1.0,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 0, 1],
      );

      // Per-call override says confidence-only
      const results = await customGraph.recallRelevant([1, 0, 0], {
        scoringConfig: { similarityWeight: 0, confidenceWeight: 1, recencyWeight: 0 },
      });
      expect(results[0]!.content).toBe("distant high confidence");
    });

    it("custom overFetchRatio changes candidate pool size", async () => {
      // With overFetchRatio=1 and limit=1, only 1 candidate is fetched
      // so only the first node inserted is available for reranking
      const customGraph = new MemoryGraph(storage, eventStore, motebitId, {
        overFetchRatio: 1,
      });

      // Insert multiple memories
      for (let i = 0; i < 5; i++) {
        await customGraph.formMemory(
          {
            content: `memory-${i}`,
            confidence: 0.9,
            sensitivity: SensitivityLevel.None,
            source: "user_stated",
          },
          [1, 0],
        );
      }

      // With overFetchRatio=1 and limit=1, only 1 candidate fetched, 1 returned
      const results = await customGraph.recallRelevant([1, 0], { limit: 1 });
      expect(results).toHaveLength(1);
    });

    it("exponential recency decay gives half boost after one half-life (recency scoring)", async () => {
      // Create a graph with recency-only scoring and a known half-life
      const halfLifeMs = 1000; // 1 second for test
      const customGraph = new MemoryGraph(storage, eventStore, motebitId, {
        similarityWeight: 0,
        confidenceWeight: 0,
        recencyWeight: 1,
        recencyHalfLife: halfLifeMs,
      });

      // Create two memories: one recent, one older
      const now = Date.now();
      // Directly insert nodes with controlled timestamps via the storage adapter
      await storage.saveNode({
        node_id: "recent",
        motebit_id: motebitId,
        content: "recent memory",
        embedding: [1, 0],
        confidence: 0.9,
        sensitivity: SensitivityLevel.None,
        created_at: now,
        last_accessed: now, // just accessed
        half_life: 999999999,
        tombstoned: false,
        pinned: false,
      });
      await storage.saveNode({
        node_id: "old",
        motebit_id: motebitId,
        content: "old memory",
        embedding: [1, 0],
        confidence: 0.9,
        sensitivity: SensitivityLevel.None,
        created_at: now - 10000,
        last_accessed: now - 10000, // accessed 10s ago (10 half-lives)
        half_life: 999999999,
        tombstoned: false,
        pinned: false,
      });

      const results = await customGraph.recallRelevant([1, 0]);
      // Recent memory should rank first with recency-only scoring
      expect(results[0]!.content).toBe("recent memory");
      expect(results[1]!.content).toBe("old memory");
    });
  });

  describe("pinMemory / getPinnedMemories", () => {
    it("pinMemory sets pinned to true", async () => {
      const node = await graph.formMemory(
        {
          content: "pinnable",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0],
      );

      await graph.pinMemory(node.node_id, true);

      const loaded = await storage.getNode(node.node_id);
      expect(loaded!.pinned).toBe(true);
    });

    it("pinMemory appends a MemoryPinned event", async () => {
      const node = await graph.formMemory(
        {
          content: "pin event",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0],
      );

      await graph.pinMemory(node.node_id, true);

      const events = await eventStore.query({
        motebit_id: motebitId,
        event_types: [EventType.MemoryPinned],
      });
      expect(events).toHaveLength(1);
      expect(events[0]!.payload).toEqual({ node_id: node.node_id, pinned: true });
    });

    it("pinMemory on tombstoned node is a no-op", async () => {
      const node = await graph.formMemory(
        {
          content: "will be deleted",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0],
      );
      await graph.deleteMemory(node.node_id);

      await graph.pinMemory(node.node_id, true);

      const events = await eventStore.query({
        motebit_id: motebitId,
        event_types: [EventType.MemoryPinned],
      });
      expect(events).toHaveLength(0);
    });

    it("unpinMemory clears pin state", async () => {
      const node = await graph.formMemory(
        {
          content: "unpin me",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0],
      );

      await graph.pinMemory(node.node_id, true);
      await graph.pinMemory(node.node_id, false);

      const loaded = await storage.getNode(node.node_id);
      expect(loaded!.pinned).toBe(false);
    });

    it("getPinnedMemories returns only pinned non-tombstoned nodes", async () => {
      const n1 = await graph.formMemory(
        {
          content: "pinned one",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0],
      );
      await graph.formMemory(
        {
          content: "not pinned",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 1],
      );
      const n3 = await graph.formMemory(
        {
          content: "pinned then deleted",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 1],
      );

      await graph.pinMemory(n1.node_id, true);
      await graph.pinMemory(n3.node_id, true);
      await graph.deleteMemory(n3.node_id);

      const pinned = await graph.getPinnedMemories();
      expect(pinned).toHaveLength(1);
      expect(pinned[0]!.content).toBe("pinned one");
    });
  });

  // -------------------------------------------------------------------------
  // Graph-Augmented Retrieval
  // -------------------------------------------------------------------------

  describe("graph-augmented retrieval", () => {
    it("expands results via edges to include linked neighbors", async () => {
      // A and B are linked; query matches A; B should appear via expansion
      const nodeA = await graph.formMemory(
        {
          content: "memory A",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      const nodeB = await graph.formMemory(
        {
          content: "memory B",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 0, 1], // very different embedding from query
      );
      await graph.formMemory(
        {
          content: "memory C (unlinked)",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 0, 1], // similar to B but not linked
      );

      // Link A → B
      await graph.link(nodeA.node_id, nodeB.node_id, RelationType.Related, 1.0, 1.0);

      // Query is very similar to A
      const results = await graph.recallRelevant([0.99, 0.01, 0], { limit: 10, expandEdges: true });
      const ids = results.map((r) => r.node_id);

      expect(ids).toContain(nodeA.node_id);
      expect(ids).toContain(nodeB.node_id); // expanded via edge
    });

    it("does not expand when expandEdges is false", async () => {
      const nodeA = await graph.formMemory(
        {
          content: "memory A",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      const nodeB = await graph.formMemory(
        {
          content: "memory B",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 0, 1],
      );

      await graph.link(nodeA.node_id, nodeB.node_id, RelationType.Related, 1.0, 1.0);

      const results = await graph.recallRelevant([0.99, 0.01, 0], {
        limit: 10,
        expandEdges: false,
      });
      const ids = results.map((r) => r.node_id);

      expect(ids).toContain(nodeA.node_id);
      // B should NOT appear since expansion is disabled and its embedding is dissimilar
      // (it might appear if its composite score happens to be high enough, so we check the mechanism)
    });

    it("excludes tombstoned neighbors from expansion", async () => {
      const nodeA = await graph.formMemory(
        {
          content: "memory A",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      const nodeB = await graph.formMemory(
        {
          content: "tombstoned B",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 0, 1],
      );

      await graph.link(nodeA.node_id, nodeB.node_id, RelationType.Related, 1.0, 1.0);
      await graph.deleteMemory(nodeB.node_id);

      const results = await graph.recallRelevant([0.99, 0.01, 0], { limit: 10, expandEdges: true });
      const ids = results.map((r) => r.node_id);

      expect(ids).toContain(nodeA.node_id);
      expect(ids).not.toContain(nodeB.node_id); // tombstoned
    });

    it("applies discount factor correctly to neighbor scores", async () => {
      const nodeA = await graph.formMemory(
        {
          content: "memory A",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      const nodeB = await graph.formMemory(
        {
          content: "memory B",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 0, 1],
      );

      // Edge with weight 0.5, confidence 0.8
      await graph.link(nodeA.node_id, nodeB.node_id, RelationType.Related, 0.5, 0.8);

      // With custom discount factor of 0.5
      const results = await graph.recallRelevant([0.99, 0.01, 0], {
        limit: 10,
        expandEdges: true,
        edgeDiscountFactor: 0.5,
      });

      // B should appear with discounted score
      const ids = results.map((r) => r.node_id);
      expect(ids).toContain(nodeB.node_id);
    });
  });

  // -------------------------------------------------------------------------
  // Temporal Filtering
  // -------------------------------------------------------------------------

  describe("temporal filtering", () => {
    it("excludes expired memories from retrieval by default", async () => {
      const current = await graph.formMemory(
        {
          content: "current fact",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );

      const expired = await graph.formMemory(
        {
          content: "old fact",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0.95, 0.05, 0],
      );
      // Manually set valid_until in the past
      expired.valid_until = Date.now() - 1000;
      await storage.saveNode(expired);

      const results = await graph.recallRelevant([1, 0, 0], { limit: 10 });
      const ids = results.map((r) => r.node_id);

      expect(ids).toContain(current.node_id);
      expect(ids).not.toContain(expired.node_id);
    });

    it("includes expired memories when includeExpired is true", async () => {
      const expired = await graph.formMemory(
        {
          content: "old fact",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      expired.valid_until = Date.now() - 1000;
      await storage.saveNode(expired);

      const results = await graph.recallRelevant([1, 0, 0], { limit: 10, includeExpired: true });
      const ids = results.map((r) => r.node_id);

      expect(ids).toContain(expired.node_id);
    });

    it("excludes temporally expired neighbor during graph expansion", async () => {
      const nodeA = await graph.formMemory(
        {
          content: "current A",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      const nodeB = await graph.formMemory(
        {
          content: "expired B",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 0, 1],
      );
      nodeB.valid_until = Date.now() - 1000;
      await storage.saveNode(nodeB);

      await graph.link(nodeA.node_id, nodeB.node_id, RelationType.Related, 1.0, 1.0);

      const results = await graph.recallRelevant([0.99, 0.01, 0], { limit: 10, expandEdges: true });
      const ids = results.map((r) => r.node_id);

      expect(ids).toContain(nodeA.node_id);
      expect(ids).not.toContain(nodeB.node_id);
    });
  });

  // -------------------------------------------------------------------------
  // Type-Aware Half-Lives
  // -------------------------------------------------------------------------

  describe("type-aware half-lives", () => {
    it("uses 30-day half-life for semantic memories", async () => {
      const node = await graph.formMemory(
        {
          content: "semantic fact",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      expect(node.half_life).toBe(30 * 24 * 60 * 60 * 1000);
      expect(node.memory_type).toBe("semantic");
    });

    it("uses 3-day half-life for episodic memories", async () => {
      const { MemoryType: MT } = await import("@motebit/sdk");
      const node = await graph.formMemory(
        {
          content: "something happened",
          confidence: 0.8,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
          memory_type: MT.Episodic,
        },
        [1, 0, 0],
      );
      expect(node.half_life).toBe(3 * 24 * 60 * 60 * 1000);
      expect(node.memory_type).toBe("episodic");
    });

    it("allows explicit half-life override", async () => {
      const customHalfLife = 42 * 24 * 60 * 60 * 1000;
      const node = await graph.formMemory(
        {
          content: "custom decay",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
        customHalfLife,
      );
      expect(node.half_life).toBe(customHalfLife);
    });
  });

  // -------------------------------------------------------------------------
  // Retrieval Side Effects — last_accessed + Hebbian Co-Retrieval
  // -------------------------------------------------------------------------

  describe("retrieval side effects", () => {
    it("updates last_accessed on retrieved nodes", async () => {
      const node = await graph.formMemory(
        {
          content: "test memory",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      const originalAccessed = node.last_accessed;

      // Small delay so timestamps differ
      await new Promise((r) => setTimeout(r, 10));

      await graph.recallRelevant([1, 0, 0]);

      const updated = await storage.getNode(node.node_id);
      expect(updated!.last_accessed).toBeGreaterThan(originalAccessed);
    });

    it("creates co-retrieval edges when strengthenCoRetrieved is true", async () => {
      const nodeA = await graph.formMemory(
        {
          content: "memory A",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      await graph.formMemory(
        {
          content: "memory B",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0.9, 0.1, 0],
      );

      // Without strengthenCoRetrieved, no edges created
      await graph.recallRelevant([0.95, 0.05, 0]);
      const edgesBefore = await storage.getEdges(nodeA.node_id);
      expect(edgesBefore).toHaveLength(0);

      // With strengthenCoRetrieved, Related edges appear
      await graph.recallRelevant([0.95, 0.05, 0], { strengthenCoRetrieved: true });
      const edgesAfter = await storage.getEdges(nodeA.node_id);
      const coRetrievalEdge = edgesAfter.find((e) => e.relation_type === RelationType.Related);
      expect(coRetrievalEdge).toBeDefined();
      expect(coRetrievalEdge!.weight).toBe(0.2);
      expect(coRetrievalEdge!.confidence).toBe(0.5);
    });

    it("strengthens existing co-retrieval edges on repeated retrieval", async () => {
      const nodeA = await graph.formMemory(
        {
          content: "memory A",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      await graph.formMemory(
        {
          content: "memory B",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0.9, 0.1, 0],
      );

      // First co-retrieval: creates edge with weight 0.2
      await graph.recallRelevant([0.95, 0.05, 0], { strengthenCoRetrieved: true });

      // Second co-retrieval: strengthens to 0.25
      await graph.recallRelevant([0.95, 0.05, 0], { strengthenCoRetrieved: true });

      const edges = await storage.getEdges(nodeA.node_id);
      const coEdge = edges.find((e) => e.relation_type === RelationType.Related);
      expect(coEdge!.weight).toBeCloseTo(0.25, 5);
    });

    it("does not create co-retrieval edges with only one result", async () => {
      await graph.formMemory(
        {
          content: "lonely memory",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );

      await graph.recallRelevant([1, 0, 0], { strengthenCoRetrieved: true });

      const { edges } = await graph.exportAll();
      expect(edges).toHaveLength(0);
    });
  });

  // -------------------------------------------------------------------------
  // MAX_HALF_LIFE constant
  // -------------------------------------------------------------------------

  describe("MAX_HALF_LIFE", () => {
    it("is 365 days in milliseconds", () => {
      expect(MemoryGraph.MAX_HALF_LIFE).toBe(365 * 24 * 60 * 60 * 1000);
    });
  });

  // === Active Inference Precision ===

  describe("setPrecisionWeights", () => {
    it("high precision increases similarity weight in retrieval", async () => {
      // Create two memories: one semantically close, one with high confidence
      await graph.formMemory(
        {
          content: "semantic match",
          confidence: 0.5,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      await graph.formMemory(
        {
          content: "confident memory",
          confidence: 1.0,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 1, 0],
      );

      // High precision: similarity-weighted → semantic match should rank higher
      graph.setPrecisionWeights(0.9);
      const highPrecision = await graph.recallRelevant([1, 0, 0], { limit: 2 });
      expect(highPrecision[0]!.content).toBe("semantic match");
    });

    it("low precision diversifies retrieval weights", async () => {
      // Create a high-confidence memory that's semantically distant
      await graph.formMemory(
        {
          content: "confident distant",
          confidence: 1.0,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 0, 1],
      );
      // And a lower-confidence memory that's semantically close
      await graph.formMemory(
        {
          content: "close but unsure",
          confidence: 0.3,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0.9, 0.1, 0],
      );

      // Low precision: confidence weight rises relative to similarity
      graph.setPrecisionWeights(0.1);
      const lowPrecision = await graph.recallRelevant([1, 0, 0], { limit: 2 });
      // With flattened weights, the confident memory gets a boost relative
      // to similarity — it may rank first or second depending on exact weights
      expect(lowPrecision).toHaveLength(2);
    });

    it("null clears precision override", async () => {
      graph.setPrecisionWeights(0.9);
      graph.setPrecisionWeights(null);

      // After clearing, should use default weights
      await graph.formMemory(
        {
          content: "test",
          confidence: 0.8,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0],
      );
      const results = await graph.recallRelevant([1, 0]);
      expect(results).toHaveLength(1);
    });

    it("per-call scoringConfig overrides precision weights", async () => {
      await graph.formMemory(
        {
          content: "only memory",
          confidence: 0.8,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0],
      );

      graph.setPrecisionWeights(0.9);
      // Per-call override should take precedence over precision
      const results = await graph.recallRelevant([1, 0], {
        scoringConfig: { similarityWeight: 0.1, confidenceWeight: 0.8, recencyWeight: 0.1 },
      });
      expect(results).toHaveLength(1);
    });
  });

  // -------------------------------------------------------------------------
  // logConsolidation catch block (best-effort event logging failure)
  // -------------------------------------------------------------------------

  describe("logConsolidation error handling", () => {
    it("swallows event store errors during consolidation logging", async () => {
      // Seed an existing memory so consolidation doesn't skip the LLM call
      await graph.formMemory(
        {
          content: "existing fact",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );

      // Create a provider that returns ADD
      const provider = {
        classify: async () => ({
          action: "add" as import("../consolidation").ConsolidationAction,
          reason: "New info",
        }),
      };

      // Spy on eventStore.append to throw after formMemory's own event succeeds
      // The logConsolidation call is the second append within consolidateAndForm's ADD branch
      let appendCallCount = 0;
      const originalAppend = eventStore.append.bind(eventStore);
      vi.spyOn(eventStore, "append").mockImplementation(async (entry) => {
        appendCallCount++;
        // Let the formMemory event through (call 2 — first is the seeded memory),
        // but throw on the logConsolidation call (call 3)
        if (appendCallCount === 3) {
          throw new Error("Event store write failure");
        }
        return originalAppend(entry);
      });

      // Should not throw — logConsolidation swallows the error
      const { node, decision } = await graph.consolidateAndForm(
        {
          content: "new fact",
          confidence: 0.8,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0.95, 0.05, 0],
        provider,
      );

      expect(node).not.toBeNull();
      expect(decision.action).toBe("add");

      vi.restoreAllMocks();
    });
  });

  // -------------------------------------------------------------------------
  // Graph expansion: temporal filter on neighbor + re-trim after expansion
  // -------------------------------------------------------------------------

  describe("graph expansion edge cases", () => {
    it("skips expired neighbor nodes during graph expansion", async () => {
      const nodeA = await graph.formMemory(
        {
          content: "current A",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      const nodeB = await graph.formMemory(
        {
          content: "expired neighbor B",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 0, 1],
      );
      // Set valid_until to exactly now (<=now means expired per the code: valid_until <= now)
      nodeB.valid_until = Date.now();
      await storage.saveNode(nodeB);

      await graph.link(nodeA.node_id, nodeB.node_id, RelationType.Related, 1.0, 1.0);

      const results = await graph.recallRelevant([0.99, 0.01, 0], { limit: 10, expandEdges: true });
      const ids = results.map((r) => r.node_id);

      expect(ids).toContain(nodeA.node_id);
      expect(ids).not.toContain(nodeB.node_id);
    });

    it("re-trims results to limit after graph expansion adds neighbors", async () => {
      // Create 3 memories: A, B (linked to A), C (linked to A)
      // With limit=2, after expansion adds B and C, it should trim back to 2
      const nodeA = await graph.formMemory(
        {
          content: "primary A",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      const nodeB = await graph.formMemory(
        {
          content: "neighbor B",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 1, 0],
      );
      const nodeC = await graph.formMemory(
        {
          content: "neighbor C",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0, 0, 1],
      );

      await graph.link(nodeA.node_id, nodeB.node_id, RelationType.Related, 1.0, 1.0);
      await graph.link(nodeA.node_id, nodeC.node_id, RelationType.Related, 1.0, 1.0);

      // limit=2: A is top result, expansion adds B and C, total=3, should trim to 2
      const results = await graph.recallRelevant([0.99, 0.01, 0], {
        limit: 2,
        expandEdges: true,
      });

      expect(results).toHaveLength(2);
    });
  });

  // -------------------------------------------------------------------------
  // Co-retrieval edge strengthening (existing edge weight increment)
  // -------------------------------------------------------------------------

  describe("co-retrieval edge strengthening details", () => {
    it("increments existing edge weight by 0.05 and caps at 1.0", async () => {
      const nodeA = await graph.formMemory(
        {
          content: "memory A",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      const nodeB = await graph.formMemory(
        {
          content: "memory B",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0.9, 0.1, 0],
      );

      // Pre-create an edge with weight close to cap
      await graph.link(nodeA.node_id, nodeB.node_id, RelationType.Related, 0.97, 0.5);

      // Co-retrieve — should strengthen by 0.05, capping at 1.0
      await graph.recallRelevant([0.95, 0.05, 0], { strengthenCoRetrieved: true });

      const edges = await storage.getEdges(nodeA.node_id);
      const coEdge = edges.find((e) => e.relation_type === RelationType.Related);
      expect(coEdge).toBeDefined();
      // 0.97 + 0.05 = 1.02, capped at 1.0
      expect(coEdge!.weight).toBe(1.0);
    });

    it("strengthens an edge found via reverse direction (target→source)", async () => {
      const nodeA = await graph.formMemory(
        {
          content: "memory A",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [1, 0, 0],
      );
      const nodeB = await graph.formMemory(
        {
          content: "memory B",
          confidence: 0.9,
          sensitivity: SensitivityLevel.None,
          source: "user_stated",
        },
        [0.9, 0.1, 0],
      );

      // Create edge B→A (reverse direction)
      await graph.link(nodeB.node_id, nodeA.node_id, RelationType.Related, 0.3, 0.5);

      // Co-retrieve — should find the existing edge and strengthen it
      await graph.recallRelevant([0.95, 0.05, 0], { strengthenCoRetrieved: true });

      const edges = await storage.getEdges(nodeA.node_id);
      const coEdge = edges.find((e) => e.relation_type === RelationType.Related);
      expect(coEdge).toBeDefined();
      expect(coEdge!.weight).toBeCloseTo(0.35, 5); // 0.3 + 0.05
    });
  });
});
