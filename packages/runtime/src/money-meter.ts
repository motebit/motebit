/**
 * Money meter — the runtime half of the R4 AND-composition
 * (gate-allow ∧ meter-allow ⇒ execute; anything else ⇒ deny).
 *
 * This is the ONLY sanctioned composition of the blast-radius enforcer
 * with live dispatch (`check-ceiling-from-grant`): the ceiling comes
 * exclusively from the verified grant's signed `spend_ceiling` via
 * `spendCeilingFromGrant` (spec/standing-delegation-v1.md §3.3 rule 2 —
 * authority from signed artifacts, never local config), the money facts
 * come exclusively from `extractMoneyAction` over the raw tool args, and
 * the replay nonce is the verified tick token's signed `issued_at`
 * (`VerifiedGrant.token_issued_at` — one tick meters at most one money
 * action; a second action under the same token is a nonce replay and is
 * denied).
 *
 * Fail-closed at every absence: no ceiling on the grant (`ceiling_absent`),
 * un-extractable money facts (`unmeterable_action` — a tool whose spend the
 * enforcer cannot see must not move money without a human), no signed nonce
 * (`nonce_absent` — a pre-@1.2 VerifiedGrant cannot meter). Denials name
 * the enforcer's own `BlastRadiusDenial` vocabulary where one exists.
 *
 * Durability note: with the in-memory store, accumulators reset on process
 * restart — the per-window and lifetime bounds then re-arm from zero.
 * Deployments wiring live money MUST inject the persistent
 * `SqliteGrantSpendStore` (`@motebit/persistence`) so the lifetime bound
 * survives restarts; the CLI runtime factory does.
 */

import type { GrantSpendStore } from "@motebit/policy";
import {
  spendCeilingFromGrant,
  extractMoneyAction,
  InvalidSpendCeilingError,
} from "@motebit/policy";
import type { TurnContext } from "@motebit/protocol";
import { RAIL_SPEND_REFUSED_ERROR_NAME, type BuildP2pPayment } from "./relay-delegation.js";

export interface MeterVerdict {
  allowed: boolean;
  denial?: string;
}

/**
 * The TurnContext grant shape (nonce/ceiling optional on the wire type —
 * the meter handles absence fail-closed), not the producer's stricter
 * `VerifiedGrant`: the meter must meter whatever the loop actually holds.
 */
export type MoneyMeter = (
  verifiedGrant: NonNullable<TurnContext["verifiedGrant"]>,
  toolName: string,
  args: Record<string, unknown>,
) => Promise<MeterVerdict>;

export function createMoneyMeter(
  store: GrantSpendStore,
  options?: {
    now?: () => number;
    /** When set, a VOLATILE (in-memory) store warns once at first metered spend. */
    logger?: { warn(message: string, context?: Record<string, unknown>): void };
  },
): MoneyMeter {
  const now = options?.now ?? Date.now;
  let warnedVolatile = false;
  return async (verifiedGrant, _toolName, args) => {
    // Durability honesty (#436): metering REAL money against an accumulator
    // that resets on restart means the lifetime ceiling silently re-arms.
    // Warn once, at the moment it matters (first metered spend), not at
    // construction — most runtimes never move money.
    if (!warnedVolatile && options?.logger != null && (store as { volatile?: boolean }).volatile) {
      warnedVolatile = true;
      options.logger.warn("money_meter.volatile_spend_store", {
        detail:
          "grant lifetime ceiling is metered in-memory and re-arms on restart — inject the persistent SqliteGrantSpendStore (@motebit/persistence) for live money",
      });
    }
    let ceiling: ReturnType<typeof spendCeilingFromGrant>;
    try {
      ceiling = spendCeilingFromGrant(verifiedGrant);
    } catch (err) {
      // A signed limit that is not a non-negative safe integer (NaN survives
      // signing as null) is refused, never metered as a bound nothing exceeds.
      if (err instanceof InvalidSpendCeilingError) return { allowed: false, denial: err.denial };
      throw err;
    }
    if (ceiling == null) return { allowed: false, denial: "ceiling_absent" };

    const action = extractMoneyAction(args);
    if (action == null) return { allowed: false, denial: "unmeterable_action" };

    const nonce = verifiedGrant.token_issued_at;
    if (typeof nonce !== "number") return { allowed: false, denial: "nonce_absent" };

    const decision = await store.tryConsume({
      grant_id: verifiedGrant.grant_id,
      ceiling,
      action,
      nonce,
      now: now(),
    });
    return decision.allowed
      ? { allowed: true }
      : { allowed: false, denial: decision.denial ?? "denied" };
  };
}

