/**
 * Money primitives — interop law for integer-unit accounting.
 *
 * Every motebit implementation must agree on what "1 USD" means at the
 * wire boundary. The two reference precisions ship here as pure algebra:
 *
 *   - micro-units (×1,000,000) — the canonical ledger precision; matches
 *     USDC on-chain (6 decimals) exactly. `@motebit/virtual-accounts` is
 *     the reference ledger consumer.
 *   - cents (×100) — Stripe's API precision and the fiat-rail family.
 *
 * Internal code never does arithmetic on dollar-floats. Conversions
 * happen at the API boundary: `to{Cents,Micro}` on ingest, `from{Cents,Micro}`
 * on egress. A function whose parameter is named `dollars` or `usd` is an
 * API-boundary function; everything else speaks integer units.
 *
 * Drift gate: `scripts/check-money-boundary.ts` forbids inline copies of
 * the converter formula (`Math.round(amount * 100|1_000_000)`) in
 * money-touching packages. The formula is a primitive, not a snippet.
 */

/** 1 USD = 1,000,000 micro-units. USDC on-chain is 6 decimals. */
export const MICRO = 1_000_000;

/** 1 USD = 100 cents. Stripe and fiat rails use this precision. */
export const CENTS = 100;

/** API dollars (float) → integer micro-units. */
export function toMicro(dollars: number): number {
  return Math.round(dollars * MICRO);
}

/** Integer micro-units → API dollars (float). */
export function fromMicro(micro: number): number {
  return micro / MICRO;
}

/**
 * The smallest amount that moves value: 1 micro-unit (0.000001 USD). A money
 * movement (withdrawal, deposit credit, transfer, priced listing) of less is
 * not a movement — it is a rounding artifact or a programming error.
 */
export const MIN_POSITIVE_MICRO = 1;

/**
 * True when `micro` is a positive safe integer of micro-units — the only shape
 * a value-moving ledger amount may take. Rejects 0, negatives, fractions, NaN,
 * ±Infinity, values beyond `Number.MAX_SAFE_INTEGER` and non-numbers.
 */
export function isPositiveMicro(micro: unknown): micro is number {
  return typeof micro === "number" && Number.isSafeInteger(micro) && micro >= MIN_POSITIVE_MICRO;
}

/**
 * API-boundary parse of a client-supplied DOLLAR amount that must move value:
 * the `toMicro` conversion when it is a positive safe integer, else `null`.
 *
 * Validate the CONVERTED value, never the dollar value alone: `1e-7` USD is
 * `> 0` yet `toMicro(1e-7) === 0`, which is how a positive-dollar check let
 * $0 withdrawals into the ledger. Non-numbers and non-finite values return
 * `null`, so a route can pass the raw request field straight in.
 */
export function parsePositiveMicro(dollars: unknown): number | null {
  if (typeof dollars !== "number" || !Number.isFinite(dollars)) return null;
  const micro = toMicro(dollars);
  return isPositiveMicro(micro) ? micro : null;
}

/** The exact decimal-dollar grammar `parseDollarsToMicro` accepts. */
const DOLLARS_GRAMMAR = /^\d+(\.\d{1,6})?$/;

/**
 * API-boundary parse of an exact decimal-dollar STRING (a CLI flag, a form
 * field) to integer micro-units, or `null` when it is not one.
 *
 * Accepted: digits with an optional `.` and one to six fractional digits
 * (`"0"`, `"5"`, `"0.5"`, `"8940727984.451137"`). Refused (`null`): a sign, a
 * `$`, an exponent, whitespace, trailing text (`"5abc"`), more than six
 * decimals (refused, never rounded), and any amount above
 * `Number.MAX_SAFE_INTEGER` micro-units. `"0"` is accepted and is `0`.
 *
 * The conversion is exact and never passes through a float: the whole and
 * fractional digits are combined as `BigInt`s. `toMicro(parseFloat(s))` is off
 * by one micro on some amounts above about $1e9 (`"8940727984.451137"`), and
 * `parseFloat` reads `"5abc"` as 5 and `"$5"` as `NaN`.
 *
 * Contrasts, each a factor or a rule apart:
 *   - `parsePositiveMicro(dollars: unknown)` takes a dollar NUMBER (a float
 *     from a JSON body), converts it with `toMicro`, and refuses 0. This takes
 *     a STRING, converts it exactly, and accepts 0.
 *   - `parseMicroEnv` (`@motebit/molecule-runner`) parses a string that is
 *     ALREADY in micro-units, a factor of 10^6 apart from this one.
 *   - `parseUsdMicroEnv` (`services/relay/src/env.ts`) applies the same
 *     grammar but trims surrounding whitespace first; a future consumer of
 *     this parser, not migrated here.
 */
