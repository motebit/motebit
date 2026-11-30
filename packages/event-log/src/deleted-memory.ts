/**
 * Deleted-memory redaction — the shared rule every `EventStoreAdapter`
 * applies when a memory node is deleted.
 *
 * A signed `mutable_pruning` deletion certificate (privacy-layer
 * `DeleteManager.deleteMemory`) is issued after the node's content is
 * LOGICALLY redacted from the event log: no event the store returns carries
 * it. Physical erasure is not claimed — a SQLite file can keep the old bytes
 * in freed pages and in `-wal` copies (`secure_delete` is off), and an
 * IndexedDB backing store can too. Secure erasure is a separate design.
 *
 * Scope: the two event types that carry a NAMED node's content —
 * `memory_formed.content`, and `memory_consolidated.reason` (decider-authored
 * free text that MAY quote the nodes it names). See
 * `MEMORY_CONTENT_EVENT_TYPES` for the event types that can carry the same
 * text without naming the node, which this rule does not reach.
 *
 * Every local adapter (in-memory, SQLite, IndexedDB, Tauri, Expo) keeps a
 * durable TOMBSTONE SET of deleted node ids per motebit, keyed
 * (motebit_id, node_id): written by `redactMemoryContent`, never removed by
 * `compact` or horizon truncation. Its `append` / `appendWithClock` path is
 * an indexed lookup in that set, so an event carrying a deleted node's
 * content (a sync pull, a re-pull after compaction, a late consolidation
 * log) is stored redacted.
 *
 * The relay runs the SQLite adapter, so its deletion propagation RECORDS
 * tombstones too, but it does NOT apply them to pushed events: the relay's
 * sync push doors write through `appendBoundEvent`
 * (services/relay/src/identity-binding.ts), which bypasses this write path,
 * so a re-push of a deleted node's `memory_formed` is stored as pushed.
 * Open.
 *
 * Redaction keeps the event envelope (event_id, version_clock, timestamp)
 * and every id, so the audit trail and sync cursors are undisturbed.
 * Encrypted payloads (`_encrypted: true`) are opaque — skipped by design;
 * the client-side key lifecycle is the erasure mechanism for ciphertext.
 */

import { EventType } from "@motebit/protocol";

// Compared as plain strings: stored rows carry `event_type` as text.
const FORMED: string = EventType.MemoryFormed;
const CONSOLIDATED: string = EventType.MemoryConsolidated;

/** The sentinel a redacted free-text field carries. */
export const REDACTED_SENTINEL = "[REDACTED]";

/**
 * Event types whose payload carries a NAMED memory node's content (or free
 * text derived from it), and so are redacted when that node is deleted.
 * Every other memory event (`memory_deleted`, `memory_pinned`,
 * `memory_accessed`, `memory_promoted`) carries ids, numbers or a fixed
 * reason word only.
 *
 * OPEN (not reached by this rule): events that can carry a deleted memory's
 * text WITHOUT naming its node — `tool_used.result_summary` (e.g. a recall
 * result), `memory_audit.turn_message` (and `missed_patterns`), and
 * `reflection_completed` (insights / self-assessment). No node_id ties them
 * to a deletion; redacting them needs a different design.
 */
export const MEMORY_CONTENT_EVENT_TYPES: readonly string[] = Object.freeze([
  EventType.MemoryFormed,
  EventType.MemoryConsolidated,
]);

/**
 * The redacted payload for an event that carries `nodeId`'s content, or
 * `null` when it carries none of it (another node, another event type,
 * ciphertext, or already redacted for deletion).
 *
 * Shapes match the relay's: `memory_formed` → `content: "[REDACTED]"`,
 * `redacted: true`, `redacted_reason: "deleted"` (the deletion tombstone,
 * `MemoryFormedPayload.redacted_reason`); `memory_consolidated` →
 * `reason: "[REDACTED]"`, `redacted: true` (the relay's
 * `redactMemoryConsolidatedPayload`).
 */
