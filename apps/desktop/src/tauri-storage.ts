import type {
  EventLogEntry,
  EventType,
  MemoryNode,
  MemoryEdge,
  MotebitIdentity,
  AuditRecord,
  SensitivityLevel,
  RelationType,
  Plan,
  PlanStep,
  AgentTrustRecord,
  AgentServiceListing,
  BudgetAllocation,
  SettlementRecord,
  StoredCredential,
  CapabilityPrice,
  ServiceListingStoreAdapter,
  BudgetAllocationStoreAdapter,
  SettlementStoreAdapter,
  LatencyStatsStoreAdapter,
  CredentialStoreAdapter,
  ApprovalStoreAdapter,
} from "@motebit/sdk";
import {
  PlanStatus,
  StepStatus,
  AgentTrustLevel,
  isMemorySource,
  isSensitivityLevel,
  asMotebitId,
  asGoalId,
  asAllocationId,
  asSettlementId,
  asListingId,
} from "@motebit/sdk";
import type { PlanStoreAdapter } from "@motebit/planner";
import type { EventStoreAdapter, EventFilter } from "@motebit/event-log";
import {
  CONTENT_EVENTS_SQL,
  DELETED_MEMORY_NODES_DDL,
  DELETED_NODE_INSERT_SQL,
  redactPayloadForDeletedNode,
  storedPayloadSql,
} from "@motebit/event-log";
import type { MemoryStorageAdapter, MemoryQuery } from "@motebit/memory-graph";
import { computeDecayedConfidence } from "@motebit/memory-graph";
import type { IdentityStorage, DeviceRegistration } from "@motebit/core-identity";
import type { AuditLogAdapter } from "@motebit/privacy-layer";
import type {
  StateSnapshotAdapter,
  ConversationStoreAdapter,
  GradientStoreAdapter,
  GradientSnapshot,
  AgentTrustStoreAdapter,
} from "@motebit/runtime";

// === IPC Helpers ===

export type InvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

async function dbQuery<T>(invoke: InvokeFn, sql: string, params: unknown[] = []): Promise<T[]> {
  return invoke<T[]>("db_query", { sql, params });
}

async function dbExecute(invoke: InvokeFn, sql: string, params: unknown[] = []): Promise<number> {
  return invoke<number>("db_execute", { sql, params });
}

/**
 * Re-key the four memory-shaped SQLite tables from `oldMotebitId`
 * to `newMotebitId`. Sibling of `migrateMotebitId` in
 * `@motebit/browser-persistence` — same four tables, same doctrinal
 * split (signed-trail tables `events` / `audit_log` /
 * `issued_credentials` are intentionally NOT re-keyed). See the
 * file doc on `packages/browser-persistence/src/migrate-motebit-id.ts`
 * for the doctrinal split + the agent_trust composite-PK note.
 *
 * SQLite handles composite-key UPDATEs in place — no DELETE +
 * INSERT needed (the IDB sibling needs the cursor delete+put dance
 * because IDB primary keys aren't mutable in-place). Returns the
 * per-table re-keyed-row counts so the caller can log.
 *
 * Exported because `IdentityManager.restoreIdentity` calls it from
 * a different module and the helper has no instance state.
 */
export async function migrateMotebitIdSql(
  invoke: InvokeFn,
  oldMotebitId: string,
  newMotebitId: string,
): Promise<{ table: string; rekeyed: number }[]> {
  if (oldMotebitId === newMotebitId) return [];
  const tables = ["conversations", "memory_nodes", "plans", "agent_trust"] as const;
  const results: { table: string; rekeyed: number }[] = [];
  for (const table of tables) {
    const rekeyed = await dbExecute(
      invoke,
      `UPDATE ${table} SET motebit_id = ? WHERE motebit_id = ?`,
      [newMotebitId, oldMotebitId],
    );
    results.push({ table, rekeyed });
  }
  return results;
}

// === TauriEventStore ===

interface EventRow {
  event_id: string;
  motebit_id: string;
  device_id: string | null;
  event_type: string;
  payload: string;
  version_clock: number;
  timestamp: number;
  tombstoned: number;
}

function rowToEvent(row: EventRow): EventLogEntry {
  const entry: EventLogEntry = {
    event_id: row.event_id,
    motebit_id: row.motebit_id,
    event_type: row.event_type as EventType,
    payload: JSON.parse(row.payload) as Record<string, unknown>,
    version_clock: row.version_clock,
    timestamp: row.timestamp,
    tombstoned: row.tombstoned === 1,
  };
  if (row.device_id !== null) {
    entry.device_id = row.device_id;
  }
  return entry;
}

/** Undecryptable-event rows kept per sync cursor key (#868; spec memory-delta §3.6). */
export const SKIPPED_SYNC_EVENTS_KEPT = 1000;

export class TauriEventStore implements EventStoreAdapter {
  /**
   * The tombstone table, ensured at construction (idempotent CREATE TABLE IF
   * NOT EXISTS; its composite PRIMARY KEY is the lookup index) and awaited
   * before its first use. The desktop migration v11 creates it too, but the
   * desktop shares `~/.motebit/motebit.db` with the CLI, whose persistence
   * ladder sets a higher `user_version` (55+) — a desktop booting on that
   * file skips its own v11, so the migration alone cannot be relied on.
   *
   * A failed ensure (e.g. SQLITE_BUSY on the shared file) is never cached:
   * the use that sees it fails, and the next use tries again.
   */
  private tombstoneTable: Promise<unknown> | null = null;

  constructor(private invoke: InvokeFn) {
    // Started now; a failure surfaces at first use, never as an unhandled rejection.
    this.ensureTombstoneTable().catch(() => undefined);
  }

  private ensureTombstoneTable(): Promise<unknown> {
    if (this.tombstoneTable === null) {
      const attempt = dbExecute(this.invoke, DELETED_MEMORY_NODES_DDL, []);
      this.tombstoneTable = attempt;
      attempt.catch(() => {
        if (this.tombstoneTable === attempt) this.tombstoneTable = null;
      });
    }
    return this.tombstoneTable;
  }

  async redactMemoryContent(motebitId: string, nodeId: string): Promise<number> {
    await this.ensureTombstoneTable();
    // Deletion redaction: record the node in the tombstone set FIRST, then
    // erase the content it left in this log (memory_formed.content,
    // memory_consolidated.reason), keeping the envelope, ids and
    // version_clock. Every event INSERT decides its payload against the
    // tombstone set inside one statement (storedPayloadSql), so an append
    // racing this delete is either already in the table when the SELECT
    // below runs, or is written redacted. LIKE prefilter; the JS rule
    // decides. Logical redaction only — physical erasure not claimed.
    await dbExecute(this.invoke, DELETED_NODE_INSERT_SQL, [motebitId, nodeId]);
    const rows = await dbQuery<{ event_id: string; event_type: string; payload: string }>(
      this.invoke,
      CONTENT_EVENTS_SQL,
      [motebitId, nodeId],
    );
    let changed = 0;
    for (const row of rows) {
      let payload: unknown;
      try {
        payload = JSON.parse(row.payload);
      } catch {
        continue;
      }
      const redacted = redactPayloadForDeletedNode(row.event_type, payload, nodeId);
      if (redacted === null) continue;
      await dbExecute(
        this.invoke,
        "UPDATE events SET payload = ? WHERE event_id = ? AND motebit_id = ?",
        [JSON.stringify(redacted), row.event_id, motebitId],
      );
      changed++;
    }
    return changed;
  }

  async append(entry: EventLogEntry): Promise<void> {
    // One IPC, one statement: the tombstone lookup (indexed EXISTS in
    // deleted_memory_nodes) and the write are atomic, so no delete can land
    // between a check and the INSERT (deleted-memory.ts in @motebit/event-log).
    const payload = storedPayloadSql(entry);
    if (payload.expr !== "?") await this.ensureTombstoneTable();
    await dbExecute(
      this.invoke,
      `INSERT OR IGNORE INTO events (event_id, motebit_id, device_id, event_type, payload, version_clock, timestamp, tombstoned)
       VALUES (?, ?, ?, ?, ${payload.expr}, ?, ?, ?)`,
      [
        entry.event_id,
        entry.motebit_id,
        entry.device_id ?? null,
        entry.event_type,
        ...payload.params,
        entry.version_clock,
        entry.timestamp,
        entry.tombstoned ? 1 : 0,
      ],
    );
  }

  async appendWithClock(entry: Omit<EventLogEntry, "version_clock">): Promise<number> {
    // Atomic clock assignment (#964), mirroring SqliteEventStore: the clock is
    // COALESCE(MAX(version_clock), 0) + 1 computed INSIDE the one INSERT (one
    // IPC, one statement, which holds SQLite's write lock from its start), so
    // no concurrent append or sync can land between reading the max and the
    // write. Without this, EventStore.appendWithClock falls back to a
    // separate read-max then append, and an event appended while a sync moves
    // the push cursor can land at or below that cursor and is never pushed.
    // The payload is decided in the same statement (see append).
    const payload = storedPayloadSql(entry);
    if (payload.expr !== "?") await this.ensureTombstoneTable();
    await dbExecute(
      this.invoke,
      `INSERT OR IGNORE INTO events (event_id, motebit_id, device_id, event_type, payload, version_clock, timestamp, tombstoned)
       VALUES (?, ?, ?, ?, ${payload.expr}, (SELECT COALESCE(MAX(version_clock), 0) + 1 FROM events WHERE motebit_id = ?), ?, ?)`,
      [
        entry.event_id,
        entry.motebit_id,
        entry.device_id ?? null,
        entry.event_type,
        ...payload.params,
        entry.motebit_id, // for the subquery WHERE clause
        entry.timestamp,
        entry.tombstoned ? 1 : 0,
      ],
    );
    // The assigned clock: the row just inserted, or the existing one if deduped.
    const rows = await dbQuery<{ version_clock: number }>(
      this.invoke,
      "SELECT version_clock FROM events WHERE event_id = ?",
      [entry.event_id],
    );
    return rows[0]?.version_clock ?? 0;
  }

