/**
 * `motebit smoke ...` — operator-runnable end-to-end probes.
 *
 * The smoke family validates load-bearing infrastructure end-to-end on
 * a live relay, complementing the static drift gates (`pnpm check`)
 * and the read-only `motebit doctor` probes. Where `doctor` answers
 * "is this configured correctly?", smoke answers "did the full loop
 * actually run?".
 *
 * Today: one subcommand, `motebit smoke reconciliation`. Two future
 * siblings are anchored in doctrine but not yet implemented:
 *
 *   - `motebit smoke x402` — paid task settlement on Base mainnet (the
 *     buyer-and-worker companion that gives `smoke reconciliation`
 *     something to observe).
 *   - `motebit smoke deposit` — agent-wallet deposit observation
 *     (would mirror reconciliation against the per-agent path).
 *
 * Sibling-but-distinct primitives — canonical doctrine in
 * `packages/treasury-reconciliation/CLAUDE.md` Rule 1.
 */

import type { CliConfig } from "../args.js";
import {
  ALL_OPERATOR_TOKEN_SOURCES,
  bearerHeaders,
  operatorTokenFor,
  smokeTokenRequiredMessage,
} from "../relay-operator-token.js";
import { fetchRelayJson, getRelayUrl } from "./_helpers.js";
import { sanitizeRelayText } from "@motebit/sync-engine";
import {
  TREASURY_STALE_THRESHOLD_MS,
  judgeTreasuryChain,
  overallTreasuryVerdict,
  readTreasuryOverview,
  treasuryVerdictFails,
  type ChainJudgement,
  type TreasuryVerdict,
} from "../treasury-reconciliation-overview.js";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Stale threshold = 2× the loop's default 15-min cadence, generous enough
 * to absorb a single missed tick without flagging a healthy loop. The same
 * value drives the `motebit doctor` probe — both surfaces share this
 * contract so an operator's mental model is "if the loop missed >2 ticks,
 * something is wrong." Changing this number means updating both places +
 * the doctrine in `docs/doctrine/treasury-custody.md` § Phase 1 step 7.
 */
export const SMOKE_STALE_THRESHOLD_MS = TREASURY_STALE_THRESHOLD_MS;

// ---------------------------------------------------------------------------
// Public entry point — branched dispatch
// ---------------------------------------------------------------------------

export async function handleSmokeReconciliation(config: CliConfig): Promise<void> {
  const relayUrl = getRelayUrl(config);

  // The admin endpoint is gated by master token. The probe accepts the
  // operator token from the flag and both variables, in that order — the
  // same precedence chain as `getRelayAuthHeaders` in `_helpers.ts` — and
  // only when it is bound to this relay (`relay-operator-token.ts`). Signed
  // device tokens (the "no master token" fallback there) deliberately don't
  // apply: this is an operator-side probe against the operator's own relay,
  // not an agent-side action.
  const operator = operatorTokenFor(relayUrl, ALL_OPERATOR_TOKEN_SOURCES, config);
  if (operator === undefined) {
    console.error(smokeTokenRequiredMessage(relayUrl, ALL_OPERATOR_TOKEN_SOURCES, config));
    process.exit(1);
  }

  const result = await fetchRelayJson(
    `${operator.relayUrl}/api/v1/admin/treasury-reconciliation`,
    bearerHeaders(operator),
  );
  if (!result.ok) {
    console.error(`Error: relay probe failed: ${sanitizeRelayText(result.error)}`);
    process.exit(1);
  }

  // Read through the shared reader (#973): the relay answers `chains[]`,
  // one entry per reconciled chain. This subcommand also runs against
  // third-party operators' relays which may lag versions, so a shape
  // mismatch is surfaced honestly rather than swallowed into a cast.
  const overview = readTreasuryOverview(result.data);
  if (!overview.ok) {
    console.error(
      `Error: response shape unrecognized (${overview.problem}) — relay may be older than the multi-chain reconciliation surface (chains[]).`,
    );
    process.exit(1);
  }

  // ── Branched assertions ────────────────────────────────────────────
  //
  // Each chain is judged on its own (judgeTreasuryChain: loop_disabled /
  // no_cycles_yet / stale / drift / healthy, in that order); the relay's
  // verdict is the worst verdict of a chain whose loop is enabled, else
  // loop_disabled. Tests in __tests__/smoke.test.ts pin every branch.
  const now = Date.now();
  const judgements = overview.chains.map((c) => judgeTreasuryChain(c, now));
  const verdict = overallTreasuryVerdict(judgements);
  printReceipt({ verdict, relay: relayUrl, chains: judgements });
  if (treasuryVerdictFails(verdict)) process.exit(1);
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

interface SmokeReceipt {
  /** The relay's verdict across chains — one of the five branched outcomes. */
  verdict: TreasuryVerdict;
  relay: string;
  chains: readonly ChainJudgement[];
}

/**
 * Canonical operator-facing output. Stable lines so CI / cron jobs
 * can grep for `verdict=` if they want a single line of state: it appears
 * exactly once, the relay's overall verdict. Each chain's own verdict is
 * keyed `chain_status=` so a grep for `verdict=healthy` never matches a
 * chain line. Chain ids and addresses are relay text: sanitized, and a
 * value holding whitespace, `=` or a quote is not printed at all (it reads
 * `(malformed)`), so relay text can never forge a key such as `verdict=`.
 */
function relayValue(text: string): string {
  const clean = sanitizeRelayText(text);
  if (clean === "") return "(none)";
  return /[\s="']/.test(clean) ? "(malformed)" : clean;
}

function printReceipt(r: SmokeReceipt): void {
  console.log(`motebit smoke reconciliation`);
  console.log(`  verdict=${r.verdict}`);
  console.log(`  relay=${r.relay}`);
  if (r.chains.length === 0) {
    console.log(`  chain=(none)`);
    console.log(`  the relay reports no reconciled chain`);
    return;
  }
  for (const c of r.chains) {
    const chain = relayValue(c.chain);
    const treasury = c.treasury != null ? relayValue(c.treasury) : "(none)";
    console.log(`  chain=${chain} chain_status=${c.verdict} treasury=${treasury}`);
    console.log(`    ${c.detail}`);
  }
}
