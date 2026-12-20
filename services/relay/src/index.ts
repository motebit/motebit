/**
 * @motebit/relay — Sync relay
 *
 * Thin event relay for cross-device sync. No AI, no memory, no state.
 * Devices run MotebitRuntime locally; this server is just an event mailbox.
 *
 * Endpoints:
 *   GET  /health                                       — health check (public)
 *   WS   /ws/sync/:motebitId                           — bidirectional event stream (primary)
 *   POST /sync/:motebitId/push                         — push events (HTTP fallback)
 *   GET  /sync/:motebitId/pull?after_seq=<n>           — pull events (HTTP fallback; after_clock=<n> legacy)
 *   GET  /sync/:motebitId/clock                        — latest version clock
 *   POST /sync/:motebitId/conversations                — push conversations
 *   GET  /sync/:motebitId/conversations?since=<ts>     — pull conversations
 *   POST /sync/:motebitId/messages                     — push conversation messages
 *   GET  /sync/:motebitId/messages?conversation_id=&since= — pull conversation messages
 *   POST /sync/:motebitId/plans                          — push plans
 *   GET  /sync/:motebitId/plans?since=<ts>               — pull plans
 *   POST /sync/:motebitId/plan-steps                     — push plan steps
 *   GET  /sync/:motebitId/plan-steps?since=<ts>          — pull plan steps
 *   POST /identity                                     — create identity for device registration
 *   GET  /identity/:motebitId                          — load identity
 *   GET  /api/v1/state/:motebitId                      — current state vector
 *   GET  /api/v1/memory/:motebitId                     — all memory nodes + edges
 *   DELETE /api/v1/memory/:motebitId/:nodeId           — tombstone a memory node
 *   GET  /api/v1/goals/:motebitId                      — list goals
 *   GET  /api/v1/conversations/:motebitId              — list conversations
 *   GET  /api/v1/conversations/:motebitId/:id/messages — conversation messages
 *   GET  /api/v1/devices/:motebitId                    — registered devices
 *   GET  /api/v1/audit/:motebitId                      — tool audit log
 *   GET  /api/v1/plans/:motebitId                      — list plans with steps
 *   GET  /api/v1/plans/:motebitId/:planId              — single plan with steps
 *   GET  /api/v1/execution/:motebitId/:goalId          — execution ledger manifest
 *   GET  /api/v1/agent-trust/:motebitId                 — agent trust records
 *   GET  /api/v1/gradient/:motebitId?limit=100         — intelligence gradient snapshots
 *   GET  /api/v1/sync/:motebitId/pull                  — pull events (aliased for admin)
 *   POST /api/v1/agents/register                       — register/refresh agent MCP endpoint
 *   POST /api/v1/agents/heartbeat                      — refresh agent TTL
 *   GET  /api/v1/agents/discover?capability=&motebit_id=&limit= — discover agents
 *   GET  /api/v1/agents/:motebitId                     — get specific agent
 *   DELETE /api/v1/agents/deregister                   — remove agent registration
 *   POST /api/v1/agents/:motebitId/listing              — register/update service listing
 *   GET  /api/v1/agents/:motebitId/listing              — get service listing
 *   GET  /api/v1/agents/:motebitId/credentials?type=&limit=  — credentials issued to agent
 *   POST /api/v1/agents/:motebitId/credentials/submit        — peer submits collected credentials for relay indexing
 *   POST /api/v1/agents/:motebitId/presentation?type=  — bundle credentials into signed VP
 *   POST /agent/:motebitId/ledger                       — submit signed execution ledger
 *   GET  /agent/:motebitId/ledger/:goalId               — retrieve signed execution ledger
 *   POST /api/v1/agents/:motebitId/revoke-tokens             — blacklist specific token JTIs (agent auth)
 *   POST /api/v1/agents/:motebitId/revoke-credential        — revoke a verifiable credential (agent auth)
 *   POST /api/v1/agents/:motebitId/revoke                   — mark agent identity as revoked (agent auth)
 *   GET  /api/v1/credentials/:credentialId/status            — credential revocation status (public)
 *   POST /api/v1/credentials/verify                        — verify a VerifiableCredential (public)
 *   GET  /api/v1/market/candidates?capability=&max_budget=&limit= — scored candidate list (max_budget filters, x402 handles payment)
 *   POST /api/v1/agents/bootstrap                       — register identity + device in one unauthenticated call (rate-limited)
 *
 * WebSocket protocol:
 *   Client → Server:  { type: "push", events: EventLogEntry[], push_id?: string }
 *   Client → Server:  { type: "push_conversations", conversations: SyncConversation[] }
 *   Client → Server:  { type: "push_messages", messages: SyncConversationMessage[] }
 *   Server → Client:  { type: "event", event: EventLogEntry }
 *   Server → Client:  { type: "conversation", conversation: SyncConversation }
 *   Server → Client:  { type: "conversation_message", message: SyncConversationMessage }
 *   Server → Client:  { type: "ack", accepted: number, push_id?: string }  (push_id echoed when the push named one)
 *   Server → Client:  { type: "ack_conversations", accepted: number }
 *   Server → Client:  { type: "ack_messages", accepted: number }
 */

import { createNodeWebSocket } from "@hono/node-ws";
import { isInsecureDevPosture, type RelayAuthPosture } from "./auth-posture.js";
import { Hono } from "hono";
import { EventStore } from "@motebit/event-log";
import { IdentityManager } from "@motebit/core-identity";
import { createMotebitDatabase } from "@motebit/persistence";
import type { MotebitDatabase } from "@motebit/persistence";
import { createLogger } from "./logger.js";
import { parseBoolEnv, parseFloatEnv, parseIntEnv, RECONCILIATION_INTERVAL_BOUNDS } from "./env.js";
import { freeCreditConfigFromEnv, type FreeCreditConfig } from "./free-credit.js";
import { buildOutboundPolicy } from "./outbound-policy.js";
import { createRelaySchema } from "./schema.js";
import {
  createRelayConfigTable,
  installFreezeMoneyGuards,
  loadFreezeState,
  persistFreeze,
} from "./freeze.js";
import { parseTokenPayloadUnsafe, verifySignedTokenForDevice } from "./auth.js";
import { registerMiddleware, registerAuthMiddleware } from "./middleware.js";
import {
  closeSocketsAuthenticatedUnder,
  closeSocketsAuthenticatedWith,
  closeSocketsNoLongerAdmitted,
  closeSocketsOfRevokedIdentity,
  registerWebSocketRoutes,
  WS_OPEN,
} from "./websocket.js";
import { TaskClaims } from "./task-claim.js";
import type { RetireKeyConnections } from "./succession-apply.js";
import type {
  CloseIdentityConnections,
  CloseTokenConnections,
  ReconcileKeyConnections,
} from "./connection-ports.js";
import { createAuthEventSink } from "./auth-events.js";
import type { ConnectedDevice } from "./websocket.js";
import { registerSyncRoutes, redactSensitiveEvents } from "./sync-routes.js";
import { registerIntakeRoutes } from "./intake-routes.js";
import {
  createIdempotencyTable,
  cleanupIdempotencyKeys,
  releaseIdempotency,
} from "./idempotency.js";
import {
  createFederationTables,
  initRelayIdentity,
  createFederationQueryCache,
  registerFederationRoutes,
  startHeartbeatLoop,
  startSettlementRetryLoop,
  processResultDeliveries,
} from "./federation.js";
import type { RelayIdentity } from "./federation.js";
import { startRevocationHorizonLoop } from "./horizon.js";
import {
  getAgentAnchorBatch,
  getAgentSettlementProof,
  isAgentSettlementPendingBatch,
  startAgentSettlementAnchorLoop,
  startBatchAnchorLoop,
} from "./anchoring.js";
import {
  startCredentialAnchorLoop,
  getCredentialAnchorProof,
  getCredentialAnchorBatch,
  isCredentialPendingBatch,
  listCredentialAnchorBatches,
  getCredentialAnchoringStats,
  type CredentialAnchoringConfig,
} from "./credential-anchoring.js";
import { aggregateFees } from "./fees.js";
import { aggregateHealthSummary } from "./health-summary.js";
import { measureIdentityAuthority } from "./identity-authority-census.js";
import {
  createDepositDetectorTable,
  startDepositDetector,
  USDC_CONTRACTS,
} from "./deposit-detector.js";
import {
  startTreasuryReconciliationLoop,
  getTreasuryReconciliationStats,
  listTreasuryReconciliations,
} from "./treasury-reconciliation.js";
import { startSolanaTreasuryReconciliationLoop } from "./solana-treasury-reconciliation.js";
import { USDC_MINT_MAINNET, deriveSolanaAddress } from "@motebit/wallet-solana";
import {
  createRelaySolanaNetwork,
  solanaNetworkHealth,
  startSolanaNetworkLoop,
} from "./solana-network.js";
import { registerCredentialRoutes } from "./credentials.js";
import { registerProxyTokenRoutes, createSubscriptionTables } from "./subscriptions.js";
import {
  StripeSubscriptionEventAdapter,
  type SubscriptionEventAdapter,
} from "./webhooks/stripe-webhook-adapter.js";
import { registerA2ARoutes } from "./a2a-bridge.js";
import { registerReceiptExchangeRoutes } from "./receipt-exchange.js";
import { getStoredReceiptJson } from "./receipts-store.js";
import {
  registerOnrampRoutes,
  StripeCryptoOnrampAdapter,
  HttpStripeCryptoClient,
  type OnrampAdapter,
} from "./onramp.js";
import { registerOfframpRoutes, BridgeOfframpAdapter, type OfframpAdapter } from "./offramp.js";
import { createTaskRouter, cleanupTaskRoutes } from "./task-routing.js";
import { createDataSyncTables, registerDataSyncRoutes } from "./data-sync.js";
import {
  createAccountTables,
  createWithdrawalTables,
  createProofTable,
  createWalletTable,
  storeSettlementProof,
} from "./accounts.js";
import { allocationEscrowHeld } from "./dispute-fund-ledger.js";
import { allocationHoldPayer, forwardOf, moveAllocationMoney } from "./allocation-escrow.js";
import { createPairingTables, registerPairingRoutes, sweepExpiredKeyTransfers } from "./pairing.js";
import { registerStateExportRoutes } from "./state-export.js";
import { registerTrustGraphRoutes } from "./trust-graph.js";
import { registerListingsRoutes } from "./listings.js";
import { registerProposalRoutes } from "./proposals.js";
import { registerKeyRotationRoutes } from "./key-rotation.js";
import { registerBrowserSandboxRoutes } from "./browser-sandbox.js";
import { registerBudgetRoutes } from "./budget.js";
import { startSweepLoop } from "./sweep.js";
import { startBatchWithdrawalLoop, getPendingWithdrawalsSummary } from "./batch-withdrawals.js";
import { startPayoutResolutionLoop } from "./withdrawal-chain-payouts.js";
import { LoopSupervisor, superviseInterval } from "./loop-supervisor.js";
import { registerAgentRoutes, registerAgentAuthMiddleware } from "./agents.js";
import { registerHostRosterRoutes } from "./host-roster-routes.js";
import { observeHostConnection, sweepHostLiveness } from "./host-roster-store.js";
import { createFederationCallbacks } from "./federation-callbacks.js";
import {
  recoverSettlements,
  replayClaim,
  SETTLEMENT_RECOVERY_CLOSE_BOUND_MS,
} from "./settlement-recovery.js";
import { registerClaimResolveRoutes, settlementClaimHealth } from "./claim-settlement.js";
import type { SettlementRecoveryDeps, SettlementRecoveryReport } from "./settlement-recovery.js";
import { registerTaskRoutes, TASK_TTL_MS, workerKeyFor } from "./tasks.js";
import { ExpoPushAdapter } from "./push-adapter.js";
import { TaskQueue, installSettlementGuards, holdsUnsettledClaim } from "./task-queue.js";
import { straddleBootAlarm } from "./straddle-census.js";
import {
  registerCommandRoutes,
  handleCommandResponse,
  markCommandsDeliveredTo,
} from "./command-route.js";
import { sendToEach } from "./ws-send.js";
import { registerDelegationRevocationRoutes } from "./delegation-revocations.js";
import Stripe from "stripe";
import {
  SettlementRailRegistry,
  StripeSettlementRail,
  X402SettlementRail,
  BridgeSettlementRail,
} from "@motebit/settlement-rails";
import { delistExpired } from "./registry-delist.js";
import { holderKeyOf, verificationKeyFor } from "./identity-keys.js";
import { gatePaymentChainOnNetwork, paymentChainFromEnv } from "./p2p-payer.js";

// === Re-exports for backward compatibility (tests and sibling modules import from index) ===

export {
  resolveRelayAuthPosture,
  isInsecureDevPosture,
  RelayAuthRefusal,
  type RelayAuthPosture,
  type RelayTokenPosture,
  type RelayInsecureDevPosture,
  type ResolveRelayAuthPostureOptions,
} from "./auth-posture.js";
export { parseTokenPayloadUnsafe, verifySignedTokenForDevice } from "./auth.js";
export type { TokenPayload } from "./auth.js";
export type { ConnectedDevice } from "./websocket.js";
/**
 * Deliver a `command_response` to the pending request that is waiting
 * for it. The relay's own WebSocket handler calls this; exported so an
 * integration harness can close the loop without standing up a real
 * socket upgrade. The socket plumbing is covered by the relay's own
 * tests; what a harness is for is what the RUNTIMES do with a frame.
 */
export { handleCommandResponse } from "./command-route.js";

// === Config ===

/** x402 payment configuration — the relay's settlement layer. */
export interface X402Config {
  /** Relay operator's wallet address — receives platform fees. */
  payToAddress: string;
  /** CAIP-2 network identifier (e.g. "eip155:8453" for Base mainnet, "eip155:84532" for Base Sepolia). */
  network: string;
  /** x402 facilitator URL. Default: "https://x402.org/facilitator" (testnet). */
  facilitatorUrl?: string;
  /** Whether this is testnet. Default: true. */
  testnet?: boolean;
}

/** Callback to query shutdown state. Injected by standalone boot, unused in tests. */
export type ShutdownStateGetter = () => boolean;

const staleAllocationLogger = createLogger({ service: "stale-allocations" });
const retryRefundLogger = createLogger({ service: "settlement-retry-refund" });

/**
 * Release budget allocations that have sat `'locked'` past the horizon with no
 * settlement, returning the held funds to the delegator.
 *
 * **Releases what the LEDGER holds, never `amount_locked`.** The row's
 * `amount_locked` is a claim; the ledger is the fact. Allocation rows are also
 * written on never-debited paths — free agents, and (before the funding check
 * was corrected) any listing priced above zero whose `pay_to_address` was
 * absent, which read as free. Crediting `amount_locked` against such a row
 * mints balance the relay never received, as `allocation_release` — a type
 * carrying neither the dispute-window hold nor the promotional-grant hold, so
 * immediately withdrawable. `reconcileLedger` cannot see it either: the credit
 * is itself a ledger row, so the balance equation stays self-consistent.
 *
 * The x402 lane is safe under this rule rather than in spite of it. An x402
 * payment is credited to the delegator as a `deposit` BEFORE the hold is taken,
 * so a task that never allocated leaves that deposit sitting in the delegator's
 * balance — there is nothing to release because they were never debited, and
 * they are not out of pocket. Releasing `amount_locked` there would pay them
 * twice.
 *
 * Extracted from the cleanup interval so tests drive THIS function rather than
 * a re-implementation of it. The previous coverage
 * (`money-loop-failures.test.ts`) copied the loop body into the test — a
 * modeled composition that stays green no matter what the real loop does.
 *
 * @param resolveDelegator maps a task id to its submitter, when the task is
 *   still in the queue; falls back to the allocation's own `motebit_id`.
 * @returns the number of allocations released.
 */
