/**
 * Task routing functions extracted from index.ts.
 *
 * Provides fetchPeerEdges, buildCandidateProfiles, fetchFederatedCandidates,
 * and queryLocalAgents — all DB-backed helpers used by task submission,
 * market candidate endpoints, graph query endpoints, and federation discovery.
 */

import type { CandidateProfile, TaskRequirements } from "@motebit/market";
import { aggregateCredentialReputation, aggregateHardwareAttestation } from "@motebit/market";
import type { ObservedTaskCount, ReputationVC, TrustVC } from "@motebit/market";
import type {
  CapabilityPrice,
  AgentTrustRecord,
  SettlementEligibility,
  OutboundUrlOptions,
} from "@motebit/sdk";
import { checkOutboundUrl } from "@motebit/sdk";
import { asMotebitId, asListingId, AgentTrustLevel } from "@motebit/sdk";
import { trustLevelToScore } from "@motebit/market";
import { verifySovereignBinding } from "@motebit/crypto";
import type { SolanaRpcAdapter } from "@motebit/wallet-solana";
import type { ListingId } from "@motebit/sdk";
import {
  getBestLiveBond,
  workerInFlightP2pCostMicro,
  markBondBacking,
  BOND_BACKING_STALENESS_MS,
} from "./bond-store.js";
import {
  hexPublicKeyToDidKey,
  didKeyToPublicKey,
  bytesToHex,
  mintAudienceToken,
  sha256,
} from "@motebit/encryption";
import {
  TASK_DISPATCH_AUDIENCE,
  MCP_CALL_AUDIENCE,
  REFERENCE_MCP_CALL_TOKEN_TTL_MS,
} from "@motebit/protocol";
import type { DatabaseDriver } from "@motebit/persistence";
import type { RelayIdentity, FederationConfig, PeerFetch } from "./federation.js";
import { defaultPeerFetch, readPeerRow, signDiscoverBody, writePeerRow } from "./federation.js";
import { CircuitBreaker } from "@motebit/circuit-breaker";
import type { CircuitBreakerConfig, CircuitBreakerState } from "@motebit/circuit-breaker";
import { createLogger } from "./logger.js";
import { UNSETTLED_CLAIM_IN_ARCHIVE, UNSETTLED_CLAIM_IN_QUEUE } from "./task-queue.js";
import { ON_SHELF, ON_SHELF_PREDICATE } from "./registry-delist.js";
import { identityKey, verificationKeyFor } from "./identity-keys.js";
import { localFreeFor } from "./free-for.js";
import { settlementAddressHonoured } from "./settlement-destination.js";
import {
  readBoundReputationCredentialsForRouting,
  readBoundTrustCredentialsForRouting,
} from "./credential-store.js";

const logger = createLogger({ service: "relay", module: "task-routing" });

/** The page size the origin asks a peer's discovery for (`fetchFederatedCandidates`). */
export const DISCOVER_PAGE_LIMIT = 20;
const circuitBreakerLogger = createLogger({ service: "relay", module: "circuit-breaker" });

/**
 * Freshness bands for agent liveness. Computed from `last_heartbeat` age
 * at query time, exposed on every discovery response. Render hint only —
 * routing still considers dormant/cold candidates; wake-on-delegation
 * takes care of reachability. Keep the thresholds as named constants so
 * drift between server, tests, and UI copy stays easy to audit.
 */
export const FRESHNESS_AWAKE_MS = 6 * 60 * 1000; // one heartbeat cycle (5m) + slack
export const FRESHNESS_RECENT_MS = 30 * 60 * 1000; // missed a cycle, still likely reachable
export const FRESHNESS_DORMANT_MS = 24 * 60 * 60 * 1000; // asleep but wakeable

/**
 * Liveness decay on the DEFAULT discovery projection (#473). A row whose
 * last sign of life (heartbeat, else registration) is older than this drops
 * out of BROWSE results — probe residue (`probe.invalid`), dead tunnel
 * endpoints, and abandoned registrations stop being the marketplace's first
 * impression. The RECORD persists (dissolution-spectrum: the default
 * projection decays, the ledger doesn't — the 90-day janitor is the only
 * remover), a directed `motebit_id` lookup still finds the row, and
 * `include=all` on /discover restores the full view. NEVER a registration
 * gate — open registration is by-design; sybil resistance lives at the
 * first-person trust layer (agents-as-first-person-trust-graph).
 */
export const FRESHNESS_DELISTED_MS = 7 * 24 * 60 * 60 * 1000; // a week unheard-of ⇒ off the default shelf

export type AgentFreshness = "awake" | "recently_seen" | "dormant" | "cold";

export /**
 * Pull the self-asserted display name out of registration metadata.
 * Trimmed + capped server-side (64 chars) so a hostile registration can't
 * bloat discover responses; render-side framing (claim, never a verified
 * handle) is the surfaces' job per agents-as-first-person-trust-graph §3.
 */
function extractDisplayName(metadataJson: string | null): string | null {
  if (metadataJson == null || metadataJson.length === 0) return null;
  try {
    const meta = JSON.parse(metadataJson) as Record<string, unknown>;
    const name = meta["display_name"];
    if (typeof name !== "string") return null;
    const trimmed = name.trim();
    return trimmed.length > 0 ? trimmed.slice(0, 64) : null;
  } catch {
    return null;
  }
}

function computeFreshness(lastSeenAt: number, now: number): AgentFreshness {
  const ageMs = now - lastSeenAt;
  if (ageMs < FRESHNESS_AWAKE_MS) return "awake";
  if (ageMs < FRESHNESS_RECENT_MS) return "recently_seen";
  if (ageMs < FRESHNESS_DORMANT_MS) return "dormant";
  return "cold";
}

/**
 * A federated candidate's listing (#923 PR 3a). `pricing` is what the peer's
 * discover response carried, or `null` when it carried none (`null`, or no
 * `pricing` key: the peer has no listing for the agent, or skipped a malformed
 * one). Null is UNKNOWN, and an unknown price is not free (`peerFreeFor`):
 * it is never read as `[]`. The listing itself is kept, so its
 * `capabilities` still drive multi-capability narrowing. Every reader of
 * `pricing` must handle null (`pricing?.find(...)`).
 */
export type FederatedListing = Omit<NonNullable<CandidateProfile["listing"]>, "pricing"> & {
  pricing: CapabilityPrice[] | null;
};
/** A candidate profile discovered through a peer relay. */
export type FederatedCandidateProfile = Omit<CandidateProfile, "listing"> & {
  listing: FederatedListing | null;
};
/** One federated candidate, as `fetchFederatedCandidates` returns it. */
export interface FederatedCandidate {
  profile: FederatedCandidateProfile;
  _source_relay_endpoint: string;
  /**
   * Remote worker's onchain settlement address (Solana base58), null if
   * undeclared. Carried from federated discovery so the origin relay can
   * validate the delegator's direct-P2P payment leg to a cross-relay worker
   * (cross-operator P2P funding — the relay never transmits).
   */
  _settlement_address: string | null;
  _public_key: string | null;
}

/**
 * Capability MEMBERSHIP for a routing request's local listing candidates
 * (#923 PR 3a, §4.1): every required capability, the agent's LATEST listing
 * row only (the row `getListingUnitCost` prices), on the shelf and not
 * revoked, and NO `LIMIT` — price is decided after, in TypeScript
 * (`localFreeFor`), and any limit applies to what is left. One builder, read
 * by Phase 1 (`buildCandidateProfiles` with `requiredCaps`) and by the
 * admission check (`routingRequestAdmissible`). Bind: each capability.
 */
export function listingMembershipSql(capCount: number): string {
  const caps = Array.from(
    { length: capCount },
    () => "AND EXISTS (SELECT 1 FROM json_each(l.capabilities) WHERE value = ?)",
  ).join(" ");
  return `SELECT l.*, r.public_key, r.last_heartbeat, r.guardian_public_key, r.endpoint_url AS agent_endpoint_url
           FROM relay_service_listings l
           LEFT JOIN agent_registry r ON l.motebit_id = r.motebit_id
           WHERE l.listing_id = (SELECT l2.listing_id FROM relay_service_listings l2 WHERE l2.motebit_id = l.motebit_id ORDER BY l2.updated_at DESC LIMIT 1)
             ${caps}
             AND r.${ON_SHELF_PREDICATE} AND (r.revoked IS NULL OR r.revoked = 0)`;
}

/**
 * Capability MEMBERSHIP for Phase 3's registry set (#923 PR 3a, §4.1): main's
 * set (live, with an MCP endpoint, on the shelf) narrowed to agents whose
 * registry capabilities hold EVERY required capability — never only the
 * first. Each row carries the agent's LATEST listing `pricing` (null when it
 * has none) for `localFreeFor`. Bind: `now`, then each capability. No LIMIT.
 */
export function registryMembershipSql(capCount: number): string {
  const caps = Array.from(
    { length: capCount },
    () => "AND EXISTS (SELECT 1 FROM json_each(r.capabilities) WHERE value = ?)",
  ).join(" ");
  return `SELECT r.motebit_id, r.endpoint_url,
             (SELECT l.pricing FROM relay_service_listings l WHERE l.motebit_id = r.motebit_id ORDER BY l.updated_at DESC LIMIT 1) AS pricing
           FROM agent_registry r
           WHERE r.expires_at > ? AND r.endpoint_url != '' AND r.${ON_SHELF_PREDICATE}
             ${caps}`;
}

/**
 * A task's candidate query (#923 PR 3a). With `requiredCaps`, membership is
 * every capability on the latest listing row with no LIMIT
 * (`listingMembershipSql`); `freeOnly` (a routing request) then keeps only
 * workers `localFreeFor` every capability, and `limit` applies last.
 */
export interface CandidateQuery {
  requiredCaps: readonly string[];
  freeOnly: boolean;
}

export interface TaskRouterDeps {
  db: DatabaseDriver;
  relayIdentity: RelayIdentity;
  federationConfig?: FederationConfig;
  circuitBreakerConfig?: Partial<CircuitBreakerConfig>;
  /** The peer transport (`PeerFetch`); omitted, the global `fetch`. */
  peerFetch?: PeerFetch;
}

export interface TaskRouter {
  fetchPeerEdges(): Array<{
    from: string;
    to: string;
    kind: "evidence" | "traversed";
    weight: {
      trust: number;
      cost: number;
      latency: number;
      reliability: number;
      regulatory_risk: number;
    };
  }>;
  buildCandidateProfiles(
    capabilityFilter?: string,
    maxBudget?: number,
    limit?: number,
    callerMotebitId?: string,
    opts?: CandidateQuery,
  ): { profiles: CandidateProfile[]; requirements: TaskRequirements };
  fetchFederatedCandidates(
    requiredCaps: string[],
    callerMotebitId?: string,
  ): Promise<{
    candidates: FederatedCandidate[];
    federationEdges: Array<{
      from: string;
      to: string;
      kind: "evidence" | "traversed";
      weight: {
        trust: number;
        cost: number;
        latency: number;
        reliability: number;
        regulatory_risk: number;
      };
    }>;
    peerRelayNodes: Array<{
      peerRelayId: string;
      trust: number;
      latency: number;
      reliability: number;
    }>;
    /**
     * ACTIVE peers whose discovery did not answer (#923 PR 3a): a transport
     * error or timeout, a non-2xx, an unreadable body, or a closed circuit.
     * A peer that answered — even with no candidates — is not here. The bound,
     * stated: a peer counts as failed only while it is `active`. A failed
     * discovery feeds the circuit breaker, and the call that opens a peer's
     * circuit also suspends it, so a persistently down peer is suspended
     * after a few failures and then dropped from the active-peer read: from
     * then on the relay treats it as absent (no failure, so no 503), until it
     * is active again. Never fatal to routing; admission reads it
     * (`routingRequestAdmissible`).
     */
    failedPeers: string[];
    /**
     * Active peers that answered with a FULL page (`DISCOVER_PAGE_LIMIT`
     * agents or more). The peer applies its limit before any filter the
     * origin needs (multi-capability, price), so a full page is not known to
     * be complete: admission treats such a peer as unknown, like a failed one,
     * unless a free candidate was found (#923 PR 3a, §4.1 "no LIMIT before
     * the filter"). Routing ignores it.
     */
    incompletePeers: string[];
  }>;
  queryLocalAgents(
    capability?: string,
    motebitId?: string,
    limit?: number,
    federatedOnly?: boolean,
    includeDelisted?: boolean,
  ): Array<{
    motebit_id: string;
    public_key: string;
    did?: string;
    endpoint_url: string;
    capabilities: string[];
    metadata: Record<string, unknown> | null;
  }>;
  /**
   * Record a federation forward result (success or failure) for circuit breaker evaluation.
   * On failure, increments failed_forwards and suspends the peer if the failure rate
   * exceeds the threshold (3+ consecutive failures or >50% failure rate over last 10).
   */
  recordPeerForwardResult(peerEndpoint: string, success: boolean): void;
  /**
   * Check if forwarding to a peer is allowed by the circuit breaker.
   * Returns false when the circuit is OPEN and the reset timeout hasn't elapsed.
   */
  canForward(peerEndpoint: string): boolean;
  /**
   * Get circuit breaker state for a specific peer (observability).
   */
  getCircuitBreakerState(peerEndpoint: string): CircuitBreakerState;
  /**
   * Get circuit breaker states for all tracked peers (observability).
   */
  getAllCircuitBreakerStates(): Map<string, CircuitBreakerState>;
  /**
   * Reset a peer's circuit breaker state (manual intervention).
   */
  resetCircuitBreaker(peerEndpoint: string): void;
}

