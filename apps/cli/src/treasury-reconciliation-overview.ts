/**
 * The CLI's one reader of `GET /api/v1/admin/treasury-reconciliation` (#973),
 * shared by `motebit doctor` and `motebit smoke reconciliation`.
 *
 * The relay answers `{ chains: [...], records: [...] }` — one entry per
 * CAIP-2 chain it reconciles (the EVM x402 fee treasury, plus each Solana
 * chain with a live loop or historical rows), each with its own
 * `loop_enabled` and `stats` (`services/relay/src/index.ts`, the route;
 * `getTreasuryReconciliationStats` in `services/relay/src/treasury-reconciliation.ts`).
 * Both CLI readers used to expect a single top-level `stats`/`loop_enabled`/
 * `chain`, a shape the relay stopped serving before #954: smoke refused
 * every current relay as "older", and doctor threw reading `stats` of
 * undefined and reported "probe failed".
 *
 * `__tests__/treasury-reconciliation-overview-973.test.ts` pins the fixture
 * this reader is tested against to the relay route's source.
 */

import { sanitizeRelayText } from "@motebit/sync-engine";

/** 2× the loop's default 15-minute cadence: one missed tick is not stale. */
export const TREASURY_STALE_THRESHOLD_MS = 30 * 60_000;

/** What a relay value that fails its strict format prints as. */
export const MALFORMED = "(malformed)";

/** A micro-unit amount as the relay serializes it: an optionally negative integer. */
const MICRO_AMOUNT = /^-?\d+$/;

/**
 * A relay-supplied token (chain id, address) as one printable token: escape
 * codes stripped (`sanitizeRelayText`), and a value holding whitespace, `=`
 * or a quote refused as `(malformed)`, so relay text can never forge a
 * `key=value` of its own on a smoke or doctor line. Empty reads `(none)`.
 */