export function releaseStaleAllocations(
  db: MotebitDatabase["db"],
  now: number,
  horizonMs: number,
  resolveDelegator: (taskId: string) => string | undefined,
  /**
   * Whether the task is granted and unanswered (one task, one body —
   * `TaskClaims.holdsUnresolvedGrant`): its executor may have run it, so
   * its hold is never refunded as stale. It is flagged
   * (`review_reason = 'undetermined'`) and stays locked until the
   * executor's signed result settles it. Absent: no task is.
   */
  holdsUnresolvedGrant?: (taskId: string) => boolean,
): number {
  try {
    const cutoff = now - horizonMs;
    const stale = db
      .prepare(
        "SELECT allocation_id, task_id, motebit_id, amount_locked, claim_unrecoverable_at FROM relay_allocations WHERE status = 'locked' AND created_at < ?",
      )
      .all(cutoff) as Array<{
      allocation_id: string;
      task_id: string;
      motebit_id: string;
      amount_locked: number;
      claim_unrecoverable_at: number | null;
    }>;
    if (stale.length === 0) return 0;

    // The operator-visible flag (a marker, never an identity column): the
    // FIRST reason sticks.
    const flagForReview = (allocationId: string, reason: string): void => {
      db.prepare(
        "UPDATE relay_allocations SET review_reason = COALESCE(review_reason, ?) WHERE allocation_id = ?",
      ).run(reason, allocationId);
    };
    let released = 0;
    db.exec("BEGIN");
    try {
      for (const alloc of stale) {
        if (holdsUnresolvedGrant?.(alloc.task_id) === true) {
          flagForReview(alloc.allocation_id, "undetermined");
          continue;
        }
        // The kept-claim law (#1152 M3, claim-settlement.ts): a task whose
        // answer is claimed and not settled holds a valid signed receipt, so
        // its escrow is never refunded over it. Read from the stores (the
        // queue entry OR the archived answer), in this same synchronous turn:
        // a settlement step still awaiting before its transaction is covered.
        if (holdsUnsettledClaim(db, alloc.task_id)) {
          staleAllocationLogger.info("stale_allocation.claim_unsettled_skipped", {
            allocationId: alloc.allocation_id,
            taskId: alloc.task_id,
          });
          continue;
        }
        // A claim the operator recorded unrecoverable keeps its escrow held
        // while it is still unsettled (no timeout picks the delegator). The
        // stores are never released today, so this is the skip above again;
        // it stays so the marker is read here once stores can be released.
        if (alloc.claim_unrecoverable_at != null && holdsUnsettledClaim(db, alloc.task_id))
          continue;
        // What the ledger still holds — the one primitive every refund of an
        // allocation pays out of (allocation-escrow.ts). Holds − releases
        // alone (F3) missed a federated origin's forward.
        const held = allocationEscrowHeld(db, alloc.allocation_id);
        if (held > 0) {
          // The refund goes to the allocation's HOLD PAYER, read from the
          // ledger — never the queue's submitter guess, never a fallback to
          // the allocation's motebit_id (the worker).
          const payer = allocationHoldPayer(db, alloc.allocation_id);
          const queued = resolveDelegator(alloc.task_id);
          if (payer === null) {
            // No single payer to refund: the allocation stays `locked`,
            // flagged for the operator (visible), never retired holding money.
            flagForReview(alloc.allocation_id, "unroutable_refund");
            staleAllocationLogger.error("stale_allocation.unroutable", {
              allocationId: alloc.allocation_id,
              held,
            });
            continue;
          }
          if (queued !== undefined && queued !== payer) {
            staleAllocationLogger.warn("stale_allocation.submitter_differs_from_payer", {
              allocationId: alloc.allocation_id,
              submitter: queued,
              payer,
            });
          }
          moveAllocationMoney(db, {
            kind: "sweep_refund",
            allocationId: alloc.allocation_id,
            amount: held,
            party: payer,
            description: `Stale allocation release for task ${alloc.task_id}`,
          });
        } else {
          // Nothing was ever debited for this row, it was already released,
          // or a federated forward consumed it. The status flip below still
          // retires the row so it stops being reconsidered.
          staleAllocationLogger.warn("stale_allocation.unfunded_skipped", {
            allocationId: alloc.allocation_id,
            taskId: alloc.task_id,
            claimed: alloc.amount_locked,
            reason:
              "allocation holds nothing on the ledger — never debited (best-effort path) or already released; release skipped to prevent minting unfunded balance",
          });
        }
        released += db
          .prepare(
            "UPDATE relay_allocations SET status = 'released', released_at = ? WHERE allocation_id = ? AND status = 'locked'",
          )
          .run(now, alloc.allocation_id).changes;
      }
      db.exec("COMMIT");
      return released;
    } catch (err) {
      db.exec("ROLLBACK");
      staleAllocationLogger.error("stale_allocation.release_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return 0;
    }
  } catch {
    return 0; // Best-effort cleanup
  }
}

/**
 * A federated forward whose delivery retries are exhausted (or whose peer is
 * gone): in ONE transaction, the forward becomes `failed` — its gross returns
 * to the escrow (`forward_return`) — and what the escrow then holds is
 * refunded to the allocation's HOLD PAYER (`retry_exhaustion_refund`). C1: the
 * forward used to count as moved whether or not the peer acknowledged it, so
 * this refund read 0 and the allocation was retired `released` holding the
 * delegator's money. P2: the payee is read from the ledger, never the task
 * queue's submitter with a fallback to the allocation's motebit_id (the
 * worker). An allocation under dispute keeps its escrow for the dispute's
 * fund action; one with no single hold payer is flagged for the operator.
 *
 * Extracted from the settlement-retry loop so tests drive THIS function.
 */
export function refundExhaustedForward(
  db: MotebitDatabase["db"],
  retry: { retry_id: string; settlement_id: string; task_id: string },
): "refunded" | "returned" | "skipped" {
  const refundId = crypto.randomUUID();
  db.exec("BEGIN");
  try {
    const alloc = db
      .prepare(
        "SELECT allocation_id, status, amount_locked, claim_unrecoverable_at FROM relay_allocations WHERE task_id = ?",
      )
      .get(retry.task_id) as
      | {
          allocation_id: string;
          status: string;
          amount_locked: number;
          claim_unrecoverable_at: number | null;
        }
      | undefined;
    if (!alloc) {
      db.exec("ROLLBACK");
      return "skipped";
    }
    const fwd = forwardOf(db, retry.settlement_id);
    let returned = false;
    if (fwd && fwd.status === "pending" && fwd.allocation_id === alloc.allocation_id) {
      moveAllocationMoney(db, {
        kind: "forward_return",
        allocationId: alloc.allocation_id,
        amount: fwd.gross_amount,
        settlementId: retry.settlement_id,
      });
      returned = true;
    }
    const held = allocationEscrowHeld(db, alloc.allocation_id);
    // The kept-claim law (#1152 M3): on a still-`locked` allocation, a claim
    // the operator recorded unrecoverable, while it is still unsettled,
    // keeps its escrow held — never
    // refunded to the delegator over the valid receipt. (An unsettled claim
    // alone does not stop this refund: a federated origin's claim settles BY
    // this forward, and exhaustion is the evidence it was never delivered.)
    // An allocation a verdict already closed is not the claim's to hold.
    const claimHeld =
      alloc.status === "locked" &&
      alloc.claim_unrecoverable_at != null &&
      holdsUnsettledClaim(db, retry.task_id);
    if (alloc.status === "disputed" || claimHeld || held <= 0) {
      db.exec("COMMIT");
      retryRefundLogger.info("settlement.retry.refund_skipped", {
        retryId: retry.retry_id,
        taskId: retry.task_id,
        allocationId: alloc.allocation_id,
        forwardReturned: returned,
        reason:
          alloc.status === "disputed"
            ? "allocation under dispute — its fund action distributes the escrow"
            : claimHeld
              ? "settlement claim recorded unrecoverable — the escrow stays held"
              : "allocation holds nothing on the ledger — never debited or already released",
      });
      return returned ? "returned" : "skipped";
    }
    const payer = allocationHoldPayer(db, alloc.allocation_id);
    if (payer === null) {
      db.prepare(
        "UPDATE relay_allocations SET review_reason = COALESCE(review_reason, 'unroutable_refund') WHERE allocation_id = ?",
      ).run(alloc.allocation_id);
      db.exec("COMMIT");
      retryRefundLogger.error("settlement.retry.refund_unroutable", {
        retryId: retry.retry_id,
        allocationId: alloc.allocation_id,
        held,
      });
      return returned ? "returned" : "skipped";
    }
    moveAllocationMoney(db, {
      kind: "retry_exhaustion_refund",
      allocationId: alloc.allocation_id,
      amount: held,
      party: payer,
      description: `Retry exhaustion refund for task ${retry.task_id}`,
    });
    db.prepare(
      "UPDATE relay_allocations SET status = 'released', released_at = ? WHERE allocation_id = ? AND status = 'locked'",
    ).run(Date.now(), alloc.allocation_id);
    // Audit row: what was actually refunded (the ledger hold), to whom.
    db.prepare(
      "INSERT OR IGNORE INTO relay_refund_log (refund_id, retry_id, task_id, allocation_id, delegator_id, amount, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'completed', ?)",
    ).run(refundId, retry.retry_id, retry.task_id, alloc.allocation_id, payer, held, Date.now());
    db.exec("COMMIT");
    retryRefundLogger.info("settlement.retry.refunded", {
      refundId,
      taskId: retry.task_id,
      allocationId: alloc.allocation_id,
      amount: held,
      claimed: alloc.amount_locked,
      delegator: payer,
    });
    return "refunded";
  } catch (err) {
    db.exec("ROLLBACK");
    retryRefundLogger.error("settlement.retry.refund_txn_failed", {
      refundId,
      retryId: retry.retry_id,
      taskId: retry.task_id,
      error: err instanceof Error ? err.message : String(err),
    });
    return "skipped";
  }
}

export interface SyncRelayConfig {
  dbPath?: string;
  /**
   * The operator's master token (`MOTEBIT_API_TOKEN`). REQUIRED unless
   * `authPosture` carries one or is the minted insecure-dev posture: every
   * master-token gate is installed from it. `createSyncRelay` throws without
   * one, and a hand-wired middleware with no token installs SEALED gates
   * (401), never open ones (auth-posture.ts `masterGateToken`).
   */
  apiToken?: string;
  /**
   * The posture `resolveRelayAuthPosture(env)` decided — the ONE decision
   * every entry point (server.ts, library embedders, `motebit relay up`)
   * makes. A `token` posture supplies the token when `apiToken` is unset.
   * Only the insecure-dev posture it MINTS (opt-in + NODE_ENV development /
   * test) lets a relay run with the master-token routes open; a hand-built
   * object or a bare boolean never does.
   */
  authPosture?: RelayAuthPosture;
  /**
   * The operator's first-party identity list (`MOTEBIT_FIRST_PARTY_IDENTITIES`):
   * `motebit_id → public_key`, each read from that service's own
   * `motebit.json`. Scopes the E-op allowance for legacy-id molecules and is
   * the first-party match of the identity-authority census Q7
   * (device-authority containment §4). Absent ⇒ empty.
   */
  firstPartyIdentities?: ReadonlyMap<string, string>;
  corsOrigin?: string;
  enableDeviceAuth?: boolean; // When true, validates per-device tokens (default: true)
  /**
   * Permit registered agent / federation peer endpoints on loopback or
   * private networks (local development, tests). Default false: a deployed
   * relay refuses to persist — or forward to — any endpoint that is not a
   * globally-routable destination (`@motebit/sdk` outbound URL law).
   */
  allowPrivateEndpoints?: boolean;
  /** x402 on-chain payment for task submission. Required in production. */
  x402: X402Config;
  /** When true, relay issues AgentReputationCredentials on verified receipts. Default: false (peer-issued). */
  issueCredentials?: boolean;
  /** When true, relay starts in emergency freeze mode — all write operations are suspended. */
  emergencyFreeze?: boolean;
  /**
   * STOPGAP (2026-11-30): seed-transfer pairing is suspended. Absent or any
   * value but `false` ⇒ `/pairing/initiate` and `/pairing/:id/approve` answer
   * 503 PAIRING_SUSPENDED (`pairing.ts`). Production never sets it; only a
   * test whose fixture enrols a device through pairing passes `false`.
   */
  pairingSuspended?: boolean;
  /** Shutdown state getter — health check returns 503 when true. Injected by standalone boot. */
  getShuttingDown?: ShutdownStateGetter;
  /** Max pending tasks per submitter. Default: 1000. */
  maxTasksPerSubmitter?: number;
  /**
   * How long a serving body's leased task claim holds without a renewal
   * before the claimer counts as lost and the task as undetermined
   * (`task-claim.ts`). Default: `TASK_CLAIM_LEASE_MS` (30 s).
   */
  taskClaimLeaseMs?: number;
  /**
   * Graceful-shutdown drain grace in ms — how long `close()` waits for
   * connected clients to disconnect voluntarily before force-closing.
   * Default: 5000 (production). Tests set this low (the test harness uses
   * mock WebSocket connections that never disconnect, so the full grace
   * would otherwise be paid on every `close()` in `afterEach` — ~5s per
   * test — making the relay suite slow and timer-bound, which is what
   * amplifies contention flakes under parallel `turbo run test`).
   */
  drainGraceMs?: number;
  /**
   * The bound on how long `close()` waits for the network I/O boot started
   * without awaiting (the x402 facilitator initialize, the deposit
   * detector's boot tick, the Solana network warm-up). Past it that I/O is
   * aborted (where its client supports it) and abandoned, and the database
   * closes regardless: a peer that accepts and never answers must not hold
   * a shutdown past Fly's `kill_timeout` (5 s). Default
   * {@link SHUTDOWN_STARTUP_WORK_DEADLINE_MS} (2 s). Must be finite, positive
   * and at most {@link MAX_SHUTDOWN_STARTUP_WORK_DEADLINE_MS} (30 s, the
   * entry's force-exit); anything else throws a `RangeError` at construction.
   */
  shutdownDeadlineMs?: number;
  /**
   * How long a runtime-side command (`POST /api/v1/agents/:id/command`)
   * waits for the runtime's answer before answering 504. Default 30000.
   * Held per relay — the route closure passes it into every forward — so
   * two relays in one process each keep their own (issue #691 item 5).
   */
  commandTimeoutMs?: number;
  /** Federation configuration. Omit to disable federation. */
  federation?: {
    /** Display name for this relay in the federation. */
    displayName?: string;
    /** Public endpoint URL for this relay (how peers reach us). */
    endpointUrl?: string;
    /** Enable/disable federation entirely. Default: true when endpointUrl is set. */
    enabled?: boolean;
    /** Maximum number of active peers. Default: 50. */
    maxPeers?: number;
    /** Auto-accept incoming peering proposals. Default: false. */
    autoAcceptPeers?: boolean;
    /** Allowlist of relay IDs that can peer. Empty = allow any. */
    allowedPeers?: string[];
    /** Blocklist of relay IDs that cannot peer. Takes precedence over allowlist. */
    blockedPeers?: string[];
    /**
     * Per-request timeout for outbound `POST /federation/v1/horizon/witness`
     * solicitations during a horizon advance (phase 4b-3). Default 10s.
     */
    witnessSolicitationTimeoutMs?: number;
    /**
     * Periodic interval for the revocation-events horizon advance loop.
     * Default 1h. Operational tuning knob (not a doctrinal commitment).
     */
    revocationHorizonIntervalMs?: number;
    /**
     * Require a valid per-hop sender signature on inbound `/federation/v1/discover`
     * (relay-federation@1.4 §4.1.1). Default: TRUE since the #188 sunset —
     * `DEFAULT_REQUIRE_DISCOVER_SIGNATURE` (federation.ts) — an unsigned inbound
     * discover rejects (403). The production boot wires this from that canonical
     * constant via `buildRelayConfigFromEnv` (relay-config.ts); an operator
     * peering with a pre-1.3 relay sets `MOTEBIT_FEDERATION_REQUIRE_DISCOVER_SIGNATURE=false`
     * explicitly (config-restorable opt-out). Passed straight through to
     * `FederationConfig.requireDiscoverSignature`.
     */
    requireDiscoverSignature?: boolean;
  };
  /** Platform fee rate for settlement (0–1). Default: 0.05 (5%). Protocol supports any value. */
  platformFeeRate?: number;
  /**
   * Free "first taste" credit knobs, read ONCE at boot (strictly) — never
   * per grant from `process.env`. Default: `freeCreditConfigFromEnv()`.
   */
  freeCredit?: FreeCreditConfig;
  /** EVM treasury reconciliation cadence. Default: `MOTEBIT_TREASURY_RECONCILIATION_INTERVAL_MS` or 15 min. */
  treasuryReconciliationIntervalMs?: number;
  /** x402 settlement reconciliation cadence. Default: `MOTEBIT_X402_RECONCILIATION_INTERVAL_MS` or 60 s. */
  x402ReconciliationIntervalMs?: number;
  /** Solana treasury reconciliation cadence. Default: `MOTEBIT_SOLANA_TREASURY_RECONCILIATION_INTERVAL_MS` or 15 min. */
  solanaTreasuryReconciliationIntervalMs?: number;
  /**
   * Passphrase for encrypting the relay's identity key at rest. When set,
   * the relay's Ed25519 private key is AES-GCM encrypted with a key derived
   * via PBKDF2-600K from this passphrase. Omit for plaintext storage.
   *
   * Passed explicitly rather than read from env at call-site so library
   * embedders, tests, and multi-tenant deployments can inject it.
   * Standalone `createSyncRelayStandalone` reads `MOTEBIT_RELAY_KEY_PASSPHRASE`
   * from the environment and sets this field.
   */
  relayKeyPassphrase?: string;
  /** Stripe Checkout configuration. Omit to disable Stripe deposits. */
  stripe?: {
    secretKey: string;
    webhookSecret: string;
    currency?: string; // default 'usd'
  };
  /**
   * Pluggable on-ramp adapter for the paved funding flow. When set,
   * `POST /api/v1/onramp/session` returns a redirect URL the surface
   * can open to launch the provider's hosted purchase flow (e.g.,
   * Stripe Crypto Onramp). When omitted, the endpoint returns 503.
   *
   * The default behavior when `stripe.secretKey` is configured is to
   * auto-construct a `StripeCryptoOnrampAdapter` using the same
   * secret key. Pass an explicit adapter here to override (e.g., to
   * inject a mock adapter in tests, or to plug in a different provider
   * like MoonPay or Ramp Network).
   */
  onramp?: OnrampAdapter;
  /**
   * Pluggable off-ramp adapter for the crypto→fiat withdrawal flow.
   * When set, `POST /api/v1/offramp/session` creates a Bridge transfer
   * and returns deposit instructions (the motebit sends USDC to Bridge's
   * deposit address, Bridge converts and ACH's to the user's bank).
   * When omitted, the endpoint returns 503.
   *
   * Auto-constructed from `bridge.apiKey` when Bridge is configured.
   */
  offramp?: OfframpAdapter;
  /**
   * Bridge.xyz configuration. `apiKey` alone enables the Path-3 user-
   * initiated off-ramp (`BridgeOfframpAdapter` — user is the KYC'd
   * customer). `customerId` additionally registers `BridgeSettlementRail`
   * for own-account treasury operations.
   */
  bridge?: {
    /** Bridge API key. */
    apiKey: string;
    /**
     * Motebit operator's Bridge customer ID. Required only to register
     * `BridgeSettlementRail` (treasury). Omit to enable only the
     * user-initiated off-ramp adapter.
     */
    customerId?: string;
    /** Source payment rail for withdrawals (e.g., "base"). Default: "base". */
    sourcePaymentRail?: string;
    /** Source currency (e.g., "usdc"). Default: "usdc". */
    sourceCurrency?: string;
    /** Bridge API base URL. Default: "https://api.bridge.xyz/v0". */
    baseUrl?: string;
    /** Webhook public key (PEM) for signature verification. Omit to skip verification (dev only). */
    webhookPublicKey?: string;
  };
  /**
   * Test override: pre-built operator-side Solana transfer primitive
   * for Path 0 withdrawal dispatch. When provided, the relay uses this
   * instead of constructing one from `SOLANA_RPC_URL` + the relay
   * identity seed. Tests inject a fake-adapter-backed instance; production
   * leaves this undefined so the auto-construction path runs.
   */
  operatorSolanaTransfer?: import("@motebit/wallet-solana").OperatorSolanaTransfer;
  /**
   * The chain the payer of a P2P `payment_proof` is read from at submission
   * (#918, p2p-payer.ts). Omitted: built from `SOLANA_RPC_URL` (+
   * `SOLANA_USDC_MINT`); `null` when that is unset, which refuses every P2P
   * submission. Tests inject a fake chain.
   */
  p2pPaymentChain?: import("./p2p-payer.js").P2pPaymentChain | null;
  /**
   * The chain reads x402 reconciliation proves execution with (#907 rounds
   * 2–3, x402-settlements.ts). Omitted: JSON-RPC over
   * `X402_RPC_URL_<NETWORK>` else `DEFAULT_RPC_URLS[x402.network]`, at the
   * deposit detector's confirmation depth for the chain; `null` disables the
   * loop and the operator resolve door (pending records then wait). Tests
   * inject a fake.
   */
  x402ChainReader?: import("./x402-settlements.js").X402ChainReader | null;
  /**
   * The x402 facilitator client both consumers use (the settlement rail and
   * the task-route middleware). Omitted: `createX402FacilitatorClient` — the
   * one canonical construction (rule 16), which talks HTTP to the
   * facilitator. Tests inject the in-process fake (`x402-fake-facilitator.ts`)
   * so a test relay never reaches the network.
   */
  x402FacilitatorClient?: unknown;
  /**
   * The EVM RPC the deposit detector scans with. Omitted: JSON-RPC over
   * `DEFAULT_RPC_URLS[x402.network]`; `null` disables the detector (tests —
   * its boot tick is otherwise a real request to a public RPC).
   */
  depositDetectorRpc?: import("@motebit/evm-rpc").EvmRpcAdapter | null;
  /**
   * The transport to peer relays (`PeerFetch` in `federation.ts`): discover
   * fan-out and re-forward, task forward, result delivery, settlement forward
   * and its retries, heartbeats. Omitted: the
   * global `fetch`. Tests inject an in-process peer network
   * (`TEST_RELAY_NETWORK`) so a peer registered at a fake endpoint is never
   * dialed.
   */
  federationPeerFetch?: import("./federation.js").PeerFetch;
  /**
   * Cadence (ms) of the supervised re-read of the Solana RPC's genesis hash
   * while the network is unresolved (#954, `solana-network.ts`). Default
   * `SOLANA_NETWORK_CHECK_INTERVAL_MS` (30s).
   */
  solanaNetworkCheckIntervalMs?: number;
  /** Bound (ms) on one genesis-hash read. Default: 5s. */
  solanaNetworkTimeoutMs?: number;
  /**
   * Retry cadence (ms) of the supervised transparency-anchor loop. Default
   * `TRANSPARENCY_ANCHOR_RETRY_MS` (60s). Tests shorten it.
   */
  transparencyAnchorIntervalMs?: number;
  /**
   * STAGING/development-only: deterministic vote policy for the §6.2
   * federation orchestrator's peer-side vote-request endpoint. When set,
   * every incoming /federation/v1/disputes/:disputeId/vote-request
   * returns this outcome. Used by `scripts/test-federation-live.mjs`
   * Phase 8 to satisfy the gate-6 vote_policy_configured check across
   * the K4 staging mesh.
   *
   * Production relays MUST leave this undefined — the safe default is
   * 501 `policy_not_configured` per `spec/relay-federation-v1.md`
   * §16.2 mandate-callback semantics. Standalone `createSyncRelayStandalone`
   * reads `MOTEBIT_TEST_VOTE_POLICY` from the environment and emits a
   * startup-log warning when set.
   */
  testVotePolicy?: "upheld" | "overturned" | "split";
}

export interface SyncRelay {
  app: Hono;
  close(): Promise<void>;
  /** Connected WebSocket clients per motebitId. Exposed for testing. */
  connections: Map<string, ConnectedDevice[]>;
  /** Persistent relay identity. Stable across restarts. */
  relayIdentity: {
    relayMotebitId: string;
    publicKeyHex: string;
    did: string;
  };
  /** Database handle. Exposed for testing (plan store, audit sink, etc.). */
  moteDb: MotebitDatabase;
  /** Whether the relay is in emergency freeze mode (all writes suspended). */
  emergencyFreeze: boolean;
  /** Total number of connected WebSocket clients across all identities. */
  getConnectionCount(): number;
  /** Whether the relay is currently draining WebSocket connections. */
  isDraining: boolean;
  /**
   * Path 0 payout resolution (#990) — the supervised loop's tick, exposed so
   * a test can run one deterministically.
   */
  withdrawalPayouts: { resolveOnce(): Promise<void> };
  /**
   * Settlement recovery (#890 round 10): the boot pass, and one pass on
   * demand (the supervised loop runs it every minute). Exposed for testing.
   */
  /**
   * The task TTL pass (one task, one body — task-claim.ts): mark unanswered
   * tasks past their TTL (never granted ⇒ expired visibly; granted ⇒
   * undetermined), sweep the queue, release stale allocation holds (never a
   * granted task's). The supervised `task-cleanup` loop runs it every
   * minute; exposed so a test can run it at a future `now`.
   */
  taskLifecycle: {
    sweep(now?: number): void;
  };
  settlementRecovery: {
    booted: Promise<SettlementRecoveryReport | null>;
    sweep(opts?: { graceMs?: number; now?: number }): Promise<SettlementRecoveryReport>;
  };
}

// === Factory ===

/**
 * Default bound on how long `close()` waits for boot's untracked network I/O
 * (`SyncRelayConfig.shutdownDeadlineMs`). Well inside Fly's 5 s
 * `kill_timeout`, so the database always closes before the machine is killed.
 */
export const SHUTDOWN_STARTUP_WORK_DEADLINE_MS = 2_000;
/**
 * The largest `shutdownDeadlineMs` accepted: `server.ts` force-exits at 30 s
 * (`SHUTDOWN_TIMEOUT_MS`), so a longer bound could never be honoured.
 */
export const MAX_SHUTDOWN_STARTUP_WORK_DEADLINE_MS = 30_000;

/** `shutdownDeadlineMs` or the default; refuses a value no shutdown could honour. */
function validShutdownDeadlineMs(ms: number | undefined): number {
  if (ms === undefined) return SHUTDOWN_STARTUP_WORK_DEADLINE_MS;
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_SHUTDOWN_STARTUP_WORK_DEADLINE_MS) {
    throw new RangeError(
      `shutdownDeadlineMs must be a finite number of milliseconds in ` +
        `(0, ${MAX_SHUTDOWN_STARTUP_WORK_DEADLINE_MS}], got ${String(ms)}`,
    );
  }
  return ms;
}
/** Of that deadline, the share left for aborted work to settle and log. */
const SHUTDOWN_ABORT_GRACE_MS = 100;

