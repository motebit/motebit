import type { MemoryNode, MemoryEdge, AttributedMemoryCandidate, RelationType } from "@motebit/sdk";
import {
  EventType,
  MemoryType,
  RelationType as RT,
  isSensitivityLevel,
  rankSensitivity,
} from "@motebit/sdk";
import type { SensitivityLevel } from "@motebit/sdk";
import { ConsolidationAction } from "./consolidation.js";
import type { ConsolidationProvider, ConsolidationDecision } from "./consolidation.js";
import { shouldPromote, buildPromotionPayload } from "./promotion.js";
import { buildMemoryIndex as buildMemoryIndexFn } from "./memory-index.js";
import type { EventStore } from "@motebit/event-log";
// Local import for the default embedder (the `export … from` below only
// re-exports for consumers; it does not bring the name into this module scope).
import { embedText } from "./embeddings.js";

export {
  embedText,
  embedTextHash,
  remoteEmbedPermits,
  EMBEDDING_DIMENSIONS,
  resetPipeline,
  setRemoteEmbedUrl,
  setEmbeddingModelLoader,
  EMBEDDING_MODEL,
  MODEL_LOAD_TIMEOUT_MS,
} from "./embeddings.js";
export type { EmbeddingModelLoader } from "./embeddings.js";
export {
  ConsolidationAction,
  buildConsolidationPrompt,
  parseConsolidationResponse,
  clusterBySimilarity,
} from "./consolidation.js";
export type { ConsolidationProvider, ConsolidationDecision } from "./consolidation.js";
export {
  recallConfidentChain,
  recallShortestProvenance,
  recallReachable,
  recallFuzzyCluster,
  buildMemoryDigraph,
  relationTypeMultiplier,
  recallRelevantCore,
  isValidAt,
} from "./retrieval.js";
export type {
  RecallRelevantOptions,
  ConfidentChainOptions,
  ReachableOptions,
  ChainResult,
  ResolvedScoringConfig,
} from "./retrieval.js";
// Accrual production — the `recalled_memory` leverage moment, minted in the
// accrual source (produced-not-authored). Doctrine: felt-accumulation.md.
export { recalledMemoryBasis, CONSEQUENTIAL_RECALL_SIMILARITY } from "./accrual.js";
export {
  NotabilitySemiring,
  rankNotableMemories,
  formatNotabilitySummary,
  scoreNode,
} from "./notability.js";
export type {
  NotabilityScore,
  NotabilityReason,
  NotabilityOptions,
  NotableMemory,
} from "./notability.js";
export {
  PROMOTION_CONFIDENCE_THRESHOLD,
  shouldPromote,
  estimateReinforcementCount,
  buildPromotionPayload,
} from "./promotion.js";
export { buildMemoryIndex, rankIndexEntries, DEFAULT_INDEX_BYTE_BUDGET } from "./memory-index.js";
export type { MemoryIndexOptions, MemoryIndexEntry, IndexCertainty } from "./memory-index.js";
export {
  formMemoriesFromCandidates,
  MEMORY_EDGE_SIMILARITY_THRESHOLD,
} from "./memory-formation.js";
export type {
  FormationMode,
  MemoryFormationDeps,
  MemoryFormationResult,
} from "./memory-formation.js";

// === Scoring Configuration ===

export interface ScoringConfig {
  /** Weight for semantic similarity (cosine). Default 0.5 */
  similarityWeight: number;
  /** Weight for decayed confidence. Default 0.3 */
  confidenceWeight: number;
  /** Weight for recency boost. Default 0.2 */
  recencyWeight: number;
  /** Half-life for recency decay in milliseconds. Default 24h (86400000). Time at which recency boost = 0.5 */
  recencyHalfLife: number;
  /** Over-fetch ratio for candidate retrieval before reranking. Default 5 */
  overFetchRatio: number;
}

// `recencyHalfLife` is the memory dissolution axis of Liquescentia's
// persistence property — see docs/doctrine/dissolution-spectrum.md §1.
// Form: exponential decay; constant: 24h. Departing from this value
// needs a physical/operational justification, not aesthetic preference.
const DEFAULT_SCORING_CONFIG: ScoringConfig = {
  similarityWeight: 0.5,
  confidenceWeight: 0.3,
  recencyWeight: 0.2,
  recencyHalfLife: 24 * 60 * 60 * 1000, // 24 hours — Liquescentia §V.5 (memory dissolution)
  overFetchRatio: 5,
};

// Scoring-weight normalization lives in ./retrieval.ts
// (normalizeScoringWeights) — used by recallRelevantCore.

// === Interfaces ===

export type { MemoryQuery, MemoryStorageAdapter } from "@motebit/sdk";
import type { MemoryQuery, MemoryStorageAdapter } from "@motebit/sdk";

// === Half-Life Decay ===

export function computeDecayedConfidence(
  initialConfidence: number,
  halfLife: number,
  elapsedMs: number,
): number {
  if (halfLife <= 0) return initialConfidence;
  return initialConfidence * Math.pow(0.5, elapsedMs / halfLife);
}

// === Curiosity Targets ===

export interface CuriosityTarget {
  node: MemoryNode;
  decayedConfidence: number;
  confidenceLoss: number;
  staleness: number;
  curiosityScore: number;
}

/**
 * Find high-value memories that are decaying and would benefit from user confirmation.
 * Pure scoring function — no I/O.
 *
 * Score: confidenceLoss × staleness² × node.confidence
 * - confidenceLoss = how much it's faded (initial - decayed)
 * - staleness = elapsed / half_life — how many half-lives since last touch
 * - staleness² = non-linear urgency (under 1 half-life suppressed, over 1 amplified)
 * - node.confidence = value weight — high-confidence memories matter more
 */