export function printableRelayToken(text: string): string {
  const clean = sanitizeRelayText(text);
  if (clean === "") return "(none)";
  return /[\s="']/.test(clean) ? MALFORMED : clean;
}

export interface TreasuryChainStats {
  total_runs: number;
  inconsistent_runs_24h: number;
  last_run_at: number | null;
  /** The relay's integer string, or `MALFORMED` when it sent anything else. */
  current_drift_micro: string | null;
  current_consistent: boolean | null;
}

export interface TreasuryChainOverview {
  chain: string;
  treasury_address: string | null;
  loop_enabled: boolean;
  stats: TreasuryChainStats;
}

export type TreasuryOverviewRead =
  { ok: true; chains: TreasuryChainOverview[] } | { ok: false; problem: string };

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Read the relay's answer; `problem` names the first field that is wrong. */
export function readTreasuryOverview(body: unknown): TreasuryOverviewRead {
  const bad = (problem: string): TreasuryOverviewRead => ({ ok: false, problem });
  if (!isObj(body)) return bad("not a JSON object");
  if (!Array.isArray(body.chains)) return bad("chains missing or not an array");
  const chains: TreasuryChainOverview[] = [];
  for (const [i, c] of body.chains.entries()) {
    if (!isObj(c)) return bad(`chains[${i}] is not an object`);
    if (typeof c.chain !== "string") return bad(`chains[${i}].chain missing or not a string`);
    if (typeof c.loop_enabled !== "boolean")
      return bad(`chains[${i}].loop_enabled missing or not a boolean`);
    const s = c.stats;
    if (!isObj(s)) return bad(`chains[${i}].stats missing or not an object`);
    if (s.last_run_at !== null && !isNum(s.last_run_at))
      return bad(`chains[${i}].stats.last_run_at is not a number or null`);
    if (!isNum(s.total_runs)) return bad(`chains[${i}].stats.total_runs missing or not a number`);
    if (s.current_consistent !== null && typeof s.current_consistent !== "boolean")
      return bad(`chains[${i}].stats.current_consistent is not a boolean or null`);
    chains.push({
      chain: c.chain,
      treasury_address: typeof c.treasury_address === "string" ? c.treasury_address : null,
      loop_enabled: c.loop_enabled,
      stats: {
        total_runs: s.total_runs,
        inconsistent_runs_24h: isNum(s.inconsistent_runs_24h) ? s.inconsistent_runs_24h : 0,
        last_run_at: s.last_run_at,
        // Printed into the verdict detail: only an integer string is
        // relay data; anything else is never echoed (review: a relay
        // string could forge a `verdict=` line or carry escape codes).
        current_drift_micro:
          s.current_drift_micro === null || s.current_drift_micro === undefined
            ? null
            : typeof s.current_drift_micro === "string" && MICRO_AMOUNT.test(s.current_drift_micro)
              ? s.current_drift_micro
              : MALFORMED,
        current_consistent: s.current_consistent,
      },
    });
  }
  return { ok: true, chains };
}

export type TreasuryVerdict = "loop_disabled" | "no_cycles_yet" | "stale" | "drift" | "healthy";

export interface ChainJudgement {
  chain: string;
  treasury: string | null;
  verdict: TreasuryVerdict;
  detail: string;
}

/** One chain's verdict, in the order the smoke test documents. */
export function judgeTreasuryChain(c: TreasuryChainOverview, now: number): ChainJudgement {
  const j = (verdict: TreasuryVerdict, detail: string): ChainJudgement => ({
    chain: c.chain,
    treasury: c.treasury_address,
    verdict,
    detail,
  });
  if (!c.loop_enabled) {
    return j(
      "loop_disabled",
      c.chain.startsWith("solana:")
        ? "loop disabled — SOLANA_RPC_URL unset, or this chain is not the one the RPC serves"
        : "loop disabled — testnet mode (X402_TESTNET=true) or X402_PAY_TO_ADDRESS unset on the target relay",
    );
  }
  const s = c.stats;
  if (s.last_run_at == null) {
    return j(
      "no_cycles_yet",
      "loop enabled but no reconciliation cycles have run yet — relay was recently deployed; rerun after the configured interval (default 15 min)",
    );
  }
  const ageMs = now - s.last_run_at;
  const ageMin = Math.round(ageMs / 60_000);
  if (ageMs > TREASURY_STALE_THRESHOLD_MS) {
    return j(
      "stale",
      `loop stale — last run ${ageMin}m ago (expected within 30m); check relay logs for treasury-reconciliation.cycle_uncaught`,
    );
  }
  if (s.current_consistent === false) {
    return j(
      "drift",
      `negative drift on last cycle — current_drift_micro=${s.current_drift_micro ?? "?"}, ${s.inconsistent_runs_24h} inconsistent run(s) in last 24h. Manual sweeps cause known false positives; investigate via GET /api/v1/admin/treasury-reconciliation`,
    );
  }
  return j(
    "healthy",
    `loop healthy — last run ${ageMin}m ago, ${s.total_runs} run(s) total, current_drift_micro=${s.current_drift_micro ?? "0"}`,
  );
}

const SEVERITY: Record<TreasuryVerdict, number> = {
  loop_disabled: 0,
  healthy: 1,
  no_cycles_yet: 2,
  drift: 3,
  stale: 4,
};

/**
 * The relay's verdict across chains: the worst verdict of any chain whose
 * loop is enabled, else `loop_disabled` (no chain reconciles). A disabled
 * chain beside an enabled one is not a failure.
 */
export function overallTreasuryVerdict(judgements: readonly ChainJudgement[]): TreasuryVerdict {
  let worst: TreasuryVerdict = "loop_disabled";
  for (const j of judgements) if (SEVERITY[j.verdict] > SEVERITY[worst]) worst = j.verdict;
  return worst;
}

/** stale and drift fail the probe; every other verdict is a pass. */
export function treasuryVerdictFails(v: TreasuryVerdict): boolean {
  return v === "stale" || v === "drift";
}
