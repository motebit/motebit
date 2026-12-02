/**
 * Migration module — agent migration between relays.
 *
 * Implements motebit/migration@1.0:
 *   POST /api/v1/agents/:motebitId/migrate         — initiate migration, issue MigrationToken (§4)
 *   GET  /api/v1/agents/:motebitId/migration/attestation — departure attestation (§5)
 *   GET  /api/v1/agents/:motebitId/migration/export — credential bundle export (§6)
 *   POST /api/v1/agents/accept-migration            — validate MigrationPresentation at destination (§8)
 */
import type { Context, Hono } from "hono";
import type { AuthEvent } from "./auth-events.js";
import {
  bindBySignature,
  bindCaller,
  unwrapBound,
  type BoundIdentity,
} from "./identity-binding.js";
import { HTTPException } from "hono/http-exception";
import { sign, canonicalJson, hexToBytes } from "@motebit/encryption";
import {
  verifyBalanceWaiver,
  verifyMigrationToken,
  verifyDepartureAttestation,
  verifyRelayMetadata,
  verifyCredentialBundle,
  verifyMigratingKeyBinding,
  toBase64Url,
} from "@motebit/crypto";
import type { MotebitIdentityFile } from "@motebit/crypto";
import type {
  MigrationToken,
  DepartureAttestation,
  CredentialBundle,
  MigrationState,
  BalanceWaiver,
  RelayMetadata,
} from "@motebit/protocol";
import type { DatabaseDriver } from "@motebit/persistence";
import type { RelayIdentity, FederationConfig } from "./federation.js";
import { createLogger } from "./logger.js";
import { getCredentialAnchorProof } from "./credential-anchoring.js";
import { sqliteAccountStoreFor } from "./account-store-sqlite.js";
import {
  MigrationRequestSchema,
  MigrationTokenSchema,
  DepartureAttestationSchema,
  CredentialBundleSchema,
  BalanceWaiverSchema,
} from "@motebit/wire-schemas";
import { admitKey, recordIdentityKey, verificationKeyFor } from "./identity-keys.js";
import { liftRevocation } from "./identity-revocation.js";
import { requireIdentityClassFor } from "./key-class.js";
import { refuseInvalidIds } from "./id-bounds.js";
import type { CloseIdentityConnections, ReconcileKeyConnections } from "./connection-ports.js";
import {
  countBoundCredentialsForSubject,
  countCredentialEvidenceForSubject,
  readVerifiedCredentialsForExport,
} from "./credential-store.js";

const logger = createLogger({ service: "relay", module: "migration" });

// === Constants (§4.4, §5.4 Convention) ===

/**
 * P0 CONTAINMENT GATE (2026-10-12) — `POST /api/v1/agents/accept-migration`
 * is OFF. On main it permits identity takeover: a retired genesis key is
 * re-accepted after a rotation, and `verifyMigratingKeyBinding` trusts a
 * guardian named inside the PRESENTED identity file, so anyone can forge a
 * "recovery" chain genesis → X holding no secret of the identity — reachable
 * with any device token (register-self is free) and an attacker-run source
 * relay (TOFU). The handler then overwrites `agent_registry` + the
 * `identity_keys` holder, lifts the identity's revocation and reconciles its
 * sockets. Production had accepted zero migrations, so refusing arrivals costs
 * ~nothing legitimate. Only this route is gated; token issue, attestation,
 * export, depart and cancel are unchanged.
 *
 * RE-ENABLE CONDITION: the permanent fix (key currency + guardian provenance
 * on arrival) has merged AND passed a cold adversarial review. Flip this to
 * `true` in that PR and delete `__tests__/accept-migration-arrivals-disabled.test.ts`
 * (whose cases become that fix's refusal tests). Typed `boolean` so the
 * guarded code stays type-checked and lint sees no constant condition.
 */
const MIGRATION_ARRIVALS_ENABLED: boolean = false;
const MIGRATION_ARRIVALS_DISABLED_MESSAGE =
  "Migration arrivals are temporarily disabled on this relay";

/** Default migration token expiry: 72 hours. */
const DEFAULT_TOKEN_EXPIRY_MS = 72 * 60 * 60 * 1000;

// === Database ===

