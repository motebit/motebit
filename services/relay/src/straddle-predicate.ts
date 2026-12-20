/**
 * The #923 deploy straddle: which queue entries block PR 3a's deploy
 * (design rev 7.1 §4.6, founder decision B "drain before deploy").
 *
 * PR 3a adds no door that reads `price_snapshot` without a stamped pin, so an
 * UNPINNED priced entry keeps main's semantics. The drain makes sure none is
 * queued when the new semantics start. ONE definition, pure (no I/O): the
 * census (`straddle-census.ts`, run as `node dist/scripts/straddle-census.js`)
 * uses it, and PR 3a's boot alarm (`straddle.unpinned_priced_entry_present`,
 * `straddleBootAlarm`) uses it through the census, so the two cannot disagree.
 */
import { AgentTaskStatus } from "@motebit/sdk";
import type { TaskQueueEntry } from "./tasks.js";
import { undeterminedOf } from "./task-claim.js";
import { pinOf } from "./task-pin.js";

/**
 * Does `entry` block the deploy? Exactly when ALL hold (§4.6):
 *   - no `pinned_executor` (read through `pinOf`, the relay's one pin reading);
 *   - `price_snapshot > 0`;
 *   - `settlement_mode !== "p2p"`;
 *   - no `expired_unclaimed` (§4.6: PR 3a changes neither its late-answer nor
 *     its refund path, so counting it buys nothing and blocks up to 24 h);
 *   - no settlement row for the task (`settlementRowsFor`, both settlement
 *     tables). Passed as a thunk so the row lookup runs only for an entry the
 *     cheaper clauses have not already excluded.
 */
export function blocksStraddle(entry: TaskQueueEntry, hasSettlementRow: () => boolean): boolean {
  return (
    pinOf(entry) == null &&
    (entry.price_snapshot ?? 0) > 0 &&
    entry.settlement_mode !== "p2p" &&
    entry.expired_unclaimed == null &&
    !hasSettlementRow()
  );
}

/**
 * The predicate's four stored fields, type-checked (fail closed). The queue's
 * deserializer casts them without checking, so a stored `price_snapshot: "abc"`
 * reads as unpriced and `expired_unclaimed: false` as expired: either would
 * silently drop an entry from the count. Returns the first malformed field
 * (`name: value`), or null when all four have their declared types:
 *   - `pinned_executor`: a string, or absent;
 *   - `price_snapshot`: a finite number, or absent;
 *   - `settlement_mode`: a string, or absent;
 *   - `expired_unclaimed`: an object, or absent.
 * (The deserializer reads a stored null as absent.)
 */
export function malformedPredicateField(entry: TaskQueueEntry): string | null {
  const fields: Array<[string, unknown, (v: unknown) => boolean]> = [
    ["pinned_executor", entry.pinned_executor, (v) => typeof v === "string"],
    ["price_snapshot", entry.price_snapshot, (v) => typeof v === "number" && Number.isFinite(v)],
    ["settlement_mode", entry.settlement_mode, (v) => typeof v === "string"],
    ["expired_unclaimed", entry.expired_unclaimed, (v) => typeof v === "object" && v !== null],
  ];
  for (const [name, value, ok] of fields) {
    if (value != null && !ok(value)) {
      // String(Infinity) is "Infinity"; JSON.stringify would print null.
      return `${name}: ${typeof value === "number" ? String(value) : JSON.stringify(value)}`;
    }
  }
  return null;
}

/**
 * Where a blocking entry stands, for the operator's list of stuck entries.
 * Derived only from what the relay already records on the entry:
 *
 *   - `answered-unsettled`: the entry holds an answer (`receipt`, written only
 *     by `answerTask`) and, by the predicate, no settlement row names the
 *     task: a claimed answer whose settlement has not completed.
 *   - `pending`: no answer, status Pending (never granted; not expired, by the
 *     predicate).
 *   - `claimed-undetermined`: no answer, status Claimed, and the grant is
 *     marked undetermined (`claim_lease.undetermined_at`, read through
 *     `undeterminedOf`, the delegator poll's own reading): the lease lapsed,
 *     the forward went unanswered, or the TTL passed with the grant held.
 *   - `claimed-renewing`: no answer, status Claimed, no undetermined mark: a
 *     grant still held live (a leased claim being renewed, or a grant with no
 *     lease that the TTL pass has not yet marked). No bound: its executor may
 *     still be running it (task-claim.ts `expire`).
 *   - `unclassified`: none of the above (a status the queue does not hold
 *     today, such as Running with no answer). Still COUNTED: the predicate
 *     decides blocking; the state only describes it, so an entry this function
 *     cannot name is never dropped from the count.
 */
export type StraddleState =
  "pending" | "claimed-renewing" | "claimed-undetermined" | "answered-unsettled" | "unclassified";

export function straddleStateOf(entry: TaskQueueEntry): StraddleState {
  if (entry.receipt != null) return "answered-unsettled";
  if (entry.task.status === AgentTaskStatus.Pending) return "pending";
  if (entry.task.status === AgentTaskStatus.Claimed) {
    return undeterminedOf(entry) != null ? "claimed-undetermined" : "claimed-renewing";
  }
  return "unclassified";
}