  async query(filter: EventFilter): Promise<EventLogEntry[]> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filter.motebit_id !== undefined) {
      conditions.push("motebit_id = ?");
      params.push(filter.motebit_id);
    }
    if (filter.event_types !== undefined && filter.event_types.length > 0) {
      const placeholders = filter.event_types.map(() => "?").join(", ");
      conditions.push(`event_type IN (${placeholders})`);
      params.push(...filter.event_types);
    }
    if (filter.after_timestamp !== undefined) {
      conditions.push("timestamp > ?");
      params.push(filter.after_timestamp);
    }
    if (filter.before_timestamp !== undefined) {
      conditions.push("timestamp < ?");
      params.push(filter.before_timestamp);
    }
    if (filter.after_version_clock !== undefined) {
      conditions.push("version_clock > ?");
      params.push(filter.after_version_clock);
    }

    let sql = "SELECT * FROM events";
    if (conditions.length > 0) {
      sql += " WHERE " + conditions.join(" AND ");
    }
    sql += " ORDER BY version_clock ASC";
    if (filter.limit !== undefined) {
      sql += " LIMIT ?";
      params.push(filter.limit);
    }

    const rows = await dbQuery<EventRow>(this.invoke, sql, params);
    return rows.map(rowToEvent);
  }

  async getLatestClock(motebitId: string): Promise<number> {
    const rows = await dbQuery<{ max_clock: number | null }>(
      this.invoke,
      "SELECT MAX(version_clock) as max_clock FROM events WHERE motebit_id = ?",
      [motebitId],
    );
    return rows[0]?.max_clock ?? 0;
  }

  /** The event-sync pull cursor (#868; desktop migration v8) — a `SyncSeqCursorStore`. */
  async getSyncSeqCursor(key: string): Promise<number | null> {
    const rows = await dbQuery<{ seq: number }>(
      this.invoke,
      "SELECT seq FROM sync_seq_cursors WHERE cursor_key = ?",
      [key],
    );
    return rows[0]?.seq ?? null;
  }

  /** Record a pulled event the sync stream moved past without applying (#868, desktop v8). */
  async recordSkippedSyncEvent(
    key: string,
    skipped: { event_id: string; seq: number | null; reason: string; detail?: string },
  ): Promise<void> {
    // Row once per event_id; then the running total and the prune to the
    // newest SKIPPED_SYNC_EVENTS_KEPT rows for this key (each statement is
    // atomic over IPC; the prune is idempotent, so a crash between them
    // leaves at most a few extra rows until the next skip).
    const inserted = await dbExecute(
      this.invoke,
      `INSERT OR IGNORE INTO sync_skipped_events (cursor_key, event_id, seq, reason, detail, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [key, skipped.event_id, skipped.seq, skipped.reason, skipped.detail ?? null, Date.now()],
    );
    if (inserted === 0) return;
    await dbExecute(
      this.invoke,
      `INSERT INTO sync_skipped_totals (cursor_key, total) VALUES (?, 1)
       ON CONFLICT (cursor_key) DO UPDATE SET total = total + 1`,
      [key],
    );
    await dbExecute(
      this.invoke,
      `DELETE FROM sync_skipped_events WHERE cursor_key = ? AND rowid NOT IN (
         SELECT rowid FROM sync_skipped_events WHERE cursor_key = ? ORDER BY rowid DESC LIMIT ?
       )`,
      [key, key, SKIPPED_SYNC_EVENTS_KEPT],
    );
  }

  /** Every undecryptable skip recorded for `key`, including rows since pruned (#868). */
  async countSkippedSyncEvents(key: string): Promise<number> {
    const rows = await dbQuery<{ total: number }>(
      this.invoke,
      "SELECT total FROM sync_skipped_totals WHERE cursor_key = ?",
      [key],
    );
    return rows[0]?.total ?? 0;
  }

  /** Which of `eventIds` this store holds — primary-key lookups, never a log scan (#868). */
  async getHeldEventIds(eventIds: readonly string[]): Promise<Set<string>> {
    const held = new Set<string>();
    for (let i = 0; i < eventIds.length; i += 500) {
      const chunk = eventIds.slice(i, i + 500);
      const rows = await dbQuery<{ event_id: string }>(
        this.invoke,
        `SELECT event_id FROM events WHERE event_id IN (${chunk.map(() => "?").join(", ")})`,
        [...chunk],
      );
      for (const r of rows) held.add(r.event_id);
    }
    return held;
  }

  /** Cursor keys starting with `prefix` (#962: compaction reads every relay stream's push cursor). */
  async listSyncSeqCursorKeys(prefix: string): Promise<string[]> {
    const rows = await dbQuery<{ cursor_key: string }>(
      this.invoke,
      "SELECT cursor_key FROM sync_seq_cursors WHERE substr(cursor_key, 1, length(?)) = ?",
      [prefix, prefix],
    );
    return rows.map((r) => r.cursor_key);
  }

  async setSyncSeqCursor(key: string, seq: number): Promise<void> {
    await dbExecute(
      this.invoke,
      `INSERT INTO sync_seq_cursors (cursor_key, seq, updated_at) VALUES (?, ?, ?)
       ON CONFLICT (cursor_key) DO UPDATE SET seq = excluded.seq, updated_at = excluded.updated_at`,
      [key, seq, Date.now()],
    );
  }

  async tombstone(eventId: string, motebitId: string): Promise<void> {
    await dbExecute(
      this.invoke,
      "UPDATE events SET tombstoned = 1 WHERE event_id = ? AND motebit_id = ?",
      [eventId, motebitId],
    );
  }

  async compact(motebitId: string, beforeClock: number): Promise<number> {
    return dbExecute(
      this.invoke,
      "DELETE FROM events WHERE motebit_id = ? AND version_clock <= ?",
      [motebitId, beforeClock],
    );
  }

  async truncateBeforeHorizon(motebitId: string, horizonTs: number): Promise<number> {
    // `append_only_horizon` whole-prefix truncation. Strict less-than
    // per the cert's "entries BEFORE horizon" claim.
    return dbExecute(this.invoke, "DELETE FROM events WHERE motebit_id = ? AND timestamp < ?", [
      motebitId,
      horizonTs,
    ]);
  }

  async countEvents(motebitId: string): Promise<number> {
    const rows = await dbQuery<{ cnt: number }>(
      this.invoke,
      "SELECT COUNT(*) as cnt FROM events WHERE motebit_id = ?",
      [motebitId],
    );
    return rows[0]?.cnt ?? 0;
  }
}

// === TauriMemoryStorage ===

interface NodeRow {
  node_id: string;
  motebit_id: string;
  content: string;
  embedding: string;
  confidence: number;
  sensitivity: string;
  created_at: number;
  last_accessed: number;
  half_life: number;
  tombstoned: number;
  pinned: number;
  memory_type: string | null;
  valid_from: number | null;
  valid_until: number | null;
  source: string | null;
  source_turn_id: string | null;
}

function rowToNode(row: NodeRow): MemoryNode {
  return {
    node_id: row.node_id,
    motebit_id: row.motebit_id,
    content: row.content,
    embedding: JSON.parse(row.embedding) as number[],
    confidence: row.confidence,
    sensitivity: row.sensitivity as SensitivityLevel,
    created_at: row.created_at,
    last_accessed: row.last_accessed,
    half_life: row.half_life,
    tombstoned: row.tombstoned === 1,
    pinned: row.pinned === 1,
    memory_type: (row.memory_type as MemoryNode["memory_type"]) ?? undefined,
    valid_from: row.valid_from ?? undefined,
    valid_until: row.valid_until,
    // Provenance maps through the guard — NULL/garbage → undefined,
    // never a fabricated trusted tier (docs/doctrine/memory-provenance.md).
    source: isMemorySource(row.source) ? row.source : undefined,
    source_turn_id: row.source_turn_id ?? undefined,
  };
}

interface EdgeRow {
  edge_id: string;
  source_id: string;
  target_id: string;
  relation_type: string;
  weight: number;
  confidence: number;
}

function rowToEdge(row: EdgeRow): MemoryEdge {
  return {
    edge_id: row.edge_id,
    source_id: row.source_id,
    target_id: row.target_id,
    relation_type: row.relation_type as RelationType,
    weight: row.weight,
    confidence: row.confidence,
  };
}

export class TauriMemoryStorage implements MemoryStorageAdapter {
  constructor(private invoke: InvokeFn) {}

  async saveNode(node: MemoryNode): Promise<void> {
    await dbExecute(
      this.invoke,
      `INSERT OR REPLACE INTO memory_nodes
       (node_id, motebit_id, content, embedding, confidence, sensitivity, created_at, last_accessed, half_life, tombstoned, pinned, memory_type, valid_from, valid_until, source, source_turn_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        node.node_id,
        node.motebit_id,
        node.content,
        JSON.stringify(node.embedding),
        node.confidence,
        node.sensitivity,
        node.created_at,
        node.last_accessed,
        node.half_life,
        node.tombstoned ? 1 : 0,
        node.pinned ? 1 : 0,
        node.memory_type ?? "semantic",
        node.valid_from ?? null,
        node.valid_until ?? null,
        node.source ?? null,
        node.source_turn_id ?? null,
      ],
    );
  }

  async getNode(nodeId: string): Promise<MemoryNode | null> {
    const rows = await dbQuery<NodeRow>(
      this.invoke,
      "SELECT * FROM memory_nodes WHERE node_id = ?",
      [nodeId],
    );
    if (rows.length === 0) return null;
    return rowToNode(rows[0]!);
  }

  async queryNodes(query: MemoryQuery): Promise<MemoryNode[]> {
    // Push tombstoned + pinned into SQL to avoid full-table scan + JSON.parse of embeddings
    const conditions: string[] = ["motebit_id = ?"];
    const params: unknown[] = [query.motebit_id];

    if (query.include_tombstoned !== true) {
      conditions.push("tombstoned = 0");
    }

    if (query.pinned !== undefined) {
      conditions.push("pinned = ?");
      params.push(query.pinned ? 1 : 0);
    }

    const needsAppFilter =
      query.min_confidence !== undefined || query.sensitivity_filter !== undefined;
    let sql = `SELECT * FROM memory_nodes WHERE ${conditions.join(" AND ")}`;

    if (query.limit !== undefined) {
      sql += " ORDER BY last_accessed DESC";
      if (needsAppFilter) {
        sql += " LIMIT ?";
        params.push(Math.max(query.limit * 8, 200));
      } else {
        sql += " LIMIT ?";
        params.push(query.limit);
      }
    }

    const rows = await dbQuery<NodeRow>(this.invoke, sql, params);
    let results = rows.map(rowToNode);

    if (query.min_confidence !== undefined) {
      const now = Date.now();
      const minConf = query.min_confidence;
      results = results.filter((n) => {
        const decayed = computeDecayedConfidence(n.confidence, n.half_life, now - n.created_at);
        return decayed >= minConf;
      });
    }

    if (query.sensitivity_filter !== undefined) {
      const allowed = query.sensitivity_filter;
      results = results.filter((n) => allowed.includes(n.sensitivity));
    }

    if (query.limit !== undefined) {
      results = results.slice(0, query.limit);
    }

    return results;
  }

  async saveEdge(edge: MemoryEdge): Promise<void> {
    await dbExecute(
      this.invoke,
      `INSERT OR REPLACE INTO memory_edges
       (edge_id, source_id, target_id, relation_type, weight, confidence)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        edge.edge_id,
        edge.source_id,
        edge.target_id,
        edge.relation_type,
        edge.weight,
        edge.confidence,
      ],
    );
  }

  async getEdges(nodeId: string): Promise<MemoryEdge[]> {
    const rows = await dbQuery<EdgeRow>(
      this.invoke,
      "SELECT * FROM memory_edges WHERE source_id = ? OR target_id = ?",
      [nodeId, nodeId],
    );
    return rows.map(rowToEdge);
  }

  async tombstoneNode(nodeId: string): Promise<void> {
    await dbExecute(this.invoke, "UPDATE memory_nodes SET tombstoned = 1 WHERE node_id = ?", [
      nodeId,
    ]);
  }

  async eraseNode(nodeId: string): Promise<void> {
    // Erase semantics for `mutable_pruning` certs (decision 7) — bytes
    // unrecoverable, edge cascade. Tauri's SQLite plugin runs each
    // execute as its own statement; cascade is two ordered statements.
    await dbExecute(this.invoke, "DELETE FROM memory_edges WHERE source_id = ? OR target_id = ?", [
      nodeId,
      nodeId,
    ]);
    await dbExecute(this.invoke, "DELETE FROM memory_nodes WHERE node_id = ?", [nodeId]);
  }

  async pinNode(nodeId: string, pinned: boolean): Promise<void> {
    await dbExecute(
      this.invoke,
      "UPDATE memory_nodes SET pinned = ? WHERE node_id = ? AND tombstoned = 0",
      [pinned ? 1 : 0, nodeId],
    );
  }

  async getAllNodes(motebitId: string): Promise<MemoryNode[]> {
    const rows = await dbQuery<NodeRow>(
      this.invoke,
      "SELECT * FROM memory_nodes WHERE motebit_id = ?",
      [motebitId],
    );
    return rows.map(rowToNode);
  }

  async getAllEdges(motebitId: string): Promise<MemoryEdge[]> {
    const rows = await dbQuery<EdgeRow>(
      this.invoke,
      `SELECT DISTINCT e.* FROM memory_edges e
       INNER JOIN memory_nodes n ON (e.source_id = n.node_id OR e.target_id = n.node_id)
       WHERE n.motebit_id = ?`,
      [motebitId],
    );
    return rows.map(rowToEdge);
  }
}

// === TauriIdentityStorage ===

interface IdentityRow {
  motebit_id: string;
  created_at: number;
  owner_id: string;
  version_clock: number;
}

interface DeviceRow {
  device_id: string;
  motebit_id: string;
  device_token: string;
  public_key: string;
  registered_at: number;
  device_name: string | null;
}

export class TauriIdentityStorage implements IdentityStorage {
  constructor(private invoke: InvokeFn) {}

  async save(identity: MotebitIdentity): Promise<void> {
    await dbExecute(
      this.invoke,
      `INSERT OR REPLACE INTO identities (motebit_id, created_at, owner_id, version_clock)
       VALUES (?, ?, ?, ?)`,
      [identity.motebit_id, identity.created_at, identity.owner_id, identity.version_clock],
    );
  }

  async load(motebitId: string): Promise<MotebitIdentity | null> {
    const rows = await dbQuery<IdentityRow>(
      this.invoke,
      "SELECT * FROM identities WHERE motebit_id = ?",
      [motebitId],
    );
    if (rows.length === 0) return null;
    const r = rows[0]!;
    return {
      motebit_id: r.motebit_id,
      created_at: r.created_at,
      owner_id: r.owner_id,
      version_clock: r.version_clock,
    };
  }

  async loadByOwner(ownerId: string): Promise<MotebitIdentity | null> {
    const rows = await dbQuery<IdentityRow>(
      this.invoke,
      "SELECT * FROM identities WHERE owner_id = ? LIMIT 1",
      [ownerId],
    );
    if (rows.length === 0) return null;
    const r = rows[0]!;
    return {
      motebit_id: r.motebit_id,
      created_at: r.created_at,
      owner_id: r.owner_id,
      version_clock: r.version_clock,
    };
  }

  async saveDevice(device: DeviceRegistration): Promise<void> {
    await dbExecute(
      this.invoke,
      `INSERT OR REPLACE INTO devices (device_id, motebit_id, device_token, public_key, registered_at, device_name)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        device.device_id,
        device.motebit_id,
        device.device_token,
        device.public_key,
        device.registered_at,
        device.device_name ?? null,
      ],
    );
  }

  async loadDevice(deviceId: string): Promise<DeviceRegistration | null> {
    const rows = await dbQuery<DeviceRow>(
      this.invoke,
      "SELECT * FROM devices WHERE device_id = ?",
      [deviceId],
    );
    if (rows.length === 0) return null;
    return rowToDeviceReg(rows[0]!);
  }

  async loadDeviceByToken(token: string): Promise<DeviceRegistration | null> {
    const rows = await dbQuery<DeviceRow>(
      this.invoke,
      "SELECT * FROM devices WHERE device_token = ?",
      [token],
    );
    if (rows.length === 0) return null;
    return rowToDeviceReg(rows[0]!);
  }

  async listDevices(motebitId: string): Promise<DeviceRegistration[]> {
    const rows = await dbQuery<DeviceRow>(
      this.invoke,
      "SELECT * FROM devices WHERE motebit_id = ?",
      [motebitId],
    );
    return rows.map(rowToDeviceReg);
  }
}