export function createMigrationTables(db: DatabaseDriver): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_migrations (
      token_id          TEXT PRIMARY KEY,
      motebit_id        TEXT NOT NULL,
      state             TEXT NOT NULL DEFAULT 'initiated',
      destination_relay TEXT,
      reason            TEXT,
      issued_at         INTEGER NOT NULL,
      expires_at        INTEGER NOT NULL,
      token_signature   TEXT NOT NULL,
      departed_at       INTEGER,
      cancelled_at      INTEGER,
      created_at        INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
    );
    CREATE INDEX IF NOT EXISTS idx_migrations_motebit
      ON relay_migrations(motebit_id) WHERE state NOT IN ('departed', 'cancelled');
  `);
  // Add balance_waiver_json on existing deployments. Auditor-verifiable
  // record of the §7.2 departure authorization: stores the canonical JSON
  // of the BalanceWaiver as received. An auditor re-canonicalizes, looks
  // up the agent's public key, and re-runs `verifyBalanceWaiver` to
  // confirm the departure was properly authorized — no relay trust.
  try {
    db.exec("ALTER TABLE relay_migrations ADD COLUMN balance_waiver_json TEXT");
  } catch {
    // Column already exists — expected on subsequent boots
  }

  // Track accepted migration presentations at destination (replay prevention §10)
  db.exec(`
    CREATE TABLE IF NOT EXISTS relay_accepted_migrations (
      token_id    TEXT PRIMARY KEY,
      motebit_id  TEXT NOT NULL,
      source_relay_id TEXT NOT NULL,
      accepted_at INTEGER NOT NULL
    );
  `);
}

// === Helpers ===

function generateTokenId(): string {
  // UUID v7 approximation: timestamp-based with random suffix
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 10);
  return `mig-${ts}-${rand}`;
}

function getActiveMigration(
  db: DatabaseDriver,
  motebitId: string,
): { token_id: string; state: MigrationState; expires_at: number } | undefined {
  return db
    .prepare(
      "SELECT token_id, state, expires_at FROM relay_migrations WHERE motebit_id = ? AND state NOT IN ('departed', 'cancelled') AND expires_at > ? LIMIT 1",
    )
    .get(motebitId, Date.now()) as
    { token_id: string; state: MigrationState; expires_at: number } | undefined;
}

/**
 * Advance an identity's migration. `owner` is a `BoundIdentity` (#846): the
 * route proved the request is the identity's own — its signed
 * MigrationRequest (`/migrate`) or its own token / the operator (every other
 * migration route) — and the row must be that identity's.
 */
/** @internal exported for its owner-scoping unit test. */
export function updateMigrationState(
  db: DatabaseDriver,
  owner: BoundIdentity,
  tokenId: string,
  state: MigrationState,
): void {
  const id = unwrapBound(owner);
  const extras: Record<string, unknown> = {};
  if (state === "departed") extras.departed_at = Date.now();
  if (state === "cancelled") extras.cancelled_at = Date.now();

  if (Object.keys(extras).length > 0) {
    const setClauses = [`state = ?`, ...Object.keys(extras).map((k) => `${k} = ?`)];
    db.prepare(
      `UPDATE relay_migrations SET ${setClauses.join(", ")} WHERE token_id = ? AND motebit_id = ?`,
    ).run(state, ...Object.values(extras), tokenId, id);
  } else {
    db.prepare("UPDATE relay_migrations SET state = ? WHERE token_id = ? AND motebit_id = ?").run(
      state,
      tokenId,
      id,
    );
  }
}

/**
 * Commit a departure (§7.3) as ONE transaction: the balance-waiver debit,
 * the waiver record, the `departed` transition and the agent revoke land
 * together or not at all — never a debit with no departure (whose retry would
 * then depart with no waiver on record), never a departure that kept a
 * balance. The balance is re-read HERE: the route's read precedes the
 * signature verification's await, so a credit or debit landing in between is
 * decided against the waiver inside the transaction, not against a stale
 * number. `waiver` is the verified BalanceWaiver (its covered amount and
 * canonical JSON), or null when the route saw a zero balance.
 */
/** @internal exported for the ledger-atomicity harness. */
export function commitDeparture(
  db: DatabaseDriver,
  owner: BoundIdentity,
  args: {
    tokenId: string;
    expectedBalance: number;
    waiver: { waivedAmount: number; json: string } | null;
  },
): void {
  const motebitId = unwrapBound(owner);
  const { tokenId, waiver } = args;
  db.transaction(() => {
    const row = db
      .prepare("SELECT balance FROM relay_accounts WHERE motebit_id = ?")
      .get(motebitId) as { balance: number } | undefined;
    const balance = row?.balance ?? 0;
    if (balance !== args.expectedBalance) {
      throw new HTTPException(409, {
        message: "Balance changed during depart; re-check balance and retry",
      });
    }
    if (balance > 0) {
      if (waiver === null || waiver.waivedAmount < balance) {
        throw new HTTPException(409, {
          message: "Balance changed during depart; re-check balance and retry",
        });
      }
      // Debit the account to zero under the "waiver" transaction type.
      // The waiver amount may exceed the current balance (the agent
      // committed to forfeiting "at least" `waived_amount`) — we debit
      // only what's on the books. Audit trail cites the migration token.
      const debitResult = sqliteAccountStoreFor(db).debit(
        motebitId,
        balance,
        "waiver",
        tokenId,
        `migration waiver: ${tokenId}`,
      );
      if (debitResult === null) {
        throw new HTTPException(409, {
          message: "Balance changed during depart; re-check balance and retry",
        });
      }
      db.prepare(
        "UPDATE relay_migrations SET balance_waiver_json = ? WHERE token_id = ? AND motebit_id = ?",
      ).run(waiver.json, tokenId, motebitId);
    }
    // The `departed` transition, scoped to the bound identity (the shape of
    // `updateMigrationState`, inline: the owner is read only through
    // `unwrapBound`, never forwarded).
    db.prepare(
      "UPDATE relay_migrations SET state = 'departed', departed_at = ? WHERE token_id = ? AND motebit_id = ?",
    ).run(Date.now(), tokenId, motebitId);

    // Mark agent as inactive on this relay — and off the shelf, in the same
    // statement (registry-delist.ts). The row stays: the identity now lives
    // elsewhere, but its history here is still verifiable.
    db.prepare(
      "UPDATE agent_registry SET revoked = 1, delisted_at = COALESCE(delisted_at, ?), endpoint_url = '', capabilities = '[]' WHERE motebit_id = ?",
    ).run(Date.now(), motebitId);
  });
}

// === Migration Deps ===

export interface MigrationDeps {
  db: DatabaseDriver;
  app: Hono;
  relayIdentity: RelayIdentity;
  federationConfig?: FederationConfig;
  /**
   * Arrival can overwrite a returning identity's registry and holder key, so
   * a socket the registry fallback admitted under the previous key would no
   * longer be admitted; it is closed after the writes (#776). Required: an
   * optional port is an arrival that silently ends nothing.
   */
  reconcileKeyConnections: ReconcileKeyConnections;
  /**
   * Departure revokes the identity here, so every socket an identity
   * credential admitted is closed after the write (#776). Required.
   */
  closeIdentityConnections: CloseIdentityConnections;
  /**
   * Relay rule 6: a migration route refused because the caller is not the
   * identity (#846) is recorded, naming the presenter. Required.
   */
  recordAuthEvent: (event: AuthEvent) => void;
}

// === Route Registration ===

export function registerMigrationRoutes(deps: MigrationDeps): void {
  const {
    db,
    app,
    relayIdentity,
    federationConfig,
    reconcileKeyConnections,
    closeIdentityConnections,
    recordAuthEvent,
  } = deps;

  /**
   * Every per-identity migration route after `/migrate` acts for the path
   * identity only (spec/migration-v1.md §3.2: the AGENT cancels, departs,
   * exports). The agent-route middleware verifies the token and sets its
   * `mid`, but never compares it to the path — so any identity's
   * `admin:query` token cancelled B's migration, exported B's credentials and
   * attestation, and departed B (revoking B here and closing B's sockets).
   */
  const bindMigrationCaller = (c: Context, motebitId: string, route: string): BoundIdentity =>
    bindCaller(c, motebitId, {
      recordAuthEvent,
      reason: `migration:${route}`,
      audience: "admin:query",
    });

  // ── POST /api/v1/agents/:motebitId/migrate (§4) ──
  // Initiate migration. Issues a MigrationToken.
  /** @spec motebit/migration@1.0 */
  app.post("/api/v1/agents/:motebitId/migrate", async (c) => {
    const motebitId = c.req.param("motebitId");

    // §4.1 — the agent's SIGNED MigrationRequest is the authorization. This route
    // is not behind the bearer-auth middleware (it predates it in registration
    // order); the request signature, verified against the agent's registered key,
    // is what proves the agent itself is initiating its own departure. Without
    // this, an unauthenticated caller could mint a departure token for ANY agent
    // — which cancels their active migration (griefing) and opens the
    // attestation/export chain that leaks the agent's balance + credentials.
    // Validate shape, then verify the signature, fail-closed.
    const parsed = MigrationRequestSchema.safeParse(await c.req.json());
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    const request = parsed.data;
    if (request.motebit_id !== motebitId) {
      throw new HTTPException(400, { message: "MigrationRequest motebit_id does not match path" });
    }

    // Verify agent exists and is not revoked
    const agent = db
      .prepare("SELECT motebit_id, public_key, revoked FROM agent_registry WHERE motebit_id = ?")
      .get(motebitId) as { motebit_id: string; public_key: string; revoked: number } | undefined;

    if (!agent) throw new HTTPException(404, { message: "Agent not found" });
    if (agent.revoked) throw new HTTPException(403, { message: "Agent is revoked" });

    // The request must carry the agent's own signature over its registered key
    // (§4.1). No registered key ⇒ cannot authorize departure ⇒ reject.
    // Holder, else main's registry read (§5f verification reader).
    const departingKey = verificationKeyFor(db, motebitId, agent.public_key);
    // The request's own signature, verified under the identity's key inside
    // the binder, is what binds this door to the identity (§4.1).
    const owner = await bindBySignature(request, departingKey);
    if (owner === null) {
      throw new HTTPException(401, { message: "MigrationRequest signature invalid" });
    }

    // Check no active migration in progress (§4.4: one active token per agent)
    const existing = getActiveMigration(db, motebitId);
    if (existing) {
      // Replace previous token (§4.4 convention)
      updateMigrationState(db, owner, existing.token_id, "cancelled");
    }

    // Issue MigrationToken (§4.2)
    const tokenId = generateTokenId();
    const issuedAt = Date.now();
    const expiresAt = issuedAt + DEFAULT_TOKEN_EXPIRY_MS;

    const tokenPayload: Omit<MigrationToken, "signature"> = {
      token_id: tokenId,
      motebit_id: motebitId,
      source_relay_id: relayIdentity.relayMotebitId,
      source_relay_url: federationConfig?.endpointUrl ?? "",
      issued_at: issuedAt,
      expires_at: expiresAt,
      // Cryptosuite discriminator stamped into the signed body —
      // matches the migration suite assignment in @motebit/protocol.
      suite: "motebit-jcs-ed25519-b64-v1",
    };

    const canonical = canonicalJson(tokenPayload);
    const sig = await sign(new TextEncoder().encode(canonical), relayIdentity.privateKey);
    // base64url to match the declared suite (motebit-jcs-ed25519-b64-v1), the
    // published JSON Schema, and verifyMigrationToken. (Was hex — see the
    // suite/encoding-mismatch fix.)
    const signature = toBase64Url(sig);

    const token: MigrationToken = { ...tokenPayload, signature };

    // Store in DB
    db.prepare(
      "INSERT INTO relay_migrations (token_id, motebit_id, state, destination_relay, reason, issued_at, expires_at, token_signature) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      tokenId,
      motebitId,
      "initiated",
      request.destination_relay ?? null,
      request.reason ?? null,
      issuedAt,
      expiresAt,
      signature,
    );

    logger.info("migration.token_issued", { motebitId, tokenId, expiresAt });

    return c.json({ ok: true, migration_token: token });
  });

  // ── GET /api/v1/agents/:motebitId/migration/attestation (§5) ──
  // Generate signed DepartureAttestation from existing trust records.
  /** @spec motebit/migration@1.0 */
  app.get("/api/v1/agents/:motebitId/migration/attestation", async (c) => {
    const motebitId = c.req.param("motebitId");
    const owner = bindMigrationCaller(c, motebitId, "attestation");

    // Verify active migration token
    const migration = getActiveMigration(db, motebitId);
    if (!migration) {
      throw new HTTPException(404, { message: "No active migration token" });
    }

    // Advance state
    updateMigrationState(db, owner, migration.token_id, "attesting");

    // Gather agent data
    const agent = db
      .prepare(
        "SELECT public_key, registered_at, last_heartbeat FROM agent_registry WHERE motebit_id = ?",
      )
      .get(motebitId) as
      { public_key: string; registered_at: number; last_heartbeat: number } | undefined;

    // Trust data — successful/failed tasks
    let taskStats: { successful: number; failed: number } | undefined;
    try {
      taskStats = db
        .prepare(
          "SELECT COUNT(CASE WHEN status = 'completed' THEN 1 END) as successful, COUNT(CASE WHEN status = 'failed' THEN 1 END) as failed FROM task_results WHERE worker_id = ?",
        )
        .get(motebitId) as { successful: number; failed: number } | undefined;
    } catch {
      /* table may not exist */
    }

    // Credential count
    let credCount: { cnt: number } | undefined;
    try {
      // The relay attests to credentials their named issuer signed, never to a
      // stored forgery (credential-store.ts).
      credCount = { cnt: countBoundCredentialsForSubject(db, motebitId) };
    } catch {
      /* table may not exist */
    }

    // Balance
    let balance: { balance: number } | undefined;
    try {
      balance = db
        .prepare("SELECT balance FROM virtual_accounts WHERE motebit_id = ?")
        .get(motebitId) as { balance: number } | undefined;
    } catch {
      /* table may not exist */
    }

    // Trust level
    let trustRecord: { trust_level: string } | undefined;
    try {
      trustRecord = db
        .prepare("SELECT trust_level FROM agent_trust WHERE motebit_id = ?")
        .get(motebitId) as { trust_level: string } | undefined;
    } catch {
      /* table may not exist */
    }

    const attestationId = `att-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const attestedAt = Date.now();

    const attestationPayload: Omit<DepartureAttestation, "signature"> = {
      attestation_id: attestationId,
      motebit_id: motebitId,
      source_relay_id: relayIdentity.relayMotebitId,
      source_relay_url: federationConfig?.endpointUrl ?? "",
      first_seen: agent?.registered_at ?? attestedAt,
      last_active: agent?.last_heartbeat ?? attestedAt,
      trust_level: trustRecord?.trust_level ?? "unknown",
      successful_tasks: taskStats?.successful ?? 0,
      failed_tasks: taskStats?.failed ?? 0,
      credentials_issued: credCount?.cnt ?? 0,
      balance_at_departure: balance?.balance ?? 0,
      attested_at: attestedAt,
      suite: "motebit-jcs-ed25519-b64-v1",
    };

    const canonical = canonicalJson(attestationPayload);
    const sig = await sign(new TextEncoder().encode(canonical), relayIdentity.privateKey);
    // base64url to match the declared suite + published schema + verifier.
    const signature = toBase64Url(sig);

    const attestation: DepartureAttestation = { ...attestationPayload, signature };

    logger.info("migration.attestation_issued", { motebitId, attestationId });
    return c.json({ ok: true, departure_attestation: attestation });
  });

  // ── GET /api/v1/agents/:motebitId/migration/export (§6) ──
  // Bundle all credentials + anchor proofs + key succession into CredentialBundle.
  /** @spec motebit/migration@1.0 */
  app.get("/api/v1/agents/:motebitId/migration/export", async (c) => {
    const motebitId = c.req.param("motebitId");
    const owner = bindMigrationCaller(c, motebitId, "export");

    // Verify active migration token
    const migration = getActiveMigration(db, motebitId);
    if (!migration) {
      throw new HTTPException(404, { message: "No active migration token" });
    }

    // Advance state
    updateMigrationState(db, owner, migration.token_id, "exporting");

    // The export carries credentials to another relay as credentials, so it
    // includes only those whose signature and issuer binding verify; expired
    // ones are kept (the agent's history, spec/migration-v1.md §6.2). The
    // destination verifies again. What was left out is
    // reported beside the bundle (`excluded_credentials`), never silently.
    const storedCount = countCredentialEvidenceForSubject(db, motebitId);
    const credentials = await readVerifiedCredentialsForExport(db, motebitId);

    const parsedCredentials = credentials.map(
      (row) => JSON.parse(row.credential_json) as Record<string, unknown>,
    );

    // Fetch anchor proofs for each credential that has one
    const anchorProofs: Record<string, unknown>[] = [];
    for (const cred of credentials) {
      try {
        const proof = await getCredentialAnchorProof(db, cred.credential_id);
        if (proof) {
          anchorProofs.push(proof as unknown as Record<string, unknown>);
        }
      } catch {
        // No anchor proof yet — that's fine
      }
    }

    // Key succession records
    const keySuccessions = db
      .prepare(
        "SELECT old_public_key, new_public_key, timestamp, reason, old_key_signature, new_key_signature, recovery, guardian_signature FROM relay_key_successions WHERE motebit_id = ? ORDER BY timestamp ASC",
      )
      .all(motebitId) as Record<string, unknown>[];

    // Build bundle (unsigned — agent signs on their end per §6.2).
    // Suite advertised; agent stamps the same value when signing.
    const bundle: Omit<CredentialBundle, "bundle_hash" | "signature"> = {
      motebit_id: motebitId,
      exported_at: Date.now(),
      credentials: parsedCredentials,
      anchor_proofs: anchorProofs,
      key_succession: keySuccessions,
      suite: "motebit-jcs-ed25519-b64-v1",
    };

    logger.info("migration.export_generated", {
      motebitId,
      credentialCount: parsedCredentials.length,
      anchorProofCount: anchorProofs.length,
      keySuccessionCount: keySuccessions.length,
    });

    return c.json({
      ok: true,
      credential_bundle: bundle,
      // Stored credentials not exported because they do not verify in full
      // (GHSA-7pgw-2976-r236). Outside the bundle, which the agent signs.
      excluded_credentials: storedCount - credentials.length,
    });
  });

  // ── POST /api/v1/agents/accept-migration (§8) ──
  // Validate MigrationPresentation at destination, onboard agent.
  /** @spec motebit/migration@1.0 */
  app.post("/api/v1/agents/accept-migration", async (c) => {
    // P0 CONTAINMENT — the first statement: every arrival is refused before
    // body parsing, any DB read or write, and any outbound fetch (the TOFU
    // tier dials `source_relay_url`, so this also closes that blind SSRF).
    if (!MIGRATION_ARRIVALS_ENABLED) {
      logger.warn("migration.accept.disabled");
      return c.json({ error: MIGRATION_ARRIVALS_DISABLED_MESSAGE }, 503);
    }
    const body = await c.req.json<{
      migration_token: MigrationToken;
      departure_attestation: DepartureAttestation;
      credential_bundle: CredentialBundle;
      // The agent's identity file (spec §3) — optional, carried only when the
      // agent has rotated its key, so the destination can bind the (non-genesis)
      // current key to the motebit_id via the succession chain (§8.2 step 6).
      // Verified fail-closed; no schema needed — verifyMigratingKeyBinding rejects
      // any malformed / non-sovereign-rooted chain.
      identity_file?: MotebitIdentityFile;
      motebit_id: string;
      public_key: string;
    }>();

    // The id arrival writes a registry row and a key record under (#814) —
    // refused before any network fetch or verification is spent on it.
    const overlong = refuseInvalidIds({ motebitId: body.motebit_id });
    if (overlong) {
      logger.warn(`migration.accept.refused_${overlong.code.toLowerCase()}`, {
        length: overlong.length,
      });
      throw new HTTPException(400, { message: overlong.error });
    }

    // Validate the three nested wire artifacts (MigrationToken,
    // DepartureAttestation, CredentialBundle) against their schemas
    // before any downstream use. Fail-closed on shape drift.
    const parsedToken = MigrationTokenSchema.safeParse(body.migration_token);
    if (!parsedToken.success) {
      return c.json({ error: parsedToken.error.flatten() }, 400);
    }
    const parsedAttestation = DepartureAttestationSchema.safeParse(body.departure_attestation);
    if (!parsedAttestation.success) {
      return c.json({ error: parsedAttestation.error.flatten() }, 400);
    }
    const parsedBundle = CredentialBundleSchema.safeParse(body.credential_bundle);
    if (!parsedBundle.success) {
      return c.json({ error: parsedBundle.error.flatten() }, 400);
    }

    const { migration_token, departure_attestation, credential_bundle } = body;

    // Step 1: Validate migration token (§8.2 step 2)
    // - Check token hasn't expired
    if (migration_token.expires_at < Date.now()) {
      throw new HTTPException(400, { message: "Migration token has expired" });
    }
    // - Check motebit_id matches
    if (migration_token.motebit_id !== body.motebit_id) {
      throw new HTTPException(400, { message: "Token motebit_id does not match" });
    }

    // Step 2: Establish the source relay's signing key — FAIL-CLOSED.
    //
    // Two tiers. Tier 1 (strong): if the source relay is a known federation
    // peer, use its PINNED public key (established at the federation handshake),
    // never a fresh fetch — this is anti-MITM. Tier 2 (TOFU): otherwise fetch
    // the source's signed RelayMetadata and verify its self-signature against
    // its embedded key, confirming integrity (cross-checking that key against
    // the source's onchain-anchored transparency declaration is the deferred
    // next layer for full non-peer anti-MITM). If neither tier yields a key,
    // REJECT — never accept a migration whose source identity we cannot
    // establish. (Previously a failed well-known fetch SKIPPED verification and
    // accepted the migration — a fail-open hole this closes.)
    let sourcePk: Uint8Array | null = null;

    const pinnedPeer = db
      .prepare(
        "SELECT public_key FROM relay_peers WHERE peer_relay_id = ? AND state IN ('active', 'suspended')",
      )
      .get(migration_token.source_relay_id) as { public_key: string } | undefined;

    if (pinnedPeer) {
      sourcePk = hexToBytes(pinnedPeer.public_key);
    } else {
      try {
        const wellKnownResp = await fetch(
          `${migration_token.source_relay_url}/.well-known/motebit.json`,
          { signal: AbortSignal.timeout(10000) },
        );
        if (wellKnownResp.ok) {
          const metadata = (await wellKnownResp.json()) as RelayMetadata;
          if (
            metadata.relay_id === migration_token.source_relay_id &&
            (await verifyRelayMetadata(metadata, hexToBytes(metadata.public_key)))
          ) {
            sourcePk = hexToBytes(metadata.public_key);
          }
        }
      } catch {
        // Unreachable / malformed metadata — sourcePk stays null → rejected.
      }
    }

    if (!sourcePk) {
      throw new HTTPException(400, {
        message: "Cannot establish source relay identity — migration rejected",
      });
    }

    // Step 3: Verify token + attestation against the established key. Routed
    // through the portable verifiers (relay Rule 1 — no inline crypto plumbing);
    // they base64url-decode the signatures. Always runs — fail-closed.
    if (!(await verifyMigrationToken(migration_token, sourcePk))) {
      throw new HTTPException(400, { message: "Migration token signature invalid" });
    }
    if (!(await verifyDepartureAttestation(departure_attestation, sourcePk))) {
      throw new HTTPException(400, { message: "Departure attestation signature invalid" });
    }

    // Step 3b: Bind the presented key to the motebit_id, then verify the agent's
    // bundle signature (§8.2 steps 4 + 6). The token and attestation are
    // SOURCE-signed and commit to neither the agent's key nor the bundle — so
    // without this, a stolen MigrationToken (§13 "Token theft") would let a thief
    // onboard the victim's motebit_id under the THIEF's own key, hijacking the
    // identity. The defense is two cryptographic checks the destination runs
    // offline, trusting no one:
    //
    //   (i) the presented public_key is cryptographically bound to the
    //       motebit_id — the id IS the sovereign commitment to the key
    //       (deriveSovereignMotebitId), so a thief cannot substitute a key;
    //  (ii) the credential bundle is signed by that now-bound key (the agent
    //       signs the bundle, not the relay — §6).
    //
    // A required-but-unverified bundle signature is ceremony; this makes it real.
    if (credential_bundle.motebit_id !== body.motebit_id) {
      throw new HTTPException(400, { message: "Credential bundle motebit_id does not match" });
    }
    // (i) Key↔id binding (§8.2 step 6), offline + operator-free, fail-closed:
    // either the motebit_id is the sovereign commitment to the presented key
    // (never-rotated), or the agent's identity_file proves the presented key is
    // the current key in a sovereign-rooted succession chain (rotated key). A
    // thief who substituted a key satisfies neither.
    // The arriving key enters this relay: canonical, or exactly a key already
    // on file here (DA1/DB4). `hexToBytes` is lenient, so an alternate
    // spelling verifies the binding AND the bundle — it must be refused here
    // (design review round 1, F1: a respelled key locked the owner out).
    if (typeof body.public_key !== "string" || !admitKey(db, body.motebit_id, body.public_key)) {
      throw new HTTPException(400, {
        message: "public_key must be a 64-char LOWERCASE hex string",
      });
    }
    if (!(await verifyMigratingKeyBinding(body.motebit_id, body.public_key, body.identity_file))) {
      throw new HTTPException(400, {
        message: "Migrating identity is not bound to the presented key",
      });
    }
    // (ii) Bundle signature against the now-bound key.
    if (!(await verifyCredentialBundle(credential_bundle, hexToBytes(body.public_key)))) {
      throw new HTTPException(400, { message: "Credential bundle signature invalid" });
    }

    // Step 4: Check for replay (§10)
    const existing = db
      .prepare("SELECT token_id FROM relay_accepted_migrations WHERE token_id = ?")
      .get(migration_token.token_id) as { token_id: string } | undefined;
    if (existing) {
      throw new HTTPException(409, { message: "Migration token already accepted" });
    }

    // Step 5: Onboard the agent — register in agent_registry
    const now = Date.now();
    // The owner proved the key (step 3b — the sovereign binding, possibly
    // through a rotated chain this relay never saw): a `/revoke` record ends
    // here. No record is terminal (#794/#796 withdrawn): the key a `/revoke`
    // token verified under may be a first-come squat or a genesis key the owner
    // already rotated away from, so it cannot outrank this proof.
    liftRevocation(db, body.motebit_id);
    // An UPSERT, not INSERT OR REPLACE: REPLACE named eight columns and so
    // dropped `guardian_public_key`, `settlement_address`, `settlement_modes`,
    // `metadata` and `sweep_threshold` for a returning identity (#703 F2).
    // Everything not carried by the migration payload is kept, the same
    // COALESCE discipline as /agents/register; arrival re-shelves the row
    // (`revoked = 0`, `delisted_at = NULL`) because the identity has proven
    // its key binding above and now lives here.
    db.prepare(
      `INSERT INTO agent_registry
       (motebit_id, public_key, endpoint_url, capabilities, registered_at, last_heartbeat, expires_at, federation_visible)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(motebit_id) DO UPDATE SET
         public_key = excluded.public_key,
         endpoint_url = excluded.endpoint_url,
         capabilities = excluded.capabilities,
         last_heartbeat = excluded.last_heartbeat,
         expires_at = excluded.expires_at,
         federation_visible = excluded.federation_visible,
         revoked = 0,
         delisted_at = NULL`,
    ).run(
      body.motebit_id,
      body.public_key,
      "",
      JSON.stringify(credential_bundle.credentials.length > 0 ? [] : []),
      now,
      now,
      now + 365 * 24 * 60 * 60 * 1000,
      1,
    );
    // The migrating key was bound to the id above (step (i)); it is the
    // identity's key here now — record it in the one holder (#703 Inc 2).
    recordIdentityKey(db, {
      motebitId: body.motebit_id,
      publicKey: body.public_key,
      source: "migration",
      now,
    });

    // Record acceptance for replay prevention
    db.prepare(
      "INSERT INTO relay_accepted_migrations (token_id, motebit_id, source_relay_id, accepted_at) VALUES (?, ?, ?, ?)",
    ).run(migration_token.token_id, body.motebit_id, migration_token.source_relay_id, now);

    // The registry and holder key may have just moved (a returning identity
    // that rotated elsewhere): a socket the registry fallback admitted under
    // the previous key is no longer admitted, and is closed (#776). Resolved
    // per (did, key) — a device-row socket this write did not touch stays.
    reconcileKeyConnections(body.motebit_id);

    // Seed trust from departure attestation (§8.3)
    const attestedTrust = departure_attestation.trust_level;
    try {
      db.prepare(
        "INSERT OR REPLACE INTO agent_trust (motebit_id, trust_level, updated_at) VALUES (?, ?, ?)",
      ).run(body.motebit_id, attestedTrust, now);
    } catch {
      // agent_trust table may not exist in minimal setups
    }

    logger.info("migration.accepted", {
      motebitId: body.motebit_id,
      sourceRelay: migration_token.source_relay_id,
      tokenId: migration_token.token_id,
      attestedTrust,
      credentialCount: credential_bundle.credentials.length,
    });

    return c.json({
      ok: true,
      motebit_id: body.motebit_id,
      source_relay: migration_token.source_relay_id,
      trust_level: attestedTrust,
    });
  });

  // ── POST /api/v1/agents/:motebitId/migrate/cancel ──
  // Cancel an in-progress migration (§3.2: agents MAY cancel before departed).
  /** @spec motebit/migration@1.0 */
  app.post("/api/v1/agents/:motebitId/migrate/cancel", (c) => {
    const motebitId = c.req.param("motebitId");
    const owner = bindMigrationCaller(c, motebitId, "cancel");
    const migration = getActiveMigration(db, motebitId);
    if (!migration) {
      throw new HTTPException(404, { message: "No active migration" });
    }
    updateMigrationState(db, owner, migration.token_id, "cancelled");
    logger.info("migration.cancelled", { motebitId, tokenId: migration.token_id });
    return c.json({ ok: true, motebit_id: motebitId });
  });

  // ── POST /api/v1/agents/:motebitId/migrate/depart ──
  // Confirm departure — terminal state (§3.2). Accepts an optional
  // `balance_waiver` body per §7.2 + §7.3: the depart route will only
  // advance to `departed` when the virtual-account balance is zero OR
  // the agent presents a signed BalanceWaiver for at least the current
  // balance.
  /** @spec motebit/migration@1.0 */
  app.post("/api/v1/agents/:motebitId/migrate/depart", async (c) => {
    const motebitId = c.req.param("motebitId");
    const owner = bindMigrationCaller(c, motebitId, "depart");
    // Departure is terminal at this relay: an identity act (key-class.ts).
    requireIdentityClassFor(c, db, motebitId, recordAuthEvent);
    const migration = getActiveMigration(db, motebitId);
    if (!migration) {
      throw new HTTPException(404, { message: "No active migration" });
    }

    // Check no active tasks (§4.3)
    try {
      const activeTasks = db
        .prepare(
          "SELECT COUNT(*) as cnt FROM task_results WHERE (worker_id = ? OR submitted_by = ?) AND status IN ('pending', 'running')",
        )
        .get(motebitId, motebitId) as { cnt: number } | undefined;

      if (activeTasks && activeTasks.cnt > 0) {
        throw new HTTPException(409, {
          message: `Cannot depart: ${activeTasks.cnt} active task(s) must complete first`,
        });
      }
    } catch (err) {
      // task_results table may not exist yet — no active tasks in that case
      if (err instanceof HTTPException) throw err;
    }

    // Optional balance waiver in the request body. Empty / no-JSON body
    // is the zero-balance path; a present-but-malformed body is a 400.
    // The waiver parses through BalanceWaiverSchema so a shape-drifted
    // body fails-closed at the boundary rather than slipping through to
    // `verifyBalanceWaiver` as untyped input.
    let balanceWaiver: BalanceWaiver | undefined;
    const rawBody: unknown = await c.req.json().catch(() => null);
    const candidate = (rawBody as { balance_waiver?: unknown } | null)?.balance_waiver;
    if (candidate !== undefined) {
      const parsed = BalanceWaiverSchema.safeParse(candidate);
      if (!parsed.success) {
        throw new HTTPException(400, {
          message: `Invalid balance_waiver: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        });
      }
      balanceWaiver = parsed.data;
    }

    // Check balance settled (§7.3) — zero balance or valid BalanceWaiver.
    let currentBalance = 0;
    try {
      const row = db
        .prepare("SELECT balance FROM relay_accounts WHERE motebit_id = ?")
        .get(motebitId) as { balance: number } | undefined;
      currentBalance = row?.balance ?? 0;
    } catch {
      // relay_accounts not yet created — treat as zero balance
      currentBalance = 0;
    }

    let persistedWaiverJson: string | null = null;
    if (currentBalance > 0) {
      if (!balanceWaiver) {
        throw new HTTPException(409, {
          message:
            "Cannot depart: balance must be withdrawn or waived first (POST { balance_waiver } per spec/migration-v1.md §7.2)",
        });
      }
      if (balanceWaiver.motebit_id !== motebitId) {
        throw new HTTPException(400, {
          message: "Balance waiver motebit_id does not match path parameter",
        });
      }
      if (balanceWaiver.waived_amount < currentBalance) {
        throw new HTTPException(409, {
          message: `Balance waiver covers ${balanceWaiver.waived_amount} but current balance is ${currentBalance} — re-sign and retry`,
        });
      }

      // Resolve agent public key: agent_registry first (service agents),
      // then the device records (personal agents). Mirrors the pattern in
      // agents.ts verify-receipt.
      let pubKeyHex: string | undefined;
      const regRow = db
        .prepare("SELECT public_key FROM agent_registry WHERE motebit_id = ?")
        .get(motebitId) as { public_key: string } | undefined;
      // Holder, else main's registry read (§5f verification reader).
      const waiverKey = verificationKeyFor(db, motebitId, regRow?.public_key);
      if (waiverKey !== null) {
        pubKeyHex = waiverKey;
      } else {
        const device = db
          .prepare(
            "SELECT public_key FROM relay_devices WHERE motebit_id = ? AND public_key IS NOT NULL LIMIT 1",
          )
          .get(motebitId) as { public_key: string } | undefined;
        pubKeyHex = device?.public_key;
      }
      if (!pubKeyHex) {
        throw new HTTPException(400, {
          message: "No public key on file for this agent — cannot verify balance waiver",
        });
      }

      const waiverValid = await verifyBalanceWaiver(balanceWaiver, hexToBytes(pubKeyHex));
      if (!waiverValid) {
        throw new HTTPException(400, { message: "Balance waiver signature invalid" });
      }

      persistedWaiverJson = canonicalJson(balanceWaiver);
    }

    commitDeparture(db, owner, {
      tokenId: migration.token_id,
      expectedBalance: currentBalance,
      waiver:
        persistedWaiverJson !== null && balanceWaiver
          ? { waivedAmount: balanceWaiver.waived_amount, json: persistedWaiverJson }
          : null,
    });

    // The identity lives elsewhere now and this relay refuses its tokens
    // (`agent_revoked`): end every socket one already admitted (#776).
    closeIdentityConnections(motebitId);

    logger.info("migration.departed", {
      motebitId,
      tokenId: migration.token_id,
      waived: persistedWaiverJson !== null,
    });
    return c.json({ ok: true, motebit_id: motebitId, state: "departed" });
  });
}