/** Whether `work` settles within `ms` — the timer never outlives the answer. */
function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), Math.max(0, ms));
    void work.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/**
 * The master token is a boot requirement, not a mode (fail-closed config).
 * Returns the token every master-token gate is installed from, or
 * `undefined` ONLY for an insecure-dev posture minted by
 * `resolveRelayAuthPosture` (announced at warn level). Throws otherwise.
 */
export function assertMasterTokenConfigured(
  config: Pick<SyncRelayConfig, "apiToken" | "authPosture">,
): string | undefined {
  if (config.apiToken != null && config.apiToken.trim() !== "") return config.apiToken;
  const posture: unknown = config.authPosture;
  if (
    typeof posture === "object" &&
    posture !== null &&
    (posture as { kind?: unknown }).kind === "token" &&
    typeof (posture as { token?: unknown }).token === "string" &&
    (posture as { token: string }).token.trim() !== ""
  ) {
    return (posture as { token: string }).token;
  }
  if (isInsecureDevPosture(posture)) {
    createLogger({ service: "relay" }).warn("relay.insecure_no_auth", {
      reason:
        "MOTEBIT_RELAY_INSECURE_NO_AUTH is set and no MOTEBIT_API_TOKEN is configured: " +
        "every master-token route (admin, state/memory/audit export, sync) is UNAUTHENTICATED. " +
        `Local development only (NODE_ENV=${posture.nodeEnv}).`,
    });
    return undefined;
  }
  throw new Error(
    "MOTEBIT_API_TOKEN is required: the relay refuses to start without a master token, " +
      "because every admin, export and sync route is gated by it. Set MOTEBIT_API_TOKEN " +
      "(config `apiToken`) to a non-empty secret. For local development only, " +
      "MOTEBIT_RELAY_INSECURE_NO_AUTH=1 with NODE_ENV=development (config `authPosture` from " +
      "`resolveRelayAuthPosture`) starts the relay with those routes open.",
  );
}

