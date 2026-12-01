/**
 * Trust algebra — judgment layer.
 *
 * Protocol-level primitives (scores, constants, composition) are re-exported
 * from @motebit/protocol. This file adds the judgment functions that encode
 * Motebit's specific business logic for trust transitions and delegation
 * trust composition.
 */

import type { AgentTrustRecord, TrustTransitionThresholds } from "@motebit/protocol";
import {
  AgentTrustLevel,
  REFERENCE_TRUST_THRESHOLDS,
  trustMultiply,
  joinParallelRoutes,
  trustLevelToScore,
} from "@motebit/protocol";

// ── Re-export protocol primitives ──────────────────────────────────

export {
  TRUST_LEVEL_SCORES,
  trustLevelToScore,
  TRUST_ZERO,
  TRUST_ONE,
  trustAdd,
  trustMultiply,
  composeTrustChain,
  joinParallelRoutes,
  REFERENCE_TRUST_THRESHOLDS,
} from "@motebit/protocol";

// ── Judgment: Routing Trust Score (BSL) ────────────────────────────

/**
 * The trust score a categorical level contributes to ROUTING — worker
 * selection, agent-graph edges, credential-issuer weighting.
 *
 * Containment under arc A's default-deny principle: contact that produced no
 * bound outcome confers no routing trust. `FirstContact` is written for every
 * verified inbound MCP caller (`recordAgentInteraction`), so a worker could
 * raise its own hiring rank just by calling us. Routing therefore scores
 * `FirstContact` exactly like "no row" (`Unknown`). A first-receipt
 * `FirstContact` row loses nothing that was earned: its bound outcome still
 * counts through the reliability axis (its task counts), and Verified /
 * Trusted / Blocked keep their protocol scores. The level enum, the wire, and
 * `TRUST_LEVEL_SCORES` (interop law) are unchanged — this is a selection-side
 * lookup, not a rewrite of the level.
 *
 * Cost, accepted deliberately: the lookup reads the level, not who set it, so
 * an OWNER-set `first_contact` (e.g. a downgrade via `/agents trust <id>
 * first_contact` → `setAgentTrustLevel`) also routes as Unknown (trust axis
 * 0.1, was 0.3). Owner-set Verified / Trusted / Blocked are unaffected.
 */
export function routingTrustScore(level: AgentTrustLevel | string | null | undefined): number {
  if (level == null || level === (AgentTrustLevel.FirstContact as string)) {
    return trustLevelToScore(AgentTrustLevel.Unknown);
  }
  return trustLevelToScore(level);
}

// ── Judgment: Trust Level Transitions (BSL) ────────────────────────

/**
 * Pure: evaluate whether a trust record should transition levels.
 *
 * Promotion: sustained evidence of success (asymmetric — harder to earn).
 * Demotion: success rate dropping below threshold (faster — protect the network).
 * Blocked is never auto-assigned or auto-removed (security decision).
 *
 * Returns the new level, or null if no transition.
 */
export function evaluateTrustTransition(
  record: AgentTrustRecord,
  thresholds?: Partial<TrustTransitionThresholds>,
): AgentTrustLevel | null {
  const t = { ...REFERENCE_TRUST_THRESHOLDS, ...thresholds };
  const level = record.trust_level;
  const succeeded = record.successful_tasks ?? 0;
  const failed = record.failed_tasks ?? 0;
  const total = succeeded + failed;

  // Blocked is manual-only — never auto-transition in or out
  if (level === AgentTrustLevel.Blocked) return null;

  const rate = total > 0 ? succeeded / total : 1;

  // Check demotion first (fail-fast, protect the network)
  if (total >= t.demote_minTasks && rate < t.demote_belowRate) {
    if (level === AgentTrustLevel.Trusted) return AgentTrustLevel.Verified;
    if (level === AgentTrustLevel.Verified) return AgentTrustLevel.FirstContact;
    // FirstContact and Unknown can't demote further (Blocked is manual)
    return null;
  }

  // Check promotion (asymmetric — higher bar)
  if (level === AgentTrustLevel.Unknown && total >= 1) {
    return AgentTrustLevel.FirstContact;
  }
  if (
    level === AgentTrustLevel.FirstContact &&
    succeeded >= t.promoteToVerified_minTasks &&
    rate >= t.promoteToVerified_minRate
  ) {
    return AgentTrustLevel.Verified;
  }
  if (
    level === AgentTrustLevel.Verified &&
    succeeded >= t.promoteToTrusted_minTasks &&
    rate >= t.promoteToTrusted_minRate
  ) {
    return AgentTrustLevel.Trusted;
  }

  return null;
}

// ── Judgment: Delegation Trust Composition (BSL) ───────────────────

/** Structural type for recursive delegation receipt walking. */
export interface DelegationReceiptLike {
  motebit_id: string;
  delegation_receipts?: DelegationReceiptLike[];
}

/**
 * Compose trust through a delegation receipt tree.
 *
 * Walks `receipt.delegation_receipts` recursively:
 * - Each sub-delegation: directTrust ⊗ getTrust(sub.motebit_id)
 * - Parallel branches joined with ⊕ (best route wins)
 * - No sub-delegations → returns directTrust unchanged.
 */
export function composeDelegationTrust(
  directTrust: number,
  receipt: DelegationReceiptLike,
  getTrust: (motebitId: string) => number,
): number {
  const subs = receipt.delegation_receipts;
  if (!subs || subs.length === 0) return directTrust;

  const branchScores = subs.map((sub) => {
    const subTrust = getTrust(sub.motebit_id);
    const chainScore = trustMultiply(directTrust, subTrust);
    // Recurse: sub may have its own delegation_receipts
    return composeDelegationTrust(chainScore, sub, getTrust);
  });

  return joinParallelRoutes(branchScores);
}