export function findCuriosityTargets(
  nodes: MemoryNode[],
  options?: {
    limit?: number;
    minConfidenceLoss?: number;
    maxDecayedConfidence?: number;
    minOriginalConfidence?: number;
  },
): CuriosityTarget[] {
  const {
    limit = 5,
    minConfidenceLoss = 0.15,
    maxDecayedConfidence = 0.7,
    minOriginalConfidence = 0.5,
  } = options ?? {};

  const now = Date.now();
  const results: CuriosityTarget[] = [];

  for (const node of nodes) {
    if (node.tombstoned || node.pinned) continue;
    // Don't get curious about a belief we've already revised: an invalidated
    // (superseded) node is settled history, not an open question. Same
    // current-beliefs invariant as the index / notability / retrieval lenses.
    if (node.valid_until != null && node.valid_until <= now) continue;
    if (node.confidence < minOriginalConfidence) continue;

    const elapsed = now - node.created_at;
    const decayedConfidence = computeDecayedConfidence(node.confidence, node.half_life, elapsed);

    if (decayedConfidence > maxDecayedConfidence) continue;
    if (decayedConfidence < 0.1) continue;

    const confidenceLoss = node.confidence - decayedConfidence;
    if (confidenceLoss < minConfidenceLoss) continue;

    const staleness = node.half_life > 0 ? (now - node.last_accessed) / node.half_life : 0;
    const curiosityScore = confidenceLoss * staleness * staleness * node.confidence;

    results.push({ node, decayedConfidence, confidenceLoss, staleness, curiosityScore });
  }

  results.sort((a, b) => b.curiosityScore - a.curiosityScore);
  return results.slice(0, limit);
}

// === Memory Audit ===

/**
 * A memory the creature believes but can't verify.
 *
 * High confidence, low connectivity. The creature is certain about
 * something that has no corroboration in the graph. Could be the first
 * memory about a new topic (fine — needs time to connect). Could be a
 * confabulation (dangerous — feels solid but isn't grounded).
 *
 * The audit surfaces these so the creature can act: seek corroboration,
 * ask a follow-up question, form an edge. Turns a passive graph into
 * an active one.
 */
export interface PhantomCertainty {
  node: MemoryNode;
  decayedConfidence: number;
  edgeCount: number;
  /** Why this was flagged. */
  reason: string;
}

/**
 * Two memories that contradict each other.
 *
 * Both live in the graph, both believed. The creature holds conflicting
 * knowledge and doesn't know it. Surfacing this lets reflection resolve
 * the conflict — one is wrong, one is outdated, or they're about
 * different contexts that need disambiguation.
 */
export interface MemoryConflict {
  a: MemoryNode;
  b: MemoryNode;
  edgeId: string;
}

export interface MemoryAuditResult {
  /** High-confidence nodes with few or no supporting edges. */
  phantomCertainties: PhantomCertainty[];
  /** Pairs of memories connected by ConflictsWith edges. */
  conflicts: MemoryConflict[];
  /** Nodes with decayed confidence near zero but not yet tombstoned. */
  nearDeath: Array<{ node: MemoryNode; decayedConfidence: number }>;
  /** Total live nodes audited. */
  nodesAudited: number;
}

/**
 * Pure: MemoryNode[] + MemoryEdge[] → MemoryAuditResult.
 *
 * Scans the memory graph for integrity issues the creature should
 * know about. No I/O, no mutations. The caller decides what to do
 * with the results.
 *
 * Three audit categories:
 *   1. Phantom certainties — high confidence, low edges
 *   2. Conflicts — memories connected by ConflictsWith edges
 *   3. Near-death — memories about to be pruned by housekeeping
 */
export function auditMemoryGraph(
  nodes: MemoryNode[],
  edges: MemoryEdge[],
  options?: {
    /** Minimum decayed confidence to flag as phantom (default 0.5). */
    minConfidence?: number;
    /** Maximum edge count to flag as poorly connected (default 1). */
    maxEdges?: number;
    /** Decayed confidence threshold for near-death (default 0.15). */
    nearDeathThreshold?: number;
    /** Maximum results per category (default 10). */
    limit?: number;
  },
): MemoryAuditResult {
  const {
    minConfidence = 0.5,
    maxEdges = 1,
    nearDeathThreshold = 0.15,
    limit = 10,
  } = options ?? {};

  const now = Date.now();
  const live = nodes.filter((n) => !n.tombstoned);

  // Build edge count index
  const edgeCounts = new Map<string, number>();
  const liveIds = new Set(live.map((n) => n.node_id));
  for (const edge of edges) {
    if (!liveIds.has(edge.source_id) && !liveIds.has(edge.target_id)) continue;
    edgeCounts.set(edge.source_id, (edgeCounts.get(edge.source_id) ?? 0) + 1);
    edgeCounts.set(edge.target_id, (edgeCounts.get(edge.target_id) ?? 0) + 1);
  }

  // 1. Phantom certainties — high confidence, few edges
  const phantomCertainties: PhantomCertainty[] = [];
  const nearDeath: Array<{ node: MemoryNode; decayedConfidence: number }> = [];

  for (const node of live) {
    const elapsed = now - node.created_at;
    const decayed = computeDecayedConfidence(node.confidence, node.half_life, elapsed);
    const ec = edgeCounts.get(node.node_id) ?? 0;

    if (decayed >= minConfidence && ec <= maxEdges && !node.pinned) {
      const reason =
        ec === 0
          ? "High confidence, zero connections — completely isolated belief."
          : "High confidence, single connection — weakly corroborated.";
      phantomCertainties.push({ node, decayedConfidence: decayed, edgeCount: ec, reason });
    }

    if (decayed > 0 && decayed < nearDeathThreshold && !node.pinned) {
      nearDeath.push({ node, decayedConfidence: decayed });
    }
  }

  // Sort phantom certainties: highest confidence first (most dangerous)
  phantomCertainties.sort((a, b) => b.decayedConfidence - a.decayedConfidence);

  // Sort near-death: lowest confidence first (most urgent)
  nearDeath.sort((a, b) => a.decayedConfidence - b.decayedConfidence);

  // 2. Conflicts — ConflictsWith edges between live nodes
  const conflicts: MemoryConflict[] = [];
  const nodeMap = new Map(live.map((n) => [n.node_id, n]));
  for (const edge of edges) {
    if (edge.relation_type !== RT.ConflictsWith) continue;
    const a = nodeMap.get(edge.source_id);
    const b = nodeMap.get(edge.target_id);
    if (a && b) {
      conflicts.push({ a, b, edgeId: edge.edge_id });
    }
  }

  return {
    phantomCertainties: phantomCertainties.slice(0, limit),
    conflicts: conflicts.slice(0, limit),
    nearDeath: nearDeath.slice(0, limit),
    nodesAudited: live.length,
  };
}

// === Reflection Pattern Detection ===

export interface ReflectionPattern {
  /** The recurring theme detected across reflections */
  description: string;
  /** How many past reflections contained this theme */
  occurrences: number;
  /** The specific insight/adjustment text from each occurrence */
  evidence: string[];
}

const STOP_WORDS = new Set([
  "a",
  "the",
  "is",
  "are",
  "was",
  "were",
  "to",
  "of",
  "in",
  "for",
  "on",
  "with",
  "at",
  "by",
  "an",
  "and",
  "or",
  "but",
  "not",
  "this",
  "that",
  "it",
  "i",
  "my",
]);

