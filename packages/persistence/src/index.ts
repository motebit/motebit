/* eslint-disable @typescript-eslint/require-await -- Sync SQLite methods implementing async interfaces */
import { createRequire } from "node:module";
import { runMigrations } from "@motebit/sqlite-migrations";
import type { DatabaseDriver, PreparedStatement } from "./driver.js";
import { PERSISTENCE_MIGRATIONS } from "./migrations-registry.js";
export type { DatabaseDriver, PreparedStatement, RunResult } from "./driver.js";
export { SqlJsDriver } from "./sqljs-driver.js";
export { PERSISTENCE_MIGRATIONS } from "./migrations-registry.js";
import { SqliteAuditChainStore } from "./sqlite-audit-chain-store.js";
export { SqliteAuditChainStore };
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
  CapabilityPrice,
  BudgetAllocation,
  SettlementRecord,
  StoredCredential,
} from "@motebit/sdk";
import {
  PlanStatus,
  StepStatus,
  AgentTrustLevel,
  isMemorySource,
  isSensitivityLevel,
} from "@motebit/sdk";
import type { EventStoreAdapter, EventFilter } from "@motebit/event-log";
import {
  CONTENT_EVENTS_SQL,
  DELETED_NODE_INSERT_SQL,
  redactPayloadForDeletedNode,
  storedPayloadSql,
} from "@motebit/event-log";
import type { MemoryStorageAdapter, MemoryQuery } from "@motebit/memory-graph";
import { computeDecayedConfidence } from "@motebit/memory-graph";
import type { IdentityStorage, DeviceRegistration } from "@motebit/core-identity";
import type { AuditLogAdapter } from "@motebit/privacy-layer";
import type {
  ToolAuditEntry,
  PolicyDecision,
  HaltRequest,
  HaltStoreAdapter,
  PaidIntentRecord,
  PaidIntentStoreAdapter,
  RunEvidenceEntry,
  RunEvidenceSink,
  RunEvidenceWithheldReason,
  DigestAlgorithm,
  ProjectionClass,
  HaltAcknowledgement,
  ApprovalItem,
  ApprovalStatus,
} from "@motebit/sdk";
import type {
  AuditLogSink,
  AuditStatsSince,
  GrantSpendStore,
  GrantSpendCeiling,
  GrantSpendState,
  MoneyAction,
  BlastRadiusDecision,
} from "@motebit/policy";
import { evaluateBlastRadius, freshGrantSpendState } from "@motebit/policy";

// === Schema ===

// Base table definitions — columns here must match the original v0 schema.
// Migration-added columns and their indexes live exclusively in runMigrations().
// On existing DBs, CREATE TABLE IF NOT EXISTS is a no-op, so only migrations
// can alter the table shape. On new DBs, migrations also run (userVersion=0)
// and add all columns + indexes incrementally.
const SCHEMA_TABLES = `
CREATE TABLE IF NOT EXISTS events (
  event_id TEXT PRIMARY KEY,
  motebit_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  version_clock INTEGER NOT NULL,
  timestamp INTEGER NOT NULL,
  tombstoned INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS memory_nodes (
  node_id TEXT PRIMARY KEY,
  motebit_id TEXT NOT NULL,
  content TEXT NOT NULL,
  embedding TEXT NOT NULL,
  confidence REAL NOT NULL,
  sensitivity TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_accessed INTEGER NOT NULL,
  half_life REAL NOT NULL,
  tombstoned INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS memory_edges (
  edge_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  target_id TEXT NOT NULL,
  relation_type TEXT NOT NULL,
  weight REAL NOT NULL,
  confidence REAL NOT NULL
);

CREATE TABLE IF NOT EXISTS identities (
  motebit_id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  owner_id TEXT NOT NULL,
  version_clock INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  audit_id TEXT PRIMARY KEY,
  motebit_id TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  details TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS state_snapshots (
  motebit_id TEXT PRIMARY KEY,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_audit_log (
  call_id TEXT PRIMARY KEY,
  turn_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  args TEXT NOT NULL,
  decision TEXT NOT NULL,
  result TEXT,
  timestamp INTEGER NOT NULL,
  -- Sensitivity tier classified at write time. NULL on pre-phase-5 rows;
  -- the consolidation-cycle flush phase lazy-classifies on read per
  -- docs/doctrine/retention-policy.md §"Decision 6b". Migration v34 adds
  -- the column to existing installs.
  sensitivity TEXT
);

-- audit-chain-2 — durable hash-chained audit trail. Pairs with the
-- in-memory mirror (tool_audit_log) for sync query semantics. Each
-- row's hash references the previous row's hash via previous_hash;
-- tampering with any row breaks every link past it. Verification
-- (verifyChain) reads ordered by seq and recomputes the hash of
-- each row.
--
-- seq is the insertion order — DESC index for tail reads, ASC
-- index for chain verification. AUTOINCREMENT preserves monotonicity
-- even after DELETEs (which the chain doesn't do — append-only).
--
-- Doctrine: audit_chain_signing_endgame memory + audit-chain-1
-- commit (in-memory consumer). audit-chain-2 makes the trail
-- survive process restart; audit-chain-3 will pin chainHead
-- externally for inter-device tamper-evidence.
CREATE TABLE IF NOT EXISTS audit_chain (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entry_id TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  data TEXT NOT NULL,
  previous_hash TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS devices (
  device_id TEXT PRIMARY KEY,
  motebit_id TEXT NOT NULL,
  device_token TEXT NOT NULL UNIQUE,
  public_key TEXT NOT NULL,
  registered_at INTEGER NOT NULL,
  device_name TEXT,
  -- Self-issued AgentTrustCredential (JSON) bearing a hardware_attestation
  -- claim about this device. Nullable. Identity metadata, NOT a
  -- credential-index entry. Served via /agent/:motebitId/capabilities so
  -- peers can pull, verify, and issue their own peer credentials. The
  -- /credentials/submit self-issued rejection rule (spec credential-v1
  -- section 23) is unchanged. See spec/identity-v1.md section 3 and
  -- the public-surface doctrine.
  hardware_attestation_credential TEXT
);

CREATE TABLE IF NOT EXISTS goals (
  goal_id TEXT PRIMARY KEY,
  motebit_id TEXT NOT NULL,
  prompt TEXT NOT NULL,
  interval_ms INTEGER NOT NULL,
  last_run_at INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  -- Declarative-routine metadata. NULL for imperative goals (motebit goal add);
  -- populated when compiled from motebit.yaml by motebit up.
  -- motebit up --prune never touches rows where routine_id IS NULL.
  routine_id TEXT,
  routine_source TEXT,
  routine_hash TEXT,
  -- v1 axis of the multi-dimensional bounded-commitment envelope per
  -- docs/doctrine/panel-temporal-registers.md §"Bounded commitment is
  -- multi-dimensional". Token cap on inference work; NULL = no cap on
  -- this axis. Migration #36 adds the column to existing installs.
  -- Future axes (voice_seconds, tool_calls, wall_clock_ms, ...) land
  -- as additive sibling columns; this one is not renamed. Spent
  -- rollup is derived on read from goal_outcomes.tokens_used (no
  -- separate counter).
  budget_tokens INTEGER
);

CREATE TABLE IF NOT EXISTS goal_outcomes (
  outcome_id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL,
  motebit_id TEXT NOT NULL,
  ran_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  summary TEXT,
  tool_calls_made INTEGER NOT NULL DEFAULT 0,
  memories_formed INTEGER NOT NULL DEFAULT 0,
  error_message TEXT
);

CREATE TABLE IF NOT EXISTS approval_queue (
  approval_id TEXT PRIMARY KEY,
  motebit_id TEXT NOT NULL,
  goal_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  args_preview TEXT NOT NULL,
  args_hash TEXT NOT NULL,
  risk_level INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  resolved_at INTEGER,
  denied_reason TEXT
);

CREATE TABLE IF NOT EXISTS conversations (
  conversation_id TEXT PRIMARY KEY,
  motebit_id TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  title TEXT,
  summary TEXT,
  message_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS conversation_messages (
  message_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  motebit_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  tool_calls TEXT,
  tool_call_id TEXT,
  created_at INTEGER NOT NULL,
  token_estimate INTEGER NOT NULL DEFAULT 0,
  -- Sensitivity tier classified at write time. NULL on pre-phase-5 rows;
  -- the consolidation-cycle flush phase lazy-classifies on read per
  -- docs/doctrine/retention-policy.md §"Decision 6b". Migration v34 adds
  -- the column to existing installs.
  sensitivity TEXT
);

CREATE TABLE IF NOT EXISTS plans (
  plan_id TEXT PRIMARY KEY,
  goal_id TEXT NOT NULL,
  motebit_id TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  current_step_index INTEGER NOT NULL DEFAULT 0,
  total_steps INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS plan_steps (
  step_id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  description TEXT NOT NULL,
  prompt TEXT NOT NULL,
  depends_on TEXT NOT NULL DEFAULT '[]',
  optional INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  result_summary TEXT,
  error_message TEXT,
  tool_calls_made INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER,
  completed_at INTEGER,
  retry_count INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (plan_id) REFERENCES plans(plan_id)
);

CREATE TABLE IF NOT EXISTS gradient_snapshots (
  snapshot_id TEXT PRIMARY KEY,
  motebit_id TEXT NOT NULL,
  timestamp INTEGER NOT NULL,
  gradient REAL NOT NULL,
  delta REAL NOT NULL,
  knowledge_density REAL NOT NULL,
  knowledge_density_raw REAL NOT NULL,
  knowledge_quality REAL NOT NULL,
  graph_connectivity REAL NOT NULL,
  graph_connectivity_raw REAL NOT NULL,
  temporal_stability REAL NOT NULL,
  stats TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_trust (
  motebit_id TEXT NOT NULL,
  remote_motebit_id TEXT NOT NULL,
  trust_level TEXT NOT NULL DEFAULT 'unknown',
  public_key TEXT,
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  interaction_count INTEGER NOT NULL DEFAULT 0,
  notes TEXT,
  PRIMARY KEY (motebit_id, remote_motebit_id)
);
`;