function rowToDeviceReg(row: DeviceRow): DeviceRegistration {
  const device: DeviceRegistration = {
    device_id: row.device_id,
    motebit_id: row.motebit_id,
    device_token: row.device_token,
    public_key: row.public_key,
    registered_at: row.registered_at,
  };
  if (row.device_name !== null) {
    device.device_name = row.device_name;
  }
  return device;
}

// === TauriAuditLog ===

interface AuditRow {
  audit_id: string;
  motebit_id: string;
  timestamp: number;
  action: string;
  target_type: string;
  target_id: string;
  details: string;
}

function rowToAudit(row: AuditRow): AuditRecord {
  return {
    audit_id: row.audit_id,
    motebit_id: row.motebit_id,
    timestamp: row.timestamp,
    action: row.action,
    target_type: row.target_type,
    target_id: row.target_id,
    details: JSON.parse(row.details) as Record<string, unknown>,
  };
}

export class TauriAuditLog implements AuditLogAdapter {
  constructor(private invoke: InvokeFn) {}

  async record(entry: AuditRecord): Promise<void> {
    await dbExecute(
      this.invoke,
      `INSERT OR REPLACE INTO audit_log (audit_id, motebit_id, timestamp, action, target_type, target_id, details)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        entry.audit_id,
        entry.motebit_id,
        entry.timestamp,
        entry.action,
        entry.target_type,
        entry.target_id,
        JSON.stringify(entry.details),
      ],
    );
  }

  async query(
    motebitId: string,
    options: { limit?: number; after?: number } = {},
  ): Promise<AuditRecord[]> {
    const conditions: string[] = ["motebit_id = ?"];
    const params: unknown[] = [motebitId];

    if (options.after !== undefined) {
      conditions.push("timestamp > ?");
      params.push(options.after);
    }

    const sql = `SELECT * FROM audit_log WHERE ${conditions.join(" AND ")} ORDER BY timestamp ASC`;
    const rows = await dbQuery<AuditRow>(this.invoke, sql, params);
    let results = rows.map(rowToAudit);

    if (options.limit !== undefined) {
      results = results.slice(-options.limit);
    }

    return results;
  }
}

// === TauriStateSnapshotStorage ===

export class TauriStateSnapshotStorage implements StateSnapshotAdapter {
  constructor(private invoke: InvokeFn) {}

  saveState(motebitId: string, stateJson: string, versionClock?: number): void {
    // Fire-and-forget — state snapshot writes are best-effort (matches sync interface)
    void dbExecute(
      this.invoke,
      `INSERT OR REPLACE INTO state_snapshots (motebit_id, state_json, updated_at, version_clock)
       VALUES (?, ?, ?, ?)`,
      [motebitId, stateJson, Date.now(), versionClock ?? 0],
    );
  }

  loadState(motebitId: string): string | null {
    // StateSnapshotAdapter is sync — we can't await here.
    // The runtime calls loadState() during constructor, before any async work.
    // We use a sync-ish approach: pre-load in an init step (see TauriStateSnapshotStorage.preload).
    return this._cache.get(motebitId) ?? null;
  }

  getSnapshotClock(motebitId: string): number {
    return this._clockCache.get(motebitId) ?? 0;
  }

  // Internal cache populated by preload()
  private _cache = new Map<string, string>();
  private _clockCache = new Map<string, number>();

  /**
   * Pre-load state from SQLite before constructing MotebitRuntime.
   * Must be called and awaited before the runtime reads loadState().
   */
  async preload(motebitId: string): Promise<void> {
    const rows = await dbQuery<{ state_json: string; version_clock: number }>(
      this.invoke,
      "SELECT state_json, version_clock FROM state_snapshots WHERE motebit_id = ?",
      [motebitId],
    );
    if (rows.length > 0) {
      this._cache.set(motebitId, rows[0]!.state_json);
      this._clockCache.set(motebitId, rows[0]!.version_clock);
    }
  }
}

// === TauriConversationStore ===

interface ConversationRow {
  conversation_id: string;
  motebit_id: string;
  started_at: number;
  last_active_at: number;
  title: string | null;
  summary: string | null;
  message_count: number;
}

interface ConversationMessageRow {
  message_id: string;
  conversation_id: string;
  motebit_id: string;
  role: string;
  content: string;
  tool_calls: string | null;
  tool_call_id: string | null;
  created_at: number;
  token_estimate: number;
  sensitivity: string | null;
}

/** 4-hour window for session continuity. */
const ACTIVE_CONVERSATION_WINDOW_MS = 4 * 60 * 60 * 1000;

export class TauriConversationStore implements ConversationStoreAdapter {
  // ConversationStoreAdapter is sync, but Tauri IPC is async.
  // We use the same preload/cache strategy as TauriStateSnapshotStorage.
  private _activeCache = new Map<
    string,
    {
      conversationId: string;
      startedAt: number;
      lastActiveAt: number;
      summary: string | null;
    } | null
  >();
  private _messagesCache = new Map<
    string,
    Array<{
      messageId: string;
      conversationId: string;
      motebitId: string;
      role: string;
      content: string;
      toolCalls: string | null;
      toolCallId: string | null;
      createdAt: number;
      tokenEstimate: number;
      sensitivity?: SensitivityLevel;
    }>
  >();

  constructor(private invoke: InvokeFn) {}

  /** Pre-load active conversation and its messages before runtime construction. */
  async preload(motebitId: string): Promise<void> {
    const cutoff = Date.now() - ACTIVE_CONVERSATION_WINDOW_MS;
    const convRows = await dbQuery<ConversationRow>(
      this.invoke,
      "SELECT * FROM conversations WHERE motebit_id = ? AND last_active_at > ? ORDER BY last_active_at DESC LIMIT 1",
      [motebitId, cutoff],
    );
    if (convRows.length > 0) {
      const row = convRows[0]!;
      this._activeCache.set(motebitId, {
        conversationId: row.conversation_id,
        startedAt: row.started_at,
        lastActiveAt: row.last_active_at,
        summary: row.summary,
      });
      const msgRows = await dbQuery<ConversationMessageRow>(
        this.invoke,
        "SELECT * FROM conversation_messages WHERE conversation_id = ? ORDER BY created_at ASC",
        [row.conversation_id],
      );
      this._messagesCache.set(
        row.conversation_id,
        msgRows.map((r) => {
          const out: {
            messageId: string;
            conversationId: string;
            motebitId: string;
            role: string;
            content: string;
            toolCalls: string | null;
            toolCallId: string | null;
            createdAt: number;
            tokenEstimate: number;
            sensitivity?: SensitivityLevel;
          } = {
            messageId: r.message_id,
            conversationId: r.conversation_id,
            motebitId: r.motebit_id,
            role: r.role,
            content: r.content,
            toolCalls: r.tool_calls,
            toolCallId: r.tool_call_id,
            createdAt: r.created_at,
            tokenEstimate: r.token_estimate,
          };
          if (r.sensitivity !== null) {
            out.sensitivity = r.sensitivity as SensitivityLevel;
          }
          return out;
        }),
      );
    } else {
      this._activeCache.set(motebitId, null);
    }
  }

  createConversation(motebitId: string): string {
    const conversationId = crypto.randomUUID();
    const now = Date.now();
    void dbExecute(
      this.invoke,
      `INSERT INTO conversations (conversation_id, motebit_id, started_at, last_active_at, title, summary, message_count)
       VALUES (?, ?, ?, ?, ?, ?, 0)`,
      [conversationId, motebitId, now, now, null, null],
    );
    return conversationId;
  }

  appendMessage(
    conversationId: string,
    motebitId: string,
    msg: {
      role: string;
      content: string;
      toolCalls?: string;
      toolCallId?: string;
      sensitivity?: SensitivityLevel;
    },
  ): void {
    const messageId = crypto.randomUUID();
    const now = Date.now();
    const tokenEstimate = Math.ceil(msg.content.length / 4);
    void dbExecute(
      this.invoke,
      `INSERT INTO conversation_messages (message_id, conversation_id, motebit_id, role, content, tool_calls, tool_call_id, created_at, token_estimate, sensitivity)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        messageId,
        conversationId,
        motebitId,
        msg.role,
        msg.content,
        msg.toolCalls ?? null,
        msg.toolCallId ?? null,
        now,
        tokenEstimate,
        msg.sensitivity ?? null,
      ],
    );
    void dbExecute(
      this.invoke,
      "UPDATE conversations SET last_active_at = ?, message_count = message_count + 1 WHERE conversation_id = ?",
      [now, conversationId],
    );
  }

  loadMessages(
    conversationId: string,
    _limit?: number,
  ): Array<{
    messageId: string;
    conversationId: string;
    motebitId: string;
    role: string;
    content: string;
    toolCalls: string | null;
    toolCallId: string | null;
    createdAt: number;
    tokenEstimate: number;
    sensitivity?: SensitivityLevel;
  }> {
    // Return from preloaded cache (sync interface requirement)
    return this._messagesCache.get(conversationId) ?? [];
  }

  getActiveConversation(motebitId: string): {
    conversationId: string;
    startedAt: number;
    lastActiveAt: number;
    summary: string | null;
  } | null {
    return this._activeCache.get(motebitId) ?? null;
  }

  updateSummary(conversationId: string, summary: string): void {
    void dbExecute(this.invoke, "UPDATE conversations SET summary = ? WHERE conversation_id = ?", [
      summary,
      conversationId,
    ]);
  }

  listConversations(
    _motebitId: string,
    _limit = 20,
  ): Array<{
    conversationId: string;
    startedAt: number;
    lastActiveAt: number;
    title: string | null;
    messageCount: number;
  }> {
    // Sync interface returns from cache (populated by preload / listConversationsAsync)
    return this._conversationsListCache;
  }

  /** Async list of conversations — populates the sync cache and returns results. */
  async listConversationsAsync(
    motebitId: string,
    limit = 20,
  ): Promise<
    Array<{
      conversationId: string;
      startedAt: number;
      lastActiveAt: number;
      title: string | null;
      summary: string | null;
      messageCount: number;
    }>
  > {
    const rows = await dbQuery<ConversationRow>(
      this.invoke,
      "SELECT * FROM conversations WHERE motebit_id = ? ORDER BY last_active_at DESC LIMIT ?",
      [motebitId, limit],
    );
    const results = rows.map((r) => ({
      conversationId: r.conversation_id,
      startedAt: r.started_at,
      lastActiveAt: r.last_active_at,
      title: r.title,
      summary: r.summary,
      messageCount: r.message_count,
    }));
    // Update sync cache
    this._conversationsListCache = results;
    return results;
  }

  /** Async load messages for a specific conversation (for switching). */
  async loadMessagesAsync(conversationId: string): Promise<
    Array<{
      messageId: string;
      conversationId: string;
      motebitId: string;
      role: string;
      content: string;
      toolCalls: string | null;
      toolCallId: string | null;
      createdAt: number;
      tokenEstimate: number;
    }>
  > {
    const rows = await dbQuery<ConversationMessageRow>(
      this.invoke,
      "SELECT * FROM conversation_messages WHERE conversation_id = ? ORDER BY created_at ASC",
      [conversationId],
    );
    const messages = rows.map((r) => ({
      messageId: r.message_id,
      conversationId: r.conversation_id,
      motebitId: r.motebit_id,
      role: r.role,
      content: r.content,
      toolCalls: r.tool_calls,
      toolCallId: r.tool_call_id,
      createdAt: r.created_at,
      tokenEstimate: r.token_estimate,
    }));
    // Update message cache for sync loadMessages()
    this._messagesCache.set(conversationId, messages);
    return messages;
  }

  /** Update the title of a conversation. */
  updateTitle(conversationId: string, title: string): void {
    void dbExecute(this.invoke, "UPDATE conversations SET title = ? WHERE conversation_id = ?", [
      title,
      conversationId,
    ]);
  }

  /** Get total message count for the active conversation (from DB, async). */
  async getMessageCount(conversationId: string): Promise<number> {
    const rows = await dbQuery<{ message_count: number }>(
      this.invoke,
      "SELECT message_count FROM conversations WHERE conversation_id = ?",
      [conversationId],
    );
    return rows[0]?.message_count ?? 0;
  }

  /** Async methods for conversation sync (getConversationsSince, getMessagesSince, upsertConversation, upsertMessage). */
  async getConversationsSince(
    motebitId: string,
    since: number,
  ): Promise<
    Array<{
      conversation_id: string;
      motebit_id: string;
      started_at: number;
      last_active_at: number;
      title: string | null;
      summary: string | null;
      message_count: number;
    }>
  > {
    const rows = await dbQuery<ConversationRow>(
      this.invoke,
      "SELECT * FROM conversations WHERE motebit_id = ? AND last_active_at > ? ORDER BY last_active_at ASC",
      [motebitId, since],
    );
    return rows.map((r) => ({
      conversation_id: r.conversation_id,
      motebit_id: r.motebit_id,
      started_at: r.started_at,
      last_active_at: r.last_active_at,
      title: r.title,
      summary: r.summary,
      message_count: r.message_count,
    }));
  }

  async getMessagesSince(
    conversationId: string,
    since: number,
  ): Promise<
    Array<{
      message_id: string;
      conversation_id: string;
      motebit_id: string;
      role: string;
      content: string;
      tool_calls: string | null;
      tool_call_id: string | null;
      created_at: number;
      token_estimate: number;
    }>
  > {
    const rows = await dbQuery<ConversationMessageRow>(
      this.invoke,
      "SELECT * FROM conversation_messages WHERE conversation_id = ? AND created_at > ? ORDER BY created_at ASC",
      [conversationId, since],
    );
    return rows.map((r) => ({
      message_id: r.message_id,
      conversation_id: r.conversation_id,
      motebit_id: r.motebit_id,
      role: r.role,
      content: r.content,
      tool_calls: r.tool_calls,
      tool_call_id: r.tool_call_id,
      created_at: r.created_at,
      token_estimate: r.token_estimate,
    }));
  }

  async upsertConversation(conv: {
    conversation_id: string;
    motebit_id: string;
    started_at: number;
    last_active_at: number;
    title: string | null;
    summary: string | null;
    message_count: number;
  }): Promise<void> {
    await dbExecute(
      this.invoke,
      `INSERT OR REPLACE INTO conversations (conversation_id, motebit_id, started_at, last_active_at, title, summary, message_count)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        conv.conversation_id,
        conv.motebit_id,
        conv.started_at,
        conv.last_active_at,
        conv.title,
        conv.summary,
        conv.message_count,
      ],
    );
  }

  async upsertMessage(msg: {
    message_id: string;
    conversation_id: string;
    motebit_id: string;
    role: string;
    content: string;
    tool_calls: string | null;
    tool_call_id: string | null;
    created_at: number;
    token_estimate: number;
    sensitivity?: SensitivityLevel | string | null;
  }): Promise<void> {
    await dbExecute(
      this.invoke,
      `INSERT OR IGNORE INTO conversation_messages (message_id, conversation_id, motebit_id, role, content, tool_calls, tool_call_id, created_at, token_estimate, sensitivity)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        msg.message_id,
        msg.conversation_id,
        msg.motebit_id,
        msg.role,
        msg.content,
        msg.tool_calls,
        msg.tool_call_id,
        msg.created_at,
        msg.token_estimate,
        msg.sensitivity ?? null,
      ],
    );
  }

  // === consolidation_flush retention shape ===
  // Phase 5-ship — docs/doctrine/retention-policy.md §"Consolidation flush".
  //
  // The desktop sync surface is sync (renderer-cache backed), but the flush
  // phase runs on a long timer cadence and tolerates IPC. Both methods are
  // sync by adapter contract — they fire-and-forget the IPC and refresh the
  // cache opportunistically. The cycle's flush phase reads from this cache
  // (populated by `preloadFlushCandidates`) and dispatches per-row erases.

  private _flushCandidatesCache: Array<{
    messageId: string;
    conversationId: string;
    role: string;
    content: string;
    createdAt: number;
    sensitivity?: SensitivityLevel;
  }> = [];

  /** Pre-load flush candidates ahead of the consolidation cycle's flush phase. */
  async preloadFlushCandidates(motebitId: string, beforeCreatedAt: number): Promise<void> {
    const rows = await dbQuery<{
      message_id: string;
      conversation_id: string;
      role: string;
      content: string;
      created_at: number;
      sensitivity: string | null;
    }>(
      this.invoke,
      `SELECT message_id, conversation_id, role, content, created_at, sensitivity
       FROM conversation_messages
       WHERE motebit_id = ? AND created_at < ?
       ORDER BY created_at ASC`,
      [motebitId, beforeCreatedAt],
    );
    this._flushCandidatesCache = rows.map((r) => {
      const out: {
        messageId: string;
        conversationId: string;
        role: string;
        content: string;
        createdAt: number;
        sensitivity?: SensitivityLevel;
      } = {
        messageId: r.message_id,
        conversationId: r.conversation_id,
        role: r.role,
        content: r.content,
        createdAt: r.created_at,
      };
      if (r.sensitivity !== null) {
        out.sensitivity = r.sensitivity as SensitivityLevel;
      }
      return out;
    });
  }

  enumerateForFlush(
    _motebitId: string,
    _beforeCreatedAt: number,
  ): Array<{
    messageId: string;
    conversationId: string;
    role: string;
    content: string;
    createdAt: number;
    sensitivity?: SensitivityLevel;
  }> {
    // Sync interface returns from cache (populated by preloadFlushCandidates).
    return this._flushCandidatesCache;
  }

  eraseMessage(messageId: string): void {
    void dbExecute(this.invoke, "DELETE FROM conversation_messages WHERE message_id = ?", [
      messageId,
    ]);
  }

  deleteConversation(conversationId: string): void {
    // Fire-and-forget async delete to DB
    void dbExecute(this.invoke, "DELETE FROM conversation_messages WHERE conversation_id = ?", [
      conversationId,
    ]).then(() =>
      dbExecute(this.invoke, "DELETE FROM conversations WHERE conversation_id = ?", [
        conversationId,
      ]),
    );
    // Invalidate caches
    this._messagesCache.delete(conversationId);
    this._conversationsListCache = this._conversationsListCache.filter(
      (c) => c.conversationId !== conversationId,
    );
    for (const [motebitId, active] of this._activeCache) {
      if (active?.conversationId === conversationId) {
        this._activeCache.delete(motebitId);
      }
    }
  }

  // Internal cache for sync listConversations() calls
  private _conversationsListCache: Array<{
    conversationId: string;
    startedAt: number;
    lastActiveAt: number;
    title: string | null;
    messageCount: number;
  }> = [];
}