/**
 * Token-overlap similarity (Jaccard index) between two strings.
 * Lowercases, splits on whitespace, removes stop words, computes |intersection| / |union|.
 * Pure, synchronous — no embeddings needed.
 */
export function textSimilarity(a: string, b: string): number {
  const tokenize = (s: string): Set<string> => {
    const tokens = s
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length > 0 && !STOP_WORDS.has(t));
    return new Set(tokens);
  };

  const setA = tokenize(a);
  const setB = tokenize(b);
  if (setA.size === 0 && setB.size === 0) return 1;
  if (setA.size === 0 || setB.size === 0) return 0;

  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) intersection++;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

/**
 * Detect recurring patterns across reflection history.
 * Pure function — no I/O, no LLM calls.
 *
 * Collects all insight and adjustment strings, clusters them by text similarity
 * (greedy single-linkage), then filters for clusters spanning 2+ different reflections.
 * Most recent string in each cluster becomes the pattern description.
 */
export function detectReflectionPatterns(
  pastReflections: Array<{
    timestamp: number;
    insights: string[];
    planAdjustments: string[];
  }>,
  options?: {
    /** Minimum occurrences to count as a pattern (default 2) */
    minOccurrences?: number;
    /** Text similarity threshold for matching (default 0.7) */
    similarityThreshold?: number;
    /** Maximum patterns to return (default 5) */
    limit?: number;
  },
): ReflectionPattern[] {
  const { minOccurrences = 2, similarityThreshold = 0.7, limit = 5 } = options ?? {};

  // Collect all strings with their source reflection index and timestamp
  interface TaggedString {
    text: string;
    reflectionIndex: number;
    timestamp: number;
  }

  const items: TaggedString[] = [];
  for (let i = 0; i < pastReflections.length; i++) {
    const r = pastReflections[i]!;
    for (const insight of r.insights) {
      if (insight.trim().length > 0) {
        items.push({ text: insight, reflectionIndex: i, timestamp: r.timestamp });
      }
    }
    for (const adj of r.planAdjustments) {
      if (adj.trim().length > 0) {
        items.push({ text: adj, reflectionIndex: i, timestamp: r.timestamp });
      }
    }
  }

  if (items.length === 0) return [];

  // Greedy single-linkage clustering by text similarity
  const assigned = new Set<number>();
  const clusters: TaggedString[][] = [];

  for (let i = 0; i < items.length; i++) {
    if (assigned.has(i)) continue;

    const cluster = [items[i]!];
    assigned.add(i);

    let expanded = true;
    while (expanded) {
      expanded = false;
      for (let j = 0; j < items.length; j++) {
        if (assigned.has(j)) continue;
        const candidate = items[j]!;
        for (const member of cluster) {
          if (textSimilarity(candidate.text, member.text) >= similarityThreshold) {
            cluster.push(candidate);
            assigned.add(j);
            expanded = true;
            break;
          }
        }
      }
    }

    clusters.push(cluster);
  }

  // Filter: cluster must span 2+ different reflections
  const patterns: ReflectionPattern[] = [];
  for (const cluster of clusters) {
    const uniqueReflections = new Set(cluster.map((item) => item.reflectionIndex));
    if (uniqueReflections.size < minOccurrences) continue;

    // Pick the most recent string as the description
    const sorted = [...cluster].sort((a, b) => b.timestamp - a.timestamp);
    patterns.push({
      description: sorted[0]!.text,
      occurrences: uniqueReflections.size,
      evidence: cluster.map((item) => item.text),
    });
  }

  // Sort by occurrence count descending
  patterns.sort((a, b) => b.occurrences - a.occurrences);
  return patterns.slice(0, limit);
}

// === Cosine Similarity ===

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    normA += a[i]! * a[i]!;
    normB += b[i]! * b[i]!;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return dot / denom;
}

// === In-Memory Adapter ===

export class InMemoryMemoryStorage implements MemoryStorageAdapter {
  private nodes = new Map<string, MemoryNode>();
  private edges = new Map<string, MemoryEdge>();

  saveNode(node: MemoryNode): Promise<void> {
    this.nodes.set(node.node_id, { ...node });
    return Promise.resolve();
  }

  getNode(nodeId: string): Promise<MemoryNode | null> {
    return Promise.resolve(this.nodes.get(nodeId) ?? null);
  }

  queryNodes(query: MemoryQuery): Promise<MemoryNode[]> {
    let results = Array.from(this.nodes.values()).filter((n) => n.motebit_id === query.motebit_id);

    if (query.include_tombstoned !== true) {
      results = results.filter((n) => !n.tombstoned);
    }

    if (query.pinned !== undefined) {
      results = results.filter((n) => n.pinned === query.pinned);
    }

    if (query.min_confidence !== undefined) {
      const now = Date.now();
      results = results.filter((n) => {
        const decayed = computeDecayedConfidence(n.confidence, n.half_life, now - n.created_at);
        return decayed >= query.min_confidence!;
      });
    }

    if (query.sensitivity_filter !== undefined) {
      results = results.filter((n) => query.sensitivity_filter!.includes(n.sensitivity));
    }

    if (query.limit !== undefined) {
      results.sort((a, b) => b.last_accessed - a.last_accessed);
      results = results.slice(0, query.limit);
    }

    return Promise.resolve(results);
  }

  saveEdge(edge: MemoryEdge): Promise<void> {
    this.edges.set(edge.edge_id, { ...edge });
    return Promise.resolve();
  }

  getEdges(nodeId: string): Promise<MemoryEdge[]> {
    return Promise.resolve(
      Array.from(this.edges.values()).filter(
        (e) => e.source_id === nodeId || e.target_id === nodeId,
      ),
    );
  }

  tombstoneNode(nodeId: string): Promise<void> {
    const node = this.nodes.get(nodeId);
    if (node !== undefined) {
      node.tombstoned = true;
    }
    return Promise.resolve();
  }

  eraseNode(nodeId: string): Promise<void> {
    this.nodes.delete(nodeId);
    // Cascade: remove every edge that references the erased node.
    for (const [edgeId, edge] of this.edges) {
      if (edge.source_id === nodeId || edge.target_id === nodeId) {
        this.edges.delete(edgeId);
      }
    }
    return Promise.resolve();
  }

