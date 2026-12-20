/**
 * Is a capability-routing request meetable? Decided BEFORE admission (#923
 * design rev 7.1 §4.1, PR 3a; `spec/delegation-v1.md` 1.6).
 *
 * A routing request (an unpinned submission, priced at 0 by
 * `submissionTerms`) may run only on a worker free for every required
 * capability (`free-for.ts`). When none exists other than the excluded
 * executor (the submitter on a self-path request; the path agent for a label
 * or unknown id; nobody when there is no submitter), the request is refused
 * here, before any task exists, never after COMMIT:
 *
 * | free others | exemption | outcome |
 * |---|---|---|
 * | ≥ 1 | — | admitted; route among free workers |
 * | 0 | applies | admitted; Phase 2 may run it on the excluded executor (as 1.5) |
 * | 0, ≥ 1 priced or unknown | does not apply | 402 `TASK_P2P_PROOF_REQUIRED` |
 * | 0 eligible at all | does not apply | admitted (as 1.5; PR 3b refuses 422) |
 * | discovery incomplete (a call that throws; ≥ 1 ACTIVE peer that did not answer; or a peer answer that filled the page), no free worker found | exemption does not apply | 503 `TASK_ROUTING_UNAVAILABLE` |
 *
 * A peer counts as failed only while it is active: the circuit breaker
 * suspends a persistently failing peer, and a suspended peer is absent (a
 * complete "nothing"), so such a peer gives 503 for its first few failures
 * and then the request is judged on the remaining answers.
 * | no caps | — | not checked (as 1.5; PR 3b refuses 400) |
 *
 * The self-lister EXEMPTION (PR 3a only; PR 3b removes it): when the excluded
 * executor itself is a member for every required capability (a local listing
 * or registry entry holding them all), the request is not refused.
 *
 * Local workers are checked first; federated discovery runs only when no
 * free local worker exists and the exemption does not apply (Q14). With the
 * exemption applying, a discovery error is not consulted: the outcome is
 * "admitted" whatever discovery would say.
 *
 * Membership is SQL (every capability, the latest listing row, no LIMIT);
 * price is `localFreeFor` / `peerFreeFor`, the same readings Phase 1 and
 * Phase 3 route with, so a request this check admits as meetable has a free
 * worker those phases can choose.
 */
import type { DatabaseDriver } from "@motebit/persistence";
import { localFreeFor, peerFreeFor } from "./free-for.js";
import {
  listingMembershipSql,
  registryMembershipSql,
  type FederatedCandidate,
} from "./task-routing.js";

export type RoutingAdmission =
  | { ok: true }
  | { ok: false; refusal: "unmeetable" }
  | { ok: false; refusal: "discovery_unavailable"; cause: unknown };

export interface RoutingRequestInput {
  db: DatabaseDriver;
  /** Federated discovery (the router's `fetchFederatedCandidates`). */
  fetchFederated: (caps: string[]) => Promise<{
    candidates: FederatedCandidate[];
    failedPeers: string[];
    incompletePeers: string[];
  }>;
  /** The task's required capabilities. */
  caps: readonly string[];
  /** The party that asked for routing (`SubmissionTerms.excludedExecutor`). */
  excludedExecutor: string | null;
  now: number;
}

/** Every local worker a routing request's phases could choose, with its latest pricing. */
function localMembers(
  db: DatabaseDriver,
  caps: readonly string[],
  now: number,
): Map<string, string | null> {
  const members = new Map<string, string | null>();
  const listed = db.prepare(listingMembershipSql(caps.length)).all(...caps) as Array<{
    motebit_id: string;
    pricing: string | null;
  }>;
  for (const row of listed) members.set(row.motebit_id, row.pricing);
  const registered = db.prepare(registryMembershipSql(caps.length)).all(now, ...caps) as Array<{
    motebit_id: string;
    pricing: string | null;
  }>;
  for (const row of registered) {
    if (!members.has(row.motebit_id)) members.set(row.motebit_id, row.pricing);
  }
  return members;
}

export async function routingRequestAdmissible(
  input: RoutingRequestInput,
): Promise<RoutingAdmission> {
  const { db, caps, excludedExecutor, now } = input;
  if (caps.length === 0) return { ok: true };

  const local = localMembers(db, caps, now);
  const localOthers = [...local].filter(([id]) => id !== excludedExecutor);
  if (localOthers.some(([, pricing]) => localFreeFor(pricing, caps))) return { ok: true };

  // The self-lister exemption (PR 3a only).
  if (excludedExecutor != null && local.has(excludedExecutor)) return { ok: true };

  let federated: FederatedCandidate[];
  let unknownPeers: string[];
  try {
    const discovery = await input.fetchFederated([...caps]);
    federated = discovery.candidates;
    // A peer that did not answer, and a peer whose answer filled the page
    // (the peer limits before the origin's filters, so the free worker may
    // be past the page): neither answer is known to be complete.
    unknownPeers = [...discovery.failedPeers, ...discovery.incompletePeers];
  } catch (cause: unknown) {
    return { ok: false, refusal: "discovery_unavailable", cause };
  }
  const fedOthers = federated.filter((c) => c.profile.motebit_id !== excludedExecutor);
  if (fedOthers.some((c) => peerFreeFor(c.profile.listing?.pricing, caps))) return { ok: true };

  // A peer whose answer is not known complete may hold the free worker this
  // request needs: the outcome is unknown, so the request is refused 503
  // (retry), never a 402 that tells the client to pay. A peer that gave a
  // complete answer with no free candidate is not a failure; with no active
  // peers there is none (a suspended peer is not active: it is absent).
  if (unknownPeers.length > 0) {
    return {
      ok: false,
      refusal: "discovery_unavailable",
      cause: new Error(`federated discovery incomplete for peer(s): ${unknownPeers.join(", ")}`),
    };
  }

  // No free worker: priced or unknown-priced others make it unmeetable
  // without payment; nobody at all is admitted as 1.5 admits it.
  if (localOthers.length > 0 || fedOthers.length > 0) {
    return { ok: false, refusal: "unmeetable" };
  }
  return { ok: true };
}