export async function createSyncRelay(config: SyncRelayConfig): Promise<SyncRelay> {
  const apiToken = assertMasterTokenConfigured(config);
  const {
    dbPath = ":memory:",
    authPosture,
    corsOrigin = "*",
    enableDeviceAuth = true,
    allowPrivateEndpoints = parseBoolEnv("MOTEBIT_ALLOW_PRIVATE_ENDPOINTS", false),
    x402: x402Config,
    // Note: this fallback-to-env read exists for library-mode embedders
    // (tests, programmatic use) that don't go through the standalone boot
    // path. The standalone boot path in `createSyncRelayStandalone` reads
    // every env var explicitly and passes them as config fields, so this
    // branch is never taken from production.
    issueCredentials = parseBoolEnv("MOTEBIT_RELAY_ISSUE_CREDENTIALS", false),
    federation: federationConfig,
    stripe: stripeConfig,
    bridge: bridgeConfig,
    onramp: onrampOverride,
    offramp: offrampOverride,
    operatorSolanaTransfer: operatorSolanaTransferOverride,
    platformFeeRate = parseFloatEnv("MOTEBIT_PLATFORM_FEE_RATE", 0.05),
    // Every money knob is parsed HERE, at boot, strictly — a malformed value
    // throws `RelayEnvConfigError` before the relay opens its database, never
    // on the first grant or the first loop tick.
    freeCredit: freeCreditConfig = freeCreditConfigFromEnv(),
    treasuryReconciliationIntervalMs = parseIntEnv(
      "MOTEBIT_TREASURY_RECONCILIATION_INTERVAL_MS",
      15 * 60_000,
      RECONCILIATION_INTERVAL_BOUNDS,
    ),
    x402ReconciliationIntervalMs = parseIntEnv(
      "MOTEBIT_X402_RECONCILIATION_INTERVAL_MS",
      60_000,
      RECONCILIATION_INTERVAL_BOUNDS,
    ),
    solanaTreasuryReconciliationIntervalMs = parseIntEnv(
      "MOTEBIT_SOLANA_TREASURY_RECONCILIATION_INTERVAL_MS",
      15 * 60_000,
      RECONCILIATION_INTERVAL_BOUNDS,
    ),
  } = config;

  // Async work boot starts but does not await (a warm-up read, a first loop
  // tick, a facilitator handshake). close() waits for all of it — so on a
  // healthy network no request, log line or database write outlives the
  // relay that started it — but only up to `shutdownDeadlineMs`: past it,
  // `shutdownSignal` aborts what can be aborted and the DB closes anyway.
  const startupWork: Promise<unknown>[] = [];
  const trackStartupWork = (work: Promise<unknown>): void => {
    startupWork.push(work);
  };
  const shutdownController = new AbortController();
  const shutdownDeadlineMs = validShutdownDeadlineMs(config.shutdownDeadlineMs);
  /** `fetch` whose requests the relay's shutdown aborts (on top of the caller's own signal). */
  const shutdownAwareFetch: typeof globalThis.fetch = (input, init) =>
    globalThis.fetch(input, {
      ...init,
      signal: init?.signal
        ? AbortSignal.any([init.signal, shutdownController.signal])
        : shutdownController.signal,
    });

  const stripeClient = stripeConfig ? new Stripe(stripeConfig.secretKey) : null;
  const subscriptionEventAdapter: SubscriptionEventAdapter | null =
    stripeClient && stripeConfig
      ? new StripeSubscriptionEventAdapter({
          stripeClient,
          webhookSecret: stripeConfig.webhookSecret,
        })
      : null;

  // Strict driver — requires native better-sqlite3 (declared directly in
  // services/relay/package.json so `pnpm deploy --prod` flattens it into the
  // runtime image). No database file ever falls back to sql.js any more
  // (`openMotebitDatabase` falls back only for `:memory:`); both factories
  // refuse a file with a typed DatabaseOpenError. If better-sqlite3 is
  // missing at runtime this throws `native_unavailable` at boot — a loud
  // failure, never a silent downgrade of the only centralized, durability-
  // sensitive node in the architecture.
  // See drift-defenses #42 and docs/doctrine/settlement-rails.md.
  const moteDb: MotebitDatabase = createMotebitDatabase(dbPath);
  const eventStore = new EventStore(moteDb.eventStore);
  const identityManager = new IdentityManager(moteDb.identityStorage, eventStore);

  // --- Tables from extracted modules (federation must precede relay schema for ALTER TABLE) ---
  createFederationTables(moteDb.db);
  createPairingTables(moteDb.db);
  createDataSyncTables(moteDb.db);
  createAccountTables(moteDb.db);
  createWithdrawalTables(moteDb.db);
  createProofTable(moteDb.db);
  createWalletTable(moteDb.db);
  createIdempotencyTable(moteDb.db);

  // --- Settlement rail registry (after DB + tables so proofs can persist) ---
  const railRegistry = new SettlementRailRegistry();
  const proofCallback =
    (railName: string) =>
    (
      settlementId: string,
      proof: { reference: string; railType: string; network?: string; confirmedAt: number },
    ) =>
      storeSettlementProof(moteDb.db, settlementId, proof, railName);

  if (stripeClient && stripeConfig) {
    railRegistry.register(
      new StripeSettlementRail({
        stripeClient,
        webhookSecret: stripeConfig.webhookSecret,
        currency: stripeConfig.currency,
        onProofAttached: proofCallback("stripe"),
        logger: createLogger({ service: "stripe-rail" }),
      }),
    );
  }
  // Fail closed (#907 round 11): the x402 gate is never armed for a network
  // the reconciler cannot read — an unknown settle outcome there could never
  // be proven from the chain. An embedder that injects `x402ChainReader`
  // (including `null`, which disables the loop) has taken that decision itself.
  if (x402Config?.payToAddress && config.x402ChainReader === undefined) {
    const { DEFAULT_RPC_URLS, CONFIRMATIONS_BY_CHAIN } = await import("./deposit-detector.js");
    const { x402ReconcilerCanRead } = await import("./x402-settlements.js");
    if (!x402ReconcilerCanRead(x402Config.network, DEFAULT_RPC_URLS, CONFIRMATIONS_BY_CHAIN)) {
      throw new Error(
        `x402 payments are configured for ${x402Config.network}, but x402 reconciliation cannot read that chain (no RPC URL — set X402_RPC_URL_<NETWORK> — or no confirmation depth). Refusing to arm the x402 gate.`,
      );
    }
  }
  if (x402Config?.payToAddress) {
    try {
      // Single canonical adapter — chooses CDP vs default facilitator based on
      // env shape, fail-fast on mainnet misconfiguration. See x402-facilitator.ts.
      const { createX402FacilitatorClient } = await import("./x402-facilitator.js");
      const facilitatorClient = (config.x402FacilitatorClient ??
        (await createX402FacilitatorClient(x402Config))) as ConstructorParameters<
        typeof X402SettlementRail
      >[0]["facilitatorClient"];
      railRegistry.register(
        new X402SettlementRail({
          facilitatorClient,
          network: x402Config.network,
          payToAddress: x402Config.payToAddress,
          onProofAttached: proofCallback("x402"),
          logger: createLogger({ service: "x402-rail" }),
        }),
      );
    } catch (err) {
      // Mainnet-credential-missing is fail-fast: refuse to boot rather than
      // start in a half-mainnet state. Other errors (transient import failure
      // in test environments without @x402/core) preserve the prior soft-warn.
      const { X402ConfigError } = await import("./x402-facilitator.js");
      if (err instanceof X402ConfigError) throw err;
      console.warn(
        "x402 settlement rail not registered:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }
  // BridgeSettlementRail registration gates on `customerId` — the field is
  // structurally held by the rail for the future `convertOwnAccount`
  // treasury method (see `packages/settlement-rails/src/bridge-rail.ts`
  // header). Without an operator customer ID, no rail-side surface has
  // anything to dispatch, and the off-ramp adapter below uses `apiKey`
  // only — so the rail block must not block off-ramp activation.
  if (bridgeConfig?.customerId) {
    const operatorCustomerId = bridgeConfig.customerId;
    const baseUrl = bridgeConfig.baseUrl ?? "https://api.bridge.xyz/v0";
    const bridgeApiKey = bridgeConfig.apiKey;
    const bridgeClient: import("@motebit/settlement-rails").BridgeClient = {
      async createTransfer(params) {
        const res = await fetch(`${baseUrl}/transfers`, {
          method: "POST",
          headers: {
            "Api-Key": bridgeApiKey,
            "Content-Type": "application/json",
            "Idempotency-Key": params.idempotencyKey,
          },
          body: JSON.stringify({
            on_behalf_of: params.onBehalfOf,
            amount: params.amount,
            source: {
              currency: params.sourceCurrency,
              payment_rail: params.sourcePaymentRail,
            },
            destination: {
              currency: params.destinationCurrency,
              payment_rail: params.destinationPaymentRail,
              ...(params.destinationAddress ? { to_address: params.destinationAddress } : {}),
              ...(params.externalAccountId
                ? { external_account_id: params.externalAccountId }
                : {}),
            },
          }),
        });
        if (!res.ok) throw new Error(`Bridge API: ${res.status} ${res.statusText}`);
        const data = (await res.json()) as Record<string, unknown>;
        return {
          id: data.id as string,
          state: data.state as string,
          amount: data.amount as string,
          receipt: data.receipt as
            { sourceTxHash?: string; destinationTxHash?: string } | undefined,
          source: data.source as { paymentRail: string } | undefined,
          destination: data.destination as { paymentRail: string } | undefined,
        };
      },
      async getTransfer(transferId) {
        const res = await fetch(`${baseUrl}/transfers/${transferId}`, {
          headers: { "Api-Key": bridgeApiKey },
        });
        if (!res.ok) throw new Error(`Bridge API: ${res.status} ${res.statusText}`);
        const data = (await res.json()) as Record<string, unknown>;
        return {
          id: data.id as string,
          state: data.state as string,
          amount: data.amount as string,
          receipt: data.receipt as
            { sourceTxHash?: string; destinationTxHash?: string } | undefined,
          source: data.source as { paymentRail: string } | undefined,
          destination: data.destination as { paymentRail: string } | undefined,
        };
      },
      async isReachable() {
        try {
          const res = await fetch(`${baseUrl}/transfers?limit=1`, {
            headers: { "Api-Key": bridgeApiKey },
          });
          return res.ok;
        } catch {
          return false;
        }
      },
    };
    railRegistry.register(
      new BridgeSettlementRail({
        bridgeClient: bridgeClient,
        customerId: operatorCustomerId,
        sourcePaymentRail: bridgeConfig.sourcePaymentRail ?? "base",
        sourceCurrency: bridgeConfig.sourceCurrency ?? "usdc",
        onProofAttached: proofCallback("bridge"),
        logger: createLogger({ service: "bridge-rail" }),
      }),
    );
  }
  createSubscriptionTables(moteDb.db);

  // --- Schema: relay-owned tables, migrations, startup cleanup ---
  const { isTokenBlacklisted, isAgentRevoked } = createRelaySchema(moteDb.db);
  createRelayConfigTable(moteDb.db);
  // The deposit detector's tables are created here (they otherwise appear
  // only when it starts) so the freeze guards, installed once the task queue
  // has added its columns (below), cover them.
  createDepositDetectorTable(moteDb.db);

  // Emergency freeze: persistent kill switch. When true, all state-mutating
  // operations (POST/PUT/PATCH/DELETE) return 503. Reads remain available.
  // State persisted to SQLite — survives relay restart.
  const persistedFreeze = loadFreezeState(moteDb.db);
  const freezeState = {
    frozen: persistedFreeze.frozen,
    reason: persistedFreeze.reason,
  };
  // Config override: emergencyFreeze=true forces freeze and persists it
  if (config.emergencyFreeze && !freezeState.frozen) {
    persistFreeze(moteDb.db, freezeState, true, "startup");
  }
  const getEmergencyFreeze = () => freezeState.frozen;
  const getFreezeReason = () => freezeState.reason;

  // Graceful shutdown state — readiness probe reports not_ready while draining.
  let draining = false;
  const DRAIN_GRACE_MS = config.drainGraceMs ?? 5_000;

  // --- Shared state ---
  const connections = new Map<string, ConnectedDevice[]>();

  // Background-loop supervisor — liveness + error observability for every
  // background loop (money movement, anchoring, reconciliation, federation,
  // cleanup). Surfaced at GET /api/v1/admin/health (`loops`). In-memory,
  // per-process by design: the question is "are this process's loops healthy
  // now". check-loops-supervised forbids raw setInterval loops in this service.
  const loopSupervisor = new LoopSupervisor();

  // TASK_TTL_MS is imported from tasks.ts — one canonical task lifetime. (A
  // local duplicate of the literal lived here until 2026-06, shadowing the
  // canonical constant; the two could drift independently.)
  const MAX_TASK_QUEUE_SIZE = 100_000;
  const MAX_TASKS_PER_SUBMITTER = config.maxTasksPerSubmitter ?? 1_000;
  const taskQueue = new TaskQueue(moteDb.db);
  // The freeze is re-checked where money is written, inside the write's own
  // transaction (a request or replay past the entry check when the freeze
  // lands commits nothing). After EVERY schema mutation — schema, migrations
  // and the task queue's settlement columns — so the guard set is the same on
  // a first boot as on a restart.
  installFreezeMoneyGuards(moteDb.db);
  // #923 PR 3a boot alarm (design §4.6): any unpinned priced entry still
  // queued (admitted under the previous release, past the deploy's drain)
  // is named in the log. Read-only, and never a boot gate.
  straddleBootAlarm(moteDb.db, createLogger({ service: "relay", module: "straddle" }));

  // --- Relay Identity: persistent Ed25519 keypair ---
  // One outbound URL policy for every persisted callback the relay will contact.
  const outboundPolicy = buildOutboundPolicy(allowPrivateEndpoints);
  const relayIdentity: RelayIdentity = await initRelayIdentity(
    moteDb.db,
    config.relayKeyPassphrase,
    createLogger({ service: "relay" }),
  );

  // --- Task routing & federation query cache ---
  const peerFetch = config.federationPeerFetch;
  const taskRouter = createTaskRouter({
    db: moteDb.db,
    relayIdentity,
    federationConfig,
    ...(peerFetch !== undefined ? { peerFetch } : {}),
  });
  const { cache: federationQueryCache, pruneInterval: federationQueryPruneInterval } =
    createFederationQueryCache(loopSupervisor);

  // --- Hono app & WebSocket ---
  const app = new Hono();
  // eslint-disable-next-line @typescript-eslint/unbound-method -- hono utility functions, not bound methods
  const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });

  const logger = createLogger({ service: "relay" });

  // --- Settlement rail manifest: log at boot so missing env-var gating is
  // visible. A rail registered at config time but not listed here means the
  // adapter silently disabled itself. Mirrors /health/ready's rails section.
  const railManifest = railRegistry.manifest();
  logger.info("relay.rails.manifest", {
    count: railManifest.length,
    rails: railManifest.map((r) => r.name),
    by_type: railManifest.reduce<Record<string, string[]>>((acc, r) => {
      (acc[r.railType] ??= []).push(r.name);
      return acc;
    }, {}),
  });

  // Service-mode motebits (molecules) register into `agent_registry`, not the
  // device store, so their signed tokens (market:listing, task:submit, …) have
  // no device row to verify against. This db-backed lookup gives
  // `verifySignedTokenForDevice` the agent-registry sibling fallback (see
  // auth.ts); bound once here and injected at every auth site so a service-mode
  // caller is verified uniformly rather than 401'd on the routes that happen to
  // omit the fallback.
  // The service-mode fallback: main's gate, unchanged (§5f DA7), verifying
  // against the holder when the identity has proven one and main's registry
  // read otherwise. The rebuild gated it on "no keyed device rows" and 401'd
  // surface-kit's `did:key` rotation client where main answers 200.
  const agentRegistryKeyLookup = (mid: string): string | null => {
    const row = moteDb.db
      .prepare("SELECT public_key FROM agent_registry WHERE motebit_id = ?")
      .get(mid) as { public_key?: string } | undefined;
    return verificationKeyFor(moteDb.db, mid, row?.public_key);
  };
  // The same resolution the verifier performs — the device row for the
  // token's `did` (the relay's device store IS this table), else the
  // fallback above — read synchronously. The WS route asks it right before
  // registering a socket, so a rotation that landed during the verification
  // await cannot leave a socket registered under the key it retired (#767).
  const keyThatVerifiesNow = (mid: string, did: string): string | null => {
    const device = moteDb.db
      .prepare("SELECT public_key FROM devices WHERE device_id = ? AND motebit_id = ?")
      .get(did, mid) as { public_key: string | null } | undefined;
    if (device != null) return device.public_key ?? null;
    return agentRegistryKeyLookup(mid);
  };
  const verifySignedTokenForDeviceWithFallback: typeof verifySignedTokenForDevice = (
    token,
    mid,
    im,
    aud,
    keyClass,
    blacklistCheck,
    agentRevokedCheck,
    agentKeyLookup,
    onReject,
    onVerified,
    holderKeyLookup,
  ) =>
    verifySignedTokenForDevice(
      token,
      mid,
      im,
      aud,
      // The class the call site demands, forwarded — never a literal here
      // (device-authority containment: a wrapper that pinned "device" would
      // quietly lift every identity-class route).
      keyClass,
      blacklistCheck,
      agentRevokedCheck,
      agentKeyLookup ?? agentRegistryKeyLookup,
      // Forward the rejection callback. This wrapper silently dropped it
      // (2026-09-14 finding): every `auth.*_token_rejected` log line and, now,
      // every rejection record depends on it reaching the verifier.
      onReject,
      // And the verification callback, for the same reason: a wrapper that
      // dropped it would leave every caller unable to say which key a token
      // verified under (the machine roster's own bucket and `bound_under`).
      onVerified,
      // The identity's holder (`identity_keys`) — what an identity-class
      // route compares the verifying key against (key-class.ts).
      holderKeyLookup ?? ((m: string) => holderKeyOf(moteDb.db, m)),
    );

  // --- Middleware (rate limiting, CORS, security headers, auth, error handling, health) ---
  // Durable auth-event record: master-token presentations + refused signed
  // tokens, kept by the relay (30-day window) so posture is proven from a
  // record, not a log tail. A failed write logs and never fails the request.
  const authEvents = createAuthEventSink(moteDb.db, (err) =>
    logger.warn("auth_events.write_failed", {
      error: err instanceof Error ? err.message : String(err),
    }),
  );

  const { allLimiters, wsLimiter } = registerMiddleware({
    app,
    apiToken,
    authPosture,
    corsOrigin,
    enableDeviceAuth,
    identityManager,
    getEmergencyFreeze,
    getFreezeReason,
    isTokenBlacklisted,
    isAgentRevoked,
    verifySignedTokenForDevice: verifySignedTokenForDeviceWithFallback,
    parseTokenPayloadUnsafe,
    recordAuthEvent: authEvents.record,
    releaseIdempotencyClaim: (key, motebitId) => releaseIdempotency(moteDb.db, key, motebitId),
    getShuttingDown: config.getShuttingDown,
    getConnectionCount: () => getConnectionCount(),
    isDraining: () => draining,
    healthCheckDeps: {
      dbProbe: () => {
        const start = performance.now();
        moteDb.db.prepare("SELECT 1").get();
        return Math.round(performance.now() - start);
      },
      getTaskQueueSize: () => taskQueue.size,
      taskQueueCapacity: MAX_TASK_QUEUE_SIZE,
      isDraining: () => draining,
      getRailManifest: () => railRegistry.manifest(),
    },
  });

  // --- Cleanup interval (task expiry, limiter cleanup, stale allocations) ---
  // Stays in index.ts because it touches the local taskQueue map and allLimiters array.
  //
  // Allocations still 'locked' this long after creation are presumed
  // abandoned (no receipt arrived) and refunded to the delegator. The horizon
  // MUST comfortably exceed the maximum task lifetime — TASK_TTL_MS plus the
  // single receipt-time extension in tasks.ts — so a live task can never have
  // its funding swept out from under it; the settlement-side allocation claim
  // (`settlement.unfunded_skipped` in tasks.ts) fails closed if a receipt
  // nevertheless arrives after release. The 3× factor encodes "initial TTL +
  // one extension, with margin".
  const STALE_ALLOCATION_HORIZON_MS = 3_600_000; // 1 hour
  if (STALE_ALLOCATION_HORIZON_MS < 3 * TASK_TTL_MS) {
    throw new Error(
      `STALE_ALLOCATION_HORIZON_MS (${STALE_ALLOCATION_HORIZON_MS}ms) must be >= 3x TASK_TTL_MS (${TASK_TTL_MS}ms) — sweeping a live task's allocation opens a refund/settlement double-credit race`,
    );
  }
  // Machine roster liveness (host-roster-store.ts, proposal D4). One door:
  // `observeHostConnection` — bind, close, this coarse flush, and the
  // shutdown flush all go through it. Clients send no periodic frames, so
  // without the flush an idle connected daemon would age while connected.
  const HOST_LIVENESS_FLUSH_MS = 5 * 60_000;
  let lastHostLivenessFlushAt = Date.now();
  const observeHost = (motebitId: string, peer: ConnectedDevice, at?: number): void => {
    try {
      observeHostConnection(moteDb.db, motebitId, peer, relayIdentity.relayMotebitId, at);
    } catch (err: unknown) {
      // A relay's one observation of a machine is not worth a crashed
      // socket handler or a starved cleanup tick.
      logger.warn("host_roster.observe_failed", {
        motebitId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  // The one binding of "a credential ended" to the sockets it admitted (#767,
  // #776; the door table is in `connection-ports.ts`). Every door that ends a
  // key or an identity takes the matching port as a REQUIRED dep. A retired
  // peer leaves `connections` synchronously, so its later `onClose` makes no
  // `onPeerClosed`; its one close-time roster observation is made here.
  //
  // A peer leaving — closed, or retired here — marks any command delivered
  // to it and not yet answered, so its deadline answers
  // `closed_after_delivery` rather than `silent` (#691 item 4). It settles
  // nothing: the runtime may still answer on its reconnect. ONE function
  // for both departures, so neither can forget it.
  const peerLeft = (motebitId: string, peer: ConnectedDevice): void => {
    // The mark first: nothing the roster observer does can skip it.
    markCommandsDeliveredTo(peer);
    observeHost(motebitId, peer);
  };
  const retirementHooks = { onRemoved: peerLeft, logger };
  const retireKeyConnections: RetireKeyConnections = (motebitId, retiredKey) => {
    const closed = closeSocketsAuthenticatedUnder(
      connections,
      motebitId,
      retiredKey,
      retirementHooks,
    );
    if (closed > 0) logger.info("ws.key_retired_sockets_closed", { motebitId, closed });
  };
  const reconcileKeyConnections: ReconcileKeyConnections = (motebitId) => {
    const closed = closeSocketsNoLongerAdmitted(
      connections,
      motebitId,
      keyThatVerifiesNow,
      retirementHooks,
    );
    if (closed > 0) logger.info("ws.key_moved_sockets_closed", { motebitId, closed });
  };
  const closeIdentityConnections: CloseIdentityConnections = (motebitId) => {
    const closed = closeSocketsOfRevokedIdentity(connections, motebitId, retirementHooks);
    if (closed > 0) logger.info("ws.identity_revoked_sockets_closed", { motebitId, closed });
  };
  const closeTokenConnections: CloseTokenConnections = (motebitId, jtis) => {
    const closed = closeSocketsAuthenticatedWith(connections, motebitId, jtis, retirementHooks);
    if (closed > 0) logger.info("ws.token_revoked_sockets_closed", { motebitId, closed });
  };
  // Only OPEN sockets are flushed or protect a row from the sweep — a
  // closed peer left in `connections` must neither refresh last_seen_at
  // nor keep its row alive (defence in depth; websocket.ts registers only
  // open sockets). Which open sockets count is `livenessKeyOf`, applied by
  // `observeHostConnection` here and by `sweepHostLiveness` itself.
  const flushHostLiveness = (at: number): void => {
    for (const [motebitId, peers] of connections) {
      for (const peer of peers) {
        if (peer.ws.readyState === WS_OPEN) observeHost(motebitId, peer, at);
      }
    }
  };
  // --- Task claims: one body per broadcast task; a lapsed lease marks it undetermined, never re-presents ---
  const taskClaims = new TaskClaims({
    taskQueue,
    connections,
    logger,
    unansweredPastExpiry: (now) => taskQueue.unansweredPastExpiry(now),
    ...(config.taskClaimLeaseMs != null ? { leaseMs: config.taskClaimLeaseMs } : {}),
  });
  // The task TTL pass (one task, one body — task-claim.ts): an unanswered
  // task past its TTL is first marked — never-granted ⇒ expired VISIBLY,
  // granted with no live lease ⇒ UNDETERMINED — and only then may the queue
  // sweep what is left; a granted, unanswered entry is never deleted, and its
  // allocation hold is never refunded by the stale sweep (it stays locked
  // until the executor's signed result settles it).
  const sweepTaskLifecycle = (now: number): void => {
    taskClaims.expire(now);
    taskQueue.cleanup(now);
    releaseStaleAllocations(
      moteDb.db,
      now,
      STALE_ALLOCATION_HORIZON_MS,
      (taskId) => taskQueue.get(taskId)?.submitted_by,
      (taskId) => taskClaims.holdsUnresolvedGrant(taskId),
    );
  };
  const taskCleanupInterval = superviseInterval(loopSupervisor, "task-cleanup", 60_000, () => {
    const now = Date.now();
    // Pairing key transfers: the encrypted identity seed of an expired or
    // denied session is cleared (pairing.ts, "Key-transfer retention").
    // First, and in its own guard: a throw from any later step of this tick
    // must not stop it, and a failure here must not starve them.
    try {
      sweepExpiredKeyTransfers(moteDb.db, now);
    } catch (err: unknown) {
      logger.warn("pairing.key_transfer_sweep_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // Mark, then expire, tasks past their TTL, and release stale
    // allocation holds (sweepTaskLifecycle above).
    sweepTaskLifecycle(now);
    // Auth-event record: 30-day rolling window (auth-events.ts).
    authEvents.sweep(now);
    // Machine roster liveness, every five minutes: refresh the one
    // overwritten last-seen value for bound host sockets open right now,
    // then sweep rows unseen for 90 days that have no open host socket.
    // Guarded: this tick also evicts the task queue and cleans the rate
    // limiters, and a corrupt row must not starve them.
    if (now - lastHostLivenessFlushAt >= HOST_LIVENESS_FLUSH_MS) {
      lastHostLivenessFlushAt = now;
      flushHostLiveness(now);
      try {
        // The live-skip reads `connections` through the one liveness
        // predicate (`livenessKeyOf`): only an open HOST socket keeps a row.
        sweepHostLiveness(moteDb.db, connections, now);
      } catch (err: unknown) {
        logger.warn("host_roster.sweep_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    // Evict oldest entries if queue exceeds hard cap (defensive against flooding)
    const evicted = taskQueue.evict(MAX_TASK_QUEUE_SIZE);
    if (evicted > 0) {
      logger.warn("task_queue.eviction", { evicted, remaining: taskQueue.size });
    }
    // Janitor: reap long-abandoned agent registrations. `expires_at` is a
    // 90-day lease set on register/heartbeat — not a visibility window.
    // Discoverability is driven by the `freshness` discriminant in
    // task-routing.ts; an agent stays findable while asleep and is only
    // removed here if no heartbeat arrived for 90 days (presumed dead).
    // …and "removed" means DELISTED, never deleted (registry-delist.ts,
    // #703): the discovery fields go, the identity's key state stays until
    // revocation. Silence is not a reason to forget who someone is.
    const delisted = delistExpired(moteDb.db, now);
    if (delisted > 0) logger.info("agent_registry.delisted_expired", { delisted });
    // Clean expired rate limit entries
    for (const limiter of allLimiters) {
      limiter.cleanup();
    }
    // Expire pending proposals past their TTL
    try {
      moteDb.db
        .prepare(
          "UPDATE relay_proposals SET status = 'expired', updated_at = ? WHERE status = 'pending' AND expires_at < ?",
        )
        .run(now, now);
    } catch {
      // Best-effort cleanup
    }
    // Clean stale service listings not updated in 7 days
    try {
      const listingCutoff = now - 7 * 24 * 60 * 60 * 1000;
      moteDb.db
        .prepare("DELETE FROM relay_service_listings WHERE updated_at < ?")
        .run(listingCutoff);
    } catch {
      // Best-effort cleanup
    }
    // Clean expired idempotency keys (older than 24 hours)
    try {
      cleanupIdempotencyKeys(moteDb.db);
    } catch {
      // Best-effort cleanup
    }
    // Clean task routes past their horizon (7 days — beyond every reader's
    // window; #890 r6, TASK_ROUTE_RETENTION_MS)
    try {
      cleanupTaskRoutes(moteDb.db);
    } catch {
      // Best-effort cleanup
    }
    // Reclaim deleted pages (works with auto_vacuum = INCREMENTAL)
    try {
      moteDb.db.pragma("incremental_vacuum(100)");
    } catch {
      // Best-effort — no-op if auto_vacuum mode differs
    }
  });

  const taskClaimLeaseInterval = superviseInterval(
    loopSupervisor,
    "task-claim-lease",
    Math.max(50, Math.floor(taskClaims.leaseMs / 4)),
    () => {
      taskClaims.sweep(Date.now());
    },
  );

  // --- WebSocket routes ---
  registerWebSocketRoutes({
    taskClaims,
    app,
    upgradeWebSocket,
    connections,
    taskQueue,
    eventStore,
    identityManager,
    db: moteDb.db,
    moteDb,
    apiToken,
    enableDeviceAuth,
    recordAuthEvent: authEvents.record,
    wsLimiter,
    isTokenBlacklisted,
    isAgentRevoked,
    verifySignedTokenForDevice: verifySignedTokenForDeviceWithFallback,
    parseTokenPayloadUnsafe,
    keyThatVerifiesNow,
    logger,
    onCommandResponse: handleCommandResponse,
    // The roster's liveness record (proposal D4): written at bind, at
    // close, and by the flush — only for verified host sockets, keyed by
    // the key each socket's token verified under.
    onPeerBound: (motebitId, peer) => observeHost(motebitId, peer),
    onPeerClosed: peerLeft,
    isDraining: () => draining,
    relayIdentity,
  });

  // --- Agent-route auth (installed BEFORE any /api/v1/agents/:id/* route
  // registers — sync-routes' hardware-attestation is the first). Coverage is
  // ordering-independent: the 2026-07-07 listing-write vuln was a route
  // registered before this middleware, so it never wrapped it. Public /
  // self-authenticating routes are the explicit PUBLIC_AGENT_ROUTES set; the
  // drift gate check-agent-route-auth locks that no agent route can register
  // into the gap again. ---
  registerAgentAuthMiddleware({
    app,
    apiToken,
    identityManager,
    parseTokenPayloadUnsafe,
    verifySignedTokenForDevice: verifySignedTokenForDeviceWithFallback,
    isTokenBlacklisted,
    isAgentRevoked,
    recordAuthEvent: authEvents.record,
  });

  // --- Sync routes (HTTP fallback, device registration, identity CRUD) ---
  registerSyncRoutes({
    app,
    moteDb,
    eventStore,
    identityManager,
    connections,
    recordAuthEvent: authEvents.record,
    relayIdentity,
  });

  // --- Intake routes (self-signed motebit announcement → durable intake ledger) ---
  // Auth-less by design (signature is the auth); registered before the bearer-token
  // auth middleware so it stays public, like register-self.
  registerIntakeRoutes({ app, moteDb, relayIdentity });

  // --- Auth middleware for task/budget/admin routes (must run after registerMiddleware) ---
  registerAuthMiddleware({
    app,
    apiToken,
    authPosture,
    corsOrigin,
    enableDeviceAuth,
    identityManager,
    getEmergencyFreeze,
    getFreezeReason,
    isTokenBlacklisted,
    isAgentRevoked,
    verifySignedTokenForDevice: verifySignedTokenForDeviceWithFallback,
    parseTokenPayloadUnsafe,
    // Every dualAuth door (task submit, the account family, market
    // candidates, the browser-sandbox grant) records its master-token
    // presentations and refusals (rule 6). This recorder was never passed,
    // so those doors recorded nothing — invisible until #827 carved the
    // browser-sandbox grant out of the catch-all, which HAD recorded it.
    recordAuthEvent: authEvents.record,
  });

  // --- Federation routes ---
  const federationCallbacks = createFederationCallbacks({
    ...(peerFetch !== undefined ? { peerFetch } : {}),
    moteDb,
    identityManager,
    relayIdentity,
    connections,
    taskQueue,
    issueCredentials,
    maxTaskQueueSize: MAX_TASK_QUEUE_SIZE,
    maxTasksPerSubmitter: MAX_TASKS_PER_SUBMITTER,
    taskTtlMs: TASK_TTL_MS,
    platformFeeRate,
  });

  registerFederationRoutes({
    db: moteDb.db,
    app,
    outboundPolicy,
    ...(peerFetch !== undefined ? { peerFetch } : {}),
    relayIdentity,
    federationConfig,
    federationQueryCache,
    queryLocalAgents: (capability, motebitId, limit) =>
      taskRouter.queryLocalAgents(capability, motebitId, limit),
    getCircuitBreakerState: (peerEndpoint) => taskRouter.getCircuitBreakerState(peerEndpoint),
    onTaskForwarded: (v) => federationCallbacks.onTaskForwarded(v),
    onTaskResultReceived: (v) => federationCallbacks.onTaskResultReceived(v),
    onSettlementReceived: (v) => federationCallbacks.onSettlementReceived(v),
    // §6.2 federation orchestrator's peer-side vote callback. When
    // `testVotePolicy` is set (STAGING-only env var
    // `MOTEBIT_TEST_VOTE_POLICY`), wire a deterministic callback so
    // every incoming vote-request returns this outcome — used by the
    // K4 staging mesh's live-test Phase 8 to satisfy gate-6
    // `vote_policy_configured`. Production relays leave this undefined
    // and 501 incoming vote-requests per spec §16.2 mandate-callback
    // semantics.
    voteCallback: config.testVotePolicy
      ? () => ({
          vote: config.testVotePolicy!,
          rationale: `staging test policy: deterministic ${config.testVotePolicy}`,
        })
      : undefined,
  });

  // --- Discovery routes (discovery-v1.md §3, §5) ---
  const { registerDiscoveryRoutes } = await import("./discovery.js");
  registerDiscoveryRoutes({
    db: moteDb.db,
    app,
    relayIdentity,
    federationConfig,
    platformFeeRate,
  });

  // --- Identity-transparency endpoint (identity-binding-verification doctrine) ---
  // GET /api/v1/identity/:motebitId — binding material + Merkle inclusion proof.
  const { createIdentityLogAnchorTables } = await import("./identity-log-anchoring.js");
  createIdentityLogAnchorTables(moteDb.db);
  const { registerIdentityTransparencyRoutes } = await import("./identity-transparency.js");
  registerIdentityTransparencyRoutes({ app, db: moteDb.db });

  // --- Migration routes (migration-v1.md) ---
  const { registerMigrationRoutes, createMigrationTables } = await import("./migration.js");
  createMigrationTables(moteDb.db);
  registerMigrationRoutes({
    db: moteDb.db,
    app,
    relayIdentity,
    federationConfig,
    reconcileKeyConnections,
    closeIdentityConnections,
    recordAuthEvent: authEvents.record,
  });

  // --- Dispute routes (dispute-v1.md) ---
  const { registerDisputeRoutes, createDisputeTables, startDeferredOrchestrationWorker } =
    await import("./disputes.js");
  createDisputeTables(moteDb.db);
  // The settlement guards again, now the dispute table exists: a dispute's
  // resolution credits `settlement_credit` under the dispute id (#890 r9).
  installSettlementGuards(moteDb.db);
  registerDisputeRoutes({
    db: moteDb.db,
    app,
    relayIdentity,
    ...(peerFetch !== undefined ? { fetchImpl: peerFetch } : {}),
  });
  // §6.2 deferred orchestrator worker — picks up `in_progress`
  // orchestration rows whose next_attempt_at <= now, drives retries
  // within the §6.6 72h adjudication window. Runs unconditionally
  // (mirrors sweep / batch-withdrawals) — when there are no in-flight
  // orchestrations, the cycle is a cheap SELECT against the indexed
  // `next_attempt_at` filter.
  const orchestrationWorkerInterval = startDeferredOrchestrationWorker({
    db: moteDb.db,
    relayIdentity,
    ...(peerFetch !== undefined ? { fetchImpl: peerFetch } : {}),
    supervisor: loopSupervisor,
  });
  logger.info("dispute_orchestration_worker.started");

  // --- Operator transparency routes (docs/doctrine/operator-transparency.md) ---
  // Stage 1.5: signed declaration at /.well-known/motebit-transparency.json,
  // admin view at /api/v1/admin/transparency. Stage 2 onchain anchor is
  // lifted forward (2026-05-11) — when SOLANA_RPC_URL is set, the relay
  // anchors the declaration hash via the Memo program below. The wire-
  // format spec (spec/relay-transparency-v1.md) remains deferred until
  // a second operator forces field standardization, but the trust-
  // anchor closure ships now.
  const { registerTransparencyRoutes } = await import("./transparency.js");
  await registerTransparencyRoutes({ app, relayIdentity });

  // --- Retention manifest routes (docs/doctrine/retention-policy.md §"Self-attesting transparency") ---
  // Phase 6a: signed manifest at /.well-known/motebit-retention.json,
  // sibling to motebit-transparency.json. Stores enumerate as phase 4b-3
  // and phase 5 land their respective enforcement; today's manifest lists
  // the gaps explicitly.
  const { registerRetentionManifestRoutes } = await import("./retention-manifest.js");
  await registerRetentionManifestRoutes({ app, relayIdentity, db: moteDb.db });

  // --- Release witness (self-attesting-system doctrine, artifact layer) ---
  // Signed observation of the npm registry at /.well-known/motebit-releases.json:
  // tarball integrity + per-file bundle hash, in the transparency-declaration
  // envelope (same pinned-key verification path). `motebit verify-release`
  // closes the loop: an installed CLI hashes its own bytes against this.
  const { registerReleaseWitnessRoutes } = await import("./release-witness.js");
  registerReleaseWitnessRoutes({ app, relayIdentity });

  // --- Skills registry routes (skills-registry-v1.md) ---
  const { registerSkillRegistryRoutes, createSkillRegistryTables, parseFeaturedSubmitters } =
    await import("./skill-registry.js");
  createSkillRegistryTables(moteDb.db);
  registerSkillRegistryRoutes({
    db: moteDb.db,
    app,
    featuredSubmitters: parseFeaturedSubmitters(process.env.FEATURED_SKILL_SUBMITTERS),
  });

  // --- Proxy token + balance routes ---
  registerProxyTokenRoutes(
    app,
    moteDb.db,
    relayIdentity,
    subscriptionEventAdapter,
    authEvents.record,
    freeCreditConfig,
  );

  // --- Credential routes ---
  registerCredentialRoutes({
    db: moteDb.db,
    app,
    relayIdentity,
    identityManager,
    issueCredentials,
    recordAuthEvent: authEvents.record,
  });

  // --- Credential anchoring config (populated during startup, used by admin endpoint) ---
  const credentialAnchorConfig: CredentialAnchoringConfig = {};
  let credentialAnchorAddress: string | null = null;

  // --- Credential anchor proof routes (credential-anchor-v1.md §7) ---
  /** @spec motebit/credential-anchor@1.0 */
  app.get("/api/v1/credentials/:credentialId/anchor-proof", async (c) => {
    const credentialId = c.req.param("credentialId");

    if (isCredentialPendingBatch(moteDb.db, credentialId)) {
      return c.json({ status: "pending", message: "Credential not yet batched" }, 202, {
        "Retry-After": "60",
      });
    }

    const proof = await getCredentialAnchorProof(moteDb.db, credentialId);
    if (!proof) {
      return c.json({ error: "Credential not found or not batched" }, 404);
    }

    return c.json(proof);
  });

  /** @spec motebit/credential-anchor@1.0 */

  app.get("/api/v1/credential-anchors/:batchId", (c) => {
    const batchId = c.req.param("batchId");
    const batch = getCredentialAnchorBatch(moteDb.db, batchId);
    if (!batch) {
      return c.json({ error: "Batch not found" }, 404);
    }
    return c.json(batch);
  });

  // --- Per-agent settlement anchor proof routes (audit follow-up #1, ceiling) ---
  // Self-attesting trust pyramid for per-agent settlements:
  //   - Signed SettlementRecord (workers fetch via existing settlement queries)
  //   - Merkle inclusion proof (this endpoint)
  //   - Onchain anchor reference (carried inside the proof)
  // External verifier flow: fetch SettlementRecord + proof + chain tx → verify
  // signature → reconstruct leaf → walk Merkle path → compare root to chain.
  // No relay contact needed beyond the initial proof fetch.
  /** @spec motebit/agent-settlement-anchor@1.0 */
  app.get("/api/v1/settlements/:settlementId/anchor-proof", async (c) => {
    const settlementId = c.req.param("settlementId");

    if (isAgentSettlementPendingBatch(moteDb.db, settlementId)) {
      return c.json({ status: "pending", message: "Settlement not yet batched" }, 202, {
        "Retry-After": "60",
      });
    }

    const proof = await getAgentSettlementProof(moteDb.db, settlementId);
    if (!proof) {
      return c.json({ error: "Settlement not found or not batched" }, 404);
    }

    return c.json(proof);
  });

  /** @spec motebit/agent-settlement-anchor@1.0 */

  app.get("/api/v1/settlement-anchors/:batchId", (c) => {
    const batchId = c.req.param("batchId");
    const batch = getAgentAnchorBatch(moteDb.db, batchId);
    if (!batch) {
      return c.json({ error: "Batch not found" }, 404);
    }
    return c.json(batch);
  });

  // Admin: credential anchoring overview (batches, stats, anchor address)
  /** @internal */
  app.get("/api/v1/admin/credential-anchoring", (c) => {
    const stats = getCredentialAnchoringStats(moteDb.db);
    const batches = listCredentialAnchorBatches(moteDb.db, 50);
    return c.json({
      stats,
      batches,
      anchor_address: credentialAnchorAddress,
      chain_enabled: credentialAnchorConfig.submitter != null,
    });
  });

  // Forward-declared state for the per-chain treasury reconciliation
  // endpoint and the two loops below. The endpoint's closure captures
  // these by binding; both are assigned in the Solana wiring block
  // further down in this function. The closure only runs at HTTP
  // request time (after createSyncRelay has finished), so the
  // forward-declared bindings are initialized by then.
  let solanaTreasuryAddress: string | undefined;
  let solanaTreasuryReconciliationInterval: ReturnType<typeof setInterval> | undefined;

  // --- Solana network: read from the RPC, lazily, never defaulted (#954) ---
  // Every Solana CAIP-2 id this relay records or claims (anchor rows,
  // Solana reconciliation rows, the overview below) is `solanaNetwork`'s —
  // the cluster SOLANA_RPC_URL actually serves, from its genesis hash, and
  // checked against SOLANA_NETWORK when the operator declares one. NEVER a
  // boot gate: nothing below awaits it. Each consumer resolves it when it is
  // about to rely on the label, a supervised loop re-reads it while
  // unresolved (visible on /admin/health), and a warm-up read starts now
  // without being awaited. See solana-network.ts.
  const solanaNetwork = process.env.SOLANA_RPC_URL
    ? createRelaySolanaNetwork({
        rpcUrl: process.env.SOLANA_RPC_URL,
        ...(process.env.SOLANA_NETWORK !== undefined
          ? { declared: process.env.SOLANA_NETWORK }
          : {}),
        ...(config.solanaNetworkTimeoutMs !== undefined
          ? { timeoutMs: config.solanaNetworkTimeoutMs }
          : {}),
        shutdownSignal: shutdownController.signal,
      })
    : undefined;
  const solanaNetworkInterval = solanaNetwork
    ? startSolanaNetworkLoop(solanaNetwork, loopSupervisor, config.solanaNetworkCheckIntervalMs)
    : undefined;
  // Warm-up; never awaited on the boot path. close() waits for it up to the
  // shutdown deadline; a read still pending then is abandoned (and silent).
  if (solanaNetwork) trackStartupWork(solanaNetwork.resolve());
  /** A payer chain that answers only once the relay's Solana network resolves. */
  const gatedPaymentChain = (
    chain: import("./p2p-payer.js").P2pPaymentChain | null,
  ): import("./p2p-payer.js").P2pPaymentChain | null =>
    chain !== null && solanaNetwork ? gatePaymentChainOnNetwork(chain, solanaNetwork) : chain;
  let transparencyAnchorInterval: ReturnType<typeof setInterval> | undefined;
  let feePayerGuardInterval: ReturnType<typeof setInterval> | undefined;

  // Admin: treasury reconciliation overview (recent records + aggregated stats).
  // Response shape is per-chain: `chains[]` carries one entry per active or
  // historical CAIP-2 chain (EVM x402 fee accumulation, Solana p2p fee-leg
  // accumulation). The reconciliation loops run conditionally — EVM on
  // mainnet (X402_TESTNET=false), Solana whenever SOLANA_RPC_URL is set.
  // `records[]` is the cross-chain audit feed sorted by run_at desc.
  // Sibling-but-distinct from `/api/v1/admin/credential-anchoring` — the
  // treasury observability primitive is documented in
  // `packages/treasury-reconciliation/CLAUDE.md` Rule 1 (EVM) and
  // `docs/doctrine/treasury-custody.md` § "Solana p2p-fee reconciliation"
  // (Solana).
  /** @internal */
  app.get("/api/v1/admin/treasury-reconciliation", (c) => {
    const records = listTreasuryReconciliations(moteDb.db, 50);

    const evmChain = {
      chain: x402Config.network,
      treasury_address: x402Config.payToAddress ?? null,
      usdc_contract: USDC_CONTRACTS[x402Config.network] ?? null,
      loop_enabled: treasuryReconciliationInterval !== undefined,
      stats: getTreasuryReconciliationStats(moteDb.db, x402Config.network),
    };

    // Solana entries: the cluster the RPC serves (when known) plus every
    // Solana chain that already has rows. Never a defaulted label (#954) —
    // a relay with no resolved Solana network claims no Solana chain.
    const liveSolanaChain = solanaNetwork?.network;
    const solanaChainIds = new Set<string>();
    if (liveSolanaChain !== undefined) solanaChainIds.add(liveSolanaChain);
    const historical = moteDb.db
      .prepare(
        "SELECT DISTINCT chain FROM relay_treasury_reconciliations WHERE chain LIKE 'solana:%' ORDER BY chain",
      )
      .all() as Array<{ chain: string }>;
    for (const row of historical) solanaChainIds.add(row.chain);
    const solanaChains = [...solanaChainIds].map((chain) => {
      const live = chain === liveSolanaChain;
      return {
        chain,
        treasury_address: solanaTreasuryAddress ?? null,
        usdc_contract: live ? (process.env.SOLANA_USDC_MINT ?? USDC_MINT_MAINNET) : null,
        loop_enabled: live && solanaTreasuryReconciliationInterval !== undefined,
        stats: getTreasuryReconciliationStats(moteDb.db, chain),
      };
    });

    return c.json({
      chains: [evmChain, ...solanaChains],
      records,
    });
  });

  // Admin: byte-identical canonical JSON of a stored ExecutionReceipt.
  // Keyed by (motebitId, taskId) — matches the composite PK in
  // relay_receipts. Response body is the exact bytes canonicalJson
  // produced at ingestion, so an auditor can strip `signature`,
  // re-canonicalize the body, and re-verify Ed25519 against
  // `public_key` without relay contact.
  /** @internal */
  app.get("/api/v1/admin/receipts/:motebitId/:taskId", (c) => {
    const json = getStoredReceiptJson(moteDb.db, c.req.param("motebitId"), c.req.param("taskId"));
    if (json == null) {
      return c.json({ error: "not_found" }, 404);
    }
    return new Response(json, {
      status: 200,
      headers: { "Content-Type": "application/json; charset=utf-8" },
    });
  });

  // Admin: pending aggregated withdrawal queue summary.
  // Shows operators how many items are queued per rail, total aggregated
  // value, and the age of the oldest pending row — enough to spot a
  // policy misfire or a rail outage without querying the DB directly.
  /** @internal */
  app.get("/api/v1/admin/pending-withdrawals", (c) => {
    return c.json(getPendingWithdrawalsSummary(moteDb.db));
  });

  // Admin: settlement stats by mode (relay vs p2p) + recent p2p settlements
  /** @internal */
  app.get("/api/v1/admin/settlements", async (c) => {
    const { getSettlementStatsByMode, getRecentP2pSettlements } = await import("./p2p-verifier.js");
    const statsByMode = getSettlementStatsByMode(moteDb.db);
    const recentP2p = getRecentP2pSettlements(moteDb.db, 50);
    return c.json({
      stats_by_mode: statsByMode,
      recent_p2p: recentP2p,
      p2p_verifier_enabled: !!solanaRpcUrl,
    });
  });

  // Admin: identity-authority census — the read-only §6 queries Q1–Q6 of
  // docs/design/identity-authority-writers.md (planted device rows, sovereign
  // squats, unbound money destinations, unproven guardians, keyless ids with
  // device rows, peers with no v2 federation evidence). Counts, ids and one
  // bucket per flagged row (definitely_invalid / suspicious /
  // legitimate_legacy): no key, token, address or signature is served. The
  // census writes nothing, and the DATABASE enforces it: every statement runs
  // through `readOnlyHandle` with `PRAGMA query_only = ON`, so SQLite refuses
  // a write (SQLITE_READONLY). The only write on this route is the master-
  // token presentation that bearerAuth records in relay_auth_events (the
  // auth layer, rule 6) — never the census. Nothing here cleans anything up.
  // Read by scripts/measure-identity-authority.ts.
  /** @internal */
  app.get("/api/v1/admin/identity-authority/census", async (c) => {
    const raw = c.req.query("limit");
    const limit = raw === undefined ? undefined : Number(raw);
    if (limit !== undefined && !Number.isFinite(limit)) {
      return c.json({ error: "limit must be a number" }, 400);
    }
    return c.json(
      await measureIdentityAuthority(moteDb.db, {
        limit,
        firstPartyIds: [...(config.firstPartyIdentities?.keys() ?? [])],
      }),
    );
  });

  // Admin: operator health summary — registered motebits + activity
  // windows, federation peer state + cross-relay settlement volume,
  // task settlements + fees over 7d/30d. Single SQL aggregation pass;
  // returns honest zeros where the data is genuinely zero. The
  // operator console's Health panel reads this verbatim — answers
  // "is the relay being used, and by whom" without needing log-shipping
  // or external analytics infrastructure.
  /** @internal */
  app.get("/api/v1/admin/health", (c) => {
    return c.json({
      ...aggregateHealthSummary(moteDb.db),
      loops: loopSupervisor.snapshot(),
      // The relay's Solana network (#954): unresolved or mismatched is a
      // degraded state the operator must see, never a silent one.
      solana_network: solanaNetworkHealth(solanaNetwork),
      // The daily look sees the auth surface: master-token presentations and
      // refused tokens in the last 24h. Full breakdown at /admin/auth-events.
      auth_events_24h: authEventCounts24h(),
      // Settlement claims recovery could not settle (12 consecutive failed
      // replays — visibility only, retries continue) and the ones the
      // operator recorded unrecoverable (escrow held). #1152 M3.
      settlement_claims: settlementClaimHealth(moteDb.db),
    });
  });

  /** Never let the auth-event read take the health page down with it. */
  function authEventCounts24h(): Record<string, number> | null {
    try {
      return authEvents.summary().counts_by_kind;
    } catch (err) {
      logger.warn("auth_events.read_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  // Admin: the auth-event record (auth-events.ts). Answers "who presented the
  // master token, on which routes, and what did we refuse?" from the relay's
  // own 30-day record. Master-token gated by the /api/v1/* catch-all.
  //   ?since_hours=24 (default 24, max 720)   ?limit=50 (recent rows, max 500)
  /** @internal */
  app.get("/api/v1/admin/auth-events", (c) => {
    const hours = Math.min(Math.max(Number(c.req.query("since_hours") ?? "24") || 24, 1), 720);
    const limit = Number(c.req.query("limit") ?? "50") || 50;
    return c.json({
      window_hours: hours,
      ...authEvents.summary({ sinceMs: hours * 60 * 60 * 1000, recentLimit: limit }),
    });
  });

  // Admin: platform-fee aggregation (5% of relay-mediated settlements).
  // Total + by-rail + by-period buckets over a `window_days` window
  // (default 30, capped at 365). Returned in micro-units; the operator
  // console converts at the boundary.
  /** @internal */
  app.get("/api/v1/admin/fees", (c) => {
    const raw = c.req.query("window_days");
    const parsed = raw != null ? Number.parseInt(raw, 10) : 30;
    const windowDays = Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 365) : 30;
    return c.json(aggregateFees(moteDb.db, platformFeeRate, windowDays));
  });

  // --- Pairing routes ---
  registerPairingRoutes({
    db: moteDb.db,
    app,
    apiToken,
    identityManager,
    parseTokenPayloadUnsafe,
    verifySignedTokenForDevice: verifySignedTokenForDeviceWithFallback,
    isTokenBlacklisted,
    isAgentRevoked,
    reconcileKeyConnections,
    pairingSuspended: config.pairingSuspended,
    recordAuthEvent: authEvents.record,
  });

  // --- State export routes (read-only agent state queries) ---
  // `relayIdentity` signs the outer content-artifact manifest on
  // `/api/v1/execution/:motebitId/:goalId` — relay-asserted
  // witness-composition layered with the spec-1.0-compliant inner
  // ledger body. See `state-export.ts` header.
  registerStateExportRoutes({
    app,
    moteDb,
    eventStore,
    identityManager,
    relayIdentity,
    redactSensitiveEvents,
  });

  // --- Trust graph routes ---
  registerTrustGraphRoutes({ app, moteDb, taskRouter });

  // --- Listings & market routes ---
  // --- Collaborative proposal routes ---
  registerProposalRoutes({ app, moteDb, connections, recordAuthEvent: authEvents.record });

  // --- Key rotation, revocation & approval routes ---
  registerKeyRotationRoutes({
    app,
    moteDb,
    relayIdentity,
    recordAuthEvent: authEvents.record,
    retireKeyConnections,
    closeIdentityConnections,
    closeTokenConnections,
  });

  // --- Browser-sandbox dispatcher-token endpoint ---
  // Mints relay-signed audience-bound tokens that motebits attach to
  // their `services/browser-sandbox` requests. Replaces the v1
  // shared-bearer model. See ./browser-sandbox.ts header.
  registerBrowserSandboxRoutes({ app, relayIdentity });

  // --- Data sync routes (conversations, messages, plans, plan steps) ---
  registerDataSyncRoutes({ db: moteDb.db, app, connections, recordAuthEvent: authEvents.record });

  // --- A2A protocol bridge ---
  // Federation endpoint: explicit config > localhost fallback for dev. No
  // vendor-specific derivation (formerly `https://${FLY_APP_NAME}.fly.dev`) —
  // a hosting-vendor fallback silently leaks one particular operator's
  // implementation into every deployment that forgets to set the env, and
  // `relay` is a protocol role, not a Fly app. Third-party relay operators
  // set MOTEBIT_FEDERATION_ENDPOINT_URL to their own branded URL; Motebit's
  // canonical relay sets it to relay.motebit.com. The only acceptable
  // fallback is localhost for local dev.
  const a2aRelayUrl =
    federationConfig?.endpointUrl ?? `http://localhost:${process.env.PORT ?? 3000}`;
  registerA2ARoutes(app, moteDb.db, {
    relayIdentity,
    relayUrl: a2aRelayUrl,
    relayVersion: "0.5.2",
  });

  // --- Sovereign receipt exchange (relay-mediated convenience tier) ---
  // The relay is a dumb pipe here: it routes SovereignReceiptRequest/
  // Response messages by motebit_id without inspecting or modifying
  // receipt contents. This is the paved fallback for motebits that
  // cannot reach each other directly (NAT-bound, dynamic IPs, offline
  // payee waiting for payer to come back online). Same doctrinal role
  // as multi-device sync: a legitimate meeting point, not an authority.
  // See services/relay/src/receipt-exchange.ts for the protocol.
  const receiptExchangeHub = registerReceiptExchangeRoutes(app);

  // --- Paved fiat → crypto on-ramp (Stripe Crypto Onramp by default) ---
  // Turns "your motebit has an address" into "click Fund, USDC arrives."
  // Priority: explicit adapter in config > auto-construct Stripe adapter
  // if Stripe secret key is present > null (endpoint returns 503).
  // Surfaces call POST /api/v1/onramp/session to get a redirect URL and
  // open it in a new tab; the user completes the purchase on Stripe's
  // hosted page; USDC arrives at the motebit's Solana address.
  // See services/relay/src/onramp.ts for the adapter pattern.
  const onrampAdapter: OnrampAdapter | null =
    onrampOverride ??
    (stripeConfig
      ? new StripeCryptoOnrampAdapter({
          client: new HttpStripeCryptoClient({ secretKey: stripeConfig.secretKey }),
        })
      : null);
  registerOnrampRoutes(app, onrampAdapter, process.env.SOLANA_RPC_URL);

  // --- Paved crypto → fiat off-ramp (Bridge by default) ---
  // Mirror of the on-ramp. User clicks "Withdraw to Bank", relay creates
  // a Bridge transfer, returns deposit instructions (motebit sends USDC to
  // Bridge's deposit address, Bridge converts and ACH's to user's bank).
  const offrampAdapter: OfframpAdapter | null =
    offrampOverride ??
    (bridgeConfig ? new BridgeOfframpAdapter({ apiKey: bridgeConfig.apiKey }) : null);
  registerOfframpRoutes(app, offrampAdapter);

  // --- Operator-side Solana transfer primitive (Path 0 withdrawals) ---
  // Treasury wallet is the relay's identity-derived Solana address — same
  // key the memo submitter uses for anchoring, by Ed25519 curve coincidence
  // (`packages/wallet-solana/CLAUDE.md` Rule 2 + Rule 6). Constructed once
  // and passed into budget routes; used by Path 0 to return self-deposited
  // custody to a user's sovereign wallet without any third-party
  // orchestrator. When SOLANA_RPC_URL is unset a Solana withdrawal stays
  // pending for the operator (Path 1 is retired, #948; Path 2 was deleted).
  let operatorSolanaTransfer: import("@motebit/wallet-solana").OperatorSolanaTransfer | undefined =
    operatorSolanaTransferOverride;
  if (!operatorSolanaTransfer && process.env.SOLANA_RPC_URL) {
    const { createOperatorSolanaTransfer } = await import("@motebit/wallet-solana");
    operatorSolanaTransfer = createOperatorSolanaTransfer({
      rpcUrl: process.env.SOLANA_RPC_URL,
      identitySeed: relayIdentity.privateKey,
      ...(process.env.SOLANA_USDC_MINT ? { usdcMint: process.env.SOLANA_USDC_MINT } : {}),
      // #990 round 7: rotate the payout nonce lane off a squatted address.
      ...(process.env.SOLANA_PAYOUT_NONCE_SEED_SUFFIX
        ? { nonceSeedSuffix: process.env.SOLANA_PAYOUT_NONCE_SEED_SUFFIX }
        : {}),
    });
    // The transfer records no chain id and does not consult the network
    // (#954 scope: only what records or relies on a chain id does). The
    // cluster it sends on is the one `solana.network_resolved` names.
    logger.info("operator_solana_transfer.configured", {
      address: operatorSolanaTransfer.address,
    });
  }

  // --- Budget, accounts & admin routes (after auth middleware) ---
  const budgetRoutes = registerBudgetRoutes({
    app,
    moteDb,
    relayIdentity,
    freezeState,
    stripeClient,
    stripeConfig: stripeConfig ?? null,
    railRegistry,
    ...(operatorSolanaTransfer ? { operatorSolanaTransfer } : {}),
  });

  // --- Path 0 payout resolution (#990) ---
  // Fires queued durable-nonce payouts when the treasury's nonce lane is
  // free, and settles every processing payout from FINALIZED chain state
  // (a finalized payout completes it; a finalized kill or failure refunds
  // it), broadcasting the kill for one undecided past the kill-after wait.
  // It moves money, so an emergency freeze stops it.
  const payoutResolutionInterval = operatorSolanaTransfer
    ? startPayoutResolutionLoop(
        () => budgetRoutes.resolvePayoutsOnce(),
        () => getEmergencyFreeze(),
        loopSupervisor,
      )
    : null;

  // --- Agent routes (registration, discovery, capabilities, settlements, ledger) ---
  registerAgentRoutes({
    app,
    outboundPolicy,
    ...(peerFetch !== undefined ? { peerFetch } : {}),
    moteDb,
    identityManager,
    eventStore,
    relayIdentity,
    connections,
    taskRouter,
    apiToken,
    platformFeeRate,
    federationConfig,
    federationQueryCache,
    parseTokenPayloadUnsafe,
    verifySignedTokenForDevice: verifySignedTokenForDeviceWithFallback,
    isTokenBlacklisted,
    isAgentRevoked,
    retireKeyConnections,
    closeIdentityConnections,
    recordAuthEvent: authEvents.record,
    ...(config.firstPartyIdentities !== undefined
      ? { firstPartyIdentities: config.firstPartyIdentities }
      : {}),
  });

  // --- Service listings + market queries ---
  // MUST register AFTER registerAgentRoutes: the listing routes
  // (`/api/v1/agents/:id/listing`) are covered by the `/api/v1/agents/*`
  // auth middleware that registerAgentRoutes installs, and Hono applies
  // middleware only to routes registered after it. Registered earlier,
  // GET/POST listing ran UNAUTHENTICATED — the POST handler's
  // caller===:motebitId guard reads `callerMotebitId` which only the
  // middleware sets, so it silently no-op'd, leaving `pay_to_address`
  // (the settlement destination read by getAgentPricing) writable for
  // any agent by anyone. The regression test in listings.test.ts locks
  // the no-token→401 / wrong-agent→403 behavior so ordering can't
  // re-break it. (market/candidates + market/revenue carry their own
  // early-registered middleware, unaffected by this move.)
  registerListingsRoutes({ app, moteDb, taskRouter });

  // --- Machine roster (docs/doctrine/machine-roster.md) ---
  // After registerAgentAuthMiddleware, whose `/agents/*` middleware sets
  // `callerMotebitId` and the verified key under the `device:auth` audience.
  registerHostRosterRoutes({
    app,
    db: moteDb.db,
    connections,
    relayMotebitId: relayIdentity.relayMotebitId,
  });

  // --- Command endpoint (unified remote execution) ---
  const commandRoutes = registerCommandRoutes({
    app,
    db: moteDb.db,
    connections,
    logger,
    ...(config.commandTimeoutMs !== undefined ? { commandTimeoutMs: config.commandTimeoutMs } : {}),
  });

  // --- Delegation-revocation cache (standing-delegation §5; signed artifacts,
  // relay is cache-not-authority) ---
  registerDelegationRevocationRoutes({
    app,
    db: moteDb.db,
    recordAuthEvent: authEvents.record,
    relayIdentity,
  });

  // --- Federation background loops ---

  const heartbeatInterval = startHeartbeatLoop(
    moteDb.db,
    relayIdentity,
    60_000,
    () => getEmergencyFreeze(),
    loopSupervisor,
    peerFetch,
  );

  // Phase 4b-3 — periodic revocation-events horizon advance. Replaces
  // the old startup-time `cleanupRevocationEvents` sync purge with a
  // signed `append_only_horizon` cert (self-witnessed when no peers,
  // co-witnessed via Path A fan-out otherwise). Default 1h cadence;
  // override via `federationConfig.revocationHorizonIntervalMs`.
  const revocationHorizonInterval = startRevocationHorizonLoop(
    moteDb.db,
    {
      relayIdentity,
      witnessSolicitationTimeoutMs: federationConfig?.witnessSolicitationTimeoutMs,
      ...(peerFetch !== undefined ? { fetchImpl: peerFetch } : {}),
    },
    federationConfig?.revocationHorizonIntervalMs,
    () => getEmergencyFreeze(),
    loopSupervisor,
  );

  // Settlement retry loop callback touches taskQueue — stays in index.ts
  const settlementRetryInterval = startSettlementRetryLoop(
    moteDb.db,
    relayIdentity,
    30_000,
    // C1/P2: forward → failed and the refund to the hold payer, in one
    // transaction through the escrow chokepoint (refundExhaustedForward).
    (retry) => {
      refundExhaustedForward(moteDb.db, retry);
    },
    () => getEmergencyFreeze(),
    undefined, // retryPolicy — use the default
    loopSupervisor,
    peerFetch,
  );

  // --- Unified chain anchor submitter (Solana Memo by default) ---
  const solanaRpcUrl = process.env.SOLANA_RPC_URL;
  let anchorSubmitter: import("@motebit/sdk").ChainAnchorSubmitter | undefined;
  if (solanaRpcUrl && solanaNetwork) {
    const { createSolanaMemoSubmitter } = await import("@motebit/wallet-solana");
    const memoSubmitter = createSolanaMemoSubmitter({
      rpcUrl: solanaRpcUrl,
      identitySeed: relayIdentity.privateKey,
      // The shared lazy resolver: the submitter resolves it before each write
      // until resolved, refusing the write (and `isAvailable()`) while the
      // network is unknown or mismatched — the anchor loops retry next tick.
      networkResolver: solanaNetwork,
    });
    anchorSubmitter = memoSubmitter;
    credentialAnchorAddress = memoSubmitter.address;

    // Wire revocation anchoring — immediate onchain submission for key events
    const { setRevocationAnchorSubmitter } = await import("./federation.js");
    setRevocationAnchorSubmitter(memoSubmitter);

    logger.info("anchoring.solana_submitter_configured", {
      address: memoSubmitter.address,
      // Usually not resolved yet at this point (the read is lazy): null until
      // `solana.network_resolved`; every anchor row carries the resolved id.
      network: solanaNetwork.network ?? null,
      networkStatus: solanaNetwork.state.status,
      streams: ["settlement", "credential", "revocation", "transparency"],
    });

    // --- Transparency declaration onchain anchoring (supervised) ---
    // Closes the TOFU gap on /.well-known/motebit-transparency.json: a
    // verifier with the pinned relay anchor address can cross-check the
    // declaration's hash against a Solana memo without trusting the
    // HTTPS/DNS channel that delivered the declaration. Supervised +
    // retry-until-landed (rule 18): the prior fire-and-forget one-shot left
    // the live declaration PERMANENTLY unanchored on any transient RPC
    // failure, invisibly. Now a persistent failure surfaces as
    // `transparency-anchor` erroring on GET /api/v1/admin/health, and the
    // loop retries until it lands (then idempotent no-op). The anchor uses
    // the shared getSignedDeclaration singleton so what lands IS what the
    // endpoint serves. Doctrine: docs/doctrine/operator-transparency.md
    // § Stage 2 onchain anchor; docs/doctrine/nist-alignment.md §8.
    const { startTransparencyAnchorLoop, TRANSPARENCY_ANCHOR_RETRY_MS } =
      await import("./transparency.js");
    transparencyAnchorInterval = startTransparencyAnchorLoop(
      relayIdentity,
      memoSubmitter,
      () => getEmergencyFreeze(),
      loopSupervisor,
      config.transparencyAnchorIntervalMs ?? TRANSPARENCY_ANCHOR_RETRY_MS,
      // Records each memo's signature before it is sent (anchor-broadcasts.ts).
      moteDb.db,
    );

    // --- Fee-payer solvency guard ---
    // The memo submitter's identity wallet pays the base fee on every anchor.
    // Solana freezes a fee-payer that would drop below the rent-exempt floor,
    // silently stalling ALL anchoring (prod incident 2026-07-25). This guard
    // watches spendable headroom and surfaces `fee-payer-balance-guard`
    // erroring on /api/v1/admin/health BEFORE the freeze — the proactive
    // complement to the transparency loop's after-the-fact symptom. Rule 18.
    const { startFeePayerBalanceGuardLoop } = await import("./fee-payer-guard.js");
    feePayerGuardInterval = startFeePayerBalanceGuardLoop(
      memoSubmitter,
      () => getEmergencyFreeze(),
      loopSupervisor,
    );
  }

  // --- Settlement anchor batching (relay-federation-v1.md §7.6) ---
  const batchAnchorInterval = startBatchAnchorLoop(
    moteDb.db,
    relayIdentity,
    { submitter: anchorSubmitter },
    () => getEmergencyFreeze(),
    loopSupervisor,
  );

  // --- Per-agent settlement anchor batching (the "ceiling" parallel
  // to federation; closes services/relay/CLAUDE.md rule 6 "independently
  // verifiable onchain without relay contact" for per-agent settlements).
  // Same submitter, same trigger semantics as the federation loop above.
  const agentAnchorInterval = startAgentSettlementAnchorLoop(
    moteDb.db,
    relayIdentity,
    { submitter: anchorSubmitter },
    () => getEmergencyFreeze(),
    loopSupervisor,
  );

  // --- Credential anchor batching (credential-anchor-v1.md) ---
  credentialAnchorConfig.submitter = anchorSubmitter;
  const credentialAnchorInterval = startCredentialAnchorLoop(
    moteDb.db,
    relayIdentity,
    credentialAnchorConfig,
    () => getEmergencyFreeze(),
    loopSupervisor,
  );

  // --- Identity-log anchoring (identity-binding-verification doctrine) ---
  // Snapshots the motebit_id → key binding set and anchors its Merkle root
  // on-chain whenever a registration/rotation changes the root (within one
  // check tick) or the set goes stale. The latest confirmed root is what the
  // /identity endpoint serves proofs against once the verifier's on-chain
  // cross-check lands — the producer half of the `anchored` rung.
  const { startIdentityLogAnchorLoop } = await import("./identity-log-anchoring.js");
  const identityLogAnchorInterval = startIdentityLogAnchorLoop(
    moteDb.db,
    relayIdentity,
    { submitter: anchorSubmitter },
    () => getEmergencyFreeze(),
    loopSupervisor,
  );

  // --- Deposit detector (scans onchain Transfer events for agent wallets) ---
  const depositDetectorChain = x402Config.network;
  const depositDetectorInterval = startDepositDetector({
    db: moteDb.db,
    chain: depositDetectorChain,
    supervisor: loopSupervisor,
    ...(config.depositDetectorRpc !== undefined ? { rpc: config.depositDetectorRpc } : {}),
    fetch: shutdownAwareFetch,
    trackStartup: trackStartupWork,
  });

  // --- Treasury reconciliation (compares recorded x402 fees to onchain balance) ---
  // Sibling-but-distinct from the deposit detector — see
  // packages/treasury-reconciliation/CLAUDE.md Rule 1 for why these two
  // observability primitives must NOT be unified. This loop is the
  // operator-treasury observability hook for relay-mediated x402 fee
  // accumulation; the deposit detector is for per-agent USDC funding.
  //
  // Loop runs only on mainnet (X402_TESTNET=false). On testnet the
  // treasury balance is meaningless and reconciliation would be
  // trivially consistent at 0 forever — gate skips with a clear log.
  let treasuryReconciliationInterval: ReturnType<typeof setInterval> | undefined;
  {
    const { USDC_CONTRACTS, DEFAULT_RPC_URLS } = await import("./deposit-detector.js");
    const usdcContractAddress = USDC_CONTRACTS[x402Config.network];
    const rpcUrl = DEFAULT_RPC_URLS[x402Config.network];
    if (x402Config.testnet === false && x402Config.payToAddress && usdcContractAddress && rpcUrl) {
      const intervalMs = treasuryReconciliationIntervalMs;
      const { HttpJsonRpcEvmAdapter } = await import("@motebit/evm-rpc");
      const evmRpc = new HttpJsonRpcEvmAdapter({ rpcUrl });
      treasuryReconciliationInterval = startTreasuryReconciliationLoop({
        db: moteDb.db,
        rpc: evmRpc,
        chain: x402Config.network,
        treasuryAddress: x402Config.payToAddress,
        usdcContractAddress,
        intervalMs,
        isFrozen: () => getEmergencyFreeze(),
        supervisor: loopSupervisor,
      });
    } else {
      logger.info("treasury-reconciliation.disabled", {
        reason:
          x402Config.testnet !== false
            ? "testnet mode (X402_TESTNET != false)"
            : !x402Config.payToAddress
              ? "X402_PAY_TO_ADDRESS not set"
              : !usdcContractAddress
                ? "no USDC contract registered for chain"
                : "no RPC URL registered for chain",
        chain: x402Config.network,
      });
    }
  }

  // --- x402 settlement reconciliation (#907 rounds 2–3) ---
  // Resolves x402 settlement records whose outcome the settling request could
  // not know (timeout, 5xx, crash) from PROOF OF EXECUTION on the token
  // contract — an `AuthorizationUsed(payer, nonce)` log whose transaction
  // carries the exact Transfer to the treasury ⇒ credit once; an
  // `AuthorizationCanceled` log ⇒ failed; neither, past `validBefore` by the
  // confirmed head's clock ⇒ failed. Never the `authorizationState` bit (set by
  // a cancel too). Supervised.
  let x402ReconciliationInterval: ReturnType<typeof setInterval> | undefined;
  let x402ChainReader: import("./x402-settlements.js").X402ChainReader | null = null;
  {
    const { DEFAULT_RPC_URLS, CONFIRMATIONS_BY_CHAIN } = await import("./deposit-detector.js");
    const { HttpX402ChainReader, startX402ReconciliationLoop, x402RpcUrlFor } =
      await import("./x402-settlements.js");
    const rpcUrl = x402RpcUrlFor(x402Config.network, DEFAULT_RPC_URLS);
    const confirmations = CONFIRMATIONS_BY_CHAIN[x402Config.network];
    x402ChainReader =
      config.x402ChainReader !== undefined
        ? config.x402ChainReader
        : rpcUrl != null && confirmations !== undefined
          ? new HttpX402ChainReader(rpcUrl, confirmations)
          : null;
    if (x402ChainReader != null) {
      x402ReconciliationInterval = startX402ReconciliationLoop({
        db: moteDb.db,
        reader: x402ChainReader,
        intervalMs: x402ReconciliationIntervalMs,
        isFrozen: () => getEmergencyFreeze(),
        supervisor: loopSupervisor,
      });
    } else {
      logger.warn("x402-reconciliation.disabled", {
        reason: "no x402 chain reader (no RPC URL or confirmation depth for chain)",
        chain: x402Config.network,
      });
    }
  }

  // --- x402 settlement operator door (#907 round 3) ---
  // Master-token only (the /api/v1/admin/* middleware). The read lists
  // pending and failed records; the resolve action re-runs the proof-of-
  // execution check for ONE record — it never credits without that proof,
  // and unless it credits it writes nothing (#907 round 11); it reads the
  // whole window from its start in one call (round 12).
  {
    const { listX402SettlementsForOperator, findX402Settlement, reconcileX402Settlement } =
      await import("./x402-settlements.js");
    /** @internal */
    app.get("/api/v1/admin/x402-settlements", (c) => {
      const status = c.req.query("status");
      if (status != null && status !== "pending" && status !== "failed") {
        return c.json({ error: "status must be pending or failed" }, 400);
      }
      const limit = Number(c.req.query("limit") ?? 100);
      return c.json({
        settlements: listX402SettlementsForOperator(moteDb.db, {
          ...(status != null ? { status } : {}),
          limit: Number.isFinite(limit) ? limit : 100,
        }),
        reconciliation_enabled: x402ChainReader != null,
      });
    });
    /** @internal */
    app.post("/api/v1/admin/x402-settlements/:payer/:nonce/resolve", async (c) => {
      if (x402ChainReader == null) {
        return c.json({ error: "x402 reconciliation is disabled (no chain reader)" }, 503);
      }
      const rec = findX402Settlement(moteDb.db, c.req.param("payer"), c.req.param("nonce"));
      if (rec == null) return c.json({ error: "no such x402 settlement" }, 404);
      if (rec.status === "credited") {
        return c.json({ decision: "already_credited", settlement: rec });
      }
      const decision = await reconcileX402Settlement(moteDb.db, x402ChainReader, rec, undefined, {
        operator: true,
      });
      logger.info("x402.operator_resolve", { payer: rec.payer, nonce: rec.nonce, decision });
      return c.json({
        decision,
        settlement: findX402Settlement(moteDb.db, rec.payer, rec.nonce),
      });
    });
  }

  // --- P2P payment verifier (async onchain verification of direct settlements) ---
  let p2pVerifierInterval: ReturnType<typeof setInterval> | undefined;
  let bondVerifierInterval: ReturnType<typeof setInterval> | undefined;
  if (solanaRpcUrl) {
    const { startP2pVerifierLoop } = await import("./p2p-verifier.js");
    // Relay treasury Solana address — same identity-derived wallet that
    // OperatorSolanaTransfer uses for Path 0 withdrawals and that
    // SolanaMemoSubmitter uses for anchoring. Arc 2 of the off-ramp arc
    // requires this so the verifier can validate the delegator's fee leg
    // (delegator→treasury transfer in the atomic multi-output P2P tx).
    const relayTreasuryAddress = deriveSolanaAddress(relayIdentity.publicKey);
    solanaTreasuryAddress = relayTreasuryAddress;
    // `SOLANA_USDC_MINT` MUST reach the verifier — without it the
    // verifier walks the mainnet USDC mint while the delegator paid in
    // the configured (devnet/testnet) mint, finds no legs, and
    // fail-verifies + trust-downgrades every P2P settlement. Same env
    // the OperatorSolanaTransfer (line ~1225) and the Solana treasury
    // reconciler (below) already honor.
    const solanaUsdcMint = process.env.SOLANA_USDC_MINT;
    p2pVerifierInterval = startP2pVerifierLoop(
      moteDb.db,
      {
        rpcUrl: solanaRpcUrl,
        relayTreasuryAddress,
        ...(solanaUsdcMint ? { usdcMint: solanaUsdcMint } : {}),
      },
      () => getEmergencyFreeze(),
      loopSupervisor,
    );
    logger.info("p2p_verifier.started", { intervalMs: 60000, relayTreasuryAddress });

    // --- Commitment-bond verifier (RPC-reads agent self-declared backing) ---
    // Phase-1 anti-sybil SIGNAL, never custody (CLAUDE.md rule 19). Reads each
    // live bond's bonded-address USDC balance via getUsdcBalanceOf and caches
    // backed/underbacked + last_checked_at; an RPC error never downgrades a
    // prior reading. Structurally inert until a bond reaches the table (the
    // bond-ingestion surface is deferred-with-trigger), so in prod today this
    // loop polls an empty set and is a supervised no-op. Same SOLANA_USDC_MINT
    // threading as the p2p verifier and Solana reconciler above.
    const { startBondVerifierLoop } = await import("./bond-verifier.js");
    bondVerifierInterval = startBondVerifierLoop(
      moteDb.db,
      {
        rpcUrl: solanaRpcUrl,
        ...(solanaUsdcMint ? { usdcMint: solanaUsdcMint } : {}),
      },
      () => getEmergencyFreeze(),
      loopSupervisor,
    );
    logger.info("bond_verifier.started", { intervalMs: 60000 });

    // --- Solana treasury reconciliation (compares verified-p2p fee sum to onchain balance) ---
    // Sibling-but-distinct from the EVM treasury reconciler — see
    // packages/treasury-reconciliation/CLAUDE.md Rule 1 (the
    // privilege-escalation + circular-fee surfaces close the same way
    // here, just with a different settlement-mode filter on the
    // recorded-fee-sum side). The Solana treasury IS the relay's
    // identity-derived Solana wallet — the same wallet the p2p
    // verifier resolves the delegator's fee leg against, the same
    // wallet OperatorSolanaTransfer signs Path-0 withdrawals from, the
    // same wallet SolanaMemoSubmitter spends SOL gas from. Drift is
    // structurally a different signal here than EVM's: it reports
    // whether recorded `platform_fee` accumulation matches the wallet's
    // onchain USDC balance after the verifier confirmed both legs of
    // each Arc 2 atomic multi-output tx.
    const solanaReconciliationIntervalMs = solanaTreasuryReconciliationIntervalMs;
    solanaTreasuryReconciliationInterval = startSolanaTreasuryReconciliationLoop({
      db: moteDb.db,
      rpcUrl: solanaRpcUrl,
      identitySeed: relayIdentity.privateKey,
      // The cluster the RPC serves, resolved per cycle from its genesis hash
      // (#954) — the `chain` stamped on every row. A cycle with no resolved
      // chain records nothing and warns; the next one tries again.
      chain: solanaNetwork!,
      // Same mint the verifier uses — the reconciler reads the treasury
      // wallet's balance for THIS mint; on a non-mainnet deploy the
      // default mainnet mint would report a zero balance and false
      // negative-drift on every cycle.
      ...(solanaUsdcMint ? { usdcMint: solanaUsdcMint } : {}),
      intervalMs: solanaReconciliationIntervalMs,
      isFrozen: () => getEmergencyFreeze(),
      supervisor: loopSupervisor,
    });
  } else {
    logger.info("solana-treasury-reconciliation.disabled", {
      reason: "SOLANA_RPC_URL not set",
    });
  }

  // --- Auto-sweep loop (relay balance → sovereign wallet) ---
  const sweepInterval = startSweepLoop(moteDb.db, {}, () => getEmergencyFreeze(), loopSupervisor);
  logger.info("sweep.started", { intervalMs: 300000 });

  // --- Batch withdrawal loop (aggregated-fire policy per rail) ---
  // Runs regardless of whether sweep is enqueueing — a future user-initiated
  // batch opt-in would enqueue into the same queue.
  const batchWithdrawalInterval = startBatchWithdrawalLoop(
    moteDb.db,
    railRegistry.list(),
    {},
    () => getEmergencyFreeze(),
    loopSupervisor,
  );

  // Mobile push-wake adapter — env-gated like the Solana/x402 capabilities.
  // Mobile registers Expo tokens via POST /api/v1/agents/push-token (a
  // `push:register` device token) → relay_push_tokens; attemptPushWake reads
  // them. Until #825 that route demanded `admin:query`, so no phone ever
  // registered (production held zero rows) and push-wake had nothing to
  // wake. Mobile caches its token only on a 2xx, so a phone re-registers on
  // its next launch or foreground return once the fix is deployed; until
  // then no phone is reachable. This is the one construction that activates
  // the adapter itself. Absent token →
  // undefined → attemptPushWake cleanly no-ops (no push, no dishonest claim).
  const pushAdapter = process.env.EXPO_ACCESS_TOKEN
    ? new ExpoPushAdapter({ accessToken: process.env.EXPO_ACCESS_TOKEN })
    : undefined;
  logger.info("relay.push_wake", { enabled: pushAdapter !== undefined });

  // --- Task routes (submission, polling, receipt settlement) ---
  const taskRoutes = await registerTaskRoutes({
    taskClaims,
    app,
    outboundPolicy,
    ...(peerFetch !== undefined ? { peerFetch } : {}),
    moteDb,
    identityManager,
    eventStore,
    relayIdentity,
    connections,
    taskQueue,
    taskRouter,
    issueCredentials,
    apiToken,
    enableDeviceAuth,
    maxTasksPerSubmitter: MAX_TASKS_PER_SUBMITTER,
    x402Config: x402Config,
    ...(config.x402FacilitatorClient !== undefined
      ? { x402FacilitatorClient: config.x402FacilitatorClient }
      : {}),
    trackStartup: trackStartupWork,
    shutdownSignal: shutdownController.signal,
    parseTokenPayloadUnsafe,
    verifySignedTokenForDevice: verifySignedTokenForDeviceWithFallback,
    isTokenBlacklisted,
    isAgentRevoked,
    recordAuthEvent: authEvents.record,
    platformFeeRate,
    railRegistry,
    pushAdapter,
    reconcileKeyConnections,
    // The payer of a P2P proof is read from the chain (#918). A test
    // injects a fake chain; production reads SOLANA_RPC_URL, and without
    // it every P2P submission is refused (fail closed).
    // Admission relies on the chain id the proof claims (#954): the payer is
    // read only once the relay's network resolves, and a mismatch (or an
    // unresolved network) answers a retryable 503 — never an admission.
    p2pPaymentChain:
      config.p2pPaymentChain !== undefined
        ? config.p2pPaymentChain
        : gatedPaymentChain(paymentChainFromEnv()),
  });

  // --- Settlement recovery (#890 round 10): supervised, on boot and every minute ---
  // A claimed-but-unsettled answer (a crash or a failed step between the
  // claim and the settle) is replayed through the door its claim was taken
  // by — the one door routine decides it again; an inbound forward answered
  // before the claim existed adopts it; owed federation results are
  // redelivered until the origin acknowledges. One pass at a time, never a
  // queue: a tick or sweep arriving while a pass is in flight joins it. The
  // freeze is checked inside the pass (before each replay and delivery);
  // `close()` aborts the pass's outbox fetch and waits for it, bounded.
  const recoveryAbort = new AbortController();
  const recoveryDeps: SettlementRecoveryDeps = {
    db: moteDb.db,
    taskQueue,
    replayLocalAnswer: (taskId, door) => taskRoutes.replayLocalAnswer(taskId, door),
    replayFederationResult: (v) => federationCallbacks.onTaskResultReceived(v),
    deliverPendingResults: (now, ctl) =>
      processResultDeliveries(
        moteDb.db,
        relayIdentity,
        (signer) => workerKeyFor(moteDb.db, signer),
        now,
        peerFetch !== undefined ? { ...ctl, peerFetch } : ctl,
      ),
    isFrozen: () => getEmergencyFreeze(),
  };
  // The operator door for a claim recovery cannot settle (#1152 M3/M5, PR-1
  // actions): re-attempt through recovery's own door, or record it
  // unrecoverable (a marker; the escrow stays held).
  registerClaimResolveRoutes({
    app,
    db: moteDb.db,
    replayClaim: (taskId) => replayClaim(recoveryDeps, taskId),
  });
  let recoveryInFlight: Promise<SettlementRecoveryReport> | null = null;
  const runSettlementRecovery = (
    opts: { graceMs?: number; now?: number } = {},
  ): Promise<SettlementRecoveryReport> => {
    // Single-flight, never chain: the pass in flight answers this call too.
    if (recoveryInFlight != null) return recoveryInFlight;
    const run = recoverSettlements(recoveryDeps, { ...opts, signal: recoveryAbort.signal });
    recoveryInFlight = run;
    void run
      .finally(() => {
        if (recoveryInFlight === run) recoveryInFlight = null;
      })
      .catch(() => {});
    return run;
  };
  const settlementRecoveryInterval = superviseInterval(
    loopSupervisor,
    "settlement-recovery",
    60_000,
    () => runSettlementRecovery().then(() => undefined),
    { isFrozen: () => getEmergencyFreeze() },
  );
  // The boot pass: no grace — no door is in flight in a process that just
  // started. Supervised like a tick (markStart → markOk/markError).
  loopSupervisor.markStart("settlement-recovery");
  const settlementRecoveryBooted: Promise<SettlementRecoveryReport | null> = getEmergencyFreeze()
    ? Promise.resolve(null)
    : runSettlementRecovery({ graceMs: 0 }).then(
        (r) => {
          loopSupervisor.markOk("settlement-recovery");
          return r;
        },
        (err: unknown) => {
          loopSupervisor.markError("settlement-recovery", err);
          return null;
        },
      );

  // --- Helper: count all connected WebSocket clients ---
  function getConnectionCount(): number {
    let count = 0;
    for (const peers of connections.values()) {
      count += peers.length;
    }
    return count;
  }

  // --- Close / cleanup with ordered WebSocket drain ---
  async function close(): Promise<void> {
    // Phase 1: Signal draining — reject new upgrades and notify connected clients
    draining = true;
    const totalBefore = getConnectionCount();
    logger.info("ws.drain.start", { connections: totalBefore });

    const drainingMsg = JSON.stringify({
      type: "server_draining",
      reconnect_after_ms: DRAIN_GRACE_MS,
    });
    for (const peers of connections.values()) {
      // Best-effort: a socket already closing is skipped, a throw is absorbed.
      sendToEach(peers, drainingMsg);
    }

    // Phase 2: Grace period — wait for clients to disconnect voluntarily
    if (totalBefore > 0) {
      await new Promise<void>((resolve) => {
        const deadline = setTimeout(() => resolve(), DRAIN_GRACE_MS);
        // Check periodically if all clients left early
        const check = setInterval(() => {
          if (getConnectionCount() === 0) {
            clearTimeout(deadline);
            clearInterval(check);
            resolve();
          }
        }, 250);
      });
    }

    const remainingAfterGrace = getConnectionCount();
    logger.info("ws.drain.grace_complete", {
      disconnected: totalBefore - remainingAfterGrace,
      remaining: remainingAfterGrace,
    });

    // Before the force close: a force-closed socket may never reach its
    // close hook, so a restart would leave every connected host's last-seen
    // value up to five minutes stale. "Not seen since" has to survive it.
    flushHostLiveness(Date.now());

    // Every command still waiting settles now, before the force close:
    // `connections.clear()` below runs before the sockets' close hooks, so
    // no `peerLeft` would reach them and each caller would wait out its
    // whole deadline for a relay that is gone. No grace — nothing can
    // answer a relay that is shutting down.
    const settledCommands = commandRoutes.settleAllPending();
    if (settledCommands > 0) logger.info("command.settled_on_close", { settledCommands });

    // Phase 3: Force close — terminate remaining connections with 1001 (Going Away)
    for (const peers of connections.values()) {
      for (const peer of peers) {
        try {
          peer.ws.close(1001, "server shutting down");
        } catch {
          // Best-effort — already closed
        }
      }
    }
    connections.clear();

    logger.info("ws.drain.complete", { force_closed: remainingAfterGrace });

    // Clean up intervals and database
    clearInterval(taskCleanupInterval);
    clearInterval(taskClaimLeaseInterval);
    clearInterval(federationQueryPruneInterval);
    clearInterval(heartbeatInterval);
    clearInterval(revocationHorizonInterval);
    clearInterval(settlementRetryInterval);
    clearInterval(settlementRecoveryInterval);
    // The pass in flight stops at its next step; its outbox fetch is aborted
    // (that delivery stays pending). Waited for, but never past the bound — a
    // pass still awaiting a door afterwards meets a closed database and writes
    // nothing (each settlement is one transaction).
    recoveryAbort.abort();
    if (recoveryInFlight != null) {
      let bound: ReturnType<typeof setTimeout> | undefined;
      const outlived = await Promise.race([
        recoveryInFlight.then(
          () => false,
          () => false,
        ),
        new Promise<boolean>((r) => {
          bound = setTimeout(() => r(true), SETTLEMENT_RECOVERY_CLOSE_BOUND_MS);
        }),
      ]);
      clearTimeout(bound);
      if (outlived) {
        logger.warn("settlement.recovery_close_bound", {
          boundMs: SETTLEMENT_RECOVERY_CLOSE_BOUND_MS,
        });
      }
    }
    clearInterval(batchAnchorInterval);
    clearInterval(agentAnchorInterval);
    clearInterval(credentialAnchorInterval);
    clearInterval(identityLogAnchorInterval);
    clearInterval(depositDetectorInterval);
    if (treasuryReconciliationInterval) clearInterval(treasuryReconciliationInterval);
    if (x402ReconciliationInterval) clearInterval(x402ReconciliationInterval);
    if (p2pVerifierInterval) clearInterval(p2pVerifierInterval);
    if (bondVerifierInterval) clearInterval(bondVerifierInterval);
    if (solanaTreasuryReconciliationInterval) clearInterval(solanaTreasuryReconciliationInterval);
    if (solanaNetworkInterval) clearInterval(solanaNetworkInterval);
    if (transparencyAnchorInterval) clearInterval(transparencyAnchorInterval);
    if (feePayerGuardInterval) clearInterval(feePayerGuardInterval);
    clearInterval(sweepInterval);
    clearInterval(batchWithdrawalInterval);
    if (payoutResolutionInterval) clearInterval(payoutResolutionInterval);
    clearInterval(orchestrationWorkerInterval);
    receiptExchangeHub.close();
    // Every async init boot started without awaiting (the x402 facilitator
    // initialize, the deposit detector's boot tick, the Solana network
    // warm-up) settles before the database closes — bounded: a peer that
    // never answers is aborted and abandoned at the deadline, and the
    // database closes unconditionally.
    try {
      await settleStartupWork();
    } finally {
      shutdownController.abort();
      moteDb.close();
    }
  }

  /**
   * Wait for boot's untracked I/O, up to `shutdownDeadlineMs` in total: at
   * `deadline - SHUTDOWN_ABORT_GRACE_MS` abort what is still in flight, then
   * give the aborted work the grace to settle (and log) before the DB goes.
   */
  async function settleStartupWork(): Promise<void> {
    if (startupWork.length === 0) return;
    let pending = startupWork.length;
    const all = Promise.allSettled(
      startupWork.map((w) =>
        w.finally(() => {
          pending--;
        }),
      ),
    );
    const grace = Math.min(SHUTDOWN_ABORT_GRACE_MS, shutdownDeadlineMs);
    if (await settlesWithin(all, shutdownDeadlineMs - grace)) return;
    logger.warn("relay.shutdown.startup_work_aborted", {
      pending,
      deadlineMs: shutdownDeadlineMs,
    });
    shutdownController.abort();
    if (await settlesWithin(all, grace)) return;
    logger.warn("relay.shutdown.startup_work_abandoned", {
      pending,
      deadlineMs: shutdownDeadlineMs,
    });
  }

  // Inject WebSocket support into the underlying Node.js server
  const originalApp = app as Hono & { injectWebSocket?: typeof injectWebSocket };
  originalApp.injectWebSocket = injectWebSocket;

  return {
    app,
    close,
    connections,
    relayIdentity: {
      relayMotebitId: relayIdentity.relayMotebitId,
      publicKeyHex: relayIdentity.publicKeyHex,
      did: relayIdentity.did,
    },
    moteDb,
    get emergencyFreeze() {
      return getEmergencyFreeze();
    },
    getConnectionCount,
    get isDraining() {
      return draining;
    },
    withdrawalPayouts: { resolveOnce: () => budgetRoutes.resolvePayoutsOnce() },
    taskLifecycle: {
      sweep: (now) => sweepTaskLifecycle(now ?? Date.now()),
    },
    settlementRecovery: {
      booted: settlementRecoveryBooted,
      sweep: (opts) => runSettlementRecovery(opts),
    },
  };
}

// Standalone boot lives in `./server.ts` — run `node dist/server.js`
// in production. `index.ts` is the library entry and stays
// side-effect-free so embedders (the CLI's `motebit relay up`,
// tests, multi-tenant hosts) can `import { createSyncRelay }`
// without triggering env reads, port binding, or signal handlers.