  pinNode(nodeId: string, pinned: boolean): Promise<void> {
    const node = this.nodes.get(nodeId);
    if (node !== undefined && !node.tombstoned) {
      node.pinned = pinned;
    }
    return Promise.resolve();
  }

  getAllNodes(motebitId: string): Promise<MemoryNode[]> {
    return Promise.resolve(
      Array.from(this.nodes.values()).filter((n) => n.motebit_id === motebitId),
    );
  }

  getAllEdges(motebitId: string): Promise<MemoryEdge[]> {
    const moteNodes = new Set(
      Array.from(this.nodes.values())
        .filter((n) => n.motebit_id === motebitId)
        .map((n) => n.node_id),
    );
    return Promise.resolve(
      Array.from(this.edges.values()).filter(
        (e) => moteNodes.has(e.source_id) || moteNodes.has(e.target_id),
      ),
    );
  }
}

// === Memory Graph Manager ===

/**
 * Formation takes the tier the content was produced at by type
 * (`MemoryCandidate.sensitivity`); this refuses a candidate whose stamp was
 * erased by a cast or arrived malformed. A memory stored without a real
 * tier would be recalled into every later request whatever it derived
 * from — there is no default to fall back to.
 */
export function assertFormationTier(candidate: { sensitivity?: unknown }): void {
  if (!isSensitivityLevel(candidate.sensitivity)) {
    throw new Error(
      `Cannot form memory without a sensitivity stamp (got ${String(candidate.sensitivity)})`,
    );
  }
}

export class MemoryGraph {
  private scoringConfig: ScoringConfig;
  private _retrievalScores: number[] = [];
  private _precisionOverride: Partial<ScoringConfig> | null = null;

  constructor(
    private storage: MemoryStorageAdapter,
    private eventStore: EventStore,
    private motebitId: string,
    scoringConfig?: Partial<ScoringConfig>,
    /**
     * Text embedder for internal re-embedding (the supersede rewrite embeds new
     * content, which callers pass as a string, not a vector). Defaults to the
     * model-backed `embedText`. Injectable — adapter-everywhere — so a test can
     * supply a fast deterministic embedder instead of lazy-loading the ~90MB
     * ONNX model, which otherwise makes `supersedeMemoryByNodeId` a
     * contention-flaky unit test (a 30s+ model load under a starved CI runner).
     */
    private embed: (text: string, sensitivity?: SensitivityLevel) => Promise<number[]> = embedText,
  ) {
    this.scoringConfig = { ...DEFAULT_SCORING_CONFIG, ...scoringConfig };
  }

  /**
   * Apply precision-weighted scoring overrides from the intelligence gradient.
   *
   * When retrievalPrecision is high (agent trusts its model), similarity weight
   * increases — the agent relies on semantic precision for retrieval.
   * When retrievalPrecision is low (agent doubts itself), weights flatten
   * toward equal distribution — the agent diversifies what it retrieves.
   *
   * Pass null to clear the override and return to default weights.
   */
  setPrecisionWeights(retrievalPrecision: number | null): void {
    if (retrievalPrecision === null) {
      this._precisionOverride = null;
      return;
    }
    // Map retrievalPrecision [0.3, 0.9] to weight distribution:
    // High precision: similarity=0.65, confidence=0.25, recency=0.10 (trust semantic match)
    // Low precision:  similarity=0.35, confidence=0.35, recency=0.30 (diversify, weight recency)
    const t = Math.max(0, Math.min(1, retrievalPrecision));
    this._precisionOverride = {
      similarityWeight: 0.35 + t * 0.3, // 0.35 → 0.65
      confidenceWeight: 0.35 - t * 0.1, // 0.35 → 0.25
      recencyWeight: 0.3 - t * 0.2, // 0.30 → 0.10
    };
  }

  /**
   * Get average retrieval similarity score and count since last read, then reset.
   * Used by housekeeping to feed the intelligence gradient.
   */
  getAndResetRetrievalStats(): { avgScore: number; count: number } {
    if (this._retrievalScores.length === 0) return { avgScore: 0, count: 0 };
    const sum = this._retrievalScores.reduce((a, b) => a + b, 0);
    const result = {
      avgScore: sum / this._retrievalScores.length,
      count: this._retrievalScores.length,
    };
    this._retrievalScores = [];
    return result;
  }

  /**
   * Self-state summary — the typed truth the runtime surfaces in the
   * AI's `[Now]` block so it grounds claims about its own memory
   * instead of confabulating them from its architecture description.
   *
   * Reads the store directly (not a maintained counter) because
   * formation happens through plural paths — the consolidation cycle
   * AND the AI's memory-mutation tools — and a derived counter would
   * be the exact "canonical truth invisible, sibling drifts" failure
   * the synchronization-invariants doctrine forbids. The per-call
   * scan is negligible against the LLM round-trip it feeds.
   *
   * Tombstoned nodes are excluded — a deleted memory is not held.
   * `formedThisSession` counts nodes created at/after the runtime's
   * session start (when it woke up); a `0` there is the typed
   * contradiction to "yes, I'm forming memories."
   */
  async getSelfStateSummary(sessionStartedAt: number): Promise<{
    total: number;
    newestAgeMs: number | null;
    formedThisSession: number;
  }> {
    const nodes = (await this.storage.getAllNodes(this.motebitId)).filter((n) => !n.tombstoned);
    const now = Date.now();
    let newestCreatedAt = Number.NEGATIVE_INFINITY;
    let formedThisSession = 0;
    for (const node of nodes) {
      if (node.created_at > newestCreatedAt) newestCreatedAt = node.created_at;
      if (node.created_at >= sessionStartedAt) formedThisSession += 1;
    }
    return {
      total: nodes.length,
      newestAgeMs: nodes.length === 0 ? null : Math.max(0, now - newestCreatedAt),
      formedThisSession,
    };
  }

  /** Default half-lives by memory type. */
  static readonly HALF_LIFE_SEMANTIC = 30 * 24 * 60 * 60 * 1000; // 30 days
  static readonly HALF_LIFE_EPISODIC = 3 * 24 * 60 * 60 * 1000; // 3 days
  /** Maximum half-life — reinforced memories stabilize but never exceed 1 year. */
  static readonly MAX_HALF_LIFE = 365 * 24 * 60 * 60 * 1000; // 365 days

