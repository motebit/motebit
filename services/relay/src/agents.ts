/**
 * Agent registration, discovery, capabilities, settlements, ledger, and verification routes.
 */

import type { Hono, Context } from "hono";
import { relayRouteAudience, type TokenAudience } from "@motebit/protocol";
import { HTTPException } from "hono/http-exception";
import { secretEquals } from "./secret-compare.js";
import { refusePublicDeviceRegistration } from "./device-registration-guard.js";
import { routeTableMatcher, type MasterTokenCarveOut } from "./middleware.js";
import type { MotebitDatabase, DatabaseDriver } from "@motebit/persistence";
import type { IdentityManager } from "@motebit/core-identity";
import type { EventStore } from "@motebit/event-log";
import { asMotebitId } from "@motebit/sdk";
import { checkOutboundUrl } from "@motebit/sdk";
import type { OutboundUrlOptions } from "@motebit/sdk";
import type { AgentTrustRecord, ExecutionReceipt, HardwareAttestationClaim } from "@motebit/sdk";
import { scoreAttestation } from "@motebit/market";
import type { ConnectedDevice } from "./index.js";
import type { PeerFetch, RelayIdentity } from "./federation.js";
import { defaultPeerFetch } from "./federation.js";
import { insertRevocationEvent, signDiscoverBody } from "./federation.js";
import {
  applySuccession,
  SuccessionRefused,
  type RetireKeyConnections,
} from "./succession-apply.js";
import type { CloseIdentityConnections } from "./connection-ports.js";
import type { TaskRouter } from "./task-routing.js";
import { evaluateSettlementEligibility } from "./task-routing.js";
import { REFERENCE_MIN_BONDED_SIGNAL_MICRO } from "./bond-store.js";
import { ON_SHELF, delistRegistration } from "./registry-delist.js";
import { hasRevocationRecord, liftRevocation } from "./identity-revocation.js";
import {
  GuardianNotProvenError,
  GuardianRecoverySuspendedError,
  GuardianUnprovableError,
} from "./errors.js";
import {
  GUARDIAN_RECOVERY_SUSPENDED_REASON,
  guardianRecoverySuspended,
} from "./guardian-recovery-containment.js";
import {
  admitKey,
  guardianEvidencePossible,
  guardianProvenance,
  holderKeyOf,
  isCanonicalKey,
  operatorServiceKeyWouldRecord,
  proveSovereignFirstKey,
  recordFirstIdentityKey,
  recordGuardianEvidence,
  recordIdentityGuardian,
  recordOperatorServiceKey,
  registryKeyOf,
  verificationKeyFor,
} from "./identity-keys.js";

/**
 * Fields the ORIGIN relay computes itself and MUST NOT accept from a federated
 * peer — a peer that forwards agents cannot mint these signals about them
 * (rule 6: the relay re-publishes only what it independently verifies). All
 * three are relay-computed against LOCAL stores and re-attached by their
 * enrichers: `bonded` from the RPC-verified bond rows (`enrichWithBondStatus`),
 * `hardware_attestation` from the local credential store
 * (`enrichWithHardwareAttestation`), `latency_stats` from `relay_latency_stats`
 * (`enrichWithLatencyStats`). A peer's claim about a remote agent's hardware
 * attestation or latency is not independently verifiable here and so is
 * laundering by the same threat model as a forged `bonded` — sibling-boundary
 * rule: the fix that stripped `bonded` applies identically to its siblings.
 * A remote agent the relay has no local projection for simply carries no
 * attested value (never the peer's word for it).
 */
const RELAY_ATTESTED_PEER_FIELDS = ["bonded", "hardware_attestation", "latency_stats"] as const;

/**
 * Upper sanity bound on a peer-asserted `hop_distance`. The mesh caps
 * traversal at `max_hops = 3`, so an honest `hop_count + 1` never exceeds 4;
 * 8 is generous headroom. A value outside `[1, MAX]` is protocol-invalid.
 */
const MAX_PEER_HOP_DISTANCE = 8;

/**
 * Sanitize an agent record received from a federated peer before it enters the
 * merge, or DROP it (`null`) if protocol-invalid. (1) Strip relay-attested
 * fields the peer cannot vouch for (the federation-laundering fix).
 * (2) Validate `hop_distance` is a safe integer in `[1, MAX_PEER_HOP_DISTANCE]`
 * — a genuine peer returns `hop_count + 1` in that range (federation.ts), so an
 * honest value passes through unchanged. A missing / non-integer / out-of-range
 * / non-number value is protocol-invalid and the record is DROPPED, NOT
 * normalized: normalizing a forgery to the minimum distance (1) would let it
 * outrank an honest distant record (distance 2/3) in the lowest-hop-wins merge
 * and thereby redirect that identity's settlement_address (the remote-vs-remote
 * manipulation). Dropping is fail-closed and cannot beat any honest record.
 *
 * KNOWN LIMITATION — NOT closed by this function, flagged for the specialist
 * review as potentially EXISTENTIAL, not ordinary hardening: a malicious DIRECT
 * peer can assert a VALID-but-lying low hop_distance (claim `1`) for a NON-local
 * identity that an honest peer serves further away, winning the merge with a
 * forged settlement_address. hop_distance is peer-asserted and unverifiable;
 * the real fix is binding settlement_address cryptographically to the agent's
 * succession key / signed manifest so a relay TRANSPORTS the address but never
 * CREATES its authority by returning JSON. This function closes the LOCAL
 * collision (local always wins) and the MALFORMED-hop vector; the crypto-
 * binding of settlement authority is deferred (docs/security/external-audit-scope.md).
 * (Also deferred: portable remote-bond EVIDENCE a receiver re-verifies — the
 * wire carries no bond evidence today, so dropping the boolean is
 * conservative-correct, not a regression.)
 */
export function sanitizePeerAgent(agent: Record<string, unknown>): Record<string, unknown> | null {
  const raw = agent.hop_distance;
  if (!(
    typeof raw === "number" &&
    Number.isSafeInteger(raw) &&
    raw >= 1 &&
    raw <= MAX_PEER_HOP_DISTANCE
  )) {
    return null; // protocol-invalid hop_distance — drop, never normalize
  }
  const clean: Record<string, unknown> = { ...agent };
  for (const f of RELAY_ATTESTED_PEER_FIELDS) delete clean[f];
  return clean;
}

/**
 * Admit a SANITIZED peer discover entry into the origin's merge, or DROP it
 * (`null`) — the settlement-authority half sanitizePeerAgent does not carry
 * (M1, docs/doctrine/settlement-authority-binding.md). A peer TRANSPORTS a
 * remote worker's address; it never asserts one for a worker it does not host.
 *
 *  - `source_relay` must be a non-empty string naming some relay other than
 *    THIS one (a peer cannot claim to speak for our own agents).
 *  - A direct answer (`hop_distance === 1`) must be hosted by the peer that
 *    returned it: an honest peer stamps its own relay id on its own agents
 *    (federation.ts), so any other host at distance 1 is a forgery.
 *  - An entry whose host is not a currently-active direct peer (multi-hop) is
 *    listed but carries NO pay-to destination: federated P2P is validated only
 *    against direct peers, and nothing here can bind a far host's address.
 *
 * The LOCAL-shadow rule (a peer entry under an id this relay hosts is dropped,
 * whatever the local result set held) is applied by the caller, which holds
 * the database (`locallyHostedIds`).
 */
export function admitPeerAgent(
  agent: Record<string, unknown>,
  returningPeerId: string,
  ownRelayId: string,
  activePeerIds: ReadonlySet<string>,
): Record<string, unknown> | null {
  const host = agent.source_relay;
  if (typeof host !== "string" || host === "" || host === ownRelayId) return null;
  if (agent.hop_distance === 1 && host !== returningPeerId) return null;
  // The host relay's key is the ORIGIN's attestation (attached from
  // relay_peers after the merge), never the peer's word.
  const admitted: Record<string, unknown> = { ...agent };
  delete admitted.source_relay_public_key;
  if (!activePeerIds.has(host)) delete admitted.settlement_address;
  return admitted;
}

/**
 * Ids among `ids` that THIS relay hosts — on the discovery shelf and not
 * revoked (`relay CLAUDE.md` rule 9's locality: on the shelf ⇒ local; a
 * delisted row may be a worker that moved to a peer, and a revoked one is never
 * local). A hosted worker's settlement address is the one IT wrote here, so no
 * peer may speak for it — even a sleeping one missing from the local results.
 */
export function locallyHostedIds(db: DatabaseDriver, ids: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    if (chunk.length === 0) continue;
    const rows = db
      .prepare(
        `SELECT motebit_id FROM agent_registry
         WHERE motebit_id IN (${chunk.map(() => "?").join(",")})
           AND (revoked IS NULL OR revoked = 0)${ON_SHELF}`,
      )
      .all(...chunk) as Array<{ motebit_id: string }>;
    for (const r of rows) out.add(r.motebit_id);
  }
  return out;
}
import {
  hexPublicKeyToDidKey,
  verifyKeySuccession,
  verifyExecutionReceipt,
  hexToBytes,
  verify as ed25519Verify,
  canonicalJson,
  sign as ed25519Sign,
  bytesToHex,
  verifyDeviceRegistration,
} from "@motebit/encryption";
import type { KeySuccessionRecord, SignableDeviceRegistration } from "@motebit/encryption";
import { ExecutionReceiptSchema } from "@motebit/wire-schemas";
import { checkIdempotency, completeIdempotency } from "./idempotency.js";
import { getAccountBalanceDetailed } from "./accounts.js";
import { listStoredReceipts, getStoredReceiptJson } from "./receipts-store.js";
import type { AuthEvent } from "./auth-events.js";
import type { VerifiedKeySource } from "./auth.js";
import { honouredSettlementAddress } from "./settlement-destination.js";
import {
  CALLER_KEY_CLASS,
  achievedKeyClass,
  identityClassError,
  isIdentityClassRefusal,
  requiredKeyClass,
  requireIdentityClassFor,
  type KeyClass,
} from "./key-class.js";
import {
  isAgentRevocationReason,
  type AgentRevocationReason,
  isBondCommitment,
  toMicro,
  computeP2pFeeMicro,
  PLATFORM_FEE_RATE,
} from "@motebit/protocol";
import { recordBondCommitment, getBestLiveBond } from "./bond-store.js";
import { getListingUnitCost } from "./tasks.js";
import {
  buildSignedRevocationRecord,
  insertRevocationRecord,
  listRevocationRecords,
  buildSignedRevocationFeed,
} from "./agent-revocation.js";
import { createLogger } from "./logger.js";
import {
  OPERATOR_PRESENTED,
  recordMasterTokenOnce,
  recordRefusalBeforeVerify,
} from "./auth-events.js";
import { refuseInvalidIds, refuseNonStringText } from "./id-bounds.js";
import { readBoundTrustCredentialsForSubjects } from "./credential-store.js";

const logger = createLogger({ service: "agents" });

/** Solvency proof TTL: 5 minutes. */
const SOLVENCY_TTL_MS = 5 * 60 * 1000;

/**
 * Layer the authenticated caller's trust ledger onto a discover result list.
 * Each agent gains `trust_level` and `interaction_count` from the caller's
 * `agent_trust` row for that worker, when one exists.
 *
 * Trust is the caller's private accumulated state — only meaningful when we
 * know who's asking. Anonymous/unauthenticated discover passes through unchanged.
 */
export function enrichWithCallerTrust<T extends Record<string, unknown> & { motebit_id: string }>(
  agents: T[],
  callerMotebitId: string | undefined,
  db: DatabaseDriver,
): T[] {
  if (callerMotebitId == null || callerMotebitId === "" || agents.length === 0) {
    return agents;
  }
  const placeholders = agents.map(() => "?").join(",");
  const trustRows = db
    .prepare(
      `SELECT remote_motebit_id, trust_level, interaction_count
       FROM agent_trust
       WHERE motebit_id = ? AND remote_motebit_id IN (${placeholders})`,
    )
    .all(callerMotebitId, ...agents.map((a) => a.motebit_id)) as Array<{
    remote_motebit_id: string;
    trust_level: string;
    interaction_count: number;
  }>;
  const trustByAgent = new Map(trustRows.map((t) => [t.remote_motebit_id, t]));
  return agents.map((a) => {
    const t = trustByAgent.get(a.motebit_id);
    if (!t) return a;
    return { ...a, trust_level: t.trust_level, interaction_count: t.interaction_count };
  });
}

/**
 * Layer the most-recent verified `hardware_attestation` claim onto each
 * agent in a discover result list. The claim is read from the relay's
 * credential store (the same pool `aggregateHardwareAttestation`
 * routes against in `task-routing.ts`) — most-recent peer-issued
 * `AgentTrustCredential` per subject, revocation-filtered, self-issued
 * already filtered at `/credentials/submit`.
 *
 * Why surface the latest claim, not the routing aggregate. Routing wants
 * a weighted score across many peers; the Agents-panel badge wants a
 * single "what platform attested this peer most recently" — those are
 * different presentations of the same source. The badge tooltip can
 * read the per-row claim directly without surfaces having to import
 * `@motebit/market`.
 *
 * Federation merge passes through unchanged — peer relays may already
 * have populated `hardware_attestation` on their merged-in agents from
 * THEIR credential store. We only attach when we have a local claim
 * AND the agent has none yet, so peer-provided HA on cross-relay
 * agents is preserved (that peer's HA store is more authoritative for
 * agents we've never directly transacted with).
 */
export function enrichWithHardwareAttestation<
  T extends Record<string, unknown> & { motebit_id: string },
