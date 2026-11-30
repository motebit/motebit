/**
 * Deleted-memory redaction — the shared rule every `EventStoreAdapter`
 * applies when a memory node is deleted.
 *
 * A signed `mutable_pruning` deletion certificate (privacy-layer
 * `DeleteManager.deleteMemory`) attests that the node's content is gone.
 * The node row is erased, but the event log also carries that content:
 * `memory_formed.content`, and `memory_consolidated.reason` (decider-authored
 * free text that MAY quote the nodes it names). These helpers decide what
 * is redacted and how, so the in-memory, SQLite, IndexedDB, Tauri and Expo
 * adapters (and the relay, which runs the SQLite adapter) store one shape.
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
const DELETE_REQUESTED: string = EventType.DeleteRequested;

/** The sentinel a redacted free-text field carries. */
export const REDACTED_SENTINEL = "[REDACTED]";

/**
 * Event types whose payload carries a memory node's content (or free text
 * derived from it). Every other memory event (`memory_deleted`,
 * `memory_pinned`, `memory_accessed`, `memory_promoted`) carries ids,
 * numbers or a fixed reason word only.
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
  return ids.filter((id): id is string => typeof id === "string" && id !== "");
}

/** The node a `delete_requested` event deletes, or `null` when it is not a memory deletion. */
export function deletedMemoryNodeId(eventType: string, payload: unknown): string | null {
  if (eventType !== DELETE_REQUESTED) return null;
  if (payload === null || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  if (p.target_type !== "memory") return null;
  return typeof p.target_id === "string" && p.target_id !== "" ? p.target_id : null;
}

/**
 * The payload to STORE for an incoming event: redacted for every carried
 * node `isDeleted` names, else the payload as given. Every adapter's write
 * path calls it (the tombstone check), so an event carrying a deleted
 * node's content — a sync pull, a re-pull of a compacted row, a late
 * consolidation log — is stored redacted: a deleted memory's content never
 * re-enters the log after its `delete_requested` record.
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

/**
 * The SQL fragment and parameters a SQLite adapter uses to find a memory
 * `delete_requested` record for a node: a LIKE prefilter on the serialized
 * id (driver-agnostic, no JSON1); the caller confirms each candidate row
 * with `deletedMemoryNodeId`.
 */
export const DELETE_RECORD_SQL =
  "SELECT event_type, payload FROM events WHERE motebit_id = ? AND event_type = 'delete_requested' AND payload LIKE '%' || ? || '%'";

/** Candidate rows for `redactMemoryContent` in a SQLite adapter (same prefilter rule). */
export const CONTENT_EVENTS_SQL =
  "SELECT event_id, event_type, payload FROM events WHERE motebit_id = ? AND event_type IN ('memory_formed', 'memory_consolidated') AND payload LIKE '%' || ? || '%'";

/** True when a stored `delete_requested` row (serialized payload) deletes `nodeId`. */
export function rowDeletesNode(
  row: { event_type: string; payload: string },
  nodeId: string,
): boolean {
  try {
    return deletedMemoryNodeId(row.event_type, JSON.parse(row.payload)) === nodeId;
  } catch {
    return false;
  }
}