  /**
   * Form a new memory from a candidate.
   * Rejects redacted content (from sync sensitivity redaction) — returns null
   * instead of storing "[REDACTED]" as a memory node.
   */
  async formMemory(
    candidate: AttributedMemoryCandidate,
    embedding: number[],
    halfLife?: number,
    atMs?: number,
  ): Promise<MemoryNode> {
    // Guard: reject redacted content that arrives via sync.
    // The relay redacts sensitive memory_formed events, replacing content with
    // "[REDACTED]". If a consumer naively replays or re-forms from redacted
    // payloads, we must not store placeholder text as a real memory.
    if (
      candidate.content === "[REDACTED]" ||
      (candidate as unknown as Record<string, unknown>).redacted === true
    ) {
      throw new Error("Cannot form memory from redacted content");
    }
    assertFormationTier(candidate);

    const nodeId = crypto.randomUUID();
    // Accept an injected stamp so a supersede can make the new node's `valid_from`
    // EQUAL the superseded node's `valid_until` — the bi-temporal intervals must
    // abut exactly (no gap, no overlap), which two separate `Date.now()` reads
    // across an `await` cannot guarantee. Defaults to the wall clock for the
    // standalone ADD path.
    const now = atMs ?? Date.now();
    const memoryType = candidate.memory_type ?? MemoryType.Semantic;
    const resolvedHalfLife =
      halfLife ??
      (memoryType === MemoryType.Episodic
        ? MemoryGraph.HALF_LIFE_EPISODIC
        : MemoryGraph.HALF_LIFE_SEMANTIC);

    const node: MemoryNode = {
      node_id: nodeId,
      motebit_id: this.motebitId,
      content: candidate.content,
      embedding,
      confidence: candidate.confidence,
      sensitivity: candidate.sensitivity,
      created_at: now,
      last_accessed: now,
      half_life: resolvedHalfLife,
      tombstoned: false,
      pinned: false,
      memory_type: memoryType,
      valid_from: now,
      source: candidate.source,
      source_turn_id: candidate.source_turn_id,
    };

    await this.storage.saveNode(node);

    await this.eventStore.appendWithClock({
      event_id: crypto.randomUUID(),
      motebit_id: this.motebitId,
      timestamp: now,
      event_type: EventType.MemoryFormed,
      payload: {
        node_id: nodeId,
        content: candidate.content,
        sensitivity: candidate.sensitivity,
        // Provenance rides the wire (spec/memory-delta-v1.md §5.1);
        // source_turn_id is local-only and deliberately omitted.
        source: candidate.source,
        valid_from: node.valid_from,
        valid_until: node.valid_until ?? null,
      },
      tombstoned: false,
    });

    return node;
  }

  /**
   * Link two memories with an edge.
   */
  async link(
    sourceId: string,
    targetId: string,
    relationType: RelationType,
    weight: number = 1.0,
    confidence: number = 1.0,
  ): Promise<MemoryEdge> {
    const edge: MemoryEdge = {
      edge_id: crypto.randomUUID(),
      source_id: sourceId,
      target_id: targetId,
      relation_type: relationType,
      weight,
      confidence,
    };

    await this.storage.saveEdge(edge);
    return edge;
  }

  /**
   * Consolidate-aware memory formation.
   * Checks new candidate against existing similar memories and decides:
   * ADD (new fact), UPDATE (supersedes), REINFORCE (confirms), or NOOP (skip).
   */
  async consolidateAndForm(
    candidate: AttributedMemoryCandidate,
    embedding: number[],
    provider: ConsolidationProvider,
    halfLife?: number,
    options?: {
      /**
       * When set, similar memories ABOVE this sensitivity tier are
       * excluded from the provider's classify context. The classify
       * call sends neighbor content to the provider — on a
       * non-sovereign provider that is an egress surface, and the
       * doctrine floor ("medical/financial/secret never reach external
       * AI", CLAUDE.md) applies to neighbors exactly as it applies to
       * the candidates themselves. Callers on a sovereign provider
       * omit the ceiling.
       */
      sensitivityCeiling?: SensitivityLevel;
    },
  ): Promise<{ node: MemoryNode | null; decision: ConsolidationDecision }> {
    assertFormationTier(candidate);
    // Retrieve top-5 similar existing memories
    let similar = await this.recallRelevant(embedding, { limit: 5 });
    if (options?.sensitivityCeiling !== undefined) {
      const maxRank = rankSensitivity(options.sensitivityCeiling);
      similar = similar.filter((n) => rankSensitivity(n.sensitivity) <= maxRank);
    }

    // No similar memories — skip LLM call, fall through to ADD
    if (similar.length === 0) {
      const node = await this.formMemory(candidate, embedding, halfLife);
      return {
        node,
        decision: { action: ConsolidationAction.ADD, reason: "No similar memories found" },
      };
    }

    // Ask provider to classify
    const existing = similar.map((n) => ({
      node_id: n.node_id,
      content: n.content,
      confidence: n.confidence,
    }));
    const decision = await provider.classify(candidate.content, existing);
    const now = Date.now();

    switch (decision.action) {
      case ConsolidationAction.UPDATE: {
        // Set valid_until on old node (preserve history, don't tombstone)
        const oldNode = decision.existingNodeId
          ? await this.storage.getNode(decision.existingNodeId)
          : null;
        if (oldNode) {
          oldNode.valid_until = now;
          await this.storage.saveNode(oldNode);
        }
        // Form new node with valid_from = now — the SAME `now` stamped on the old
        // node's valid_until above, so the intervals abut exactly (no temporal hole).
        const newNode = await this.formMemory(candidate, embedding, halfLife, now);
        // Create Supersedes edge
        if (decision.existingNodeId) {
          await this.link(newNode.node_id, decision.existingNodeId, RT.Supersedes);
        }
        // Log consolidation event — carry the superseded node's valid_until
        // (set to `now` above) so syncing peers close the same interval.
        await this.logConsolidation(decision, newNode.node_id, now);
        return { node: newNode, decision };
      }

      case ConsolidationAction.REINFORCE: {
        // Boost existing node's confidence and stability (half-life).
        // Do NOT create a support node — the existing node already covers this fact.
        // Creating support nodes caused visible duplication in the memory panel.
        const existingNode = decision.existingNodeId
          ? await this.storage.getNode(decision.existingNodeId)
          : null;
        if (existingNode) {
          const priorConfidence = existingNode.confidence;
          existingNode.confidence = Math.min(1.0, existingNode.confidence + 0.1);
          existingNode.half_life = Math.min(
            MemoryGraph.MAX_HALF_LIFE,
            existingNode.half_life * 1.5,
          );
          existingNode.last_accessed = now;
          await this.storage.saveNode(existingNode);
          await this.maybePromote(existingNode, priorConfidence, "reinforced");
        }
        await this.logConsolidation(decision);
        return { node: null, decision };
      }

      case ConsolidationAction.NOOP: {
        // NOOP = "I already know this" — the user confirmed existing knowledge.
        // Compound: boost confidence + half-life (same as REINFORCE) but don't
        // create a support node — the duplicate adds no new information.
        const existingNode = decision.existingNodeId
          ? await this.storage.getNode(decision.existingNodeId)
          : null;
        if (existingNode) {
          const priorConfidence = existingNode.confidence;
          existingNode.confidence = Math.min(1.0, existingNode.confidence + 0.1);
          existingNode.half_life = Math.min(
            MemoryGraph.MAX_HALF_LIFE,
            existingNode.half_life * 1.5,
          );
          existingNode.last_accessed = now;
          await this.storage.saveNode(existingNode);
          await this.maybePromote(existingNode, priorConfidence, "confirmed");
        }
        await this.logConsolidation(decision);
        return { node: null, decision };
      }

      case ConsolidationAction.ADD:
      default: {
        const node = await this.formMemory(candidate, embedding, halfLife);
        await this.logConsolidation(decision, node.node_id);
        return { node, decision };
      }
    }
  }