export function redactPayloadForDeletedNode(
  eventType: string,
  payload: unknown,
  nodeId: string,
): Record<string, unknown> | null {
  if (payload === null || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  if (p._encrypted === true) return null;
  if (eventType === FORMED) {
    if (p.node_id !== nodeId) return null;
    if (p.content === REDACTED_SENTINEL && p.redacted_reason === "deleted") return null;
    return { ...p, content: REDACTED_SENTINEL, redacted: true, redacted_reason: "deleted" };
  }
  if (eventType === CONSOLIDATED) {
    if (p.existing_node_id !== nodeId && p.new_node_id !== nodeId) return null;
    if (!("reason" in p) || p.reason === REDACTED_SENTINEL) return null;
    return { ...p, reason: REDACTED_SENTINEL, redacted: true };
  }
  return null;
}

/** The memory node ids whose content an event carries (see `MEMORY_CONTENT_EVENT_TYPES`). */
export function memoryNodeIdsCarried(eventType: string, payload: unknown): string[] {
  if (payload === null || typeof payload !== "object") return [];
  const p = payload as Record<string, unknown>;
  if (p._encrypted === true) return [];
  const ids: unknown[] =
    eventType === FORMED
      ? [p.node_id]
      : eventType === CONSOLIDATED
        ? [p.existing_node_id, p.new_node_id]
        : [];
  return [...new Set(ids.filter((id): id is string => typeof id === "string" && id !== ""))];
}

/**
 * The payload to STORE for an incoming event: redacted for every carried
 * node `isDeleted` names (the tombstone-set lookup), else the payload as
 * given.
 */
export function payloadForStorageSync(
  eventType: string,
  payload: unknown,
  isDeleted: (nodeId: string) => boolean,
): unknown {
  let out: unknown = payload;
  for (const nodeId of memoryNodeIdsCarried(eventType, payload)) {
    if (!isDeleted(nodeId)) continue;
    out = redactPayloadForDeletedNode(eventType, out, nodeId) ?? out;
  }
  return out;
}

// === SQLite (persistence, Tauri, Expo) ===

/** The tombstone set's table. Rows are never removed by compaction or horizon truncation. */
export const DELETED_MEMORY_NODES_DDL = `CREATE TABLE IF NOT EXISTS deleted_memory_nodes (
  motebit_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  PRIMARY KEY (motebit_id, node_id)
)`;

/** Record `(motebit_id, node_id)` in the tombstone set (idempotent). */
export const DELETED_NODE_INSERT_SQL =
  "INSERT OR IGNORE INTO deleted_memory_nodes (motebit_id, node_id) VALUES (?, ?)";

/**
 * Candidate rows for `redactMemoryContent` in a SQLite adapter: a LIKE
 * prefilter on the serialized node id (driver-agnostic, no JSON1);
 * `redactPayloadForDeletedNode` is the authority on each row.
 */
export const CONTENT_EVENTS_SQL =
  "SELECT event_id, event_type, payload FROM events WHERE motebit_id = ? AND event_type IN ('memory_formed', 'memory_consolidated') AND payload LIKE '%' || ? || '%'";

/**
 * The SQL value expression (and its parameters) for an event's stored
 * `payload` column, deciding redaction INSIDE the INSERT: one `CASE` over
 * indexed `EXISTS` lookups in `deleted_memory_nodes`. The check and the
 * write are one statement, so they are atomic — no delete can land between
 * them. An event that carries no named node is the plain `?`.
 *
 * Cases run largest carried-and-deleted set first, so the first match is
 * exactly the set of carried nodes that are deleted.
 */
export function storedPayloadSql(entry: {
  motebit_id: string;
  event_type: string;
  payload: unknown;
}): { expr: string; params: unknown[] } {
  const ids = memoryNodeIdsCarried(entry.event_type, entry.payload);
  const plain = JSON.stringify(entry.payload);
  if (ids.length === 0) return { expr: "?", params: [plain] };
  const subsets: string[][] = [];
  for (let mask = (1 << ids.length) - 1; mask > 0; mask--) {
    subsets.push(ids.filter((_, i) => (mask & (1 << i)) !== 0));
  }
  subsets.sort((a, b) => b.length - a.length);
  const params: unknown[] = [];
  const whens = subsets.map((subset) => {
    const cond = subset
      .map(() => "EXISTS (SELECT 1 FROM deleted_memory_nodes WHERE motebit_id = ? AND node_id = ?)")
      .join(" AND ");
    for (const id of subset) params.push(entry.motebit_id, id);
    const redacted = payloadForStorageSync(entry.event_type, entry.payload, (id) =>
      subset.includes(id),
    );
    params.push(JSON.stringify(redacted));
    return `WHEN ${cond} THEN ?`;
  });
  params.push(plain);
  return { expr: `(CASE ${whens.join(" ")} ELSE ? END)`, params };
}
