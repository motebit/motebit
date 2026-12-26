/**
 * Lightweight database migration framework for the Motebit relay.
 *
 * Standard pattern: ordered, idempotent, tracked migrations.
 * Each migration runs in a transaction — failure rolls back that migration only.
 * Never modify an existing migration — always add new ones.
 */

import { boundIssuerDid } from "@motebit/market";
import type { DatabaseDriver } from "@motebit/persistence";
import { isEncryptedField } from "@motebit/encryption";
import { createLogger } from "./logger.js";
import {
  redactMemoryFormedPayload,
  redactMemoryAuditPayload,
  redactMemoryConsolidatedPayload,
} from "./redaction.js";
import { IDENTITY_KEYS_BACKFILL_SQL } from "./identity-keys.js";
import { DISPUTE_FUND_ACTIONS_DDL, backfillDisputeFundActions } from "./dispute-fund-ledger.js";
import { backfillAllocationEscrow, installAllocationEscrowGuards } from "./allocation-escrow.js";
import { createAnchorBroadcastsTable } from "./anchor-broadcasts.js";
import { RECEIPT_DEDUP_INDEX_DDL } from "./receipt-dedup.js";

const logger = createLogger({ service: "migrations" });

export interface Migration {
  version: number;
  name: string;
  up: (db: DatabaseDriver) => void;
}

const MIGRATIONS_TABLE = `
  CREATE TABLE IF NOT EXISTS relay_schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  );
`;

/** Get current schema version (0 if no migrations have run). */
export function getSchemaVersion(db: DatabaseDriver): number {
  db.exec(MIGRATIONS_TABLE);
  const row = db.prepare("SELECT MAX(version) as version FROM relay_schema_migrations").get() as
    { version: number | null } | undefined;
  return row?.version ?? 0;
}

/**
 * Run all pending migrations in order. Idempotent.
 *
 * - Creates the tracking table if it doesn't exist
 * - Skips migrations already applied (version <= current)
 * - Each migration runs in a transaction (rollback on failure)
 * - Inserts tracking record after each successful migration
 */