  private async logConsolidation(
    decision: ConsolidationDecision,
    newNodeId?: string,
    supersededValidUntil?: number,
  ): Promise<void> {
    try {
      await this.eventStore.appendWithClock({
        event_id: crypto.randomUUID(),
        motebit_id: this.motebitId,
        timestamp: Date.now(),
        event_type: EventType.MemoryConsolidated,
        payload: {
          action: decision.action,
          existing_node_id: decision.existingNodeId ?? null,
          new_node_id: newNodeId ?? null,
          reason: decision.reason,
          // Bi-temporal: carry the validity-time the superseded belief
          // ended so a syncing peer sets valid_until on existing_node_id
          // (spec/memory-delta-v1.md §3.5). Only present on supersession.
          ...(supersededValidUntil != null ? { superseded_valid_until: supersededValidUntil } : {}),
        },
        tombstoned: false,
      });
    } catch {
      // Event logging is best-effort
    }
  }

  /**
   * Emit `memory_promoted` (spec/memory-delta-v1.md §5.8) when a
   * confidence update crosses the tentative→absolute threshold. Called
   * from the REINFORCE and NOOP paths with the pre-boost confidence;
   * no-op when the threshold isn't crossed. Best-effort — promotion is
   * advisory signal, not load-bearing state.
   */
  private async maybePromote(
    node: MemoryNode,
    priorConfidence: number,
    reason: string,
  ): Promise<void> {
    if (!shouldPromote(priorConfidence, node.confidence)) return;
    const payload = buildPromotionPayload(node, priorConfidence, node.confidence, reason);
    try {
      await this.eventStore.appendWithClock({
        event_id: crypto.randomUUID(),
        motebit_id: this.motebitId,
        timestamp: Date.now(),
        event_type: EventType.MemoryPromoted,
        payload: { ...payload },
        tombstoned: false,
      });
    } catch {
      // Advisory — a missed promotion event does not corrupt the graph
    }
  }

  // === Semiring-driven memory retrieval ===
  //
  // Five lenses over the same memory graph, each projected through a
  // different semiring in `@motebit/protocol`. Same algorithm, different
  // judgment. Mirrors the agent-network pattern. Pure traversal logic
  // lives in `./retrieval.ts`; these methods own instance-state
  // concerns (precision override, gradient accumulator, Hebbian
  // linking) and wrap the pure calls.

  /**
   * Recall memories relevant to a query embedding. Drop-in replacement
   * for the retired `retrieve()`: weighted filter + semantic rerank +
   * 1-hop edge expansion under `ReliabilitySemiring` (max-×).
   */
  async recallRelevant(
    queryEmbedding: number[],
    options: import("./retrieval.js").RecallRelevantOptions & {
      /** Hebbian co-retrieval: strengthen Related edges between top results. */
      strengthenCoRetrieved?: boolean;
    } = {},
  ): Promise<MemoryNode[]> {
    const { recallRelevantCore } = await import("./retrieval.js");

    // Merge base scoring config with precision override (gradient feedback).
    const baseScoring = this._precisionOverride
      ? { ...this.scoringConfig, ...this._precisionOverride }
      : this.scoringConfig;

    const { nodes, similarityScores } = await recallRelevantCore({
      storage: this.storage,
      motebitId: this.motebitId,
      queryEmbedding,
      baseScoring,
      options,
    });

    // Intelligence gradient feedback — preserved from `retrieve()`.
    for (const sim of similarityScores) this._retrievalScores.push(sim);

    // last_accessed update — recently retrieved memories stay fresh.
    const retrievalTime = Date.now();
    for (const node of nodes) {
      node.last_accessed = retrievalTime;
      await this.storage.saveNode(node);
    }

    // Hebbian co-retrieval — only triggered when caller asks.
    if (options.strengthenCoRetrieved && nodes.length >= 2) {
      await this.linkCoRetrieved(nodes.slice(0, 3));
    }

    return nodes;
  }

  /**
   * Most-confident reasoning chain from a seed memory. Uses
   * `MaxProductLogSemiring` for numerical stability when multiplying
   * many edge confidences. If `targetId` is null, returns the single
   * best outgoing chain. Otherwise returns the chain from seed to
   * target, or null when disconnected.
   */
  async recallConfidentChain(
    seedId: string,
    targetId: string | null,
    options?: import("./retrieval.js").ConfidentChainOptions,
  ): Promise<import("./retrieval.js").ChainResult<number> | null> {
    const { recallConfidentChain } = await import("./retrieval.js");
    return recallConfidentChain(this.storage, this.motebitId, seedId, targetId, options);
  }

  /**
   * Shortest chain (fewest hops) connecting two memories. Min-plus
   * semiring on uniform hop weight — classic Dijkstra. Returns null
   * if disconnected.
   */
  async recallShortestProvenance(
    seedId: string,
    targetId: string,
    options?: { includeInvalid?: boolean },
  ): Promise<import("./retrieval.js").ChainResult<number> | null> {
    const { recallShortestProvenance } = await import("./retrieval.js");
    return recallShortestProvenance(this.storage, this.motebitId, seedId, targetId, options);
  }

  /**
   * Nodes reachable from the seed within `maxDepth` hops. Boolean
   * semiring (∨, ∧) — depth-bounded transitive closure.
   */
  async recallReachable(
    seedId: string,
    options?: import("./retrieval.js").ReachableOptions,
  ): Promise<Set<string>> {
    const { recallReachable } = await import("./retrieval.js");
    return recallReachable(this.storage, this.motebitId, seedId, options);
  }