// === TauriPlanStore ===
// PlanStoreAdapter is sync, but Tauri IPC is async.
// Maintain an in-memory cache for sync reads; fire-and-forget async writes to DB.

interface PlanRow {
  plan_id: string;
  goal_id: string;
  motebit_id: string;
  title: string;
  status: string;
  created_at: number;
  updated_at: number;
  current_step_index: number;
  total_steps: number;
  sensitivity?: string | null;
}

interface PlanStepRow {
  step_id: string;
  plan_id: string;
  ordinal: number;
  description: string;
  prompt: string;
  depends_on: string;
  optional: number;
  status: string;
  result_summary: string | null;
  error_message: string | null;
  tool_calls_made: number;
  started_at: number | null;
  completed_at: number | null;
  retry_count: number;
  required_capabilities: string | null;
  delegation_task_id: string | null;
  updated_at: number;
}

function rowToPlan(row: PlanRow): Plan {
  return {
    plan_id: row.plan_id,
    goal_id: row.goal_id,
    motebit_id: row.motebit_id,
    title: row.title,
    status: row.status as PlanStatus,
    created_at: row.created_at,
    updated_at: row.updated_at,
    current_step_index: row.current_step_index,
    total_steps: row.total_steps,
    ...(isSensitivityLevel(row.sensitivity) ? { sensitivity: row.sensitivity } : {}),
  };
}