/**
 * Typed refusal thrown by the metered payment builder BEFORE any
 * broadcast. Carries a `.reason` so the loop's `extractErrorReason`
 * lifts the category onto the tool_status chunk — the surface sees a
 * structured governance deny, not an opaque failure.
 */
export class MoneyMeterDeniedError extends Error {
  readonly reason = "money_meter_denied";
  readonly denial: string;
  constructor(denial: string) {
    super(
      `Payment refused by the grant blast-radius meter before broadcast: ${denial}. ` +
        `The standing grant's signed ceiling does not authorize this spend.`,
    );
    this.name = "MoneyMeterDeniedError";
    this.denial = denial;
  }
}

/**
 * Thrown by the metered payment builder when the rail reports that it
 * refuses every spend — BEFORE the meter is consulted and before the rail is
 * called. Same `name` and `code` as the rail's own typed refusal
 * (`@motebit/wallet-solana`, which this package does not import), so the one
 * pre-sign classification in `resolveAndSubmitP2pDelegation` covers both.
 */
export class RailSpendRefusedError extends Error {
  readonly code = "rail_spend_refused";
  readonly reason = "rail_spend_refused";
  constructor() {
    super(
      "Payment refused before signing: the sovereign rail may not sign a transfer for its mint. " +
        "Nothing was metered, signed or sent.",
    );
    this.name = RAIL_SPEND_REFUSED_ERROR_NAME;
  }
}

/**
 * The RAIL-SEAM half of late-bound metering (`ToolDefinition.moneyBinding:
 * "late"`). A late-bound money tool's spend is unknown at args time — the
 * loop's AND-composition lets a grant-cleared call proceed on grant+meter
 * PRESENCE, and THIS wrapper is where the enforcement actually happens:
 * it sits between quote resolution and the irreversible broadcast, meters
 * the delegator's TOTAL outflow (worker net + every fee leg) against the
 * grant's signed ceiling, and throws before `build` on any deny.
 *
 * No active grant ⇒ pass-through, deliberately: policy-gate step 8b
 * guarantees an R4 call with no verified grant only reaches execution via
 * live human approval — and the human, not the meter, is that path's
 * authorizer. The wrapper meters standing authority, never human consent.
 *
 * This is the ONLY sanctioned binding of a `SovereignWalletRail` payment
 * builder into the delegation manager (`check-ceiling-from-grant`): the
 * runtime must never hand the raw wallet method through.
 */
export function wrapP2pPaymentWithMeter(
  build: BuildP2pPayment,
  getActiveGrant: () => NonNullable<TurnContext["verifiedGrant"]> | null,
  meter: MoneyMeter,
  /**
   * Does the rail behind `build` refuse every spend right now
   * (`railSpendRefusedOf`)? Checked BEFORE the meter: the meter commits the
   * spend to the grant store and never refunds, so metering a payment the
   * rail is certain to refuse would burn the grant's ceiling with no money
   * moved. Absent ⇒ not checked here (the rail still throws).
   */
  isRailSpendRefused?: () => boolean,
): BuildP2pPayment {
  // `hooks` (#885) pass straight through: the caller records each signed
  // transaction before it is sent, metered or not.
  return async (request, hooks) => {
    if (isRailSpendRefused?.() === true) throw new RailSpendRefusedError();
    const grant = getActiveGrant();
    if (grant == null) return build(request, hooks);

    const totalOutflowMicro =
      request.amountMicro + request.feeAmountMicro + (request.executorFeeAmountMicro ?? 0);
    const verdict = await meter(grant, "p2p_payment", {
      amount_micro: totalOutflowMicro,
      counterparty: request.workerAddress,
    });
    if (!verdict.allowed) {
      throw new MoneyMeterDeniedError(verdict.denial ?? "denied");
    }
    return build(request, hooks);
  };
}