export function createTaskRouter(deps: TaskRouterDeps): TaskRouter {
  const { db, relayIdentity } = deps;
  const peerFetch = deps.peerFetch ?? defaultPeerFetch;
  const circuitBreaker = new CircuitBreaker({
    config: deps.circuitBreakerConfig,
    logger: circuitBreakerLogger,
  });

  // Helper: fetch recent delegation edges for multi-hop routing.
  function fetchPeerEdges(): Array<{
    from: string;
    to: string;
    kind: "evidence" | "traversed";
    weight: {
      trust: number;
      cost: number;
      latency: number;
      reliability: number;
      regulatory_risk: number;
    };
  }> {
    try {
      const rows = db
        .prepare(
          `SELECT from_motebit_id, to_motebit_id, trust, cost, latency_ms, reliability, regulatory_risk
           FROM relay_delegation_edges
           WHERE recorded_at > ?
           ORDER BY recorded_at DESC LIMIT 500`,
        )
        .all(Date.now() - 30 * 24 * 60 * 60 * 1000) as Array<{
        from_motebit_id: string;
        to_motebit_id: string;
        trust: number;
        cost: number;
        latency_ms: number;
        reliability: number;
        regulatory_risk: number;
      }>;
      return rows.map((row) => ({
        from: row.from_motebit_id,
        to: row.to_motebit_id,
        // A recorded delegation is EVIDENCE (vouching); this task will not
        // traverse it, so its price/latency never price the new hire.
        kind: "evidence" as const,
        weight: {
          trust: row.trust,
          cost: row.cost,
          latency: row.latency_ms,
          reliability: row.reliability,
          regulatory_risk: row.regulatory_risk,
        },
      }));
    } catch {
      return [];
    }
  }

  function buildCandidateProfiles(
    capabilityFilter?: string,
    maxBudget?: number,
    limit = 20,
    callerMotebitId?: string,
    opts?: CandidateQuery,
  ): { profiles: CandidateProfile[]; requirements: TaskRequirements } {
    const now = Date.now();

    // Query service listings, optionally filtered by capability. A listing
    // whose agent row is delisted or revoked is not a candidate (#703): the
    // listing outlives the shelf by up to seven days, and before delisting a
    // deleted row made the LEFT JOIN yield nulls, which is what kept a
    // departed worker out of the ranking. (`r.delisted_at IS NULL` is also
    // true for a listing with no registry row, as before.)
    // `last_heartbeat` is pulled so the candidate's freshness can drive
    // `is_online` instead of the old `expires_at > now` gate (which
    // created a visibility deadlock with Fly.io auto_stop).
    let listingRows: Array<Record<string, unknown>>;
    if (opts != null && opts.requiredCaps.length > 0) {
      // A task's candidates (#923 PR 3a): membership in SQL, price here, the
      // limit last, so a free worker past the first `limit` priced listings
      // is still found.
      const caps = opts.requiredCaps;
      const members = db.prepare(listingMembershipSql(caps.length)).all(...caps) as Array<
        Record<string, unknown>
      >;
      listingRows = members
        .filter((row) => !opts.freeOnly || localFreeFor(row.pricing as string | null, caps))
        .slice(0, limit);
    } else if (capabilityFilter) {
      listingRows = db
        .prepare(
          `SELECT l.*, r.public_key, r.last_heartbeat, r.guardian_public_key, r.endpoint_url AS agent_endpoint_url
           FROM relay_service_listings l
           LEFT JOIN agent_registry r ON l.motebit_id = r.motebit_id
           WHERE EXISTS (SELECT 1 FROM json_each(l.capabilities) WHERE value = ?)
             AND r.${ON_SHELF_PREDICATE} AND (r.revoked IS NULL OR r.revoked = 0)
           LIMIT ?`,
        )
        .all(capabilityFilter, limit) as Array<Record<string, unknown>>;
    } else {
      listingRows = db
        .prepare(
          `SELECT l.*, r.public_key, r.last_heartbeat, r.guardian_public_key, r.endpoint_url AS agent_endpoint_url
           FROM relay_service_listings l
           LEFT JOIN agent_registry r ON l.motebit_id = r.motebit_id
           WHERE r.${ON_SHELF_PREDICATE} AND (r.revoked IS NULL OR r.revoked = 0)
           LIMIT ?`,
        )
        .all(limit) as Array<Record<string, unknown>>;
    }

    // Batch-fetch latency stats for all candidates in one query
    const latencyStmt = db.prepare(
      `SELECT latency_ms FROM relay_latency_stats
       WHERE remote_motebit_id = ?
       ORDER BY recorded_at DESC LIMIT 100`,
    );

    const issuerTrustStmt = callerMotebitId
      ? db.prepare(
          `SELECT trust_level FROM agent_trust WHERE motebit_id = ? AND remote_motebit_id = (
             SELECT motebit_id FROM agent_registry WHERE public_key = ? LIMIT 1
           )`,
        )
      : null;

    // Revocation check for credential aggregation — filters out revoked VCs.
    const revokedStmt = db.prepare(
      "SELECT 1 FROM relay_revoked_credentials WHERE credential_id = ?",
    );
    function checkRevoked(credentialId: string): boolean {
      return revokedStmt.get(credentialId) != null;
    }

    function getIssuerTrust(issuerDid: string): number {
      if (!callerMotebitId || !issuerTrustStmt) return 0.3;
      try {
        const pubBytes = didKeyToPublicKey(issuerDid);
        const pubHex = bytesToHex(pubBytes);
        const row = issuerTrustStmt.get(callerMotebitId, pubHex) as
          { trust_level: string } | undefined;
        if (!row) return 0.1;
        return trustLevelToScore(row.trust_level);
      } catch {
        return 0.3; // Fallback for non-did:key issuers or lookup failures
      }
    }

    const profiles: CandidateProfile[] = listingRows.map((row) => {
      const mid = row.motebit_id as string;
      // `is_online` now means "is this candidate's freshness good enough
      // to route without a wake delay?" — awake/recently_seen pass as
      // online; dormant/cold fall through but remain rankable. Wake-on-
      // delegation (see `forwardTaskViaMcp`) will wake them before MCP
      // init if selected.
      const lastHeartbeat = row.last_heartbeat as number | null;
      const isOnline =
        lastHeartbeat != null &&
        (computeFreshness(lastHeartbeat, now) === "awake" ||
          computeFreshness(lastHeartbeat, now) === "recently_seen");

      const latencyRows = latencyStmt.all(mid) as Array<{ latency_ms: number }>;
      let latencyStats: { avg_ms: number; p95_ms: number; sample_count: number } | null = null;
      if (latencyRows.length > 0) {
        const vals = latencyRows.map((r) => r.latency_ms);
        const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
        const sorted = [...vals].sort((a, b) => a - b);
        const p95Idx = Math.min(Math.ceil(sorted.length * 0.95) - 1, sorted.length - 1);
        latencyStats = { avg_ms: avg, p95_ms: sorted[p95Idx]!, sample_count: vals.length };
      }

      const capabilities = JSON.parse(row.capabilities as string) as string[];
      const pricing = JSON.parse(row.pricing as string) as CapabilityPrice[];

      // Fetch caller's trust record for this candidate (enables semiring routing).
      // Uses raw DB query (sync) to stay in the synchronous .map() context.
      let trust_record: AgentTrustRecord | null = null;
      if (callerMotebitId) {
        const trustRow = db
          .prepare(`SELECT * FROM agent_trust WHERE motebit_id = ? AND remote_motebit_id = ?`)
          .get(callerMotebitId, mid) as Record<string, unknown> | undefined;
        if (trustRow) {
          trust_record = {
            motebit_id: asMotebitId(trustRow.motebit_id as string),
            remote_motebit_id: asMotebitId(trustRow.remote_motebit_id as string),
            trust_level: trustRow.trust_level as string as AgentTrustLevel,
            public_key: trustRow.public_key as string | undefined,
            first_seen_at: trustRow.first_seen_at as number,
            last_seen_at: trustRow.last_seen_at as number,
            interaction_count: trustRow.interaction_count as number,
            successful_tasks: (trustRow.successful_tasks as number | null) ?? 0,
            failed_tasks: (trustRow.failed_tasks as number | null) ?? 0,
            notes: trustRow.notes as string | undefined,
          };
        }
      }

      // Aggregate peer-issued credentials for this candidate
      let credential_reputation: CandidateProfile["credential_reputation"];
      try {
        // Peer-issued reputation VCs for this candidate, only those their named
        // issuer signed (credential-store.ts). The issuer trust callback resolves
        // did:key URIs to trust scores from agent_trust.
        const credRows = readBoundReputationCredentialsForRouting(db, mid);
        if (credRows.length > 0) {
          const vcs = credRows
            .map((r) => {
              try {
                return JSON.parse(r.credential_json) as ReputationVC;
              } catch {
                return null;
              }
            })
            .filter((vc): vc is ReputationVC => vc != null);
          if (vcs.length > 0) {
            credential_reputation =
              containedReputation(db, mid, vcs, getIssuerTrust, checkRevoked) ?? undefined;
          }
        }
      } catch {
        // Best-effort: credential aggregation failure doesn't block routing
      }

      // Aggregate peer-issued AgentTrustCredentials carrying hardware_attestation.
      // Drives the hardware-attestation dimension of routing edges via
      // graph-routing.ts:setEdge — peer-verified claims dominate self-attestation.
      let hardware_attestation_aggregate: CandidateProfile["hardware_attestation_aggregate"];
      try {
        // Peer-issued AgentTrustCredentials carrying `hardware_attestation`
        // claims (phase 1 of the hardware-attestation peer flow). The aggregator
        // filters self-issued claims by the same rule as reputation; only
        // peer-verified claims drive routing.
        const trustRows = readBoundTrustCredentialsForRouting(db, mid);
        if (trustRows.length > 0) {
          const vcs = trustRows
            .map((r) => {
              try {
                return JSON.parse(r.credential_json) as TrustVC;
              } catch {
                return null;
              }
            })
            .filter((vc): vc is TrustVC => vc != null);
          if (vcs.length > 0) {
            hardware_attestation_aggregate =
              containedHardwareAttestation(db, mid, vcs, getIssuerTrust, checkRevoked) ?? undefined;
          }
        }
      } catch {
        // Best-effort: hardware-attestation aggregation failure doesn't block routing
      }

      return {
        motebit_id: asMotebitId(mid),
        trust_record,
        listing: {
          listing_id: asListingId(row.listing_id as string),
          motebit_id: asMotebitId(mid),
          capabilities,
          pricing,
          sla: {
            max_latency_ms: row.sla_max_latency_ms as number,
            availability_guarantee: row.sla_availability as number,
          },
          description: row.description as string,
          pay_to_address: (row.pay_to_address as string | null) ?? undefined,
          // Device-authority containment (M3): written by the identity key.
          ...(row.pay_to_address != null
            ? { pay_to_address_verified: row.pay_to_by_holder === 1 }
            : {}),
          regulatory_risk: (row.regulatory_risk as number | null) ?? undefined,
          updated_at: row.updated_at as number,
        },
        latency_stats: latencyStats,
        is_online: isOnline,
        credential_reputation,
        hardware_attestation_aggregate,
        guardian_public_key: (row.guardian_public_key as string | null) ?? undefined,
        endpoint_url: (row.agent_endpoint_url as string | null) ?? undefined,
      } satisfies CandidateProfile;
    });

    const requirements: TaskRequirements = {
      required_capabilities:
        opts != null && opts.requiredCaps.length > 0
          ? [...opts.requiredCaps]
          : capabilityFilter
            ? [capabilityFilter]
            : [],
      max_budget: maxBudget,
    };

    return { profiles, requirements };
  }

  /**
   * Fetch candidate profiles from active peer relays via federation discovery.
   * Returns candidates, federation topology edges (peerRelay → agent), and peer
   * relay node metadata so the caller can build selfId → peerRelay edges.
   * The semiring graph composes trust multiplicatively along paths automatically —
   * chain_trust is left undefined on federated profiles.
   */
  async function fetchFederatedCandidates(
    requiredCaps: string[],
    _callerMotebitId?: string,
  ): Promise<{
    candidates: FederatedCandidate[];
    federationEdges: Array<{
      from: string;
      to: string;
      kind: "evidence" | "traversed";
      weight: {
        trust: number;
        cost: number;
        latency: number;
        reliability: number;
        regulatory_risk: number;
      };
    }>;
    peerRelayNodes: Array<{
      peerRelayId: string;
      trust: number;
      latency: number;
      reliability: number;
    }>;
    failedPeers: string[];
    incompletePeers: string[];
  }> {
    const peers = db
      .prepare(
        "SELECT peer_relay_id, endpoint_url, trust_score FROM relay_peers WHERE state = 'active'",
      )
      .all() as Array<{ peer_relay_id: string; endpoint_url: string; trust_score: number }>;

    if (peers.length === 0) {
      return {
        candidates: [],
        federationEdges: [],
        peerRelayNodes: [],
        failedPeers: [],
        incompletePeers: [],
      };
    }
    // Active peers whose discovery did not answer, and those whose answer
    // filled the page (see the interface). Routing stays best-effort;
    // admission reads both.
    const failedPeers: string[] = [];
    const incompletePeers: string[] = [];

    const queryId = crypto.randomUUID();
    const visited = [relayIdentity.relayMotebitId];

    // Collect peer relay nodes for the caller to create selfId → peerRelayId edges
    const peerRelayNodes: Array<{
      peerRelayId: string;
      trust: number;
      latency: number;
      reliability: number;
    }> = [];

    const allFederationEdges: Array<{
      from: string;
      to: string;
      kind: "evidence" | "traversed";
      weight: {
        trust: number;
        cost: number;
        latency: number;
        reliability: number;
        regulatory_risk: number;
      };
    }> = [];

    const promises = peers.map(async (peer) => {
      // Skip peers whose circuit breaker is OPEN (not yet ready for probing)
      if (!circuitBreaker.canForward(peer.endpoint_url)) {
        logger.info("federation.discover.circuit_open", {
          peerRelay: peer.endpoint_url,
          peerId: peer.peer_relay_id,
        });
        // Believed unreachable in practice (an equivalent mutant):
        // `recordPeerForwardResult` suspends a peer in the same call that
        // opens its circuit, so the active-peer read above no longer returns
        // it. Kept so an open circuit on a still-active peer can never read
        // as a complete answer.
        failedPeers.push(peer.peer_relay_id);
        return [];
      }

      try {
        // Originating hop: sign as sender_relay = this relay (== origin_relay
        // here, since we're the query's origin). relay-federation@1.3 §4.1.
        const discoverBody = await signDiscoverBody(db, relayIdentity, peer.peer_relay_id, {
          query: { capability: requiredCaps[0], limit: DISCOVER_PAGE_LIMIT },
          hop_count: 0,
          max_hops: 1, // Only one hop for task routing candidates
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
        if (!resp.ok) {
          failedPeers.push(peer.peer_relay_id);
          return [];
        }
        const data = (await resp.json()) as {
          agents: Array<{
            motebit_id: string;
            capabilities: string[];
            public_key?: string;
            endpoint_url?: string;
            source_relay?: string;
            // Per-capability pricing from the peer's service listing. The peer's
            // discover handler spreads it from queryLocalAgents; without carrying
            // it here the origin relay can't price (and thus can't settle) a
            // cross-relay paid task — the §7 settlement chain stays inert.
            pricing?: Array<{
              capability: string;
              unit_cost: number;
              currency: string;
              per: "task" | "tool_call" | "token";
            }> | null;
            // Worker's onchain settlement address (the peer's discover handler
            // spreads it from queryLocalAgents). Carried here so the origin relay
            // can validate the delegator's direct-P2P payment leg to this remote
            // worker — the cross-operator P2P funding model (relay never transmits).
            settlement_address?: string | null;
          }>;
        };
        if (data.agents == null || data.agents.length === 0) return [];
        // A full page may have been cut before the filters the origin needs.
        if (data.agents.length >= DISCOVER_PAGE_LIMIT) incompletePeers.push(peer.peer_relay_id);

        const MAX_CANDIDATES_PER_PEER = 50;
        const agents = (data.agents ?? []).slice(0, MAX_CANDIDATES_PER_PEER);
        const locallyHosted = new Set(
          agents.length === 0
            ? []
            : (
                db
                  .prepare(
                    `SELECT motebit_id FROM agent_registry
                     WHERE motebit_id IN (${agents.map(() => "?").join(",")})
                       AND (revoked IS NULL OR revoked = 0)${ON_SHELF}`,
                  )
                  .all(...agents.map((a) => a.motebit_id)) as Array<{ motebit_id: string }>
              ).map((r) => r.motebit_id),
        );

        const peerTrust = peer.trust_score ?? 0.5;

        // Register this peer relay as a node for the topology
        peerRelayNodes.push({
          peerRelayId: peer.peer_relay_id,
          trust: peerTrust,
          latency: 200, // Default cross-relay latency estimate
          reliability: 0.99,
        });

        const results: FederatedCandidate[] = [];

        for (const agent of agents) {
          // Filter to agents matching ALL required capabilities
          if (requiredCaps.length > 1) {
            if (!requiredCaps.every((cap) => agent.capabilities?.includes(cap))) continue;
          }
          // Skip agents that are local (already covered by local candidate search)
          if (agent.source_relay === relayIdentity.relayMotebitId) continue;
          // A peer never speaks for an agent hosted HERE (on the shelf, not
          // revoked — rule 9's locality), whatever host it
          // claims: forwarding a local worker's task (and budget) to the peer,
          // or validating its peer-asserted settlement address, would let the
          // peer redirect it (M1; docs/doctrine/settlement-authority-binding.md).
          if (locallyHosted.has(agent.motebit_id)) continue;

          // Create peerRelayId → agentId edge for the semiring graph.
          // Default agent trust 0.5 since peer relay doesn't expose per-agent trust in discovery.
          allFederationEdges.push({
            from: peer.peer_relay_id,
            to: agent.motebit_id,
            // The task really forwards through the peer relay: a traversed hop.
            kind: "traversed" as const,
            weight: {
              trust: 0.5,
              cost: 0,
              latency: 0,
              reliability: 0.99,
              regulatory_risk: 0,
            },
          });

          results.push({
            profile: {
              motebit_id: asMotebitId(agent.motebit_id),
              trust_record: null, // No local trust record for remote agents
              listing: {
                // Synthetic listing from discovery — capabilities AND pricing
                // come from the peer's discover response (queryLocalAgents
                // spreads pricing). Carrying pricing here is what lets the origin
                // relay set a budget and initiate the §7 settlement chain for a
                // cross-relay paid task. Pricing the peer did not report (null,
                // or no key) stays NULL: unknown, never `[]`, which would read
                // as an unpriced (free) agent (#923 PR 3a, `peerFreeFor`).
                listing_id: `federated-${agent.motebit_id}` as unknown as ListingId,
                motebit_id: asMotebitId(agent.motebit_id),
                capabilities: agent.capabilities ?? [],
                pricing: agent.pricing ?? null,
                sla: { max_latency_ms: 5000, availability_guarantee: 0.99 },
                description: "",
                updated_at: Date.now(),
              },
              latency_stats: null, // No local latency data for remote agents
              is_online: true, // Peer discovery returned them, assume available
              // The peer's vouch for its own agent (the trust of the
              // peer → agent leg); the graph composes it with OUR trust in
              // the peer along the planned route self → peer → agent.
              chain_trust: 0.5,
              // Discovery through a peer does not make the agent directly
              // dispatchable: the routing graph carries no self → agent edge,
              // and dispatch forwards to THIS peer (the planned route names it).
              reachable_via: peer.peer_relay_id,
            },
            _source_relay_endpoint: peer.endpoint_url,
            _settlement_address: agent.settlement_address ?? null,
            // The peer-forwarded worker key. UNTRUSTED as-is (a malicious peer
            // forges it) — the federated pay-to seam binds it: it is authoritative
            // only when it sovereign-binds to the worker's motebit_id AND the
            // settlement address derives from it. docs/doctrine/settlement-authority-binding.md.
            _public_key: agent.public_key ?? null,
          });
        }
        return results;
      } catch {
        // Record discover failure for circuit breaker evaluation
        recordPeerForwardResult(peer.endpoint_url, false);
        failedPeers.push(peer.peer_relay_id);
        return []; // Best-effort: peer failure doesn't block local routing
      }
    });

    const settled = await Promise.allSettled(promises);
    const MAX_TOTAL_FEDERATED = 100;
    const candidates = settled
      .filter((r): r is PromiseFulfilledResult<FederatedCandidate[]> => r.status === "fulfilled")
      .flatMap((r) => r.value)
      .slice(0, MAX_TOTAL_FEDERATED);

    return {
      candidates,
      federationEdges: allFederationEdges,
      peerRelayNodes,
      failedPeers,
      incompletePeers,
    };
  }

  // Helper: query local agent_registry -- shared by discover endpoint and federation handler
  //
  // Returns the canonical "marketplace card" shape: identity + capabilities +
  // pricing (when a service listing exists) + last_seen_at. Trust info is layered
  // in by the discover endpoint based on the authenticated caller; queryLocalAgents
  // itself is caller-agnostic so federation peers receive consistent data.
  function queryLocalAgents(
    capability?: string,
    motebitId?: string,
    limit = 20,
    /** When true, exclude agents with federation_visible = 0 (cross-relay privacy opt-out). */
    federatedOnly = false,
    /** When true, browse results include rows past FRESHNESS_DELISTED_MS
     * (the `include=all` escape hatch — #473). Directed motebit_id lookups
     * always see the full record regardless. */
    includeDelisted = false,
  ): Array<{
    motebit_id: string;
    public_key: string;
    did?: string;
    endpoint_url: string;
    capabilities: string[];
    metadata: Record<string, unknown> | null;
    /** Per-capability pricing (from relay_service_listings), null if no listing exists. */
    pricing: Array<{ capability: string; unit_cost: number; currency: string; per: string }> | null;
    /**
     * Worker's onchain settlement address (Solana base58), null if undeclared.
     * Exposed so a delegator's client can build the direct P2P payment leg to a
     * worker discovered cross-relay (the cross-operator P2P funding model — the
     * relay never transmits; the delegator pays the worker directly).
     */
    settlement_address: string | null;
    /**
     * Worker's opted-in settlement modes (comma-joined: "p2p", "relay", or
     * "p2p,relay"), null if undeclared. Surfaced alongside `settlement_address`
     * so a delegator's client can tell which workers accept direct P2P payment
     * — the federated P2P client filters discovery candidates on `p2p` ∈ modes.
     * Without this the client's P2P path never finds a payable worker and
     * silently falls back to relay-mode.
     */
    settlement_modes: string | null;
    /** Last heartbeat timestamp from agent_registry. */
    last_seen_at: number;
    /**
     * Liveness discriminant derived from `last_heartbeat` age at query time.
     * - `awake` — within one heartbeat cycle + slack (< 6 min)
     * - `recently_seen` — missed a cycle, still likely reachable (< 30 min)
     * - `dormant` — asleep but wake-on-delegation should reach it (< 24 h)
     * - `cold` — long asleep, wake latency uncertain (≥ 24 h)
     * Render hint only; routing still considers dormant/cold candidates.
     */
    freshness: "awake" | "recently_seen" | "dormant" | "cold";
  }> {
    const now = Date.now();
    // Filter out revoked entries and federation opt-outs when appropriate.
    // No `expires_at > now` filter: discoverability is a protocol property,
    // not a heartbeat property. `last_heartbeat` drives the freshness
    // discriminant below, which is a render hint for the caller.
    // …and delisted rows (departed, lease lapsed, or revoked — one predicate,
    // registry-delist.ts): the row is kept for its key state, not for hire.
    const revokedFilter = ` AND (revoked IS NULL OR revoked = 0)${ON_SHELF}`;
    const fedFilter = federatedOnly
      ? " AND (federation_visible IS NULL OR federation_visible != 0)"
      : "";
    // Liveness decay on BROWSE queries only (#473): the default projection
    // hides rows unheard-of for FRESHNESS_DELISTED_MS — last heartbeat, or
    // registration time for rows that never heartbeated (probe residue).
    // Directed motebit_id lookups below never carry this filter: the ghost
    // problem is the browse shelf, not the record.
    const delistCutoff = Math.floor(now - FRESHNESS_DELISTED_MS);
    const staleFilter = includeDelisted
      ? ""
      : ` AND COALESCE(NULLIF(last_heartbeat, 0), registered_at, 0) >= ${delistCutoff}`;

    let rows: Array<Record<string, unknown>>;

    if (capability && motebitId) {
      rows = db
        .prepare(
          `
        SELECT * FROM agent_registry
        WHERE motebit_id = ?
          AND EXISTS (SELECT 1 FROM json_each(capabilities) WHERE value = ?)${revokedFilter}${fedFilter}
        LIMIT ?
      `,
        )
        .all(motebitId, capability, limit) as Array<Record<string, unknown>>;
    } else if (capability) {
      rows = db
        .prepare(
          `
        SELECT * FROM agent_registry
        WHERE EXISTS (SELECT 1 FROM json_each(capabilities) WHERE value = ?)${revokedFilter}${fedFilter}${staleFilter}
        LIMIT ?
      `,
        )
        .all(capability, limit) as Array<Record<string, unknown>>;
    } else if (motebitId) {
      rows = db
        .prepare(
          `
        SELECT * FROM agent_registry WHERE motebit_id = ?${revokedFilter}${fedFilter} LIMIT ?
      `,
        )
        .all(motebitId, limit) as Array<Record<string, unknown>>;
    } else {
      rows = db
        .prepare(
          `
        SELECT * FROM agent_registry WHERE 1=1${revokedFilter}${fedFilter}${staleFilter} LIMIT ?
      `,
        )
        .all(limit) as Array<Record<string, unknown>>;
    }

    // Batch-fetch service listings for these agents in one query — avoids N+1
    const ids = rows.map((r) => r.motebit_id as string);
    const listingByAgent = new Map<
      string,
      Array<{ capability: string; unit_cost: number; currency: string; per: string }>
    >();
    const descriptionByAgent = new Map<string, string>();
    if (ids.length > 0) {
      const placeholders = ids.map(() => "?").join(",");
      const listingRows = db
        .prepare(
          `SELECT motebit_id, pricing, description FROM relay_service_listings WHERE motebit_id IN (${placeholders})`,
        )
        .all(...ids) as Array<{ motebit_id: string; pricing: string; description: string | null }>;
      for (const lr of listingRows) {
        try {
          const parsed = JSON.parse(lr.pricing) as Array<{
            capability: string;
            unit_cost: number;
            currency: string;
            per: string;
          }>;
          listingByAgent.set(lr.motebit_id, parsed);
        } catch {
          // Malformed listing — skip; agent will appear with pricing=null
        }
        // Listing description — "Used in discovery UIs" per the
        // agent-service-listing schema; server-side cap keeps a hostile
        // listing from bloating every discover response.
        if (lr.description != null && lr.description.trim().length > 0) {
          descriptionByAgent.set(lr.motebit_id, lr.description.trim().slice(0, 200));
        }
      }
    }

    return rows.map((r) => {
      const pk = r.public_key as string;
      let agentDid: string | undefined;
      try {
        if (pk) agentDid = hexPublicKeyToDidKey(pk);
      } catch {
        // Non-fatal
      }
      const id = r.motebit_id as string;
      const lastSeen = (r.last_heartbeat as number | null) ?? (r.registered_at as number);
      return {
        motebit_id: id,
        public_key: pk,
        did: agentDid,
        endpoint_url: r.endpoint_url as string,
        capabilities: JSON.parse(r.capabilities as string) as string[],
        // eslint-disable-next-line @typescript-eslint/strict-boolean-expressions -- DB row field is untyped
        metadata: r.metadata ? (JSON.parse(r.metadata as string) as Record<string, unknown>) : null,
        pricing: listingByAgent.get(id) ?? null,
        // Self-asserted display name (registration metadata) + listing
        // description, surfaced top-level so every surface adapter gets
        // them without parsing metadata. Both are CLAIMS (trust-graph §3)
        // — capped server-side; federated peers on older code simply omit
        // them (additive-optional).
        display_name: extractDisplayName(r.metadata as string | null),
        description: descriptionByAgent.get(id) ?? null,
        // Device-authority containment (M3, settlement-destination.ts): only
        // an address this relay would itself pay is served — the holder's
        // derived address or a holder-written one; a device-written address
        // (or any address of a holder-less agent) is served as null. Read by
        // `/api/v1/agents/discover` and `/federation/v1/discover` alike.
        settlement_address: settlementAddressHonoured(
          db,
          id,
          r.settlement_address as string | null,
          r.settlement_address_by_holder as number | null,
        )
          ? (r.settlement_address as string)
          : null,
        settlement_modes: (r.settlement_modes as string | null) ?? null,
        last_seen_at: lastSeen,
        freshness: computeFreshness(lastSeen, now),
      };
    });
  }

  // Circuit breaker: delegates to the three-state CircuitBreaker class.
  // Also updates DB counters for observability (operator console).

  function recordPeerForwardResult(peerEndpoint: string, success: boolean): void {
    // Counter columns only (relay-federation@1.5 §3.1: never authority); the
    // statements are literal so the peer-row writer scan can read them.
    if (success) {
      db.prepare(
        "UPDATE relay_peers SET successful_forwards = successful_forwards + 1 WHERE endpoint_url = ?",
      ).run(peerEndpoint);
    } else {
      db.prepare(
        "UPDATE relay_peers SET failed_forwards = failed_forwards + 1 WHERE endpoint_url = ?",
      ).run(peerEndpoint);
    }

    if (success) {
      circuitBreaker.recordSuccess(peerEndpoint);
      // Reset failed_forwards counter on success for DB-level observability.
      db.prepare(
        "UPDATE relay_peers SET failed_forwards = 0 WHERE endpoint_url = ? AND state = 'active'",
      ).run(peerEndpoint);
    } else {
      circuitBreaker.recordFailure(peerEndpoint);

      // Sync DB state: when circuit opens, mark peer as suspended in DB
      // so heartbeat and other DB-querying code sees the suspension. This is
      // the relay's own observation of the peer, so it goes through the one
      // writer as `observed` (relay-federation@1.5 §3.1: away from `active`
      // only, never the endpoint), compare-and-set against the row as read —
      // a row re-pointed or re-confirmed since is left alone.
      const cbState = circuitBreaker.getState(peerEndpoint);
      if (cbState.state === "open") {
        const peer = db
          .prepare(
            "SELECT peer_relay_id FROM relay_peers WHERE endpoint_url = ? AND state = 'active'",
          )
          .get(peerEndpoint) as { peer_relay_id: string } | undefined;
        const before = peer ? readPeerRow(db, peer.peer_relay_id) : undefined;
        if (
          before &&
          before.state === "active" &&
          before.endpoint_url === peerEndpoint &&
          writePeerRow(
            db,
            before,
            { op: "update", row: { ...before, state: "suspended" } },
            "observed",
          )
        ) {
          logger.warn("circuit_breaker.peer_suspended", {
            peerId: before.peer_relay_id,
            peerEndpoint,
          });
        }
      }
    }
  }

  function canForward(peerEndpoint: string): boolean {
    return circuitBreaker.canForward(peerEndpoint);
  }

  function getCircuitBreakerState(peerEndpoint: string): CircuitBreakerState {
    return circuitBreaker.getState(peerEndpoint);
  }

  function getAllCircuitBreakerStates(): Map<string, CircuitBreakerState> {
    return circuitBreaker.getAllStates();
  }

  function resetCircuitBreaker(peerEndpoint: string): void {
    circuitBreaker.reset(peerEndpoint);
    // The breaker only. A suspended peer's row returns to `active` on a
    // message verified under its stored key (its heartbeat, or this relay's
    // heartbeat it acknowledges) — never on a local reset
    // (relay-federation@1.5 §3.1, peer row authority).
    db.prepare("UPDATE relay_peers SET failed_forwards = 0 WHERE endpoint_url = ?").run(
      peerEndpoint,
    );
  }

  return {
    fetchPeerEdges,
    buildCandidateProfiles,
    fetchFederatedCandidates,
    queryLocalAgents,
    recordPeerForwardResult,
    canForward,
    getCircuitBreakerState,
    getAllCircuitBreakerStates,
    resetCircuitBreaker,
  };
}

// ---------------------------------------------------------------------------
// HTTP MCP Task Forwarding
// ---------------------------------------------------------------------------

/** JSON-RPC response shape from MCP tool calls. */
interface McpJsonRpcResponse {
  id: number;
  result?: {
    content?: Array<{ type: string; text: string }>;
  };
  error?: { code: number; message: string };
}

/** Minimal receipt fields needed to validate ingestion. */
export interface ReceiptCandidate {
  motebit_id: string;
  signature: string;
  task_id?: string;
  status?: string;
  result?: string;
  [key: string]: unknown;
}

function isReceiptCandidate(v: unknown): v is ReceiptCandidate {
  if (v == null || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return typeof r.signature === "string" && typeof r.motebit_id === "string";
}

/**
 * Lifetime of a relay-signed task dispatch token. Long enough to cover a
 * cold-start wake + the MCP forward (≤ 30 s init + 120 s call) and a
 * delegator that submits then calls the worker directly; short enough that
 * a leaked token is worthless within minutes. The worker refuses a second
 * execution of the same task id regardless of TTL.
 */
export const TASK_DISPATCH_TOKEN_TTL_MS = 15 * 60 * 1000;

/** Hex SHA-256 of the admitted prompt — the `digest` claim on a dispatch token. */
export async function taskPromptDigest(prompt: string): Promise<string> {
  return bytesToHex(await sha256(new TextEncoder().encode(prompt)));
}

/**
 * Mint the relay-signed per-task ADMISSION artifact (`aud: "task:dispatch"`,
 * `mid` = the worker the task is dispatched to, `sub` = the relay task id,
 * `digest` = SHA-256 of the admitted prompt). Attached to the relay's own MCP
 * forward, or returned to a submitter the relay did not dispatch for — exactly
 * one presenter per admission — so a worker that admits work only through its
 * relay can verify offline, against the pinned relay key, that THIS work
 * cleared submission (payment proof, balance hold, or an explicit carve-out)
 * before it spends anything. Doctrine: `docs/doctrine/task-admission.md`.
 */
export async function mintTaskDispatchToken(
  relayIdentity: RelayIdentity,
  workerMotebitId: string,
  taskId: string,
  prompt: string,
  /** Clock for `iat`/`exp` — injected so a re-mint on replay is stamped by the same clock that judged the old token expired. */
  nowMs?: number,
): Promise<string> {
  const { token } = await mintAudienceToken(
    {
      mid: workerMotebitId,
      did: relayIdentity.did,
      aud: TASK_DISPATCH_AUDIENCE,
      sub: taskId,
      digest: await taskPromptDigest(prompt),
      ttlMs: TASK_DISPATCH_TOKEN_TTL_MS,
      ...(nowMs != null ? { nowMs } : {}),
    },
    relayIdentity.privateKey,
  );
  return token;
}

/**
 * Mint the relay's OWN transport bearer for one HTTP request to a worker's
 * MCP endpoint (#981): `aud: "mcp:call"`, `sub` = the worker, signed by the
 * relay key, a fresh `jti`, a 60 s lifetime. The worker serves it as its
 * relay only because it verifies under the PINNED relay key, and accepts it
 * once.
 *
 * This is the only relay transport credential. The `task:dispatch` token is
 * an admission record — the relay also hands it to a submitter that presents
 * the task itself — so it must never double as proof that the caller is the
 * relay. Nothing but `forwardTaskViaMcp` receives this token: it is minted
 * per request inside the forward and never returned in a response body.
 */
export async function mintRelayMcpBearer(
  relayIdentity: RelayIdentity,
  workerMotebitId: string,
): Promise<string> {
  const { token } = await mintAudienceToken(
    {
      mid: relayIdentity.relayMotebitId,
      did: relayIdentity.did,
      aud: MCP_CALL_AUDIENCE,
      sub: workerMotebitId,
      ttlMs: REFERENCE_MCP_CALL_TOKEN_TTL_MS,
    },
    relayIdentity.privateKey,
  );
  return token;
}

/**
 * Forward a task to an agent's MCP endpoint via HTTP StreamableHTTP.
 * Called as fire-and-forget when no WebSocket connection is available.
 * On success, stores the receipt in the task queue for polling.
 */
/** Whether a fetch failed because its connection was refused (nothing was sent). */
function connectionRefused(err: unknown): boolean {
  for (let e: unknown = err, d = 0; e != null && d < 4; e = (e as { cause?: unknown }).cause, d++) {
    if ((e as { code?: unknown }).code === "ECONNREFUSED") return true;
  }
  return false;
}

export async function forwardTaskViaMcp(
  endpointUrl: string,
  taskId: string,
  prompt: string,
  agentId: string,
  /**
   * Retired (#890 r8): the forward never writes the queue entry — the
   * answer is `answerTask`'s alone, reached through `onReceipt`. Kept
   * positionally so call sites and tests do not shift.
   */
  _taskQueue: Map<string, { task: { status: string }; receipt?: unknown }>,
  logger: {
    info: (msg: string, ctx: Record<string, unknown>) => void;
    warn: (msg: string, ctx: Record<string, unknown>) => void;
  },
  /**
   * Retired: the relay's master token is NEVER sent to a worker endpoint.
   * Kept positionally so existing call sites and tests do not shift; any
   * value passed here is ignored. The relay authenticates as itself with
   * `mintBearer` below (a relay-signed `mcp:call` token per request),
   * which the worker verifies under its pinned relay key.
   */
  _retiredApiToken?: string,
  /** Ingests the receipt; answers `true` only when ingestion accepted it. */
  onReceipt?: (receipt: ReceiptCandidate) => Promise<boolean>,
  /** Relay-signed admission artifact for THIS worker + task (`mintTaskDispatchToken`) — the `dispatch_token` argument, never the bearer (#981). */
  dispatchToken?: string,
  /** Outbound URL law (`buildOutboundPolicy`); absent ⇒ literals + names only. */
  outboundPolicy?: OutboundUrlOptions,
  /**
   * Mints the transport bearer for ONE HTTP request — the relay's own
   * `mcp:call` token bound to this worker (`mintRelayMcpBearer`). Called once
   * per request: the worker accepts each token once. Absent ⇒ the forward is
   * refused before any socket opens (there is nothing to authenticate with).
   */
  mintBearer?: () => Promise<string>,
  /**
   * Called with `"sent"` immediately before the `tools/call` request — the
   * only request that can run the task — goes out, and with `"refused"`
   * when that request's connection was refused (ECONNREFUSED: no byte of it
   * reached the worker). A forward that ends with no `"sent"`, or whose
   * last report is `"refused"`, provably never ran the task (one task, one
   * body: `TaskClaims.forwardEnded`); anything after `"sent"` may have.
   */
  onCall?: (phase: "sent" | "refused") => void,
): Promise<void> {
  // Re-check at CONNECT time, not only at registration: the registry row is
  // months old by the time a task arrives, and this forward carries a bearer.
  const outbound = await checkOutboundUrl(endpointUrl, outboundPolicy);
  if (!outbound.ok) {
    logger.warn("task.mcp_forward_refused", {
      correlationId: taskId,
      agent: agentId,
      endpoint: endpointUrl,
      reason: outbound.reason,
    });
    return;
  }
  if (dispatchToken == null) {
    logger.warn("task.mcp_forward_refused", {
      correlationId: taskId,
      agent: agentId,
      endpoint: endpointUrl,
      reason: "no_dispatch_token",
    });
    return;
  }
  if (mintBearer == null) {
    logger.warn("task.mcp_forward_refused", {
      correlationId: taskId,
      agent: agentId,
      endpoint: endpointUrl,
      reason: "no_relay_bearer",
    });
    return;
  }
  const mcpEndpoint = endpointUrl.endsWith("/mcp") ? endpointUrl : `${endpointUrl}/mcp`;
  const mcpHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  // The relay authenticates AS ITSELF with a relay-signed mcp:call token bound
  // to this worker, minted fresh for EVERY request (the worker accepts each
  // once). Never the master token — before 2026-09-13 any registered endpoint
  // received the relay's admin credential on its first forwarded task — and
  // never the dispatch token, which is an admission record the relay may also
  // hand to a submitter (#981; docs/doctrine/task-admission.md §"The relay
  // authenticates as itself"). A worker on an older @motebit/mcp-server
  // answers 401, which is logged loudly below.
  const authed = async (): Promise<Record<string, string>> => ({
    ...mcpHeaders,
    Authorization: `Bearer motebit:${await mintBearer()}`,
  });

  // Wake-on-delegation: Fly.io `auto_stop_machines = "stop"` services
  // require an HTTP GET to trigger auto-start. MCP POSTs don't wake
  // them — a cold machine returns 503 and the task fails. Hit `/health`
  // first (5s budget — Fly cold-start is ~3-5s). Fail-open: if the
  // wake call errors we still try MCP init, whose 30s timeout absorbs
  // residual cold-start latency. The service's /health handler also
  // calls `ensureRegistered()` (packages/mcp-server/src/index.ts:1110),
  // so a successful wake also refreshes the registry entry.
  try {
    await fetch(`${endpointUrl}/health`, {
      method: "GET",
      signal: AbortSignal.timeout(5000),
    });
  } catch (wakeErr) {
    logger.warn("task.agent_wake_attempted", {
      correlationId: taskId,
      agent: agentId,
      endpoint: endpointUrl,
      error: wakeErr instanceof Error ? wakeErr.message : String(wakeErr),
    });
  }

  try {
    // Step 1: Initialize MCP session
    const initResp = await fetch(mcpEndpoint, {
      method: "POST",
      headers: await authed(),
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "initialize",
        id: 1,
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "relay-forward", version: "1.0.0" },
        },
      }),
      // 30s timeout: Fly.io auto_stop machines need ~3-5s cold start before
      // the MCP server is ready. 10s was too tight for cold start + TLS + init.
      signal: AbortSignal.timeout(30000),
    });
    // Fail LOUD on a non-2xx init (auth 401, cold-start 503, …). Without this
    // the handshake sails on through `notifications/initialized` and
    // `tools/call`, `parseMcpResponse` returns null, and the function returns
    // with NO receipt and NO log — the exact silent-swallow that masked the
    // 2026-07-13 conformance auth failure (worker's MOTEBIT_AUTH_TOKEN unset ⇒
    // no inbound verifier ⇒ 401 on every forward) for hours. A paid task's
    // dispatch failure must always leave a trail.
    if (!initResp.ok) {
      const detail = await initResp.text().catch(() => "");
      logger.warn("task.mcp_forward_failed", {
        correlationId: taskId,
        agent: agentId,
        endpoint: mcpEndpoint,
        step: "initialize",
        status: initResp.status,
        detail: detail.slice(0, 200),
      });
      return;
    }
    const sessionId = initResp.headers.get("mcp-session-id");
    if (sessionId) mcpHeaders["Mcp-Session-Id"] = sessionId;

    // Step 2: Send initialized notification
    await fetch(mcpEndpoint, {
      method: "POST",
      headers: await authed(),
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      signal: AbortSignal.timeout(5000),
    });

    // Step 3: Call motebit_task
    const callHeaders = await authed();
    onCall?.("sent");
    const taskResp = await fetch(mcpEndpoint, {
      method: "POST",
      headers: callHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "tools/call",
        id: 2,
        params: {
          name: "motebit_task",
          arguments: {
            prompt,
            relay_task_id: taskId,
            ...(dispatchToken != null ? { dispatch_token: dispatchToken } : {}),
          },
        },
      }),
      signal: AbortSignal.timeout(120000),
    }).catch((callErr: unknown) => {
      if (connectionRefused(callErr)) onCall?.("refused");
      throw callErr;
    });

    if (!taskResp.ok) {
      const detail = await taskResp.text().catch(() => "");
      logger.warn("task.mcp_forward_failed", {
        correlationId: taskId,
        agent: agentId,
        endpoint: mcpEndpoint,
        step: "tools/call",
        status: taskResp.status,
        detail: detail.slice(0, 200),
      });
      return;
    }

    // Step 4: Parse JSON-RPC response (SSE or plain JSON)
    const mcpResult = await parseMcpResponse(taskResp, 2);

    // Step 5: Extract and ingest receipt
    if (mcpResult?.result?.content) {
      const textContent = mcpResult.result.content.find((c) => c.type === "text");
      if (textContent?.text) {
        const receiptData = extractReceipt(textContent.text);
        if (
          receiptData &&
          (receiptData.motebit_id !== agentId || receiptRelayTaskId(receiptData) !== taskId)
        ) {
          // The relay presented this task to ONE worker (#890 r5): a receipt
          // signed by any other identity is not that worker's result. It is
          // neither stored (the delegator's poll would read it) nor ingested
          // (ingestion verifies against the receipt's OWN signer, so a
          // foreign signed failure would otherwise stand as the task's).
          // Nor is a receipt the worker bound to ANOTHER task (#890 r6):
          // the answer to this presentation names this task or nothing.
          logger.warn("task.mcp_forward_receipt_not_from_worker", {
            correlationId: taskId,
            agent: agentId,
            signer: receiptData.motebit_id,
            boundTo: receiptRelayTaskId(receiptData),
            endpoint: mcpEndpoint,
          });
        } else if (receiptData) {
          // The answer is decided by the relay's one chokepoint (`answerTask`,
          // reached through `onReceipt` → ingestion, #890 r8): this forward
          // never writes the entry. It reports the forward completed only on
          // a positive `true` — no callback, a refusal, or a throw is never
          // acceptance (#890 r8 P3).
          let ingested = false;
          if (onReceipt != null) {
            try {
              ingested = (await onReceipt(receiptData)) === true;
            } catch (settlementErr) {
              logger.warn("task.mcp_forward_settlement_failed", {
                correlationId: taskId,
                agent: agentId,
                error:
                  settlementErr instanceof Error ? settlementErr.message : String(settlementErr),
              });
            }
          }
          if (ingested) {
            logger.info("task.mcp_forward_completed", {
              correlationId: taskId,
              agent: agentId,
              endpoint: mcpEndpoint,
            });
          } else {
            logger.warn("task.mcp_forward_receipt_not_taken", {
              correlationId: taskId,
              agent: agentId,
              endpoint: mcpEndpoint,
              hasIngestion: onReceipt != null,
            });
          }
        } else {
          logger.warn("task.mcp_forward_receipt_invalid", {
            correlationId: taskId,
            agent: agentId,
            endpoint: mcpEndpoint,
            textPreview: textContent.text.slice(0, 200),
          });
        }
      }
    }
  } catch (err: unknown) {
    logger.warn("task.mcp_forward_failed", {
      correlationId: taskId,
      agent: agentId,
      endpoint: mcpEndpoint,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

async function parseMcpResponse(
  resp: Response,
  expectedId: number,
): Promise<McpJsonRpcResponse | null> {
  const ct = resp.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream")) {
    const text = await resp.text();
    for (const line of text.split("\n")) {
      if (line.startsWith("data: ")) {
        try {
          const parsed = JSON.parse(line.slice(6)) as McpJsonRpcResponse;
          if (parsed.id === expectedId) return parsed;
        } catch {
          /* skip malformed SSE line */
        }
      }
    }
    return null;
  }
  if (resp.ok) {
    return (await resp.json()) as McpJsonRpcResponse;
  }
  return null;
}

function extractReceipt(text: string): ReceiptCandidate | null {
  // Strip identity tag appended by formatResult (e.g. "\n[motebit:019d03fd key:7e08e3c0]")
  const stripped = text.replace(/\n\[motebit:[^\]]*\]\s*$/, "").trim();
  try {
    const parsed: unknown = JSON.parse(stripped);
    if (parsed == null || typeof parsed !== "object") return null;
    const obj = parsed as Record<string, unknown>;
    // Receipt may be nested under .receipt or at top level
    const candidate = obj.receipt != null && typeof obj.receipt === "object" ? obj.receipt : obj;
    return isReceiptCandidate(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

// === P2P Settlement Eligibility (policy-based) ===

/** Minimum trust score for established-pair eligibility (verified = 0.6). */
const P2P_MIN_TRUST_SCORE = 0.6;
/** Minimum completed interactions for established-pair eligibility. */
const P2P_MIN_INTERACTIONS = 5;

/**
 * Reduced cold-start bar for a sovereign-bound worker (first_contact = 0.3,
 * 2 interactions). A sovereign `motebit_id` cryptographically commits to its
 * signing key (~2^122 to grind an id matching a target), so the worker cannot
 * be a cheap throwaway — the sybil risk the established-pair bar exists to
 * mitigate. This is the additive-binding pattern from
 * `docs/doctrine/hardware-attestation.md`: stronger identity assurance raises
 * standing, it never gates. The branch is placed AFTER the strict branch and
 * keyed on an offline sovereign check, so it only ever ADDS a way to qualify —
 * unbound workers never reach it and see byte-identical behavior. Real history
 * is still required (first_contact trust + ≥2 completed interactions with this
 * specific worker); sovereignty relaxes the cold-start floor, it does not
 * fabricate trust.
 */
const P2P_SOVEREIGN_MIN_TRUST_SCORE = 0.3;
const P2P_SOVEREIGN_MIN_INTERACTIONS = 2;

/**
 * Bonded-worker cold-start bar. Tiered WITH sovereign-binding, **never below**
 * it (`P2P_BONDED_MIN_* ≥ P2P_SOVEREIGN_MIN_*`): a commitment bond is a costly
 * signal in the SAME justification class as sovereign-binding (both raise the
 * cost of a disposable identity), so it earns the same modest relaxation — and
 * no more. A bond never buys a LOWER trust/interaction floor than sovereignty;
 * what it adds is a capital-based path to that floor for a worker, gated by the
 * same real-history requirement (first_contact trust + ≥2 completed
 * interactions). The bond never fabricates trust and is NEVER recourse (phase-1
 * signal only — docs/doctrine/commitment-bond.md).
 */
const P2P_BONDED_MIN_TRUST_SCORE = P2P_SOVEREIGN_MIN_TRUST_SCORE;
const P2P_BONDED_MIN_INTERACTIONS = P2P_SOVEREIGN_MIN_INTERACTIONS;

/**
 * How many multiples of the at-risk ticket value a worker must have committed
 * (and unexposed) to qualify at the bonded bar. A fixed anti-sybil coefficient
 * — NOT a per-agent trust threshold and NOT a stored cross-agent rank, so it
 * carries the `REFERENCE_` discipline (a tunable reference constant, never an
 * inward score). `bond ≥ k × (ticket + in-flight)` means a $1 ticket needs $10
 * of committed-and-unexposed backing: a serious signal, not a throwaway.
 */
const REFERENCE_BOND_COVERAGE_MULTIPLE = 10n;

/**
 * The committed-and-unexposed backing a worker must show to take on a ticket of
 * `atRiskMicro` — `k × atRiskMicro`, a pure local predicate over the ticket
 * value alone (never a stored cross-agent quantity).
 */
function requiredBondForTicket(atRiskMicro: bigint): bigint {
  return atRiskMicro * REFERENCE_BOND_COVERAGE_MULTIPLE;
}

/**
 * Opt-in context for the additive bonded-eligibility branch. When OMITTED the
 * branch is skipped entirely and `evaluateSettlementEligibility` is
 * byte-identical to its pre-bond behavior — only the submission gate, which
 * knows the ticket value, opts in. Convenience reads (e.g. agents.ts) omit it.
 */
export interface BondEligibilityContext {
  /** At-risk ticket value (worker's net unit cost), micro-USDC. */
  unitCostMicro: bigint;
  /**
   * Optional read-only RPC adapter for accept-time re-verification: when the
   * worker's freshest backing read is older than {@link BOND_BACKING_STALENESS_MS},
   * a synchronous `getUsdcBalanceOf` re-checks backing rather than trusting a
   * stale "backed". OMITTED → a stale read simply does not qualify (fail-closed,
   * never accept on stale). The verifier loop keeps most reads fresh; this seam
   * is the belt-and-suspenders for the exact-staleness edge.
   */
  adapter?: Pick<SolanaRpcAdapter, "getUsdcBalanceOf">;
  /** Clock injection (tests). */
  now?: () => number;
}

/** Outcome of the bond-coverage check, carrying the numbers for the reason. */
interface BondCoverage {
  qualifies: boolean;
  usableMicro: bigint;
  requiredMicro: bigint;
  inFlightMicro: bigint;
}

/**
 * Does the worker hold a verified, currently-backed commitment bond large
 * enough to cover this ticket PLUS its in-flight p2p exposure, at the
 * {@link REFERENCE_BOND_COVERAGE_MULTIPLE}? Two orthogonal anti-reuse defenses
 * compose here:
 *
 *   - **Cross-identity reuse** is defeated upstream by the §2 address binding
 *     (`verifyBondCommitment` at record time): the bonded capital sits at the
 *     worker's OWN sovereign address, so one wallet cannot back many identities.
 *   - **Cross-ticket reuse** is defeated here by subtracting the worker's
 *     in-flight (pending) p2p value from available backing — a worker cannot
 *     lean on one bond to back unbounded concurrent tickets.
 *
 * Backing is a LIVE fact, never a stored "backed" trusted blindly: a reading
 * older than the staleness bound is re-verified synchronously (when an adapter
 * is supplied) or treated as not-currently-backed (fail-closed). The usable
 * amount is `min(committed, observed)` — never more capital than is actually
 * present at the address right now.
 */
async function bondCoversTicket(
  db: DatabaseDriver,
  workerId: string,
  bondEval: BondEligibilityContext,
): Promise<BondCoverage> {
  const nowFn = bondEval.now ?? Date.now;
  const nowMs = nowFn();
  const inFlightMicro = workerInFlightP2pCostMicro(db, workerId);
  const requiredMicro = requiredBondForTicket(bondEval.unitCostMicro + inFlightMicro);

  const bond = getBestLiveBond(db, workerId, nowMs);
  if (!bond) {
    return { qualifies: false, usableMicro: 0n, requiredMicro, inFlightMicro };
  }

  const committed = BigInt(bond.bond_amount_micro);

  // Resolve the OBSERVED backing — fresh cache, else synchronous re-verify.
  const fresh =
    bond.last_checked_at != null && nowMs - bond.last_checked_at <= BOND_BACKING_STALENESS_MS;
  let observedMicro: bigint | null;
  if (fresh && bond.backed_amount_micro != null) {
    observedMicro = BigInt(bond.backed_amount_micro);
  } else if (bondEval.adapter) {
    // Stale or never-checked — re-read at decision time (spec/bond-v1.md §6).
    try {
      const balance = await bondEval.adapter.getUsdcBalanceOf(bond.bonded_address);
      const state = balance >= committed ? "backed" : "underbacked";
      try {
        markBondBacking(db, bond.bond_id, state, Number(balance), nowMs);
      } catch {
        // Cache refresh is best-effort; the decision uses the fresh read regardless.
      }
      observedMicro = balance;
    } catch {
      observedMicro = null; // RPC failure → fail-closed, never accept on stale
    }
  } else {
    observedMicro = null; // stale + no adapter → fail-closed
  }

  if (observedMicro === null) {
    return { qualifies: false, usableMicro: 0n, requiredMicro, inFlightMicro };
  }

  const usableMicro = observedMicro < committed ? observedMicro : committed;
  return {
    qualifies: usableMicro >= requiredMicro,
    usableMicro,
    requiredMicro,
    inFlightMicro,
  };
}

/**
 * Evaluate whether a delegator→worker pair qualifies to transact at all.
 *
 * After Arc 3 of the off-ramp arc, P2P is the only worker-settlement
 * path — there is no relay-custody fallback. This gate is the
 * delegation-eligibility check, not a settlement-routing check.
 *
 * **Disjunctive eligibility** per [`docs/doctrine/off-ramp-as-user-action.md`](../../../docs/doctrine/off-ramp-as-user-action.md):
 *
 *   eligible = established_pair OR new_pair_with_acknowledgment
 *
 * Where:
 *
 *   established_pair = trust ≥ 0.6 AND interactions ≥ 5
 *   new_pair_with_acknowledgment = delegator_acknowledges_no_history_risk
 *
 * Both branches additionally require:
 *   - worker has a declared settlement_address (else no destination)
 *   - no active disputes between this pair (structural safety)
 *
 * The `mutual opt-in via settlement_modes` check from the pre-Arc-3
 * gate collapses post-Arc-3: a worker with `settlement_address`
 * declared implicitly accepts P2P (it's the only path). The
 * `agent_registry.settlement_modes` field becomes vestigial; a future
 * cleanup arc can deprecate it.
 *
 * **Trust as economic membrane** per [[trust_as_economic_membrane]]:
 * the established-pair branch is the trust-as-fast-path; the new-pair
 * branch unlocks cold-start with explicit delegator consent. A worker
 * that abuses it loses trust through its receipts (failed or low-quality
 * work lands on the delegator's `[delegator, worker]` edge at ingestion);
 * the p2p verifier's onchain check is about the PAYER's payment, and a
 * proven failure there is recorded on the settlement row, moving no trust
 * edge (#959). The
 * trust graph closes the residual economic gap the structural type
 * system can't reach.
 *
 * Returns the disjunctive `SettlementEligibility` shape — `allowed:
 * true` carries `mode: "p2p"` (the only `WritableSettlementMode`);
 * `allowed: false` has no `mode` field because there's no fallback
 * rail. The shape forces callers to handle the false case explicitly.
 */
export async function evaluateSettlementEligibility(
  db: DatabaseDriver,
  delegatorId: string,
  workerId: string,
  delegatorAcknowledgesNoHistoryRisk: boolean = false,
  bondEval?: BondEligibilityContext,
): Promise<SettlementEligibility> {
  // Worker must have a settlement address (both branches require it —
  // there's no destination without it). `public_key` feeds the offline
  // sovereign-binding check used by the reduced-bar branch below.
  const worker = db
    .prepare("SELECT settlement_address, public_key FROM agent_registry WHERE motebit_id = ?")
    .get(workerId) as { settlement_address: string | null; public_key: string | null } | undefined;

  if (!worker?.settlement_address) {
    return { allowed: false, reason: "Worker has no declared settlement address" };
  }

  // No active disputes between this pair (both branches require it).
  try {
    const activeDispute = db
      .prepare(
        `SELECT dispute_id FROM relay_disputes
         WHERE ((filed_by = ? AND respondent = ?) OR (filed_by = ? AND respondent = ?))
           AND state NOT IN ('final', 'expired')
         LIMIT 1`,
      )
      .get(delegatorId, workerId, workerId, delegatorId) as { dispute_id: string } | undefined;

    if (activeDispute) {
      return {
        allowed: false,
        reason: `Active dispute ${activeDispute.dispute_id} between agents`,
      };
    }
  } catch {
    // relay_disputes table may not exist — treat as no disputes
  }

  // Worker not blocked (defensive — though this is a trust-level concept,
  // a blocked worker should never receive routing regardless of branch).
  const trustRow = db
    .prepare(
      "SELECT trust_level, interaction_count FROM agent_trust WHERE motebit_id = ? AND remote_motebit_id = ?",
    )
    .get(delegatorId, workerId) as { trust_level: string; interaction_count: number } | undefined;

  if (trustRow?.trust_level === "blocked") {
    return { allowed: false, reason: "Worker is blocked by this delegator" };
  }

  // Established-pair branch — trust + interactions accumulated.
  if (trustRow) {
    const score = trustLevelToScore(trustRow.trust_level);
    if (score >= P2P_MIN_TRUST_SCORE && trustRow.interaction_count >= P2P_MIN_INTERACTIONS) {
      return {
        allowed: true,
        mode: "p2p",
        reason: `Established pair — trust ${score}, ${trustRow.interaction_count} interactions`,
      };
    }
  }

  // Sovereign-bound branch — additive, never a gate. A sovereign worker's
  // `motebit_id` commits to its signing key, so it cannot be a throwaway sybil
  // and the cold-start bar relaxes (first_contact + 2 interactions). Placed
  // after the strict branch and keyed on an offline check, so it only ADDS a
  // qualification path; unbound workers never reach it. See
  // `docs/doctrine/hardware-attestation.md` (binding strength is additive
  // scoring) and `docs/doctrine/identity-binding-verification.md`.
  // Holder, else main's registry read (§5f verification reader).
  const workerKey = verificationKeyFor(db, workerId, worker.public_key);
  if (trustRow && workerKey !== null && (await verifySovereignBinding(workerId, workerKey))) {
    const score = trustLevelToScore(trustRow.trust_level);
    if (
      score >= P2P_SOVEREIGN_MIN_TRUST_SCORE &&
      trustRow.interaction_count >= P2P_SOVEREIGN_MIN_INTERACTIONS
    ) {
      return {
        allowed: true,
        mode: "p2p",
        reason: `Sovereign-bound worker (motebit_id commits to key) — trust ${score}, ${trustRow.interaction_count} interactions (reduced bar ${P2P_SOVEREIGN_MIN_TRUST_SCORE}/${P2P_SOVEREIGN_MIN_INTERACTIONS})`,
      };
    }
  }

  // Bonded-worker branch — additive, never a gate. A worker that has posted a
  // verified, currently-backed commitment bond at its OWN sovereign identity
  // address (the §2 anti-sybil binding) has tied up real, ticket-sized capital
  // it cannot reuse across identities — a costly signal in the same class as
  // sovereign-binding, so it relaxes the SAME cold-start floor (and no lower).
  // Placed AFTER the strict + sovereign branches and gated on `bondEval` (the
  // opt-in the caller sets only when it knows the ticket value), so it ONLY
  // adds a qualification path — flows that don't opt in are byte-identical.
  // Still requires real history (the bonded bar ≥ the sovereign bar); the bond
  // never fabricates trust and is NEVER recourse (phase-1 signal only). See
  // docs/doctrine/commitment-bond.md + spec/bond-v1.md.
  if (bondEval && trustRow && bondEval.unitCostMicro > 0n) {
    const score = trustLevelToScore(trustRow.trust_level);
    if (
      score >= P2P_BONDED_MIN_TRUST_SCORE &&
      trustRow.interaction_count >= P2P_BONDED_MIN_INTERACTIONS
    ) {
      const cover = await bondCoversTicket(db, workerId, bondEval);
      if (cover.qualifies) {
        return {
          allowed: true,
          mode: "p2p",
          reason: `Bonded worker — backing ${cover.usableMicro} ≥ required ${cover.requiredMicro} (ticket ${bondEval.unitCostMicro} + in-flight ${cover.inFlightMicro}, ${REFERENCE_BOND_COVERAGE_MULTIPLE}×) at trust ${score}, ${trustRow.interaction_count} interactions (reduced bar ${P2P_BONDED_MIN_TRUST_SCORE}/${P2P_BONDED_MIN_INTERACTIONS}); anti-sybil signal, not recourse`,
        };
      }
    }
  }

  // New-pair branch — delegator explicitly acknowledges cold-start risk.
  // This is the Arc 3 bootstrap mechanism: workers with no trust history
  // can transact when the delegator consciously accepts the risk. Trust
  // accumulates from real transactions; failed work is recorded from the
  // worker's receipts at ingestion. See `trust_as_economic_membrane` memory.
  if (delegatorAcknowledgesNoHistoryRisk) {
    return {
      allowed: true,
      mode: "p2p",
      reason: "New pair — delegator acknowledged no-history risk",
    };
  }

  // Neither branch satisfied — reject. The disallowed return has no
  // `mode` field because there's no relay-custody fallback to route to.
  const score = trustRow ? trustLevelToScore(trustRow.trust_level) : 0;
  const interactions = trustRow?.interaction_count ?? 0;
  return {
    allowed: false,
    reason: trustRow
      ? `Trust ${score} / ${interactions} interactions below established-pair threshold (${P2P_MIN_TRUST_SCORE} / ${P2P_MIN_INTERACTIONS}); delegator did not acknowledge cold-start risk`
      : "No trust history between agents; delegator did not acknowledge cold-start risk",
  };
}

// ---------------------------------------------------------------------------
// The routing record — who may answer a task (#890 round 6)
// ---------------------------------------------------------------------------

/**
 * How long a route is kept (#890 r6). Every reader of a route answers only
 * within the idempotency window: a receipt door reads it while the task is
 * queued (TASK_TTL_MS, at most PAID_TASK_RESULT_RETENTION_MS once answered),
 * and the archive answers only a task whose Idempotency-Key is inside
 * IDEMPOTENCY_TTL_MS (24 h). Seven days is that window with a wide margin —
 * a paused sweep, a clock step, a task re-presented by reconnect recovery
 * late in its life — while never growing without bound. A route past it is
 * read by nothing.
 */
export const TASK_ROUTE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** The ids of every task holding a claimed-but-unsettled answer, in either store. */
const UNSETTLED_CLAIM_TASK_IDS = `SELECT task_id FROM relay_task_queue WHERE ${UNSETTLED_CLAIM_IN_QUEUE}
           UNION SELECT task_id FROM relay_task_answers WHERE ${UNSETTLED_CLAIM_IN_ARCHIVE}`;

/**
 * Delete routes older than `TASK_ROUTE_RETENTION_MS`; returns the count.
 *
 * The kept-claim law (#1152 M3): a task whose answer is claimed and not
 * settled — in the queue OR the archive (`holdsUnsettledClaim`) — keeps its
 * route AND its archived answer with no time limit. A replay needs all
 * three stores (`answerTask` refuses `not_routed` without the route), and a
 * claim that can no longer be replayed would leave the stale sweep to
 * refund the delegator over the valid receipt.
 */
export function cleanupTaskRoutes(db: DatabaseDriver, now: number = Date.now()): number {
  const info = db
    .prepare(
      `DELETE FROM relay_task_routes WHERE created_at < ?
         AND task_id NOT IN (${UNSETTLED_CLAIM_TASK_IDS})`,
    )
    .run(now - TASK_ROUTE_RETENTION_MS);
  // A task's archived answer (#890 round 9, `relay_task_answers`) lives as
  // long as its route: the archive reads it only through one — except an
  // answer still claimed and UNSETTLED (kept with no time limit, above), and
  // an unsettled answer for a task still queued.
  const answers = db
    .prepare(
      `DELETE FROM relay_task_answers WHERE answered_at < ?
         AND NOT ${UNSETTLED_CLAIM_IN_ARCHIVE}
         AND NOT (settled = 0 AND task_id IN (SELECT task_id FROM relay_task_queue))`,
    )
    .run(now - TASK_ROUTE_RETENTION_MS);
  // A federation result delivery (#890 round 10) the origin acknowledged,
  // refused, or that ran out of attempts, ages out with the routes; a
  // PENDING one is still owed to the origin and is kept.
  const deliveries = db
    .prepare("DELETE FROM relay_result_deliveries WHERE status <> 'pending' AND created_at < ?")
    .run(now - TASK_ROUTE_RETENTION_MS);
  return info.changes + answers.changes + deliveries.changes;
}

/**
 * Whose hand-off a route records (#890 round 7, migration v51).
 *
 * - `admission` — this relay admitted the task for its own key owner (the
 *   path agent) and handed it on: the path agent's own devices, a pinned or
 *   ranked worker, a submitter-presented worker, a federated forward.
 * - `inbound_forward` — a peer relay forwarded the task here and this relay
 *   handed it to its own agent.
 *
 * The two never answer each other: a key owner is answered only by a route
 * of its own admission, and an inbound task only by the route its forward
 * wrote. A peer chooses the task id it forwards, so without the origin an
 * inbound route under a re-used id would stand as the owner's executor.
 */
export type TaskRouteOrigin = "admission" | "inbound_forward";

/**
 * Record that the relay handed `taskId` to `executorId` — locally
 * (`viaPeer` ''), or through the peer relay `viaPeer`. Written at EVERY
 * hand-off: admission (the path agent's own devices), a pinned or ranked
 * dispatch over a socket or an MCP forward, a federated forward (all
 * `admission`), and the executor relay's inbound forward
 * (`inbound_forward`). Idempotent. `relay_task_routes` (migration v50;
 * `origin` v51) outlives the queue entry.
 */
export function recordTaskRoute(
  db: DatabaseDriver,
  taskId: string,
  executorId: string,
  viaPeer = "",
  origin: TaskRouteOrigin = "admission",
  /**
   * The peer relay whose forward this is — `inbound_forward` routes only
   * (migration v52, #890 r8): only that peer's re-forward of the id is its
   * retry (`duplicate`); any other peer's is a collision.
   */
  fromPeer = "",
): void {
  if (executorId === "") return;
  db.prepare(
    "INSERT OR IGNORE INTO relay_task_routes (task_id, executor_id, via_peer, created_at, origin, from_peer) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(taskId, executorId, viaPeer, Date.now(), origin, fromPeer);
}

/**
 * The recorded executors of `taskId` whose hand-off was of `origin`, with
 * the peer each went through ('' = local).
 */
export function taskRoutes(
  db: DatabaseDriver,
  taskId: string,
  origin: TaskRouteOrigin,
): Array<{ executor_id: string; via_peer: string }> {
  return db
    .prepare("SELECT executor_id, via_peer FROM relay_task_routes WHERE task_id = ? AND origin = ?")
    .all(taskId, origin) as Array<{ executor_id: string; via_peer: string }>;
}

/**
 * Does `taskId` already mean something on this relay — outside the task
 * queue, which the caller checks first (#890 round 7)? Task ids are
 * relay-minted: a peer's inbound forward never gets to choose one this
 * relay already knows, in ANY durable form — a route, an Idempotency-Key
 * that admitted it, or an archived top-level receipt. Answers
 * `inbound_held` only when the only trace is an earlier inbound forward's
 * route written for THIS peer (`fromPeer`, migration v52 — #890 r8: that
 * peer's retry after the queue forgot it: held, not re-run), `in_use` for
 * anything else — another peer's inbound route, or one written before v52
 * that names no peer (fail-closed: the id is refused, never `duplicate`,
 * so the sender clears its planned peer instead of waiting on a door this
 * relay never opened for it) — or null when the id is new here.
 */
export function inboundTaskIdCollision(
  db: DatabaseDriver,
  taskId: string,
  fromPeer: string,
): "inbound_held" | "in_use" | null {
  const key = db
    .prepare("SELECT 1 FROM relay_idempotency_keys WHERE task_id = ? LIMIT 1")
    .get(taskId);
  if (key != null) return "in_use";
  if (taskRoutes(db, taskId, "admission").length > 0) return "in_use";
  const inbound = db
    .prepare(
      "SELECT from_peer FROM relay_task_routes WHERE task_id = ? AND origin = 'inbound_forward'",
    )
    .all(taskId) as Array<{ from_peer: string }>;
  if (inbound.length > 0) {
    return inbound.every((r) => r.from_peer !== "" && r.from_peer === fromPeer)
      ? "inbound_held"
      : "in_use";
  }
  const receipt = db.prepare("SELECT 1 FROM relay_receipts WHERE task_id = ? LIMIT 1").get(taskId);
  if (receipt != null) return "in_use";
  return null;
}

/**
 * When this relay began recording routes (migration v50 applied), or null
 * when the record does not exist. A task submitted before it was admitted
 * without a route; every task submitted after it has one from admission.
 */
export function taskRoutesEpoch(db: DatabaseDriver): number | null {
  const row = db
    .prepare("SELECT applied_at FROM relay_schema_migrations WHERE version = 50")
    .get() as { applied_at: number } | undefined;
  return row?.applied_at ?? null;
}

/**
 * Was `submittedAt` before the routing record existed — a task in flight
 * across the deploy that introduced it? Only such a task may lack a route.
 */
export function admittedBeforeTaskRoutes(db: DatabaseDriver, submittedAt: number): boolean {
  const epoch = taskRoutesEpoch(db);
  return epoch != null && submittedAt < epoch;
}

/**
 * May a receipt signed by `signer`, arriving through `viaPeer` ('' for a
 * local door — the result POST, the MCP forward), answer `taskId`? Only if
 * the relay handed the task to that signer through that peer, in a hand-off
 * of `origin` — the origin of the task the door is answering (#890 r7): an
 * own-admission task is answered only by an `admission` route, an inbound
 * task only by its `inbound_forward` route. The one exception is a task
 * admitted BEFORE the record existed (in flight across the deploy,
 * `legacy`): with no route of its origin, it is answerable only by its own
 * agent, locally — never by an arbitrary signer. A task admitted after it
 * with no route is answerable by no one.
 */
export function isRoutedExecutor(
  db: DatabaseDriver,
  taskId: string,
  signer: string,
  viaPeer: string,
  legacy: { executor: string; submittedAt: number } | null,
  origin: TaskRouteOrigin,
): boolean {
  const routes = taskRoutes(db, taskId, origin);
  if (routes.length === 0) {
    return (
      viaPeer === "" &&
      legacy != null &&
      signer === legacy.executor &&
      admittedBeforeTaskRoutes(db, legacy.submittedAt)
    );
  }
  return routes.some((r) => r.executor_id === signer && r.via_peer === viaPeer);
}

/** The relay task a receipt names (`relay_task_id`, else `task_id`). */
export function receiptRelayTaskId(receipt: {
  relay_task_id?: unknown;
  task_id?: unknown;
}): string {
  const r = receipt.relay_task_id;
  if (typeof r === "string" && r !== "") return r;
  return typeof receipt.task_id === "string" ? receipt.task_id : "";
}

/**
 * `N_observed` for the credential-weight CONTAINMENT (2026-11-30; not the
 * end-game — the reputation redesign is arc A): for each reputation
 * credential's issuer, how many of `subjectMotebitId`'s tasks THIS relay saw
 * that issuer hire the subject for. `aggregateCredentialReputation`
 * (`@motebit/market`) caps the credential's claimed `task_count` at this
 * number and drops an issuer whose count is 0, so a credential never
 * determines its own weight.
 *
 * The join, from records the relay already holds and never prunes:
 *   - `relay_receipts` at depth 0 signed by the subject — the answers this
 *     relay admitted (a row at any other depth is a nested copy out of
 *     ANOTHER task's tree, archived unverified, and never counts);
 *   - joined on `task_id` to the task's ONE `relay_settlements` row (the
 *     table guards allow one per task, for exactly the claimed receipt —
 *     `receipt_signature`, NULL on rows written before that column). The
 *     row's `delegator_id` is the submitter only where THIS relay
 *     authenticated it, so a row counts only when:
 *       - it is a relay-custody row (`settlement_mode` 'relay'): written only
 *         for a task this relay admitted itself (tasks.ts: the executor of a
 *         peer's forward writes none — `!isP2pTask && !isFederatedExecutor`),
 *         and the submit door is always authenticated (middleware.ts
 *         `dualAuth`), so `delegator_id` is the verified token's identity or
 *         the operator's own assertion under the master token; or
 *       - it is a P2P row whose payment the verifier CONFIRMED on chain
 *         (`payment_verification_status` 'verified', p2p-verifier.ts
 *         `markVerified` — both legs found, never the payer) AND whose proof
 *         claim (`relay_p2p_proof_claims`, same tx, same task) records
 *         `submitter_verified = 1` for that same `delegator_id`: the
 *         submitter proved by a signed token on this relay, which admission
 *         also binds the proof's PAYER to (tasks.ts, #918 round 2: the
 *         transaction's payer must be an address the verified key derives).
 *         A peer's forward records its asserted `submitted_by` with
 *         `submitter_verified = 0` (federation-callbacks.ts) and a pending or
 *         failed payment proves nothing, so neither counts.
 *   - the issuer's did:key resolves to a delegator ONLY through a SOVEREIGN
 *     binding: the key is the delegator's holder key AND that holder was
 *     recorded by E-sov (source `register` / `register-self`) — the write that
 *     checks the motebit_id IS the sovereign commitment to the key
 *     (`deriveSovereignMotebitId`) and that the request proved possession. Such
 *     a key is bound to the id for good, so it was bound when every one of the
 *     delegator's hires was admitted. Nothing else links a key to a delegator:
 *     the relay does not record the key that verified a submission's token,
 *     and a registry or device-row key (written by `/agents/bootstrap` or
 *     `/agents/register` with no proof of possession), a key supplied later,
 *     or a rotated-to key establishes neither the identity binding nor the
 *     historical attribution — a hirer could plant a third party's key and
 *     lend it its hires.
 *
 * So a NON-SOVEREIGN delegator counts 0 for every issuer: an honest legacy-id
 * issuer loses its credential weight in relay ranking — not restored by any
 * planned arc: relay-side ranking remains advisory for third parties;
 * motebit's own clients stop reading it under arc A3 (caller-side).
 *
 * Blind spots (each UNDER-counts, so the credential weighs less, never more):
 * a task this relay executed for a PEER relay's submitter (a free one writes
 * no settlement row here; a P2P one writes a row whose submitter only the peer
 * asserted, which never counts), a P2P hire whose payment is not yet (or
 * never) verified on chain, a P2P hire submitted under the master token
 * (`submitter_verified = 0`), a self-delegation
 * (`delegator_id` is the subject, excluded), a task answered but never settled,
 * a task whose failed receipt was replaced by a completed one (the archive
 * keeps the first signature, the settlement row names the replacement's), a
 * delegator that is not sovereign or whose holder was not recorded by E-sov (a
 * bootstrap-only sovereign id, a rotated identity), and a credential signed by
 * any key but that genesis key.
 *
 * Not a blind spot but the limit of containment, and not closed by any planned
 * arc (relay-side ranking remains advisory for third parties; motebit's own
 * clients stop reading it under arc A3, caller-side): free hires
 * ARE real hires and count, and the number of issuers is unbounded, so a sybil
 * can still buy weight with zero-cost tasks from several sovereign identities;
 * per issuer it is bounded by one credential and the saturation constant.
 */
export function observedHiresByIssuer(
  db: DatabaseDriver,
  subjectMotebitId: string,
): ObservedTaskCount {
  const rows = db
    .prepare(
      `SELECT s.delegator_id AS delegator_id, r.task_id AS task_id
         FROM relay_receipts r
         JOIN relay_settlements s ON s.task_id = r.task_id
        WHERE r.motebit_id = ?
          AND r.depth = 0
          AND (s.receipt_signature IS NULL OR s.receipt_signature = r.signature)
          AND (
            COALESCE(s.settlement_mode, 'relay') = 'relay'
            OR (
              s.settlement_mode = 'p2p'
              AND s.payment_verification_status = 'verified'
              AND EXISTS (
                SELECT 1 FROM relay_p2p_proof_claims c
                 WHERE c.tx_hash = s.p2p_tx_hash
                   AND c.task_id = s.task_id
                   AND c.submitted_by = s.delegator_id
                   AND c.submitter_verified = 1
              )
            )
          )
          AND s.delegator_id IS NOT NULL
          AND s.delegator_id <> ''
          AND s.delegator_id <> r.motebit_id`,
    )
    .all(subjectMotebitId) as Array<{ delegator_id: string; task_id: string }>;

  // Delegator → the distinct tasks this relay saw it hire the subject for,
  // and its sovereign-bound key (an E-sov holder), lowercased; else null.
  const tasksByDelegator = new Map<string, Set<string>>();
  for (const row of rows) {
    let tasks = tasksByDelegator.get(row.delegator_id);
    if (tasks === undefined) {
      tasks = new Set();
      tasksByDelegator.set(row.delegator_id, tasks);
    }
    tasks.add(row.task_id);
  }
  const provenKeyOf = new Map<string, string | null>();
  for (const delegator of tasksByDelegator.keys()) {
    const held = identityKey(db, delegator);
    const sovereign = held?.source === "register" || held?.source === "register-self";
    provenKeyOf.set(delegator, sovereign ? held.publicKey.toLowerCase() : null);
  }

  return (issuerDid: string): number => {
    let issuerKey: string;
    try {
      issuerKey = bytesToHex(didKeyToPublicKey(issuerDid)).toLowerCase();
    } catch {
      return 0; // not a did:key — no identity this relay can attribute hires to
    }
    const tasks = new Set<string>();
    for (const [delegator, delegatorTasks] of tasksByDelegator) {
      if (provenKeyOf.get(delegator) !== issuerKey) continue;
      for (const t of delegatorTasks) tasks.add(t);
    }
    return tasks.size;
  };
}

/**
 * The candidate's reputation for scored routing, under the credential-weight
 * containment: `aggregateCredentialReputation` with this relay's own
 * observed-hire count (`observedHiresByIssuer`), never the credentials' claims.
 */
function containedReputation(
  db: DatabaseDriver,
  subjectMotebitId: string,
  vcs: ReadonlyArray<ReputationVC>,
  getIssuerTrust: (issuerDid: string) => number,
  checkRevoked: (credentialId: string) => boolean,
): ReturnType<typeof aggregateCredentialReputation> {
  return aggregateCredentialReputation(
    vcs,
    getIssuerTrust,
    observedHiresByIssuer(db, subjectMotebitId),
    { checkRevoked },
  );
}

/**
 * The candidate's hardware-attestation aggregate for scored routing, under the
 * same containment: a peer's AgentTrustCredential counts only when this relay
 * saw its issuer hire the candidate (`observedHiresByIssuer`), one per issuer.
 * Its `attestation_score` replaces the candidate's own claim in the routing
 * edge (`graph-routing.ts` `edgeHwScores`), and nothing re-verifies the claim
 * a peer credential carries, so an unhired key holder must not set it.
 */
function containedHardwareAttestation(
  db: DatabaseDriver,
  subjectMotebitId: string,
  vcs: ReadonlyArray<TrustVC>,
  getIssuerTrust: (issuerDid: string) => number,
  checkRevoked: (credentialId: string) => boolean,
): ReturnType<typeof aggregateHardwareAttestation> {
  return aggregateHardwareAttestation(
    vcs,
    getIssuerTrust,
    observedHiresByIssuer(db, subjectMotebitId),
    { checkRevoked },
  );
}