/**
 * Plan upsert. A plan saved without a stamp (a sync import — the stamp is
 * local) keeps the stamp already on record; it is never erased.
 */
const UPSERT_PLAN_SQL = `INSERT OR REPLACE INTO plans (plan_id, goal_id, motebit_id, title, status, created_at, updated_at, current_step_index, total_steps, sensitivity)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, (SELECT sensitivity FROM plans WHERE plan_id = ?)))`;

function planUpsertParams(plan: Plan): unknown[] {
  return [
    plan.plan_id,
    plan.goal_id,
    plan.motebit_id,
    plan.title,
    plan.status,
    plan.created_at,
    plan.updated_at,
    plan.current_step_index,
    plan.total_steps,
    plan.sensitivity ?? null,
    plan.plan_id,
  ];
}

function rowToPlanStep(row: PlanStepRow): PlanStep {
  return {
    step_id: row.step_id,
    plan_id: row.plan_id,
    ordinal: row.ordinal,
    description: row.description,
    prompt: row.prompt,
    depends_on: JSON.parse(row.depends_on) as string[],
    optional: row.optional === 1,
    status: row.status as StepStatus,
    required_capabilities:
      row.required_capabilities != null
        ? (JSON.parse(row.required_capabilities) as PlanStep["required_capabilities"])
        : undefined,
    delegation_task_id: row.delegation_task_id ?? undefined,
    result_summary: row.result_summary,
    error_message: row.error_message,
    tool_calls_made: row.tool_calls_made,
    started_at: row.started_at,
    completed_at: row.completed_at,
    retry_count: row.retry_count,
    updated_at: row.updated_at,
  };
}

