/**
 * The step relay table (design runtime-relay-binding 4b rev 10.1 §2 "Steps
 * carry their relay", §3 change 3).
 *
 * A delegated plan step is submitted to ONE relay. If the binding later
 * names another relay, the step must never be resubmitted or polled there:
 * a held step with no task id would be submitted a second time (and paid
 * for) at the new relay (#1306), and a held step with a task id would be
 * polled at the wrong relay. So the engine records, for every step it
 * first-submits through a relay adapter, the identity of that adapter's
 * relay — the pin key and the pinned public key, never a raw URL.
 *
 * The table is runtime-local, keyed by `step_id`. It is deliberately NOT a
 * field of the protocol `PlanStep` (which syncs with a fixed column list),
 * so no protocol or relay-schema change is needed.
 *
 * A row is written once and never overwritten with a different identity.
 * A held step with no row (it arrived by sync, it predates the table, or a
 * non-relay adapter submitted it) is fail-closed: held, and it keeps
 * blocking new plans for its goal.
 */

import type { PlanStep } from "@motebit/sdk";

/** The relay a step was submitted to: its pin key and pinned public key. */
export interface PlanStepRelayIdentity {
  readonly pinKey: string;
  readonly publicKey: string | null;
}

/** One row of the step relay table. */
export interface PlanStepRelayRecord {
  step_id: string;
  pin_key: string;
  public_key: string | null;
  /** When the step's first submission under this relay started (ms). */
  recorded_at: number;
}

/**
 * A plan store that persists the step relay table. `recordStepRelay` is
 * insert-if-absent: an existing row is never replaced.
 */
export interface PlanStepRelayStore {
  getStepRelay(stepId: string): PlanStepRelayRecord | null;
  recordStepRelay(record: PlanStepRelayRecord): void;
  /**
   * Optional: apply a first submission's step update (its Running
   * transition) and record its relay row (insert-if-absent) in ONE write, so
   * the store never holds a Running step without its row. That is atomicity,
   * not durability before the submit: a store that commits asynchronously
   * (IndexedDB) can lose both writes after the POST has left. A store
   * without it gets the row written first, then the update (the engine's
   * fallback).
   */
  startStepUnderRelay?(
    stepId: string,
    updates: Partial<PlanStep>,
    record: PlanStepRelayRecord,
  ): void;
}

export function isPlanStepRelayStore(store: unknown): store is PlanStepRelayStore {
  return (
    typeof store === "object" &&
    store != null &&
    typeof (store as Partial<PlanStepRelayStore>).getStepRelay === "function" &&
    typeof (store as Partial<PlanStepRelayStore>).recordStepRelay === "function"
  );
}

/** The identity a row records. */
export function stepRelayIdentityOf(record: PlanStepRelayRecord): PlanStepRelayIdentity {
  return { pinKey: record.pin_key, publicKey: record.public_key ?? null };
}

/**
 * True only when both identities are present and name the same relay: the
 * same pin key, and the same pinned public key or both null. A null
 * identity (a non-relay adapter, an unpinnable relay) never matches.
 */
export function sameStepRelay(
  a: PlanStepRelayIdentity | null | undefined,
  b: PlanStepRelayIdentity | null | undefined,
): boolean {
  if (a == null || b == null) return false;
  return a.pinKey === b.pinKey && (a.publicKey ?? null) === (b.publicKey ?? null);
}