// Base indexes — only reference columns that exist in SCHEMA_TABLES above.
// Indexes on migration-added columns are created in their respective migrations.
const SCHEMA_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_events_mote_clock ON events (motebit_id, version_clock);
CREATE INDEX IF NOT EXISTS idx_memory_nodes_mote ON memory_nodes (motebit_id);
CREATE INDEX IF NOT EXISTS idx_memory_edges_source ON memory_edges (source_id);
CREATE INDEX IF NOT EXISTS idx_memory_edges_target ON memory_edges (target_id);
CREATE INDEX IF NOT EXISTS idx_identities_owner ON identities (owner_id);
CREATE INDEX IF NOT EXISTS idx_audit_log_mote_ts ON audit_log (motebit_id, timestamp);
CREATE INDEX IF NOT EXISTS idx_tool_audit_turn ON tool_audit_log (turn_id);
-- audit-chain-2 — entry_id is the original tool call_id; we look up
-- by it occasionally for receipt-cross-references. No PRIMARY KEY
-- because entry_ids may collide if a chain is migrated from another
-- store (re-issued ids); seq is the durable monotonic identity.
CREATE INDEX IF NOT EXISTS idx_audit_chain_entry ON audit_chain (entry_id);
CREATE INDEX IF NOT EXISTS idx_audit_chain_ts ON audit_chain (timestamp);
CREATE INDEX IF NOT EXISTS idx_devices_motebit ON devices (motebit_id);
CREATE INDEX IF NOT EXISTS idx_devices_token ON devices (device_token);
CREATE INDEX IF NOT EXISTS idx_goals_motebit ON goals (motebit_id);
-- idx_goals_routine lives in migration #31 (line ~2817). It references
-- the migration-added routine_id column. Putting it here too crashes
-- initSchema on any production DB at user_version < 31 because
-- initSchema runs BEFORE migrations (line 2515 vs 2517). The "Base
-- indexes only reference columns that exist in SCHEMA_TABLES" rule on
-- line 244 is the architectural invariant. Deploy of 2293c7ed
-- (2026-04-17) violated it and crashed motebit-sync on Fly until 2026-04-18.
CREATE INDEX IF NOT EXISTS idx_goal_outcomes_goal ON goal_outcomes (goal_id, ran_at DESC);
CREATE INDEX IF NOT EXISTS idx_approval_queue_motebit_status ON approval_queue (motebit_id, status);
CREATE INDEX IF NOT EXISTS idx_conversations_motebit ON conversations (motebit_id, last_active_at DESC);
CREATE INDEX IF NOT EXISTS idx_conv_messages ON conversation_messages (conversation_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_plans_goal ON plans (goal_id);
CREATE INDEX IF NOT EXISTS idx_plan_steps_plan ON plan_steps (plan_id, ordinal ASC);
CREATE INDEX IF NOT EXISTS idx_gradient_motebit_ts ON gradient_snapshots (motebit_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_agent_trust_motebit ON agent_trust (motebit_id);
`;

function initSchema(db: DatabaseDriver): void {
  db.exec(SCHEMA_TABLES);
  db.exec(SCHEMA_INDEXES);
}

/**
 * How many undecryptable-event rows the store keeps per sync cursor key
 * (#868; `SKIPPED_SYNC_EVENTS_KEPT` in @motebit/sync-engine, spec
 * memory-delta §3.6). Older rows are pruned in the write that adds one;
 * `sync_skipped_totals` keeps the count of every skip.
 */
export const SKIPPED_SYNC_EVENTS_KEPT = 1000;

// === SqliteEventStore ===

export class SqliteEventStore implements EventStoreAdapter {
  private stmtGetLatestClock: PreparedStatement;
  private stmtTombstone: PreparedStatement;
  /** Event INSERTs prepared once per distinct SQL text (the payload expression varies). */
  private insertStmts = new Map<string, PreparedStatement>();

  constructor(private db: DatabaseDriver) {
    this.stmtGetLatestClock = db.prepare(
      `SELECT MAX(version_clock) as max_clock FROM events WHERE motebit_id = ?`,
    );
    this.stmtTombstone = db.prepare(
      `UPDATE events SET tombstoned = 1 WHERE event_id = ? AND motebit_id = ?`,
    );
    // Prepared now, not on first use: preparing validates the events schema
    // (e.g. a missing device_id column), so a broken file refuses at open.
    this.prepared(this.appendSql("?"));
    this.prepared(this.appendWithClockSql("?"));
  }

  /** The event INSERT, with `expr` as the payload value (storedPayloadSql). */
  private appendSql(expr: string): string {
    return `INSERT OR IGNORE INTO events (event_id, motebit_id, device_id, event_type, payload, version_clock, timestamp, tombstoned)
       VALUES (?, ?, ?, ?, ${expr}, ?, ?, ?)`;
  }

  /** The clock-assigning event INSERT, with `expr` as the payload value. */
  private appendWithClockSql(expr: string): string {
    // Atomic clock assignment: COALESCE(MAX(version_clock), 0) + 1 in a single INSERT
    // SQLite's single-writer model guarantees no concurrent INSERT can observe the same MAX.
    return `INSERT OR IGNORE INTO events (event_id, motebit_id, device_id, event_type, payload, version_clock, timestamp, tombstoned)
       VALUES (?, ?, ?, ?, ${expr}, (SELECT COALESCE(MAX(version_clock), 0) + 1 FROM events WHERE motebit_id = ?), ?, ?)`;
  }

  private prepared(sql: string): PreparedStatement {
    let stmt = this.insertStmts.get(sql);
    if (stmt === undefined) {
      stmt = this.db.prepare(sql);
      this.insertStmts.set(sql, stmt);
    }
    return stmt;
  }

  async append(entry: EventLogEntry): Promise<void> {
    // The stored payload is decided inside the INSERT (one statement, so
    // atomic): redacted when it carries a node in the deleted_memory_nodes
    // tombstone set (indexed lookup) — deleted-memory.ts in @motebit/event-log.
    // An event naming no node has the plain `?` expression.
    const payload = storedPayloadSql(entry);
    this.prepared(this.appendSql(payload.expr)).run(
      entry.event_id,
      entry.motebit_id,
      entry.device_id ?? null,
      entry.event_type,
      ...payload.params,
      entry.version_clock,
      entry.timestamp,
      entry.tombstoned ? 1 : 0,
    );
  }

  async appendWithClock(entry: Omit<EventLogEntry, "version_clock">): Promise<number> {
    // The payload is decided in the same statement (see append).
    const payload = storedPayloadSql(entry);
    this.prepared(this.appendWithClockSql(payload.expr)).run(
      entry.event_id,
      entry.motebit_id,
      entry.device_id ?? null,
      entry.event_type,
      ...payload.params,
      entry.motebit_id, // for the subquery WHERE clause
      entry.timestamp,
      entry.tombstoned ? 1 : 0,
    );
    // Return the assigned clock (the row we just inserted, or existing if deduped)
    const row = this.db
      .prepare("SELECT version_clock FROM events WHERE event_id = ?")
      .get(entry.event_id) as { version_clock: number } | undefined;
    return row?.version_clock ?? 0;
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

    const rows = this.db.prepare(sql).all(...params) as EventRow[];
    return rows.map(rowToEvent);
  }

  async getLatestClock(motebitId: string): Promise<number> {
    const row = this.stmtGetLatestClock.get(motebitId) as { max_clock: number | null };
    return row.max_clock ?? 0;
  }

  /**
   * The event-sync pull cursor (#868): the largest relay ingest sequence this
   * database has durably applied for the relay stream `key`, or null. Read
   * by `@motebit/sync-engine` (structurally — it is a `SyncSeqCursorStore`).
   */
  async getSyncSeqCursor(key: string): Promise<number | null> {
    const row = this.db
      .prepare("SELECT seq FROM sync_seq_cursors WHERE cursor_key = ?")
      .get(key) as { seq: number } | undefined;
    return row?.seq ?? null;
  }

  /** Cursor keys starting with `prefix` (#962: compaction reads every relay stream's push cursor). */
  async listSyncSeqCursorKeys(prefix: string): Promise<string[]> {
    const rows = this.db
      .prepare("SELECT cursor_key FROM sync_seq_cursors WHERE substr(cursor_key, 1, length(?)) = ?")
      .all(prefix, prefix) as Array<{ cursor_key: string }>;
    return rows.map((r) => r.cursor_key);
  }

  /** Record the pull cursor for `key`; called only after the pulled events were appended. */
  async setSyncSeqCursor(key: string, seq: number): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO sync_seq_cursors (cursor_key, seq, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (cursor_key) DO UPDATE SET seq = excluded.seq, updated_at = excluded.updated_at`,
      )
      .run(key, seq, Date.now());
  }

  /**
   * Record a pulled event the sync stream moved past because it could not
   * be decrypted (#868, v50). One transaction: the row (once per event_id),
   * the running total, and the prune to the newest `SKIPPED_SYNC_EVENTS_KEPT`
   * rows for this cursor key.
   */
  async recordSkippedSyncEvent(
    key: string,
    skipped: { event_id: string; seq: number | null; reason: string; detail?: string },
  ): Promise<void> {
    this.db.transaction(() => {
      const inserted = this.db
        .prepare(
          `INSERT OR IGNORE INTO sync_skipped_events (cursor_key, event_id, seq, reason, detail, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          key,
          skipped.event_id,
          skipped.seq,
          skipped.reason,
          skipped.detail ?? null,
          Date.now(),
        );
      if (inserted.changes === 0) return;
      this.db
        .prepare(
          `INSERT INTO sync_skipped_totals (cursor_key, total) VALUES (?, 1)
           ON CONFLICT (cursor_key) DO UPDATE SET total = total + 1`,
        )
        .run(key);
      this.db
        .prepare(
          `DELETE FROM sync_skipped_events WHERE cursor_key = ? AND rowid NOT IN (
             SELECT rowid FROM sync_skipped_events WHERE cursor_key = ? ORDER BY rowid DESC LIMIT ?
           )`,
        )
        .run(key, key, SKIPPED_SYNC_EVENTS_KEPT);
    });
  }

  /** Every undecryptable skip recorded for `key`, including rows since pruned (#868). */
  async countSkippedSyncEvents(key: string): Promise<number> {
    const row = this.db
      .prepare("SELECT total FROM sync_skipped_totals WHERE cursor_key = ?")
      .get(key) as { total: number } | undefined;
    return row?.total ?? 0;
  }

  /** The kept skipped-event rows for one relay stream, oldest first (#868). */
  async listSkippedSyncEvents(
    key: string,
  ): Promise<
    Array<{ event_id: string; seq: number | null; reason: string; detail: string | null }>
  > {
    return this.db
      .prepare(
        "SELECT event_id, seq, reason, detail FROM sync_skipped_events WHERE cursor_key = ? ORDER BY rowid",
      )
      .all(key) as Array<{
      event_id: string;
      seq: number | null;
      reason: string;
      detail: string | null;
    }>;
  }

  /**
   * Which of `eventIds` this store holds — by primary-key lookup, never a
   * scan of the log (#868: the sync pull dedups each page with this).
   */
  async getHeldEventIds(eventIds: readonly string[]): Promise<Set<string>> {
    const held = new Set<string>();
    for (let i = 0; i < eventIds.length; i += 500) {
      const chunk = eventIds.slice(i, i + 500);
      const rows = this.db
        .prepare(
          `SELECT event_id FROM events WHERE event_id IN (${chunk.map(() => "?").join(", ")})`,
        )
        .all(...chunk) as Array<{ event_id: string }>;
      for (const r of rows) held.add(r.event_id);
    }
    return held;
  }

  async tombstone(eventId: string, motebitId: string): Promise<void> {
    this.stmtTombstone.run(eventId, motebitId);
  }

  async compact(motebitId: string, beforeClock: number): Promise<number> {
    const info = this.db
      .prepare("DELETE FROM events WHERE motebit_id = ? AND version_clock <= ?")
      .run(motebitId, beforeClock);
    return info.changes;
  }

  async truncateBeforeHorizon(motebitId: string, horizonTs: number): Promise<number> {
    // `append_only_horizon` whole-prefix truncation per
    // docs/doctrine/retention-policy.md §"Decision 4". Strict less-than
    // — entries at exactly `horizonTs` survive (the cert records the
    // truncation of entries BEFORE the horizon, not physical erasure).
    const info = this.db
      .prepare("DELETE FROM events WHERE motebit_id = ? AND timestamp < ?")
      .run(motebitId, horizonTs);
    return info.changes;
  }

  async countEvents(motebitId: string): Promise<number> {
    const row = this.db
      .prepare("SELECT COUNT(*) as cnt FROM events WHERE motebit_id = ?")
      .get(motebitId) as { cnt: number };
    return row.cnt;
  }

  async redactMemoryContent(motebitId: string, nodeId: string): Promise<number> {
    // Deletion redaction (local DeleteManager and relay propagation): erase
    // the content an erased node left in stored memory_formed /
    // memory_consolidated events (see EventStoreAdapter doc). JS-parse
    // rather than SQL JSON1 so the operation is driver-agnostic
    // (better-sqlite3 and sql.js run it identically). Transactional —
    // the tombstone row, the select and the rewrites land atomically.
    // Encrypted payloads are opaque ciphertext and skipped by design.
    // Logical redaction only: the old bytes may survive in freed pages
    // and -wal copies (physical erasure is not claimed).
    let changed = 0;
    this.db.transaction(() => {
      // The tombstone set first: from here on every append redacts this
      // node at write time (storedPayloadSql), compaction or not.
      this.db.prepare(DELETED_NODE_INSERT_SQL).run(motebitId, nodeId);
      // Prefilter on a substring of the serialized node_id so a long-lived
      // motebit's full memory history isn't parsed per deletion. node_id
      // is a UUID, so false positives are ~zero; `redactPayloadForDeletedNode`
      // (memory_formed.content + memory_consolidated.reason) remains the
      // authority. Driver-agnostic (no JSON1).
      const rows = this.db.prepare(CONTENT_EVENTS_SQL).all(motebitId, nodeId) as {
        event_id: string;
        event_type: string;
        payload: string;
      }[];
      const update = this.db.prepare(
        "UPDATE events SET payload = ? WHERE event_id = ? AND motebit_id = ?",
      );
      for (const row of rows) {
        let payload: unknown;
        try {
          payload = JSON.parse(row.payload);
        } catch {
          continue;
        }
        const redacted = redactPayloadForDeletedNode(row.event_type, payload, nodeId);
        if (redacted === null) continue;
        update.run(JSON.stringify(redacted), row.event_id, motebitId);
        changed++;
      }
    });
    return changed;
  }
}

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

// === SqliteMemoryStorage ===

export class SqliteMemoryStorage implements MemoryStorageAdapter {
  private stmtSaveNode: PreparedStatement;
  private stmtGetNode: PreparedStatement;
  private stmtSaveEdge: PreparedStatement;
  private stmtGetEdges: PreparedStatement;
  private stmtTombstoneNode: PreparedStatement;
  private stmtGetAllNodes: PreparedStatement;
  private stmtPinNode: PreparedStatement;

  constructor(private db: DatabaseDriver) {
    this.stmtSaveNode = db.prepare(
      `INSERT OR REPLACE INTO memory_nodes
       (node_id, motebit_id, content, embedding, confidence, sensitivity, created_at, last_accessed, half_life, tombstoned, pinned, memory_type, valid_from, valid_until, source, source_turn_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtGetNode = db.prepare(`SELECT * FROM memory_nodes WHERE node_id = ?`);
    this.stmtSaveEdge = db.prepare(
      `INSERT OR REPLACE INTO memory_edges
       (edge_id, source_id, target_id, relation_type, weight, confidence)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    this.stmtGetEdges = db.prepare(
      `SELECT * FROM memory_edges WHERE source_id = ? OR target_id = ?`,
    );
    this.stmtTombstoneNode = db.prepare(`UPDATE memory_nodes SET tombstoned = 1 WHERE node_id = ?`);
    this.stmtGetAllNodes = db.prepare(`SELECT * FROM memory_nodes WHERE motebit_id = ?`);
    this.stmtPinNode = db.prepare(
      `UPDATE memory_nodes SET pinned = ? WHERE node_id = ? AND tombstoned = 0`,
    );
  }

  /** Whether app-level filters (min_confidence, sensitivity_filter) are needed */
  private needsAppFilter(query: MemoryQuery): boolean {
    return query.min_confidence !== undefined || query.sensitivity_filter !== undefined;
  }

  async saveNode(node: MemoryNode): Promise<void> {
    this.stmtSaveNode.run(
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
    );
  }

  async getNode(nodeId: string): Promise<MemoryNode | null> {
    const row = this.stmtGetNode.get(nodeId) as NodeRow | undefined;
    if (row === undefined) return null;
    return rowToNode(row);
  }

  async queryNodes(query: MemoryQuery): Promise<MemoryNode[]> {
    // Build SQL with conditions that can be pushed into the query
    const conditions: string[] = ["motebit_id = ?"];
    const params: unknown[] = [query.motebit_id];

    if (query.include_tombstoned !== true) {
      conditions.push("tombstoned = 0");
    }

    if (query.pinned !== undefined) {
      conditions.push("pinned = ?");
      params.push(query.pinned ? 1 : 0);
    }

    let sql = `SELECT * FROM memory_nodes WHERE ${conditions.join(" AND ")}`;

    // When limit is set, always ORDER BY last_accessed DESC and push a bounded LIMIT to SQL.
    // When app-level filters are needed, over-fetch with a generous cap so the filter
    // still has enough candidates after culling.
    if (query.limit !== undefined) {
      sql += " ORDER BY last_accessed DESC";
      if (this.needsAppFilter(query)) {
        sql += " LIMIT ?";
        params.push(Math.max(query.limit * 8, 200));
      } else {
        sql += " LIMIT ?";
        params.push(query.limit);
      }
    }

    const rows = this.db.prepare(sql).all(...params) as NodeRow[];
    let results = rows.map(rowToNode);

    // App-level filters: decay computation and sensitivity array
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
    this.stmtSaveEdge.run(
      edge.edge_id,
      edge.source_id,
      edge.target_id,
      edge.relation_type,
      edge.weight,
      edge.confidence,
    );
  }

  async getEdges(nodeId: string): Promise<MemoryEdge[]> {
    const rows = this.stmtGetEdges.all(nodeId, nodeId) as EdgeRow[];
    return rows.map(rowToEdge);
  }

  async tombstoneNode(nodeId: string): Promise<void> {
    this.stmtTombstoneNode.run(nodeId);
  }

  async tombstoneNodeOwned(nodeId: string, motebitId: string): Promise<boolean> {
    const info = this.db
      .prepare(`UPDATE memory_nodes SET tombstoned = 1 WHERE node_id = ? AND motebit_id = ?`)
      .run(nodeId, motebitId);
    return info.changes > 0;
  }

  async eraseNode(nodeId: string): Promise<void> {
    // Atomic: erase the node row and every edge referencing it.
    // mutable_pruning cert (decision 7) attests this erase ran, not physical erasure.
    this.db.transaction(() => {
      this.db
        .prepare(`DELETE FROM memory_edges WHERE source_id = ? OR target_id = ?`)
        .run(nodeId, nodeId);
      this.db.prepare(`DELETE FROM memory_nodes WHERE node_id = ?`).run(nodeId);
    });
  }

  async getAllNodes(motebitId: string): Promise<MemoryNode[]> {
    const rows = this.stmtGetAllNodes.all(motebitId) as NodeRow[];
    return rows.map(rowToNode);
  }

  async getAllEdges(motebitId: string): Promise<MemoryEdge[]> {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT e.* FROM memory_edges e
         INNER JOIN memory_nodes n ON (e.source_id = n.node_id OR e.target_id = n.node_id)
         WHERE n.motebit_id = ?`,
      )
      .all(motebitId) as EdgeRow[];
    return rows.map(rowToEdge);
  }

  async pinNode(nodeId: string, pinned: boolean): Promise<void> {
    this.stmtPinNode.run(pinned ? 1 : 0, nodeId);
  }
}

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
    // Provenance maps through the type guard: NULL and garbage both
    // become undefined (rendered as provenance "unknown") — deliberately
    // NOT the `?? "semantic"` defaulting pattern memory_type uses, because
    // a fabricated source is a trust claim, not a display default.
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

// === SqliteIdentityStorage ===

export class SqliteIdentityStorage implements IdentityStorage {
  private stmtSave: PreparedStatement;
  private stmtLoad: PreparedStatement;
  private stmtLoadByOwner: PreparedStatement;
  private stmtSaveDevice: PreparedStatement;
  private stmtLoadDevice: PreparedStatement;
  private stmtLoadDeviceByToken: PreparedStatement;
  private stmtListDevices: PreparedStatement;

  constructor(db: DatabaseDriver) {
    this.stmtSave = db.prepare(
      `INSERT OR REPLACE INTO identities (motebit_id, created_at, owner_id, version_clock)
       VALUES (?, ?, ?, ?)`,
    );
    this.stmtLoad = db.prepare(`SELECT * FROM identities WHERE motebit_id = ?`);
    this.stmtLoadByOwner = db.prepare(`SELECT * FROM identities WHERE owner_id = ? LIMIT 1`);
    this.stmtSaveDevice = db.prepare(
      `INSERT OR REPLACE INTO devices (device_id, motebit_id, device_token, public_key, registered_at, device_name, hardware_attestation_credential)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtLoadDevice = db.prepare(`SELECT * FROM devices WHERE device_id = ?`);
    this.stmtLoadDeviceByToken = db.prepare(`SELECT * FROM devices WHERE device_token = ?`);
    this.stmtListDevices = db.prepare(`SELECT * FROM devices WHERE motebit_id = ?`);
  }

  async save(identity: MotebitIdentity): Promise<void> {
    this.stmtSave.run(
      identity.motebit_id,
      identity.created_at,
      identity.owner_id,
      identity.version_clock,
    );
  }

  async load(motebitId: string): Promise<MotebitIdentity | null> {
    const row = this.stmtLoad.get(motebitId) as IdentityRow | undefined;
    if (row === undefined) return null;
    return rowToIdentity(row);
  }

  async loadByOwner(ownerId: string): Promise<MotebitIdentity | null> {
    const row = this.stmtLoadByOwner.get(ownerId) as IdentityRow | undefined;
    if (row === undefined) return null;
    return rowToIdentity(row);
  }

  async saveDevice(device: DeviceRegistration): Promise<void> {
    this.stmtSaveDevice.run(
      device.device_id,
      device.motebit_id,
      device.device_token ?? "",
      device.public_key,
      device.registered_at,
      device.device_name ?? null,
      device.hardware_attestation_credential ?? null,
    );
  }

  async loadDevice(deviceId: string): Promise<DeviceRegistration | null> {
    const row = this.stmtLoadDevice.get(deviceId) as DeviceRow | undefined;
    if (row === undefined) return null;
    return rowToDevice(row);
  }

  async loadDeviceByToken(token: string): Promise<DeviceRegistration | null> {
    const row = this.stmtLoadDeviceByToken.get(token) as DeviceRow | undefined;
    if (row === undefined) return null;
    return rowToDevice(row);
  }

  async listDevices(motebitId: string): Promise<DeviceRegistration[]> {
    const rows = this.stmtListDevices.all(motebitId) as DeviceRow[];
    return rows.map(rowToDevice);
  }
}

interface IdentityRow {
  motebit_id: string;
  created_at: number;
  owner_id: string;
  version_clock: number;
}

function rowToIdentity(row: IdentityRow): MotebitIdentity {
  return {
    motebit_id: row.motebit_id,
    created_at: row.created_at,
    owner_id: row.owner_id,
    version_clock: row.version_clock,
  };
}

interface DeviceRow {
  device_id: string;
  motebit_id: string;
  device_token: string;
  public_key: string;
  registered_at: number;
  device_name: string | null;
  hardware_attestation_credential: string | null;
}

function rowToDevice(row: DeviceRow): DeviceRegistration {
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
  if (row.hardware_attestation_credential !== null) {
    device.hardware_attestation_credential = row.hardware_attestation_credential;
  }
  return device;
}

// === SqliteAuditLog ===

export class SqliteAuditLog implements AuditLogAdapter {
  private stmtRecord: PreparedStatement;

  constructor(private db: DatabaseDriver) {
    this.stmtRecord = db.prepare(
      `INSERT INTO audit_log (audit_id, motebit_id, timestamp, action, target_type, target_id, details)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
  }

  async record(entry: AuditRecord): Promise<void> {
    this.stmtRecord.run(
      entry.audit_id,
      entry.motebit_id,
      entry.timestamp,
      entry.action,
      entry.target_type,
      entry.target_id,
      JSON.stringify(entry.details),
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

    // Match InMemoryAuditLog: return last N records (slice from end)
    const sql = `SELECT * FROM audit_log WHERE ${conditions.join(" AND ")} ORDER BY timestamp ASC`;

    const rows = this.db.prepare(sql).all(...params) as AuditRow[];
    let results = rows.map(rowToAudit);

    if (options.limit !== undefined) {
      results = results.slice(-options.limit);
    }

    return results;
  }
}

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

// === SqliteStateSnapshot ===

export class SqliteStateSnapshot {
  private stmtSave: PreparedStatement;
  private stmtLoad: PreparedStatement;
  private stmtLoadClock: PreparedStatement;

  constructor(db: DatabaseDriver) {
    this.stmtSave = db.prepare(
      `INSERT OR REPLACE INTO state_snapshots (motebit_id, state_json, updated_at, version_clock)
       VALUES (?, ?, ?, ?)`,
    );
    this.stmtLoad = db.prepare(`SELECT state_json FROM state_snapshots WHERE motebit_id = ?`);
    this.stmtLoadClock = db.prepare(
      `SELECT version_clock FROM state_snapshots WHERE motebit_id = ?`,
    );
  }

  saveState(motebitId: string, stateJson: string, versionClock?: number): void {
    this.stmtSave.run(motebitId, stateJson, Date.now(), versionClock ?? 0);
  }

  loadState(motebitId: string): string | null {
    const row = this.stmtLoad.get(motebitId) as { state_json: string } | undefined;
    if (row === undefined) return null;
    return row.state_json;
  }

  getSnapshotClock(motebitId: string): number {
    const row = this.stmtLoadClock.get(motebitId) as { version_clock: number } | undefined;
    return row?.version_clock ?? 0;
  }
}

// === SqliteToolAuditSink ===

interface ToolAuditRow {
  call_id: string;
  turn_id: string;
  run_id: string | null;
  tool: string;
  args: string;
  decision: string;
  result: string | null;
  injection: string | null;
  cost_units: number;
  timestamp: number;
  sensitivity: string | null;
}

function rowToToolAudit(row: ToolAuditRow): ToolAuditEntry {
  const entry: ToolAuditEntry = {
    callId: row.call_id,
    turnId: row.turn_id,
    tool: row.tool,
    args: JSON.parse(row.args) as Record<string, unknown>,
    decision: JSON.parse(row.decision) as PolicyDecision,
    result: row.result
      ? (JSON.parse(row.result) as { ok: boolean; durationMs: number })
      : undefined,
    timestamp: row.timestamp,
  };
  if (row.run_id !== null) {
    entry.runId = row.run_id;
  }
  if (row.injection !== null) {
    entry.injection = JSON.parse(row.injection) as ToolAuditEntry["injection"];
  }
  if (row.cost_units > 0) {
    entry.costUnits = row.cost_units;
  }
  if (row.sensitivity !== null) {
    entry.sensitivity = row.sensitivity as SensitivityLevel;
  }
  return entry;
}

export class SqliteToolAuditSink implements AuditLogSink {
  private stmtAppend: PreparedStatement;
  private stmtQueryTurn: PreparedStatement;
  private stmtQueryRunId: PreparedStatement;
  private stmtGetAll: PreparedStatement;
  private stmtStatsSince: PreparedStatement;

  constructor(private db: DatabaseDriver) {
    this.stmtAppend = db.prepare(
      `INSERT OR REPLACE INTO tool_audit_log (call_id, turn_id, run_id, tool, args, decision, result, injection, cost_units, timestamp, sensitivity)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtQueryTurn = db.prepare(
      `SELECT * FROM tool_audit_log WHERE turn_id = ? ORDER BY timestamp ASC`,
    );
    this.stmtQueryRunId = db.prepare(
      `SELECT * FROM tool_audit_log WHERE run_id = ? ORDER BY timestamp ASC`,
    );
    this.stmtGetAll = db.prepare(`SELECT * FROM tool_audit_log ORDER BY timestamp ASC`);
    this.stmtStatsSince = db.prepare(
      `SELECT
        COUNT(DISTINCT turn_id) as distinct_turns,
        COUNT(*) as total,
        SUM(CASE WHEN json_extract(decision, '$.allowed') = 0 THEN 1 ELSE 0 END) as blocked,
        SUM(CASE WHEN json_extract(result, '$.ok') = 1 THEN 1 ELSE 0 END) as succeeded,
        SUM(CASE WHEN json_extract(result, '$.ok') = 0 THEN 1 ELSE 0 END) as failed
       FROM tool_audit_log WHERE timestamp > ?`,
    );
  }

  append(entry: ToolAuditEntry): void {
    this.stmtAppend.run(
      entry.callId,
      entry.turnId,
      entry.runId ?? null,
      entry.tool,
      JSON.stringify(entry.args),
      JSON.stringify(entry.decision),
      entry.result ? JSON.stringify(entry.result) : null,
      entry.injection ? JSON.stringify(entry.injection) : null,
      entry.costUnits ?? 0,
      entry.timestamp,
      entry.sensitivity ?? null,
    );
  }

  /** Update the recorded row's result in place; the decision as recorded is kept. */
  complete(entry: ToolAuditEntry): void {
    const info = this.db
      .prepare(`UPDATE tool_audit_log SET result = ?, timestamp = ? WHERE call_id = ?`)
      .run(entry.result ? JSON.stringify(entry.result) : null, entry.timestamp, entry.callId);
    if (info.changes === 0) this.append(entry);
  }

  enumerateForFlush(beforeTimestamp: number): ToolAuditEntry[] {
    const rows = this.db
      .prepare(`SELECT * FROM tool_audit_log WHERE timestamp < ? ORDER BY timestamp ASC`)
      .all(beforeTimestamp) as ToolAuditRow[];
    return rows.map(rowToToolAudit);
  }

  erase(callId: string): void {
    this.db.prepare(`DELETE FROM tool_audit_log WHERE call_id = ?`).run(callId);
  }

  query(turnId: string): ToolAuditEntry[] {
    const rows = this.stmtQueryTurn.all(turnId) as ToolAuditRow[];
    return rows.map(rowToToolAudit);
  }

  getAll(): ToolAuditEntry[] {
    const rows = this.stmtGetAll.all() as ToolAuditRow[];
    return rows.map(rowToToolAudit);
  }

  queryStatsSince(afterTimestamp: number): AuditStatsSince {
    const row = this.stmtStatsSince.get(afterTimestamp) as
      | {
          distinct_turns: number;
          total: number;
          blocked: number;
          succeeded: number;
          failed: number;
        }
      | undefined;
    if (!row) {
      return { distinctTurns: 0, totalToolCalls: 0, succeeded: 0, blocked: 0, failed: 0 };
    }
    return {
      distinctTurns: row.distinct_turns ?? 0,
      totalToolCalls: row.total ?? 0,
      succeeded: row.succeeded ?? 0,
      blocked: row.blocked ?? 0,
      failed: row.failed ?? 0,
    };
  }

  queryByRunId(runId: string): ToolAuditEntry[] {
    const rows = this.stmtQueryRunId.all(runId) as ToolAuditRow[];
    return rows.map(rowToToolAudit);
  }
}

// === Goal Store ===

export type GoalMode = "recurring" | "once";
export type GoalStatus = "active" | "completed" | "failed" | "paused" | "budget_exhausted";

export interface Goal {
  goal_id: string;
  motebit_id: string;
  prompt: string;
  interval_ms: number;
  last_run_at: number | null;
  enabled: boolean;
  created_at: number;
  mode: GoalMode;
  status: GoalStatus;
  parent_goal_id: string | null;
  max_retries: number;
  consecutive_failures: number;
  /** Max wall-clock time per run in ms. null = use scheduler default. */
  wall_clock_ms: number | null;
  /** Project ID for grouping related goals. Goals with same project_id share context. */
  project_id: string | null;
  /**
   * v1 axis of the multi-dimensional bounded-commitment envelope per
   * `docs/doctrine/panel-temporal-registers.md` §"Bounded commitment is
   * multi-dimensional". Token cap on inference work; `null` or absent
   * = no cap on this axis. Migration #36.
   *
   * Tokens is the only doctrinally-clean axis available today
   * (universal across motebit-cloud / BYOK / on-device — a USD field
   * would bake cloud-mode assumptions into the goal record) and
   * captures the dominant cost slice. Future axes — voice_seconds,
   * tool_calls, wall_clock_ms — land as additive sibling columns on
   * this table and as additive entries on the `GoalBudgetAxis` closed
   * union in `@motebit/runtime`; this column is not renamed.
   *
   * The runtime calls `checkGoalBudget` (from `@motebit/runtime`) with
   * the cap + `getSpentTokens(goalId)` before each fire; on
   * first-axis-exhausted the goal pauses with `status='budget_exhausted'`.
   * Optional on the interface so legacy creators don't need to know
   * about budgets; the row mapper normalizes missing to null.
   */
  budget_tokens?: number | null;
  /**
   * Declarative-routine metadata. Present when this goal was compiled from a
   * `motebit.yaml` routine via `motebit up`; null/undefined for goals added
   * imperatively. Optional on the interface so existing callers (tests,
   * `motebit goal add`, scheduler-internal creators) don't need to know
   * about routines; the row mapper normalizes missing fields to null.
   * `routine_id` is the stable yaml key; `routine_source` is the absolute
   * yaml path; `routine_hash` is the SHA-256-truncated hash of the canonical
   * routine JSON so `up` can detect which routines changed without rerunning
   * unchanged ones.
   */
  routine_id?: string | null;
  routine_source?: string | null;
  routine_hash?: string | null;
  /**
   * The tier the goal's text was written at (the owner's session tier, or
   * the run that wrote a sub-goal). A scheduled run sends at no lower tier;
   * absent = legacy (`goalTextSensitivity` in @motebit/runtime). Migration #52.
   */
  sensitivity?: SensitivityLevel | null;
}

/**
 * A goal as WRITTEN: the tier its text was written at is required. `Goal`
 * keeps `sensitivity` optional because a legacy row read back has none.
 */
export type StampedGoal = Goal & { sensitivity: SensitivityLevel };

/** An outcome as WRITTEN: the tier of the run that produced it is required. */
export type StampedGoalOutcome = GoalOutcome & { sensitivity: SensitivityLevel };

function assertWriteStamp(what: string, stamp: unknown): void {
  if (!isSensitivityLevel(stamp)) {
    throw new Error(
      `Cannot write a ${what} row without a sensitivity stamp (got ${String(stamp)})`,
    );
  }
}

interface GoalRow {
  goal_id: string;
  motebit_id: string;
  prompt: string;
  interval_ms: number;
  last_run_at: number | null;
  enabled: number;
  created_at: number;
  mode: string;
  status: string;
  parent_goal_id: string | null;
  max_retries: number;
  consecutive_failures: number;
  wall_clock_ms: number | null;
  project_id: string | null;
  routine_id: string | null;
  routine_source: string | null;
  routine_hash: string | null;
  budget_tokens: number | null;
  sensitivity?: string | null;
}

function rowToGoal(row: GoalRow): Goal {
  return {
    goal_id: row.goal_id,
    motebit_id: row.motebit_id,
    prompt: row.prompt,
    interval_ms: row.interval_ms,
    last_run_at: row.last_run_at,
    enabled: row.enabled === 1,
    created_at: row.created_at,
    mode: (row.mode ?? "recurring") as GoalMode,
    status: (row.status ?? "active") as GoalStatus,
    parent_goal_id: row.parent_goal_id,
    max_retries: row.max_retries ?? 3,
    consecutive_failures: row.consecutive_failures ?? 0,
    wall_clock_ms: row.wall_clock_ms ?? null,
    project_id: row.project_id ?? null,
    routine_id: row.routine_id ?? null,
    routine_source: row.routine_source ?? null,
    routine_hash: row.routine_hash ?? null,
    budget_tokens: row.budget_tokens ?? null,
    ...(isSensitivityLevel(row.sensitivity) ? { sensitivity: row.sensitivity } : {}),
  };
}

export class SqliteGoalStore {
  private stmtAdd: PreparedStatement;
  private stmtRemove: PreparedStatement;
  private stmtList: PreparedStatement;
  private stmtGet: PreparedStatement;
  private stmtUpdateLastRun: PreparedStatement;
  private stmtSetEnabled: PreparedStatement;
  private stmtSetStatus: PreparedStatement;
  private stmtIncrementFailures: PreparedStatement;
  private stmtResetFailures: PreparedStatement;
  private stmtListChildren: PreparedStatement;
  private stmtListByProject: PreparedStatement;

  private stmtSetBudget: PreparedStatement;
  private stmtSpentTokens: PreparedStatement;

  constructor(db: DatabaseDriver) {
    this.stmtAdd = db.prepare(
      `INSERT OR REPLACE INTO goals (goal_id, motebit_id, prompt, interval_ms, last_run_at, enabled, created_at, mode, status, parent_goal_id, max_retries, consecutive_failures, wall_clock_ms, project_id, routine_id, routine_source, routine_hash, budget_tokens, sensitivity)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, (SELECT sensitivity FROM goals WHERE goal_id = ?)))`,
    );
    this.stmtRemove = db.prepare(`DELETE FROM goals WHERE goal_id = ?`);
    this.stmtList = db.prepare(`SELECT * FROM goals WHERE motebit_id = ? ORDER BY created_at ASC`);
    this.stmtGet = db.prepare(`SELECT * FROM goals WHERE goal_id = ?`);
    this.stmtUpdateLastRun = db.prepare(`UPDATE goals SET last_run_at = ? WHERE goal_id = ?`);
    this.stmtSetEnabled = db.prepare(`UPDATE goals SET enabled = ?, status = ? WHERE goal_id = ?`);
    this.stmtSetStatus = db.prepare(`UPDATE goals SET status = ? WHERE goal_id = ?`);
    this.stmtIncrementFailures = db.prepare(
      `UPDATE goals SET consecutive_failures = consecutive_failures + 1 WHERE goal_id = ?`,
    );
    this.stmtResetFailures = db.prepare(
      `UPDATE goals SET consecutive_failures = 0 WHERE goal_id = ?`,
    );
    this.stmtListChildren = db.prepare(
      `SELECT * FROM goals WHERE parent_goal_id = ? ORDER BY created_at ASC`,
    );
    this.stmtListByProject = db.prepare(
      `SELECT * FROM goals WHERE project_id = ? AND motebit_id = ? ORDER BY created_at ASC`,
    );
    this.stmtSetBudget = db.prepare(`UPDATE goals SET budget_tokens = ? WHERE goal_id = ?`);
    // Sum tokens_used across the goal's outcomes. COALESCE gives 0 for
    // goals with no outcomes yet (NULL → 0). This is the canonical
    // spent-rollup query — derived on read, no maintained counter to
    // drift. Migration #11 added the column; pre-#11 outcomes carry
    // tokens_used = NULL and contribute 0 to the rollup, which is the
    // correct semantic (we don't know what they consumed).
    this.stmtSpentTokens = db.prepare(
      `SELECT COALESCE(SUM(tokens_used), 0) AS spent FROM goal_outcomes WHERE goal_id = ?`,
    );
  }

  /**
   * Write a goal row. The stamp is required by type (`StampedGoal`) and
   * checked here: an unstamped row would take the legacy rule meant only
   * for rows that pre-date migration #52 (`goalTextSensitivity` in
   * @motebit/runtime).
   */
  add(goal: StampedGoal): void {
    assertWriteStamp("goal", goal.sensitivity);
    this.stmtAdd.run(
      goal.goal_id,
      goal.motebit_id,
      goal.prompt,
      goal.interval_ms,
      goal.last_run_at,
      goal.enabled ? 1 : 0,
      goal.created_at,
      goal.mode ?? "recurring",
      goal.status ?? "active",
      goal.parent_goal_id ?? null,
      goal.max_retries ?? 3,
      goal.consecutive_failures ?? 0,
      goal.wall_clock_ms ?? null,
      goal.project_id ?? null,
      goal.routine_id ?? null,
      goal.routine_source ?? null,
      goal.routine_hash ?? null,
      goal.budget_tokens ?? null,
      goal.sensitivity,
      goal.goal_id,
    );
  }

  /**
   * Set the per-goal token budget cap. `null` clears the cap (goal
   * runs unbounded again). Idempotent; the runtime cap-check runs on
   * fire and lifts the `budget_exhausted` status as soon as `spent <
   * budget` again — i.e. raising the cap auto-resumes a paused goal
   * the next tick.
   */
  setBudgetTokens(goalId: string, budgetTokens: number | null): void {
    this.stmtSetBudget.run(budgetTokens, goalId);
  }

  /**
   * Total tokens consumed across all runs of `goalId`. Sums
   * `goal_outcomes.tokens_used`; pre-#11 outcomes (column NULL)
   * contribute 0 because we don't know what they cost.
   */
  getSpentTokens(goalId: string): number {
    const row = this.stmtSpentTokens.get(goalId) as { spent: number } | undefined;
    return row?.spent ?? 0;
  }

  remove(goalId: string): void {
    this.stmtRemove.run(goalId);
  }

  get(goalId: string): Goal | null {
    const row = this.stmtGet.get(goalId) as GoalRow | undefined;
    if (row === undefined) return null;
    return rowToGoal(row);
  }

  list(motebitId: string): Goal[] {
    const rows = this.stmtList.all(motebitId) as GoalRow[];
    return rows.map(rowToGoal);
  }

  listChildren(parentGoalId: string): Goal[] {
    const rows = this.stmtListChildren.all(parentGoalId) as GoalRow[];
    return rows.map(rowToGoal);
  }

  listByProject(projectId: string, motebitId: string): Goal[] {
    const rows = this.stmtListByProject.all(projectId, motebitId) as GoalRow[];
    return rows.map(rowToGoal);
  }

  updateLastRun(goalId: string, timestamp: number): void {
    this.stmtUpdateLastRun.run(timestamp, goalId);
  }

  setEnabled(goalId: string, enabled: boolean): void {
    this.stmtSetEnabled.run(enabled ? 1 : 0, enabled ? "active" : "paused", goalId);
  }

  setStatus(goalId: string, status: GoalStatus): void {
    this.stmtSetStatus.run(status, goalId);
  }

  incrementFailures(goalId: string): void {
    this.stmtIncrementFailures.run(goalId);
  }

  resetFailures(goalId: string): void {
    this.stmtResetFailures.run(goalId);
  }
}

// === Goal Outcome Store ===

export interface GoalOutcome {
  outcome_id: string;
  goal_id: string;
  motebit_id: string;
  ran_at: number;
  /**
   * `partial` (migration #43 era): the human's decision on a paused call was
   * applied after a restart — the one approved action ran (or was refused)
   * but the goal's REMAINING work was not resumed. Structurally distinct
   * from `completed` so no projection counts it as goal success.
   */
  status: "completed" | "failed" | "suspended" | "partial";
  summary: string | null;
  tool_calls_made: number;
  memories_formed: number;
  error_message: string | null;
  tokens_used?: number;
  /**
   * The run that produced this outcome.
   *
   * A field, not the id: live paths set `outcome_id = run_id` while the
   * recovery paths mint a fresh id on purpose, so id-equality found only
   * half the outcomes from a run.
   */
  run_id?: string;
  /**
   * The result text WHOLE, not the 500-character `summary`.
   *
   * `summary` is for a table row; this is the artifact. A daemon that
   * kept only the summary discarded the thing it had just produced, so
   * there was nothing left to sign and nothing for a returning owner to
   * read.
   */
  response_full?: string;
  /**
   * The serialized `ContentArtifactManifest` over `response_full`, or
   * absent when this surface could not sign (no identity loaded).
   *
   * Absent means unsigned, and every reader must say so rather than
   * imply a signature it does not have.
   */
  signed_manifest?: string;
  /**
   * The tier of the run that produced this outcome (`GoalRun.outcomeSensitivity`
   * in @motebit/runtime). Its summary / error text enters a later run only
   * at a send tier that permits it; absent = legacy, held at secret.
   * Migration #52.
   */
  sensitivity?: SensitivityLevel;
}

interface GoalOutcomeRow {
  outcome_id: string;
  goal_id: string;
  motebit_id: string;
  ran_at: number;
  status: string;
  summary: string | null;
  tool_calls_made: number;
  memories_formed: number;
  error_message: string | null;
  tokens_used: number | null;
  response_full: string | null;
  signed_manifest: string | null;
  run_id: string | null;
  sensitivity?: string | null;
}

function rowToGoalOutcome(row: GoalOutcomeRow): GoalOutcome {
  return {
    outcome_id: row.outcome_id,
    goal_id: row.goal_id,
    motebit_id: row.motebit_id,
    ran_at: row.ran_at,
    status: row.status as GoalOutcome["status"],
    summary: row.summary,
    tool_calls_made: row.tool_calls_made,
    memories_formed: row.memories_formed,
    error_message: row.error_message,
    ...(row.tokens_used != null ? { tokens_used: row.tokens_used } : {}),
    ...(row.run_id != null ? { run_id: row.run_id } : {}),
    ...(row.response_full != null ? { response_full: row.response_full } : {}),
    ...(row.signed_manifest != null ? { signed_manifest: row.signed_manifest } : {}),
    ...(isSensitivityLevel(row.sensitivity) ? { sensitivity: row.sensitivity } : {}),
  };
}

export class SqliteGoalOutcomeStore {
  private stmtAdd: PreparedStatement;
  private stmtGet: PreparedStatement;
  private stmtForRun: PreparedStatement;
  private stmtListForGoal: PreparedStatement;
  private stmtListRecent: PreparedStatement;

  constructor(db: DatabaseDriver) {
    this.stmtAdd = db.prepare(
      `INSERT OR REPLACE INTO goal_outcomes
       (outcome_id, goal_id, motebit_id, ran_at, status, summary, tool_calls_made, memories_formed, error_message, tokens_used, response_full, signed_manifest, run_id, sensitivity)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtGet = db.prepare(`SELECT * FROM goal_outcomes WHERE outcome_id = ?`);
    this.stmtForRun = db.prepare(
      `SELECT * FROM goal_outcomes WHERE run_id = ? ORDER BY ran_at DESC`,
    );
    this.stmtListForGoal = db.prepare(
      `SELECT * FROM goal_outcomes WHERE goal_id = ? ORDER BY ran_at DESC LIMIT ?`,
    );
    this.stmtListRecent = db.prepare(
      `SELECT * FROM goal_outcomes WHERE motebit_id = ? ORDER BY ran_at DESC LIMIT ?`,
    );
  }

  /**
   * Write an outcome row, stamped with the tier of the run that produced it
   * (`StampedGoalOutcome`; checked here). Unknown provenance is stamped
   * `secret` by the caller, never left absent.
   */
  add(outcome: StampedGoalOutcome): void {
    assertWriteStamp("goal outcome", outcome.sensitivity);
    this.stmtAdd.run(
      outcome.outcome_id,
      outcome.goal_id,
      outcome.motebit_id,
      outcome.ran_at,
      outcome.status,
      outcome.summary,
      outcome.tool_calls_made,
      outcome.memories_formed,
      outcome.error_message,
      outcome.tokens_used ?? null,
      outcome.response_full ?? null,
      outcome.signed_manifest ?? null,
      outcome.run_id ?? null,
      outcome.sensitivity,
    );
  }

  /**
   * One outcome by id. Indexed, so a reader never has to decide how far
   * back to look — a windowed scan reports "no outcome" for a row that
   * exists just outside the window, which on this table means telling
   * someone their run produced nothing when it produced and signed a
   * result.
   */
  get(outcomeId: string): GoalOutcome | null {
    const row = this.stmtGet.get(outcomeId) as GoalOutcomeRow | undefined;
    return row === undefined ? null : rowToGoalOutcome(row);
  }

  /**
   * Every outcome a run produced, newest first. The reader's question is
   * "what came of this run", and it must not depend on which code path
   * happened to close it.
   */
  listForRun(runId: string): GoalOutcome[] {
    return (this.stmtForRun.all(runId) as GoalOutcomeRow[]).map(rowToGoalOutcome);
  }

  listForGoal(goalId: string, limit = 10): GoalOutcome[] {
    const rows = this.stmtListForGoal.all(goalId, limit) as GoalOutcomeRow[];
    return rows.map(rowToGoalOutcome);
  }

  listRecent(motebitId: string, limit = 10): GoalOutcome[] {
    const rows = this.stmtListRecent.all(motebitId, limit) as GoalOutcomeRow[];
    return rows.map(rowToGoalOutcome);
  }
}

// === Run evidence (what a returning owner can re-check) ===

interface RunEvidenceRow {
  evidence_id: string;
  run_id: string | null;
  turn_id: string;
  call_id: string;
  tool: string;
  kind: string;
  ref: string;
  digest_algorithm: string | null;
  digest_value: string | null;
  projection: string | null;
  projection_class: string | null;
  span: string | null;
  withheld_reason: string | null;
  locator_start: number | null;
  locator_end: number | null;
  recorded_at: number;
}

function rowToRunEvidence(row: RunEvidenceRow): RunEvidenceEntry {
  // A withheld row is a refusal, not a pointer: it carries no digest,
  // no span and no source, so it reads back as a bare `EvidenceRef`
  // with the reason attached — the protocol's own back-compat shape for
  // a producer that has nothing it can back.
  if (row.withheld_reason != null) {
    return {
      evidence_id: row.evidence_id,
      ...(row.run_id != null ? { run_id: row.run_id } : {}),
      turn_id: row.turn_id,
      call_id: row.call_id,
      tool: row.tool,
      recorded_at: row.recorded_at,
      evidence: { kind: row.kind, ref: row.ref },
      withheld_reason: row.withheld_reason as RunEvidenceWithheldReason,
    };
  }
  return {
    evidence_id: row.evidence_id,
    ...(row.run_id != null ? { run_id: row.run_id } : {}),
    turn_id: row.turn_id,
    call_id: row.call_id,
    tool: row.tool,
    recorded_at: row.recorded_at,
    evidence: {
      kind: row.kind,
      ref: row.ref,
      provenance: {
        digest: {
          // Carried as stored. The law compares the digest VALUE and
          // does not dispatch on the algorithm, so a row written by a
          // future producer under another algorithm reads back
          // faithfully and fails the re-check rather than being
          // silently relabelled here.
          algorithm: row.digest_algorithm as DigestAlgorithm,
          value: row.digest_value ?? "",
        },
        ...(row.projection != null ? { projection: row.projection } : {}),
        ...(row.projection_class != null
          ? { projectionClass: row.projection_class as ProjectionClass }
          : {}),
        span: row.span ?? "",
        ...(row.locator_start != null && row.locator_end != null
          ? { locator: { start: row.locator_start, end: row.locator_end } }
          : {}),
      },
    },
  };
}

/**
 * Durable run evidence (migration #47). Implements `RunEvidenceSink`.
 *
 * Append-only by construction: there is no update statement. A pointer
 * is a record of what was read at a moment, and a record that can be
 * edited after the fact is not evidence.
 */
export class SqliteRunEvidenceStore implements RunEvidenceSink {
  private stmtRecord: PreparedStatement;
  private stmtListForRun: PreparedStatement;
  private stmtEraseForCall: PreparedStatement;
  private stmtStale: PreparedStatement;
  private stmtCountForCall: PreparedStatement;

  constructor(db: DatabaseDriver) {
    this.stmtRecord = db.prepare(
      // Plain INSERT. `OR IGNORE` bought no dedup here — the primary key
      // is a fresh uuid per call, so it can never collide — while
      // silently swallowing a NOT NULL violation, which would drop the
      // row and leave a reader saying "none recorded" about evidence
      // that was produced. That is the one failure this record must not
      // have, so a broken write raises instead.
      `INSERT INTO run_evidence
       (evidence_id, run_id, turn_id, call_id, tool, kind, ref,
        digest_algorithm, digest_value, projection, projection_class,
        span, locator_start, locator_end, recorded_at, withheld_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtListForRun = db.prepare(
      `SELECT * FROM run_evidence WHERE run_id = ? ORDER BY recorded_at ASC`,
    );
    this.stmtEraseForCall = db.prepare(`DELETE FROM run_evidence WHERE call_id = ?`);
    this.stmtCountForCall = db.prepare(`SELECT COUNT(*) AS n FROM run_evidence WHERE call_id = ?`);
    this.stmtStale = db.prepare(`SELECT DISTINCT call_id FROM run_evidence WHERE recorded_at < ?`);
  }

  record(entry: RunEvidenceEntry): void {
    const p = entry.evidence.provenance;
    if (entry.withheld_reason != null) {
      // A refusal. Written with no digest, no span and no source — the
      // whole point is that nothing retrieved is kept — so that a reader
      // can tell "we would not keep this" from "nothing was read".
      this.stmtRecord.run(
        entry.evidence_id,
        entry.run_id ?? null,
        entry.turn_id,
        entry.call_id,
        entry.tool,
        entry.evidence.kind,
        entry.evidence.ref,
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        entry.recorded_at,
        entry.withheld_reason,
      );
      return;
    }
    if (p == null) {
      // Raised, not returned. `provenance` is optional on the carrier,
      // so this is a legal entry — and silently dropping it is exactly
      // the "none recorded about evidence that was produced" failure
      // this store chose a plain INSERT to avoid, two lines below its
      // own comment saying so.
      throw new Error(
        "refusing to record a run-evidence entry with no provenance — there is nothing re-checkable in it, and storing it silently would report as absence what was actually produced",
      );
    }
    this.stmtRecord.run(
      entry.evidence_id,
      entry.run_id ?? null,
      entry.turn_id,
      entry.call_id,
      entry.tool,
      entry.evidence.kind,
      entry.evidence.ref,
      p.digest.algorithm,
      p.digest.value,
      p.projection ?? null,
      p.projectionClass ?? null,
      p.span,
      p.locator?.start ?? null,
      p.locator?.end ?? null,
      entry.recorded_at,
      null,
    );
  }

  listForRun(runId: string): RunEvidenceEntry[] {
    return (this.stmtListForRun.all(runId) as RunEvidenceRow[]).map(rowToRunEvidence);
  }

  /**
   * Physical removal of every pointer beside one tool call — the storage
   * operation behind the flush's deletion certificate. Also the only
   * path that reaches rows written outside a goal run (`run_id IS
   * NULL`), which `listForRun` can never return: they still sit beside
   * an audit row, so they still die with it.
   */
  eraseForCall(callId: string): void {
    this.stmtEraseForCall.run(callId);
  }

  /** How many pointers sit beside one call. See the port's doc. */
  countForCall(callId: string): number {
    const row = this.stmtCountForCall.get(callId) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /** Call ids with pointers older than the horizon. See the port's doc. */
  enumerateStale(beforeTimestamp: number): string[] {
    return (this.stmtStale.all(beforeTimestamp) as { call_id: string }[]).map((r) => r.call_id);
  }
}

// === Command replay memory (shared across this machine's processes) ===

/**
 * Durable seen-signature set for signed remote commands (migration #45).
 *
 * `INSERT OR IGNORE` makes the check-and-record one atomic statement, so
 * two processes racing the same replayed envelope cannot both conclude
 * it is new.
 */
export class SqliteCommandReplayStore {
  private stmtInsert: PreparedStatement;
  private stmtPrune: PreparedStatement;

  constructor(db: DatabaseDriver) {
    this.stmtInsert = db.prepare(
      `INSERT OR IGNORE INTO command_replay (signature, seen_at) VALUES (?, ?)`,
    );
    this.stmtPrune = db.prepare(`DELETE FROM command_replay WHERE seen_at < ?`);
  }

  /** True when this exact envelope was already recorded. Atomic. */
  isReplay(signature: string, now: number, windowMs: number): boolean {
    this.stmtPrune.run(now - windowMs);
    return this.stmtInsert.run(signature, now).changes === 0;
  }
}

// === Paid-unretrieved ledger (#874) ===

/**
 * Durable paid-unretrieved ledger (migration #49). Implements
 * `PaidIntentStoreAdapter` — the store behind the runtime's paid-intent
 * interlock, so "never pay twice for the same job" and the "a paid result
 * is waiting" notice survive a restart.
 *
 * Rows are only ever recorded from a settled-payment fact and only ever
 * RESOLVED (retrieved, or dismissed by the owner) — never deleted: a
 * payment that left the wallet stays on record here as it does onchain.
 * The resolve UPDATE assigns `resolution`/`resolved_at` only and is scoped
 * to the owning identity's own row.
 */
export class SqlitePaidIntentStore implements PaidIntentStoreAdapter {
  private stmtRecord: PreparedStatement;
  private stmtOutstanding: PreparedStatement;
  private stmtResolve: PreparedStatement;

  constructor(db: DatabaseDriver) {
    // Idempotent on (motebit_id, task_id). The one change a re-record may
    // make is in_flight → unretrieved on an unresolved row: the poll that
    // owned it ended without the result. Nothing else is ever overwritten.
    this.stmtRecord = db.prepare(
      `INSERT INTO paid_intent_ledger
       (motebit_id, task_id, worker_motebit_id, capability, tx_hash, paid_micro, fee_micro, recorded_at, state, session_id, relay_url)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (motebit_id, task_id) DO UPDATE SET state = 'unretrieved'
       WHERE excluded.state = 'unretrieved' AND paid_intent_ledger.resolution IS NULL`,
    );
    this.stmtOutstanding = db.prepare(
      `SELECT * FROM paid_intent_ledger WHERE motebit_id = ? AND resolution IS NULL
       ORDER BY recorded_at ASC`,
    );
    this.stmtResolve = db.prepare(
      `UPDATE paid_intent_ledger SET resolution = ?, resolved_at = ?
       WHERE motebit_id = ? AND task_id = ? AND resolution IS NULL`,
    );
  }

  record(entry: Omit<PaidIntentRecord, "resolution" | "resolved_at">): void {
    this.stmtRecord.run(
      entry.motebit_id,
      entry.task_id,
      entry.worker_motebit_id,
      entry.capability,
      entry.tx_hash,
      entry.paid_micro,
      entry.fee_micro,
      entry.recorded_at,
      entry.state,
      entry.session_id,
      entry.relay_url ?? null,
    );
  }

  listOutstanding(motebitId: string): PaidIntentRecord[] {
    const rows = this.stmtOutstanding.all(motebitId) as Array<{
      motebit_id: string;
      task_id: string;
      worker_motebit_id: string;
      capability: string;
      tx_hash: string;
      paid_micro: number;
      fee_micro: number;
      recorded_at: number;
      state: string;
      session_id: string;
      resolution: string | null;
      resolved_at: number | null;
      relay_url: string | null;
    }>;
    return rows.map((r) => ({
      motebit_id: r.motebit_id,
      task_id: r.task_id,
      worker_motebit_id: r.worker_motebit_id,
      capability: r.capability,
      tx_hash: r.tx_hash,
      paid_micro: r.paid_micro,
      fee_micro: r.fee_micro,
      recorded_at: r.recorded_at,
      // Anything but a recognised in-flight marker reads as unretrieved —
      // the state that locks, so an unreadable row fails closed.
      state: r.state === "in_flight" ? "in_flight" : "unretrieved",
      session_id: r.session_id,
      resolution:
        r.resolution === "retrieved" || r.resolution === "dismissed" ? r.resolution : null,
      resolved_at: r.resolved_at,
      // Migration #53. NULL (a row written before it) reads as absent.
      ...(r.relay_url != null && r.relay_url !== "" ? { relay_url: r.relay_url } : {}),
    }));
  }

  resolve(
    motebitId: string,
    taskId: string,
    resolution: "retrieved" | "dismissed",
    resolvedAt: number,
  ): boolean {
    return this.stmtResolve.run(resolution, resolvedAt, motebitId, taskId).changes > 0;
  }
}

// === Halt (withdrawing unattended autonomy) ===

interface HaltRow {
  halt_id: string;
  motebit_id: string;
  goal_id: string | null;
  requested_at: number;
  origin: string;
  reason: string | null;
  acknowledged_at: number | null;
  acknowledgement: string | null;
  lifted_at: number | null;
}

/**
 * `halt_state.acknowledged_at` / `.acknowledgement` are migration #44
 * columns that migration #46 superseded. They are read by nothing and
 * written by nothing: a per-halt column cannot hold N executors' answers,
 * and while it existed every reader that touched it reported one
 * process's stop as the whole motebit's. The columns stay for the rows
 * already written; the projection does not carry them out.
 */
function rowToHalt(row: HaltRow): HaltRequest {
  return {
    halt_id: row.halt_id,
    motebit_id: row.motebit_id,
    goal_id: row.goal_id,
    requested_at: row.requested_at,
    origin: row.origin === "remote" ? "remote" : "local",
    reason: row.reason,
    lifted_at: row.lifted_at,
  };
}

/**
 * Durable halt state (migration #44). Implements `HaltStoreAdapter`.
 *
 * "In force" is `lifted_at IS NULL` — NOT "acknowledged". A requested
 * halt blocks from the instant it is written, before anyone has
 * acknowledged it: the gap between asking and stopping must fail toward
 * stopped, or the ask is advisory.
 */
export class SqliteHaltStore implements HaltStoreAdapter {
  private stmtRequest: PreparedStatement;
  private stmtGet: PreparedStatement;
  private stmtLift: PreparedStatement;
  private stmtListActive: PreparedStatement;
  private stmtListRecent: PreparedStatement;
  private stmtGoalExists: PreparedStatement;
  private stmtAckExecutor: PreparedStatement;
  private stmtHasAck: PreparedStatement;
  private stmtListAcks: PreparedStatement;

  constructor(db: DatabaseDriver) {
    this.stmtGoalExists = db.prepare(
      `SELECT goal_id FROM goals WHERE goal_id = ? AND motebit_id = ?`,
    );
    this.stmtAckExecutor = db.prepare(
      `INSERT OR IGNORE INTO halt_acknowledgement (halt_id, executor_id, acknowledged_at, acknowledgement)
       VALUES (?, ?, ?, ?)`,
    );
    this.stmtHasAck = db.prepare(
      `SELECT 1 FROM halt_acknowledgement WHERE halt_id = ? AND executor_id = ?`,
    );
    this.stmtListAcks = db.prepare(
      `SELECT * FROM halt_acknowledgement WHERE halt_id = ? ORDER BY acknowledged_at ASC`,
    );
    this.stmtRequest = db.prepare(
      `INSERT OR REPLACE INTO halt_state
       (halt_id, motebit_id, goal_id, requested_at, origin, reason, lifted_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtGet = db.prepare(`SELECT * FROM halt_state WHERE halt_id = ?`);
    this.stmtLift = db.prepare(
      `UPDATE halt_state SET lifted_at = ? WHERE halt_id = ? AND lifted_at IS NULL`,
    );
    this.stmtListActive = db.prepare(
      `SELECT * FROM halt_state WHERE motebit_id = ? AND lifted_at IS NULL ORDER BY requested_at ASC`,
    );
    this.stmtListRecent = db.prepare(
      `SELECT * FROM halt_state WHERE motebit_id = ? ORDER BY requested_at DESC LIMIT ?`,
    );
  }

  /**
   * Record a request to stop.
   *
   * A goal-scoped halt is validated against the goals table here rather
   * than trusted from the caller, because three separate review rounds
   * found three separate ways to write a halt whose scope matched
   * nothing: a reason parsed as a goal name, an 8-character prefix left
   * unresolved, and an id that simply did not exist. Each produced the
   * one failure a stop command must never have — the record said a goal
   * was halted, `halt-status` listed it as in force, and the goal kept
   * firing.
   *
   * Fixing the fourth call site would have been the fourth fix. A scope
   * that cannot match is refused at the boundary instead, so no caller —
   * CLI, command layer, phone, or one not written yet — can record one.
   */
  request(halt: HaltRequest): void {
    if (halt.goal_id != null) {
      const found = this.stmtGoalExists.get(halt.goal_id, halt.motebit_id) as
        { goal_id: string } | undefined;
      if (found === undefined) {
        throw new Error(
          `refusing to record a halt scoped to goal "${halt.goal_id}", which does not exist for this motebit — a halt that matches no goal would report a stop while the goal kept running`,
        );
      }
    }
    this.stmtRequest.run(
      halt.halt_id,
      halt.motebit_id,
      halt.goal_id,
      halt.requested_at,
      halt.origin,
      halt.reason,
      halt.lifted_at,
    );
  }

  get(haltId: string): HaltRequest | null {
    const row = this.stmtGet.get(haltId) as HaltRow | undefined;
    return row === undefined ? null : rowToHalt(row);
  }

  /**
   * Record that ONE executor stopped. The per-executor row is the whole
   * fact — there is no per-halt summary to keep in step with it, by
   * construction.
   */
  acknowledge(haltId: string, executorId: string, acknowledgement: string, at = Date.now()): void {
    this.stmtAckExecutor.run(haltId, executorId, at, acknowledgement);
  }

  hasAcknowledged(haltId: string, executorId: string): boolean {
    return this.stmtHasAck.get(haltId, executorId) !== undefined;
  }

  acknowledgements(haltId: string): HaltAcknowledgement[] {
    return (this.stmtListAcks.all(haltId) as HaltAcknowledgement[]).map((r) => ({
      halt_id: r.halt_id,
      executor_id: r.executor_id,
      acknowledged_at: r.acknowledged_at,
      acknowledgement: r.acknowledgement,
    }));
  }

  lift(haltId: string, at = Date.now()): boolean {
    return this.stmtLift.run(at, haltId).changes > 0;
  }

  listActive(motebitId: string): HaltRequest[] {
    return (this.stmtListActive.all(motebitId) as HaltRow[]).map(rowToHalt);
  }

  activeFor(motebitId: string, goalId?: string): HaltRequest | null {
    const active = this.listActive(motebitId);
    // Motebit-wide first: it covers everything, so it is the honest
    // answer to "am I halted" regardless of which goal asked.
    return (
      active.find((h) => h.goal_id === null) ??
      (goalId != null ? (active.find((h) => h.goal_id === goalId) ?? null) : null)
    );
  }

  listRecent(motebitId: string, limit = 20): HaltRequest[] {
    return (this.stmtListRecent.all(motebitId, limit) as HaltRow[]).map(rowToHalt);
  }
}

// === Goal Runs (durable unattended execution) ===

/**
 * Lifecycle of one goal run (migration #43).
 *
 *   running            — the daemon is executing it right now
 *   awaiting_approval  — paused on a tool call that needs a human (approval_id set)
 *   completed          — the run's turn ran to its end
 *   partial            — a decision was applied after a restart: the one
 *                        approved action ran (or was refused); the goal's
 *                        remaining work was NOT resumed. Not goal success.
 *   failed             — errored, expired, or could not be recovered
 *   interrupted        — the process died mid-run; `completed_actions` /
 *                        `uncertain_actions` say whether anything external
 *                        happened, `reviewed_at` whether a human looked
 */
export type GoalRunStatus =
  "running" | "awaiting_approval" | "completed" | "partial" | "failed" | "interrupted";

/** An allowed tool call whose completion was never recorded — effect unknown. */
export interface UncertainAction {
  call_id: string;
  tool: string;
  intended_at: number;
}

export interface GoalRun {
  run_id: string;
  goal_id: string;
  motebit_id: string;
  status: GoalRunStatus;
  approval_id: string | null;
  started_at: number;
  updated_at: number;
  /** Allowed tool calls that DID record a completion before the interruption. */
  completed_actions: number;
  /** Allowed tool calls with no completion row — external effect unknown. */
  uncertain_actions: UncertainAction[] | null;
  reviewed_at: number | null;
  note: string | null;
}

interface GoalRunRow {
  run_id: string;
  goal_id: string;
  motebit_id: string;
  status: string;
  approval_id: string | null;
  started_at: number;
  updated_at: number;
  completed_actions: number;
  uncertain_actions: string | null;
  reviewed_at: number | null;
  note: string | null;
}

function rowToGoalRun(row: GoalRunRow): GoalRun {
  return {
    run_id: row.run_id,
    goal_id: row.goal_id,
    motebit_id: row.motebit_id,
    status: row.status as GoalRunStatus,
    approval_id: row.approval_id,
    started_at: row.started_at,
    updated_at: row.updated_at,
    completed_actions: row.completed_actions,
    uncertain_actions:
      row.uncertain_actions == null
        ? null
        : (JSON.parse(row.uncertain_actions) as UncertainAction[]),
    reviewed_at: row.reviewed_at,
    note: row.note,
  };
}

/**
 * Is this run still in the way of a replacement run for its goal?
 *
 * A run blocks while it is live (`running` / `awaiting_approval`), and an
 * `interrupted` run blocks until a human reviews it IF it had any
 * external side effects — completed actions a re-run would repeat, or
 * uncertain ones whose effect nobody knows. An interrupted run with no
 * allowed tool calls at all (pure inference) resolves itself: re-running
 * repeats nothing.
 */
/**
 * This run is waiting on a PERSON — not merely open.
 *
 * Split out of `goalRunBlocksGoal` because the two facts are different
 * and a reader that conflates them says something untrue. A `running`
 * run blocks its goal and asks nothing of anyone; a run raised to the
 * top of the return view and labelled "needs you" while it is
 * mid-execution sends its owner looking for an acknowledgement that
 * does not exist. Blocking is defined in terms of this so the two
 * cannot drift.
 */
export function goalRunNeedsPerson(run: GoalRun): boolean {
  if (run.status === "awaiting_approval") return true;
  if (run.status !== "interrupted") return false;
  if (run.reviewed_at != null) return false;
  return run.completed_actions > 0 || (run.uncertain_actions?.length ?? 0) > 0;
}

export function goalRunBlocksGoal(run: GoalRun): boolean {
  return run.status === "running" || goalRunNeedsPerson(run);
}

/**
 * When this machine's runtime was actually awake.
 *
 * The record that lets a LATE goal say why. `GoalScheduler` fires on
 * `elapsed >= interval_ms`, so a daily goal whose machine slept from
 * 01:00 to 09:00 does not fail — it fires at 09:00, six hours late, and
 * without this nothing anywhere says the motebit was not running. A
 * record untrue by omission is the class this whole arc has been
 * removing; this is that class arriving through the host layer.
 *
 * Coverage is per MACHINE, and deliberately not summed across a
 * motebit's machines: these rows live in the database of the machine
 * that wrote them, so a laptop's reader can only ever answer for the
 * laptop. The union across machines — the shape the arc is aiming at —
 * needs the same cross-machine plumbing as coordinator handoff, and is
 * named rather than faked.
 */
export class SqliteRuntimeLivenessStore {
  private stmtOpen: PreparedStatement;
  private stmtTouch: PreparedStatement;
  private stmtWindow: PreparedStatement;
  private stmtFirst: PreparedStatement;

  constructor(db: DatabaseDriver) {
    this.stmtOpen = db.prepare(
      `INSERT INTO runtime_liveness (session_id, motebit_id, device_id, executor, started_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    this.stmtTouch = db.prepare(
      `UPDATE runtime_liveness SET last_seen_at = ? WHERE session_id = ?`,
    );
    // Overlapping rather than contained: a session that began before the
    // window and is still open covers it, and asking otherwise would
    // report the currently-running daemon as absent.
    this.stmtFirst = db.prepare(
      `SELECT started_at FROM runtime_liveness WHERE motebit_id = ? ORDER BY started_at ASC LIMIT 1`,
    );
    this.stmtWindow = db.prepare(
      `SELECT started_at, last_seen_at FROM runtime_liveness
       WHERE motebit_id = ? AND last_seen_at >= ? AND started_at <= ?
       ORDER BY started_at ASC`,
    );
  }

  /** Begin a session. A restart is a NEW row, never an edited one. */
  open(session: {
    session_id: string;
    motebit_id: string;
    device_id: string;
    executor: string;
    at: number;
  }): void {
    this.stmtOpen.run(
      session.session_id,
      session.motebit_id,
      session.device_id,
      session.executor,
      session.at,
      session.at,
    );
  }

  /** Still here. Called on the scheduler's tick. */
  touch(sessionId: string, at: number): void {
    this.stmtTouch.run(at, sessionId);
  }

  /**
   * When this machine first recorded being awake, or null if never.
   *
   * The boundary between "we have no record" and "the record says
   * asleep". Without it a reader reports the time before its first row
   * as downtime — so an install that had been hosting for weeks is told
   * it was not hosted for six days, because that is when the table was
   * created.
   */
  firstRecordAt(motebitId: string): number | null {
    const row = this.stmtFirst.get(motebitId) as { started_at: number } | undefined;
    return row?.started_at ?? null;
  }

  /** Raw session intervals overlapping a window, oldest first. */
  intervalsBetween(motebitId: string, from: number, to: number): Array<[number, number]> {
    const rows = this.stmtWindow.all(motebitId, from, to) as Array<{
      started_at: number;
      last_seen_at: number;
    }>;
    return rows.map((r) => [r.started_at, r.last_seen_at]);
  }
}

export class SqliteGoalRunStore {
  private stmtStart: PreparedStatement;
  private stmtGet: PreparedStatement;
  private stmtGetByApproval: PreparedStatement;
  private stmtListByStatus: PreparedStatement;
  private stmtListForGoal: PreparedStatement;
  private stmtListRecent: PreparedStatement;
  private stmtSetStatus: PreparedStatement;
  private stmtMarkInterrupted: PreparedStatement;
  private stmtAck: PreparedStatement;

  constructor(db: DatabaseDriver) {
    this.stmtStart = db.prepare(
      `INSERT INTO goal_runs
       (run_id, goal_id, motebit_id, status, approval_id, started_at, updated_at, completed_actions, uncertain_actions, reviewed_at, note)
       VALUES (?, ?, ?, 'running', NULL, ?, ?, 0, NULL, NULL, NULL)`,
    );
    this.stmtGet = db.prepare(`SELECT * FROM goal_runs WHERE run_id = ?`);
    this.stmtGetByApproval = db.prepare(`SELECT * FROM goal_runs WHERE approval_id = ?`);
    this.stmtListByStatus = db.prepare(
      `SELECT * FROM goal_runs WHERE motebit_id = ? AND status = ? ORDER BY started_at ASC`,
    );
    this.stmtListForGoal = db.prepare(
      `SELECT * FROM goal_runs WHERE goal_id = ? ORDER BY started_at DESC LIMIT ?`,
    );
    this.stmtListRecent = db.prepare(
      `SELECT * FROM goal_runs WHERE motebit_id = ? ORDER BY started_at DESC LIMIT ?`,
    );
    this.stmtSetStatus = db.prepare(
      `UPDATE goal_runs SET status = ?, approval_id = COALESCE(?, approval_id), note = COALESCE(?, note), updated_at = ? WHERE run_id = ?`,
    );
    this.stmtMarkInterrupted = db.prepare(
      `UPDATE goal_runs SET status = 'interrupted', completed_actions = ?, uncertain_actions = ?, reviewed_at = ?, note = ?, updated_at = ? WHERE run_id = ?`,
    );
    this.stmtAck = db.prepare(
      `UPDATE goal_runs SET reviewed_at = ?, updated_at = ? WHERE run_id = ? AND status = 'interrupted'`,
    );
  }

  /** Open a run as `running`. Called BEFORE the first model call of the run. */
  start(run: { run_id: string; goal_id: string; motebit_id: string; started_at?: number }): void {
    const at = run.started_at ?? Date.now();
    this.stmtStart.run(run.run_id, run.goal_id, run.motebit_id, at, at);
  }

  get(runId: string): GoalRun | null {
    const row = this.stmtGet.get(runId) as GoalRunRow | undefined;
    return row === undefined ? null : rowToGoalRun(row);
  }

  getByApproval(approvalId: string): GoalRun | null {
    const row = this.stmtGetByApproval.get(approvalId) as GoalRunRow | undefined;
    return row === undefined ? null : rowToGoalRun(row);
  }

  listByStatus(motebitId: string, status: GoalRunStatus): GoalRun[] {
    const rows = this.stmtListByStatus.all(motebitId, status) as GoalRunRow[];
    return rows.map(rowToGoalRun);
  }

  listForGoal(goalId: string, limit = 10): GoalRun[] {
    const rows = this.stmtListForGoal.all(goalId, limit) as GoalRunRow[];
    return rows.map(rowToGoalRun);
  }

  listRecent(motebitId: string, limit = 20): GoalRun[] {
    const rows = this.stmtListRecent.all(motebitId, limit) as GoalRunRow[];
    return rows.map(rowToGoalRun);
  }

  /** Every run that currently blocks its goal (see `goalRunBlocksGoal`). */
  listBlocking(motebitId: string): GoalRun[] {
    return [
      ...this.listByStatus(motebitId, "running"),
      ...this.listByStatus(motebitId, "awaiting_approval"),
      ...this.listByStatus(motebitId, "interrupted"),
    ].filter(goalRunBlocksGoal);
  }

  /** The run blocking this goal, if any. */
  blockingRunForGoal(goalId: string): GoalRun | null {
    return this.listForGoal(goalId, 50).find(goalRunBlocksGoal) ?? null;
  }

  setStatus(
    runId: string,
    status: Exclude<GoalRunStatus, "interrupted">,
    opts: { approval_id?: string; note?: string } = {},
  ): void {
    this.stmtSetStatus.run(status, opts.approval_id ?? null, opts.note ?? null, Date.now(), runId);
  }

  /**
   * Mark a run the process died inside. `reviewed_at` is set immediately
   * when the run had no side effects at all (nothing to review); left
   * NULL otherwise so the goal stays held until `ack`.
   */
  markInterrupted(
    runId: string,
    facts: { completed_actions: number; uncertain_actions: UncertainAction[]; note?: string },
  ): void {
    const now = Date.now();
    const hadSideEffects = facts.completed_actions > 0 || facts.uncertain_actions.length > 0;
    this.stmtMarkInterrupted.run(
      facts.completed_actions,
      JSON.stringify(facts.uncertain_actions),
      hadSideEffects ? null : now,
      facts.note ?? null,
      now,
      runId,
    );
  }

  /** A human reviewed an interrupted run; the goal may fire again. Returns false if no such run. */
  ack(runId: string, at = Date.now()): boolean {
    const info = this.stmtAck.run(at, at, runId);
    return info.changes > 0;
  }
}

// === Approval Queue ===

// Canonical home is `@motebit/protocol` — the shape crosses a wire when a
// remote consent surface is shown what it is deciding on. Re-exported
// here so existing importers keep working.
export type { ApprovalItem, ApprovalStatus } from "@motebit/sdk";

/**
 * The relay a queued approval was decided under (migration #54). Local
 * columns, never on the wire `ApprovalItem`: a writer copies them from the
 * `approval_request` chunk ai-core stamped at the pause and never reads the
 * binding itself. Required on every write, so a writer that forgets them
 * does not compile.
 */
export interface ApprovalRelayColumns {
  /** The relay URL's pin key (`relayPinKey`); null when unbound or unpinnable. */
  relay_pin_key: string | null;
  /** The relay public key pinned for it; null when none was pinned. */
  relay_public_key: string | null;
  /** Whether the tool is relay-bound (the registry's flag at the pause); null = unknown. */
  relay_bound: boolean | null;
}

/** A queued approval as stored: the wire item plus its relay columns. */
export type StoredApprovalItem = ApprovalItem & ApprovalRelayColumns;

interface ApprovalRow {
  approval_id: string;
  motebit_id: string;
  goal_id: string;
  tool_name: string;
  args_preview: string;
  args_hash: string;
  risk_level: number;
  status: string;
  created_at: number;
  expires_at: number;
  resolved_at: number | null;
  denied_reason: string | null;
  args_json: string | null;
  relay_pin_key?: string | null;
  relay_public_key?: string | null;
  relay_bound?: number | null;
}

function rowToApproval(row: ApprovalRow): StoredApprovalItem {
  return {
    approval_id: row.approval_id,
    motebit_id: row.motebit_id,
    goal_id: row.goal_id,
    tool_name: row.tool_name,
    args_preview: row.args_preview,
    args_hash: row.args_hash,
    risk_level: row.risk_level,
    status: row.status as ApprovalStatus,
    created_at: row.created_at,
    expires_at: row.expires_at,
    resolved_at: row.resolved_at,
    denied_reason: row.denied_reason,
    args_json: row.args_json ?? null,
    relay_pin_key: row.relay_pin_key ?? null,
    relay_public_key: row.relay_public_key ?? null,
    relay_bound: row.relay_bound == null ? null : row.relay_bound !== 0,
  };
}

export class SqliteApprovalStore {
  private db: DatabaseDriver;
  private stmtAdd: PreparedStatement;
  private stmtGet: PreparedStatement;
  private stmtListPending: PreparedStatement;
  private stmtListAll: PreparedStatement;
  private stmtResolve: PreparedStatement;
  private stmtExpireStale: PreparedStatement;

  constructor(db: DatabaseDriver) {
    this.db = db;
    this.stmtAdd = db.prepare(
      `INSERT OR REPLACE INTO approval_queue
       (approval_id, motebit_id, goal_id, tool_name, args_preview, args_hash, risk_level, status, created_at, expires_at, resolved_at, denied_reason, args_json, relay_pin_key, relay_public_key, relay_bound)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtGet = db.prepare(`SELECT * FROM approval_queue WHERE approval_id = ?`);
    this.stmtListPending = db.prepare(
      `SELECT * FROM approval_queue WHERE motebit_id = ? AND status = 'pending' ORDER BY created_at ASC`,
    );
    this.stmtListAll = db.prepare(
      `SELECT * FROM approval_queue WHERE motebit_id = ? ORDER BY created_at DESC LIMIT ?`,
    );
    this.stmtResolve = db.prepare(
      `UPDATE approval_queue SET status = ?, resolved_at = ?, denied_reason = ? WHERE approval_id = ?`,
    );
    this.stmtExpireStale = db.prepare(
      `UPDATE approval_queue SET status = 'expired', resolved_at = ? WHERE status = 'pending' AND expires_at <= ?`,
    );
  }

  add(item: StoredApprovalItem): void {
    this.stmtAdd.run(
      item.approval_id,
      item.motebit_id,
      item.goal_id,
      item.tool_name,
      item.args_preview,
      item.args_hash,
      item.risk_level,
      item.status,
      item.created_at,
      item.expires_at,
      item.resolved_at,
      item.denied_reason,
      item.args_json ?? null,
      item.relay_pin_key,
      item.relay_public_key,
      item.relay_bound == null ? null : item.relay_bound ? 1 : 0,
    );
  }

  get(approvalId: string): StoredApprovalItem | null {
    const row = this.stmtGet.get(approvalId) as ApprovalRow | undefined;
    if (row === undefined) return null;
    return rowToApproval(row);
  }

  listPending(motebitId: string): StoredApprovalItem[] {
    const rows = this.stmtListPending.all(motebitId) as ApprovalRow[];
    return rows.map(rowToApproval);
  }

  listAll(motebitId: string, limit = 50): StoredApprovalItem[] {
    const rows = this.stmtListAll.all(motebitId, limit) as ApprovalRow[];
    return rows.map(rowToApproval);
  }

  resolve(approvalId: string, status: "approved" | "denied", deniedReason?: string): void {
    this.stmtResolve.run(status, Date.now(), deniedReason ?? null, approvalId);
  }

  expireStale(now: number): number {
    const info = this.stmtExpireStale.run(now, now);
    return info.changes;
  }

  /** Set quorum metadata on a pending approval item. */
  setQuorum(approvalId: string, required: number, approvers: string[]): void {
    this.db
      .prepare(
        "UPDATE approval_queue SET quorum_required = ?, quorum_approvers = ? WHERE approval_id = ?",
      )
      .run(required, JSON.stringify(approvers), approvalId);
  }

  /** Collect an approval vote. Returns { met, collected } where met=true means quorum reached. */
  collectApproval(approvalId: string, approverId: string): { met: boolean; collected: string[] } {
    const row = this.db
      .prepare("SELECT quorum_required, quorum_collected FROM approval_queue WHERE approval_id = ?")
      .get(approvalId) as { quorum_required: number; quorum_collected: string } | undefined;

    if (!row) return { met: false, collected: [] };

    const collected: string[] = JSON.parse(row.quorum_collected) as string[];
    if (collected.includes(approverId)) {
      // Duplicate vote — ignore, return current state
      return { met: collected.length >= row.quorum_required, collected };
    }

    collected.push(approverId);
    this.db
      .prepare("UPDATE approval_queue SET quorum_collected = ? WHERE approval_id = ?")
      .run(JSON.stringify(collected), approvalId);

    return { met: collected.length >= row.quorum_required, collected };
  }
}

// === Conversation Store ===

export interface Conversation {
  conversationId: string;
  motebitId: string;
  startedAt: number;
  lastActiveAt: number;
  title: string | null;
  summary: string | null;
  messageCount: number;
}

export interface ConversationMessage {
  messageId: string;
  conversationId: string;
  motebitId: string;
  role: string;
  content: string;
  toolCalls: string | null;
  toolCallId: string | null;
  createdAt: number;
  tokenEstimate: number;
  /** Sensitivity tier classified at write time. NULL on pre-phase-5 rows. */
  sensitivity?: SensitivityLevel;
}

interface ConversationRow {
  conversation_id: string;
  motebit_id: string;
  started_at: number;
  last_active_at: number;
  title: string | null;
  summary: string | null;
  message_count: number;
}

function rowToConversation(row: ConversationRow): Conversation {
  return {
    conversationId: row.conversation_id,
    motebitId: row.motebit_id,
    startedAt: row.started_at,
    lastActiveAt: row.last_active_at,
    title: row.title,
    summary: row.summary,
    messageCount: row.message_count,
  };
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

function rowToConversationMessage(row: ConversationMessageRow): ConversationMessage {
  const out: ConversationMessage = {
    messageId: row.message_id,
    conversationId: row.conversation_id,
    motebitId: row.motebit_id,
    role: row.role,
    content: row.content,
    toolCalls: row.tool_calls,
    toolCallId: row.tool_call_id,
    createdAt: row.created_at,
    tokenEstimate: row.token_estimate,
  };
  if (row.sensitivity !== null) {
    out.sensitivity = row.sensitivity as SensitivityLevel;
  }
  return out;
}

/** 4-hour window for session continuity. */
const ACTIVE_CONVERSATION_WINDOW_MS = 4 * 60 * 60 * 1000;

export class SqliteConversationStore {
  private stmtCreate: PreparedStatement;
  private stmtAppendMessage: PreparedStatement;
  private stmtUpdateActivity: PreparedStatement;
  private stmtLoadMessages: PreparedStatement;
  private stmtGetActive: PreparedStatement;
  private stmtUpdateSummary: PreparedStatement;
  private stmtListConversations: PreparedStatement;

  constructor(private db: DatabaseDriver) {
    this.stmtCreate = db.prepare(
      `INSERT INTO conversations (conversation_id, motebit_id, started_at, last_active_at, title, summary, message_count)
       VALUES (?, ?, ?, ?, ?, ?, 0)`,
    );
    this.stmtAppendMessage = db.prepare(
      `INSERT INTO conversation_messages (message_id, conversation_id, motebit_id, role, content, tool_calls, tool_call_id, created_at, token_estimate, sensitivity)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdateActivity = db.prepare(
      `UPDATE conversations SET last_active_at = ?, message_count = message_count + 1 WHERE conversation_id = ?`,
    );
    this.stmtLoadMessages = db.prepare(
      `SELECT * FROM conversation_messages WHERE conversation_id = ? ORDER BY created_at ASC`,
    );
    this.stmtGetActive = db.prepare(
      `SELECT * FROM conversations WHERE motebit_id = ? AND last_active_at > ? ORDER BY last_active_at DESC LIMIT 1`,
    );
    this.stmtUpdateSummary = db.prepare(
      `UPDATE conversations SET summary = ? WHERE conversation_id = ?`,
    );
    this.stmtListConversations = db.prepare(
      `SELECT * FROM conversations WHERE motebit_id = ? ORDER BY last_active_at DESC LIMIT ?`,
    );
  }

  createConversation(motebitId: string): string {
    const conversationId = crypto.randomUUID();
    const now = Date.now();
    this.stmtCreate.run(conversationId, motebitId, now, now, null, null);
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
    this.stmtAppendMessage.run(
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
    );
    this.stmtUpdateActivity.run(now, conversationId);
  }

  loadMessages(conversationId: string, limit?: number): ConversationMessage[] {
    if (limit !== undefined) {
      const rows = this.db
        .prepare(
          `SELECT * FROM conversation_messages WHERE conversation_id = ? ORDER BY created_at ASC LIMIT ?`,
        )
        .all(conversationId, limit) as ConversationMessageRow[];
      return rows.map(rowToConversationMessage);
    }
    const rows = this.stmtLoadMessages.all(conversationId) as ConversationMessageRow[];
    return rows.map(rowToConversationMessage);
  }

  getActiveConversation(motebitId: string): Conversation | null {
    const cutoff = Date.now() - ACTIVE_CONVERSATION_WINDOW_MS;
    const row = this.stmtGetActive.get(motebitId, cutoff) as ConversationRow | undefined;
    if (row === undefined) return null;
    return rowToConversation(row);
  }

  updateSummary(conversationId: string, summary: string): void {
    this.stmtUpdateSummary.run(summary, conversationId);
  }

  updateTitle(conversationId: string, title: string): void {
    this.db
      .prepare(`UPDATE conversations SET title = ? WHERE conversation_id = ?`)
      .run(title, conversationId);
  }

  listConversations(motebitId: string, limit = 20): Conversation[] {
    const rows = this.stmtListConversations.all(motebitId, limit) as ConversationRow[];
    return rows.map(rowToConversation);
  }

  deleteConversation(conversationId: string): void {
    this.db
      .prepare(`DELETE FROM conversation_messages WHERE conversation_id = ?`)
      .run(conversationId);
    this.db.prepare(`DELETE FROM conversations WHERE conversation_id = ?`).run(conversationId);
  }

  // === consolidation_flush retention shape ===
  // Phase 5-ship — docs/doctrine/retention-policy.md §"Consolidation flush".

  enumerateForFlush(
    motebitId: string,
    beforeCreatedAt: number,
  ): Array<{
    messageId: string;
    conversationId: string;
    role: string;
    content: string;
    createdAt: number;
    sensitivity?: SensitivityLevel;
  }> {
    const rows = this.db
      .prepare(
        `SELECT message_id, conversation_id, role, content, created_at, sensitivity
         FROM conversation_messages
         WHERE motebit_id = ? AND created_at < ?
         ORDER BY created_at ASC`,
      )
      .all(motebitId, beforeCreatedAt) as Array<{
      message_id: string;
      conversation_id: string;
      role: string;
      content: string;
      created_at: number;
      sensitivity: string | null;
    }>;
    return rows.map((r) => {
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

  eraseMessage(messageId: string): void {
    this.db.prepare(`DELETE FROM conversation_messages WHERE message_id = ?`).run(messageId);
  }

  // === Sync-oriented methods ===

  /** Get conversations updated since a given timestamp. */
  getConversationsSince(motebitId: string, since: number): Conversation[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM conversations WHERE motebit_id = ? AND last_active_at > ? ORDER BY last_active_at ASC`,
      )
      .all(motebitId, since) as ConversationRow[];
    return rows.map(rowToConversation);
  }

  /** Get messages for a conversation created since a given timestamp. */
  getMessagesSince(conversationId: string, since: number): ConversationMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM conversation_messages WHERE conversation_id = ? AND created_at > ? ORDER BY created_at ASC`,
      )
      .all(conversationId, since) as ConversationMessageRow[];
    return rows.map(rowToConversationMessage);
  }

  /** Upsert a conversation from sync (last-writer-wins on metadata). */
  upsertConversation(conv: Conversation): void {
    this.db
      .prepare(
        `INSERT INTO conversations (conversation_id, motebit_id, started_at, last_active_at, title, summary, message_count)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET
         last_active_at = MAX(excluded.last_active_at, conversations.last_active_at),
         title = CASE WHEN excluded.last_active_at >= conversations.last_active_at THEN excluded.title ELSE conversations.title END,
         summary = CASE WHEN excluded.last_active_at >= conversations.last_active_at THEN excluded.summary ELSE conversations.summary END,
         message_count = MAX(excluded.message_count, conversations.message_count)`,
      )
      .run(
        conv.conversationId,
        conv.motebitId,
        conv.startedAt,
        conv.lastActiveAt,
        conv.title,
        conv.summary,
        conv.messageCount,
      );
  }

  /** Upsert a message from sync (append-only, ignore duplicates). */
  upsertMessage(msg: ConversationMessage): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO conversation_messages
       (message_id, conversation_id, motebit_id, role, content, tool_calls, tool_call_id, created_at, token_estimate, sensitivity)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        msg.messageId,
        msg.conversationId,
        msg.motebitId,
        msg.role,
        msg.content,
        msg.toolCalls,
        msg.toolCallId,
        msg.createdAt,
        msg.tokenEstimate,
        msg.sensitivity ?? null, // write-tier-gate: exempt own stamp; NULL reads as secret
      );
  }

  /** Get a single conversation by ID. */
  getConversation(conversationId: string): Conversation | null {
    const row = this.db
      .prepare(`SELECT * FROM conversations WHERE conversation_id = ?`)
      .get(conversationId) as ConversationRow | undefined;
    if (row === undefined) return null;
    return rowToConversation(row);
  }
}

// === Plan Store ===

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
  proposal_id: string | null;
  collaborative: number;
  sensitivity?: string | null;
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
    proposal_id: row.proposal_id ?? undefined,
    collaborative: row.collaborative === 1,
    ...(isSensitivityLevel(row.sensitivity) ? { sensitivity: row.sensitivity } : {}),
  };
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
  assigned_motebit_id: string | null;
  updated_at: number;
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
    required_capabilities:
      row.required_capabilities != null
        ? (JSON.parse(row.required_capabilities) as PlanStep["required_capabilities"])
        : undefined,
    delegation_task_id: row.delegation_task_id ?? undefined,
    assigned_motebit_id: row.assigned_motebit_id ?? undefined,
    status: row.status as StepStatus,
    result_summary: row.result_summary,
    error_message: row.error_message,
    tool_calls_made: row.tool_calls_made,
    started_at: row.started_at,
    completed_at: row.completed_at,
    retry_count: row.retry_count,
    updated_at: row.updated_at,
  };
}

/**
 * One row of the step relay table (migration #55): the relay a delegated plan
 * step was first submitted to. Structurally `PlanStepRelayRecord` in
 * `@motebit/planner` (step-relay.ts), which reads it by duck type.
 */
export interface StoredPlanStepRelay {
  step_id: string;
  pin_key: string;
  public_key: string | null;
  recorded_at: number;
}

export class SqlitePlanStore {
  private stmtSavePlan: PreparedStatement;
  private stmtGetStepRelay: PreparedStatement;
  private stmtRecordStepRelay: PreparedStatement;
  private readonly db: DatabaseDriver;
  private stmtGetPlan: PreparedStatement;
  private stmtGetPlanForGoal: PreparedStatement;
  private stmtListPlans: PreparedStatement;
  private stmtListActivePlans: PreparedStatement;
  private stmtSaveStep: PreparedStatement;
  private stmtGetStep: PreparedStatement;
  private stmtGetStepsForPlan: PreparedStatement;
  private stmtGetNextPending: PreparedStatement;
  private stmtListStepsSince: PreparedStatement;

  constructor(db: DatabaseDriver) {
    this.db = db;
    // A plan saved without a stamp (a sync import — the stamp is local)
    // keeps the stamp already on record; it is never erased.
    this.stmtSavePlan = db.prepare(
      `INSERT OR REPLACE INTO plans (plan_id, goal_id, motebit_id, title, status, created_at, updated_at, current_step_index, total_steps, proposal_id, collaborative, sensitivity)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, (SELECT sensitivity FROM plans WHERE plan_id = ?)))`,
    );
    this.stmtGetPlan = db.prepare(`SELECT * FROM plans WHERE plan_id = ?`);
    this.stmtGetPlanForGoal = db.prepare(
      `SELECT * FROM plans WHERE goal_id = ? ORDER BY created_at DESC LIMIT 1`,
    );
    this.stmtListPlans = db.prepare(
      `SELECT * FROM plans WHERE motebit_id = ? ORDER BY created_at DESC`,
    );
    this.stmtListActivePlans = db.prepare(
      `SELECT * FROM plans WHERE motebit_id = ? AND status = 'active' ORDER BY created_at DESC`,
    );
    this.stmtSaveStep = db.prepare(
      `INSERT OR REPLACE INTO plan_steps (step_id, plan_id, ordinal, description, prompt, depends_on, optional, status, result_summary, error_message, tool_calls_made, started_at, completed_at, retry_count, required_capabilities, delegation_task_id, updated_at, assigned_motebit_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtGetStep = db.prepare(`SELECT * FROM plan_steps WHERE step_id = ?`);
    this.stmtGetStepsForPlan = db.prepare(
      `SELECT * FROM plan_steps WHERE plan_id = ? ORDER BY ordinal ASC`,
    );
    this.stmtGetNextPending = db.prepare(
      `SELECT * FROM plan_steps WHERE plan_id = ? AND status = 'pending' ORDER BY ordinal ASC LIMIT 1`,
    );
    this.stmtListStepsSince = db.prepare(
      `SELECT ps.* FROM plan_steps ps JOIN plans p ON ps.plan_id = p.plan_id WHERE p.motebit_id = ? AND ps.updated_at > ?`,
    );
    this.stmtGetStepRelay = db.prepare(
      `SELECT step_id, pin_key, public_key, recorded_at FROM plan_step_relays WHERE step_id = ?`,
    );
    // Insert-if-absent: a row is never overwritten with another relay.
    this.stmtRecordStepRelay = db.prepare(
      `INSERT OR IGNORE INTO plan_step_relays (step_id, pin_key, public_key, recorded_at) VALUES (?, ?, ?, ?)`,
    );
  }

  /** The relay a delegated step was first submitted to, or null (no row). */
  getStepRelay(stepId: string): StoredPlanStepRelay | null {
    const row = this.stmtGetStepRelay.get(stepId) as StoredPlanStepRelay | undefined;
    if (row === undefined) return null;
    return {
      step_id: row.step_id,
      pin_key: row.pin_key,
      public_key: row.public_key ?? null,
      recorded_at: row.recorded_at,
    };
  }

  /**
   * A first submission's Running transition and its relay row in ONE
   * transaction: a crash commits both or neither, never a Running step
   * without its row. Insert-if-absent for the row.
   */
  startStepUnderRelay(
    stepId: string,
    updates: Partial<PlanStep>,
    record: StoredPlanStepRelay,
  ): void {
    this.db.transaction(() => {
      this.recordStepRelay(record);
      this.updateStep(stepId, updates);
    });
  }

  /** Insert-if-absent: an existing row is never replaced. */
  recordStepRelay(record: StoredPlanStepRelay): void {
    this.stmtRecordStepRelay.run(
      record.step_id,
      record.pin_key,
      record.public_key ?? null,
      record.recorded_at,
    );
  }

  savePlan(plan: Plan): void {
    this.stmtSavePlan.run(
      plan.plan_id,
      plan.goal_id,
      plan.motebit_id,
      plan.title,
      plan.status,
      plan.created_at,
      plan.updated_at,
      plan.current_step_index,
      plan.total_steps,
      plan.proposal_id ?? null,
      plan.collaborative ? 1 : 0,
      plan.sensitivity ?? null,
      plan.plan_id,
    );
  }

  getPlan(planId: string): Plan | null {
    const row = this.stmtGetPlan.get(planId) as PlanRow | undefined;
    if (row === undefined) return null;
    return rowToPlan(row);
  }

  getPlanForGoal(goalId: string): Plan | null {
    const row = this.stmtGetPlanForGoal.get(goalId) as PlanRow | undefined;
    if (row === undefined) return null;
    return rowToPlan(row);
  }

  listPlans(motebitId: string): Plan[] {
    const rows = this.stmtListPlans.all(motebitId) as PlanRow[];
    return rows.map(rowToPlan);
  }

  listActivePlans(motebitId: string): Plan[] {
    const rows = this.stmtListActivePlans.all(motebitId) as PlanRow[];
    return rows.map(rowToPlan);
  }

  listAllPlans(motebitId: string): Plan[] {
    const rows = this.stmtListPlans.all(motebitId) as PlanRow[];
    return rows.map(rowToPlan);
  }

  updatePlan(planId: string, updates: Partial<Plan>): void {
    const existing = this.getPlan(planId);
    if (!existing) return;
    const merged = { ...existing, ...updates };
    this.stmtSavePlan.run(
      merged.plan_id,
      merged.goal_id,
      merged.motebit_id,
      merged.title,
      merged.status,
      merged.created_at,
      merged.updated_at,
      merged.current_step_index,
      merged.total_steps,
      merged.proposal_id ?? null,
      merged.collaborative ? 1 : 0,
      merged.sensitivity ?? null,
      merged.plan_id,
    );
  }

  saveStep(step: PlanStep): void {
    this.stmtSaveStep.run(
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
      step.assigned_motebit_id ?? null,
    );
  }

  getStep(stepId: string): PlanStep | null {
    const row = this.stmtGetStep.get(stepId) as PlanStepRow | undefined;
    if (row === undefined) return null;
    return rowToPlanStep(row);
  }

  getStepsForPlan(planId: string): PlanStep[] {
    const rows = this.stmtGetStepsForPlan.all(planId) as PlanStepRow[];
    return rows.map(rowToPlanStep);
  }

  updateStep(stepId: string, updates: Partial<PlanStep>): void {
    const existing = this.getStep(stepId);
    if (!existing) return;
    const merged = { ...existing, ...updates };
    this.stmtSaveStep.run(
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
      merged.assigned_motebit_id ?? null,
    );
  }

  getNextPendingStep(planId: string): PlanStep | null {
    const row = this.stmtGetNextPending.get(planId) as PlanStepRow | undefined;
    if (row === undefined) return null;
    return rowToPlanStep(row);
  }

  listStepsSince(motebitId: string, since: number): PlanStep[] {
    const rows = this.stmtListStepsSince.all(motebitId, since) as PlanStepRow[];
    return rows.map(rowToPlanStep);
  }
}

// === Gradient Store ===

export interface GradientSnapshotRow {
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

export interface GradientSnapshotData {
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
  stats: Record<string, unknown>;
}

function rowToGradientSnapshot(row: GradientSnapshotRow): GradientSnapshotData {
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
    interaction_efficiency: row.interaction_efficiency,
    tool_efficiency: row.tool_efficiency,
    curiosity_pressure: row.curiosity_pressure ?? 0,
    stats: JSON.parse(row.stats) as Record<string, unknown>,
  };
}

export class SqliteGradientStore {
  private stmtSave: PreparedStatement;
  private stmtLatest: PreparedStatement;
  private stmtList: PreparedStatement;

  constructor(db: DatabaseDriver) {
    this.stmtSave = db.prepare(
      `INSERT OR REPLACE INTO gradient_snapshots
       (snapshot_id, motebit_id, timestamp, gradient, delta, knowledge_density, knowledge_density_raw, knowledge_quality, graph_connectivity, graph_connectivity_raw, temporal_stability, retrieval_quality, interaction_efficiency, tool_efficiency, curiosity_pressure, stats)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtLatest = db.prepare(
      `SELECT * FROM gradient_snapshots WHERE motebit_id = ? ORDER BY timestamp DESC LIMIT 1`,
    );
    this.stmtList = db.prepare(
      `SELECT * FROM gradient_snapshots WHERE motebit_id = ? ORDER BY timestamp DESC LIMIT ?`,
    );
  }

  save(snapshot: GradientSnapshotData): void {
    const snapshotId = crypto.randomUUID();
    this.stmtSave.run(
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
    );
  }

  latest(motebitId: string): GradientSnapshotData | null {
    const row = this.stmtLatest.get(motebitId) as GradientSnapshotRow | undefined;
    if (row === undefined) return null;
    return rowToGradientSnapshot(row);
  }

  list(motebitId: string, limit = 100): GradientSnapshotData[] {
    const rows = this.stmtList.all(motebitId, limit) as GradientSnapshotRow[];
    return rows.map(rowToGradientSnapshot);
  }
}

// === SqliteAgentTrustStore ===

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
  petname: string | null;
  capability_stats: string | null;
}

/**
 * Parse the `capability_stats` JSON column defensively: absent/blank/malformed
 * ⇒ undefined (no per-capability history), never a throw. Only well-shaped
 * `{cap: {successful_tasks, failed_tasks}}` entries survive — a corrupt blob
 * degrades to capability-agnostic ranking, it does not crash the read path.
 */
function parseCapabilityStats(
  raw: string | null,
): NonNullable<AgentTrustRecord["capability_stats"]> | undefined {
  if (raw == null || raw === "") return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed == null || typeof parsed !== "object") return undefined;
    const out: NonNullable<AgentTrustRecord["capability_stats"]> = {};
    for (const [cap, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v == null || typeof v !== "object") continue;
      const s = (v as { successful_tasks?: unknown }).successful_tasks;
      const f = (v as { failed_tasks?: unknown }).failed_tasks;
      const p = (v as { paid_failure_penalty?: unknown }).paid_failure_penalty;
      if (typeof s === "number" && typeof f === "number") {
        out[cap] = {
          successful_tasks: s,
          failed_tasks: f,
          // Paid-failure pseudo-failures (integer ≥ 0); anything else reads as none.
          ...(typeof p === "number" && Number.isInteger(p) && p > 0
            ? { paid_failure_penalty: p }
            : {}),
        };
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

function rowToAgentTrust(row: AgentTrustRow): AgentTrustRecord {
  const capabilityStats = parseCapabilityStats(row.capability_stats);
  return {
    motebit_id: row.motebit_id,
    remote_motebit_id: row.remote_motebit_id,
    trust_level: row.trust_level as AgentTrustLevel,
    public_key: row.public_key ?? undefined,
    first_seen_at: row.first_seen_at,
    last_seen_at: row.last_seen_at,
    interaction_count: row.interaction_count,
    successful_tasks: row.successful_tasks ?? 0,
    failed_tasks: row.failed_tasks ?? 0,
    notes: row.notes ?? undefined,
    petname: row.petname ?? undefined,
    ...(capabilityStats != null ? { capability_stats: capabilityStats } : {}),
  };
}

export class SqliteAgentTrustStore {
  private stmtGet: PreparedStatement;
  private stmtSet: PreparedStatement;
  private stmtList: PreparedStatement;
  private stmtUpdateLevel: PreparedStatement;

  constructor(db: DatabaseDriver) {
    this.stmtGet = db.prepare(
      `SELECT * FROM agent_trust WHERE motebit_id = ? AND remote_motebit_id = ?`,
    );
    this.stmtSet = db.prepare(
      `INSERT OR REPLACE INTO agent_trust
       (motebit_id, remote_motebit_id, trust_level, public_key, first_seen_at, last_seen_at, interaction_count, successful_tasks, failed_tasks, notes, petname, capability_stats)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtList = db.prepare(
      `SELECT * FROM agent_trust WHERE motebit_id = ? ORDER BY last_seen_at DESC`,
    );
    this.stmtUpdateLevel = db.prepare(
      `UPDATE agent_trust SET trust_level = ?, last_seen_at = ? WHERE motebit_id = ? AND remote_motebit_id = ?`,
    );
  }

  async getAgentTrust(
    motebitId: string,
    remoteMotebitId: string,
  ): Promise<AgentTrustRecord | null> {
    const row = this.stmtGet.get(motebitId, remoteMotebitId) as AgentTrustRow | undefined;
    if (row === undefined) return null;
    return rowToAgentTrust(row);
  }

  async setAgentTrust(record: AgentTrustRecord): Promise<void> {
    this.stmtSet.run(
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
      record.petname ?? null,
      record.capability_stats != null && Object.keys(record.capability_stats).length > 0
        ? JSON.stringify(record.capability_stats)
        : null,
    );
  }

  async listAgentTrust(motebitId: string): Promise<AgentTrustRecord[]> {
    const rows = this.stmtList.all(motebitId) as AgentTrustRow[];
    return rows.map(rowToAgentTrust);
  }

  async updateTrustLevel(
    motebitId: string,
    remoteMotebitId: string,
    level: AgentTrustLevel,
  ): Promise<void> {
    this.stmtUpdateLevel.run(level, Date.now(), motebitId, remoteMotebitId);
  }
}

// === Market Stores ===

interface ServiceListingRow {
  listing_id: string;
  motebit_id: string;
  capabilities: string;
  pricing: string;
  sla_max_latency_ms: number;
  sla_availability: number;
  description: string;
  updated_at: number;
}

function rowToServiceListing(row: ServiceListingRow): AgentServiceListing {
  return {
    listing_id: row.listing_id,
    motebit_id: row.motebit_id,
    capabilities: JSON.parse(row.capabilities) as string[],
    pricing: JSON.parse(row.pricing) as CapabilityPrice[],
    sla: { max_latency_ms: row.sla_max_latency_ms, availability_guarantee: row.sla_availability },
    description: row.description,
    updated_at: row.updated_at,
  };
}

export class SqliteServiceListingStore {
  private stmtGet: PreparedStatement;
  private stmtSet: PreparedStatement;
  private stmtList: PreparedStatement;
  private stmtDelete: PreparedStatement;

  constructor(db: DatabaseDriver) {
    this.stmtGet = db.prepare(`SELECT * FROM service_listings WHERE motebit_id = ?`);
    this.stmtSet = db.prepare(
      `INSERT OR REPLACE INTO service_listings
       (listing_id, motebit_id, capabilities, pricing, sla_max_latency_ms, sla_availability, description, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtList = db.prepare(`SELECT * FROM service_listings ORDER BY updated_at DESC`);
    this.stmtDelete = db.prepare(`DELETE FROM service_listings WHERE listing_id = ?`);
  }

  async get(motebitId: string): Promise<AgentServiceListing | null> {
    const row = this.stmtGet.get(motebitId) as ServiceListingRow | undefined;
    return row ? rowToServiceListing(row) : null;
  }

  async set(listing: AgentServiceListing): Promise<void> {
    this.stmtSet.run(
      listing.listing_id,
      listing.motebit_id,
      JSON.stringify(listing.capabilities),
      JSON.stringify(listing.pricing),
      listing.sla.max_latency_ms,
      listing.sla.availability_guarantee,
      listing.description,
      listing.updated_at,
    );
  }

  async list(): Promise<AgentServiceListing[]> {
    const rows = this.stmtList.all() as ServiceListingRow[];
    return rows.map(rowToServiceListing);
  }

  async delete(listingId: string): Promise<void> {
    this.stmtDelete.run(listingId);
  }
}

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
    allocation_id: row.allocation_id,
    goal_id: row.goal_id,
    candidate_motebit_id: row.candidate_motebit_id,
    amount_locked: row.amount_locked,
    currency: row.currency,
    created_at: row.created_at,
    status: row.status as BudgetAllocation["status"],
  };
}

export class SqliteBudgetAllocationStore {
  private stmtGet: PreparedStatement;
  private stmtCreate: PreparedStatement;
  private stmtUpdateStatus: PreparedStatement;
  private stmtListByGoal: PreparedStatement;

  constructor(db: DatabaseDriver) {
    this.stmtGet = db.prepare(`SELECT * FROM budget_allocations WHERE allocation_id = ?`);
    this.stmtCreate = db.prepare(
      `INSERT INTO budget_allocations
       (allocation_id, goal_id, candidate_motebit_id, amount_locked, currency, created_at, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtUpdateStatus = db.prepare(
      `UPDATE budget_allocations SET status = ? WHERE allocation_id = ?`,
    );
    this.stmtListByGoal = db.prepare(
      `SELECT * FROM budget_allocations WHERE goal_id = ? ORDER BY created_at DESC`,
    );
  }

  async get(allocationId: string): Promise<BudgetAllocation | null> {
    const row = this.stmtGet.get(allocationId) as BudgetAllocationRow | undefined;
    return row ? rowToBudgetAllocation(row) : null;
  }

  async create(allocation: BudgetAllocation): Promise<void> {
    this.stmtCreate.run(
      allocation.allocation_id,
      allocation.goal_id,
      allocation.candidate_motebit_id,
      allocation.amount_locked,
      allocation.currency,
      allocation.created_at,
      allocation.status,
    );
  }

  async updateStatus(allocationId: string, status: string): Promise<void> {
    this.stmtUpdateStatus.run(status, allocationId);
  }

  async listByGoal(goalId: string): Promise<BudgetAllocation[]> {
    const rows = this.stmtListByGoal.all(goalId) as BudgetAllocationRow[];
    return rows.map(rowToBudgetAllocation);
  }
}

interface SettlementRow {
  settlement_id: string;
  allocation_id: string;
  // Payee. Nullable in the DB for backward-compat with rows persisted
  // before SettlementRecord named its payee; `rowToSettlement` surfaces
  // legacy rows as "" which fails wire-schema downstream (same fail-closed
  // signal as the self-attestation columns below).
  motebit_id: string | null;
  receipt_hash: string;
  ledger_hash: string | null;
  amount_settled: number;
  platform_fee: number;
  platform_fee_rate: number;
  status: string;
  settled_at: number;
  // Lane discriminant added by migration v37. Nullable in the DB for
  // backward-compat with rows persisted before SettlementRecord gained
  // the field; `rowToSettlement` COALESCEs to "relay" on read because
  // the only settlements that could have been signed pre-v37 were
  // relay-custody (the p2p audit path always inserted the row with
  // settlement_mode='p2p' explicitly via raw SQL).
  settlement_mode: string | null;
  // Self-attestation columns added by the audit-#1 schema migration.
  // Nullable in the DB for backward-compat with rows persisted before
  // SettlementRecord became signed; required in the wire format. Legacy
  // rows return through `rowToSettlement` with empty strings, which will
  // fail wire-schema validation downstream — that's the intended fail-
  // closed signal that the row predates self-attestation and shouldn't
  // be re-emitted as a current-protocol artifact.
  issuer_relay_id: string | null;
  suite: string | null;
  signature: string | null;
}

function rowToSettlement(row: SettlementRow): SettlementRecord {
  return {
    settlement_id: row.settlement_id,
    allocation_id: row.allocation_id,
    motebit_id: row.motebit_id ?? "",
    receipt_hash: row.receipt_hash,
    ledger_hash: row.ledger_hash,
    amount_settled: row.amount_settled,
    platform_fee: row.platform_fee,
    platform_fee_rate: row.platform_fee_rate,
    // Pre-v37 rows default to "relay" — the only lane that could have
    // been written under the prior schema where p2p audit rows always
    // set the column explicitly.
    settlement_mode: (row.settlement_mode as SettlementRecord["settlement_mode"] | null) ?? "relay",
    status: row.status as SettlementRecord["status"],
    settled_at: row.settled_at,
    // Pre-audit-#1 rows persisted before SettlementRecord became signed
    // surface as empty strings here. Wire-schema validation downstream
    // rejects them — that's the intended fail-closed signal that the
    // row predates self-attestation. Future work: a separate
    // `LegacySettlementRecord` type if upstream needs to distinguish.
    issuer_relay_id: row.issuer_relay_id ?? "",
    suite: (row.suite as SettlementRecord["suite"] | null) ?? "motebit-jcs-ed25519-b64-v1",
    signature: row.signature ?? "",
  };
}

export class SqliteSettlementStore {
  private stmtGet: PreparedStatement;
  private stmtCreate: PreparedStatement;
  private stmtListByAllocation: PreparedStatement;

  constructor(db: DatabaseDriver) {
    this.stmtGet = db.prepare(`SELECT * FROM settlements WHERE settlement_id = ?`);
    this.stmtCreate = db.prepare(
      `INSERT INTO settlements
       (settlement_id, allocation_id, motebit_id, receipt_hash, ledger_hash, amount_settled, platform_fee, platform_fee_rate, status, settled_at, settlement_mode, issuer_relay_id, suite, signature)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.stmtListByAllocation = db.prepare(
      `SELECT * FROM settlements WHERE allocation_id = ? ORDER BY settled_at DESC`,
    );
  }

  async get(settlementId: string): Promise<SettlementRecord | null> {
    const row = this.stmtGet.get(settlementId) as SettlementRow | undefined;
    return row ? rowToSettlement(row) : null;
  }

  async create(settlement: SettlementRecord): Promise<void> {
    this.stmtCreate.run(
      settlement.settlement_id,
      settlement.allocation_id,
      settlement.motebit_id,
      settlement.receipt_hash,
      settlement.ledger_hash,
      settlement.amount_settled,
      settlement.platform_fee,
      settlement.platform_fee_rate,
      settlement.status,
      settlement.settled_at,
      settlement.settlement_mode,
      settlement.issuer_relay_id,
      settlement.suite,
      settlement.signature,
    );
  }

  async listByAllocation(allocationId: string): Promise<SettlementRecord[]> {
    const rows = this.stmtListByAllocation.all(allocationId) as SettlementRow[];
    return rows.map(rowToSettlement);
  }
}

interface LatencyStatRow {
  id: number;
  motebit_id: string;
  remote_motebit_id: string;
  latency_ms: number;
  recorded_at: number;
}

export class SqliteLatencyStatsStore {
  private stmtRecord: PreparedStatement;
  private stmtGetStats: PreparedStatement;

  constructor(db: DatabaseDriver) {
    this.stmtRecord = db.prepare(
      `INSERT INTO latency_stats (motebit_id, remote_motebit_id, latency_ms, recorded_at)
       VALUES (?, ?, ?, ?)`,
    );
    this.stmtGetStats = db.prepare(
      `SELECT latency_ms FROM latency_stats
       WHERE motebit_id = ? AND remote_motebit_id = ?
       ORDER BY recorded_at DESC LIMIT ?`,
    );
  }

  async record(motebitId: string, remoteMotebitId: string, latencyMs: number): Promise<void> {
    this.stmtRecord.run(motebitId, remoteMotebitId, latencyMs, Date.now());
  }

  async getStats(
    motebitId: string,
    remoteMotebitId: string,
    limit = 100,
  ): Promise<{ avg_ms: number; p95_ms: number; sample_count: number }> {
    const rows = this.stmtGetStats.all(motebitId, remoteMotebitId, limit) as LatencyStatRow[];
    if (rows.length === 0) return { avg_ms: 0, p95_ms: 0, sample_count: 0 };

    const values = rows.map((r) => r.latency_ms);
    const avg_ms = values.reduce((a, b) => a + b, 0) / values.length;
    const sorted = [...values].sort((a, b) => a - b);
    const p95Index = Math.min(Math.ceil(sorted.length * 0.95) - 1, sorted.length - 1);
    const p95_ms = sorted[p95Index]!;

    return { avg_ms, p95_ms, sample_count: values.length };
  }
}

// === Credential Store ===

export class SqliteCredentialStore {
  private stmtSave: PreparedStatement;
  private stmtBySubject: PreparedStatement;
  private stmtList: PreparedStatement;
  private stmtListByType: PreparedStatement;

  constructor(db: DatabaseDriver) {
    this.stmtSave = db.prepare(
      `INSERT OR REPLACE INTO issued_credentials
       (credential_id, subject_motebit_id, issuer_did, credential_type, credential_json, issued_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    this.stmtBySubject = db.prepare(
      `SELECT * FROM issued_credentials WHERE subject_motebit_id = ? ORDER BY issued_at DESC LIMIT ?`,
    );
    this.stmtList = db.prepare(
      `SELECT * FROM issued_credentials WHERE issuer_did LIKE ? OR subject_motebit_id LIKE ? ORDER BY issued_at DESC LIMIT ?`,
    );
    this.stmtListByType = db.prepare(
      `SELECT * FROM issued_credentials WHERE (issuer_did LIKE ? OR subject_motebit_id LIKE ?) AND credential_type = ? ORDER BY issued_at DESC LIMIT ?`,
    );
  }

  save(credential: StoredCredential): void {
    this.stmtSave.run(
      credential.credential_id,
      credential.subject_motebit_id,
      credential.issuer_did,
      credential.credential_type,
      credential.credential_json,
      credential.issued_at,
    );
  }

  listBySubject(subjectMotebitId: string, limit = 100): StoredCredential[] {
    return this.stmtBySubject.all(subjectMotebitId, limit) as StoredCredential[];
  }

  list(motebitId: string, type?: string, limit = 100): StoredCredential[] {
    const pattern = `%${motebitId}%`;
    if (type) {
      return this.stmtListByType.all(pattern, pattern, type, limit) as StoredCredential[];
    }
    return this.stmtList.all(pattern, pattern, limit) as StoredCredential[];
  }
}

// === Factory ===

/**
 * Persistent `GrantSpendStore` — the durable blast-radius accumulator the
 * money meter consumes (`@motebit/runtime` money-meter.ts). Persistence is
 * load-bearing for the LIFETIME ceiling: the in-memory reference store
 * re-arms the delegator's total bound on every process restart.
 *
 * Atomicity: the interface contract (`@motebit/policy` grant-blast-radius)
 * is a SINGLE atomic check-and-commit. Achieved here by running
 * read → `evaluateBlastRadius` → write inside one `driver.transaction`
 * (synchronous under better-sqlite3; savepoint-composable), so two
 * concurrent money actions cannot both pass a ceiling check before either
 * commits.
 */
export class SqliteGrantSpendStore implements GrantSpendStore {
  private stmtGet: PreparedStatement;
  private stmtPut: PreparedStatement;

  constructor(private readonly driver: DatabaseDriver) {
    this.stmtGet = driver.prepare(`SELECT * FROM grant_spend_state WHERE grant_id = ?`);
    this.stmtPut = driver.prepare(
      `INSERT OR REPLACE INTO grant_spend_state
       (grant_id, window_started_at, window_spent_micro, window_action_count,
        per_counterparty_json, lifetime_spent_micro, high_water_nonce)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
  }

  tryConsume(input: {
    grant_id: string;
    ceiling: GrantSpendCeiling;
    action: MoneyAction;
    nonce: number;
    now: number;
  }): Promise<BlastRadiusDecision> {
    const decision = this.driver.transaction(() => {
      const row = this.stmtGet.get(input.grant_id) as
        | {
            grant_id: string;
            window_started_at: number;
            window_spent_micro: number;
            window_action_count: number;
            per_counterparty_json: string;
            lifetime_spent_micro: number;
            high_water_nonce: number;
          }
        | undefined;
      const state: GrantSpendState =
        row === undefined
          ? freshGrantSpendState(input.grant_id, input.now)
          : {
              grant_id: row.grant_id,
              window_started_at: row.window_started_at,
              window_spent_micro: row.window_spent_micro,
              window_action_count: row.window_action_count,
              per_counterparty_micro: JSON.parse(row.per_counterparty_json) as Record<
                string,
                number
              >,
              lifetime_spent_micro: row.lifetime_spent_micro,
              high_water_nonce: row.high_water_nonce,
            };
      const evaluated = evaluateBlastRadius(
        input.ceiling,
        state,
        input.action,
        input.nonce,
        input.now,
      );
      if (evaluated.decision.allowed && evaluated.nextState) {
        const next = evaluated.nextState;
        this.stmtPut.run(
          next.grant_id,
          next.window_started_at,
          next.window_spent_micro,
          next.window_action_count,
          JSON.stringify(next.per_counterparty_micro),
          next.lifetime_spent_micro,
          next.high_water_nonce,
        );
      }
      return evaluated.decision;
    });
    return Promise.resolve(decision);
  }

  /**
   * `GrantSpendStore.tryConsumeSync` — the registry paths' commit. The same
   * single `driver.transaction` as {@link tryConsume} (left exactly as it
   * was: a deferred `BEGIN`; under WAL a transaction whose read snapshot is
   * stale cannot upgrade to a write and throws `SQLITE_BUSY_SNAPSHOT`,
   * writing nothing). It re-reads the CURRENT row and re-evaluates with the
   * given `now`. A conflict is THROWN, never retried here: the runtime's
   * money guard turns the `SQLITE_BUSY*` family into a marked refusal.
   */
  tryConsumeSync(input: {
    grant_id: string;
    ceiling: GrantSpendCeiling;
    action: MoneyAction;
    nonce: number;
    now: number;
  }): BlastRadiusDecision {
    return this.driver.transaction(() => {
      const row = this.stmtGet.get(input.grant_id) as
        | {
            grant_id: string;
            window_started_at: number;
            window_spent_micro: number;
            window_action_count: number;
            per_counterparty_json: string;
            lifetime_spent_micro: number;
            high_water_nonce: number;
          }
        | undefined;
      const state: GrantSpendState =
        row === undefined
          ? freshGrantSpendState(input.grant_id, input.now)
          : {
              grant_id: row.grant_id,
              window_started_at: row.window_started_at,
              window_spent_micro: row.window_spent_micro,
              window_action_count: row.window_action_count,
              per_counterparty_micro: JSON.parse(row.per_counterparty_json) as Record<
                string,
                number
              >,
              lifetime_spent_micro: row.lifetime_spent_micro,
              high_water_nonce: row.high_water_nonce,
            };
      const evaluated = evaluateBlastRadius(
        input.ceiling,
        state,
        input.action,
        input.nonce,
        input.now,
      );
      if (evaluated.decision.allowed && evaluated.nextState) {
        const next = evaluated.nextState;
        this.stmtPut.run(
          next.grant_id,
          next.window_started_at,
          next.window_spent_micro,
          next.window_action_count,
          JSON.stringify(next.per_counterparty_micro),
          next.lifetime_spent_micro,
          next.high_water_nonce,
        );
      }
      return evaluated.decision;
    });
  }

  /** Test/inspection helper — current accumulator for a grant, if any. */
  peek(grantId: string): GrantSpendState | undefined {
    const row = this.stmtGet.get(grantId) as
      | {
          grant_id: string;
          window_started_at: number;
          window_spent_micro: number;
          window_action_count: number;
          per_counterparty_json: string;
          lifetime_spent_micro: number;
          high_water_nonce: number;
        }
      | undefined;
    if (row === undefined) return undefined;
    return {
      grant_id: row.grant_id,
      window_started_at: row.window_started_at,
      window_spent_micro: row.window_spent_micro,
      window_action_count: row.window_action_count,
      per_counterparty_micro: JSON.parse(row.per_counterparty_json) as Record<string, number>,
      lifetime_spent_micro: row.lifetime_spent_micro,
      high_water_nonce: row.high_water_nonce,
    };
  }
}

export interface MotebitDatabase {
  db: DatabaseDriver;
  eventStore: SqliteEventStore;
  memoryStorage: SqliteMemoryStorage;
  identityStorage: SqliteIdentityStorage;
  auditLog: SqliteAuditLog;
  stateSnapshot: SqliteStateSnapshot;
  toolAuditSink: SqliteToolAuditSink;
  /**
   * audit-chain-2 — durable hash-chained audit store. Wires into
   * `StorageAdapters.auditChainStore` so the runtime auto-wraps
   * the tool-audit sink in `ChainedAuditSink` for tamper-evidence.
   * Surface code passes both `toolAuditSink` and `auditChainStore`
   * through to `runtime` adapters; the runtime composes.
   */
  auditChainStore: SqliteAuditChainStore;
  goalStore: SqliteGoalStore;
  goalOutcomeStore: SqliteGoalOutcomeStore;
  approvalStore: SqliteApprovalStore;
  goalRunStore: SqliteGoalRunStore;
  runtimeLivenessStore: SqliteRuntimeLivenessStore;
  haltStore: SqliteHaltStore;
  paidIntentStore: SqlitePaidIntentStore;
  runEvidenceStore: SqliteRunEvidenceStore;
  commandReplayStore: SqliteCommandReplayStore;
  conversationStore: SqliteConversationStore;
  planStore: SqlitePlanStore;
  gradientStore: SqliteGradientStore;
  agentTrustStore: SqliteAgentTrustStore;
  serviceListingStore: SqliteServiceListingStore;
  budgetAllocationStore: SqliteBudgetAllocationStore;
  settlementStore: SqliteSettlementStore;
  latencyStatsStore: SqliteLatencyStatsStore;
  credentialStore: SqliteCredentialStore;
  grantSpendStore: SqliteGrantSpendStore;
  close(): void;
}

/** Run schema creation and migrations on a DatabaseDriver, return MotebitDatabase. */
export function createMotebitDatabaseFromDriver(driver: DatabaseDriver): MotebitDatabase {
  driver.pragma("journal_mode = WAL");
  driver.pragma("wal_autocheckpoint = 1000");
  driver.pragma("foreign_keys = ON");
  // Enable incremental auto-vacuum so deleted pages are reclaimable via
  // PRAGMA incremental_vacuum without a full VACUUM. Only takes effect on
  // new databases (no-op if tables already exist with a different mode).
  driver.pragma("auto_vacuum = INCREMENTAL");

  initSchema(driver);
  runMigrations(driver, PERSISTENCE_MIGRATIONS);

  const eventStore = new SqliteEventStore(driver);
  const memoryStorage = new SqliteMemoryStorage(driver);
  const identityStorage = new SqliteIdentityStorage(driver);
  const auditLog = new SqliteAuditLog(driver);
  const stateSnapshot = new SqliteStateSnapshot(driver);
  const toolAuditSink = new SqliteToolAuditSink(driver);
  const auditChainStore = new SqliteAuditChainStore(driver);
  const goalStore = new SqliteGoalStore(driver);
  const goalOutcomeStore = new SqliteGoalOutcomeStore(driver);
  const approvalStore = new SqliteApprovalStore(driver);
  const goalRunStore = new SqliteGoalRunStore(driver);
  const runtimeLivenessStore = new SqliteRuntimeLivenessStore(driver);
  const haltStore = new SqliteHaltStore(driver);
  const paidIntentStore = new SqlitePaidIntentStore(driver);
  const runEvidenceStore = new SqliteRunEvidenceStore(driver);
  const commandReplayStore = new SqliteCommandReplayStore(driver);
  const conversationStore = new SqliteConversationStore(driver);
  const planStore = new SqlitePlanStore(driver);
  const gradientStore = new SqliteGradientStore(driver);
  const agentTrustStore = new SqliteAgentTrustStore(driver);
  const serviceListingStore = new SqliteServiceListingStore(driver);
  const budgetAllocationStore = new SqliteBudgetAllocationStore(driver);
  const settlementStore = new SqliteSettlementStore(driver);
  const latencyStatsStore = new SqliteLatencyStatsStore(driver);
  const credentialStore = new SqliteCredentialStore(driver);
  const grantSpendStore = new SqliteGrantSpendStore(driver);

  return {
    db: driver,
    eventStore,
    memoryStorage,
    identityStorage,
    auditLog,
    stateSnapshot,
    toolAuditSink,
    auditChainStore,
    goalStore,
    goalOutcomeStore,
    approvalStore,
    goalRunStore,
    runtimeLivenessStore,
    haltStore,
    paidIntentStore,
    runEvidenceStore,
    commandReplayStore,
    conversationStore,
    planStore,
    gradientStore,
    agentTrustStore,
    serviceListingStore,
    budgetAllocationStore,
    settlementStore,
    latencyStatsStore,
    credentialStore,
    grantSpendStore,
    close() {
      driver.close();
    },
  };
}

/**
 * Thin wrapper that adapts better-sqlite3's Database to DatabaseDriver.
 * Uses createRequire so better-sqlite3 is loaded lazily (not at module load time).
 */
/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- Dynamic require of better-sqlite3 returns untyped Database */
class BetterSqliteDriver implements DatabaseDriver {
  readonly driverName = "better-sqlite3";
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private inner: any;

  /** `Database` is the better-sqlite3 constructor that already passed the load probe. */
  constructor(Database: BetterSqlite3Constructor, dbPath: string) {
    this.inner = new Database(dbPath);
    // Read once so a file that is not a database (SQLITE_NOTADB) fails in
    // the open phase, not later inside the schema — closing the handle.
    try {
      this.inner.prepare("SELECT count(*) FROM sqlite_master").get();
    } catch (err: unknown) {
      this.inner.close();
      throw err;
    }
  }

  exec(sql: string): void {
    this.inner.exec(sql);
  }

  prepare(sql: string): PreparedStatement {
    return this.inner.prepare(sql);
  }

  pragma(sql: string): unknown {
    return this.inner.pragma(sql);
  }

  close(): void {
    this.inner.close();
  }

  transaction<T>(fn: () => T): T {
    // better-sqlite3 exposes `db.transaction(fn)` which returns a *factory*
    // we then invoke — it handles BEGIN/COMMIT/ROLLBACK plus savepoint-based
    // nesting automatically. Error on fn() propagates through after rollback,
    // matching the DatabaseDriver contract.
    const wrapped = this.inner.transaction(fn);
    return wrapped() as T;
  }
}
/* eslint-enable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return */

/** better-sqlite3 is an optionalDependency, loaded lazily so a missing module is catchable. */
function defaultLoadBetterSqlite3(): unknown {
  const require = createRequire(import.meta.url);
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("better-sqlite3");
}

export interface OpenMotebitDatabaseOptions {
  /**
   * Returns the better-sqlite3 `Database` constructor. Default: `require("better-sqlite3")`.
   * A seam for tests that simulate a module-load failure or observe the handle.
   */
  loadBetterSqlite3?: () => unknown;
}

/**
 * Sync factory — better-sqlite3 only, never a fallback.
 *
 * Throws `DatabaseOpenError`:
 *   - `native_unavailable` when better-sqlite3 cannot be loaded;
 *   - `open_failed` when it loads but cannot open `dbPath`;
 *   - `schema_failed` when the schema, a migration, or a store's statement
 *     fails against the opened file. The handle is closed first, so a
 *     refused open never leaves the file held.
 */
export function createMotebitDatabase(
  dbPath: string,
  options: OpenMotebitDatabaseOptions = {},
): MotebitDatabase {
  // Phase 1 — LOAD. Only an error here means "better-sqlite3 cannot be
  // loaded": the addon loads lazily inside the constructor, so the probe
  // constructs an anonymous in-memory database.
  const Database = loadBetterSqlite3Probed(dbPath, options.loadBetterSqlite3);

  // Phase 2 — OPEN the file.
  let driver: BetterSqliteDriver;
  try {
    driver = new BetterSqliteDriver(Database, dbPath);
  } catch (err: unknown) {
    throw new DatabaseOpenError("open_failed", dbPath, err);
  }

  // Phase 3 — SCHEMA (pragmas, initSchema, migrations, store statements).
  try {
    return createMotebitDatabaseFromDriver(driver);
  } catch (err: unknown) {
    const repair = knownRepair(driver);
    try {
      driver.close();
    } catch {
      // The schema error is the one to report; a close failure adds nothing.
    }
    throw new DatabaseOpenError("schema_failed", dbPath, err, repair ? { repair } : {});
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type BetterSqlite3Constructor = new (path: string) => any;

function loadBetterSqlite3Probed(
  dbPath: string,
  load: () => unknown = defaultLoadBetterSqlite3,
): BetterSqlite3Constructor {
  try {
    const Database = load() as BetterSqlite3Constructor;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const probe = new Database(":memory:");
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access
    probe.close();
    return Database;
  } catch (err: unknown) {
    throw new DatabaseOpenError("native_unavailable", dbPath, err);
  }
}

/**
 * The exact manual repair for a known schema shape, or undefined. Read-only.
 * S3 (a desktop build created the file first): the CLI's migration that adds
 * `events.device_id` was skipped by the shared `user_version`.
 */
function knownRepair(driver: DatabaseDriver): string | undefined {
  try {
    const cols = driver.prepare("PRAGMA table_info(events)").all() as { name: string }[];
    if (cols.length > 0 && !cols.some((c) => c.name === "device_id")) {
      return "ALTER TABLE events ADD COLUMN device_id TEXT";
    }
  } catch {
    // No hint is better than a wrong one.
  }
  return undefined;
}

/**
 * Async factory. better-sqlite3 always; the sql.js (WASM) fallback ONLY for
 * `:memory:` and ONLY when better-sqlite3 cannot be loaded at all.
 *
 * A file-backed path never falls back: sql.js reads only the main file
 * (ignoring the `-wal`) and writes the whole file back, which destroys data
 * other processes committed. Every other failure — an SQLite error, a schema
 * or prepare failure — is a `DatabaseOpenError`, never a fallback.
 */
export async function openMotebitDatabase(
  dbPath: string,
  options: OpenMotebitDatabaseOptions = {},
): Promise<MotebitDatabase> {
  try {
    return createMotebitDatabase(dbPath, options);
  } catch (err: unknown) {
    if (
      err instanceof DatabaseOpenError &&
      err.kind === "native_unavailable" &&
      dbPath === ":memory:"
    ) {
      const { SqlJsDriver } = await import("./sqljs-driver.js");
      const driver = await SqlJsDriver.open(dbPath);
      return createMotebitDatabaseFromDriver(driver);
    }
    throw err;
  }
}

// The typed open refusal. Imported here, at the end, so the schema's line
// numbers (cited by the identity-authority census) stay where they were.
import { DatabaseOpenError } from "./driver.js";
export { DatabaseOpenError, sqliteBackupCommand, sqliteRunCommand } from "./driver.js";
export type { DatabaseOpenErrorKind, DatabaseOpenErrorDetail } from "./driver.js";