export class TauriPlanStore implements PlanStoreAdapter {
  private plans = new Map<string, Plan>();
  private steps = new Map<string, PlanStep>();

  constructor(private invoke: InvokeFn) {}

  /** Pre-load active plans for a goal before execution. Silently continues on DB errors (pre-migration). */
  async preloadForGoal(goalId: string): Promise<void> {
    try {
      const planRows = await dbQuery<PlanRow>(
        this.invoke,
        "SELECT * FROM plans WHERE goal_id = ? ORDER BY created_at DESC LIMIT 1",
        [goalId],
      );
      for (const row of planRows) {
        const plan = rowToPlan(row);
        this.plans.set(plan.plan_id, plan);

        const stepRows = await dbQuery<PlanStepRow>(
          this.invoke,
          "SELECT * FROM plan_steps WHERE plan_id = ? ORDER BY ordinal ASC",
          [plan.plan_id],
        );
        for (const sr of stepRows) {
          const step = rowToPlanStep(sr);
          this.steps.set(step.step_id, step);
        }
      }
    } catch {
      // Pre-migration database — plans table may not exist yet.
      // In-memory Maps stay empty; executePlanGoal will create a fresh plan.
    }
  }

  savePlan(plan: Plan): void {
    const kept = plan.sensitivity ?? this.plans.get(plan.plan_id)?.sensitivity;
    const stored: Plan = kept != null ? { ...plan, sensitivity: kept } : { ...plan };
    this.plans.set(plan.plan_id, stored);
    void dbExecute(this.invoke, UPSERT_PLAN_SQL, planUpsertParams(stored));
  }

  getPlan(planId: string): Plan | null {
    const p = this.plans.get(planId);
    return p ? { ...p } : null;
  }

  getPlanForGoal(goalId: string): Plan | null {
    // The goal's MOST RECENT plan, as the SQLite stores answer it
    // (`ORDER BY created_at DESC`). Returning the first one inserted made a
    // runner resume — or re-plan past — a stale plan, and hid a newer plan
    // holding a delegated step with an unknown paid outcome (#890).
    let latest: Plan | null = null;
    for (const plan of this.plans.values()) {
      if (plan.goal_id !== goalId) continue;
      if (latest == null || plan.created_at >= latest.created_at) latest = plan;
    }
    return latest != null ? { ...latest } : null;
  }

  updatePlan(planId: string, updates: Partial<Plan>): void {
    const existing = this.plans.get(planId);
    if (!existing) return;
    const merged = { ...existing, ...updates };
    this.plans.set(planId, merged);
    void dbExecute(this.invoke, UPSERT_PLAN_SQL, planUpsertParams(merged));
  }

  saveStep(step: PlanStep): void {
    this.steps.set(step.step_id, { ...step });
    void dbExecute(
      this.invoke,
      `INSERT OR REPLACE INTO plan_steps (step_id, plan_id, ordinal, description, prompt, depends_on, optional, status, result_summary, error_message, tool_calls_made, started_at, completed_at, retry_count, required_capabilities, delegation_task_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        step.step_id,
        step.plan_id,
        step.ordinal,
        step.description,
        step.prompt,
        JSON.stringify(step.depends_on),
        step.optional ? 1 : 0,
        step.status,
        step.result_summary,
        step.error_message,
        step.tool_calls_made,
        step.started_at,
        step.completed_at,
        step.retry_count,
        step.required_capabilities != null ? JSON.stringify(step.required_capabilities) : null,
        step.delegation_task_id ?? null,
        step.updated_at,
      ],
    );
  }

  getStep(stepId: string): PlanStep | null {
    const s = this.steps.get(stepId);
    return s ? { ...s } : null;
  }

  getStepsForPlan(planId: string): PlanStep[] {
    const result: PlanStep[] = [];
    for (const step of this.steps.values()) {
      if (step.plan_id === planId) result.push({ ...step });
    }
    return result.sort((a, b) => a.ordinal - b.ordinal);
  }

  updateStep(stepId: string, updates: Partial<PlanStep>): void {
    const existing = this.steps.get(stepId);
    if (!existing) return;
    const merged = { ...existing, ...updates };
    this.steps.set(stepId, merged);
    void dbExecute(
      this.invoke,
      `INSERT OR REPLACE INTO plan_steps (step_id, plan_id, ordinal, description, prompt, depends_on, optional, status, result_summary, error_message, tool_calls_made, started_at, completed_at, retry_count, required_capabilities, delegation_task_id, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        merged.step_id,
        merged.plan_id,
        merged.ordinal,
        merged.description,
        merged.prompt,
        JSON.stringify(merged.depends_on),
        merged.optional ? 1 : 0,
        merged.status,
        merged.result_summary,
        merged.error_message,
        merged.tool_calls_made,
        merged.started_at,
        merged.completed_at,
        merged.retry_count,
        merged.required_capabilities != null ? JSON.stringify(merged.required_capabilities) : null,
        merged.delegation_task_id ?? null,
        merged.updated_at,
      ],
    );
  }

  getNextPendingStep(planId: string): PlanStep | null {
    const steps = this.getStepsForPlan(planId);
    return steps.find((s) => s.status === StepStatus.Pending) ?? null;
  }

  listAllPlans(motebitId: string): Plan[] {
    const result: Plan[] = [];
    for (const plan of this.plans.values()) {
      if (plan.motebit_id === motebitId) result.push({ ...plan });
    }
    return result;
  }
}

// === TauriGradientStore ===
// GradientStoreAdapter is sync, but Tauri IPC is async.
// Maintain an in-memory cache for sync reads; fire-and-forget async writes to DB.

interface GradientRow {
  snapshot_id: string;
  motebit_id: string;
  timestamp: number;
  gradient: number;
  delta: number;
  knowledge_density: number;
  knowledge_density_raw: number;
  knowledge_quality: number;
  graph_connectivity: number;
  graph_connectivity_raw: number;
  temporal_stability: number;
  retrieval_quality: number;
  interaction_efficiency: number;
  tool_efficiency: number;
  curiosity_pressure: number;
  stats: string;
}

function rowToGradientSnapshot(row: GradientRow): GradientSnapshot {
  return {
    motebit_id: row.motebit_id,
    timestamp: row.timestamp,
    gradient: row.gradient,
    delta: row.delta,
    knowledge_density: row.knowledge_density,
    knowledge_density_raw: row.knowledge_density_raw,
    knowledge_quality: row.knowledge_quality,
    graph_connectivity: row.graph_connectivity,
    graph_connectivity_raw: row.graph_connectivity_raw,
    temporal_stability: row.temporal_stability,
    retrieval_quality: row.retrieval_quality,
    interaction_efficiency: row.interaction_efficiency ?? 0,
    tool_efficiency: row.tool_efficiency ?? 0,
    curiosity_pressure: row.curiosity_pressure ?? 0,
    stats: JSON.parse(row.stats) as GradientSnapshot["stats"],
  };
}

export class TauriGradientStore implements GradientStoreAdapter {
  private snapshots: GradientSnapshot[] = [];

  constructor(private invoke: InvokeFn) {}

  /** Pre-load gradient history from DB. */
  async preload(motebitId: string): Promise<void> {
    try {
      const rows = await dbQuery<GradientRow>(
        this.invoke,
        "SELECT * FROM gradient_snapshots WHERE motebit_id = ? ORDER BY timestamp DESC LIMIT 100",
        [motebitId],
      );
      this.snapshots = rows.map(rowToGradientSnapshot);
    } catch {
      // Pre-migration database — table may not exist yet.
    }
  }