  /**
   * Memory cluster connected to the seed via the "strongest weakest
   * link." Bottleneck semiring (⊕=max, ⊗=min): every reachable node
   * comes back with its bottleneck edge weight along the best path.
   * Useful for surfacing robust clusters where every relation holds.
   */
  async recallFuzzyCluster(
    seedId: string,
    options?: { minBottleneck?: number },
  ): Promise<Array<{ nodeId: string; bottleneck: number; node: MemoryNode }>> {
    const { recallFuzzyCluster } = await import("./retrieval.js");
    return recallFuzzyCluster(this.storage, this.motebitId, seedId, options);
  }

  /**
   * Hebbian co-retrieval: create or strengthen Related edges between
   * memories that are frequently retrieved together. Neurons that fire
   * together wire together — co-retrieved memories become more connected.
   */
  private async linkCoRetrieved(nodes: MemoryNode[]): Promise<void> {
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i]!;
        const b = nodes[j]!;

        // Check if an edge already exists between this pair
        const edges = await this.storage.getEdges(a.node_id);
        const existing = edges.find(
          (e) =>
            (e.source_id === a.node_id && e.target_id === b.node_id) ||
            (e.source_id === b.node_id && e.target_id === a.node_id),
        );

        if (existing) {
          // Strengthen existing edge — small increment, capped at 1.0
          existing.weight = Math.min(1.0, existing.weight + 0.05);
          await this.storage.saveEdge(existing);
        } else {
          // Create new co-retrieval edge with modest initial weight
          await this.link(a.node_id, b.node_id, RT.Related, 0.2, 0.5);
        }
      }
    }
  }

  /**
   * Read a single memory node by id. Passthrough to the storage adapter;
   * exposed on MemoryGraph so callers (privacy-layer's DeleteManager,
   * panel controllers) consume one product-vocabulary surface rather
   * than reaching past the graph into storage.
   */
  async getNode(nodeId: string): Promise<MemoryNode | null> {
    return this.storage.getNode(nodeId);
  }

  /**
   * Erase a memory — delete the node row and any edges that reference
   * it. Decision 7 of `docs/doctrine/retention-policy.md`:
   * `mutable_pruning` deletion certificates attest that the erase
   * operation ran, so the underlying storage operation is erase, not
   * tombstone. The cert makes no byte-level claim: deleted bytes can
   * remain in SQLite free pages and the WAL, and in backups, replicas
   * and synced copies (doctrine § "What a deletion certificate attests").
   *
   * The `MemoryDeleted` event is appended after erasure as the audit
   * trail. Events are append-only (`append_only_horizon` shape) and
   * survive node erasure by design — the event log records the act of
   * deletion; the node is no longer in the store's tables.
   *
   * Storage-level `tombstoneNode` remains available on the adapter for
   * any future caller that wants soft-delete semantics, but every
   * production path through `MemoryGraph` is erase-by-default.
   */
  async deleteMemory(nodeId: string): Promise<void> {
    await this.storage.eraseNode(nodeId);

    await this.eventStore.appendWithClock({
      event_id: crypto.randomUUID(),
      motebit_id: this.motebitId,
      timestamp: Date.now(),
      event_type: EventType.MemoryDeleted,
      payload: { node_id: nodeId },
      tombstoned: false,
    });
  }

  /**
   * Pin or unpin a memory. No-op if tombstoned.
   */
  async pinMemory(nodeId: string, pinned: boolean): Promise<void> {
    const node = await this.storage.getNode(nodeId);
    if (!node || node.tombstoned) return;

    await this.storage.pinNode(nodeId, pinned);

    await this.eventStore.appendWithClock({
      event_id: crypto.randomUUID(),
      motebit_id: this.motebitId,
      timestamp: Date.now(),
      event_type: EventType.MemoryPinned,
      payload: { node_id: nodeId, pinned },
      tombstoned: false,
    });
  }

  /**
   * Get all pinned, non-tombstoned memories.
   */
  async getPinnedMemories(): Promise<MemoryNode[]> {
    return this.storage.queryNodes({ motebit_id: this.motebitId, pinned: true });
  }

  /**
   * Cheap "does this motebit have any live memory?" probe.
   *
   * Uses a `limit: 1` query against the existing storage contract (no adapter
   * change). On the SQL adapters this pushes `LIMIT 1`; everywhere it returns an
   * empty array immediately for an empty graph. The hot-path turn pipeline uses
   * this to skip embedding the user message + similarity retrieval entirely for
   * a brand-new / anonymous motebit (empty graph) — embedding is the dominant
   * TTFT cost (~450ms remote call) and is pure waste when there's nothing to
   * retrieve against. Returns false on an empty graph.
   */
  async hasAnyMemory(): Promise<boolean> {
    const nodes = await this.storage.queryNodes({
      motebit_id: this.motebitId,
      limit: 1,
      include_tombstoned: false,
    });
    return nodes.length > 0;
  }

  /**
   * Get a single memory node.
   */
  async getMemory(nodeId: string): Promise<MemoryNode | null> {
    const node = await this.storage.getNode(nodeId);
    if (node !== null) {
      node.last_accessed = Date.now();
      await this.storage.saveNode(node);

      await this.eventStore.appendWithClock({
        event_id: crypto.randomUUID(),
        motebit_id: this.motebitId,
        timestamp: Date.now(),
        event_type: EventType.MemoryAccessed,
        payload: { node_id: nodeId },
        tombstoned: false,
      });
    }
    return node;
  }

  /**
   * Export all memories and edges as JSON.
   */
  async exportAll(): Promise<{
    nodes: MemoryNode[];
    edges: MemoryEdge[];
  }> {
    const nodes = await this.storage.getAllNodes(this.motebitId);
    const edges = await this.storage.getAllEdges(this.motebitId);
    return { nodes, edges };
  }

  /**
   * Build the Layer-1 memory index string (spec/memory-delta-v1.md
   * §5.8 + §3) — a compact rolling projection of live memory sorted
   * by index-worthiness. Called once per AI turn by the runtime and
   * folded into the system prompt's dynamic suffix. See
   * `./memory-index.ts` for the pure ranking + rendering logic.
   */
  async getMemoryIndex(options?: Parameters<typeof buildMemoryIndexFn>[2]): Promise<string> {
    const { nodes, edges } = await this.exportAll();
    return buildMemoryIndexFn(nodes, edges, options);
  }

  /**
   * Resolve an 8-char short prefix (surfaced by the memory index's
   * `[xxxxxxxx]` labels) or a full UUID to a single live node id.
   * Used by the `rewrite_memory` tool handler so the agent can
   * supersede entries by the id it reads from the index, not a UUID
   * it has to spell out.
   *
   * Returns:
   *   - `{ kind: "ok", nodeId }` when exactly one live node matches.
   *   - `{ kind: "not_found" }` when no live node matches.
   *   - `{ kind: "ambiguous", matches }` when >1 live nodes match the
   *     prefix — caller can render the candidate list and retry.
   */
  async resolveNodeIdPrefix(
    shortIdOrUuid: string,
  ): Promise<
    | { kind: "ok"; nodeId: string }
    | { kind: "not_found" }
    | { kind: "ambiguous"; matches: string[] }
  > {
    const needle = shortIdOrUuid.trim().toLowerCase();
    if (needle.length === 0) return { kind: "not_found" };

    const allNodes = await this.storage.getAllNodes(this.motebitId);
    const live = allNodes.filter((n) => !n.tombstoned);

    // Exact match first — if the agent passes a full UUID, return it.
    const exact = live.find((n) => n.node_id.toLowerCase() === needle);
    if (exact) return { kind: "ok", nodeId: exact.node_id };

    const prefixed = live.filter((n) => n.node_id.toLowerCase().startsWith(needle));
    if (prefixed.length === 0) return { kind: "not_found" };
    if (prefixed.length === 1) return { kind: "ok", nodeId: prefixed[0]!.node_id };
    return { kind: "ambiguous", matches: prefixed.map((n) => n.node_id) };
  }

  /**
   * Supersede a memory node directly — the `rewrite_memory` tool
   * path. Unlike `consolidateAndForm`, this bypasses the
   * consolidation LLM classifier because the agent has already
   * decided the rewrite is correct. Preserves the original
   * `memory_formed` event (append-only; §3.1) — the old node is
   * INVALIDATED (`valid_until` set to now) but kept LIVE, a fresh node
   * carries the new content, a Supersedes edge links them, and a
   * `memory_consolidated` event with `action: "supersede"` is emitted
   * for the sync layer.
   *
   * Invalidation-with-provenance, never destruction: the superseded
   * node is NOT tombstoned, so as-of-`T` recall can still reconstruct
   * what was believed inside `[valid_from, valid_until)` (doctrine
   * `memory-architecture.md` invariant #2 — "history is preserved").
   * This makes the one supersede mechanism identical to the
   * consolidation `UPDATE` path, and matches what syncing peers apply
   * (they close the interval via `superseded_valid_until`, they do not
   * tombstone) — so a tool-superseded node no longer ends up tombstoned
   * locally yet live on every peer.
   *
   * Provenance is the REWRITE's, never the superseded node's (#880). The
   * replacement content is authored by whoever called this — on the
   * `rewrite_memory` tool path, the agent — so it is stamped with the
   * `source` the forming code path declares, defaulting to
   * `agent_inferred`. Inheriting the old node's tier let a rewrite launder
   * new content into `user_stated`: a peer (or an injected page) that
   * reached the tool could replace a user's statement and have it keep
   * rendering `[from:user]` (docs/doctrine/memory-provenance.md — source
   * is assigned by the forming path, never carried over). A caller that
   * acts for another principal passes `"peer_agent"`.
   *
   * Returns the new node id. Throws when `oldNodeId` is unknown, already
   * superseded (`valid_until` set), or tombstoned (deleted) — the tool
   * handler turns that into a user-surface error.
   */
  async supersedeMemoryByNodeId(
    oldNodeId: string,
    newContent: string,
    reason: string,
    source: AttributedMemoryCandidate["source"] = "agent_inferred",
  ): Promise<string> {
    const oldNode = await this.storage.getNode(oldNodeId);
    if (!oldNode) throw new Error(`No memory node with id ${oldNodeId}`);
    if (oldNode.tombstoned) throw new Error(`Memory ${oldNodeId} is already tombstoned`);
    // Guard against re-superseding an already-superseded belief — that would
    // re-close an already-closed interval and orphan the intermediate node.
    // (The tombstone flag used to cover this incidentally; now that supersession
    // keeps the node live, guard on the interval directly.)
    if (oldNode.valid_until != null) throw new Error(`Memory ${oldNodeId} is already superseded`);

    // Embed the new content so retrieval works against the replacement
    // immediately. Sensitivity + memory_type inherit from the old node —
    // the rewrite is a correction, not a re-classification (and inheriting
    // sensitivity can only keep it at or above the old floor). Provenance
    // does NOT inherit: see the doc comment. Uses the injected embedder
    // (defaults to the model-backed `embedText`).
    const embedding = await this.embed(newContent, oldNode.sensitivity);

    // Stamp once, BEFORE forming the new node, so the new node's `valid_from`
    // equals the old node's `valid_until` exactly — intervals abut with no
    // overlap (two beliefs valid at once) and no gap.
    const now = Date.now();
    const newNode = await this.formMemory(
      {
        content: newContent,
        confidence: oldNode.confidence,
        sensitivity: oldNode.sensitivity,
        memory_type: oldNode.memory_type,
        // The rewrite's author, declared by the forming path — never the
        // superseded node's tier (#880). No `source_turn_id`: the old
        // node's turn did not form this content.
        source,
      },
      embedding,
      oldNode.half_life,
      now,
    );

    // Invalidate the old belief WITHOUT tombstoning it: `valid_until` alone
    // removes it from current recall (every lens filters `valid_until > now`),
    // while keeping the node live so as-of recall inside its interval — and the
    // Supersedes edge below — can still reach it. Tombstoning here (the prior
    // bug) made it invisible to `queryNodes` and so silently unreconstructable.
    oldNode.valid_until = now;
    await this.storage.saveNode(oldNode);

    await this.link(newNode.node_id, oldNodeId, RT.Supersedes);

    try {
      await this.eventStore.appendWithClock({
        event_id: crypto.randomUUID(),
        motebit_id: this.motebitId,
        timestamp: now,
        event_type: EventType.MemoryConsolidated,
        payload: {
          action: "supersede",
          existing_node_id: oldNodeId,
          new_node_id: newNode.node_id,
          reason,
        },
        tombstoned: false,
      });
    } catch {
      // Event logging is best-effort; the node mutations above are authoritative.
    }

    return newNode.node_id;
  }
}