export function parseDollarsToMicro(dollars: string): number | null {
  if (!DOLLARS_GRAMMAR.test(dollars)) return null;
  const [whole = "0", frac = ""] = dollars.split(".");
  const micro = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
  if (micro > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(micro);
}

/** API dollars (float) → integer cents. */
export function toCents(dollars: number): number {
  return Math.round(dollars * CENTS);
}

/** Integer cents → API dollars (float). */
export function fromCents(cents: number): number {
  return cents / CENTS;
}

/**
 * P2P settlement fee leg, in micro-units. A paid direct delegation settles in
 * one atomic onchain transaction that splits into a worker leg
 * (`netCostMicro` — the listing unit_cost the worker earns net) and this fee
 * leg to the relay treasury. The fee is `gross - net` where
 * `gross = round(net / (1 - feeRate))`.
 *
 * This is interop law on the money path: the relay's settlement validator (the
 * `requiresP2pProof` submission check) and the delegator client that builds the
 * proof MUST compute the fee identically — a one-micro disagreement rejects the
 * proof (`TASK_P2P_FEE_AMOUNT_MISMATCH`). The formula therefore lives here as
 * the single canonical source, never inline at each site. Pure integer math
 * over a float `feeRate` ratio — no dollar arithmetic.
 *
 * @param netCostMicro worker net in micro-units (integer)
 * @param feeRate platform fee rate in [0, 1) — e.g. 0.05
 */
export function computeP2pFeeMicro(netCostMicro: number, feeRate: number): number {
  if (!(feeRate >= 0 && feeRate < 1)) {
    throw new Error(`feeRate must be in [0, 1), got ${feeRate}`);
  }
  return Math.round(netCostMicro / (1 - feeRate)) - netCostMicro;
}

/** A settlement's two recorded legs, rounded to whole micro-units. */
export interface SettlementSplitMicro {
  /** Worker net, in whole micro-units. */
  netMicro: number;
  /** Platform fee, in whole micro-units. */
  feeMicro: number;
}

/**
 * Round a settlement's (net, fee) pair to whole micro-units **without breaking
 * conservation**: the returned legs always sum to `round(net + fee)`.
 *
 * Rounding the two legs INDEPENDENTLY does not conserve. `settleOnReceipt`
 * returns a conserving but fractional pair (its `microRound` rounds to six
 * decimal places, which is a no-op on values already at micro precision), and
 * `Math.round` applied separately to each half breaks the sum whenever both
 * land on a .5 boundary — at `feeRate = 0.05` that is every gross ≡ 10 (mod
 * 20), i.e. exactly 5% of integer grosses, each recording one micro of fee the
 * relay never retained.
 *
 * That matters because the recorded pair is not display: `relay_settlements` is
 * the signed, dispute-grade history the business is built on, and the recorded
 * fee sum is the input to the treasury reconciler's `onchain >= recordedFeeSum`
 * invariant. A systematically over-stated fee drifts the reconciler against the
 * chain.
 *
 * The fee is the rounded leg and the net is the remainder — the same direction
 * as {@link computeP2pFeeMicro} and {@link computeFederatedFeeSplit}, so all
 * three fee computations (relay-custody, P2P, federated settlement — not the
 * settlement lanes of `docs/doctrine/settlement-rails.md`) agree on who absorbs the dust.
 *
 * @param netExact worker net, possibly fractional micro-units
 * @param feeExact platform fee, possibly fractional micro-units
 */
export function roundSettlementSplitMicro(
  netExact: number,
  feeExact: number,
): SettlementSplitMicro {
  const grossMicro = Math.round(netExact + feeExact);
  const feeMicro = Math.round(feeExact);
  return { netMicro: grossMicro - feeMicro, feeMicro };
}

/** The three legs of a cross-operator federated P2P settlement, in micro-units. */
export interface FederatedFeeSplit {
  /** Origin relay (A) fee leg — `round(budget · feeRate)`. */
  originFeeMicro: number;
  /** Executor relay (B) fee leg — `round((budget − originFee) · executorFeeRate)`. */
  executorFeeMicro: number;
  /** Worker net leg — the remainder. `budget − originFee − executorFee`. */
  workerNetMicro: number;
}

/**
 * Cross-operator federated P2P fee-from-budget split (spec `relay-federation-v1`
 * §7.1). Unlike single-operator P2P (fee on TOP of the worker's unit_cost), the
 * remote worker's listed `unit_cost` IS the budget: the origin relay (A) takes
 * `feeRate` of it, forwards the remainder, the executor relay (B) takes `feeRate`
 * of THAT, and the worker nets the rest. `$1.00 → A $0.05 / B $0.0475 / worker
 * $0.9025`. The three legs sum to the budget exactly (no float drift — integer
 * subtraction down the chain).
 *
 * Each relay applies ITS OWN rate (§7.1): `feeRate` is the origin's, and
 * `executorFeeRate` the executor's — each declared as `fee_rate` in that
 * relay's signed discovery metadata. It defaults to `feeRate`, the
 * equal-rates case.
 *
 * Interop law on the money path: the origin relay's forward-site validator
 * (`federatedP2pIntent`) and the delegator client that builds the 3-leg proof
 * MUST compute this identically, or the proof is rejected leg-by-leg. Hosted
 * here as the single canonical source consumed by both.
 *
 * @param budgetMicro the remote worker's listed unit_cost, in micro-units
 * @param feeRate origin relay's platform fee rate in [0, 1) — e.g. 0.05
 * @param executorFeeRate executor relay's platform fee rate in [0, 1); defaults to `feeRate`
 */
export function computeFederatedFeeSplit(
  budgetMicro: number,
  feeRate: number,
  executorFeeRate: number = feeRate,
): FederatedFeeSplit {
  if (!(feeRate >= 0 && feeRate < 1)) {
    throw new Error(`feeRate must be in [0, 1), got ${feeRate}`);
  }
  if (!(executorFeeRate >= 0 && executorFeeRate < 1)) {
    throw new Error(`executorFeeRate must be in [0, 1), got ${executorFeeRate}`);
  }
  const originFeeMicro = Math.round(budgetMicro * feeRate);
  const forwardedMicro = budgetMicro - originFeeMicro;
  const executorFeeMicro = Math.round(forwardedMicro * executorFeeRate);
  const workerNetMicro = forwardedMicro - executorFeeMicro;
  return { originFeeMicro, executorFeeMicro, workerNetMicro };
}