  save(snapshot: GradientSnapshot): void {
    // Update cache — insert at front (newest first)
    this.snapshots.unshift(snapshot);
    // Trim cache to 100
    if (this.snapshots.length > 100) {
      this.snapshots = this.snapshots.slice(0, 100);
    }

    const snapshotId = crypto.randomUUID();
    void dbExecute(
      this.invoke,
      `INSERT OR REPLACE INTO gradient_snapshots (snapshot_id, motebit_id, timestamp, gradient, delta, knowledge_density, knowledge_density_raw, knowledge_quality, graph_connectivity, graph_connectivity_raw, temporal_stability, retrieval_quality, interaction_efficiency, tool_efficiency, curiosity_pressure, stats)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        snapshotId,
        snapshot.motebit_id,
        snapshot.timestamp,
        snapshot.gradient,
        snapshot.delta,
        snapshot.knowledge_density,
        snapshot.knowledge_density_raw,
        snapshot.knowledge_quality,
        snapshot.graph_connectivity,
        snapshot.graph_connectivity_raw,
        snapshot.temporal_stability,
        snapshot.retrieval_quality,
        snapshot.interaction_efficiency,
        snapshot.tool_efficiency,
        snapshot.curiosity_pressure,
        JSON.stringify(snapshot.stats),
      ],
    );
  }

  latest(motebitId: string): GradientSnapshot | null {
    const found = this.snapshots.find((s) => s.motebit_id === motebitId);
    return found ?? null;
  }

  list(motebitId: string, limit = 100): GradientSnapshot[] {
    return this.snapshots.filter((s) => s.motebit_id === motebitId).slice(0, limit);
  }
}

// === TauriAgentTrustStore ===

interface AgentTrustRow {
  motebit_id: string;
  remote_motebit_id: string;
  trust_level: string;
  public_key: string | null;
  first_seen_at: number;
  last_seen_at: number;
  interaction_count: number;
  successful_tasks: number;
  failed_tasks: number;
  notes: string | null;
}

function rowToAgentTrust(row: AgentTrustRow): AgentTrustRecord {
  const record: AgentTrustRecord = {
    motebit_id: row.motebit_id,
    remote_motebit_id: row.remote_motebit_id,
    trust_level: row.trust_level as AgentTrustLevel,
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at,
    interaction_count: row.interaction_count,
    successful_tasks: row.successful_tasks,
    failed_tasks: row.failed_tasks,
  };
  if (row.public_key !== null) record.public_key = row.public_key;
  if (row.notes !== null) record.notes = row.notes;
  return record;
}

export class TauriAgentTrustStore implements AgentTrustStoreAdapter {
  constructor(private invoke: InvokeFn) {}

  async getAgentTrust(
    motebitId: string,
    remoteMotebitId: string,
  ): Promise<AgentTrustRecord | null> {
    const rows = await dbQuery<AgentTrustRow>(
      this.invoke,
      "SELECT * FROM agent_trust WHERE motebit_id = ? AND remote_motebit_id = ?",
      [motebitId, remoteMotebitId],
    );
    if (rows.length === 0) return null;
    return rowToAgentTrust(rows[0]!);
  }

  async setAgentTrust(record: AgentTrustRecord): Promise<void> {
    await dbExecute(
      this.invoke,
      `INSERT OR REPLACE INTO agent_trust
       (motebit_id, remote_motebit_id, trust_level, public_key, first_seen_at, last_seen_at, interaction_count, successful_tasks, failed_tasks, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.motebit_id,
        record.remote_motebit_id,
        record.trust_level,
        record.public_key ?? null,
        record.first_seen_at,
        record.last_seen_at,
        record.interaction_count,
        record.successful_tasks ?? 0,
        record.failed_tasks ?? 0,
        record.notes ?? null,
      ],
    );
  }

  async listAgentTrust(motebitId: string): Promise<AgentTrustRecord[]> {
    const rows = await dbQuery<AgentTrustRow>(
      this.invoke,
      "SELECT * FROM agent_trust WHERE motebit_id = ? ORDER BY last_seen_at DESC",
      [motebitId],
    );
    return rows.map(rowToAgentTrust);
  }

  async updateTrustLevel(
    motebitId: string,
    remoteMotebitId: string,
    level: AgentTrustLevel,
  ): Promise<void> {
    await dbExecute(
      this.invoke,
      "UPDATE agent_trust SET trust_level = ?, last_seen_at = ? WHERE motebit_id = ? AND remote_motebit_id = ?",
      [level, Date.now(), motebitId, remoteMotebitId],
    );
  }
}

// === TauriServiceListingStore ===

interface ServiceListingRow {
  listing_id: string;
  motebit_id: string;
  capabilities: string;
  pricing: string;
  sla_max_latency_ms: number;
  sla_availability: number;
  description: string;
  pay_to_address: string | null;
  regulatory_risk: number | null;
  updated_at: number;
}

function rowToServiceListing(row: ServiceListingRow): AgentServiceListing {
  const listing: AgentServiceListing = {
    listing_id: asListingId(row.listing_id),
    motebit_id: asMotebitId(row.motebit_id),
    capabilities: JSON.parse(row.capabilities) as string[],
    pricing: JSON.parse(row.pricing) as CapabilityPrice[],
    sla: {
      max_latency_ms: row.sla_max_latency_ms,
      availability_guarantee: row.sla_availability,
    },
    description: row.description,
    updated_at: row.updated_at,
  };
  if (row.pay_to_address !== null) listing.pay_to_address = row.pay_to_address;
  if (row.regulatory_risk !== null) listing.regulatory_risk = row.regulatory_risk;
  return listing;
}

export class TauriServiceListingStore implements ServiceListingStoreAdapter {
  constructor(private invoke: InvokeFn) {}

  async get(motebitId: string): Promise<AgentServiceListing | null> {
    const rows = await dbQuery<ServiceListingRow>(
      this.invoke,
      "SELECT * FROM service_listings WHERE motebit_id = ?",
      [motebitId],
    );
    if (rows.length === 0) return null;
    return rowToServiceListing(rows[0]!);
  }

  async set(listing: AgentServiceListing): Promise<void> {
    await dbExecute(
      this.invoke,
      `INSERT OR REPLACE INTO service_listings (listing_id, motebit_id, capabilities, pricing, sla_max_latency_ms, sla_availability, description, pay_to_address, regulatory_risk, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        listing.listing_id,
        listing.motebit_id,
        JSON.stringify(listing.capabilities),
        JSON.stringify(listing.pricing),
        listing.sla.max_latency_ms,
        listing.sla.availability_guarantee,
        listing.description,
        listing.pay_to_address ?? null,
        listing.regulatory_risk ?? null,
        listing.updated_at,
      ],
    );
  }

  async list(): Promise<AgentServiceListing[]> {
    const rows = await dbQuery<ServiceListingRow>(
      this.invoke,
      "SELECT * FROM service_listings ORDER BY updated_at DESC",
    );
    return rows.map(rowToServiceListing);
  }

  async delete(listingId: string): Promise<void> {
    await dbExecute(this.invoke, "DELETE FROM service_listings WHERE listing_id = ?", [listingId]);
  }
}

// === TauriBudgetAllocationStore ===

interface BudgetAllocationRow {
  allocation_id: string;
  goal_id: string;
  candidate_motebit_id: string;
  amount_locked: number;
  currency: string;
  created_at: number;
  status: string;
}

function rowToBudgetAllocation(row: BudgetAllocationRow): BudgetAllocation {
  return {
    allocation_id: asAllocationId(row.allocation_id),
    goal_id: asGoalId(row.goal_id),
    candidate_motebit_id: asMotebitId(row.candidate_motebit_id),
    amount_locked: row.amount_locked,
    currency: row.currency,
    created_at: row.created_at,
    status: row.status as BudgetAllocation["status"],
  };
}

export class TauriBudgetAllocationStore implements BudgetAllocationStoreAdapter {
  constructor(private invoke: InvokeFn) {}

  async get(allocationId: string): Promise<BudgetAllocation | null> {
    const rows = await dbQuery<BudgetAllocationRow>(
      this.invoke,
      "SELECT * FROM budget_allocations WHERE allocation_id = ?",
      [allocationId],
    );
    if (rows.length === 0) return null;
    return rowToBudgetAllocation(rows[0]!);
  }

  async create(allocation: BudgetAllocation): Promise<void> {
    await dbExecute(
      this.invoke,
      `INSERT OR REPLACE INTO budget_allocations (allocation_id, goal_id, candidate_motebit_id, amount_locked, currency, created_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        allocation.allocation_id,
        allocation.goal_id,
        allocation.candidate_motebit_id,
        allocation.amount_locked,
        allocation.currency,
        allocation.created_at,
        allocation.status,
      ],
    );
  }

  async updateStatus(allocationId: string, status: string): Promise<void> {
    await dbExecute(
      this.invoke,
      "UPDATE budget_allocations SET status = ? WHERE allocation_id = ?",
      [status, allocationId],
    );
  }

  async listByGoal(goalId: string): Promise<BudgetAllocation[]> {
    const rows = await dbQuery<BudgetAllocationRow>(
      this.invoke,
      "SELECT * FROM budget_allocations WHERE goal_id = ? ORDER BY created_at DESC",
      [goalId],
    );
    return rows.map(rowToBudgetAllocation);
  }
}

// === TauriSettlementStore ===

interface SettlementRow {
  settlement_id: string;
  allocation_id: string;
  // Payee. Nullable for backward-compat; legacy rows surface "" and fail
  // wire-schema downstream (same fail-closed signal as the columns below).
  motebit_id: string | null;
  receipt_hash: string;
  ledger_hash: string | null;
  amount_settled: number;
  platform_fee: number;
  platform_fee_rate: number;
  // Lane discriminant added by desktop migration v5. COALESCEd to "relay"
  // on read for backward-compat with rows persisted before the field
  // existed — only relay-custody settlements could have been written
  // pre-v5 since p2p settlements at the agent layer first appeared
  // alongside this same change.
  settlement_mode: string | null;
  x402_tx_hash: string | null;
  x402_network: string | null;
  status: string;
  settled_at: number;
  // Self-attestation columns added by audit-#1 schema migration. Nullable in
  // the local Tauri DB for backward-compat with rows persisted before the
  // protocol-layer change. Legacy NULLs surface as empty strings — wire-
  // schema validation downstream rejects them, the intended fail-closed
  // signal that the row predates self-attestation.
  issuer_relay_id: string | null;
  suite: string | null;
  signature: string | null;
}