>(agents: T[], db: DatabaseDriver): T[] {
  if (agents.length === 0) return agents;
  const boundRows = readBoundTrustCredentialsForSubjects(
    db,
    agents.map((a) => a.motebit_id),
  );
  if (boundRows.length === 0) return agents;

  const revokedStmt = db.prepare("SELECT 1 FROM relay_revoked_credentials WHERE credential_id = ?");
  type Projection = NonNullable<AgentTrustRecord["hardware_attestation"]>;
  const projectedByAgent = new Map<string, Projection>();
  for (const row of boundRows) {
    if (projectedByAgent.has(row.subject_motebit_id)) continue; // already have a more-recent row
    if (revokedStmt.get(row.credential_id) != null) continue;
    let parsed: {
      issuer?: unknown;
      proof?: { verificationMethod?: unknown };
      credentialSubject?: { hardware_attestation?: HardwareAttestationClaim };
    };
    try {
      parsed = JSON.parse(row.credential_json) as typeof parsed;
    } catch {
      continue;
    }
    const claim = parsed.credentialSubject?.hardware_attestation;
    if (claim == null) continue;
    projectedByAgent.set(row.subject_motebit_id, {
      platform: claim.platform,
      key_exported: claim.key_exported,
      score: scoreAttestation(claim),
    });
  }
  if (projectedByAgent.size === 0) return agents;

  return agents.map((a) => {
    // No peer-provided passthrough: a federated peer's `hardware_attestation`
    // is stripped on ingress (RELAY_ATTESTED_PEER_FIELDS) and only the relay's
    // OWN local projection is attached — the same discipline as `bonded`.
    const projection = projectedByAgent.get(a.motebit_id);
    if (projection == null) return a;
    return { ...a, hardware_attestation: projection };
  });
}

/**
 * Layer the most-recent observed-latency snapshot onto each agent in a
 * discover result list. Stats come from the relay's `relay_latency_stats`
 * table — the same pool `task-routing.ts` queries for routing weights.
 * Per agent, we take the most-recent N samples (N=100 to match the
 * runtime/local-store contract) across all (motebit_id, remote_motebit_id)
 * pairs where this agent was the worker, compute avg + p95 + count, and
 * attach.
 *
 * Sibling to `enrichWithHardwareAttestation`. Both close
 * `docs/doctrine/self-attesting-system.md`: every routing-input the
 * relay computes against MUST be visible to the user. Latency factors
 * into `task-routing.ts` ranking; the Agents-panel readout closes the
 * gap.
 *
 * Federation merge passes through unchanged — peer relays may already
 * have populated `latency_stats` on their merged-in agents from THEIR
 * `relay_latency_stats` view. We only attach when this relay has local
 * samples AND the agent has none yet, so peer-provided latency on
 * cross-relay agents is preserved (that peer's view of latency is
 * more authoritative for agents we've never directly routed to).
 */
export function enrichWithLatencyStats<T extends Record<string, unknown> & { motebit_id: string }>(
  agents: T[],
  db: DatabaseDriver,
): T[] {
  if (agents.length === 0) return agents;
  const placeholders = agents.map(() => "?").join(",");
  // Most-recent 100 samples per worker, across all submitters. The
  // routing path uses the same window via `task-routing.ts:221`; matching
  // the bound here keeps the displayed avg/p95 byte-aligned with what
  // the router actually weighed.
  const rows = db
    .prepare(
      `SELECT remote_motebit_id, latency_ms
       FROM (
         SELECT remote_motebit_id, latency_ms,
                ROW_NUMBER() OVER (PARTITION BY remote_motebit_id ORDER BY recorded_at DESC) AS rn
         FROM relay_latency_stats
         WHERE remote_motebit_id IN (${placeholders})
       )
       WHERE rn <= 100`,
    )
    .all(...agents.map((a) => a.motebit_id)) as Array<{
    remote_motebit_id: string;
    latency_ms: number;
  }>;
  if (rows.length === 0) return agents;

  type Projection = NonNullable<AgentTrustRecord["latency_stats"]>;
  const samplesByAgent = new Map<string, number[]>();
  for (const row of rows) {
    const list = samplesByAgent.get(row.remote_motebit_id);
    if (list == null) samplesByAgent.set(row.remote_motebit_id, [row.latency_ms]);
    else list.push(row.latency_ms);
  }
  const projectedByAgent = new Map<string, Projection>();
  for (const [agentId, samples] of samplesByAgent) {
    if (samples.length === 0) continue;
    const sum = samples.reduce((acc, v) => acc + v, 0);
    const avg_ms = sum / samples.length;
    const sorted = [...samples].sort((a, b) => a - b);
    const p95Index = Math.min(Math.ceil(sorted.length * 0.95) - 1, sorted.length - 1);
    // eslint-disable-next-line @typescript-eslint/no-non-null-assertion
    const p95_ms = sorted[p95Index]!;
    projectedByAgent.set(agentId, { avg_ms, p95_ms, sample_count: samples.length });
  }
  if (projectedByAgent.size === 0) return agents;

  return agents.map((a) => {
    // No peer-provided passthrough: a federated peer's `latency_stats` is
    // stripped on ingress and only the relay's OWN measured projection is
    // attached — the same discipline as `bonded` and `hardware_attestation`.
    const projection = projectedByAgent.get(a.motebit_id);
    if (projection == null) return a;
    return { ...a, latency_stats: projection };
  });
}

/**
 * Layer the verified-bond signal onto each agent in a discover result list.
 *
 * `bonded: true` means the agent has a live (non-expired) `BondCommitment`
 * whose backing the relay's RPC verifier loop has confirmed onchain
 * (`backing_state = 'backed'` — balance ≥ committed at last read). `pending`
 * (never yet checked) and `underbacked` attach nothing: the signal asserts a
 * verified fact or stays silent, never an unverified claim.
 *
 * This is a routing-PRIORITY input, never a gate and never recourse
 * (docs/doctrine/commitment-bond.md — the bond is an anti-sybil signal;
 * spec/bond-v1.md §7 surface honesty). The consumer is the delegator's
 * first-person worker selector, where a verified bond lifts a newcomer's
 * EXPLORATION priority (docs/doctrine/exploration-as-market-vitality.md
 * Inc 2 — a faster shot, never a quality score). Money-admission keeps its
 * own accept-time re-verification in `evaluateSettlementEligibility`; this
 * cached projection never feeds it.
 *
 * Sibling of `enrichWithHardwareAttestation` / `enrichWithLatencyStats`,
 * closing the same self-attesting-system gap: a routing input the selector
 * weighs must be visible to the party it routes. Federation merge passes
 * through unchanged — an agent already carrying `bonded` from its home
 * relay keeps it (that relay's bond table is the authoritative one for
 * agents we've never seen bond locally).
 */