export function runMigrations(db: DatabaseDriver, migrations: Migration[]): void {
  db.exec(MIGRATIONS_TABLE);

  const current = getSchemaVersion(db);

  // Sort by version to guarantee order
  const sorted = [...migrations].sort((a, b) => a.version - b.version);

  // Validate no duplicate versions
  const seen = new Set<number>();
  for (const m of sorted) {
    if (seen.has(m.version)) {
      throw new Error(`Duplicate migration version: ${m.version}`);
    }
    seen.add(m.version);
  }

  for (const migration of sorted) {
    if (migration.version <= current) continue;

    logger.info("migration.start", { version: migration.version, name: migration.name });

    db.exec("BEGIN");
    try {
      migration.up(db);

      db.prepare(
        "INSERT INTO relay_schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
      ).run(migration.version, migration.name, Date.now());

      db.exec("COMMIT");

      logger.info("migration.complete", { version: migration.version, name: migration.name });
    } catch (err) {
      db.exec("ROLLBACK");
      throw new Error(
        `Migration ${migration.version} (${migration.name}) failed: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
  }
}

// ── Relay Migrations ──────────────────────────────────────────────────────
//
// Append-only. Never edit a shipped migration — always add a new one below.
// Each entry is one dated schema change; the list IS the history.
// See `docs/doctrine/migration-cleanup.md` for why the chain stays this way.
//
// v13 and v14 carry PRAGMA-guarded ALTERs where other ALTER-heavy migrations
// don't — one-time defensive hardening; the inline comment at each site has
// the specifics.

export const relayMigrations: Migration[] = [
  {
    version: 1,
    name: "initial_schema",
    up: (db) => {
      // Agent discovery registry
      db.exec(`
        CREATE TABLE IF NOT EXISTS agent_registry (
          motebit_id    TEXT PRIMARY KEY,
          public_key    TEXT NOT NULL,
          endpoint_url  TEXT NOT NULL,
          capabilities  TEXT NOT NULL DEFAULT '[]',
          metadata      TEXT,
          registered_at INTEGER NOT NULL,
          last_heartbeat INTEGER NOT NULL,
          expires_at    INTEGER NOT NULL
        );
      `);

      // Market relay tables
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_service_listings (
          listing_id    TEXT PRIMARY KEY,
          motebit_id    TEXT NOT NULL,
          capabilities  TEXT NOT NULL DEFAULT '[]',
          pricing       TEXT NOT NULL DEFAULT '[]',
          sla_max_latency_ms INTEGER NOT NULL DEFAULT 5000,
          sla_availability REAL NOT NULL DEFAULT 0.99,
          description   TEXT NOT NULL DEFAULT '',
          pay_to_address TEXT,
          regulatory_risk REAL,
          updated_at    INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS relay_latency_stats (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          motebit_id TEXT NOT NULL,
          remote_motebit_id TEXT NOT NULL,
          latency_ms REAL NOT NULL,
          recorded_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS relay_delegation_edges (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          from_motebit_id TEXT NOT NULL,
          to_motebit_id TEXT NOT NULL,
          trust REAL NOT NULL DEFAULT 0.1,
          cost REAL NOT NULL DEFAULT 0,
          latency_ms REAL NOT NULL DEFAULT 5000,
          reliability REAL NOT NULL DEFAULT 0.5,
          regulatory_risk REAL NOT NULL DEFAULT 0,
          recorded_at INTEGER NOT NULL,
          receipt_hash TEXT
        );
      `);

      // Settlement ledger
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_settlements (
          settlement_id TEXT PRIMARY KEY,
          allocation_id TEXT NOT NULL UNIQUE,
          task_id TEXT NOT NULL DEFAULT '',
          motebit_id TEXT NOT NULL DEFAULT '',
          receipt_hash TEXT NOT NULL DEFAULT '',
          ledger_hash TEXT,
          amount_settled INTEGER NOT NULL,
          platform_fee INTEGER NOT NULL DEFAULT 0,
          platform_fee_rate REAL NOT NULL DEFAULT 0.05,
          status TEXT NOT NULL,
          settled_at INTEGER NOT NULL
        );
      `);

      // Budget allocations
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_allocations (
          allocation_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL UNIQUE,
          motebit_id TEXT NOT NULL,
          amount_locked INTEGER NOT NULL,
          currency TEXT NOT NULL DEFAULT 'USDC',
          status TEXT NOT NULL DEFAULT 'locked',
          created_at INTEGER NOT NULL,
          settled_at INTEGER,
          released_at INTEGER
        );
      `);

      // Collaborative plan proposals
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_proposals (
          proposal_id TEXT PRIMARY KEY,
          plan_id TEXT NOT NULL,
          initiator_motebit_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          plan_snapshot TEXT,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS relay_proposal_participants (
          proposal_id TEXT NOT NULL,
          motebit_id TEXT NOT NULL,
          assigned_steps TEXT NOT NULL DEFAULT '[]',
          response TEXT,
          counter_steps TEXT,
          responded_at INTEGER,
          signature TEXT,
          PRIMARY KEY (proposal_id, motebit_id)
        );

        CREATE TABLE IF NOT EXISTS relay_collaborative_step_results (
          proposal_id TEXT NOT NULL,
          step_id TEXT NOT NULL,
          motebit_id TEXT NOT NULL,
          status TEXT NOT NULL,
          result_summary TEXT,
          receipt TEXT,
          completed_at INTEGER NOT NULL,
          PRIMARY KEY (proposal_id, step_id)
        );
      `);

      // Verifiable credentials
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_credentials (
          credential_id TEXT PRIMARY KEY,
          subject_motebit_id TEXT NOT NULL,
          issuer_did TEXT NOT NULL,
          credential_type TEXT NOT NULL,
          credential_json TEXT NOT NULL,
          issued_at INTEGER NOT NULL
        );
      `);

      // Execution ledgers
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_execution_ledgers (
          ledger_id TEXT PRIMARY KEY,
          motebit_id TEXT NOT NULL,
          goal_id TEXT NOT NULL,
          plan_id TEXT,
          manifest_json TEXT NOT NULL,
          content_hash TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
      `);

      // Key succession
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_key_successions (
          id INTEGER PRIMARY KEY,
          motebit_id TEXT NOT NULL,
          old_public_key TEXT NOT NULL,
          new_public_key TEXT NOT NULL,
          timestamp INTEGER NOT NULL,
          reason TEXT,
          old_key_signature TEXT,
          new_key_signature TEXT NOT NULL,
          recovery INTEGER DEFAULT 0,
          guardian_signature TEXT,
          created_at TEXT DEFAULT (datetime('now'))
        );
      `);

      // Token blacklist
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_token_blacklist (
          jti TEXT PRIMARY KEY,
          motebit_id TEXT NOT NULL,
          revoked_at TEXT DEFAULT (datetime('now')),
          expires_at INTEGER NOT NULL
        );
      `);

      // Revoked credentials
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_revoked_credentials (
          credential_id TEXT PRIMARY KEY,
          motebit_id TEXT NOT NULL,
          revoked_at TEXT DEFAULT (datetime('now')),
          reason TEXT,
          revoked_by TEXT
        );
      `);
    },
  },

  {
    version: 2,
    name: "add_indexes",
    up: (db) => {
      // Service listings
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_relay_listings_motebit ON relay_service_listings(motebit_id);",
      );

      // Latency stats
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_relay_latency_pair ON relay_latency_stats(motebit_id, remote_motebit_id);",
      );

      // Delegation edges
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_delegation_edges_from ON relay_delegation_edges(from_motebit_id);",
      );

      // Settlements
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_relay_settlements_alloc ON relay_settlements(allocation_id);",
      );
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_relay_settlements_motebit ON relay_settlements(motebit_id);",
      );
      db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_settlements_dedup ON relay_settlements(task_id, motebit_id);",
      );

      // Allocations
      db.exec("CREATE INDEX IF NOT EXISTS idx_allocations_task ON relay_allocations(task_id);");
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_allocations_status ON relay_allocations(status) WHERE status = 'locked';",
      );

      // Proposals
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_relay_proposals_initiator ON relay_proposals(initiator_motebit_id);",
      );

      // Credentials
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_relay_creds_subject ON relay_credentials(subject_motebit_id);",
      );

      // Execution ledgers
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_relay_ledgers_motebit ON relay_execution_ledgers(motebit_id);",
      );
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_relay_ledgers_goal ON relay_execution_ledgers(goal_id);",
      );

      // Key successions
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_relay_key_successions_motebit ON relay_key_successions(motebit_id);",
      );
    },
  },

  {
    version: 3,
    name: "add_column_migrations",
    up: (db) => {
      // x402 payment proof columns on relay_federation_settlements
      const fedCols = db.prepare("PRAGMA table_info(relay_federation_settlements)").all() as Array<{
        name: string;
      }>;
      const fedColNames = new Set(fedCols.map((c) => c.name));
      if (!fedColNames.has("x402_tx_hash")) {
        db.exec("ALTER TABLE relay_federation_settlements ADD COLUMN x402_tx_hash TEXT");
      }
      if (!fedColNames.has("x402_network")) {
        db.exec("ALTER TABLE relay_federation_settlements ADD COLUMN x402_network TEXT");
      }

      // x402 payment proof columns on relay_settlements
      const settleCols = db.prepare("PRAGMA table_info(relay_settlements)").all() as Array<{
        name: string;
      }>;
      const settleColNames = new Set(settleCols.map((c) => c.name));
      if (!settleColNames.has("x402_tx_hash")) {
        db.exec("ALTER TABLE relay_settlements ADD COLUMN x402_tx_hash TEXT");
      }
      if (!settleColNames.has("x402_network")) {
        db.exec("ALTER TABLE relay_settlements ADD COLUMN x402_network TEXT");
      }

      // agent_registry column additions
      const agentCols = db.prepare("PRAGMA table_info(agent_registry)").all() as Array<{
        name: string;
      }>;
      const agentColNames = new Set(agentCols.map((c) => c.name));
      if (!agentColNames.has("revoked")) {
        db.exec("ALTER TABLE agent_registry ADD COLUMN revoked INTEGER DEFAULT 0");
      }
      if (!agentColNames.has("guardian_public_key")) {
        db.exec("ALTER TABLE agent_registry ADD COLUMN guardian_public_key TEXT");
      }
      if (!agentColNames.has("federation_visible")) {
        db.exec("ALTER TABLE agent_registry ADD COLUMN federation_visible INTEGER DEFAULT 1");
      }

      // revoked_by on revoked credentials
      const revokedCols = db
        .prepare("PRAGMA table_info(relay_revoked_credentials)")
        .all() as Array<{
        name: string;
      }>;
      const revokedColNames = new Set(revokedCols.map((c) => c.name));
      if (!revokedColNames.has("revoked_by")) {
        db.exec("ALTER TABLE relay_revoked_credentials ADD COLUMN revoked_by TEXT");
      }
    },
  },

  {
    version: 4,
    name: "add_relay_config",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_config (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
    },
  },
  {
    version: 5,
    name: "add_refund_log",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_refund_log (
          refund_id TEXT PRIMARY KEY,
          retry_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          allocation_id TEXT NOT NULL,
          delegator_id TEXT NOT NULL,
          amount INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'completed',
          error TEXT,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_refund_log_task ON relay_refund_log(task_id);
      `);
    },
  },
  {
    version: 6,
    name: "add_push_tokens",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_push_tokens (
          motebit_id TEXT NOT NULL,
          device_id TEXT NOT NULL,
          push_token TEXT NOT NULL,
          platform TEXT NOT NULL,
          registered_at INTEGER NOT NULL,
          expires_at INTEGER,
          PRIMARY KEY (motebit_id, device_id)
        );
        CREATE INDEX IF NOT EXISTS idx_push_tokens_motebit ON relay_push_tokens(motebit_id);
      `);
    },
  },
  {
    version: 7,
    name: "add_key_transfer_columns",
    up: (db) => {
      // Guard: columns already exist on fresh installs (createPairingTables includes them).
      const cols = (
        db.prepare("PRAGMA table_info(pairing_sessions)").all() as { name: string }[]
      ).map((c) => c.name);
      if (!cols.includes("claiming_x25519_pubkey")) {
        db.exec("ALTER TABLE pairing_sessions ADD COLUMN claiming_x25519_pubkey TEXT");
      }
      if (!cols.includes("key_transfer_payload")) {
        db.exec("ALTER TABLE pairing_sessions ADD COLUMN key_transfer_payload TEXT");
      }
    },
  },
  {
    version: 8,
    name: "add_p2p_settlement_columns",
    up: (db) => {
      // Agent settlement capabilities (explicit, not inferred from identity key)
      const agentCols = (
        db.prepare("PRAGMA table_info(agent_registry)").all() as { name: string }[]
      ).map((c) => c.name);
      if (!agentCols.includes("settlement_address")) {
        db.exec("ALTER TABLE agent_registry ADD COLUMN settlement_address TEXT");
      }
      if (!agentCols.includes("settlement_modes")) {
        db.exec("ALTER TABLE agent_registry ADD COLUMN settlement_modes TEXT DEFAULT 'relay'");
      }

      // Settlement mode tracking on relay_settlements
      const settleCols = (
        db.prepare("PRAGMA table_info(relay_settlements)").all() as { name: string }[]
      ).map((c) => c.name);
      if (!settleCols.includes("settlement_mode")) {
        db.exec("ALTER TABLE relay_settlements ADD COLUMN settlement_mode TEXT DEFAULT 'relay'");
      }
      if (!settleCols.includes("p2p_tx_hash")) {
        db.exec("ALTER TABLE relay_settlements ADD COLUMN p2p_tx_hash TEXT");
      }
      if (!settleCols.includes("payment_verification_status")) {
        db.exec(
          "ALTER TABLE relay_settlements ADD COLUMN payment_verification_status TEXT DEFAULT 'verified'",
        );
      }
      if (!settleCols.includes("payment_verified_at")) {
        db.exec("ALTER TABLE relay_settlements ADD COLUMN payment_verified_at INTEGER");
      }
      if (!settleCols.includes("payment_verification_error")) {
        db.exec("ALTER TABLE relay_settlements ADD COLUMN payment_verification_error TEXT");
      }
      if (!settleCols.includes("delegator_id")) {
        db.exec("ALTER TABLE relay_settlements ADD COLUMN delegator_id TEXT");
      }

      // Uniqueness: one settlement per (task_id, settlement_mode)
      try {
        db.exec(
          "CREATE UNIQUE INDEX IF NOT EXISTS idx_settlements_task_mode ON relay_settlements(task_id, settlement_mode)",
        );
      } catch {
        /* index may already exist */
      }
    },
  },
  {
    version: 9,
    name: "add_sweep_threshold",
    up: (db) => {
      const agentCols = (
        db.prepare("PRAGMA table_info(agent_registry)").all() as { name: string }[]
      ).map((c) => c.name);
      if (!agentCols.includes("sweep_threshold")) {
        db.exec("ALTER TABLE agent_registry ADD COLUMN sweep_threshold INTEGER");
      }
    },
  },
  {
    version: 10,
    name: "add_relay_receipts",
    up: (db) => {
      // Durable archive of the full signed ExecutionReceipt tree.
      // relay_settlements keeps only receipt_hash; this table keeps the
      // byte-identical canonical JSON so an auditor can reconstruct the
      // chain and re-verify signatures without relay contact.
      // See spec/execution-ledger-v1.md §11.1 Storage and
      // docs/doctrine/operator-transparency.md "Operational".
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_receipts (
          motebit_id        TEXT NOT NULL,
          task_id           TEXT NOT NULL,
          parent_task_id    TEXT,
          depth             INTEGER NOT NULL DEFAULT 0,
          status            TEXT NOT NULL,
          suite             TEXT NOT NULL,
          public_key        TEXT NOT NULL,
          signature         TEXT NOT NULL,
          invocation_origin TEXT,
          receipt_json      TEXT NOT NULL,
          received_at       INTEGER NOT NULL,
          PRIMARY KEY (motebit_id, task_id)
        );
      `);
      db.exec("CREATE INDEX IF NOT EXISTS idx_relay_receipts_task ON relay_receipts(task_id);");
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_relay_receipts_parent ON relay_receipts(parent_task_id, depth);",
      );
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_relay_receipts_origin ON relay_receipts(invocation_origin);",
      );
    },
  },
  {
    version: 11,
    name: "add_pending_withdrawals",
    up: (db) => {
      // Aggregation ledger for sweep-driven withdrawals. The sweep
      // enqueues here instead of firing immediately; a batch worker
      // groups by rail, applies the per-rail shouldBatchSettle policy,
      // and fires serially (or via withdrawBatch on a BatchableGuestRail).
      // See spec/settlement-v1.md §11.2 and packages/market settlement.ts.
      //
      // State machine: pending → firing → fired | failed; cancelled is
      // reserved for operator intervention. Debit on the virtual account
      // happens at enqueue time, mirroring the pre-aggregation sweep
      // invariant — the money is held the moment it's claimed for sweep.
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_pending_withdrawals (
          pending_id      TEXT PRIMARY KEY,
          motebit_id      TEXT NOT NULL,
          amount_micro    INTEGER NOT NULL,
          destination     TEXT NOT NULL,
          rail            TEXT NOT NULL,
          source          TEXT NOT NULL,
          enqueued_at     INTEGER NOT NULL,
          status          TEXT NOT NULL,
          last_attempt_at INTEGER,
          last_error      TEXT,
          withdrawal_id   TEXT,
          idempotency_key TEXT
        );
      `);
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_pending_withdrawals_rail_status ON relay_pending_withdrawals(rail, status, enqueued_at);",
      );
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_pending_withdrawals_motebit ON relay_pending_withdrawals(motebit_id, status);",
      );
    },
  },
  {
    version: 12,
    name: "pending_withdrawals_idempotency_unique",
    up: (db) => {
      // Mirror idx_relay_withdrawals_idempotency: a partial UNIQUE INDEX
      // keyed by (motebit_id, idempotency_key) where the key is set. The
      // `debitAndEnqueuePending` primitive's replay semantics rest on a
      // SELECT pre-check inside the same synchronous call; the index is
      // belt-and-suspenders against multi-writer races and enforces the
      // documented contract at the storage layer.
      db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_withdrawals_idempotency ON relay_pending_withdrawals (motebit_id, idempotency_key) WHERE idempotency_key IS NOT NULL;",
      );
    },
  },
  {
    version: 13,
    name: "settlements_signature_columns",
    up: (db) => {
      // Self-attesting settlements (audit follow-up #1).
      // SettlementRecord wire format now MUST be signed by the issuing relay
      // (delegation-v1.md §6.4 foundation law). Adds the three required
      // columns to relay_settlements; nullable for backward-compat with rows
      // written before this migration. Going forward, every INSERT into
      // relay_settlements MUST populate signature/suite/issuer_relay_id —
      // the audit-emission path filters out NULL-signature legacy rows.
      //
      // PRAGMA-guarded from landing because a transient schema state could
      // have the columns already; net-zero on pre-squash DBs.
      const cols = (
        db.prepare("PRAGMA table_info(relay_settlements)").all() as { name: string }[]
      ).map((c) => c.name);
      if (!cols.includes("issuer_relay_id")) {
        db.exec("ALTER TABLE relay_settlements ADD COLUMN issuer_relay_id TEXT;");
      }
      if (!cols.includes("suite")) {
        db.exec("ALTER TABLE relay_settlements ADD COLUMN suite TEXT;");
      }
      if (!cols.includes("signature")) {
        db.exec("ALTER TABLE relay_settlements ADD COLUMN signature TEXT;");
      }
    },
  },
  {
    version: 14,
    name: "agent_settlement_anchor_batches",
    up: (db) => {
      // Per-agent settlement Merkle anchoring (the "ceiling" alongside the
      // signing "floor" landed in v13). Federation settlements already get
      // batched + anchored onchain (relay-federation-v1.md §7.6); this
      // brings per-agent settlements to feature parity so a worker can
      // verify they were paid the right amount WITHOUT contacting the
      // relay — just by holding the SettlementRecord, the inclusion
      // proof, and pointing at the chain transaction.
      //
      // Mirrors relay_anchor_batches (federation) but as a separate table
      // because the audiences differ: federation = inter-relay peer audit;
      // agent settlement = worker audit of relay-as-counterparty.
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_agent_anchor_batches (
          batch_id          TEXT PRIMARY KEY,
          relay_id          TEXT NOT NULL,
          merkle_root       TEXT NOT NULL,
          leaf_count        INTEGER NOT NULL,
          first_settled_at  INTEGER NOT NULL,
          last_settled_at   INTEGER NOT NULL,
          signature         TEXT NOT NULL,
          tx_hash           TEXT,
          network           TEXT,
          anchored_at       INTEGER,
          status            TEXT NOT NULL DEFAULT 'signed',
          created_at        INTEGER NOT NULL
        );
      `);
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_agent_anchor_batches_status ON relay_agent_anchor_batches(status) WHERE status != 'confirmed';",
      );
      // PRAGMA-guarded from landing — same reason as v13 above.
      const cols = (
        db.prepare("PRAGMA table_info(relay_settlements)").all() as { name: string }[]
      ).map((c) => c.name);
      if (!cols.includes("anchor_batch_id")) {
        db.exec("ALTER TABLE relay_settlements ADD COLUMN anchor_batch_id TEXT;");
      }
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_relay_settlements_unanchored ON relay_settlements(settled_at, settlement_id) WHERE anchor_batch_id IS NULL AND signature IS NOT NULL;",
      );
    },
  },
  {
    version: 15,
    name: "credentials_anchor_batch_id",
    up: (db) => {
      // credential-anchor-v1.md §7 — relay_credentials.anchor_batch_id is the
      // per-credential pointer into relay_credential_anchor_batches. The
      // column was originally added via an idempotent ALTER TABLE inside
      // createCredentialAnchoringTables(), but that helper runs BEFORE the
      // migration that creates relay_credentials (createFederationTables
      // precedes createRelaySchema in createSyncRelay so pairing/federation
      // tables exist for later migrations). Result: the ALTER TABLE silently
      // failed on fresh DBs, and the credential anchor-proof endpoint was
      // non-functional end-to-end. Surfaced by the HTTP integration test
      // added alongside the doctrinal auth-allowlist fix (services/relay
      // CLAUDE.md rule 6).
      //
      // Guarded with PRAGMA because DBs that somehow DID pick up the column
      // via the old path (unlikely but possible) would trip a duplicate-
      // column error.
      const cols = db.prepare("PRAGMA table_info(relay_credentials)").all() as {
        name: string;
      }[];
      if (!cols.some((c) => c.name === "anchor_batch_id")) {
        db.exec("ALTER TABLE relay_credentials ADD COLUMN anchor_batch_id TEXT;");
      }
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_relay_credentials_unanchored ON relay_credentials(issued_at, credential_id) WHERE anchor_batch_id IS NULL;",
      );
    },
  },
  {
    version: 16,
    name: "phase_4b3_horizon_certs_and_disputes",
    up: (db) => {
      // Phase 4b-3 — federation co-witness solicitation lands two relay-side
      // tables. Both ship in one migration unit because they're feature-coupled:
      // disputes reference certs (cert_signature is the cross-table pointer),
      // both are required for the witness-omission accountability layer to
      // function, both roll back together on failure. Splitting into v16+v17
      // would only matter if there were a deployment scenario where the
      // operator wants one without the other — there isn't (per session-3
      // commit-4 design call).
      //
      // No existing-table modifications. The five operational ledgers
      // (relay_execution_ledgers, relay_settlements,
      // relay_credential_anchor_batches, relay_revocation_events,
      // relay_disputes) already carry the timestamp columns the truncate
      // adapters in services/relay/src/horizon.ts key off (created_at,
      // settled_at, anchored_at, timestamp, COALESCE(final_at, expired_at)).
      //
      // See docs/doctrine/retention-policy.md decision 5 (cert terminality)
      // and the 4b-3 sub-notes (Path A quorum, 24h dispute window, mandatory
      // federation_graph_anchor from 4b-3+).
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_horizon_certs (
          cert_signature TEXT PRIMARY KEY,
          store_id TEXT NOT NULL,
          horizon_ts INTEGER NOT NULL,
          issued_at INTEGER NOT NULL,
          witness_count INTEGER NOT NULL,
          cert_json TEXT NOT NULL,
          created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
        );
      `);
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_relay_horizon_certs_store ON relay_horizon_certs(store_id, horizon_ts DESC);",
      );

      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_witness_omission_disputes (
          dispute_id TEXT PRIMARY KEY,
          cert_issuer TEXT NOT NULL,
          cert_signature TEXT NOT NULL,
          disputant_motebit_id TEXT NOT NULL,
          filed_at INTEGER NOT NULL,
          dispute_json TEXT NOT NULL,
          state TEXT NOT NULL DEFAULT 'opened',
          verified_at INTEGER,
          rejection_reason TEXT,
          created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
        );
      `);
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_relay_witness_omission_disputes_cert ON relay_witness_omission_disputes(cert_signature);",
      );
    },
  },
  {
    version: 17,
    name: "phase_6_2_dispute_votes",
    up: (db) => {
      // Phase 6.2 — federation dispute orchestration vote ledger.
      //
      // Each row is a signed `AdjudicatorVote` (spec/dispute-v1.md §6.4)
      // received from a peer relay during federation adjudication of a
      // dispute the local relay is a party to (filer or respondent —
      // §6.5 forbids self-adjudication, so the local relay routes
      // resolution to peers and persists each peer's vote here).
      //
      // Composite PK on (dispute_id, round, peer_id) supports §8.3
      // appeal: round=2 is the second vote round triggered by an appeal,
      // and aggregation queries MUST filter `WHERE round = current_round`
      // so a flipped-vote peer in round 2 cannot pull a round-2 majority
      // back toward round-1's outcome. Round=1 votes stay in the table
      // for audit but are excluded from round-2 aggregation.
      //
      // suite + signature columns persist the wire-form of each vote so
      // anyone can re-verify the signed `AdjudicatorVote` independently
      // (the bytes inside `relay_dispute_resolutions.adjudicator_votes`
      // JSON are derived from these rows, not the other way around).
      //
      // Adjunct to `relay_disputes` — no separate retention manifest
      // entry, mirroring the `relay_horizon_certs` +
      // `relay_witness_omission_disputes` pattern from migration 16.
      // The primary operational ledger (`relay_disputes`) carries the
      // retention shape; adjunct audit-on-receipt tables follow it.
      //
      // See spec/dispute-v1.md §6.2 + §6.4 + §8.3 and
      // memory/section_6_2_orchestrator_async_deferral.md (v1 sync
      // fan-out trade-off).
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_dispute_votes (
          dispute_id TEXT NOT NULL,
          round INTEGER NOT NULL DEFAULT 1,
          peer_id TEXT NOT NULL,
          vote TEXT NOT NULL CHECK (vote IN ('upheld', 'overturned', 'split')),
          rationale TEXT NOT NULL,
          suite TEXT NOT NULL,
          signature TEXT NOT NULL,
          received_at INTEGER NOT NULL,
          PRIMARY KEY (dispute_id, round, peer_id)
        );
      `);
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_relay_dispute_votes_lookup ON relay_dispute_votes(dispute_id, round);",
      );
    },
  },
  {
    version: 18,
    name: "phase_6_2_dispute_body_json",
    up: (db) => {
      // Phase 6.2 — store the original signed `DisputeRequest` body so
      // the §6.2 federation orchestrator can hand it to peers verbatim.
      //
      // Why: spec/relay-federation-v1.md §16.2 promises that the
      // VoteRequest carries the "original signed dispute artifact" so
      // peers can independently re-verify the filer's signature on the
      // dispute. Three independent peers verifying the original filer's
      // signature is a stronger trust shape than three peers trusting
      // the leader's word about what the dispute says — the property
      // §6.2 federation adjudication exists to provide.
      //
      // The pre-§6.2 filing handler verified the signature at filing
      // time and discarded it (only unpacked fields were persisted).
      // This migration adds `body_json` as NOT NULL with empty-string
      // default. Filing handler now stores `JSON.stringify(req)`
      // (mirroring the `relay_horizon_certs.cert_json` convention from
      // migration 16). Orchestrator reads + parses on fan-out; defensive
      // empty-string check covers the unreachable legacy case (verified
      // 2026-05-01: stg + stg-b both have 0 disputes pre-migration).
      //
      // Defensive shape (PRAGMA-checked, mirrors migration 3): the
      // `relay_disputes` table is created by `createDisputeTables` in
      // disputes.ts (NOT a migration), so on fresh installs migrations
      // run before the table exists. Skip the ALTER if the table is
      // absent (createDisputeTables now declares the column inline) or
      // if the column already exists (re-run idempotency). Existing
      // deploys with the table but without the column get the ALTER.
      //
      // See spec/dispute-v1.md §7.2 + §16.2,
      // memory/feedback_data_model_audit_for_spec_fields.md (lesson
      // captured: spec fields naming "original signed X" need a
      // data-model audit before spec approval).
      const tableRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='relay_disputes'")
        .all() as Array<{ name: string }>;
      if (tableRows.length === 0) return;
      const cols = db.prepare("PRAGMA table_info(relay_disputes)").all() as Array<{
        name: string;
      }>;
      const colNames = new Set(cols.map((c) => c.name));
      if (!colNames.has("body_json")) {
        db.exec(`ALTER TABLE relay_disputes ADD COLUMN body_json TEXT NOT NULL DEFAULT ''`);
      }
    },
  },
  {
    version: 19,
    name: "phase_6_2_dispute_resolutions_round",
    up: (db) => {
      // Phase 6.2 — add `round` column to relay_dispute_resolutions
      // and replace `UNIQUE(dispute_id)` with `UNIQUE(dispute_id, round)`
      // so §8.3 federation appeals can persist a second resolution row
      // without overwriting round-1's signed audit artifact.
      //
      // Why: each adjudication round produces a separately-signed
      // DisputeResolution. Round-1's resolution carries the round-1
      // adjudicator_votes; round-2's resolution carries round-2's
      // votes (after appeal). Overwriting round-1 with round-2 would
      // lose the signed round-1 verdict for audit reconstruction —
      // round-1 votes survive in relay_dispute_votes (PK includes
      // round), but the signed resolution that bound them does not.
      // Two-row preservation matches the dispute-v1.md §6.4 + §8.3
      // foundation-law combination: each round's resolution is its own
      // signed artifact.
      //
      // SQLite limitation: ALTER TABLE doesn't support DROP CONSTRAINT,
      // so the canonical pattern is table-rebuild — create new table
      // with the desired schema, copy rows, drop old, rename new.
      // Defensive on table existence (mirrors migration 18); skip if
      // createDisputeTables hasn't run yet (fresh install — the new
      // schema is already declared inline there).
      const tableRows = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='relay_dispute_resolutions'",
        )
        .all() as Array<{ name: string }>;
      if (tableRows.length === 0) return;
      const cols = db.prepare("PRAGMA table_info(relay_dispute_resolutions)").all() as Array<{
        name: string;
      }>;
      const colNames = new Set(cols.map((c) => c.name));
      if (colNames.has("round")) return; // already migrated

      db.exec(`
        CREATE TABLE relay_dispute_resolutions_new (
          resolution_id     TEXT PRIMARY KEY,
          dispute_id        TEXT NOT NULL,
          round             INTEGER NOT NULL DEFAULT 1,
          resolution        TEXT NOT NULL,
          rationale         TEXT NOT NULL,
          fund_action       TEXT NOT NULL,
          split_ratio       REAL NOT NULL,
          adjudicator       TEXT NOT NULL,
          adjudicator_votes TEXT,
          resolved_at       INTEGER NOT NULL,
          signature         TEXT NOT NULL,
          is_appeal         INTEGER NOT NULL DEFAULT 0,
          UNIQUE (dispute_id, round),
          FOREIGN KEY (dispute_id) REFERENCES relay_disputes(dispute_id)
        );
        INSERT INTO relay_dispute_resolutions_new (
          resolution_id, dispute_id, round, resolution, rationale,
          fund_action, split_ratio, adjudicator, adjudicator_votes,
          resolved_at, signature, is_appeal
        )
        SELECT
          resolution_id, dispute_id, 1, resolution, rationale,
          fund_action, split_ratio, adjudicator, adjudicator_votes,
          resolved_at, signature, is_appeal
        FROM relay_dispute_resolutions;
        DROP TABLE relay_dispute_resolutions;
        ALTER TABLE relay_dispute_resolutions_new RENAME TO relay_dispute_resolutions;
      `);
    },
  },
  {
    version: 20,
    name: "phase_6_2_dispute_evidence_envelope",
    up: (db) => {
      // Phase 6.2 — store the full DisputeEvidence envelope (signature
      // + suite columns) so the §6.2 federation orchestrator can hand
      // peers structurally-complete artifacts they can verify per §5.4
      // ("evidence must be cryptographically verifiable; unsigned/
      // tampered evidence is rejected").
      //
      // Pre-migration-20 the relay stored only the inner `evidence_data`
      // field of DisputeEvidence; the orchestrator at disputes.ts §3
      // SELECTed only that column and cast it as a full `DisputeEvidence`
      // envelope. Every VoteRequest.evidence_bundle item shipped to peers
      // was structurally invalid — missing signature, suite, evidence_type
      // at the envelope level. The TypeScript cast hid the lie at the
      // type-system layer; existing federation tests submit zero evidence
      // so the bundle was always [], which let the defect ship undetected
      // through §6.2 commit-1 through 5 + commit 4b.
      //
      // Caught by the post-shape-2 hygiene arc's item-2 round-2-evidence-
      // union test. Same structural shape as migration 18 (DisputeRequest
      // body_json) and commit 4b's resolution-row query-site sweep: spec
      // claims a structurally-complete artifact, impl stores only a
      // subset, type-system cast hides the lie. The discipline lesson:
      // empty-collection cases are not coverage of collection-of-T's
      // element-shape contract — tests MUST populate the collection with
      // at least one element to verify T's shape.
      //
      // Defaults: NOT NULL DEFAULT '' mirrors migration 18 shape.
      // Empty signature on legacy rows means peer adjudicators per
      // §5.4 fail-closed (verifyDisputeEvidence rejects an empty
      // signature) — the right behavior; we don't fake signatures.
      // Production has zero pre-migration disputes per the staging
      // context.
      //
      // Defensive shape (PRAGMA-checked, mirrors migration 18): the
      // table is created by createDisputeTables in disputes.ts (NOT a
      // migration), so on fresh installs migrations may run before the
      // table exists. Skip the ALTER if absent (createDisputeTables now
      // declares the columns inline) or if columns already exist.
      const tableRows = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='relay_dispute_evidence'",
        )
        .all() as Array<{ name: string }>;
      if (tableRows.length === 0) return;
      const cols = db.prepare("PRAGMA table_info(relay_dispute_evidence)").all() as Array<{
        name: string;
      }>;
      const colNames = new Set(cols.map((c) => c.name));
      if (!colNames.has("signature")) {
        db.exec(`ALTER TABLE relay_dispute_evidence ADD COLUMN signature TEXT NOT NULL DEFAULT ''`);
      }
      if (!colNames.has("suite")) {
        db.exec(`ALTER TABLE relay_dispute_evidence ADD COLUMN suite TEXT NOT NULL DEFAULT ''`);
      }
    },
  },
  {
    version: 21,
    name: "phase_6_2_dispute_filer_role",
    up: (db) => {
      // Federation `fund_action` parity (`spec/dispute-v1.md` §7.2): pre-
      // migration the §6.2 federation orchestrator always emitted
      // `fund_action: split` regardless of vote outcome, with `split_ratio`
      // encoding the verdict (1.0 upheld, 0.0 overturned, 0.5 split).
      // Granular `release_to_worker` / `refund_to_delegator` arms were
      // reserved for single-relay paths where the operator has direct
      // task-role access. This column captures the filer's role at filing
      // time (when the task row is definitely present), letting the
      // orchestrator emit the granular fund_action under the §7.2 mapping
      // table:
      //   upheld + worker        → release_to_worker
      //   upheld + delegator     → refund_to_delegator
      //   overturned + worker    → refund_to_delegator
      //   overturned + delegator → release_to_worker
      //   split                  → split (always)
      //
      // Captured at filing time (not derived at orchestration time) per
      // the retention-safety constraint named in
      // memory/dispute_v1_fund_action_federation_parity_followup: task
      // rows can be pruned per `relay_disputes`-adjacent retention policies
      // (90 days per the K4 manifest), so a federation resolution that
      // depends on the task row at orchestration time becomes unresolvable
      // post-pruning. A denormalized `filer_role` column captured at
      // filing time is the right shape.
      //
      // Defensive shape (PRAGMA-checked, mirrors migration 18 + 20): the
      // table is created by createDisputeTables in disputes.ts (NOT a
      // migration), so on fresh installs migrations may run before the
      // table exists. Skip the ALTER if absent (createDisputeTables now
      // declares the column inline) or if the column already exists.
      //
      // Legacy disputes pre-migration: filer_role NULL — the orchestrator
      // mapping function falls back to the v1 `fund_action: split`
      // behavior so audit reads of pre-migration disputes stay coherent.
      const tableRows = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='relay_disputes'")
        .all() as Array<{ name: string }>;
      if (tableRows.length === 0) return;
      const cols = db.prepare("PRAGMA table_info(relay_disputes)").all() as Array<{
        name: string;
      }>;
      const colNames = new Set(cols.map((c) => c.name));
      if (!colNames.has("filer_role")) {
        db.exec(`ALTER TABLE relay_disputes ADD COLUMN filer_role TEXT`);
      }
    },
  },
  {
    version: 22,
    name: "phase_6_2_dispute_orchestrations",
    up: (db) => {
      // §6.2 federation orchestrator async retry-within-72h. Pre-migration
      // the orchestrator was synchronous: a single `Promise.allSettled`
      // fan-out collapsed the per-peer fan-out timeout into the spec
      // timeout — a peer hiccup at fan-out time became a permanently-lost
      // vote even though the §6.6 72h adjudication window would technically
      // permit retrying. memory/section_6_2_orchestrator_async_deferral
      // documented the v1 trade-off; this migration lands the deferred
      // path that closes the asymmetry between the orchestrator's
      // attempt window and the spec's adjudication window.
      //
      // State machine per (dispute_id, round):
      //   in_progress → done       (quorum reached; resolution persisted)
      //   in_progress → timed_out  (72h deadline elapsed; §6.6 fallback)
      //
      // The orchestrator does ONE attempt at /resolve time (sync, current
      // behavior preserved when quorum is reached). When quorum is not
      // reached and the deadline hasn't elapsed, an `in_progress` row
      // is upserted with `next_attempt_at` set per the exponential-
      // backoff retry policy. A periodic worker
      // (`startDeferredOrchestrationWorker`) polls this table and runs
      // additional attempts until quorum or deadline. Restart-resumability
      // is automatic — the table is the source of truth, the worker
      // picks up `in_progress` rows on every poll regardless of process
      // identity.
      //
      // Retention: rows are kept for the dispute's lifetime so post-mortem
      // queries ("how many attempts did this dispute take? how late did
      // the §6.6 fallback fire?") stay answerable. Pruning follows
      // `relay_disputes` retention via the dispute_id FK — when a dispute
      // row is deleted its orchestrations row is cascade-deleted by the
      // truncateDisputesBeforeHorizon cleanup in horizon.ts.
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_dispute_orchestrations (
          dispute_id      TEXT NOT NULL,
          round           INTEGER NOT NULL DEFAULT 1,
          status          TEXT NOT NULL,
          started_at      INTEGER NOT NULL,
          last_attempt_at INTEGER NOT NULL,
          next_attempt_at INTEGER,
          attempt_count   INTEGER NOT NULL DEFAULT 0,
          deadline_at     INTEGER NOT NULL,
          PRIMARY KEY (dispute_id, round),
          FOREIGN KEY (dispute_id) REFERENCES relay_disputes(dispute_id)
        );
        CREATE INDEX IF NOT EXISTS idx_dispute_orchestrations_due
          ON relay_dispute_orchestrations(next_attempt_at)
          WHERE status = 'in_progress';
      `);
    },
  },
  {
    version: 23,
    name: "treasury_reconciliations",
    up: (db) => {
      // Append-only audit log for the treasury reconciliation primitive
      // (see services/relay/src/treasury-reconciliation.ts +
      // packages/treasury-reconciliation/CLAUDE.md). Each row is a single
      // run of the reconciliation cycle: one comparison between recorded
      // platform-fee accumulation (SUM over relay_settlements.platform_fee
      // for relay-mediated x402 settlements) and onchain treasury balance
      // (eth_call balanceOf(treasuryAddress)). Drift is the difference;
      // negative drift fires the alert path.
      //
      // Append-only: never mutated after insertion. Operator-transparency
      // doctrine — the audit trail must be reproducible byte-for-byte
      // for any reconciliation_id that appears in `/api/v1/admin/treasury-reconciliation`.
      //
      // Big integer columns (recorded_fee_sum_micro, observed_onchain_balance_micro,
      // drift_micro) are stored as TEXT to preserve bigint semantics across
      // the SQLite/JS boundary; consumers BigInt() the value on read.
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_treasury_reconciliations (
          reconciliation_id TEXT PRIMARY KEY,
          run_at INTEGER NOT NULL,
          chain TEXT NOT NULL,
          treasury_address TEXT NOT NULL,
          usdc_contract_address TEXT NOT NULL,
          recorded_fee_sum_micro TEXT NOT NULL,
          observed_onchain_balance_micro TEXT NOT NULL,
          drift_micro TEXT NOT NULL,
          consistent INTEGER NOT NULL,
          confirmation_lag_buffer_ms INTEGER NOT NULL,
          notes TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_treasury_recon_run_at
          ON relay_treasury_reconciliations(run_at);
        CREATE INDEX IF NOT EXISTS idx_treasury_recon_consistent
          ON relay_treasury_reconciliations(consistent);
      `);
    },
  },
  {
    version: 24,
    name: "key_successions_recovery_columns",
    up: (db) => {
      // `relay_key_successions` gained `recovery` + `guardian_signature` (for
      // guardian-recovery rotations, §3.8.3) in its CREATE without an ALTER, so
      // DBs created before that change lack the columns. CREATE TABLE IF NOT
      // EXISTS never alters an existing table. Both columns are referenced by
      // `readSuccessionChain` — which runs on EVERY `/api/v1/identity` request —
      // and by the rotation INSERTs, so a missing column 500s the entire
      // identity-transparency endpoint. Add them idempotently for existing tables
      // (fresh tables already have them; the guard skips when the table is absent).
      const cols = db.prepare("PRAGMA table_info(relay_key_successions)").all() as Array<{
        name: string;
      }>;
      if (cols.length > 0) {
        const names = new Set(cols.map((c) => c.name));
        if (!names.has("recovery")) {
          db.exec("ALTER TABLE relay_key_successions ADD COLUMN recovery INTEGER DEFAULT 0");
        }
        if (!names.has("guardian_signature")) {
          db.exec("ALTER TABLE relay_key_successions ADD COLUMN guardian_signature TEXT");
        }
      }
    },
  },
  {
    version: 25,
    name: "settlements_record_json",
    up: (db) => {
      // Store the EXACT canonical bytes of each signed SettlementRecord, so
      // the per-agent anchor leaf is `SHA-256(record_json)` — a hash of the
      // very bytes the worker holds, never a re-typed column projection.
      // This is the SCITT / RFC 6962 invariant (anchor the exact signed
      // object) and mirrors `relay_receipts.receipt_json` (rule 11): the
      // column equals `canonicalJson(record)` at write time and is read back
      // verbatim. A column projection cannot be reproduced from the worker's
      // record and silently breaks self-verification (the bug this closes —
      // the old leaf swapped `allocation_id`→`motebit_id` and dropped x402).
      //
      // PRAGMA-guarded — same idempotency rationale as the v13/v14 ALTERs.
      const cols = (
        db.prepare("PRAGMA table_info(relay_settlements)").all() as { name: string }[]
      ).map((c) => c.name);
      if (!cols.includes("record_json")) {
        db.exec("ALTER TABLE relay_settlements ADD COLUMN record_json TEXT;");
      }
    },
  },
  {
    version: 26,
    name: "agent_anchor_tree_hash_version",
    up: (db) => {
      // Per-batch tree-hash version for per-agent settlement anchors — the
      // RFC 6962 §2.1 leaf/node domain-separation axis (MerkleTreeVersion in
      // `@motebit/protocol`). The agent-settlement producer flips to
      // `merkle-sha256-rfc6962-v2` (PR2 of the migration —
      // `docs/doctrine/merkle-tree-hash-versioning.md`), but ALREADY-anchored
      // batches were hashed v1 and their root is committed onchain; recomputing
      // them under v2 at proof time would produce a different root and break
      // verification. So the version is persisted per batch: NULL ⇒
      // `merkle-sha256-plain-v1` (every pre-PR2 batch, legacy), the v2 string
      // for new batches. The proof endpoint reconstructs each batch under ITS
      // stored version and stamps the proof's `tree_hash_version` accordingly
      // (omitted for legacy v1 — absent ⇒ v1; legacy is never re-emitted).
      //
      // PRAGMA-guarded — same idempotency rationale as the v13/v14/v25 ALTERs.
      const cols = (
        db.prepare("PRAGMA table_info(relay_agent_anchor_batches)").all() as { name: string }[]
      ).map((c) => c.name);
      if (!cols.includes("tree_hash_version")) {
        db.exec("ALTER TABLE relay_agent_anchor_batches ADD COLUMN tree_hash_version TEXT;");
      }
    },
  },
  {
    version: 27,
    name: "credential_anchor_tree_hash_version",
    up: (db) => {
      // Per-batch tree-hash version for CREDENTIAL anchors — PR3 of the RFC 6962
      // §2.1 domain-separation migration (sibling of v26's agent-settlement
      // column; MerkleTreeVersion in `@motebit/protocol`). The credential
      // producer flips to `merkle-sha256-rfc6962-v2`
      // (`docs/doctrine/merkle-tree-hash-versioning.md` §8 PR3), but ALREADY-
      // anchored batches were hashed v1 and their root is committed onchain;
      // recomputing them under v2 at proof time would break verification. So the
      // version is persisted per batch: NULL ⇒ `merkle-sha256-plain-v1` (every
      // pre-PR3 batch, legacy), the v2 string for new batches.
      //
      // Unlike v26's `relay_agent_anchor_batches` (created in a migration), this
      // table is created by `createCredentialAnchoringTables` at startup BEFORE
      // migrations run (index.ts: createFederationTables precedes
      // createRelaySchema). A FRESH DB therefore already has the column from that
      // CREATE TABLE and this PRAGMA-guarded ALTER is a no-op; an EXISTING prod DB
      // (table created before the column existed) gets the column added here.
      const cols = (
        db.prepare("PRAGMA table_info(relay_credential_anchor_batches)").all() as {
          name: string;
        }[]
      ).map((c) => c.name);
      // `cols.length === 0` ⇒ the table does not exist yet (PRAGMA returns no
      // rows). In production `createFederationTables` always creates it before
      // migrations run, so this only guards a bare-DB migration run; the CREATE
      // TABLE already carries the column there. Skip rather than ALTER a missing
      // table (which would throw "no such table").
      if (cols.length > 0 && !cols.includes("tree_hash_version")) {
        db.exec("ALTER TABLE relay_credential_anchor_batches ADD COLUMN tree_hash_version TEXT;");
      }
    },
  },
  {
    version: 28,
    name: "identity_log_anchor_tree_hash_version",
    up: (db) => {
      // Per-anchor tree-hash version for IDENTITY-LOG anchors — PR4 of the RFC
      // 6962 §2.1 domain-separation migration (sibling of v26 agent-settlement /
      // v27 credential; MerkleTreeVersion in `@motebit/protocol`). The identity-
      // log producer flips to `merkle-sha256-rfc6962-v2`
      // (`docs/doctrine/merkle-tree-hash-versioning.md` §8 PR4), but ALREADY-
      // anchored snapshots were hashed v1 and their root is committed onchain;
      // recomputing them under v2 at proof time would break verification. So the
      // version is persisted per anchor: NULL ⇒ `merkle-sha256-plain-v1` (every
      // pre-PR4 anchor, legacy), the v2 string for new anchors.
      //
      // Ordering nuance (the INVERSE of v27): `createIdentityLogAnchorTables` runs
      // at index.ts AFTER createRelaySchema/runMigrations, not before. So on a
      // FRESH DB this ALTER runs BEFORE the table exists — PRAGMA returns no rows,
      // `cols.length === 0`, and we SKIP (the CREATE TABLE carries the column for
      // fresh DBs). On an EXISTING prod DB the table was created in a prior boot
      // without the column, so the table exists here and the ALTER adds it. The
      // `cols.length > 0` guard is therefore load-bearing, not merely defensive:
      // ALTERing a missing table would throw "no such table".
      const cols = (
        db.prepare("PRAGMA table_info(relay_identity_log_anchors)").all() as {
          name: string;
        }[]
      ).map((c) => c.name);
      if (cols.length > 0 && !cols.includes("tree_hash_version")) {
        db.exec("ALTER TABLE relay_identity_log_anchors ADD COLUMN tree_hash_version TEXT;");
      }
    },
  },
  {
    version: 29,
    name: "federation_settlement_verbatim_leaf_and_tree_hash_version",
    up: (db) => {
      // PR6 (the arc-closer) of the RFC 6962 §2.1 domain-separation migration —
      // the federation-settlement-anchor convergence (agent-settlement-anchor-v1.md
      // §9.1). Two columns, both PRAGMA-guarded:
      //
      //   1. relay_federation_settlements.record_json — the verbatim canonical
      //      bytes of the signed FederationSettlementRecord this relay booked.
      //      The Merkle anchor leaf becomes SHA-256 of THESE bytes (the
      //      verbatim-artifact hash), replacing the hand-typed 9-field column
      //      projection a holder could not reproduce. New rows get it from
      //      federation-callbacks.ts; the anchor loop skips legacy NULL rows.
      //   2. relay_anchor_batches.tree_hash_version — per-batch tree-hash version
      //      (sibling of v26/v27/v28's per-batch column). NULL ⇒
      //      merkle-sha256-plain-v1 (legacy); the v2 string for new batches, so
      //      any already-anchored batch's committed root still verifies.
      //
      // Ordering (same as v27 credential): both tables are created by
      // createFederationTables at startup BEFORE migrations run (index.ts:
      // createFederationTables precedes createRelaySchema). A FRESH DB therefore
      // already has both columns from the CREATE TABLEs and these PRAGMA-guarded
      // ALTERs are no-ops; an EXISTING prod DB (tables created before the columns
      // existed) gets them added here. The `cols.length > 0` guard skips a
      // bare-DB run where the table does not exist yet (PRAGMA returns no rows) —
      // ALTERing a missing table would throw "no such table".
      const settlementCols = (
        db.prepare("PRAGMA table_info(relay_federation_settlements)").all() as { name: string }[]
      ).map((c) => c.name);
      if (settlementCols.length > 0 && !settlementCols.includes("record_json")) {
        db.exec("ALTER TABLE relay_federation_settlements ADD COLUMN record_json TEXT;");
      }

      const batchCols = (
        db.prepare("PRAGMA table_info(relay_anchor_batches)").all() as { name: string }[]
      ).map((c) => c.name);
      if (batchCols.length > 0 && !batchCols.includes("tree_hash_version")) {
        db.exec("ALTER TABLE relay_anchor_batches ADD COLUMN tree_hash_version TEXT;");
      }
    },
  },
  {
    version: 30,
    name: "p2p_tx_hash_replay_guard",
    up: (db) => {
      // Proof-replay guard: each onchain P2P payment funds EXACTLY ONE
      // settlement on this relay. Without it a delegator could reuse one
      // `p2p_tx_hash` across many tasks (new task_id each time → the existing
      // (task_id, *) unique indexes don't catch it), getting N workers to
      // execute for ONE payment and inflating the recorded fee sum vs. the
      // single onchain leg. The submission-time pre-check (tasks.ts) rejects
      // reuse of an already-settled proof; this partial UNIQUE index is the
      // structural backstop that also closes the concurrent-submission race.
      //
      // The federated case records ONE row per relay (origin: the origin-fee
      // leg; executor: the worker + executor-fee leg) — A and B are separate
      // databases, so "one row per tx per relay" holds on each side.
      //
      // Dedup first (keep the earliest row per tx_hash). This is a no-op on
      // clean data; on any historical double-count it corrects invalid rows
      // BEFORE the unique index is built, so the migration can never throw on
      // existing data and abort boot.
      db.exec(
        `DELETE FROM relay_settlements
         WHERE p2p_tx_hash IS NOT NULL
           AND rowid NOT IN (
             SELECT MIN(rowid) FROM relay_settlements
             WHERE p2p_tx_hash IS NOT NULL
             GROUP BY p2p_tx_hash
           )`,
      );
      db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_settlements_p2p_tx ON relay_settlements(p2p_tx_hash) WHERE p2p_tx_hash IS NOT NULL",
      );
    },
  },
  {
    version: 31,
    name: "agent_revocations_signed_feed",
    up: (db) => {
      // The append-only, signed audit log of operator agent de-listings.
      //
      // A permissionless registry accumulates junk (spam, abandoned test
      // agents, abusive capabilities); the only automatic remedy is the
      // 90-day no-heartbeat TTL, too slow for live abuse. The operator
      // therefore needs a de-list tool — but a SILENT de-list is exactly the
      // trust root the relay is forbidden from being (CLAUDE.md rule 6). So
      // every revoke/reinstate is a signed, reasoned `AgentRevocationRecord`
      // (`@motebit/protocol`), and this table is the public, verifiable
      // moderation history served at `GET /api/v1/agents/revocations`.
      //
      // Append-only: a revoke inserts `revoked=1`, an un-revoke inserts a NEW
      // `revoked=0` row — never an UPDATE/DELETE, so the operator's complete
      // history stays auditable. Current discoverability is the
      // `agent_registry.revoked` flag (the latest record mirrors it).
      // `record_json` holds the byte-identical canonical record (same
      // append-only-verbatim discipline as `relay_receipts.receipt_json`,
      // CLAUDE.md rule 11) so the feed serves exactly what was signed.
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_agent_revocations (
          id               INTEGER PRIMARY KEY AUTOINCREMENT,
          motebit_id       TEXT NOT NULL,
          revoked          INTEGER NOT NULL,
          reason           TEXT NOT NULL,
          actor            TEXT NOT NULL,
          note             TEXT,
          effective_at     INTEGER NOT NULL,
          relay_id         TEXT NOT NULL,
          relay_public_key TEXT NOT NULL,
          hash             TEXT NOT NULL,
          suite            TEXT NOT NULL,
          signature        TEXT NOT NULL,
          record_json      TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_agent_revocations_motebit
          ON relay_agent_revocations(motebit_id, effective_at);
      `);
    },
  },
  {
    version: 32,
    name: "motebit_intake_ledger",
    up: (db) => {
      // The relay's durable acquisition/intake ledger — the metabolic-intake
      // half of the boundary, and the only honest source for "how many
      // motebits have we onboarded."
      //
      // Deliberately NOT `agent_registry`: that table records *serving*
      // agents and is reaped 90 days after a motebit stops heartbeating (the
      // janitor in index.ts), so a registered_at count there can go *down*
      // and conflates "minted" with "currently serving delegations." This
      // ledger is append-only and the janitor never touches it: a motebit
      // announced today still counts in a year even if it never serves. One
      // row per identity (`motebit_id` PK + `ON CONFLICT DO NOTHING`), so
      // `announced_at` is write-once and `COUNT(*)` is monotonic.
      //
      // The signature IS the auth (no bearer token); `audience` binds the
      // signed record to this relay's `relay_id` so an announcement made to
      // one relay is not replayable as intake on another. `record_json` holds
      // the byte-identical canonical signed payload (same append-only-verbatim
      // discipline as `relay_receipts.receipt_json`, CLAUDE.md rule 11).
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_motebit_intake (
          motebit_id   TEXT PRIMARY KEY,
          public_key   TEXT NOT NULL,
          surface      TEXT NOT NULL,
          audience     TEXT NOT NULL,
          announced_at INTEGER NOT NULL,
          suite        TEXT NOT NULL,
          signature    TEXT NOT NULL,
          record_json  TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_motebit_intake_announced_at
          ON relay_motebit_intake(announced_at);
      `);
    },
  },
  {
    version: 33,
    name: "free_credit_ip_grants",
    up: (db) => {
      // Per-IP daily counter for the "free first taste" credit grant — the
      // casual-abuse cap on free cloud inference (a fresh motebit can be minted
      // for free, so the per-motebit grant alone is sybil-drainable; this bounds
      // grants per source IP per day). The global daily budget cap and the
      // one-time-per-motebit check live in free-credit.ts (the latter keyed on
      // the `free-credit:<motebit_id>` ledger reference, so no column here).
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_free_grants (
          ip    TEXT NOT NULL,
          day   TEXT NOT NULL,
          count INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (ip, day)
        );
      `);
    },
  },
  {
    version: 34,
    name: "scrub_unredacted_memory_content",
    up: (db) => {
      // One-time scrub: before ingress redaction landed (redaction.ts), the
      // sync push paths appended memory_formed events RAW, so content above
      // the sync-safe sensitivity ceiling ({none, personal}) persisted in the
      // events table unredacted — contradicting the transparency declaration.
      // Rewrite historical rows to the exact shape ingress redaction now
      // produces. JS-parse rather than SQL JSON1 so the scrub is
      // driver-agnostic (better-sqlite3 and sql.js both run it identically).
      // Skips encrypted payloads (opaque ciphertext), already-redacted rows,
      // and sync-safe sensitivities — same predicate as redactMemoryFormedPayload.
      //
      // The events table belongs to @motebit/persistence's schema (created at
      // boot before relay migrations run); guard for harnesses that run
      // relayMigrations against a bare driver.
      const hasEvents = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'events'")
        .get() as { name: string } | undefined;
      if (!hasEvents) return;
      const rows = db
        .prepare("SELECT event_id, payload FROM events WHERE event_type = 'memory_formed'")
        .all() as { event_id: string; payload: string }[];
      const update = db.prepare("UPDATE events SET payload = ? WHERE event_id = ?");
      let scrubbed = 0;
      for (const row of rows) {
        let payload: Record<string, unknown>;
        try {
          payload = JSON.parse(row.payload) as Record<string, unknown>;
        } catch {
          continue; // unparseable payload — leave untouched rather than destroy
        }
        const redacted = redactMemoryFormedPayload(payload);
        if (!redacted) continue;
        update.run(JSON.stringify(redacted), row.event_id);
        scrubbed++;
      }
      if (scrubbed > 0) {
        logger.info("migration.scrub_unredacted_memory_content", { scrubbed });
      }
    },
  },
  {
    version: 35,
    name: "backfill_historical_memory_deletions",
    up: (db) => {
      // Deletion propagation (deletion-propagation.ts) erases the stored
      // memory_formed content of a deleted node — but only for DeleteRequested
      // events that arrive AFTER it shipped. Pre-deploy DeleteRequested events
      // (including none/personal-sensitivity nodes the v34 scrub deliberately
      // skips) left the formation content live, outliving the subject's signed
      // deletion certificate and falsifying "forgotten means forgotten at the
      // relay too" for historical deletions. Replay them once: for every
      // memory-targeted DeleteRequested, redact the matching memory_formed
      // payload(s) to the same shape propagation produces. Scoped by
      // motebit_id so identical node_ids across tenants never cross-erase;
      // skips encrypted (opaque) and already-redacted rows; idempotent.
      const hasEvents = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'events'")
        .get() as { name: string } | undefined;
      if (!hasEvents) return;
      const deletes = db
        .prepare("SELECT motebit_id, payload FROM events WHERE event_type = 'delete_requested'")
        .all() as { motebit_id: string; payload: string }[];
      const selectFormed = db.prepare(
        "SELECT event_id, payload FROM events WHERE motebit_id = ? AND event_type = 'memory_formed' AND payload LIKE '%' || ? || '%'",
      );
      const update = db.prepare("UPDATE events SET payload = ? WHERE event_id = ?");
      let redacted = 0;
      for (const d of deletes) {
        let dp: Record<string, unknown>;
        try {
          dp = JSON.parse(d.payload) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (dp.target_type !== "memory" || typeof dp.target_id !== "string" || dp.target_id === "")
          continue;
        const nodeId = dp.target_id;
        const rows = selectFormed.all(d.motebit_id, nodeId) as {
          event_id: string;
          payload: string;
        }[];
        for (const row of rows) {
          let p: Record<string, unknown>;
          try {
            p = JSON.parse(row.payload) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (p._encrypted === true) continue;
          if (p.node_id !== nodeId) continue;
          if (p.content === "[REDACTED]" && p.redacted_reason === "deleted") continue;
          update.run(
            JSON.stringify({
              ...p,
              content: "[REDACTED]",
              redacted: true,
              redacted_reason: "deleted",
            }),
            row.event_id,
          );
          redacted++;
        }
      }
      if (redacted > 0) {
        logger.info("migration.backfill_historical_memory_deletions", { redacted });
      }
    },
  },
  {
    version: 36,
    name: "scrub_unredacted_memory_audit_consolidated",
    up: (db) => {
      // Sibling of the version-34 memory_formed scrub: before the redaction.ts
      // arms for these landed, the sync push paths appended `memory_audit` and
      // `memory_consolidated` events RAW — `memory_audit` carrying the user's
      // turn text + missed-pattern excerpts (exactly the content that escaped
      // sensitivity tagging), `memory_consolidated` carrying free-text `reason`
      // that may quote memory content. Rewrite historical rows to the shape the
      // ingress redactor now produces. Driver-agnostic JS parse; same guards as
      // version 34 (events table created at boot before relay migrations run).
      const hasEvents = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'events'")
        .get() as { name: string } | undefined;
      if (!hasEvents) return;
      const update = db.prepare("UPDATE events SET payload = ? WHERE event_id = ?");
      let scrubbed = 0;
      const scrub = (
        eventType: string,
        redact: (p: Record<string, unknown>) => Record<string, unknown> | null,
      ): void => {
        const rows = db
          .prepare("SELECT event_id, payload FROM events WHERE event_type = ?")
          .all(eventType) as { event_id: string; payload: string }[];
        for (const row of rows) {
          let payload: Record<string, unknown>;
          try {
            payload = JSON.parse(row.payload) as Record<string, unknown>;
          } catch {
            continue; // unparseable — leave untouched rather than destroy
          }
          const redacted = redact(payload);
          if (!redacted) continue;
          update.run(JSON.stringify(redacted), row.event_id);
          scrubbed++;
        }
      };
      scrub("memory_audit", redactMemoryAuditPayload);
      scrub("memory_consolidated", redactMemoryConsolidatedPayload);
      if (scrubbed > 0) {
        logger.info("migration.scrub_unredacted_memory_audit_consolidated", { scrubbed });
      }
    },
  },
  {
    // v36 (memory_audit / memory_consolidated scrub) lands just above; this is
    // v37, so runMigrations — which skips version <= MAX(applied) — applies them
    // in order on every relay.
    version: 37,
    name: "scrub_unredacted_conversation_sync_content",
    up: (db) => {
      // Sibling of the v34 memory_formed scrub, for the conversation / message /
      // plan sync tables. Before the data-sync ingress floor
      // (data-sync-redaction.ts) landed, the sync push paths persisted these
      // free-text fields verbatim — a client that pushed plaintext (no
      // field-level encryption) left it live at the relay, contradicting the
      // E2E-encrypted-content posture. Rewrite historical rows to the shape the
      // floor now produces: any plaintext value (non-empty, not marked with
      // ENCRYPTED_FIELD_PREFIX) becomes [REDACTED]; ciphertext is left untouched.
      // Driver-agnostic; idempotent (an already-[REDACTED] value re-scrubs to the
      // same [REDACTED]). The sync_* tables are created at boot
      // (createDataSyncTables) before relay migrations run; guard for harnesses
      // running relayMigrations on a bare driver.
      const REDACTED = "[REDACTED]";
      const scrubField = (value: unknown): string | undefined => {
        // undefined ⇒ keep column as-is; string ⇒ the replacement to write.
        if (typeof value !== "string" || value === "") return undefined; // NULL / empty
        if (isEncryptedField(value)) return undefined; // opaque ciphertext — keep
        return REDACTED; // plaintext (incl. a prior [REDACTED]) — floor it
      };
      const tableExists = (name: string): boolean =>
        (db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(name) as { name: string } | undefined) != null;
      let scrubbed = 0;

      if (tableExists("sync_conversations")) {
        const rows = db
          .prepare("SELECT conversation_id, title, summary FROM sync_conversations")
          .all() as { conversation_id: string; title: string | null; summary: string | null }[];
        const update = db.prepare(
          "UPDATE sync_conversations SET title = ?, summary = ? WHERE conversation_id = ?",
        );
        for (const r of rows) {
          const t = scrubField(r.title);
          const s = scrubField(r.summary);
          if (t === undefined && s === undefined) continue;
          update.run(t ?? r.title, s ?? r.summary, r.conversation_id);
          scrubbed++;
        }
      }

      if (tableExists("sync_conversation_messages")) {
        const rows = db
          .prepare("SELECT message_id, content, tool_calls FROM sync_conversation_messages")
          .all() as { message_id: string; content: string | null; tool_calls: string | null }[];
        const update = db.prepare(
          "UPDATE sync_conversation_messages SET content = ?, tool_calls = ? WHERE message_id = ?",
        );
        for (const r of rows) {
          const content = scrubField(r.content);
          const toolCalls = scrubField(r.tool_calls);
          if (content === undefined && toolCalls === undefined) continue;
          update.run(content ?? r.content, toolCalls ?? r.tool_calls, r.message_id);
          scrubbed++;
        }
      }

      if (tableExists("sync_plans")) {
        const rows = db.prepare("SELECT plan_id, title FROM sync_plans").all() as {
          plan_id: string;
          title: string | null;
        }[];
        const update = db.prepare("UPDATE sync_plans SET title = ? WHERE plan_id = ?");
        for (const r of rows) {
          const t = scrubField(r.title);
          if (t === undefined) continue;
          update.run(t, r.plan_id);
          scrubbed++;
        }
      }

      if (tableExists("sync_plan_steps")) {
        const rows = db
          .prepare(
            "SELECT step_id, description, prompt, result_summary, error_message FROM sync_plan_steps",
          )
          .all() as {
          step_id: string;
          description: string | null;
          prompt: string | null;
          result_summary: string | null;
          error_message: string | null;
        }[];
        const update = db.prepare(
          "UPDATE sync_plan_steps SET description = ?, prompt = ?, result_summary = ?, error_message = ? WHERE step_id = ?",
        );
        for (const r of rows) {
          const description = scrubField(r.description);
          const prompt = scrubField(r.prompt);
          const resultSummary = scrubField(r.result_summary);
          const errorMessage = scrubField(r.error_message);
          if (
            description === undefined &&
            prompt === undefined &&
            resultSummary === undefined &&
            errorMessage === undefined
          ) {
            continue;
          }
          update.run(
            description ?? r.description,
            prompt ?? r.prompt,
            resultSummary ?? r.result_summary,
            errorMessage ?? r.error_message,
            r.step_id,
          );
          scrubbed++;
        }
      }

      if (scrubbed > 0) {
        logger.info("migration.scrub_unredacted_conversation_sync_content", { scrubbed });
      }
    },
  },
  {
    version: 38,
    name: "commitment_bonds",
    up: (db) => {
      // Commitment-bond phase 1 — an anti-sybil staked SIGNAL (NOT recourse,
      // NOT custody). Each row is a signed `BondCommitment` (spec/bond-v1.md)
      // an agent posted as proof-of-funds at its OWN sovereign identity
      // address. The relay only ever READS the backing balance via Solana RPC
      // (`bond-verifier.ts`); it never holds, transmits, or seizes the capital
      // — the user-funds transmitter surface stays structurally zero
      // (services/relay/CLAUDE.md rule 19 + spec §1 custody).
      //
      // `commitment_json` stores the EXACT canonical bytes of the signed bond
      // (the relay_receipts.receipt_json / settlements.record_json convention)
      // so anyone can re-run `verifyBondCommitment` over the verbatim artifact
      // — never a re-typed column projection.
      //
      // Backing columns are the verifier's cache: `backing_state`
      // (pending|backed|underbacked), `backed_amount_micro` (last observed
      // balance), `last_checked_at` (the staleness clock — eligibility
      // re-verifies at acceptance time when this read is older than the spec
      // freshness bound, spec §6). An RPC error never downgrades a prior
      // reading: the verifier leaves the row untouched, so its read naturally
      // ages into "stale" and forces a synchronous re-check at decision time.
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_bond_commitments (
          bond_id             TEXT PRIMARY KEY,
          motebit_id          TEXT NOT NULL,
          bonded_address      TEXT NOT NULL,
          bonded_public_key   TEXT NOT NULL,
          bond_amount_micro   INTEGER NOT NULL,
          asset               TEXT NOT NULL,
          chain               TEXT NOT NULL,
          issued_at           INTEGER NOT NULL,
          expires_at          INTEGER NOT NULL,
          suite               TEXT NOT NULL,
          signature           TEXT NOT NULL,
          commitment_json     TEXT NOT NULL,
          backing_state       TEXT NOT NULL DEFAULT 'pending',
          backed_amount_micro INTEGER,
          last_checked_at     INTEGER,
          recorded_at         INTEGER NOT NULL
        );
      `);
      // Eligibility looks up a worker's live (non-expired) bonds; the verifier
      // polls by staleness. Both key on motebit_id + expiry/recency.
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_relay_bond_commitments_worker ON relay_bond_commitments(motebit_id, expires_at);",
      );
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_relay_bond_commitments_stale ON relay_bond_commitments(expires_at, last_checked_at);",
      );
    },
  },
  {
    version: 39,
    name: "delegation_revocations",
    up: (db) => {
      // Delegation-revocation CACHE (standing-delegation@1.0 §5/§6 D2) — the
      // relay half of grant revocation, needed before autonomous money moves
      // under a standing grant (Inc 3a of the money-execution arc; checkpoint
      // D4). Each row is a DELEGATOR-signed `DelegationRevocation` — a
      // sovereign artifact, unlike `relay_agent_revocations` whose records the
      // RELAY signs (the operator de-list power; different trust domain,
      // sibling table on purpose).
      //
      // The signed artifact is canonical; this table is a cache, never the
      // authority. `record_json` stores the byte-identical canonical record
      // (the relay_receipts.receipt_json discipline) so consumers re-verify
      // exactly what the delegator signed. Idempotent on `signature` (Ed25519
      // is deterministic — same body + key ⇒ same signature). `received_at`
      // is the relay's receipt clock: incremental pollers filter on it, so a
      // backdated signer-asserted `revoked_at` cannot hide a record.
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_delegation_revocations (
          id                   INTEGER PRIMARY KEY AUTOINCREMENT,
          grant_id             TEXT NOT NULL,
          delegator_id         TEXT NOT NULL,
          delegator_public_key TEXT NOT NULL,
          revoked_at           INTEGER NOT NULL,
          suite                TEXT NOT NULL,
          signature            TEXT NOT NULL UNIQUE,
          record_json          TEXT NOT NULL,
          received_at          INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_delegation_revocations_grant
          ON relay_delegation_revocations(grant_id);
        CREATE INDEX IF NOT EXISTS idx_delegation_revocations_received
          ON relay_delegation_revocations(received_at);
      `);
    },
  },
  {
    version: 40,
    name: "auth_events",
    up: (db) => {
      // Durable auth-event record (services/relay/src/auth-events.ts): every
      // master-token presentation and every refused signed token, so the
      // operator's question "who presented the master token today, and what
      // did we refuse?" is answered from a record the relay keeps — not from
      // a hosting provider's rolling log buffer (which, on 2026-09-14, ended
      // before the deploys it needed to cover). Kind, method, path, the
      // token's CLAIMED motebit_id, expected audience, rejection reason,
      // correlation id. No token bytes. No IP (the transparency declaration
      // promises no app-level IP persistence). 30-day rolling retention,
      // swept by the task-cleanup loop.
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_auth_events (
          id             INTEGER PRIMARY KEY AUTOINCREMENT,
          at             INTEGER NOT NULL,
          kind           TEXT NOT NULL,
          method         TEXT,
          path           TEXT NOT NULL,
          motebit_id     TEXT,
          audience       TEXT,
          reason         TEXT,
          correlation_id TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_auth_events_at ON relay_auth_events(at);
        CREATE INDEX IF NOT EXISTS idx_auth_events_kind_at ON relay_auth_events(kind, at);
      `);
    },
  },
  {
    version: 41,
    name: "agent_registry_delisted_at",
    up: (db) => {
      // Identity key state outlives the discovery row (#703, proposal
      // identity-key-state-v1 §4). `agent_registry` held two facts with two
      // lifetimes in one row, and the shorter won: deregister and the 90-day
      // janitor DELETEd the row — key, guardian and settlement configuration
      // with it — and the CLI daemon deregisters on every shutdown. Rows are
      // now DELISTED (registry-delist.ts): `delisted_at` set, discovery
      // fields cleared, everything else kept until revocation. Rows already
      // revoked are backfilled as delisted so "on the shelf" is one predicate
      // (`delisted_at IS NULL`) from the first read after this migration.
      try {
        db.exec("ALTER TABLE agent_registry ADD COLUMN delisted_at INTEGER");
      } catch (err) {
        // A database that already carries the column (a partially applied
        // run) must not fail the migration; any other error is real.
        if (!(err instanceof Error && err.message.includes("duplicate column"))) throw err;
      }
      db.prepare(
        "UPDATE agent_registry SET delisted_at = ? WHERE revoked = 1 AND delisted_at IS NULL",
      ).run(Date.now());
    },
  },
  {
    version: 42,
    name: "identity_keys",
    up: (db) => {
      // One holder for "this identity's current key" (#703 Inc 2, proposal
      // identity-key-state-v1 §5; services/relay/src/identity-keys.ts). Written
      // by every door that proves a key; read by the one resolver. Backfilled
      // here from main's registry key ONLY (E-main, §5f/§5g) — never the chain
      // head (#753 review) and never a device row (§5a A4; the device rung was dropped in #750's
      // review: a lone paired device's own key is indistinguishable in SQL
      // from the identity's). Device-only identities record their first key
      // at their next bootstrap or register-self.
      db.exec(`
        CREATE TABLE IF NOT EXISTS identity_keys (
          motebit_id          TEXT PRIMARY KEY,
          public_key          TEXT NOT NULL,
          guardian_public_key TEXT,
          source              TEXT NOT NULL,
          first_seen          INTEGER,
          updated_at          INTEGER NOT NULL
        );
      `);
      const now = Date.now();
      db.prepare(IDENTITY_KEYS_BACKFILL_SQL).run(now, now);
    },
  },
  {
    version: 43,
    name: "host_roster",
    up: (db) => {
      // The machine roster, part B (docs/doctrine/machine-roster.md,
      // spec/machine-roster-v1.md §8/§9/§11, docs/proposals/
      // machine-roster-relay-v1.md). Two tables because two categories
      // that must never mix, and the relay evaluates neither:
      //
      // relay_host_roster_entries — MEMBERSHIP, as signed. Sovereign-signed
      // HostEnrollment / HostRetirement artifacts, stored verbatim as
      // canonical JSON (signature included) in `body_json`, keyed by the
      // law's entry id (spec §4). INSERT OR IGNORE on the primary key IS
      // the idempotent union. `signer_key` is the key the entry names.
      // `bucket` is decided once at ingest — 'own' iff the entry is signed
      // by the key the PRESENTING caller's token verified under, else
      // 'foreign' — and the caps count by it (proposal D2). `received_at` is
      // this relay's own observation, never the artifact's self-asserted
      // time. Never pruned; no removal path (proposal D3).
      //
      // relay_host_liveness — LIVENESS, observed. One overwritten
      // `last_seen_at` per (motebit_id, device_id, bound_under), where
      // `bound_under` is the key the socket's token verified under,
      // captured at verification. Only for verified sockets announcing
      // `unattended_runtime`. Swept 90 days after `last_seen_at`, never
      // while a bound socket is live (proposal D4).
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_host_roster_entries (
          motebit_id   TEXT NOT NULL,
          entry_id     TEXT NOT NULL,
          kind         TEXT NOT NULL CHECK (kind IN ('enrollment', 'retirement')),
          signer_key   TEXT NOT NULL,
          bucket       TEXT NOT NULL CHECK (bucket IN ('own', 'foreign')),
          body_json    TEXT NOT NULL,
          received_at  INTEGER NOT NULL,
          PRIMARY KEY (motebit_id, entry_id)
        );
        CREATE INDEX IF NOT EXISTS idx_host_roster_signer
          ON relay_host_roster_entries (motebit_id, bucket, signer_key, kind);
        CREATE TABLE IF NOT EXISTS relay_host_liveness (
          motebit_id    TEXT NOT NULL,
          device_id     TEXT NOT NULL,
          bound_under   TEXT NOT NULL,
          last_seen_at  INTEGER NOT NULL,
          observed_by   TEXT NOT NULL,
          PRIMARY KEY (motebit_id, device_id, bound_under)
        );
        CREATE INDEX IF NOT EXISTS idx_host_liveness_seen
          ON relay_host_liveness (last_seen_at);
      `);
    },
  },
  {
    version: 44,
    name: "token_blacklist_scoped_to_identity",
    up: (db) => {
      // The jti blacklist was keyed by `jti` ALONE and read ignoring the
      // identity (#776 review A). Any identity could therefore blacklist
      // ANOTHER identity's token relay-wide through its own
      // `/revoke-tokens`: a cross-identity denial whose socket the per-identity
      // close pass never closed. `INSERT OR IGNORE` on the jti key also let
      // one identity pre-plant another's jti and silently drop that
      // identity's own later revocation. A revocation is now an act BY an
      // identity OVER its own tokens: the key is (motebit_id, jti), and
      // `isTokenBlacklisted(jti, motebitId)` reads both.
      //
      // Existing rows are kept with the identity that wrote them (the column
      // was NOT NULL from v1, so every row names one). A row an identity
      // wrote for another identity's jti now binds only to the writer, and
      // stops denying the other identity's token — which is the fix. Rows
      // live six minutes, so nothing long-lived rides on the carry-over.
      db.exec(`
        CREATE TABLE relay_token_blacklist_v44 (
          motebit_id TEXT NOT NULL,
          jti TEXT NOT NULL,
          revoked_at TEXT DEFAULT (datetime('now')),
          expires_at INTEGER NOT NULL,
          PRIMARY KEY (motebit_id, jti)
        );
        INSERT OR IGNORE INTO relay_token_blacklist_v44 (motebit_id, jti, revoked_at, expires_at)
          SELECT motebit_id, jti, revoked_at, expires_at FROM relay_token_blacklist;
        DROP TABLE relay_token_blacklist;
        ALTER TABLE relay_token_blacklist_v44 RENAME TO relay_token_blacklist;
      `);
    },
  },
  {
    version: 45,
    name: "identity_revocations",
    up: (db) => {
      // An identity's OWN revocation (`/revoke`), recorded for every identity
      // the relay authenticates (#787). It lived only as
      // `agent_registry.revoked = 1`, so for an identity with no registry row
      // — register-self only — the UPDATE touched nothing, the route still
      // answered `{revoked: true}`, and the identity kept authenticating.
      // Read by `isAgentRevoked` beside the registry mark. No record is
      // terminal: a verified migration arrival or the operator's
      // restore-listing lifts it (identity-revocation.ts; #794/#796 withdrawn
      // for deriving terminality from a key). `revoked_under` is the key the
      // revoking token verified under, or `operator`. Not backfilled: no
      // durable record distinguishes a past `/revoke` from the operator's
      // reversible hold (both set the same registry mark).
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_identity_revocations (
          motebit_id TEXT PRIMARY KEY,
          revoked_at INTEGER NOT NULL,
          revoked_under TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 46,
    name: "event_ingest_sequence",
    up: (db) => {
      // The relay ingest sequence — the event-sync transport cursor (#868;
      // the law and the cursor-visibility argument are in `event-seq.ts`).
      // Clients pulled `after_clock = <their own max clock>`, and clocks are
      // device-assigned, so a sibling device's event at an equal clock was
      // skipped forever.
      //
      // PER IDENTITY. Each identity's seq counts only its own events, so a
      // cursor reveals nothing about any other identity's write volume or
      // timing — impossible by construction, not merely undisclosed. (A
      // single global counter would put another identity's writes in the gaps
      // between an identity's own seqs.)
      //
      // The counter is a ROW (`relay_event_seq_counter.last_seq`) that only
      // ever increments — never `MAX(seq) + 1` over the stamped rows, because
      // retention deletes seq rows (the unstamp trigger), and MAX + 1 would
      // then REISSUE a deleted top seq: a client whose cursor already sits at
      // that number would skip the new event forever.
      //
      // The stamp is a TRIGGER on `events`, so it is part of every INSERT
      // statement: the event row, the counter increment and its seq commit or
      // roll back together, and every writer — the sync doors, the
      // relay-authored trust event in tasks.ts, any later one — is stamped
      // without knowing the sequence exists. `INSERT OR IGNORE` on a
      // duplicate `event_id` inserts no row and fires no trigger. A row that
      // becomes visible again (deleted by retention, then re-pushed) takes a
      // FRESH seq above every earlier one because the UNSTAMP trigger below
      // removed its seq row on delete — NOT because of `OR REPLACE`: SQLite
      // lets the outer statement's conflict policy override a trigger body's,
      // and every events writer is `INSERT OR IGNORE`, so the `OR REPLACE`
      // below runs as OR IGNORE and does no work. Consequence: any future
      // migration that removes `events` rows WITHOUT firing row triggers
      // (a table rebuild, a bulk copy) must clear `relay_event_seq` for those
      // rows too, or a re-pushed event keeps an old seq below clients'
      // cursors and is never pulled.
      //
      // The events table belongs to @motebit/persistence's schema, created at
      // boot before relay migrations run (index.ts); a harness that runs
      // relayMigrations against a bare driver has no events to sequence.
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_event_seq (
          motebit_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          event_id TEXT NOT NULL UNIQUE,
          PRIMARY KEY (motebit_id, seq)
        );
        CREATE TABLE IF NOT EXISTS relay_event_seq_counter (
          motebit_id TEXT PRIMARY KEY,
          last_seq INTEGER NOT NULL
        );
      `);
      const hasEvents = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'events'")
        .get() as { name: string } | undefined;
      if (!hasEvents) return;
      // Backfill: every event already held, numbered per identity in the
      // order the relay received it (rowid — `events` is a rowid table, and
      // the relay only ever appends), deterministically; then each
      // identity's counter at its last number. A client's first seq pull is
      // from 0, so a backfill that skipped a row would lose it for every new
      // client.
      db.exec(`
        INSERT OR IGNORE INTO relay_event_seq (motebit_id, seq, event_id)
          SELECT motebit_id,
                 ROW_NUMBER() OVER (PARTITION BY motebit_id ORDER BY rowid ASC),
                 event_id
            FROM events;
        INSERT OR REPLACE INTO relay_event_seq_counter (motebit_id, last_seq)
          SELECT motebit_id, MAX(seq) FROM relay_event_seq GROUP BY motebit_id;
        CREATE TRIGGER IF NOT EXISTS relay_event_seq_stamp
          AFTER INSERT ON events
        BEGIN
          INSERT INTO relay_event_seq_counter (motebit_id, last_seq)
            VALUES (NEW.motebit_id, 1)
            ON CONFLICT (motebit_id) DO UPDATE SET last_seq = last_seq + 1;
          INSERT OR REPLACE INTO relay_event_seq (motebit_id, seq, event_id)
            VALUES (
              NEW.motebit_id,
              (SELECT last_seq FROM relay_event_seq_counter WHERE motebit_id = NEW.motebit_id),
              NEW.event_id
            );
        END;
        CREATE TRIGGER IF NOT EXISTS relay_event_seq_unstamp
          AFTER DELETE ON events
        BEGIN
          DELETE FROM relay_event_seq WHERE event_id = OLD.event_id;
        END;
      `);
    },
  },
  {
    version: 47,
    name: "p2p_proof_admission_claims",
    up: (db) => {
      // One P2P payment proof admits at most one task (#918). The claim is
      // written by the admission transaction that enqueues the task
      // (`bindP2pProofToTask`, idempotency.ts), keyed on the proof's tx hash
      // byte-for-byte as settlement records it (`p2pProofKey`). The only
      // earlier guard read `relay_settlements.p2p_tx_hash`, which exists only
      // once a task SETTLED, so an unsettled proof admitted a second task
      // (and a second execution) under a fresh Idempotency-Key. Never pruned:
      // an onchain payment stays spent.
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_p2p_proof_claims (
          tx_hash TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          submitted_by TEXT NOT NULL,
          -- 1 when submitted_by was proven by the admitting request's signed
          -- token; 0 when asserted (operator body field, peer forward,
          -- backfill). Only a verified submitter is shown the task on a refusal.
          submitter_verified INTEGER NOT NULL DEFAULT 0,
          claimed_at INTEGER NOT NULL
        );
      `);
      // Backfill every proof this relay already admitted, so a proof spent
      // before this migration stays spent: first the queued tasks (in
      // admission order; the earliest task keeps a proof two tasks shared),
      // then settled proofs whose task has left the queue. Both source tables
      // are created outside this chain on a fresh database, where there is
      // nothing to backfill.
      const has = (name: string): boolean =>
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !=
        null;
      if (has("relay_task_queue")) {
        db.exec(`
          INSERT OR IGNORE INTO relay_p2p_proof_claims (tx_hash, task_id, submitted_by, claimed_at)
            SELECT json_extract(task_json, '$.p2p_payment_proof.tx_hash'),
                   task_id,
                   COALESCE(submitter_id, json_extract(task_json, '$.submitted_by'), ''),
                   created_at
              FROM relay_task_queue
             WHERE json_valid(task_json)
               AND json_extract(task_json, '$.p2p_payment_proof.tx_hash') IS NOT NULL
             ORDER BY created_at ASC, rowid ASC;
        `);
      }
      if (has("relay_settlements")) {
        db.exec(`
          INSERT OR IGNORE INTO relay_p2p_proof_claims (tx_hash, task_id, submitted_by, claimed_at)
            SELECT p2p_tx_hash, task_id, COALESCE(delegator_id, ''), settled_at
              FROM relay_settlements
             WHERE p2p_tx_hash IS NOT NULL
             ORDER BY settled_at ASC, rowid ASC;
        `);
      }
    },
  },
  {
    version: 48,
    name: "p2p_settlement_payee_correction",
    up: (db) => {
      // #959 — every P2P audit row written before this named the PATH agent
      // as its payee. The runtime submits P2P tasks to the DELEGATOR's own
      // endpoint (`/agent/<delegator>/task` + `target_agent`), so those rows
      // name the payer: `motebit_id = delegator_id`.
      //
      // 1. `p2p_worker_leg` — which relay verifies the worker leg ('local' |
      //    'remote'), frozen by the writer (`p2pWorkerLegScope`). NULL on
      //    earlier rows; the verifier treats NULL as 'local'.
      const settlementCols = (
        db.prepare("PRAGMA table_info(relay_settlements)").all() as Array<{ name: string }>
      ).map((c) => c.name);
      if (settlementCols.length > 0 && !settlementCols.includes("p2p_worker_leg")) {
        db.exec("ALTER TABLE relay_settlements ADD COLUMN p2p_worker_leg TEXT");
      }
      //    `p2p_worker_address` / `p2p_worker_address_rung` — the worker-leg
      //    address ADMISSION validated the proof against, and the settlement-
      //    authority rung it reached then ('derived' | 'registered'). The
      //    verifier checks against it, so a worker that changes its address
      //    mid-flight does not fail a correctly paid payer. NULL on earlier rows.
      if (settlementCols.length > 0 && !settlementCols.includes("p2p_worker_address")) {
        db.exec("ALTER TABLE relay_settlements ADD COLUMN p2p_worker_address TEXT");
      }
      if (settlementCols.length > 0 && !settlementCols.includes("p2p_worker_address_rung")) {
        db.exec("ALTER TABLE relay_settlements ADD COLUMN p2p_worker_address_rung TEXT");
      }

      // 2. Corrections, never rewrites. A P2P row's `record_json` is the
      //    relay-signed SettlementRecord and is anchored (its SHA-256 is a
      //    Merkle leaf), so neither it nor the `motebit_id` column beside it
      //    is changed: the original stays exactly what the relay signed and
      //    anchored. The true payee is recorded BESIDE it.
      //
      //    Audit story: a correction is not the relay's say-so. It is derived
      //    from two signed artifacts an auditor re-checks offline — the
      //    relay-signed settlement record (whose `receipt_hash` it matches)
      //    and the worker-signed ExecutionReceipt archived for the same task
      //    (`relay_receipts`, byte-identical canonical JSON, rule 12), whose
      //    `result_hash` equals that `receipt_hash` and whose signer is the
      //    corrected payee. `basis` names the rule, and the prior
      //    verification verdict is kept so the re-verification below is not
      //    silent.
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_settlement_payee_corrections (
          settlement_id TEXT PRIMARY KEY,
          task_id TEXT NOT NULL,
          -- What the signed record (and its column) names: the payer, on a #959 row.
          recorded_motebit_id TEXT NOT NULL,
          -- The worker the payment paid: the signer of the archived receipt.
          corrected_motebit_id TEXT NOT NULL,
          basis TEXT NOT NULL,
          prior_verification_status TEXT,
          prior_verification_error TEXT,
          corrected_at INTEGER NOT NULL
        );
      `);

      const has = (name: string): boolean =>
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !=
        null;
      if (!has("relay_settlements") || !has("relay_receipts")) return;

      // 1b. Backfill `p2p_worker_leg = 'remote'` for a pre-#959 ORIGIN row of
      //     a cross-operator task — only where durable data determines it
      //     (#959 round 3; main verified these on the fee leg alone, and a
      //     NULL scope would now read 'local' ⇒ 'unverifiable', drifting the
      //     treasury reconciler). Two independent facts must agree:
      //       - the row was written WITHOUT archiving a receipt for its task:
      //         every other P2P writer (root ingestion, `settleSubReceipt`
      //         via the parent's archive) archives the receipt first; only
      //         the federated-origin writer (`onTaskResultReceived`) does not;
      //       - the queued task still shows the forward's shape: P2P, no
      //         `origin_relay` (this relay originated it), a three-leg proof,
      //         and the row's payee is its pinned `target_agent`.
      //     Anything else stays NULL ⇒ read 'local' ⇒ fail-closed.
      if (has("relay_task_queue")) {
        db.exec(`
          UPDATE relay_settlements
             SET p2p_worker_leg = 'remote'
           WHERE settlement_mode = 'p2p'
             AND p2p_worker_leg IS NULL
             AND NOT EXISTS (
                   SELECT 1 FROM relay_receipts r WHERE r.task_id = relay_settlements.task_id
                 )
             AND EXISTS (
                   SELECT 1 FROM relay_task_queue q
                    WHERE q.task_id = relay_settlements.task_id
                      AND json_valid(q.task_json)
                      AND json_extract(q.task_json, '$.settlement_mode') = 'p2p'
                      AND json_extract(q.task_json, '$.origin_relay') IS NULL
                      AND json_extract(q.task_json, '$.p2p_payment_proof.b_fee_to_address') IS NOT NULL
                      AND json_extract(q.task_json, '$.target_agent') = relay_settlements.motebit_id
                 )
        `);
      }

      // Recoverable ⇔ exactly ONE identity other than the recorded payee
      // signed an archived receipt for this task whose result_hash is the
      // record's receipt_hash. Ambiguity corrects nothing — the verifier then
      // marks the row 'unverifiable' (it names its own payer), never verified.
      db.prepare(
        `INSERT OR IGNORE INTO relay_settlement_payee_corrections
           (settlement_id, task_id, recorded_motebit_id, corrected_motebit_id, basis,
            prior_verification_status, prior_verification_error, corrected_at)
         SELECT s.settlement_id, s.task_id, s.motebit_id, MIN(r.motebit_id),
                'archived_receipt_signer', s.payment_verification_status,
                s.payment_verification_error, ?
           FROM relay_settlements s
           JOIN relay_receipts r
             ON r.task_id = s.task_id
            AND r.motebit_id != s.motebit_id
            AND json_valid(r.receipt_json)
            AND json_extract(r.receipt_json, '$.result_hash') = s.receipt_hash
          WHERE s.settlement_mode = 'p2p'
            AND s.delegator_id IS NOT NULL
            AND s.motebit_id = s.delegator_id
            AND COALESCE(s.receipt_hash, '') != ''
          GROUP BY s.settlement_id
         HAVING COUNT(DISTINCT r.motebit_id) = 1`,
      ).run(Date.now());

      // 3. Re-verify what the wrong payee FAILED. A row the verifier failed on
      //    its worker leg was checked against the delegator's wallet; with the
      //    payee corrected, it goes back to 'pending' and is verified against
      //    the worker's. (The transaction was found then, so the re-read is
      //    not a history-retention gamble.) Rows it VERIFIED on the fee leg
      //    alone are left as they are — the correction row names them
      //    (`prior_verification_status = 'verified'`) for an operator to
      //    re-verify; re-reading old transactions automatically could turn an
      //    RPC's pruned history into a false failure.
      db.exec(`
        UPDATE relay_settlements
           SET payment_verification_status = 'pending',
               payment_verified_at = NULL,
               payment_verification_error = NULL
         WHERE settlement_id IN (
                 SELECT settlement_id FROM relay_settlement_payee_corrections
                  WHERE prior_verification_status = 'failed'
                    AND prior_verification_error LIKE 'Worker leg%'
               )
           AND payment_verification_status = 'failed'
      `);
    },
  },
  {
    version: 49,
    name: "x402_settlement_records",
    up: (db) => {
      // The durable intent behind every x402 settle (#907 rounds 2–4): written
      // pending BEFORE the facilitator is called, keyed by the EIP-3009
      // authorization (payer, nonce) — one signed authorization is settled
      // and credited at most once. Resolved credited / failed by the request
      // or by the reconciler from PROOF OF EXECUTION: the token's
      // AuthorizationUsed log and the Transfer it emitted next (never the
      // authorizationState flag, which a cancellation also sets). A consumed
      // Transfer log (tx_hash, credit_log_index) credits at most one record.
      // Never pruned. See x402-settlements.ts.
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_x402_settlements (
          payer TEXT NOT NULL,
          nonce TEXT NOT NULL,
          network TEXT NOT NULL,
          token TEXT NOT NULL,
          pay_to TEXT NOT NULL,
          amount_micro INTEGER NOT NULL,
          -- The signed EIP-3009 window: the scan covers exactly it (round 9).
          valid_after INTEGER NOT NULL,
          valid_before INTEGER NOT NULL,
          idempotency_key TEXT NOT NULL,
          motebit_id TEXT NOT NULL,
          delegator_id TEXT NOT NULL,
          task_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          tx_hash TEXT,
          failure_reason TEXT,
          created_at INTEGER NOT NULL,
          resolved_at INTEGER,
          -- Reconciler cursor (round 3): the event scan's first block and how
          -- far it has read, never past the confirmed head.
          scan_from_block INTEGER,
          scanned_to_block INTEGER,
          -- Expiry needs two agreeing observations; the first is recorded here.
          expiry_observed_at INTEGER,
          -- Chain-time stamps (the confirmed head's timestamp, unix s) every
          -- wait is measured on — never the relay's wall clock (round 10).
          expiry_observed_head_ts INTEGER,
          resolved_head_ts INTEGER,
          next_recheck_head_ts INTEGER,
          -- Re-checks spent on a failed record, and when the next may run.
          recheck_count INTEGER NOT NULL DEFAULT 0,
          next_recheck_at INTEGER,
          -- The Transfer log a reconciled credit consumed (with tx_hash).
          credit_log_index INTEGER,
          -- The scan's fixed end: first block past valid_before + margin.
          scan_end_block INTEGER,
          -- Cursor of an in-progress full pass (confirmation or re-check).
          pass_cursor INTEGER,
          -- Last reconciler visit: records are visited least-recent first.
          last_checked_at INTEGER,
          -- Re-checks spent on an execution_mismatch (its own budget).
          mismatch_rechecks INTEGER NOT NULL DEFAULT 0,
          -- The latest observation (execution_mismatch) beside the ORIGINAL
          -- failure class in failure_reason, and its chain time (round 11).
          last_observation TEXT,
          mismatch_observed_head_ts INTEGER,
          -- Execution evidence, a sticky FLAG (rounds 12-13): an
          -- AuthorizationUsed log a head-capped scan returned ('unpaired'
          -- until its Transfer is read; 'mismatched' when it paired to a
          -- Transfer that fails the checks). used_observed_tx is for the
          -- operator's eyes only - no read is ever made by a stored hash.
          used_state TEXT,
          used_observed_tx TEXT,
          used_observed_head_ts INTEGER,
          -- The chain-time visit cadence (evidence, read errors).
          visit_backoffs INTEGER NOT NULL DEFAULT 0,
          next_visit_head_ts INTEGER,
          PRIMARY KEY (payer, nonce)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_x402_settlements_consumed_transfer
          ON relay_x402_settlements(tx_hash, credit_log_index)
          WHERE credit_log_index IS NOT NULL;
        -- Matches the selection order exactly (x402-settlements.ts
        -- SELECTION_ORDER), so a run never sorts the whole table.
        CREATE INDEX IF NOT EXISTS idx_x402_settlements_selection
          ON relay_x402_settlements(status, COALESCE(last_checked_at, created_at), created_at);
        CREATE INDEX IF NOT EXISTS idx_x402_settlements_key
          ON relay_x402_settlements(idempotency_key, motebit_id);
      `);
    },
  },
  {
    version: 50,
    name: "task_routes",
    up: (db) => {
      // WHO the relay handed each task to (#890 round 6): the relay's single
      // durable source of truth for "who may answer task X". One row per
      // (task, executor, via-peer) — a task can be presented to several
      // executors (the path agent's own devices, a ranked worker, a peer
      // relay's worker). Written at every hand-off; read by every
      // receipt-ingestion door and by the receipt archive. Outlives the
      // queue entry, which is evicted minutes after a receipt. via_peer is
      // '' for a local executor, else the peer relay the task was forwarded
      // through (a federated result is accepted only from that peer).
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_task_routes (
          task_id     TEXT NOT NULL,
          executor_id TEXT NOT NULL,
          via_peer    TEXT NOT NULL DEFAULT '',
          created_at  INTEGER NOT NULL,
          PRIMARY KEY (task_id, executor_id, via_peer)
        );
        CREATE INDEX IF NOT EXISTS idx_relay_task_routes_created
          ON relay_task_routes(created_at);
      `);
    },
  },
  {
    version: 51,
    name: "task_routes_origin",
    up: (db) => {
      // WHOSE hand-off each route records (#890 round 7): 'admission' — this
      // relay admitted the task for its own key owner and handed it on — or
      // 'inbound_forward' — a peer forwarded it here and this relay handed
      // it to its own agent. A key owner is answered only by a route of its
      // own admission; a peer chooses the ids it forwards, so an inbound
      // route under a re-used id must never stand as the owner's executor.
      //
      // Existing v50 rows default to 'admission', which is what they are:
      // v50 ships in the same change as this migration, and the only writer
      // of a non-admission route is an inbound forward from an ACTIVE peer —
      // a relay with no active peers holds only its own admissions' routes.
      // A row that IS still identifiable as inbound (its task is queued as
      // an inbound forward: `origin_relay` set, executor = that entry's
      // agent) is relabelled. An inbound row whose queue entry is already
      // gone stays 'admission', and can answer only an owner whose own key
      // admitted that same id — which, since v51 refuses a colliding
      // forward, only a forward accepted before v51 could have produced.
      // Re-runnable (an upgrade test replays migrations over a live DB).
      const cols = db.prepare("PRAGMA table_info(relay_task_routes)").all() as Array<{
        name: string;
      }>;
      if (!cols.some((c) => c.name === "origin")) {
        db.exec(
          "ALTER TABLE relay_task_routes ADD COLUMN origin TEXT NOT NULL DEFAULT 'admission'",
        );
      }
      const hasQueue =
        db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'relay_task_queue'")
          .get() != null;
      if (hasQueue) {
        db.exec(`
          UPDATE relay_task_routes SET origin = 'inbound_forward'
           WHERE via_peer = ''
             AND EXISTS (
               SELECT 1 FROM relay_task_queue q
                WHERE q.task_id = relay_task_routes.task_id
                  AND json_valid(q.task_json)
                  AND json_extract(q.task_json, '$.origin_relay') IS NOT NULL
                  AND json_extract(q.task_json, '$.task.motebit_id') = relay_task_routes.executor_id
             )
        `);
      }
    },
  },
  {
    version: 52,
    name: "task_routes_from_peer",
    up: (db) => {
      // WHICH peer's forward an inbound route records (#890 round 8): the
      // inbound door answers `duplicate` (a retry: held, never run twice)
      // only to the peer whose own forward holds the id; any other peer
      // re-using it gets a collision (`rejected`/`task_id_in_use`) and so
      // clears its planned peer instead of waiting on a door this relay never
      // opened for it. '' on `admission` routes, and on inbound routes
      // written before this migration — those name no peer and are refused
      // to every peer (fail-closed).
      //
      // Deploy-straddle (the v51 relabel, P2 of round 8): v50, v51 and v52
      // first apply in ONE migration run (none is on main before this
      // change), so relay_task_routes is empty when v51 relabels and when
      // this column is added — no pre-deploy inbound route exists to be
      // mislabelled 'admission'. Only a relay that ran an unreleased build
      // of this branch could hold one; it stays 'admission' with no
      // from_peer (refused to every peer as an inbound id, answerable only
      // by an own admission's recorded executor).
      const cols = db.prepare("PRAGMA table_info(relay_task_routes)").all() as Array<{
        name: string;
      }>;
      if (!cols.some((c) => c.name === "from_peer")) {
        db.exec("ALTER TABLE relay_task_routes ADD COLUMN from_peer TEXT NOT NULL DEFAULT ''");
      }
    },
  },
  {
    version: 53,
    name: "result_deliveries",
    up: (db) => {
      // The executor relay's federation result OUTBOX (#890 round 10). A task
      // a peer forwarded here is answered by this relay's agent; the answer
      // goes back to the origin by `POST /federation/v1/task/result`, and the
      // origin settles the task only on it. One send, best-effort, left the
      // origin waiting for a retry that never came when it was down. A row
      // is written before the first send and retried (supervised, bounded,
      // backoff) until the origin acknowledges (2xx), refuses definitively
      // (4xx), or the attempts run out. Keyed by the task: one result per
      // task. The body is rebuilt from the archived answer at each attempt.
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_result_deliveries (
          task_id         TEXT PRIMARY KEY,
          peer_relay_id   TEXT NOT NULL,
          attempts        INTEGER NOT NULL DEFAULT 0,
          max_attempts    INTEGER NOT NULL DEFAULT 12,
          next_attempt_at INTEGER NOT NULL,
          status          TEXT NOT NULL DEFAULT 'pending',
          last_error      TEXT,
          created_at      INTEGER NOT NULL,
          delivered_at    INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_relay_result_deliveries_due
          ON relay_result_deliveries(status, next_attempt_at);
      `);
    },
  },
  {
    // Was v50 on the unreleased dispute-filer-authority branch; renumbered
    // after main's v50–v53 (task routes, result deliveries).
    version: 54,
    name: "dispute_fund_actions_backfill",
    up: (db) => {
      // C2 — relay_dispute_fund_actions (the write-once claim of an
      // allocation's ONE dispute fund action) is new; on upgrade it starts
      // empty while disputes a pre-claim relay already finalized have paid
      // out and left their allocation `disputed`. Claim each such allocation
      // for its earliest final dispute so a legacy duplicate still live
      // cannot be paid again. Fresh install: relay_disputes does not exist
      // yet (createDisputeTables runs after migrations) — nothing to claim.
      // Ledger rows of a dispute that is not final are not claimed here; the
      // fund action reads them live in its own transaction. A row whose
      // task_id is not its allocation's task (admitted before the §4.2
      // binding) is never claimed: it is flagged `fund_refusal =
      // 'task_mismatch'`, moves nothing, and stops holding that task's
      // one-dispute slot, so the allocation owning the task stays disputable.
      const has = (name: string): boolean =>
        db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
        undefined;
      if (!has("relay_disputes") || !has("relay_allocations") || !has("relay_transactions")) return;
      db.exec(DISPUTE_FUND_ACTIONS_DDL);
      const claimed = backfillDisputeFundActions(db);
      logger.info("migration.dispute_fund_actions_backfill", { claimed });
    },
  },
  {
    version: 55,
    name: "allocation_escrow_chokepoint",
    up: (db) => {
      // Allocation escrow (allocation-escrow.ts): every movement of
      // allocation money now goes through one chokepoint that stamps its
      // ledger row with the allocation it moved, and `held` is one function
      // over explicit states. This step brings existing rows onto that model:
      //   - relay_transactions gains allocation_id + allocation_kind;
      //     relay_federation_settlements gains allocation_id + status;
      //     relay_allocations gains review_reason (operator-visible flag).
      //   - Forward lifecycle: each sent forward is stamped with its task's
      //     allocation and its status derived from relay_settlement_retries
      //     (a failed retry ⇒ failed, a pending one ⇒ pending, otherwise ⇒
      //     delivered). A failed forward counts as returned to escrow.
      //   - Dispute rows are stamped with the allocation they actually moved
      //     (a well-formed dispute's own; a pre-§4.2 cross-allocation dispute's
      //     rows by the parties they touched). That allocation is flagged
      //     `review_reason` for operator review; a row touching both
      //     allocations or neither is left unstamped and both are flagged.
      //   - A released / settled allocation still holding escrow behind a
      //     failed forward is flagged `failed_forward_unrefunded`.
      //   - AFTER INSERT guard triggers refuse any allocation-money row that
      //     would leave its allocation's held negative.
      // Idempotent; fresh install: relay_disputes does not exist yet
      // (createDisputeTables runs after migrations) — nothing to attribute.
      const result = backfillAllocationEscrow(db);
      installAllocationEscrowGuards(db);
      logger.info("migration.allocation_escrow_chokepoint", result);
    },
  },
  {
    version: 56,
    name: "event_ingress_redaction_flag",
    up: (db) => {
      // The sync hold receipt's `redacted` flag is a property of the STORED
      // ROW (`sync-hold-receipt.ts`, spec/sync-hold-receipt-v1.md §4.4). Most
      // ingress redactions leave `redacted: true` in the stored payload, but
      // the consolidation-manifest strip leaves nothing, so the relay records
      // the fact in the same INSERT that stores the bytes
      // (`appendBoundEvent`). Existing rows get NULL — unknown — never a
      // backfilled guess: a row whose status its bytes cannot decide is left
      // out of every receipt. Additive column; never served.
      //
      // The events table belongs to @motebit/persistence's schema, created at
      // boot before relay migrations run (index.ts).
      const hasEvents = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'events'")
        .get() as { name: string } | undefined;
      if (!hasEvents) return;
      const cols = db.prepare("PRAGMA table_info(events)").all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "relay_ingress_redacted")) {
        db.exec("ALTER TABLE events ADD COLUMN relay_ingress_redacted INTEGER");
      }
    },
  },
  {
    version: 57,
    name: "anchor_broadcasts",
    up: (db) => {
      // Sign → record → send → confirm that signature, for anchor memos
      // (anchor-broadcasts.ts). A memo whose confirmation failed AFTER it was
      // sent (an RPC without websocket `signatureSubscribe` threw on every
      // confirm) left its anchor row unsubmitted, and every cycle sent a NEW
      // memo for the same root. The signature is now written here before the
      // memo is sent; a later cycle asks the chain about THAT signature
      // (landed ⇒ the anchor is confirmed with it; pending ⇒ wait; expired or
      // failed ⇒ one new memo; expired ⇒ one new memo only once a pass sees
      // it expired again at a finalized height at least the configured block
      // gap above the first observation's (chain progress, never wall time)
      // — the first recorded in
      // `expired_seen_at` + `expired_seen_height` — and every replacement is a
      // compare-and-set on the row) instead of sending blindly. One row per
      // (stream, subject) — the latest broadcast for that anchor. Idempotent:
      // a table created by an earlier build of v57 gains the missing columns.
      createAnchorBroadcastsTable(db);
    },
  },
  {
    version: 58,
    name: "guardian_evidence",
    up: (db) => {
      // The PROVENANCE of a guardian (identity-authority-writers.md I1, §3.2;
      // census Q4): the identity's CURRENT key a request proved when it set
      // this guardian, and which evidence proved it (`recordGuardianEvidence`).
      // A guardian recovery is accepted only under the guardian the latest
      // such row names (`guardianProvenance`); a guardian a paired device's
      // own token, the operator, or the v42 backfill set has no row. Nothing
      // is backfilled: no relay before this recorded a proof for any
      // guardian. Same table and shape as the identity-authority lane's
      // planned `guardian_evidence`, so that lane's create is a no-op here.
      db.exec(`
        CREATE TABLE IF NOT EXISTS relay_guardian_evidence (
          motebit_id TEXT NOT NULL,
          guardian_public_key TEXT NOT NULL,
          set_under_key TEXT,
          evidence TEXT NOT NULL,
          recorded_at INTEGER NOT NULL,
          PRIMARY KEY (motebit_id, guardian_public_key)
        );
      `);
    },
  },
  {
    version: 59,
    name: "credential_signer_is_issuer",
    up: (db) => {
      // GHSA-7pgw-2976-r236: until the verifier bound a credential's issuer to
      // the proof's signer, `credentials/submit` stored credentials signed by
      // one key that named another identity as issuer. Every reader of this
      // table would otherwise have to re-check that, and one reader missed
      // already shows the cost. So the table itself holds the invariant from
      // here on: existing unanchored rows that fail it are removed (they were
      // never credentials from the issuer they name), and triggers refuse any
      // later row or rewrite that fails it, including an `issuer_did` column
      // that is not the bound issuer. The rule is `boundIssuerDid`
      // (@motebit/market): the DID part of `proof.verificationMethod` before
      // `#` equals the issuer DID (`issuer`, or `issuer.id`). SQLite's
      // json_extract reads the FIRST of duplicate keys and JSON.parse the
      // last; every writer serializes with JSON.stringify, which never emits
      // duplicates, and every reader applies the JS rule as well.
      // A forgery already cut into an anchor batch is KEPT: the batch's
      // Merkle root was signed and anchored onchain over every leaf in it, and
      // removing a leaf would break the inclusion proof of every honest
      // credential in the same batch (cold review 3). Every reader applies
      // `boundIssuerDid`, so a kept forgery carries no weight and is never
      // presented.
      const rows = db
        .prepare(
          "SELECT credential_id, credential_json FROM relay_credentials WHERE anchor_batch_id IS NULL",
        )
        .all() as Array<{ credential_id: string; credential_json: string }>;
      const del = db.prepare("DELETE FROM relay_credentials WHERE credential_id = ?");
      type StoredVc = { issuer?: unknown; proof?: { verificationMethod?: unknown } };
      const parse = (json: string): StoredVc | null => {
        try {
          const v: unknown = JSON.parse(json);
          return v !== null && typeof v === "object" ? v : null;
        } catch {
          return null;
        }
      };
      for (const row of rows) {
        const vc = parse(row.credential_json);
        if (vc == null || boundIssuerDid({ issuer: vc.issuer, proof: vc.proof }) === undefined) {
          del.run(row.credential_id);
        }
      }
      // The same rule in SQL, so no writer, present or future, can store a
      // row that breaks it.
      const bound = `(
        CASE json_type(NEW.credential_json, '$.issuer')
          WHEN 'text' THEN json_extract(NEW.credential_json, '$.issuer')
          WHEN 'object' THEN CASE json_type(NEW.credential_json, '$.issuer.id')
            WHEN 'text' THEN json_extract(NEW.credential_json, '$.issuer.id') END
        END
      ) <> '' AND json_type(NEW.credential_json, '$.proof.verificationMethod') = 'text' AND (
        CASE WHEN instr(json_extract(NEW.credential_json, '$.proof.verificationMethod'), '#') > 0
          THEN substr(json_extract(NEW.credential_json, '$.proof.verificationMethod'), 1,
            instr(json_extract(NEW.credential_json, '$.proof.verificationMethod'), '#') - 1)
          ELSE json_extract(NEW.credential_json, '$.proof.verificationMethod')
        END
      ) = (
        CASE json_type(NEW.credential_json, '$.issuer')
          WHEN 'text' THEN json_extract(NEW.credential_json, '$.issuer')
          WHEN 'object' THEN json_extract(NEW.credential_json, '$.issuer.id')
        END
      ) AND NEW.issuer_did = (
        CASE json_type(NEW.credential_json, '$.issuer')
          WHEN 'text' THEN json_extract(NEW.credential_json, '$.issuer')
          WHEN 'object' THEN json_extract(NEW.credential_json, '$.issuer.id')
        END
      )`;
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS relay_credentials_signer_is_issuer_insert
        BEFORE INSERT ON relay_credentials
        WHEN json_valid(NEW.credential_json) = 0 OR NOT COALESCE(${bound}, 0)
        BEGIN SELECT RAISE(ABORT, 'credential signer is not its issuer'); END;
        CREATE TRIGGER IF NOT EXISTS relay_credentials_signer_is_issuer_update
        BEFORE UPDATE OF credential_json, issuer_did ON relay_credentials
        WHEN json_valid(NEW.credential_json) = 0 OR NOT COALESCE(${bound}, 0)
        BEGIN SELECT RAISE(ABORT, 'credential signer is not its issuer'); END;
      `);
    },
  },
  {
    version: 60,
    name: "allocation_claim_markers",
    up: (db) => {
      // The kept-claim law (#1152 M3, claim-settlement.ts). A claimed-but-
      // unsettled answer is kept until it settles, and its escrow is never
      // refunded over the valid receipt. Two markers on the allocation:
      //   - `claim_unrecoverable_at` (+ the operator's evidence): written only
      //     by the operator door `POST /api/v1/admin/allocations/:id/
      //     resolve-blocked` (`record-unrecoverable`). While the claim is
      //     unsettled, the stale sweep, task-cleanup and retry-exhaustion
      //     refund skip on it, so the escrow STAYS held; the write that marks
      //     the claim settled clears it and stamps `claim_unrecoverable_cleared_at`,
      //     keeping the evidence (the audit trail). It moves no money.
      //   - `settlement_blocked_at` (+ the consecutive replay-failure count):
      //     set by the settlement-recovery sweep after 12 consecutive failed
      //     replays of the claim. Visibility only (admin health); no money
      //     path reads it, and recovery keeps retrying.
      // Nullable, no backfill: no allocation before this was marked.
      const has = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'relay_allocations'")
        .get();
      if (has === undefined) return;
      const cols = new Set(
        (db.prepare("PRAGMA table_info(relay_allocations)").all() as Array<{ name: string }>).map(
          (c) => c.name,
        ),
      );
      const add = (name: string, type: string): void => {
        if (!cols.has(name)) db.exec(`ALTER TABLE relay_allocations ADD COLUMN ${name} ${type}`);
      };
      add("claim_unrecoverable_at", "INTEGER");
      add("claim_unrecoverable_evidence", "TEXT");
      add("claim_unrecoverable_cleared_at", "INTEGER");
      add("settlement_blocked_at", "INTEGER");
      add("settlement_replay_failures", "INTEGER NOT NULL DEFAULT 0");
    },
  },
  {
    version: 61,
    name: "delegation_revocations_by_delegator",
    up: (db) => {
      // The signed set attestation (standing-delegation §5.2,
      // `GET /api/v1/delegations/revocations/head`) reads every revocation for
      // ONE delegator in seq order on a public route; without this index each
      // request scans the whole table. Index only: no row changes.
      const has = db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'relay_delegation_revocations'",
        )
        .get();
      if (has === undefined) return;
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_delegation_revocations_delegator_seq ON relay_delegation_revocations(delegator_id, id)",
      );
    },
  },
  {
    version: 62,
    name: "pairing_key_transfer_retention",
    up: (db) => {
      // `pairing_sessions.key_transfer_payload` is the identity SEED encrypted
      // to a claiming device's X25519 key. Until this change nothing cleared it
      // (only a succession did), and the unauthenticated status route served
      // it for any pairing id with no expiry check. The routes now refuse
      // after `expires_at` and the task-cleanup loop clears expired and denied
      // sessions; this clears the history the same way. Every session
      // approved before this deploy is past its five-minute window, so
      // "expired" covers the approved (finished) ones; a session still inside
      // its window is left to the sweep. Copies already taken — Litestream
      // replicas, backups, logs — are not recalled by this.
      const has = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pairing_sessions'")
        .get();
      if (has === undefined) return;
      // Cleared by ALLOWLIST: only the public `identity_pubkey_check` stays
      // (the identity-authority census reads it to recognise a paired
      // device's key); the encrypted seed and every other field go. A row
      // with no check, or one that is not JSON, becomes NULL.
      const cleared = `CASE WHEN json_valid(key_transfer_payload) AND json_type(key_transfer_payload, '$.identity_pubkey_check') = 'text'
        THEN json_object('identity_pubkey_check', json_extract(key_transfer_payload, '$.identity_pubkey_check'))
        ELSE NULL END`;
      db.prepare(
        `UPDATE pairing_sessions SET key_transfer_payload = ${cleared}
         WHERE key_transfer_payload IS NOT NULL AND (expires_at < ? OR status = 'denied')`,
      ).run(Date.now());
    },
  },
  {
    version: 63,
    name: "settlement_destination_provenance",
    up: (db) => {
      // Device-authority containment, increment 1 (M3): WHO wrote a
      // settlement destination. A paired device's own key could write the
      // register `settlement_address` and a listing's `pay_to_address`; with
      // no provenance the relay could not tell those from the identity's own.
      //   - `agent_registry.settlement_address_by_holder`: 1 only when an
      //     IDENTITY-class write (sweep-config, or a register whose bearer is
      //     the holder) set the address. The sweep, local P2P admission and
      //     the payer binding honour an address only when it is the holder's
      //     derived address or carries this flag (settlement-destination.ts).
      //   - `relay_service_listings.pay_to_by_holder`: 1 when an
      //     identity-class listing POST wrote `pay_to_address`; served as
      //     `pay_to_address_verified`.
      // Default 0, no backfill: no write before this column was attributable.
      const addColumn = (table: string, column: string): void => {
        const has = db
          .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
          .get(table);
        if (has === undefined) return;
        const cols = new Set(
          (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
            (c) => c.name,
          ),
        );
        if (!cols.has(column)) {
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
        }
      };
      addColumn("agent_registry", "settlement_address_by_holder");
      addColumn("relay_service_listings", "pay_to_by_holder");
    },
  },
  {
    version: 64,
    name: "relay_receipt_signature_index",
    up: (db) => {
      // #984: the sync push doors' receipt-duplicate check read the whole
      // event log per receipt-bearing event. Two derived partial indexes
      // answer it instead (receipt-dedup.ts): one over the stored receipt
      // signature when it is a JSON string, one over the rows SQLite's JSON
      // parser cannot judge (read by the old JS check). No new state; the
      // expression is the single exported RECEIPT_SIG_EXPR the query uses.
      // `json_valid` never throws on text, so the build cannot fail on a
      // malformed row.
      //
      // The events table belongs to @motebit/persistence's schema, created at
      // boot before relay migrations run (index.ts).
      const hasEvents = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'events'")
        .get() as { name: string } | undefined;
      if (!hasEvents) return;
      for (const ddl of RECEIPT_DEDUP_INDEX_DDL) db.exec(ddl);
    },
  },
];