// ─── Registry-path money admission: phase 1 (prepare) ───────────────────

import type { GrantSpendCeiling, MoneyAction } from "@motebit/policy";
import { evaluateBlastRadius, freshGrantSpendState } from "@motebit/policy";
//
// Everything above is the COMMITTING meter, used by the late rail seam and
// `executeGrantedDelegation` exactly as before. The registry paths
// (`executeToolGated`, the AI loop) do not commit at decision time: a
// refuser that fires between a commit and the handler (the outbound hook
// after a tier rise, a model switch, an unregister) would refuse a call whose
// authority was already spent. They PREPARE here — every check the meter
// makes, plus a mandatory dry-run of the ceiling, consuming nothing — and
// the registry's money guard commits the returned ticket with the store's
// synchronous `tryConsumeSync`, as the last step before the handler
// (`money-capability.ts`). The commit re-reads and re-evaluates: the
// dry-run's state is never applied.

/** What phase 1 hands the guard: the facts the commit re-evaluates. Never a computed state. */
export interface MoneyTicket {
  readonly grant_id: string;
  readonly ceiling: GrantSpendCeiling;
  readonly action: MoneyAction;
  readonly nonce: number;
}

export type MoneyPrepareVerdict =
  { allowed: true; ticket: MoneyTicket } | { allowed: false; denial: string };

export type MoneyPrepare = (
  verifiedGrant: NonNullable<TurnContext["verifiedGrant"]>,
  toolName: string,
  args: Record<string, unknown>,
) => Promise<MoneyPrepareVerdict>;

/**
 * Phase 1 of registry-path money admission. Consumes nothing. Denies, with
 * the meter's vocabulary, every call the meter would deny now, and
 * `meter_not_atomic` when the store has no synchronous commit (an async-only
 * store cannot admit money on a registry path — never an async lock, never a
 * refund).
 */
export function createMoneyPrepare(
  store: GrantSpendStore,
  options?: {
    now?: () => number;
    logger?: { warn(message: string, context?: Record<string, unknown>): void };
  },
): MoneyPrepare {
  const now = options?.now ?? Date.now;
  let warnedVolatile = false;
  const decide = (
    verifiedGrant: Parameters<MoneyPrepare>[0],
    args: Record<string, unknown>,
  ): MoneyPrepareVerdict => {
    if (!warnedVolatile && options?.logger != null && (store as { volatile?: boolean }).volatile) {
      warnedVolatile = true;
      options.logger.warn("money_meter.volatile_spend_store", {
        detail:
          "grant lifetime ceiling is metered in-memory and re-arms on restart — inject the persistent SqliteGrantSpendStore (@motebit/persistence) for live money",
      });
    }
    let ceiling: ReturnType<typeof spendCeilingFromGrant>;
    try {
      ceiling = spendCeilingFromGrant(verifiedGrant);
    } catch (err) {
      if (err instanceof InvalidSpendCeilingError) return { allowed: false, denial: err.denial };
      throw err;
    }
    if (ceiling == null) return { allowed: false, denial: "ceiling_absent" };
    const action = extractMoneyAction(args);
    if (action == null) return { allowed: false, denial: "unmeterable_action" };
    const nonce = verifiedGrant.token_issued_at;
    if (typeof nonce !== "number") return { allowed: false, denial: "nonce_absent" };
    if (typeof store.tryConsumeSync !== "function") {
      return { allowed: false, denial: "meter_not_atomic" };
    }
    // The mandatory dry-run, against the store's current state. Read-only;
    // the commit re-reads and re-evaluates, so a change in between can only
    // refuse, never admit what this would deny.
    const at = now();
    const state =
      store.peek(verifiedGrant.grant_id) ?? freshGrantSpendState(verifiedGrant.grant_id, at);
    const dry = evaluateBlastRadius(ceiling, state, action, nonce, at);
    if (!dry.decision.allowed) {
      return { allowed: false, denial: dry.decision.denial ?? "denied" };
    }
    return {
      allowed: true,
      ticket: Object.freeze({ grant_id: verifiedGrant.grant_id, ceiling, action, nonce }),
    };
  };
  return (verifiedGrant, _toolName, args) => Promise.resolve(decide(verifiedGrant, args));
}