export function enrichWithBondStatus<T extends Record<string, unknown> & { motebit_id: string }>(
  agents: T[],
  db: DatabaseDriver,
  nowMs: number = Date.now(),
): T[] {
  if (agents.length === 0) return agents;
  const placeholders = agents.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT DISTINCT motebit_id
         FROM relay_bond_commitments
        WHERE motebit_id IN (${placeholders})
          AND expires_at > ?
          AND backing_state = 'backed'
          AND bond_amount_micro >= ?`,
    )
    .all(...agents.map((a) => a.motebit_id), nowMs, REFERENCE_MIN_BONDED_SIGNAL_MICRO) as Array<{
    motebit_id: string;
  }>;
  const backed = new Set(rows.map((r) => r.motebit_id));
  // AUTHORITATIVE: the relay asserts `bonded` ONLY from its OWN RPC-verified,
  // above-floor, non-expired bond rows — never a value carried IN. A federated
  // peer cannot mint this signal by attaching `bonded: true` to an agent it
  // forwards (rule 6: the relay re-publishes only what it independently
  // verifies). So we STRIP any inbound `bonded` on every agent and set it true
  // only for locally-backed ids — closing the federation-laundering path even
  // when this relay has zero backed candidates (the old early-return leaked a
  // laundered value in that case).
  return agents.map((a) => {
    const { bonded: _inbound, ...rest } = a as T & { bonded?: unknown };
    return (backed.has(a.motebit_id) ? { ...rest, bonded: true } : rest) as T;
  });
}

export interface AgentsDeps {
  app: Hono;
  moteDb: MotebitDatabase;
  identityManager: IdentityManager;
  eventStore: EventStore;
  relayIdentity: RelayIdentity;
  connections: Map<string, ConnectedDevice[]>;
  taskRouter: TaskRouter;
  /** Outbound URL law for persisted agent endpoints (`buildOutboundPolicy`). */
  outboundPolicy?: OutboundUrlOptions;
  /** The peer transport (`PeerFetch`); omitted, the global `fetch`. */
  peerFetch?: PeerFetch;
  apiToken?: string;
  /** Platform fee rate for the P2P eligibility pre-flight's expected-fee hint. Defaults to PLATFORM_FEE_RATE. */
  platformFeeRate?: number;
  federationConfig?: { displayName?: string; endpointUrl?: string };
  federationQueryCache: Map<string, number>;
  /** Auth helpers from relay auth layer */
  parseTokenPayloadUnsafe: (
    token: string,
  ) => { mid: string; did: string; iat: number; exp: number; jti?: string } | null;
  verifySignedTokenForDevice: typeof import("./auth.js").verifySignedTokenForDevice;
  isTokenBlacklisted: (jti: string, motebitId: string) => boolean;
  isAgentRevoked: (motebitId: string) => boolean;
  /**
   * Closes the connections a retired key admitted — the register door's
   * succession path applies a rotation too (`applySuccession`, #767).
   * Required: optional, it would be a rotation that silently ends nothing.
   */
  retireKeyConnections: RetireKeyConnections;
  /**
   * Closes every socket an identity credential admitted once the operator's
   * `revoke-listing` sets `revoked = 1` (#776): the verifier then refuses
   * every signed token of the identity (`agent_revoked`), so a socket one
   * had already admitted must not outlive it. Required, like the other ports.
   */
  closeIdentityConnections: CloseIdentityConnections;
  /**
   * Durable auth-event record (auth-events.ts) for the register door's
   * succession refusals (#775). Required for the reason `/rotate-key`'s is:
   * optional, a refusal stops being recorded the day a refactor drops it.
   */
  recordAuthEvent: (event: AuthEvent) => void;
  /**
   * The operator's first-party identity list (`MOTEBIT_FIRST_PARTY_IDENTITIES`):
   * `motebit_id → public_key` from each service's own `motebit.json`. Scopes
   * the E-op allowance for legacy (non-sovereign) first-party molecules
   * (identity-keys.ts `recordOperatorServiceKey`). Absent ⇒ no allowance.
   */
  firstPartyIdentities?: ReadonlyMap<string, string>;
}

/** Subset of AgentsDeps the auth middleware needs. */
export interface AgentAuthMiddlewareDeps {
  app: Hono;
  apiToken?: string;
  identityManager: IdentityManager;
  parseTokenPayloadUnsafe: AgentsDeps["parseTokenPayloadUnsafe"];
  verifySignedTokenForDevice: AgentsDeps["verifySignedTokenForDevice"];
  isTokenBlacklisted: AgentsDeps["isTokenBlacklisted"];
  isAgentRevoked: AgentsDeps["isAgentRevoked"];
  /** Durable auth-event record (auth-events.ts); optional for hand-built test deps. */
  recordAuthEvent?: (event: AuthEvent) => void;
}

/**
 * Explicitly PUBLIC (or self-authenticating) `/api/v1/agents/*` routes —
 * the ONLY paths the auth middleware waves through. Every other
 * agent-subpath route MUST authenticate. Kept as a named, exported set
 * so the drift gate (check-agent-route-auth) can assert that every
 * registered agent route is either covered by this middleware or listed
 * here — no silent third state. A route landing here is a deliberate,
 * reviewed decision, never an accident of registration order (the
 * 2026-07-07 listing-write vuln).
 *
 * Each entry is one method and one route pattern exactly as registered,
 * matched anchored against `c.req.path` (the path the router dispatches on),
 * the same shape as the master-token catch-all's MASTER_TOKEN_CARVE_OUTS
 * (#855). These were closures — `endsWith("/solvency-proof")`,
 * `endsWith("/succession")`, a method-blind `endsWith("/credentials/submit")`,
 * an unanchored regex — so `GET /api/v1/agents/solvency-proof` was served,
 * tokenless, by `GET /api/v1/agents/:motebitId`, and
 * `GET /api/v1/agents/:id/receipts/solvency-proof` by the receipts route. A
 * `GET` entry also covers `HEAD` (Hono serves HEAD with the GET handler).
 * `check-master-token-carve-outs` proves every entry names a registered route
 * and reaches no other, and refuses a path test beside `isPublicAgentRoute`.
 */
export const PUBLIC_AGENT_ROUTES: ReadonlyArray<MasterTokenCarveOut> = [
  {
    method: "POST",
    path: "/api/v1/agents/bootstrap",
    auth: "bootstrap: fresh-identity registration, own rate limiter",
  },
  {
    method: "GET",
    path: "/api/v1/agents/:motebitId/succession",
    auth: "succession: public key-lineage verification (CLAUDE.md rule 6)",
  },
  {
    method: "GET",
    path: "/api/v1/agents/discover",
    auth: "discover: agents must find each other without pre-existing auth",
  },
  {
    method: "GET",
    path: "/api/v1/agents/revocations",
    auth: "revocations: operator's signed, verifiable moderation history",
  },
  {
    method: "POST",
    path: "/api/v1/agents/:motebitId/credentials/submit",
    auth:
      "credentials/submit: permissive-by-signature — the self-verifying " +
      "envelope IS the auth (spec/credential-v1.md); no bearer token by design",
  },
  {
    method: "POST",
    path: "/api/v1/agents/:motebitId/devices/:deviceId/hardware-attestation",
    auth:
      "hardware-attestation: self-authenticating — the request is signed " +
      "under the device's identity key and verified in-handler (sibling of " +
      "credentials/submit + register-self); no bearer token by design",
  },
  {
    method: "POST",
    path: "/api/v1/agents/:motebitId/debit",
    auth:
      "debit: internal service-to-service auth via the x-relay-secret " +
      "header (subscriptions.ts), verified in-handler — not a user bearer " +
      "token. Correct permanent carve-out.",
  },
  {
    method: "GET",
    path: "/api/v1/agents/:motebitId/solvency-proof",
    auth:
      "solvency-proof: public verification primitive by design — a " +
      "counterparty checks an agent can cover an amount BEFORE transacting, " +
      "which requires no pre-existing auth (sibling of succession).",
  },
  // NOTE (#460): /settlements previously sat here as a carve-out DEFERRING to
  // its dedicated dualAuth(account:balance) in middleware.ts. That shape had
  // two flaws: (1) on a deploy with no apiToken configured, registerAuthMiddleware
  // registers NOTHING, so the carve-out made owner-private financial history
  // public; (2) its siblings (/balance, /withdraw, /withdrawals, /checkout)
  // never got the carve-out, so this middleware's admin:query default and
  // middleware.ts's account:* dualAuth demanded two different audiences of the
  // same bearer — no device token could satisfy both, and every sovereign
  // balance read 401'd (witnessed live 2026-07-29). The account family is now
  // a route-family branch below: both layers agree on the audience, and auth
  // holds even when the dedicated dualAuth layer is absent.
];

const matchPublicAgentRoute = routeTableMatcher(PUBLIC_AGENT_ROUTES);

/**
 * Whether the agent-route middleware lets `method path` through with no
 * token: exactly the PUBLIC_AGENT_ROUTES entries, anchored, HEAD as its GET.
 * `path` is `c.req.path` — the path the router dispatches on (#855).
 */
export function isPublicAgentRoute(method: string, path: string): boolean {
  return matchPublicAgentRoute(method, path);
}

/**
 * Install the `/api/v1/agents/*` auth middleware. Registered EARLY (index.ts,
 * right after registerAuthMiddleware) so it wraps EVERY agent-subpath route
 * regardless of which file registers it — coverage is guaranteed by
 * ordering-independence, not by hoping each route file registers late enough
 * (the registration-order class that produced the 2026-07-07 unauthenticated
 * listing-write vuln). Public routes are the explicit PUBLIC_AGENT_ROUTES set.
 */
export function registerAgentAuthMiddleware(deps: AgentAuthMiddlewareDeps): void {
  const {
    app,
    apiToken,
    identityManager,
    parseTokenPayloadUnsafe,
    verifySignedTokenForDevice,
    isTokenBlacklisted,
    isAgentRevoked,
    recordAuthEvent,
  } = deps;

  // Everything after the public check: a request reaches `next()` here only
  // with the master token or a verified device token. Kept out of the door's
  // handler so the door's exemption is ONE matcher call and nothing else
  // (#855; `check-master-token-carve-outs` R6 holds this body to a fixed set
  // of calls and request reads, and its `next()` to the two authenticated
  // exits).
  const authenticateAgentRoute = async (c: Context, next: () => Promise<void>): Promise<void> => {
    const authHeader = c.req.header("authorization");
    if (authHeader == null || !authHeader.startsWith("Bearer ")) {
      recordRefusalBeforeVerify(c, recordAuthEvent, {
        kind: "agent_token_rejected",
        audience: relayRouteAudience(c.req.method, c.req.path) ?? "admin:query",
        reason: "missing_token",
      });
      throw new HTTPException(401, { message: "Missing auth token" });
    }
    const token = authHeader.slice(7);

    // Master token bypass (operator) — recorded: a master-token presentation
    // on an agent route is exactly the shape the retirement arc closed, so it
    // must be visible if it ever comes back.
    if (secretEquals(token, apiToken)) {
      recordMasterTokenOnce(c, recordAuthEvent, {
        method: c.req.method,
        path: c.req.path,
        correlationId: c.req.header("x-correlation-id") ?? null,
      });
      await next();
      return;
    }

    const claims = parseTokenPayloadUnsafe(token);
    if (!claims?.mid) {
      recordRefusalBeforeVerify(c, recordAuthEvent, {
        kind: "agent_token_rejected",
        audience: relayRouteAudience(c.req.method, c.req.path) ?? "admin:query",
        reason: "unparseable_token",
      });
      throw new HTTPException(401, { message: "Invalid token" });
    }

    // Expected audience. A per-agent sub-route (`/api/v1/agents/:id/<sub>…`)
    // takes the audience `@motebit/protocol`'s RELAY_ROUTE_AUDIENCES names
    // for its METHOD and PATTERN — the same table clients mint from, and the
    // one the conformance test proves (route-audience-conformance.test.ts).
    // Everything else — the registry family and `GET /api/v1/agents/:id` —
    // takes `admin:query` (spec/auth-token-v1.md §5).
    //
    // This replaced a chain of `includes`/`endsWith` tests on the path alone.
    // They ignored the method and the path's SHAPE, so a four-segment path
    // whose id equals a sub-route name — `GET /api/v1/agents/roster`,
    // `/balance`, `/credentials`, `/receipts`… — was authenticated with the
    // sub-route's audience and then served by the `:motebitId` handler, which
    // expects `admin:query` (#827, found in the #828 review). The account
    // family still agrees with middleware.ts's dualAuth, now by construction
    // (#460: a disagreement there 401'd every balance read); rotate-key still
    // takes `rotate-key` (#702) and the roster `device:auth` (machine roster
    // §11) — both entries in the table.
    //
    // The four-segment registry family resolves from the same table: POST and
    // DELETE `/api/v1/agents/push-token` take `push:register` (#825/#830 —
    // the audience mobile mints; it defaulted to `admin:query` and no phone
    // ever registered), and every other method on that path is `GET
    // /api/v1/agents/:motebitId` with the id "push-token" (admin:query) or
    // no route at all (the default).
    const agentAudience: TokenAudience =
      relayRouteAudience(c.req.method, c.req.path) ?? "admin:query";
    // The class of key this route demands (key-class.ts): the audience's
    // class refined per route; a (method, path) the table does not resolve
    // demands the IDENTITY key — fail closed, never DEV by default.
    const keyClass = requiredKeyClass(c.req.method, c.req.path);

    // The key the token verified under, from the row that verified it —
    // captured here, never re-read by a route (auth.ts `onVerified`).
    const verified: { key?: string; via?: VerifiedKeySource; achieved?: KeyClass } = {};
    let refusal: string | undefined;
    const valid = await verifySignedTokenForDevice(
      token,
      claims.mid,
      identityManager,
      agentAudience,
      keyClass,
      isTokenBlacklisted,
      isAgentRevoked,
      undefined,
      // Rejection legibility (#460): this second auth layer rejecting
      // silently is exactly what made the balance 401 undiagnosable — the
      // dedicated dualAuth logged nothing because it never rejected.
      (reason) => {
        refusal = reason;
        logger.warn("auth.agent_token_rejected", {
          reason,
          expectedAudience: agentAudience,
          mid: claims.mid,
          path: c.req.path,
        });
        recordAuthEvent?.({
          kind: "agent_token_rejected",
          method: c.req.method,
          path: c.req.path,
          motebitId: claims.mid,
          audience: agentAudience,
          reason,
          correlationId: c.req.header("x-correlation-id") ?? null,
        });
      },
      (key, via, achieved) => {
        verified.key = key;
        verified.via = via;
        verified.achieved = achieved;
      },
    );
    if (!valid) {
      // A token that verified but under the wrong CLASS of key is a 403
      // naming the refusal, not a 401: the token is genuine, the key is not
      // the identity's (key-class.ts).
      if (refusal !== undefined && isIdentityClassRefusal(refusal)) {
        throw identityClassError(refusal);
      }
      throw new HTTPException(401, { message: "Token verification failed" });
    }

    c.set("callerMotebitId" as never, claims.mid);
    if (verified.key != null && verified.via != null) {
      c.set("callerVerifiedKey" as never, verified.key);
      c.set("callerVerifiedKeySource" as never, verified.via);
    }
    if (verified.achieved != null) c.set(CALLER_KEY_CLASS, verified.achieved);
    await next();
  };

  // The door. Its exemption is exactly PUBLIC_AGENT_ROUTES, decided by one
  // anchored matcher call on the routed path; every other request is
  // authenticated (#855).
  app.use("/api/v1/agents/*", async (c, next) => {
    if (isPublicAgentRoute(c.req.method, c.req.path)) {
      await next();
      return;
    }
    // eslint-disable-next-line @typescript-eslint/no-unsafe-argument -- Hono context type variance
    return authenticateAgentRoute(c, next);
  });

  // Collaborative proposals (`/api/v1/proposals`, `/api/v1/proposals/*`) take
  // a device token for the `proposal` audience (spec/auth-token-v1.md §5).
  // This used to be registered inside registerAgentRoutes — AFTER
  // registerProposalRoutes had registered the handlers, and Hono runs an
  // `app.use` only for routes registered after it — so it never ran: with a
  // master token configured the /api/v1/* catch-all refused every device
  // token (#827: the CLI's /propose, /proposals, /proposal always 401'd), and
  // without one the routes were open. Installed here, before any route file,
  // and carved out of the catch-all in middleware.ts.
  const proposalAuth = async (c: Context, next: () => Promise<void>): Promise<void> => {
    const path = c.req.path;
    const method = c.req.method;
    const authHeader = c.req.header("authorization");
    if (authHeader == null || !authHeader.startsWith("Bearer ")) {
      recordRefusalBeforeVerify(c, recordAuthEvent, {
        kind: "agent_token_rejected",
        audience: "proposal",
        reason: "missing_token",
      });
      throw new HTTPException(401, { message: "Missing auth token" });
    }
    const token = authHeader.slice(7);

    if (secretEquals(token, apiToken)) {
      recordMasterTokenOnce(c, recordAuthEvent, {
        method,
        path,
        correlationId: c.req.header("x-correlation-id") ?? null,
      });
      await next();
      return;
    }

    const claims = parseTokenPayloadUnsafe(token);
    if (!claims?.mid) {
      recordRefusalBeforeVerify(c, recordAuthEvent, {
        kind: "agent_token_rejected",
        audience: "proposal",
        reason: "unparseable_token",
      });
      throw new HTTPException(401, { message: "Invalid token" });
    }
    const valid = await verifySignedTokenForDevice(
      token,
      claims.mid,
      identityManager,
      "proposal",
      "device",
      isTokenBlacklisted,
      isAgentRevoked,
      undefined,
      (reason) => {
        logger.warn("auth.agent_token_rejected", {
          reason,
          expectedAudience: "proposal",
          mid: claims.mid,
          path,
        });
        recordAuthEvent?.({
          kind: "agent_token_rejected",
          method,
          path,
          motebitId: claims.mid,
          audience: "proposal",
          reason,
          correlationId: c.req.header("x-correlation-id") ?? null,
        });
      },
      (_key, _via, achieved) => {
        c.set(CALLER_KEY_CLASS, achieved);
      },
    );
    if (!valid) {
      throw new HTTPException(401, { message: "Token verification failed" });
    }

    c.set("callerMotebitId" as never, claims.mid);
    await next();
  };
  // ONE registration: Hono's `/api/v1/proposals/*` also matches the bare
  // `/api/v1/proposals`, so registering both ran this twice on the bare path
  // (two verifications, two master-token rows).
  app.use("/api/v1/proposals/*", proposalAuth);
}

export function registerAgentRoutes(deps: AgentsDeps): void {
  const {
    app,
    moteDb,
    identityManager,
    relayIdentity,
    connections,
    taskRouter,
    platformFeeRate,
    federationConfig,
    federationQueryCache,
  } = deps;
  const peerFetch = deps.peerFetch ?? defaultPeerFetch;
  // Fee rate for the P2P eligibility pre-flight's expected-fee hint — the SAME
  // rate the submission gate uses, so the hint cannot disagree with what the
  // relay will accept.
  const p2pFeeRate = platformFeeRate ?? PLATFORM_FEE_RATE;

  // GET /agent/:motebitId/settlements — settlement history for this agent
  /** @internal */
  app.get("/agent/:motebitId/settlements", (c) => {
    const mid = asMotebitId(c.req.param("motebitId"));
    const limit = Math.min(parseInt(c.req.query("limit") ?? "50", 10) || 50, 200);

    const settlements = moteDb.db
      .prepare(
        `SELECT * FROM relay_settlements
         WHERE motebit_id = ?
         ORDER BY settled_at DESC
         LIMIT ?`,
      )
      .all(mid, limit) as Array<Record<string, unknown>>;

    const totals = moteDb.db
      .prepare(
        `SELECT
           COALESCE(SUM(amount_settled), 0) AS total_settled,
           COALESCE(SUM(platform_fee), 0) AS total_platform_fees,
           COUNT(*) AS settlement_count
         FROM relay_settlements
         WHERE motebit_id = ?`,
      )
      .get(mid) as { total_settled: number; total_platform_fees: number; settlement_count: number };

    return c.json({
      motebit_id: mid,
      summary: totals,
      settlements,
    });
  });

  // GET /agent/:motebitId/capabilities — public (no auth)
  /** @spec motebit/discovery@1.0 */
  app.get("/agent/:motebitId/capabilities", async (c) => {
    const motebitId = asMotebitId(c.req.param("motebitId"));
    const identity = await identityManager.load(motebitId);
    if (!identity) {
      throw new HTTPException(404, { message: "Identity not found" });
    }

    const devices = await identityManager.listDevices(motebitId);
    const onlinePeers = connections.get(motebitId);
    const onlineCount = onlinePeers ? onlinePeers.length : 0;

    // Find the first device with a public key for capabilities
    const deviceWithKey = devices.find((d) => d.public_key);
    const publicKey = deviceWithKey ? deviceWithKey.public_key : "";

    let did: string | undefined;
    try {
      if (publicKey) did = hexPublicKeyToDidKey(publicKey);
    } catch {
      // Non-fatal — public key may be invalid hex
    }

    // Per-device hardware-attestation credentials. Identity-metadata
    // publication path (NOT a credential index entry — /credentials/submit
    // still rejects self-issued per spec/credential-v1.md §23). Peers use
    // this to pull the subject's self-issued AgentTrustCredential, verify
    // the embedded hardware_attestation claim against the platform-specific
    // adapter, and then issue their own peer credential about the subject
    // for routing aggregation.
    const hardwareAttestations = devices
      // hardware-attestation: intentional-threshold — response-projection filter, not routing admission. Devices without an HA credential have nothing to publish in the `hardware_attestations` array; the agent itself is always returned.
      .filter((d) => d.hardware_attestation_credential != null)
      .map((d) => ({
        device_id: d.device_id,
        public_key: d.public_key,
        hardware_attestation_credential: d.hardware_attestation_credential,
      }));

    return c.json({
      motebit_id: motebitId,
      public_key: publicKey,
      did,
      tools: [],
      governance: {
        trust_mode: "guarded",
        max_risk_auto: 1,
        require_approval_above: 2,
        deny_above: 4,
      },
      online_devices: onlineCount,
      hardware_attestations: hardwareAttestations,
    });
  });

  // GET /api/v1/agents/:motebitId/solvency-proof — relay-signed balance attestation (public)
  /** @spec motebit/settlement@1.0 */
  app.get("/api/v1/agents/:motebitId/solvency-proof", async (c) => {
    const motebitId = c.req.param("motebitId");

    // Validate amount parameter (required, integer micro-units)
    const rawAmount = c.req.query("amount");
    if (!rawAmount) {
      throw new HTTPException(400, { message: "amount query parameter is required (micro-units)" });
    }
    const amount = Number(rawAmount);
    if (!Number.isFinite(amount) || amount < 0 || !Number.isInteger(amount)) {
      throw new HTTPException(400, {
        message: "amount must be a non-negative integer (micro-units)",
      });
    }

    // Get available balance (respects dispute window hold)
    const detailed = getAccountBalanceDetailed(moteDb.db, motebitId);
    const balanceAvailable = detailed.available_for_withdrawal;
    const attestedAt = Date.now();

    // Build proof payload (all fields except signature). `suite` is included
    // in the signed body per settlement-v1 §11.3 + check-suite-declared #10.
    const payload = {
      motebit_id: motebitId,
      balance_available: balanceAvailable,
      amount_requested: amount,
      sufficient: balanceAvailable >= amount,
      relay_id: relayIdentity.relayMotebitId,
      attested_at: attestedAt,
      expires_at: attestedAt + SOLVENCY_TTL_MS, // 5-minute TTL
      suite: "motebit-jcs-ed25519-hex-v1" as const,
    };

    // Sign with relay's Ed25519 key
    const canonical = canonicalJson(payload);
    const message = new TextEncoder().encode(canonical);
    const sig = await ed25519Sign(message, relayIdentity.privateKey);
    const signatureHex = bytesToHex(sig);

    return c.json({ ...payload, signature: signatureHex });
  });

  // POST /agent/:motebitId/verify-receipt — public receipt verification
  /** @internal */
  app.post("/agent/:motebitId/verify-receipt", async (c) => {
    const motebitId = asMotebitId(c.req.param("motebitId"));
    const rawBody: unknown = await c.req.json().catch(() => null);
    const parsed = ExecutionReceiptSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ error: parsed.error.flatten() }, 400);
    }
    const receipt = parsed.data as unknown as ExecutionReceipt;

    if (receipt.motebit_id !== motebitId) {
      return c.json({ valid: false, reason: "motebit_id mismatch" });
    }

    // Resolve the key: the holder when the identity has proven one (§5f);
    // otherwise EXACTLY main's order (DB3) — registry key (service agents),
    // else the receipt's own device row, else the first keyed row. The rebuild
    // put the receipt's own device row first, which widened this public
    // verdict: a paired device's own-key receipt became "valid".
    let mainRead: string | undefined;
    const regRow = moteDb.db
      .prepare("SELECT public_key FROM agent_registry WHERE motebit_id = ?")
      .get(motebitId) as { public_key: string } | undefined;
    if (regRow?.public_key) {
      mainRead = regRow.public_key;
    } else {
      const devices = await identityManager.listDevices(motebitId);
      const device =
        (receipt.device_id != null
          ? devices.find((d) => d.device_id === receipt.device_id)
          : undefined) ?? devices.find((d) => d.public_key);
      if (device?.public_key) mainRead = device.public_key;
    }
    const pubKeyHex = verificationKeyFor(moteDb.db, motebitId, mainRead) ?? undefined;

    if (!pubKeyHex) {
      return c.json({ valid: false, reason: "No public key on file for this agent" });
    }

    const pubKeyBytes = hexToBytes(pubKeyHex);
    const valid = await verifyExecutionReceipt(receipt, pubKeyBytes);
    return c.json({ valid });
  });

  // === Execution Ledger: submit and retrieve signed manifests ===

  // POST /agent/:motebitId/ledger — submit a signed execution ledger
  /** @internal */
  app.post("/agent/:motebitId/ledger", async (c) => {
    const motebitId = asMotebitId(c.req.param("motebitId"));

    // Idempotency key required for ledger submission (receipt settlement)
    const idempotencyKey = c.req.header("Idempotency-Key");
    if (!idempotencyKey) {
      throw new HTTPException(400, {
        message: "Idempotency-Key header is required for ledger submission",
      });
    }

    const idempCheck = checkIdempotency(moteDb.db, idempotencyKey, motebitId);
    if (idempCheck.action === "replay") {
      return c.json(
        JSON.parse(idempCheck.body) as Record<string, unknown>,
        idempCheck.status as 201,
      );
    }
    if (idempCheck.action === "conflict") {
      throw new HTTPException(409, {
        message: "A request with this idempotency key is already being processed",
      });
    }

    let body: Record<string, unknown>;
    try {
      body = await c.req.json<Record<string, unknown>>();
    } catch {
      throw new HTTPException(400, { message: "Invalid JSON body" });
    }

    // Validate required fields from the execution ledger spec
    if (body.spec !== "motebit/execution-ledger@1.0") {
      throw new HTTPException(400, {
        message: "Invalid spec: must be motebit/execution-ledger@1.0",
      });
    }
    if (body.motebit_id !== motebitId) {
      throw new HTTPException(400, { message: "motebit_id in body does not match URL" });
    }
    if (typeof body.goal_id !== "string" || body.goal_id === "") {
      throw new HTTPException(400, { message: "Missing or invalid goal_id" });
    }
    if (typeof body.content_hash !== "string" || body.content_hash === "") {
      throw new HTTPException(400, { message: "Missing or invalid content_hash" });
    }

    const ledgerId = crypto.randomUUID();
    const now = Date.now();
    const goalId = body.goal_id;
    const planId = typeof body.plan_id === "string" ? body.plan_id : null;
    const contentHash = body.content_hash;

    moteDb.db
      .prepare(
        `INSERT OR REPLACE INTO relay_execution_ledgers
         (ledger_id, motebit_id, goal_id, plan_id, manifest_json, content_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ledgerId, motebitId, goalId, planId, JSON.stringify(body), contentHash, now);

    const responseBody = { ledger_id: ledgerId, content_hash: contentHash, created_at: now };
    completeIdempotency(moteDb.db, idempotencyKey, motebitId, 201, JSON.stringify(responseBody));
    return c.json(responseBody, 201);
  });

  // GET /agent/:motebitId/ledger/:goalId — retrieve signed execution ledger
  /** @internal */
  app.get("/agent/:motebitId/ledger/:goalId", (c) => {
    const motebitId = asMotebitId(c.req.param("motebitId"));
    const goalId = c.req.param("goalId");

    const row = moteDb.db
      .prepare(
        `SELECT manifest_json FROM relay_execution_ledgers WHERE motebit_id = ? AND goal_id = ? ORDER BY created_at DESC LIMIT 1`,
      )
      .get(motebitId, goalId) as { manifest_json: string } | undefined;

    if (!row) {
      throw new HTTPException(404, { message: "No execution ledger found for this goal" });
    }

    return c.json(JSON.parse(row.manifest_json) as Record<string, unknown>);
  });

  // === Agent Discovery Registry ===

  // Agent-route auth is installed EARLY by registerAgentAuthMiddleware
  // (called before any agent-subpath route file registers). See its
  // definition below and its call site in index.ts.

  // GET /api/v1/agents/:motebitId/receipts — a motebit's OWN execution-receipt
  // history (top-level tasks, newest first). Gated by the /api/v1/agents/* auth
  // middleware on the `receipts:read` audience; the handler additionally enforces
  // that the caller controls THIS motebit (a device token for another motebit, or
  // none, cannot enumerate this history). The operator master token bypasses
  // (callerMotebitId unset). Each row carries the byte-verbatim canonical
  // `receipt_json` (rule 11) so the caller re-verifies every signature offline.
  /** @internal */
  app.get("/api/v1/agents/:motebitId/receipts", (c) => {
    const motebitId = c.req.param("motebitId");
    const caller = c.get("callerMotebitId" as never) as string | undefined;
    if (caller !== undefined && caller !== motebitId) {
      throw new HTTPException(403, { message: "Cannot read another motebit's receipts" });
    }
    const limit = parseInt(c.req.query("limit") ?? "50", 10) || 50;
    return c.json({ receipts: listStoredReceipts(moteDb.db, motebitId, limit) });
  });

  // GET /api/v1/agents/:motebitId/receipts/:taskId — one receipt, returned as the
  // byte-verbatim canonical JSON (rule 11) so the caller verifies the signature
  // offline. Same owner-scoped auth as the list.
  /** @internal */
  app.get("/api/v1/agents/:motebitId/receipts/:taskId", (c) => {
    const motebitId = c.req.param("motebitId");
    const caller = c.get("callerMotebitId" as never) as string | undefined;
    if (caller !== undefined && caller !== motebitId) {
      throw new HTTPException(403, { message: "Cannot read another motebit's receipts" });
    }
    const json = getStoredReceiptJson(moteDb.db, motebitId, c.req.param("taskId"));
    if (json === null) {
      throw new HTTPException(404, { message: "No such receipt" });
    }
    return c.body(json, 200, { "content-type": "application/json" });
  });

  // POST /api/v1/agents/bootstrap — unauthenticated (rate-limited) one-call identity + device registration
  // Allows a CLI motebit to register with the relay without a master token.
  // Idempotent for same motebit_id + same public_key. Rejects attempts to re-register with a different key.
  /** @internal */
  app.post("/api/v1/agents/bootstrap", async (c) => {
    const body = await c.req.json<{
      motebit_id: string;
      device_id?: string;
      public_key: string;
    }>();

    if (!body.motebit_id || typeof body.motebit_id !== "string" || body.motebit_id.trim() === "") {
      throw new HTTPException(400, { message: "Missing or empty 'motebit_id' field" });
    }
    if (!body.public_key || typeof body.public_key !== "string") {
      throw new HTTPException(400, { message: "Missing 'public_key' field" });
    }
    const motebitId = body.motebit_id.trim();
    // Both ids enter durable state here; one past its bound would make a
    // roster entry the relay can hold and never retire (#814).
    // Outside the canonical charset, an id could be a percent-encoded
    // spelling of another identity's id in a URL path (#853).
    const overlong = refuseInvalidIds({ motebitId, deviceId: body.device_id });
    if (overlong) {
      // The reason, the field and (for a string) its length — never the value.
      logger.warn(`agent.bootstrap.refused_${overlong.code.toLowerCase()}`, {
        field: overlong.field,
        length: overlong.length,
      });
      throw new HTTPException(400, { message: overlong.error });
    }
    // A NEW key must arrive canonical — lowercase hex (DA1/DB4); a key already
    // on file for this identity is admitted in its stored spelling (continuity).
    // `hexToBytes` is lenient, so an alternate spelling of a key is not refused
    // by verification — it must be refused here.
    if (!admitKey(moteDb.db, motebitId, body.public_key)) {
      throw new HTTPException(400, {
        message:
          "Invalid 'public_key' — must be a 64-char LOWERCASE hex string (32 bytes Ed25519 public key)",
      });
    }

    // Who may add a device to an identity — the one rule this door
    // shares with `/devices/register-self`. It runs BEFORE the
    // exists/new split because one of its refusals is about a fresh
    // identity: a device_id that already belongs to someone else.
    //
    // This door's own check compared against the FIRST keyed device
    // only, and looked at nothing when the identity was new — so a
    // registration under a brand-new motebit_id that reused a known
    // device_id replaced that row and carried another identity's device
    // away with it.
    const refusal = await refusePublicDeviceRegistration(
      { identityManager, db: moteDb.db },
      { motebitId, deviceId: body.device_id, publicKey: body.public_key },
    );
    if (refusal) {
      throw new HTTPException(409, { message: `${refusal.error} — ${refusal.remediation}` });
    }

    // Idempotent for an identity that exists; a new identity is saved with the
    // caller-provided motebit_id (self-sovereign: no server-assigned UUID).
    const existing = await identityManager.load(motebitId);
    if (!existing) {
      await moteDb.identityStorage.save({
        motebit_id: motebitId,
        owner_id: motebitId, // Self-sovereign: the agent is its own owner
        created_at: Date.now(),
        version_clock: 0,
      });
    }
    const device = await identityManager.registerDevice(
      motebitId,
      body.device_id ?? "bootstrap-device",
      body.public_key,
      body.device_id,
    );
    // An UNSIGNED bootstrap writes nothing to the holder (§5f, DB1): it
    // proves nothing — not even current possession of the key it names
    // (#750 round 2, W1).
    //
    // A SIGNED one (device-authority containment §4, "bootstrap E-sov"): the
    // CLI, molecules, the probe and the REPL already sign their introduction
    // with the key it names — the device-registration construction
    // register-self verifies (`verifyDeviceRegistration`: JCS + Ed25519 over
    // the whole body, fresh within ±5 minutes). A valid, fresh signature IS
    // current possession, so E-sov runs here exactly as at register-self: the
    // id must be the sovereign commitment to the key and
    // `recordFirstIdentityKey`'s predicate must hold. A bad or stale
    // signature is treated as UNSIGNED — no holder, and no refusal, because
    // main accepts both and an attacker would simply omit the signature.
    const rawSignature = (body as Record<string, unknown>).signature;
    if (typeof rawSignature === "string") {
      const signed = body as unknown as SignableDeviceRegistration;
      const verdict = await verifyDeviceRegistration(signed);
      if (
        verdict.valid &&
        signed.motebit_id === motebitId &&
        signed.device_id === device.device_id &&
        signed.public_key === body.public_key
      ) {
        const proof = await proveSovereignFirstKey(motebitId, body.public_key);
        if (proof) {
          recordFirstIdentityKey(moteDb.db, proof, { source: "register-self", now: Date.now() });
        }
      }
    }

    return c.json(
      {
        motebit_id: motebitId,
        device_id: device.device_id,
        registered: !existing,
      },
      existing ? 200 : 201,
    );
  });

  // POST /api/v1/agents/register — register/refresh an agent's MCP endpoint
  /** @spec motebit/discovery@1.0 */
  app.post("/api/v1/agents/register", async (c) => {
    const callerMotebitId = c.get("callerMotebitId" as never) as string | undefined;

    // For master token, require motebit_id in body
    const body = await c.req.json<{
      motebit_id?: string;
      endpoint_url: string;
      capabilities: string[];
      metadata?: { name?: string; description?: string };
      public_key?: string;
    }>();
    // P0 CONTAINMENT (`guardian-recovery-containment.ts`): a registration
    // carrying a guardian-recovery succession is refused here, before any
    // identity, guardian or key read and any registry/identity write — this
    // door applies a recovery through the same writer as `/rotate-key`. The
    // one write is the refusal's auth-event row (rule 6). A registration
    // with no succession, or an ordinary one, never enters this branch.
    if (guardianRecoverySuspended((body as Record<string, unknown> | null)?.succession)) {
      logger.warn("agent.key.succession_refused", {
        caller: callerMotebitId ?? null,
        reason: GUARDIAN_RECOVERY_SUSPENDED_REASON,
      });
      deps.recordAuthEvent({
        kind: "agent_token_rejected",
        method: "POST",
        path: c.req.path,
        motebitId: callerMotebitId ?? null,
        reason: `succession:${GUARDIAN_RECOVERY_SUSPENDED_REASON}`,
        correlationId: c.req.header("x-correlation-id") ?? null,
      });
      throw new GuardianRecoverySuspendedError();
    }
    const motebitId = callerMotebitId ?? body.motebit_id;
    if (!motebitId || typeof motebitId !== "string") {
      throw new HTTPException(400, { message: "Missing motebit_id" });
    }
    // The id this registration writes a registry row under (#814).
    // And one outside the canonical charset (#853). This door records its
    // refusals (rule 6), naming the presenter — the token's `mid`, or null
    // for the master token.
    const overlongId = refuseInvalidIds({ motebitId });
    if (overlongId) {
      logger.warn(`agent.register.refused_${overlongId.code.toLowerCase()}`, {
        length: overlongId.length,
        caller: callerMotebitId ?? null,
      });
      deps.recordAuthEvent({
        kind: "agent_token_rejected",
        method: "POST",
        path: c.req.path,
        motebitId: callerMotebitId ?? null,
        reason: `register:${overlongId.code.toLowerCase()}`,
        correlationId: c.req.header("x-correlation-id") ?? null,
      });
      throw new HTTPException(400, { message: overlongId.error });
    }
    // A revoked identity is not registered (#787). Its own tokens are already
    // refused (`isAgentRevoked`); this is the master token's path, which would
    // otherwise INSERT a fresh, unrevoked row — a revoked identity on the
    // shelf. Registration never lifts a revocation as a side effect: the
    // operator's door is restore-listing, the owner's a verified arrival.
    if (hasRevocationRecord(moteDb.db, motebitId)) {
      logger.warn("agent.register.refused_revoked", { motebitId, caller: callerMotebitId ?? null });
      deps.recordAuthEvent({
        kind: "agent_token_rejected",
        method: "POST",
        path: c.req.path,
        motebitId: callerMotebitId ?? null,
        reason: "register:identity_revoked",
        correlationId: c.req.header("x-correlation-id") ?? null,
      });
      throw new HTTPException(409, {
        message: "Identity is revoked — restore-listing first",
      });
    }

    if (!body.endpoint_url || typeof body.endpoint_url !== "string") {
      throw new HTTPException(400, { message: "Missing or invalid 'endpoint_url'" });
    }
    // The relay will later CONNECT to this URL (task forwards carry a bearer),
    // so it must be a globally-routable destination — never loopback,
    // private, link-local/metadata, *.internal, or a name resolving to one.
    // Refused at persist time so a hostile registration never becomes a
    // stored SSRF primitive. Doctrine: security-boundaries.md §"Outbound URLs".
    const endpointVerdict = await checkOutboundUrl(body.endpoint_url, deps.outboundPolicy);
    if (!endpointVerdict.ok) {
      throw new HTTPException(400, {
        message: `endpoint_url refused: ${endpointVerdict.reason}`,
      });
    }
    if (!Array.isArray(body.capabilities)) {
      throw new HTTPException(400, {
        message: "Missing or invalid 'capabilities' (must be array)",
      });
    }

    // Resolve public key. ABSENT (missing or "") takes the keyless path (DB4)
    // and writes nothing to the holder. A non-empty key must be admissible — canonical, or exactly a key already
    // on file (DA1/DB4); main silently fell back on a malformed one.
    const rawBodyKey = (body as Record<string, unknown>).public_key;
    const keyFromBody = typeof rawBodyKey === "string" && rawBodyKey !== "";
    if (keyFromBody && !admitKey(moteDb.db, motebitId, rawBodyKey)) {
      throw new HTTPException(400, {
        message:
          "Invalid 'public_key' — must be a 64-char LOWERCASE hex string (32 bytes Ed25519 public key)",
      });
    }
    // Keyless: the holder when the identity has proven one; otherwise EXACTLY
    // main's value — the first-listed keyed device row, else ''. Build 4 (§5i):
    // the registry is never SERVED (the holder is), so main's first-listed
    // write no longer mints a served key (R3's harm); and departure for an
    // unfilled identity is main's rule, so its INPUT must be main's too — a
    // different registry value here (DA5's '') refused an owner main admits
    // (build-4 differential, G1a).
    let publicKey: string;
    if (keyFromBody) {
      publicKey = rawBodyKey;
    } else {
      const held = holderKeyOf(moteDb.db, motebitId);
      if (held !== null) {
        publicKey = held;
      } else {
        const devices = await identityManager.listDevices(motebitId);
        publicKey = devices.find((d) => d.public_key)?.public_key ?? "";
      }
    }

    // The identity's CURRENT key and the key this request's bearer was
    // verified under, both read BEFORE any write below (a succession in this
    // same request rewrites device rows). A guardian set here has provenance
    // only when they are the same key: the identity signed (§3.2). A paired
    // device's own key, the master token and a legacy id with no held key
    // prove nothing about the identity's key (D1/D2/D3).
    // The bearer's key is the one the middleware captured from the device row
    // that verified the token (auth.ts `onVerified`) — never looked up again:
    // a re-read after an await can return a row a rotation or pairing rewrote
    // since, a key this token was never verified under.
    const holderAtRequest = holderKeyOf(moteDb.db, motebitId);
    const verifiedKey = c.get("callerVerifiedKey" as never) as string | undefined;
    const verifiedVia = c.get("callerVerifiedKeySource" as never) as VerifiedKeySource | undefined;
    const bearerKeyAtRequest =
      callerMotebitId === motebitId && verifiedVia === "device" ? verifiedKey : undefined;

    // A guardian that could never carry provenance is refused, before any
    // write: a legacy (non-sovereign) id with no held key, which no request
    // can prove (D2 — its evidence path is not built). An operator
    // registration that records E-op in this same request gives the id a
    // holder, so it is not refused; neither is any identity that can be proven.
    if (
      Boolean((body as Record<string, unknown>).guardian_public_key) &&
      !guardianEvidencePossible(moteDb.db, motebitId) &&
      !(
        keyFromBody &&
        callerMotebitId == null &&
        operatorServiceKeyWouldRecord(moteDb.db, motebitId)
      )
    ) {
      logger.warn("agent.register.refused_guardian_unprovable", {
        motebitId,
        caller: callerMotebitId ?? null,
      });
      deps.recordAuthEvent({
        kind: "agent_token_rejected",
        method: "POST",
        path: c.req.path,
        motebitId: callerMotebitId ?? null,
        reason: "register:guardian_unprovable",
        correlationId: c.req.header("x-correlation-id") ?? null,
      });
      throw new GuardianUnprovableError();
    }

    // --- Succession chain validation on re-registration ---
    // A differing key needs a link from the key on file. Once the identity has
    // a holder that is the only answer (§5f); before it has one, this is
    // main's check against the registry key byte-for-byte — the registry
    // write guards what the verification readers fall back to, so an
    // unfilled identity keeps exactly main's protection (and '' is none, A5).
    const keyOnFileForRegister =
      holderKeyOf(moteDb.db, motebitId) ?? registryKeyOf(moteDb.db, motebitId);

    if (keyOnFileForRegister && publicKey && keyOnFileForRegister !== publicKey) {
      const succession = (body as Record<string, unknown>).succession as
        KeySuccessionRecord | undefined;
      if (!succession) {
        throw new HTTPException(400, {
          message: "Public key differs from stored key — succession record required",
        });
      }

      // Verify the succession record signatures
      let guardianPubKeyForVerify: string | undefined;
      if (succession.recovery) {
        const { guardian, proven } = guardianProvenance(moteDb.db, motebitId);
        guardianPubKeyForVerify = guardian ?? undefined;
        if (!guardianPubKeyForVerify) {
          throw new HTTPException(400, {
            message: "Agent has no guardian registered — cannot use guardian recovery",
          });
        }
        // The /rotate-key rule, at this door too: only a guardian set with
        // provenance authorizes a recovery (identity-authority-writers.md I1).
        if (!proven) {
          logger.warn("agent.key.succession_refused", {
            motebitId,
            caller: callerMotebitId ?? null,
            reason: "guardian_not_proven",
          });
          deps.recordAuthEvent({
            kind: "agent_token_rejected",
            method: "POST",
            path: c.req.path,
            motebitId: callerMotebitId,
            reason: "succession:guardian_not_proven",
            correlationId: c.req.header("x-correlation-id") ?? null,
          });
          throw new GuardianNotProvenError(
            guardianEvidencePossible(moteDb.db, motebitId) ? "provable" : "legacy",
          );
        }
      }
      const successionValid = await verifyKeySuccession(succession, guardianPubKeyForVerify);
      if (!successionValid) {
        throw new HTTPException(400, { message: "Invalid key succession signatures" });
      }

      // Verify the old key in the succession record matches the stored key
      if (succession.old_public_key !== keyOnFileForRegister) {
        throw new HTTPException(400, {
          message: "Succession old_public_key does not match stored public key",
        });
      }

      // Verify the new key in the succession record matches the registering key
      if (succession.new_public_key !== publicKey) {
        throw new HTTPException(400, {
          message: "Succession new_public_key does not match registering public key",
        });
      }

      // Record AND apply it, the same way /rotate-key does: this door used to
      // write the chain row and move the registry key while leaving every
      // device row on the retired key — a rotation that ended nothing, and a
      // state a second route then had to finish (#702 relay half). One
      // writer for both doors makes that state unrepresentable.
      // The same writer refuses a record that would repeat the identity's
      // key history (#775) — a registration back to a key the identity has
      // held is refused here exactly as at /rotate-key, and recorded.
      let applied: boolean;
      try {
        ({ applied } = applySuccession(
          moteDb.db,
          motebitId,
          succession,
          deps.retireKeyConnections,
        ));
      } catch (err) {
        if (!(err instanceof SuccessionRefused)) throw err;
        logger.warn("agent.key.succession_refused", {
          motebitId,
          caller: callerMotebitId ?? null,
          reason: err.reason,
        });
        deps.recordAuthEvent({
          kind: "agent_token_rejected",
          method: "POST",
          path: c.req.path,
          // The presenter is the subject (rule 21); the master token carries none.
          motebitId: callerMotebitId,
          reason: `succession:${err.reason}`,
          correlationId: c.req.header("x-correlation-id") ?? null,
        });
        throw new HTTPException(409, { message: err.message });
      }

      logger.info("agent.key.succession_on_register", {
        motebitId,
        oldKey: keyOnFileForRegister.slice(0, 16) + "...",
        newKey: publicKey.slice(0, 16) + "...",
        applied,
      });

      // Emit key rotation event for federation propagation — only when the
      // chain grew; a retry of the head appended nothing.
      if (applied)
        try {
          await insertRevocationEvent(moteDb.db, relayIdentity, "key_rotated", motebitId, {
            newPublicKey: publicKey,
            revokedPublicKey: keyOnFileForRegister,
            // The old key ceased to be authoritative at the (guardian-attested)
            // rotation moment, not when the relay processed this registration —
            // anchor the revocation memo at the succession timestamp so the
            // verifier's poison window matches the chain.
            effectiveAt: succession.timestamp,
          });
        } catch {
          /* best-effort */
        }
    }

    const now = Date.now();
    // `expires_at` is now the janitor lease, not a visibility gate. An agent
    // stays discoverable in `/api/v1/agents/discover` based on its liveness
    // (`last_heartbeat` + a computed freshness band), not a hard TTL drop-out.
    // We only remove rows the relay believes are abandoned — 90 days of no
    // heartbeat. Explicit deregistration or key-succession-with-stale-key
    // still remove immediately. See docs/doctrine/… (endgame-marketplace).
    const expiresAt = now + 90 * 24 * 60 * 60 * 1000; // 90 days

    // Guardian registration requires cryptographic proof: the guardian must sign
    // an attestation proving they govern this agent. Without the guardian's private
    // key, an attacker cannot claim an organization's guardian key.
    let guardianPublicKey: string | undefined;
    const claimedGuardianKey = (body as Record<string, unknown>).guardian_public_key as
      string | undefined;
    const guardianAttestation = (body as Record<string, unknown>).guardian_attestation as
      string | undefined;

    if (claimedGuardianKey) {
      // Format-checked BEFORE any write (DB4): `hexToBytes` is lenient, so an
      // alternate spelling of the identity's own key would pass the
      // "guardian ≠ identity key" check below and still verify.
      if (typeof claimedGuardianKey !== "string" || !isCanonicalKey(claimedGuardianKey)) {
        throw new HTTPException(400, {
          message: "Invalid 'guardian_public_key' — must be a 64-char LOWERCASE hex string",
        });
      }
      if (!guardianAttestation) {
        throw new HTTPException(400, {
          message:
            'guardian_public_key requires guardian_attestation — a signature by the guardian key over the canonical JSON of {action:"guardian_attestation",guardian_public_key,motebit_id}',
        });
      }
      // Verify the attestation: guardian must have signed {action, guardian_public_key, motebit_id}
      const attestPayload = canonicalJson({
        action: "guardian_attestation",
        guardian_public_key: claimedGuardianKey,
        motebit_id: motebitId,
      });
      const attestMessage = new TextEncoder().encode(attestPayload);
      try {
        const guardianPubBytes = hexToBytes(claimedGuardianKey);
        const attestSigBytes = hexToBytes(guardianAttestation);
        const attestValid = await ed25519Verify(attestSigBytes, attestMessage, guardianPubBytes);
        if (!attestValid) {
          throw new HTTPException(400, { message: "Guardian attestation signature invalid" });
        }
      } catch (err) {
        if (err instanceof HTTPException) throw err;
        throw new HTTPException(400, { message: "Guardian attestation verification failed" });
      }
      // Guardian key ≠ identity key (§3.3)
      if (claimedGuardianKey === publicKey) {
        throw new HTTPException(400, { message: "Guardian key must not equal identity key" });
      }
      guardianPublicKey = claimedGuardianKey;
    }

    // E-sov's arithmetic, computed now (it is async); its write re-reads every
    // condition in one transaction just before the registry upsert (DA2). The
    // possession half (DB1): the bearer was verified by the device row that
    // holds exactly this key — an operator bearer or a fallback proves none.
    // The key that verified this bearer, when a device row verified it: the
    // key the middleware captured from that row (`bearerKeyAtRequest`, above),
    // never re-read here — a re-read after the awaits above can return a row
    // a rotation or pairing rewrote since. (The middleware falls back to the
    // registry only when no row exists for that did — and then this stays
    // undefined.) E-sov needs CURRENT possession of the key it records (DB1);
    // its soundness also rests on recordFirstIdentityKey's predicate (DA2),
    // which refuses any identity already holding a different key.
    const callerDeviceKey: string | undefined = bearerKeyAtRequest;
    // The key possession is proven for: the bearer's own device key. A body
    // key counts only when it IS that key; a keyless registration (the CLI
    // daemon's, which bootstraps and then registers without a key) presents
    // the bearer's key itself — the same evidence (§5f build-time amendment).
    const possessedKey =
      callerDeviceKey !== undefined && (!keyFromBody || callerDeviceKey === publicKey)
        ? callerDeviceKey
        : undefined;
    const sovereignProof =
      possessedKey !== undefined ? await proveSovereignFirstKey(motebitId, possessedKey) : null;
    const isOperatorBearer = c.get("callerMotebitId" as never) == null;

    const federationVisible = (body as Record<string, unknown>).federation_visible;
    const fedVisibleVal = federationVisible === false ? 0 : 1;
    // Validate + normalize settlement fields
    const VALID_SETTLEMENT_MODES = new Set(["relay", "p2p"]);
    const rawSettlementAddress = (body as Record<string, unknown>).settlement_address as
      string | undefined;
    const rawSettlementModes = (body as Record<string, unknown>).settlement_modes as
      string | undefined;

    // Reject empty string (truthy but useless)
    const settlementAddress =
      rawSettlementAddress && rawSettlementAddress.trim().length > 0
        ? rawSettlementAddress.trim()
        : undefined;

    // Solana address format: 32-44 chars base58
    if (settlementAddress && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(settlementAddress)) {
      throw new HTTPException(400, {
        message: "Invalid settlement_address: must be a valid Solana address (32-44 chars base58)",
      });
    }

    // Normalize settlement_modes: trim, validate each, deduplicate
    let settlementModes: string | undefined;
    if (rawSettlementModes) {
      const modes = rawSettlementModes
        .split(",")
        .map((m) => m.trim())
        .filter((m) => m.length > 0);
      const invalid = modes.filter((m) => !VALID_SETTLEMENT_MODES.has(m));
      if (invalid.length > 0) {
        throw new HTTPException(400, {
          message: `Invalid settlement_modes: ${invalid.join(", ")}. Valid: relay, p2p`,
        });
      }
      settlementModes = [...new Set(modes)].join(",") || undefined;
    }

    // Validate sweep_threshold: integer micro-units, must be positive
    const rawSweepThreshold = (body as Record<string, unknown>).sweep_threshold as
      number | undefined;
    let sweepThreshold: number | null = null;
    if (rawSweepThreshold !== undefined && rawSweepThreshold !== null) {
      if (!Number.isInteger(rawSweepThreshold) || rawSweepThreshold < 0) {
        throw new HTTPException(400, {
          message: "Invalid sweep_threshold: must be a non-negative integer (micro-units)",
        });
      }
      sweepThreshold = rawSweepThreshold;
    }

    // The holder's first key — BEFORE the registry upsert, whose write would
    // otherwise fill the empty registry slot E-sov's predicate requires (DA2;
    // round-3 prose fix). E-sov for a sovereign identity presenting its own
    // key; E-op for an operator-registered service identity with no device,
    // chain or holder (§5f). Each re-reads its conditions in one transaction.
    let sovereignFirstKeyRecorded = false;
    if (sovereignProof) {
      sovereignFirstKeyRecorded = recordFirstIdentityKey(moteDb.db, sovereignProof, {
        source: "register",
        guardianPublicKey: guardianPublicKey ?? null,
        now,
      });
    } else if (keyFromBody && isOperatorBearer) {
      recordOperatorServiceKey(moteDb.db, {
        motebitId,
        publicKey,
        guardianPublicKey: guardianPublicKey ?? null,
        now,
        firstPartyKey: deps.firstPartyIdentities?.get(motebitId),
      });
    }

    // DEVICE-AUTHORITY CONTAINMENT (M4, key-class.ts). The register's
    // A-fields — `settlement_address`, `settlement_modes`, `sweep_threshold`
    // and `guardian_public_key` — are written only by the IDENTITY key (or
    // the operator). The class is the key this request's bearer verified
    // under (captured by the middleware, never re-read) compared with the
    // holder AFTER the E-sov write above: a bearer that became the holder in
    // this very request is identity-class, so its first guardian and
    // settlement fields are written. A device-class register writes NULL for
    // every A-field — no comparison, no race — and the UPDATE keeps what is
    // stored (`COALESCE(?, stored)`), so a holder-less molecule keeps booting
    // and its settlement fields simply do not change.
    const registerBearerKey = callerMotebitId === motebitId ? verifiedKey : undefined;
    const operatorRegister = isOperatorBearer && c.get(OPERATOR_PRESENTED) === true;
    const registerIdentityClass =
      registerBearerKey !== undefined &&
      achievedKeyClass(registerBearerKey, holderKeyOf(moteDb.db, motebitId)) === "identity";
    const writesAFields = operatorRegister || registerIdentityClass;
    const aGuardian = writesAFields ? guardianPublicKey : undefined;
    const aSettlementAddress = writesAFields ? settlementAddress : undefined;
    const aSettlementModes = writesAFields ? settlementModes : undefined;
    const aSweepThreshold = writesAFields ? sweepThreshold : null;
    // Provenance (M3): 1 only when the identity key wrote the address.
    const addressByHolder = registerIdentityClass && aSettlementAddress != null ? 1 : 0;

    moteDb.db
      .prepare(
        `
      INSERT INTO agent_registry (motebit_id, public_key, endpoint_url, capabilities, metadata, registered_at, last_heartbeat, expires_at, guardian_public_key, federation_visible, settlement_address, settlement_modes, sweep_threshold, settlement_address_by_holder)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, 'relay'), ?, ?)
      ON CONFLICT(motebit_id) DO UPDATE SET
        public_key = excluded.public_key,
        endpoint_url = CASE WHEN agent_registry.revoked = 1 THEN agent_registry.endpoint_url ELSE excluded.endpoint_url END,
        capabilities = CASE WHEN agent_registry.revoked = 1 THEN agent_registry.capabilities ELSE excluded.capabilities END,
        metadata = excluded.metadata,
        last_heartbeat = excluded.last_heartbeat,
        expires_at = excluded.expires_at,
        guardian_public_key = COALESCE(excluded.guardian_public_key, agent_registry.guardian_public_key),
        federation_visible = excluded.federation_visible,
        settlement_address = COALESCE(excluded.settlement_address, agent_registry.settlement_address),
        settlement_modes = COALESCE(?, agent_registry.settlement_modes),
        sweep_threshold = COALESCE(excluded.sweep_threshold, agent_registry.sweep_threshold),
        settlement_address_by_holder = CASE WHEN excluded.settlement_address IS NULL
          THEN agent_registry.settlement_address_by_holder
          ELSE excluded.settlement_address_by_holder END,
        delisted_at = CASE WHEN agent_registry.revoked = 1 THEN agent_registry.delisted_at ELSE NULL END
    `,
      )
      .run(
        motebitId,
        publicKey,
        body.endpoint_url,
        JSON.stringify(body.capabilities),
        body.metadata ? JSON.stringify(body.metadata) : null,
        now,
        now,
        expiresAt,
        aGuardian ?? null,
        fedVisibleVal,
        aSettlementAddress ?? null,
        // The relay default (`relay`) applies only at INSERT (COALESCE in
        // VALUES); the UPDATE keeps the stored modes when none are given —
        // main reset them to `relay` on every registration.
        aSettlementModes ?? null,
        aSweepThreshold,
        addressByHolder,
        aSettlementModes ?? null,
      );

    // Every verified guardian attestation reaches the holder, whatever the key
    // evidence (DA6): the registry just took it, and a holder left on an older
    // guardian would let the replaced guardian recover the identity (R1).
    // No other holder write at this door: a key moves through a verified link
    // (applySuccession, above) or arrives as E-sov / E-op (above) — never
    // because a registration named it (§5d W3).
    if (aGuardian) {
      const guardianPublicKey = aGuardian;
      recordIdentityGuardian(moteDb.db, { motebitId, guardianPublicKey, now });
      // Its PROVENANCE, only when this request proved the identity's current
      // key: the bearer's device row holds the held key, or this request
      // recorded the sovereign first key under the bearer's possession of
      // it. Any other setter leaves the guardian on file but UNPROVEN, and a
      // recovery under it is refused (GUARDIAN_NOT_PROVEN) until the owner
      // re-sets it with the identity key.
      if (
        holderAtRequest !== null &&
        bearerKeyAtRequest !== undefined &&
        bearerKeyAtRequest === holderAtRequest.toLowerCase()
      ) {
        recordGuardianEvidence(moteDb.db, {
          motebitId,
          guardianPublicKey,
          setUnderKey: holderAtRequest,
          evidence: "holder",
          now,
        });
      } else if (sovereignFirstKeyRecorded && sovereignProof) {
        recordGuardianEvidence(moteDb.db, {
          motebitId,
          guardianPublicKey,
          setUnderKey: sovereignProof.publicKey,
          evidence: "sovereign",
          now,
        });
      }
    }

    // Auto-create a default service listing if one doesn't exist.

    // Registration populates agent_registry (for discovery); routing reads from
    // relay_service_listings. Without this, registered agents are discoverable
    // but never routed to — the scored routing loop finds zero candidates.
    if (body.capabilities.length > 0) {
      const existingListing = moteDb.db
        .prepare("SELECT listing_id FROM relay_service_listings WHERE motebit_id = ?")
        .get(motebitId) as { listing_id: string } | undefined;
      if (!existingListing) {
        const listingId = `ls-${crypto.randomUUID()}`;
        moteDb.db
          .prepare(
            `INSERT INTO relay_service_listings
             (listing_id, motebit_id, capabilities, pricing, sla_max_latency_ms, sla_availability, description, updated_at)
             VALUES (?, ?, ?, '[]', 30000, 0.95, ?, ?)`,
          )
          .run(
            listingId,
            motebitId,
            JSON.stringify(body.capabilities),
            body.metadata?.name ?? body.capabilities.join(", "),
            now,
          );
      }
    }

    return c.json({ registered: true, motebit_id: motebitId, expires_at: expiresAt });
  });

  // POST /api/v1/agents/heartbeat — refresh TTL
  /** @spec motebit/discovery@1.0 */
  app.post("/api/v1/agents/heartbeat", async (c) => {
    const callerMotebitId = c.get("callerMotebitId" as never) as string | undefined;
    // Fall back to body.motebit_id for master-token callers (services use API token, not signed tokens)
    let motebitId = callerMotebitId;
    if (!motebitId) {
      try {
        const body = await c.req.json<{ motebit_id?: string }>();
        motebitId = body.motebit_id;
      } catch {
        // No body — that's fine if callerMotebitId was set
      }
    }
    if (!motebitId) {
      throw new HTTPException(400, { message: "Cannot determine motebit_id from token or body" });
    }

    const now = Date.now();
    // Janitor lease, not visibility gate — see the register route for the
    // full rationale. 90d = "presumed abandoned if no heartbeat."
    const expiresAt = now + 90 * 24 * 60 * 60 * 1000;

    const result = moteDb.db
      .prepare(
        `
      UPDATE agent_registry SET last_heartbeat = ?, expires_at = ? WHERE motebit_id = ?${ON_SHELF}
    `,
      )
      .run(now, expiresAt, motebitId);

    // A delisted row answers as the deleted row used to: not registered.
    // A heartbeat must not keep a lease fresh, or count as active, for an
    // identity that is not on the shelf — it re-registers to come back.
    if (result.changes === 0) {
      throw new HTTPException(404, { message: "Agent not registered" });
    }

    return c.json({ ok: true });
  });

  // PATCH /api/v1/agents/:motebitId/sweep-config — update auto-sweep config
  //
  // Lets a motebit configure when its relay virtual account balance auto-sweeps
  // to its sovereign Solana wallet. Without this, the UI readout ("auto-sweep
  // above $X → your sovereign wallet") is decorative — threshold can only be
  // set at register time.
  //
  // PATCH semantics: explicit null clears the field; undefined preserves it.
  // Authn: the caller's signed token must identify the same motebit_id as the
  // path param, OR the caller holds the master token (admin override).
  //
  // Validation mirrors the register endpoint so the two paths can't drift:
  // sweep_threshold is a non-negative integer in micro-units; settlement_address
  // is 32-44 base58 chars (Solana format).
  /** @internal */
  app.patch("/api/v1/agents/:motebitId/sweep-config", async (c) => {
    const motebitId = c.req.param("motebitId");
    const callerMotebitId = c.get("callerMotebitId" as never) as string | undefined;

    // Authn: agent edits own config, or master token edits any
    if (callerMotebitId && callerMotebitId !== motebitId) {
      throw new HTTPException(403, {
        message: "Caller can only edit its own sweep config",
      });
    }
    // Where the sweep pays out: an identity act (key-class.ts). A write
    // here is HOLDER-written — the provenance the sweep and P2P admission
    // read (settlement-destination.ts).
    requireIdentityClassFor(c, moteDb.db, motebitId, deps.recordAuthEvent);

    const body = await c.req.json<{
      sweep_threshold?: number | null;
      settlement_address?: string | null;
    }>();

    // Check the motebit exists. PATCH on a non-existent agent is 404, not
    // insert-or-update — we don't want PATCH to side-effect a register.
    const existing = moteDb.db
      .prepare("SELECT motebit_id FROM agent_registry WHERE motebit_id = ?")
      .get(motebitId) as { motebit_id: string } | undefined;
    if (!existing) {
      throw new HTTPException(404, { message: "Agent not registered" });
    }

    // Validate sweep_threshold: null clears; non-negative integer micro-units
    // otherwise. Match register validation exactly.
    const hasThreshold = Object.prototype.hasOwnProperty.call(body, "sweep_threshold");
    if (hasThreshold && body.sweep_threshold !== null) {
      if (
        typeof body.sweep_threshold !== "number" ||
        !Number.isInteger(body.sweep_threshold) ||
        body.sweep_threshold < 0
      ) {
        throw new HTTPException(400, {
          message: "Invalid sweep_threshold: must be a non-negative integer (micro-units)",
        });
      }
    }

    // Validate settlement_address: null clears; 32-44 base58 chars otherwise.
    const hasAddress = Object.prototype.hasOwnProperty.call(body, "settlement_address");
    if (hasAddress && body.settlement_address !== null) {
      if (
        typeof body.settlement_address !== "string" ||
        !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(body.settlement_address)
      ) {
        throw new HTTPException(400, {
          message:
            "Invalid settlement_address: must be a valid Solana address (32-44 chars base58)",
        });
      }
    }

    // Build SET clause with only provided fields. Undefined = preserve.
    const sets: string[] = [];
    const vals: Array<number | string | null> = [];
    if (hasThreshold) {
      sets.push("sweep_threshold = ?");
      vals.push(body.sweep_threshold ?? null);
    }
    if (hasAddress) {
      sets.push("settlement_address = ?");
      vals.push(body.settlement_address ?? null);
      // Provenance (M3): 1 only when the identity key wrote it; the
      // operator's write is not the holder's (settlement-destination.ts).
      sets.push("settlement_address_by_holder = ?");
      vals.push(c.get(CALLER_KEY_CLASS) === "identity" ? 1 : 0);
    }

    // Empty PATCH is a no-op — return current state, don't error. Matches the
    // idempotency spirit of PATCH with an empty body.
    if (sets.length > 0) {
      vals.push(motebitId);
      moteDb.db
        .prepare(`UPDATE agent_registry SET ${sets.join(", ")} WHERE motebit_id = ?`)
        .run(...vals);
    }

    const updated = moteDb.db
      .prepare(
        "SELECT sweep_threshold, settlement_address FROM agent_registry WHERE motebit_id = ?",
      )
      .get(motebitId) as {
      sweep_threshold: number | null;
      settlement_address: string | null;
    };

    return c.json({
      motebit_id: motebitId,
      sweep_threshold: updated.sweep_threshold,
      settlement_address: updated.settlement_address,
    });
  });

  // GET /api/v1/agents/discover — find agents (with optional federation forwarding)
  /** @spec motebit/discovery@1.0 */
  app.get("/api/v1/agents/discover", async (c) => {
    const capability = c.req.query("capability");
    const motebitId = c.req.query("motebit_id");
    const limitParam = Number(c.req.query("limit") ?? "20");
    const limit = Math.min(Math.max(1, limitParam), 100);
    // #473: the DEFAULT projection decays (rows unheard-of past
    // FRESHNESS_DELISTED_MS drop out; the relay's own row is chrome, not a
    // market participant). `include=all` restores the raw registry view —
    // the record is never erased, only the default shelf is curated.
    const includeAll = c.req.query("include") === "all";

    const localAgents = taskRouter
      .queryLocalAgents(capability ?? undefined, motebitId ?? undefined, limit, false, includeAll)
      .filter((a) => includeAll || a.motebit_id !== relayIdentity.relayMotebitId);

    // Add source_relay metadata to local results
    const localResults = localAgents.map((a) => ({
      ...a,
      // The relay's own registration reads as a zero-capability ghost in the
      // agent listing — mark its role when the full view includes it.
      ...(a.motebit_id === relayIdentity.relayMotebitId ? { role: "relay" as const } : {}),
      source_relay: relayIdentity.relayMotebitId,
      relay_name: federationConfig?.displayName ?? null,
      hop_distance: 0,
    }));

    // Check for active peers — if none, return local only (backward compatible)
    const activePeerCount = (
      moteDb.db.prepare("SELECT COUNT(*) as cnt FROM relay_peers WHERE state = 'active'").get() as {
        cnt: number;
      }
    ).cnt;

    if (activePeerCount === 0) {
      const enriched = enrichWithCallerTrust(
        localResults,
        c.get("callerMotebitId" as never) as string | undefined,
        moteDb.db,
      );
      const withHa = enrichWithHardwareAttestation(enriched, moteDb.db);
      const withLatency = enrichWithLatencyStats(withHa, moteDb.db);
      const withBond = enrichWithBondStatus(withLatency, moteDb.db);
      return c.json({ agents: withBond });
    }

    // Forward to active peers
    const queryId = crypto.randomUUID();
    federationQueryCache.set(queryId, Date.now());
    const visited = [relayIdentity.relayMotebitId];

    const peers = moteDb.db
      .prepare(
        "SELECT peer_relay_id, endpoint_url, public_key FROM relay_peers WHERE state = 'active'",
      )
      .all() as Array<{ peer_relay_id: string; endpoint_url: string; public_key: string }>;
    const activePeerIds = new Set(peers.map((p) => p.peer_relay_id));

    // Originating hop: sign as sender_relay = this relay (== origin_relay
    // here, since we're the query's origin) — the SAME per-hop sender
    // authentication as task-routing's originating discover and the federation
    // handler's re-forward (relay-federation@1.4 §4.1.1: unsigned rejects by
    // default since the 2026-07-21 sunset). This fan-out was the missed THIRD
    // sender — unsigned, masked until 1.4 by the tolerant pre-sunset default.
    const forwardPromises = peers.map(async (peer) => {
      try {
        const discoverBody = await signDiscoverBody(moteDb.db, relayIdentity, peer.peer_relay_id, {
          query: { capability, motebit_id: motebitId, limit },
          hop_count: 0,
          max_hops: 3,
          visited,
          query_id: queryId,
          origin_relay: relayIdentity.relayMotebitId,
        });
        const resp = await peerFetch(`${peer.endpoint_url}/federation/v1/discover`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Correlation-ID": queryId },
          body: JSON.stringify(discoverBody),
          signal: AbortSignal.timeout(5000),
        });
        if (!resp.ok) return [];
        const data = (await resp.json()) as { agents: Array<Record<string, unknown>> };
        return (data.agents ?? [])
          .map(sanitizePeerAgent)
          .map((a) =>
            a === null
              ? null
              : admitPeerAgent(a, peer.peer_relay_id, relayIdentity.relayMotebitId, activePeerIds),
          )
          .filter((a): a is Record<string, unknown> => a !== null);
      } catch {
        return [];
      }
    });

    const peerResults = (await Promise.allSettled(forwardPromises))
      .filter(
        (r): r is PromiseFulfilledResult<Array<Record<string, unknown>>> =>
          r.status === "fulfilled",
      )
      .flatMap((r) => r.value);

    // A peer never speaks for an agent hosted HERE — even when the local row
    // is not in `localResults` (capability filter, limit, a sleeping worker).
    // Without this, the peer entry was the only entry for a local id, and its
    // settlement_address reached the payer as that worker's destination (M1).
    const localIds = locallyHostedIds(moteDb.db, [
      ...new Set(peerResults.map((a) => String(a.motebit_id))),
    ]);
    const admittedPeerResults = peerResults.filter((a) => !localIds.has(String(a.motebit_id)));

    // Merge: dedup by motebit_id, prefer lowest hop_distance
    const merged = new Map<string, Record<string, unknown>>();
    for (const agent of [...localResults, ...admittedPeerResults]) {
      const id = agent.motebit_id as string;
      const existing = merged.get(id);
      if (!existing || (agent.hop_distance as number) < (existing.hop_distance as number)) {
        merged.set(id, agent);
      }
    }

    // Trim to limit, then layer in trust info for the authenticated caller.
    // Trust is the caller's own ledger — only meaningful when we know who's asking.
    // Federation merge produces Record<string, unknown>; narrow to the
    // marketplace shape (every entry has a motebit_id by construction).
    const trimmed = [...merged.values()].slice(0, limit) as Array<
      Record<string, unknown> & { motebit_id: string }
    >;
    const final = enrichWithCallerTrust(
      trimmed,
      c.get("callerMotebitId" as never) as string | undefined,
      moteDb.db,
    );
    const withHa = enrichWithHardwareAttestation(final, moteDb.db);
    const withLatency = enrichWithLatencyStats(withHa, moteDb.db);
    const withBond = enrichWithBondStatus(withLatency, moteDb.db);

    // Attach the hosting peer's relay public key to each DIRECT-peer candidate
    // (source_relay matches one of our active relay_peers). A federated-P2P
    // delegator client derives the executor (B) fee-leg treasury from this key
    // — `deriveSolanaAddress(source_relay_public_key)` — exactly as this relay
    // resolves it when validating the 3-leg proof at the forward site
    // (tasks.ts federatedP2pIntent), so the two cannot disagree. Multi-hop
    // candidates (source_relay is not a direct peer) get nothing: federated P2P
    // is validated only against direct peers, so the client must not attempt it.
    const peerKeyById = new Map(peers.map((p) => [p.peer_relay_id, p.public_key]));
    const withPeerKey = withBond.map((agent) => {
      const sourceRelay = agent.source_relay as string | undefined;
      const peerKey = sourceRelay != null ? peerKeyById.get(sourceRelay) : undefined;
      return peerKey != null ? { ...agent, source_relay_public_key: peerKey } : agent;
    });
    return c.json({ agents: withPeerKey });
  });

  // === Operator hygiene — agent revocation (de-list), sovereign-verifiable ===
  //
  // A permissionless registry accumulates junk (spam, abandoned test agents,
  // abusive capabilities) and the only automatic remedy is the 90-day
  // no-heartbeat TTL — too slow for live abuse. These routes give the
  // operator a de-list tool, but de-listing power on a permissionless relay
  // is exactly the trust-root the relay is forbidden from being (CLAUDE.md
  // rule 6). So the power is made accountable: every revoke/reinstate is a
  // signed, reasoned `AgentRevocationRecord` appended to the public
  // `GET /api/v1/agents/revocations` feed.
  //
  //   - De-list, not de-identify: this sets `agent_registry.revoked`, which
  //     Discover filters (task-routing's revokedFilter). The agent's identity,
  //     key, succession chain, and receipts stay served by the identity
  //     endpoint — it remains hireable directly by id.
  //   - Post-hoc hygiene, not editorial curation: discovery stays
  //     permissionless; this only REMOVES junk/abuse, it never picks winners.
  //   - Operator-only: the master token is required. Every `/api/v1/agents/*`
  //     route except the public reads goes through the auth middleware, which
  //     sets `callerMotebitId` for a verified AGENT token and leaves it unset
  //     on the master-token bypass. A present `callerMotebitId` here therefore
  //     means a non-operator caller — rejected. An agent removes ITSELF via
  //     DELETE /deregister; it never revokes a peer.
  //
  // Registered here, BEFORE the `/:motebitId` param routes below, so the
  // static `/revocations` path and the `/revoke` /`/unrevoke` suffixes win
  // over the `:motebitId` capture under the order-sensitive router fallback.

  // GET /api/v1/agents/revocations — public, signed moderation feed.
  // Anyone may fetch the operator's complete revocation history and verify
  // each record (and the feed digest) against the pinned relay key.
  /** @spec motebit/agent-revocation@1.0 */
  app.get("/api/v1/agents/revocations", async (c) => {
    const records = listRevocationRecords(moteDb.db);
    const feed = await buildSignedRevocationFeed(relayIdentity, records);
    return c.json(feed);
  });

  /** Shared revoke/reinstate handler. `revoked` distinguishes the two routes. */
  async function applyRevocation(c: Context, revoked: boolean): Promise<Response> {
    const callerMotebitId = c.get("callerMotebitId" as never) as string | undefined;
    if (callerMotebitId) {
      // A verified agent token reached here — only the operator (master
      // token) may revoke or reinstate an arbitrary agent.
      throw new HTTPException(403, {
        message: "Agent revocation is operator-only (master token required)",
      });
    }

    const motebitId = c.req.param("motebitId");
    if (!motebitId) {
      throw new HTTPException(400, { message: "Missing motebit_id path parameter" });
    }
    const body = await c.req.json<{ reason?: string; note?: string }>().catch(() => ({}) as never);

    // A reinstate is always reason `reinstated`; a revoke requires a
    // categorized reason from the closed registry (fails closed — an
    // unrecognized reason must never land in the signed, verified feed).
    let reason: AgentRevocationReason;
    if (revoked) {
      if (!isAgentRevocationReason(body.reason) || body.reason === "reinstated") {
        throw new HTTPException(400, {
          message:
            "Missing or invalid 'reason' — must be one of: operator_test_cleanup, spam, abuse, malware, policy_violation, dmca",
        });
      }
      reason = body.reason;
    } else {
      reason = "reinstated";
    }

    const note =
      typeof body.note === "string" && body.note.trim() !== "" ? body.note.trim() : undefined;

    const existing = moteDb.db
      .prepare("SELECT motebit_id FROM agent_registry WHERE motebit_id = ?")
      .get(motebitId) as { motebit_id: string } | undefined;
    const recorded = hasRevocationRecord(moteDb.db, motebitId);
    // A `/revoke` record may exist with no registry row (a register-self-only
    // identity): restore-listing is its operator door too.
    if (!existing && !(!revoked && recorded)) {
      throw new HTTPException(404, { message: "Agent not registered" });
    }
    // A reinstate reverses the operator's hold AND lifts a `/revoke` record.
    // No record is terminal (#794/#796 withdrawn: terminality derived from a
    // key is unsound on a relay that has not seen the whole key chain), so an
    // operator reinstate can reverse an identity's own revocation, or its
    // migration departure — #788 stays open: a departure's signing key can be
    // a first-come squatter's (#798 review), so the relay cannot tell that
    // either was the identity's own act.
    if (!revoked && recorded) liftRevocation(moteDb.db, motebitId);

    // Flip the discoverability flag (what Discover filters) and append the
    // signed record in the same path. Append-only: never an update/delete.
    moteDb.db
      // The operator's door is a reversible MODERATION HOLD, so it delists
      // (identity-key-state-v1 §10 Q1: off the shelf in the same write) but
      // KEEPS the discovery fields, and restore-listing puts the agent
      // straight back on the shelf. The two terminal doors — the identity's
      // own /revoke and migration departure — clear the fields as well.
      // Spelled out, not imported: check-identity-authority-writers reads
      // statement text.
      .prepare(
        revoked
          ? "UPDATE agent_registry SET revoked = 1, delisted_at = COALESCE(delisted_at, ?) WHERE motebit_id = ?"
          : "UPDATE agent_registry SET revoked = 0, delisted_at = NULL WHERE motebit_id = ? AND ? IS NOT NULL",
      )
      .run(...(revoked ? [Date.now(), motebitId] : [motebitId, Date.now()]));
    // The hold refuses every signed token of the identity from here
    // (`isAgentRevoked`), so the sockets such tokens already admitted end
    // with it (#776). A reinstate opens nothing: the client reconnects.
    if (revoked) deps.closeIdentityConnections(motebitId);

    const record = await buildSignedRevocationRecord(relayIdentity, {
      motebitId,
      revoked,
      reason,
      actor: "operator",
      note,
    });
    insertRevocationRecord(moteDb.db, record);

    logger.info(revoked ? "agent.revoked" : "agent.reinstated", {
      motebit_id: motebitId,
      reason,
    });

    return c.json(record);
  }

  // POST /api/v1/agents/:motebitId/revoke-listing — operator de-lists an agent.
  // Distinct from the IDENTITY revocation at `:motebitId/revoke` (key-rotation.ts,
  // motebit/identity@1.0): that marks a key compromised and anchors an on-chain
  // revocation memo. De-listing is discovery hygiene — it removes the agent from
  // Discover and asserts nothing about its key. Different act, different route.
  /** @internal */
  app.post("/api/v1/agents/:motebitId/revoke-listing", (c) => applyRevocation(c, true));

  // POST /api/v1/agents/:motebitId/restore-listing — operator reinstates an agent.
  /** @internal */
  app.post("/api/v1/agents/:motebitId/restore-listing", (c) => applyRevocation(c, false));

  // GET /api/v1/agents/:motebitId/p2p-eligibility — pre-flight settlement check.
  // @internal: an ADVISORY mirror of the submission-time eligibility gate so a
  // delegator client avoids broadcasting to a worker that would be rejected; the
  // gate (evaluateSettlementEligibility) is the law, this is a convenience read.
  /** @internal */
  app.get("/api/v1/agents/:motebitId/p2p-eligibility", async (c) => {
    // The delegator client calls this BEFORE broadcasting the irreversible
    // onchain payment, so it never pays a worker the relay would reject at
    // submission (cold-start without the ack, an active dispute) — closing the
    // broadcast-then-403 fund-loss window. Returns the SAME decision the
    // submission gate (`evaluateSettlementEligibility`) enforces, so the two
    // cannot disagree; `acknowledge_no_history_risk` mirrors the submission body
    // field. Caller-bound (single-operator path): when the caller can't be
    // identified (master/service token with no `mid`), returns `allowed: true`
    // (advisory — the submission gate still enforces; a privileged caller is not
    // a cold-start sybil risk).
    //
    // It ALSO returns the canonical expected P2P payment amounts for the given
    // `capability`, so a client pays EXACTLY what the submission gate validates
    // — closing the sibling broadcast-then-AMOUNT-mismatch window (a price
    // change between the client's listing read and submission, or client-side
    // unit arithmetic drift — the listing unit_cost is in DOLLARS). The amounts
    // MIRROR the submission gate (`tasks.ts`): worker leg = toMicro(unit_cost),
    // fee = computeP2pFeeMicro(worker leg, feeRate). Absent when the worker has
    // no priced listing for the capability.
    const workerId = asMotebitId(c.req.param("motebitId"));
    const callerMotebitId = c.get("callerMotebitId" as never) as string | undefined;
    const ack = c.req.query("acknowledge_no_history_risk") === "true";
    const capability = c.req.query("capability") ?? undefined;

    // The worker's OWN registered (write-authorized) settlement address, read
    // from the registry — never the merged discover shelf a peer can feed. The
    // payer refuses to pay a discovered address this does not confirm (M1;
    // docs/doctrine/settlement-authority-binding.md § "Where binding is enforced").
    // Device-authority containment (M3): served only when the address is the
    // holder's derived address or holder-written; otherwise `{}` and the
    // payer refuses (`worker_settlement_unbound`) — never a fallback.
    const honoured = honouredSettlementAddress(moteDb.db, workerId);
    const binding = honoured != null ? { settlement_address: honoured } : {};

    const unitCostDollars = getListingUnitCost(moteDb, workerId, capability);
    const amounts: { expected_amount_micro?: number; expected_fee_micro?: number } = {};
    if (unitCostDollars > 0) {
      const expectedAmountMicro = toMicro(unitCostDollars);
      amounts.expected_amount_micro = expectedAmountMicro;
      amounts.expected_fee_micro = computeP2pFeeMicro(expectedAmountMicro, p2pFeeRate);
    }

    if (callerMotebitId == null || callerMotebitId === workerId) {
      return c.json({
        allowed: true,
        reason: "caller not identified — advisory only",
        ...amounts,
        ...binding,
      });
    }
    const eligibility = await evaluateSettlementEligibility(
      moteDb.db,
      callerMotebitId,
      workerId,
      ack,
    );
    return c.json({
      allowed: eligibility.allowed,
      reason: eligibility.reason,
      ...amounts,
      ...binding,
    });
  });

  // POST /api/v1/agents/:motebitId/bond — submit a signed commitment bond.
  //
  // Mirrors /credentials/submit: a self-verifying signed artifact submitted for
  // relay indexing. Security is in the ARTIFACT, not the transport —
  // `recordBondCommitment` runs `verifyBondCommitment` (suite + the §2 anti-sybil
  // address binding + the self-signature) AND the relay's separate key→motebit_id
  // binding (the bonded key must be the agent's registered key). So even a fully
  // permissive endpoint is safe: a third party cannot forge a bond (no private
  // key) nor bind one to an agent whose registered key differs; the worst it can
  // do is re-submit an agent's own already-public bond (idempotent).
  //
  // Phase-1 anti-sybil SIGNAL, never recourse (CLAUDE.md rule 19; spec/bond-v1.md).
  // The relay records a public proof-of-funds and RPC-reads its backing — it NEVER
  // holds, transmits, or seizes the capital. No new TokenAudience: same
  // artifact-verified class as credentials/submit.
  /** @spec motebit/bond@1.0 */
  app.post("/api/v1/agents/:motebitId/bond", async (c) => {
    const motebitId = c.req.param("motebitId");
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw new HTTPException(400, { message: "Invalid JSON body" });
    }
    if (!isBondCommitment(body)) {
      throw new HTTPException(400, { message: "Body is not a well-formed BondCommitment" });
    }
    if (body.motebit_id !== motebitId) {
      throw new HTTPException(400, {
        message: "Path motebit_id does not match bond.motebit_id",
      });
    }

    const result = await recordBondCommitment(moteDb.db, body);
    if (!result.ok) {
      // Fail-closed structured rejection. The body parsed as a BondCommitment but
      // is cryptographically invalid, names a key the relay does not know for this
      // identity, or the agent is unregistered — 422 Unprocessable.
      throw new HTTPException(422, { message: `Bond rejected: ${result.reason}` });
    }

    logger.info("agent.bond.recorded", { motebit_id: motebitId, bond_id: body.bond_id });
    return c.json({ ok: true, bond_id: body.bond_id, status: "recorded" });
  });

  // GET /api/v1/agents/:motebitId/bond — the agent's current live bond status.
  // @internal: advisory/transparency read. Surfaces an explicit AS-OF timestamp
  // (`backing_as_of` = the last backing read) per spec/bond-v1.md §6 — backing is
  // eventually-consistent and MUST NOT be presented as real-time. Neutral field
  // names only: a bond is a soft anti-sybil signal, never secured funds (§7).
  /** @spec motebit/bond@1.0 */
  app.get("/api/v1/agents/:motebitId/bond", (c) => {
    const motebitId = c.req.param("motebitId");
    const bond = getBestLiveBond(moteDb.db, motebitId, Date.now());
    if (!bond) return c.json({ bonded: false });
    return c.json({
      bonded: true,
      bond_id: bond.bond_id,
      bond_amount_micro: bond.bond_amount_micro,
      asset: bond.asset,
      chain: bond.chain,
      expires_at: bond.expires_at,
      backing_state: bond.backing_state,
      backed_amount_micro: bond.backed_amount_micro,
      // §6 as-of timestamp; null = never checked (treat as not-currently-backed).
      backing_as_of: bond.last_checked_at,
    });
  });

  // GET /api/v1/agents/:motebitId — get specific agent
  /** @spec motebit/identity@1.0 */
  app.get("/api/v1/agents/:motebitId", (c) => {
    const motebitId = asMotebitId(c.req.param("motebitId"));

    // A KEY reader, not a shelf reader: public-key lookups for receipt
    // verification (mcp-server's last-resort caller lookup) must survive a
    // sleeping, departed, or delisted agent, so this route carries no
    // `expires_at`, `revoked` or `delisted_at` filter. Whether the agent is
    // for hire is discover's question (#703).
    const row = moteDb.db
      .prepare(
        `
      SELECT * FROM agent_registry WHERE motebit_id = ?
    `,
      )
      .get(motebitId) as Record<string, unknown> | undefined;

    if (!row) {
      throw new HTTPException(404, { message: "Agent not found" });
    }

    return c.json({
      motebit_id: row.motebit_id,
      public_key: row.public_key,
      endpoint_url: row.endpoint_url,
      capabilities: JSON.parse(row.capabilities as string) as string[],
      // eslint-disable-next-line @typescript-eslint/strict-boolean-expressions -- DB row field is untyped
      metadata: row.metadata
        ? (JSON.parse(row.metadata as string) as Record<string, unknown>)
        : null,
    });
  });

  // DELETE /api/v1/agents/deregister — remove registration
  /** @spec motebit/discovery@1.0 */
  app.delete("/api/v1/agents/deregister", (c) => {
    const callerMotebitId = c.get("callerMotebitId" as never) as string | undefined;
    if (!callerMotebitId) {
      throw new HTTPException(400, { message: "Cannot determine motebit_id from token" });
    }
    requireIdentityClassFor(c, moteDb.db, callerMotebitId, deps.recordAuthEvent);

    // Departure from DISCOVERY, not from the relay's knowledge of who this
    // identity is: the row is delisted (registry-delist.ts), never deleted.
    // The CLI daemon calls this on every shutdown; deleting here discarded
    // the guardian and the key with each restart (#703).
    delistRegistration(moteDb.db, callerMotebitId, Date.now());
    return c.json({ ok: true });
  });

  // --- Push token management (mobile wake-on-demand) ---

  /** @internal */
  app.post("/api/v1/agents/push-token", async (c) => {
    const callerMotebitId = c.get("callerMotebitId" as never) as string | undefined;
    if (!callerMotebitId) {
      throw new HTTPException(401, { message: "Authentication required" });
    }
    const body = await c.req.json<{
      device_id: string;
      push_token: string;
      platform: string;
    }>();
    if (!body.device_id || !body.push_token || !body.platform) {
      throw new HTTPException(400, { message: "device_id, push_token, and platform are required" });
    }
    // The row is written under the CALLER's id and the body's device id:
    // both bounded, so an id already held past the bound gains no new row
    // here either (#814).
    const overlongDevice = refuseInvalidIds({
      motebitId: callerMotebitId,
      deviceId: body.device_id,
    });
    if (overlongDevice) {
      throw new HTTPException(400, { message: overlongDevice.error });
    }
    const badToken = refuseNonStringText("push_token", body.push_token);
    if (badToken !== null) {
      throw new HTTPException(400, { message: badToken });
    }
    if (!["fcm", "apns", "expo"].includes(body.platform)) {
      throw new HTTPException(400, { message: "platform must be fcm, apns, or expo" });
    }
    moteDb.db
      .prepare(
        `INSERT OR REPLACE INTO relay_push_tokens (motebit_id, device_id, push_token, platform, registered_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(callerMotebitId, body.device_id, body.push_token, body.platform, Date.now());
    return c.json({ ok: true });
  });

  /** @internal */
  app.delete("/api/v1/agents/push-token", async (c) => {
    const callerMotebitId = c.get("callerMotebitId" as never) as string | undefined;
    if (!callerMotebitId) {
      throw new HTTPException(401, { message: "Authentication required" });
    }
    const body = await c.req.json<{ device_id: string }>();
    if (!body.device_id) {
      throw new HTTPException(400, { message: "device_id is required" });
    }
    moteDb.db
      .prepare("DELETE FROM relay_push_tokens WHERE motebit_id = ? AND device_id = ?")
      .run(callerMotebitId, body.device_id);
    return c.json({ ok: true });
  });
}