function rowToSettlement(row: SettlementRow): SettlementRecord {
  const record: SettlementRecord = {
    settlement_id: asSettlementId(row.settlement_id),
    allocation_id: asAllocationId(row.allocation_id),
    motebit_id: asMotebitId(row.motebit_id ?? ""),
    receipt_hash: row.receipt_hash,
    ledger_hash: row.ledger_hash,
    amount_settled: row.amount_settled,
    platform_fee: row.platform_fee,
    platform_fee_rate: row.platform_fee_rate,
    settlement_mode: (row.settlement_mode as SettlementRecord["settlement_mode"] | null) ?? "relay",
    status: row.status as SettlementRecord["status"],
    settled_at: row.settled_at,
    issuer_relay_id: row.issuer_relay_id ?? "",
    suite: (row.suite as SettlementRecord["suite"] | null) ?? "motebit-jcs-ed25519-b64-v1",
    signature: row.signature ?? "",
  };
  if (row.x402_tx_hash !== null) record.x402_tx_hash = row.x402_tx_hash;
  if (row.x402_network !== null) record.x402_network = row.x402_network;
  return record;
}

export class TauriSettlementStore implements SettlementStoreAdapter {
  constructor(private invoke: InvokeFn) {}

  async get(settlementId: string): Promise<SettlementRecord | null> {
    const rows = await dbQuery<SettlementRow>(
      this.invoke,
      "SELECT * FROM settlements WHERE settlement_id = ?",
      [settlementId],
    );
    if (rows.length === 0) return null;
    return rowToSettlement(rows[0]!);
  }

  async create(settlement: SettlementRecord): Promise<void> {
    await dbExecute(
      this.invoke,
      `INSERT OR REPLACE INTO settlements (settlement_id, allocation_id, motebit_id, receipt_hash, ledger_hash, amount_settled, platform_fee, platform_fee_rate, settlement_mode, x402_tx_hash, x402_network, status, settled_at, issuer_relay_id, suite, signature)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        settlement.settlement_id,
        settlement.allocation_id,
        settlement.motebit_id,
        settlement.receipt_hash,
        settlement.ledger_hash,
        settlement.amount_settled,
        settlement.platform_fee,
        settlement.platform_fee_rate,
        settlement.settlement_mode,
        settlement.x402_tx_hash ?? null,
        settlement.x402_network ?? null,
        settlement.status,
        settlement.settled_at,
        settlement.issuer_relay_id,
        settlement.suite,
        settlement.signature,
      ],
    );
  }

  async listByAllocation(allocationId: string): Promise<SettlementRecord[]> {
    const rows = await dbQuery<SettlementRow>(
      this.invoke,
      "SELECT * FROM settlements WHERE allocation_id = ? ORDER BY settled_at DESC",
      [allocationId],
    );
    return rows.map(rowToSettlement);
  }
}

// === TauriLatencyStatsStore ===

export class TauriLatencyStatsStore implements LatencyStatsStoreAdapter {
  constructor(private invoke: InvokeFn) {}

  async record(motebitId: string, remoteMotebitId: string, latencyMs: number): Promise<void> {
    await dbExecute(
      this.invoke,
      `INSERT INTO latency_stats (motebit_id, remote_motebit_id, latency_ms, recorded_at)
       VALUES (?, ?, ?, ?)`,
      [motebitId, remoteMotebitId, latencyMs, Date.now()],
    );
  }

  async getStats(
    motebitId: string,
    remoteMotebitId: string,
    limit = 100,
  ): Promise<{ avg_ms: number; p95_ms: number; sample_count: number }> {
    const rows = await dbQuery<{ latency_ms: number }>(
      this.invoke,
      "SELECT latency_ms FROM latency_stats WHERE motebit_id = ? AND remote_motebit_id = ? ORDER BY recorded_at DESC LIMIT ?",
      [motebitId, remoteMotebitId, limit],
    );

    if (rows.length === 0) {
      return { avg_ms: 0, p95_ms: 0, sample_count: 0 };
    }

    const latencies = rows.map((r) => r.latency_ms);
    const sum = latencies.reduce((a, b) => a + b, 0);
    const avg_ms = sum / latencies.length;

    // p95: sort ascending, pick the value at the 95th percentile index
    const sorted = [...latencies].sort((a, b) => a - b);
    const p95Index = Math.min(Math.ceil(sorted.length * 0.95) - 1, sorted.length - 1);
    const p95_ms = sorted[p95Index]!;

    return { avg_ms, p95_ms, sample_count: latencies.length };
  }
}

// === TauriCredentialStore ===
// CredentialStoreAdapter is sync, but Tauri IPC is async.
// Maintain an in-memory cache for sync reads; fire-and-forget async writes to DB.

export class TauriCredentialStore implements CredentialStoreAdapter {
  private _credentials: StoredCredential[] = []; // sorted by issued_at DESC

  constructor(private invoke: InvokeFn) {}

  /** Pre-load credentials from DB. Call before runtime construction. */
  async preload(): Promise<void> {
    try {
      const rows = await dbQuery<{
        credential_id: string;
        subject_motebit_id: string;
        issuer_did: string;
        credential_type: string;
        credential_json: string;
        issued_at: number;
      }>(this.invoke, "SELECT * FROM issued_credentials ORDER BY issued_at DESC LIMIT 1000");
      this._credentials = rows.map((r) => ({
        credential_id: r.credential_id,
        subject_motebit_id: r.subject_motebit_id,
        issuer_did: r.issuer_did,
        credential_type: r.credential_type,
        credential_json: r.credential_json,
        issued_at: r.issued_at,
      }));
    } catch {
      // Pre-migration database — table may not exist yet.
    }
  }

  save(credential: StoredCredential): void {
    // Update cache — insert at front (newest first)
    this._credentials.unshift(credential);

    void dbExecute(
      this.invoke,
      `INSERT OR REPLACE INTO issued_credentials (credential_id, subject_motebit_id, issuer_did, credential_type, credential_json, issued_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        credential.credential_id,
        credential.subject_motebit_id,
        credential.issuer_did,
        credential.credential_type,
        credential.credential_json,
        credential.issued_at,
      ],
    );
  }

  listBySubject(subjectMotebitId: string, limit = 100): StoredCredential[] {
    return this._credentials
      .filter((c) => c.subject_motebit_id === subjectMotebitId)
      .slice(0, limit);
  }

  list(motebitId: string, type?: string, limit = 100): StoredCredential[] {
    let matching = this._credentials.filter(
      (c) => c.subject_motebit_id.includes(motebitId) || c.issuer_did.includes(motebitId),
    );
    if (type) {
      matching = matching.filter((c) => c.credential_type === type);
    }
    return matching.slice(0, limit);
  }
}

// === TauriApprovalStore ===
// ApprovalStoreAdapter is sync, but Tauri IPC is async.
// Maintain an in-memory cache for sync reads; fire-and-forget async writes to DB.

interface ApprovalEntry {
  required: number;
  approvers: string[];
  collected: Set<string>;
}

export class TauriApprovalStore implements ApprovalStoreAdapter {
  private _approvals = new Map<string, ApprovalEntry>();

  constructor(private invoke: InvokeFn) {}

  /** Pre-load approvals from DB. Call before runtime construction. */
  async preload(): Promise<void> {
    try {
      const rows = await dbQuery<{
        approval_id: string;
        required: number;
        approvers: string;
        collected: string;
      }>(this.invoke, "SELECT * FROM approvals");
      for (const row of rows) {
        this._approvals.set(row.approval_id, {
          required: row.required,
          approvers: JSON.parse(row.approvers) as string[],
          collected: new Set(JSON.parse(row.collected) as string[]),
        });
      }
    } catch {
      // Pre-migration database — table may not exist yet.
    }
  }

  collectApproval(approvalId: string, approverId: string): { met: boolean; collected: string[] } {
    const entry = this._approvals.get(approvalId);
    if (!entry) {
      return { met: false, collected: [] };
    }

    entry.collected.add(approverId);
    const collected = [...entry.collected];
    const met = collected.length >= entry.required;

    // Fire-and-forget write
    void dbExecute(this.invoke, "UPDATE approvals SET collected = ? WHERE approval_id = ?", [
      JSON.stringify(collected),
      approvalId,
    ]);

    return { met, collected };
  }

  setQuorum(approvalId: string, required: number, approvers: string[]): void {
    const existing = this._approvals.get(approvalId);
    this._approvals.set(approvalId, {
      required,
      approvers,
      collected: existing?.collected ?? new Set(),
    });

    const collected = existing ? [...existing.collected] : [];
    // Fire-and-forget upsert
    void dbExecute(
      this.invoke,
      `INSERT OR REPLACE INTO approvals (approval_id, required, approvers, collected)
       VALUES (?, ?, ?, ?)`,
      [approvalId, required, JSON.stringify(approvers), JSON.stringify(collected)],
    );
  }
}
