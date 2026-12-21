/**
 * #923 PR 2 — a pinned remote is priced before admission (spec/delegation-v1.md
 * 1.7; design rev 7.2.4 §3).
 *
 * A non-P2P submission pinned to a worker this relay does not host, with
 * capabilities and the relay presenting, is priced against federated
 * discovery by `peerFreeFor` (unknown pricing is not free). The pinned worker
 * is looked up BY ID, with no exclusion filter: the question is "what does X
 * cost", not "whom may we route to", so a pin is never admitted at 0 by
 * excluding its own target.
 *
 * This module holds the two pure pieces both refusal sites share (the
 * pre-admission check and the Phase 1 residual in tasks.ts): the by-id lookup
 * and the refusal with its message choice.
 */
import { parsePositiveMicro } from "@motebit/protocol";

import { TaskError } from "./errors.js";
import type { FederatedCandidate } from "./task-routing.js";

/**
 * The pinned worker's candidate: the FIRST match in discovery order, the same
 * one `pinnedSelection` (task-pin.ts) and the forward-time lookup take, so the
 * reading that admitted the task is the reading that forwards it.
 */
export function pinnedCandidate(
  candidates: readonly FederatedCandidate[],
  pin: string,
): FederatedCandidate | undefined {
  return candidates.find((c) => c.profile.motebit_id === pin);
}

/**
 * The 402 for a pinned remote that is not free. The code stays
 * `TASK_P2P_PROOF_REQUIRED` (released clients map it). The message states the
 * refusal and the conditions; it never predicts that a P2P hire will succeed.
 * It names P2P (and `payment_proof`) only when none of the refusals the relay
 * can already see applies, read from data in hand (no RPC, no P2P code): a
 * usable first price entry, a settlement address and key, not excluded, not
 * the submitter, an identity submitter. Otherwise it names the first failing
 * reason and never names `payment_proof`.
 */
export function pinnedRemoteRefusal(
  pin: string,
  candidate: FederatedCandidate,
  ctx: {
    caps: readonly string[];
    excludeAgents: unknown;
    submitter: string | undefined;
    submitterIsIdentity: boolean;
  },
): TaskError {
  const caps = ctx.caps.join(", ");
  // The P2P route's own reading of the price: the first entry for a required
  // capability, converted (tasks.ts federated P2P plan).
  const first = candidate.profile.listing?.pricing?.find((p) => ctx.caps.includes(p.capability));
  const excluded =
    Array.isArray(ctx.excludeAgents) &&
    ctx.excludeAgents.some((a) => typeof a === "string" && a === pin);
  const reason =
    first == null || parsePositiveMicro(first.unit_cost) === null
      ? `its relay reports no usable price for ${caps}`
      : !candidate._settlement_address || candidate._public_key == null
        ? "it has no settlement address or key on file"
        : excluded
          ? "it is excluded by this request"
          : ctx.submitter === pin
            ? "it is the submitter"
            : ctx.submitter == null || !ctx.submitterIsIdentity
              ? "the submitter is not an identity"
              : null;
  const message =
    reason == null
      ? `Worker ${pin} is not free on its relay for ${caps}. A relay-routed hire needs a free worker. A paid hire to ${pin} goes P2P: submit as an identity with a holder key, with target_agent and a 3-leg payment_proof. The P2P route checks ${pin}'s settlement binding and your payment before it accepts.`
      : `Worker ${pin} is not free on its relay for ${caps}, and it cannot be hired P2P from this request: ${reason}.`;
  return new TaskError("TASK_P2P_PROOF_REQUIRED", message, 402);
}
