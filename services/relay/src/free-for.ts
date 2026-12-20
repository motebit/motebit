/**
 * `freeFor` — is a worker free for EVERY capability a routing request needs?
 * (#923 design rev 7.1 §4.1, PR 3a.)
 *
 * A routing request (an unpinned submission, priced at 0 — `submissionTerms`)
 * may run only on a worker whose price, as this relay reads it, is 0 for
 * every required capability. This module is the ONE reading of that price,
 * pure (no I/O), used at every site that chooses a worker for a routing
 * request: the admission check (`routingRequestAdmissible`), Phase 1 local
 * (`buildCandidateProfiles` with `freeOnly`), the Phase 1 federated filter,
 * and Phase 3. SQL at those sites decides capability MEMBERSHIP only; price
 * is decided here, in TypeScript, before any limit is applied.
 *
 * Two readings, one per-capability rule:
 *
 *   - LOCAL (`localFreeFor`): today's `getListingUnitCost` rules exactly — a
 *     listed capability at its `unit_cost`; an unlisted capability on a
 *     priced agent at the agent's ceiling (the largest `unit_cost`); no
 *     listing = 0; a malformed listing = 0 (the stated PR 6 gap). With no
 *     capabilities the agent's summed price is read, as `getListingUnitCost`
 *     reads a cap-less task. `free-for.test.ts` holds it to
 *     `getListingUnitCost` as an oracle.
 *   - FEDERATED (`peerFreeFor`): the peer's discover `pricing`. Null or
 *     absent pricing is NOT free (an unknown price is not zero); anything the
 *     relay cannot read as a pricing array is not free either. The ceiling
 *     rule applies per capability.
 */
import type { CapabilityPrice } from "@motebit/sdk";

/** The per-capability price rule: listed ⇒ its own `unit_cost`, else the agent's ceiling. */
export function capabilityPrice(pricing: readonly CapabilityPrice[], capability: string): number {
  const listed = pricing.find((p) => p.capability === capability)?.unit_cost;
  if (listed != null) return listed;
  return pricing.reduce((max, p) => Math.max(max, p.unit_cost ?? 0), 0);
}

/** The agent's whole price (every capability summed): a cap-less task's price. */
function summedPrice(pricing: readonly CapabilityPrice[]): number {
  return pricing.reduce((sum, p) => sum + (p.unit_cost ?? 0), 0);
}

/**
 * A LOCAL worker, from its LATEST stored listing row's raw `pricing` column
 * (null when it has no listing). Today's `getListingUnitCost` rules.
 */
export function localFreeFor(
  pricingJson: string | null | undefined,
  caps: readonly string[],
): boolean {
  if (pricingJson == null) return true; // no listing prices at 0 (the stated PR 7 gap)
  try {
    const listing = JSON.parse(pricingJson) as CapabilityPrice[];
    if (caps.length === 0) return summedPrice(listing) === 0;
    return caps.every((cap) => capabilityPrice(listing, cap) === 0);
  } catch {
    // A malformed listing prices at 0, as `getListingUnitCost` reads it (PR 6).
    return true;
  }
}

/**
 * A FEDERATED worker, from the pricing its peer's discover response carried.
 * Null or absent is unknown, and unknown is not free.
 */
export function peerFreeFor(
  pricing: readonly CapabilityPrice[] | null | undefined,
  caps: readonly string[],
): boolean {
  if (pricing == null || !Array.isArray(pricing)) return false;
  try {
    if (caps.length === 0) return summedPrice(pricing) === 0;
    return caps.every((cap) => capabilityPrice(pricing, cap) === 0);
  } catch {
    return false; // an element the relay cannot read: unknown, so not free
  }
}
