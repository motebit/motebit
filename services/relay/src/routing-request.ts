/**
 * Is a capability-routing request refused before admission? (#923 design
 * rev 7.1 §4.1, PR 3a; `spec/delegation-v1.md` 1.6; founder decision
 * 2026-12-19, superseding Q14.)
 *
 * A routing request (an unpinned submission, priced at 0 by
 * `submissionTerms`) holds no price and may run only on a worker free for
 * every required capability (`free-for.ts`). This check refuses one only
 * when the relay's knowledge is COMPLETE — it has no active federation peers
 * — and no worker other than the excluded executor (the submitter on a
 * self-path request; the path agent for a label or unknown id; nobody when
 * there is no submitter) is free. A relay WITH active peers admits an unmet
 * routing request at price 0 and lets routing find a free federated worker
 * (Phase 1's federated filter, `peerFreeFor`), or, as in 1.5 until 1.8,
 * the path agent's own connected device (the Phase 2 broadcast; on a
 * self-path request that is the requester's own), or nobody. Admission never
 * calls federated discovery, and nothing is refused after COMMIT.
 *
 * | free local others | exemption | active peers | outcome |
 * |---|---|---|---|
 * | ≥ 1 | — | — | admitted; route among free workers |
 * | 0 | applies | — | admitted; Phase 2 may run it on the excluded executor (as 1.5) |
 * | 0 | does not apply | ≥ 1 | admitted at 0; only a free federated worker (or, as in 1.5 until 1.8, the path agent's own connected device (the Phase 2 broadcast; on a self-path request that is the requester's own), or none) is offered it |
 * | 0, ≥ 1 priced or unknown | does not apply | 0 | 402 `TASK_P2P_PROOF_REQUIRED` |
 * | 0 eligible at all | does not apply | 0 | admitted (as 1.5; PR 3b refuses 422) |
 * | no caps | — | — | not checked (as 1.5; PR 3b refuses 400) |
 *
 * The self-lister EXEMPTION (PR 3a only; PR 3b removes it): when the excluded
 * executor itself is a member for every required capability (a local listing
 * or registry entry holding them all), the request is not refused.
 *
 * Membership is SQL (every capability, the latest listing row, no LIMIT);
 * price is `localFreeFor`, the same reading Phase 1 and Phase 3 route with,
 * so a request this check admits as meetable has a free worker those phases
 * can choose. A peer in any state but `active` (a suspended one included) is
 * no peer.
 */
import type { DatabaseDriver } from "@motebit/persistence";
import { localFreeFor } from "./free-for.js";
import { listingMembershipSql, registryMembershipSql } from "./task-routing.js";

export type RoutingAdmission = { ok: true } | { ok: false; refusal: "unmeetable" };

export interface RoutingRequestInput {
  db: DatabaseDriver;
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

/** Does this relay have any ACTIVE federation peer? (Its knowledge is incomplete if so.) */
function hasActivePeer(db: DatabaseDriver): boolean {
  return db.prepare("SELECT 1 FROM relay_peers WHERE state = 'active' LIMIT 1").get() != null;
}

export function routingRequestAdmissible(input: RoutingRequestInput): RoutingAdmission {
  const { db, caps, excludedExecutor, now } = input;
  if (caps.length === 0) return { ok: true };

  const local = localMembers(db, caps, now);
  const localOthers = [...local].filter(([id]) => id !== excludedExecutor);
  if (localOthers.some(([, pricing]) => localFreeFor(pricing, caps))) return { ok: true };

  // The self-lister exemption (PR 3a only).
  if (excludedExecutor != null && local.has(excludedExecutor)) return { ok: true };

  // Active peers: the relay cannot know there is no free worker anywhere, so
  // it admits at 0 and routing offers the task only to a free federated
  // worker, or (as in 1.5 until 1.8, the PR 3b self-execution door) to the
  // path agent's own connected device by the Phase 2 broadcast (on a
  // self-path request that is the requester's own), or to nobody (the entry
  // then expires holding nothing).
  if (hasActivePeer(db)) return { ok: true };

  // Complete knowledge, no free worker: priced or unknown-priced others make
  // it unmeetable without payment; nobody at all is admitted as 1.5 admits it.
  if (localOthers.length > 0) return { ok: false, refusal: "unmeetable" };
  return { ok: true };
}
