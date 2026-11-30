/**
 * Schema-version registry for the mobile expo-sqlite adapter. Mirrors the
 * pattern in `packages/persistence/src/migrations-registry.ts` but keeps
 * its own version line — mobile and persistence have independently
 * evolved schemas with overlapping but non-identical tables, so they are
 * separate registries by design.
 *
 * Append-only. New schema changes append the next version with the same
 * SQL the persistence registry uses for the matching column, when the
 * tables align. Phase 5-ship's `sensitivity` column on
 * `conversation_messages` is the next entry to land here.
 */

import type { Migration } from "@motebit/sqlite-migrations";
import { DELETED_MEMORY_NODES_DDL } from "@motebit/event-log";

export const MOBILE_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    description: "events.device_id",
    statements: ["ALTER TABLE events ADD COLUMN device_id TEXT"],
  },
  {
    version: 2,
    description: "state_snapshots.version_clock",
    statements: ["ALTER TABLE state_snapshots ADD COLUMN version_clock INTEGER NOT NULL DEFAULT 0"],
  },
  {
    version: 3,
    description: "conversations + conversation_messages tables",
    statements: [
      `CREATE TABLE IF NOT EXISTS conversations (
        conversation_id TEXT PRIMARY KEY,
        motebit_id TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        last_active_at INTEGER NOT NULL,
        title TEXT,
        summary TEXT,
        message_count INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE INDEX IF NOT EXISTS idx_conversations_motebit
        ON conversations (motebit_id, last_active_at DESC)`,
      `CREATE TABLE IF NOT EXISTS conversation_messages (
        message_id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        motebit_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_calls TEXT,
        tool_call_id TEXT,
        created_at INTEGER NOT NULL,
        token_estimate INTEGER NOT NULL DEFAULT 0
      )`,
      `CREATE INDEX IF NOT EXISTS idx_conv_messages
        ON conversation_messages (conversation_id, created_at ASC)`,
    ],
  },
  {
    version: 4,
    description: "goals + goal_outcomes tables",
    statements: [
      `CREATE TABLE IF NOT EXISTS goals (
        goal_id TEXT PRIMARY KEY,
        motebit_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        interval_ms INTEGER NOT NULL,
        last_run_at INTEGER,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        mode TEXT NOT NULL DEFAULT 'recurring',
        status TEXT NOT NULL DEFAULT 'active',
        parent_goal_id TEXT,
        max_retries INTEGER NOT NULL DEFAULT 3,
        consecutive_failures INTEGER NOT NULL DEFAULT 0
      )`,
      "CREATE INDEX IF NOT EXISTS idx_goals_motebit ON goals (motebit_id)",
      `CREATE TABLE IF NOT EXISTS goal_outcomes (
        outcome_id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        motebit_id TEXT NOT NULL,
        ran_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        summary TEXT,
        tool_calls_made INTEGER NOT NULL DEFAULT 0,
        memories_formed INTEGER NOT NULL DEFAULT 0,
        error_message TEXT,
        FOREIGN KEY (goal_id) REFERENCES goals(goal_id)
      )`,
      "CREATE INDEX IF NOT EXISTS idx_goal_outcomes_goal ON goal_outcomes (goal_id, ran_at DESC)",
    ],
  },
  {
    version: 5,
    description: "memory_nodes.pinned",
    statements: ["ALTER TABLE memory_nodes ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0"],
  },
  {
    version: 6,
    description: "plans + plan_steps tables",
    statements: [
      `CREATE TABLE IF NOT EXISTS plans (
        plan_id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        motebit_id TEXT NOT NULL,
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        current_step_index INTEGER NOT NULL DEFAULT 0,
        total_steps INTEGER NOT NULL DEFAULT 0
      )`,
      "CREATE INDEX IF NOT EXISTS idx_plans_goal ON plans (goal_id)",
      `CREATE TABLE IF NOT EXISTS plan_steps (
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
      )`,
      "CREATE INDEX IF NOT EXISTS idx_plan_steps_plan ON plan_steps (plan_id, ordinal ASC)",
    ],
  },
  {
    version: 7,
    description: "memory consolidation columns",
    statements: [
      "ALTER TABLE memory_nodes ADD COLUMN memory_type TEXT DEFAULT 'semantic'",
      "ALTER TABLE memory_nodes ADD COLUMN valid_from INTEGER",
      "ALTER TABLE memory_nodes ADD COLUMN valid_until INTEGER",
    ],
  },
  {
    version: 8,
    description: "gradient_snapshots table",
    statements: [
      `CREATE TABLE IF NOT EXISTS gradient_snapshots (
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
      )`,
      "CREATE INDEX IF NOT EXISTS idx_gradient_motebit_ts ON gradient_snapshots (motebit_id, timestamp DESC)",
    ],
  },
  {
    version: 9,
    description: "memory_nodes composite tomb_pin index",
    statements: [
      "CREATE INDEX IF NOT EXISTS idx_memory_nodes_mote_tomb_pin ON memory_nodes (motebit_id, tombstoned, pinned)",
    ],
  },
  {
    version: 10,
    description: "memory_nodes retrieve index (last_accessed DESC)",
    statements: [
      "CREATE INDEX IF NOT EXISTS idx_memory_nodes_retrieve ON memory_nodes (motebit_id, tombstoned, last_accessed DESC)",
    ],
  },
  {
    version: 11,
    description: "gradient_snapshots.retrieval_quality",
    statements: [
      "ALTER TABLE gradient_snapshots ADD COLUMN retrieval_quality REAL NOT NULL DEFAULT 0",
    ],
  },
  {
    version: 12,
    description: "gradient_snapshots interaction/tool efficiency",
    statements: [
      "ALTER TABLE gradient_snapshots ADD COLUMN interaction_efficiency REAL NOT NULL DEFAULT 0",
      "ALTER TABLE gradient_snapshots ADD COLUMN tool_efficiency REAL NOT NULL DEFAULT 0",
    ],
  },
  {
    version: 13,
    description: "agent_trust table",
    statements: [
      `CREATE TABLE IF NOT EXISTS agent_trust (
        motebit_id TEXT NOT NULL,
        remote_motebit_id TEXT NOT NULL,
        trust_level TEXT NOT NULL DEFAULT 'unknown',
        public_key TEXT,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        interaction_count INTEGER NOT NULL DEFAULT 0,
        successful_tasks INTEGER NOT NULL DEFAULT 0,
        failed_tasks INTEGER NOT NULL DEFAULT 0,
        notes TEXT,
        PRIMARY KEY (motebit_id, remote_motebit_id)
      )`,
      "CREATE INDEX IF NOT EXISTS idx_agent_trust_motebit ON agent_trust (motebit_id)",
    ],
  },
  {
    version: 14,
    description: "gradient_snapshots.curiosity_pressure",
    statements: [
      "ALTER TABLE gradient_snapshots ADD COLUMN curiosity_pressure REAL NOT NULL DEFAULT 0",
    ],
  },
  {
    version: 15,
    description: "plan_steps capability + delegation + updated_at",
    statements: [
      "ALTER TABLE plan_steps ADD COLUMN required_capabilities TEXT DEFAULT NULL",
      "ALTER TABLE plan_steps ADD COLUMN delegation_task_id TEXT DEFAULT NULL",
      "ALTER TABLE plan_steps ADD COLUMN updated_at INTEGER DEFAULT 0",
      "UPDATE plan_steps SET updated_at = COALESCE(completed_at, started_at, (SELECT created_at FROM plans WHERE plans.plan_id = plan_steps.plan_id)) WHERE updated_at = 0",
      "CREATE INDEX IF NOT EXISTS idx_plan_steps_updated ON plan_steps(updated_at)",
    ],
  },
  {
    version: 16,
    description: "market tables: service_listings, budget_allocations, settlements, latency_stats",
    statements: [
      `CREATE TABLE IF NOT EXISTS service_listings (
        listing_id TEXT PRIMARY KEY,
        motebit_id TEXT NOT NULL,
        capabilities TEXT NOT NULL DEFAULT '[]',
        pricing TEXT NOT NULL DEFAULT '[]',
        sla_max_latency_ms INTEGER NOT NULL DEFAULT 5000,
        sla_availability REAL NOT NULL DEFAULT 0.99,
        description TEXT NOT NULL DEFAULT '',
        updated_at INTEGER NOT NULL DEFAULT 0
      )`,
      "CREATE INDEX IF NOT EXISTS idx_service_listings_motebit ON service_listings(motebit_id)",
      `CREATE TABLE IF NOT EXISTS budget_allocations (
        allocation_id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL,
        candidate_motebit_id TEXT NOT NULL,
        amount_locked REAL NOT NULL,
        currency TEXT NOT NULL DEFAULT 'USD',
        created_at INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'locked'
      )`,
      "CREATE INDEX IF NOT EXISTS idx_budget_allocations_goal ON budget_allocations(goal_id)",
      `CREATE TABLE IF NOT EXISTS settlements (
        settlement_id TEXT PRIMARY KEY,
        allocation_id TEXT NOT NULL,
        receipt_hash TEXT NOT NULL,
        ledger_hash TEXT,
        amount_settled REAL NOT NULL,
        platform_fee REAL NOT NULL DEFAULT 0,
        platform_fee_rate REAL NOT NULL DEFAULT 0.05,
        status TEXT NOT NULL,
        settled_at INTEGER NOT NULL
      )`,
      "CREATE INDEX IF NOT EXISTS idx_settlements_allocation ON settlements(allocation_id)",
      `CREATE TABLE IF NOT EXISTS latency_stats (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        motebit_id TEXT NOT NULL,
        remote_motebit_id TEXT NOT NULL,
        latency_ms REAL NOT NULL,
        recorded_at INTEGER NOT NULL
      )`,
      "CREATE INDEX IF NOT EXISTS idx_latency_stats_pair ON latency_stats(motebit_id, remote_motebit_id)",
    ],
  },
  {
    version: 17,
    description: "collaborative plan fields",
    statements: [
      "ALTER TABLE plan_steps ADD COLUMN assigned_motebit_id TEXT DEFAULT NULL",
      "ALTER TABLE plans ADD COLUMN proposal_id TEXT DEFAULT NULL",
      "ALTER TABLE plans ADD COLUMN collaborative INTEGER DEFAULT 0",
    ],
  },
  {
    version: 18,
    description: "issued_credentials + approvals + tool_audit",
    statements: [
      `CREATE TABLE IF NOT EXISTS issued_credentials (
        credential_id TEXT PRIMARY KEY,
        subject_motebit_id TEXT NOT NULL,
        issuer_did TEXT NOT NULL,
        credential_type TEXT NOT NULL,
        credential_json TEXT NOT NULL,
        issued_at INTEGER NOT NULL
      )`,
      "CREATE INDEX IF NOT EXISTS idx_credentials_subject ON issued_credentials(subject_motebit_id)",
      "CREATE INDEX IF NOT EXISTS idx_credentials_type ON issued_credentials(credential_type)",
      `CREATE TABLE IF NOT EXISTS approvals (
        approval_id TEXT PRIMARY KEY,
        required INTEGER NOT NULL DEFAULT 1,
        approvers TEXT NOT NULL DEFAULT '[]',
        collected TEXT NOT NULL DEFAULT '[]'
      )`,
      `CREATE TABLE IF NOT EXISTS tool_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        turn_id TEXT NOT NULL,
        run_id TEXT,
        call_id TEXT NOT NULL,
        tool TEXT NOT NULL,
        args TEXT NOT NULL,
        decision TEXT NOT NULL,
        result TEXT,
        injection TEXT,
        cost_units REAL,
        timestamp INTEGER NOT NULL
      )`,
      "CREATE INDEX IF NOT EXISTS idx_tool_audit_turn ON tool_audit(turn_id)",
      "CREATE INDEX IF NOT EXISTS idx_tool_audit_run ON tool_audit(run_id)",
      "CREATE INDEX IF NOT EXISTS idx_tool_audit_ts ON tool_audit(timestamp)",
    ],
  },
  {
    version: 19,
    description: "conversation_messages.sensitivity + tool_audit.sensitivity",
    statements: [
      // Phase 5-ship — registers conversations + tool-audit under the
      // `consolidation_flush` retention shape per
      // docs/doctrine/retention-policy.md. Pre-phase-5 rows leave
      // sensitivity NULL and the flush phase lazy-classifies on read
      // per decision 6b. Sibling entries land in persistence (v34) and
      // desktop (v1) the same release. Note the table-name divergence:
      // mobile uses `tool_audit`, persistence/desktop use
      // `tool_audit_log` — the column is the same.
      "ALTER TABLE conversation_messages ADD COLUMN sensitivity TEXT",
      "ALTER TABLE tool_audit ADD COLUMN sensitivity TEXT",
    ],
  },
  {
    version: 20,
    description: "skills table — installed procedural-knowledge bundles",
    statements: [
      // SkillStorageAdapter contract from `@motebit/skills/storage`.
      // Mirrors the IDB row shape on web (`packages/browser-persistence/
      // src/idb-skills.ts`) — single table keyed by `name`, JSON-encoded
      // index/manifest/envelope/files columns, raw BLOB for the SKILL.md
      // body. Insertion ordering preserved via inserted_at for list()
      // stability. No sibling table needed in persistence registry —
      // desktop persists skills to `~/.motebit/skills/` on disk via the
      // Node-fs adapter (different storage namespace, same wire shape).
      `CREATE TABLE IF NOT EXISTS skills (
        name TEXT PRIMARY KEY,
        inserted_at INTEGER NOT NULL,
        index_json TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        envelope_json TEXT NOT NULL,
        body BLOB NOT NULL,
        files_json TEXT NOT NULL
      )`,
      "CREATE INDEX IF NOT EXISTS idx_skills_inserted ON skills (inserted_at)",
    ],
  },
  {
    version: 21,
    description: "skill_audit table — durable trail for SkillAuditEvent",
    statements: [
      // Audit events emitted by `@motebit/skills`'s SkillRegistry
      // (skill_trust_grant / skill_trust_revoke / skill_remove) and
      // by `@motebit/panels`'s RegistryBackedSkillsPanelAdapter
      // (skill_consent_granted on sensitive-tier installs). Sibling
      // of the IDB `skill_audit` store on web — same append-only
      // shape. The full event JSON is stored verbatim in `event_json`
      // so future variants of the discriminated union don't require
      // a column-add migration; the surface-level fields surface
      // (skill_name, type, sensitivity) lift out of the JSON for
      // index efficiency on common queries.
      `CREATE TABLE IF NOT EXISTS skill_audit (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        skill_name TEXT NOT NULL,
        skill_version TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        sensitivity TEXT,
        surface TEXT,
        at TEXT NOT NULL,
        event_json TEXT NOT NULL
      )`,
      "CREATE INDEX IF NOT EXISTS idx_skill_audit_skill ON skill_audit (skill_name, at)",
      "CREATE INDEX IF NOT EXISTS idx_skill_audit_type ON skill_audit (type, at)",
    ],
  },
  {
    version: 22,
    description:
      "goals.budget_tokens + goal_outcomes.tokens_used — runtime-register budget envelope",
    statements: [
      // v1 axis of the goal's bounded-commitment envelope per
      // docs/doctrine/panel-temporal-registers.md §"Bounded commitment
      // is multi-dimensional." Sibling entries: web's localStorage
      // adapter rolls up `spent_tokens` on the goal record directly;
      // desktop's tauri-migrations v2 lands the same columns;
      // persistence has them from #36 (already shipped). The
      // tokens_used column on goal_outcomes was already added to the
      // cli scheduler via persistence migration #11 — mobile mirrors
      // here so the rollup query is shape-aligned across surfaces.
      "ALTER TABLE goals ADD COLUMN budget_tokens INTEGER",
      "ALTER TABLE goal_outcomes ADD COLUMN tokens_used INTEGER",
    ],
  },
  {
    version: 23,
    description: "goal_outcomes.response_full — preserve the artifact bytes per goal fire",
    statements: [
      // Per `docs/doctrine/goal-results.md` §"The three categories":
      // every goal fire produces a **commitment** (the goal record), a
      // **receipt** (signed audit row), and an **artifact** (the
      // content motebit actually produced). Pre-Phase-3, the artifact
      // was stored only as a 500-char `summary` on the outcome row;
      // the full text was generated, surfaced through the slab's
      // `restItem` (motebit-runtime.ts:1908), and then lost from
      // durable storage. The `response_full` column closes that gap:
      // the artifact bytes are now preserved alongside the receipt,
      // available to (1) the longer card-detail preview the panels
      // controller projects via `ScheduledGoal.last_response_full`,
      // (2) the cross-device sync surface, and (3) the
      // `ContentArtifactManifest` signing path (Phase-3 sibling
      // commit). NULL on pre-v23 rows — the runner's clear-on-error
      // semantic treats absence the same as a failed fire's null
      // summary. Sibling entries: desktop's tauri-migrations v3 lands
      // the same column shape; persistence (cli) inherits via its
      // own migration ladder when the cli scheduler grows full-text
      // preservation.
      "ALTER TABLE goal_outcomes ADD COLUMN response_full TEXT",
    ],
  },
  {
    version: 24,
    description: "goal_outcomes.signed_manifest — persisted ContentArtifactManifest per goal fire",
    statements: [
      // Closes the Phase-3 deferral named in
      // docs/doctrine/goal-results.md §"Deferred from Phase 3" for
      // the mobile surface: mobile's scheduler now wraps every
      // successful fire's `response_full` as a signed
      // `ContentArtifactManifest` (suite-dispatched via
      // `@motebit/crypto`, currently `motebit-jcs-ed25519-hex-v1`).
      // The manifest JSON lands here alongside the artifact bytes so
      // the goal card's receipt-summary row can render the "signed"
      // indicator on the same wire shape as web + desktop. NULL when
      // identity wasn't loaded at fire-time / content was empty /
      // signer threw (calm-software degradation; no placeholder
      // signatures). The expo-sqlite SELECT in `loadLatestOutcomes`
      // / `loadLatestOutcome` reads `signed_manifest` alongside the
      // other latest-outcome columns and projects
      // `last_manifest_signed = (signed_manifest != null)` so the
      // panels runner's `ScheduledGoal.last_manifest_signed` field
      // mirrors web + desktop. Sibling entry: desktop's
      // tauri-migrations v4 lands the same column.
      "ALTER TABLE goal_outcomes ADD COLUMN signed_manifest TEXT",
    ],
  },
  {
    version: 25,
    description:
      "settlements.settlement_mode — lane discriminant (relay-custody vs p2p) on signed receipts",
    statements: [
      // Sibling of persistence v37 + desktop v5. Closes the wire-format
      // change in `@motebit/protocol::SettlementRecord` across the
      // mobile expo-sqlite store. Pre-v25 rows default to "relay" via
      // the rowToSettlement COALESCE; new writes set the lane
      // explicitly. Doctrine: docs/doctrine/settlement-rails.md §
      // "Lanes for external readers". Treasury reconciliation is NOT a
      // settlement and never carries this field.
      "ALTER TABLE settlements ADD COLUMN settlement_mode TEXT DEFAULT 'relay'",
    ],
  },
  {
    version: 26,
    description: "settlements.motebit_id — the payee named in the signed settlement receipt",
    statements: [
      // Sibling of persistence v38 + desktop v6. `@motebit/protocol::SettlementRecord`
      // gained a required `motebit_id` (payee) so a settlement receipt names who was
      // paid in its signed body, not only the relay-internal allocation_id. Nullable
      // for backward-compat reads: rowToSettlement surfaces legacy rows as "" so
      // wire-schema validation rejects them — the intended fail-closed signal. New
      // writes persist the payee explicitly.
      "ALTER TABLE settlements ADD COLUMN motebit_id TEXT",
    ],
  },
  {
    version: 27,
    description: "memory_nodes.source + source_turn_id — memory provenance",
    statements: [
      // Sibling of persistence v40 + desktop v7 — MemorySource provenance
      // (docs/doctrine/memory-provenance.md). Without these columns the
      // mobile adapter silently drops every memory's source, rendering all
      // of them [from:unknown] and making the prompt's provenance clause
      // treat the user's own statements as unverified. Additive nullable;
      // rowToNode maps through isMemorySource (never fabricates).
      "ALTER TABLE memory_nodes ADD COLUMN source TEXT",
      "ALTER TABLE memory_nodes ADD COLUMN source_turn_id TEXT",
    ],
  },
  {
    version: 28,
    description: "sync_seq_cursors — the event-sync pull cursor (relay ingest sequence)",
    statements: [
      // Sibling of persistence v50 + desktop v8 (#868). The pull cursor is
      // the relay's ingest sequence, never this device's clock; kept beside
      // the events it describes. A missing row is seq 0 (re-pull, deduped
      // by event_id).
      `CREATE TABLE IF NOT EXISTS sync_seq_cursors (
        cursor_key TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      // Pulled events the stream moved past without applying (undecryptable:
      // key rotated away, corrupt ciphertext) — recorded, never silent.
      `CREATE TABLE IF NOT EXISTS sync_skipped_events (
        cursor_key TEXT NOT NULL,
        event_id TEXT NOT NULL,
        seq INTEGER,
        reason TEXT NOT NULL,
        detail TEXT,
        recorded_at INTEGER NOT NULL,
        PRIMARY KEY (cursor_key, event_id)
      )`,
      // Bounded: the newest 1000 rows per cursor_key are kept (pruned in the
      // write that adds one); this keeps the count of every skip.
      `CREATE TABLE IF NOT EXISTS sync_skipped_totals (
        cursor_key TEXT PRIMARY KEY,
        total INTEGER NOT NULL
      )`,
    ],
  },
  {
    version: 29,
    description: "plans.sensitivity — the tier a plan's derived content was produced at",
    statements: [
      // Sibling of persistence v51 + desktop v9. Executing or resuming a
      // plan sends its steps' content, so it is a send at the plan's tier
      // (ai-core interior-egress.ts). NULL is a legacy plan, held at secret.
      "ALTER TABLE plans ADD COLUMN sensitivity TEXT DEFAULT NULL",
    ],
  },
  {
    version: 30,
    description:
      "goals.sensitivity + goal_outcomes.sensitivity — the tier goal text and run outcomes were produced at",
    statements: [
      // Sibling of persistence v52 + desktop v10. A scheduled run's prompt
      // carries the goal's text and earlier runs' outcomes; each enters a
      // run only at a send tier that permits its stamp (runtime goal-run.ts).
      // NULL is a legacy row (outcome / sub-goal: secret; top-level goal:
      // personal).
      "ALTER TABLE goals ADD COLUMN sensitivity TEXT DEFAULT NULL",
      "ALTER TABLE goal_outcomes ADD COLUMN sensitivity TEXT DEFAULT NULL",
    ],
  },
  {
    version: 31,
    description:
      "plan_step_relays — the relay a delegated plan step was first submitted to (pin key + pinned public key)",
    statements: [
      // Sibling of persistence v55 + browser-persistence IDB v10 (design
      // runtime-relay-binding 4b §3.3). Written by the plan engine with a
      // step's first submission; a held step is resubmitted or polled only
      // through an adapter of the same relay, and a step with no row is held
      // and keeps blocking its goal. Insert-if-absent. Local, never synced.
      `CREATE TABLE IF NOT EXISTS plan_step_relays (
        step_id TEXT PRIMARY KEY,
        pin_key TEXT NOT NULL,
        public_key TEXT,
        recorded_at INTEGER NOT NULL
      )`,
    ],
  },
  {
    version: 32,
    description:
      "deleted_memory_nodes — the tombstone set of deleted memory nodes, keyed (motebit_id, node_id)",
    statements: [
      // Sibling of persistence v56 + desktop v11 + IDB v11 (@motebit/event-log
      // deleted-memory.ts). Written by ExpoSqliteEventStore.redactMemoryContent,
      // never removed by compaction; the event INSERT looks a carried node up
      // here inside the same statement and stores the event redacted.
      DELETED_MEMORY_NODES_DDL,
    ],
  },
];
