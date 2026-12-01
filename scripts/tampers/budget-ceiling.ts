/**
 * Tamper checks for "a present but malformed spend ceiling never means 'no
 * ceiling'" (design: budget-ceiling-nan, rev 2.3 §4).
 *
 * Sites (re-pointed by the money-path selection containments, rev 6.1: the
 * ceiling now sits INSIDE the resolver):
 *   - `malformedCeiling` (packages/runtime/src/relay-delegation.ts), the one
 *     predicate `resolveAndSubmitP2pDelegation` step 0 and the resolver
 *     (`resolveP2pPaymentRequest` step 0) both apply: a present
 *     `maxTotalMicro` that is not a non-negative safe integer refuses before
 *     any request.
 *   - `checkResolvedPaymentAgainstCeiling` (same file), run by the resolver
 *     at every priced exit (`pricedExit`) before the price binds — shared by
 *     the live path and the granted dry-run quote, which passes
 *     `maxTotalMicro` into the resolver (motebit-runtime.ts): every resolved
 *     leg a non-negative safe integer, then `total > ceiling` refuses.
 *   - `motebit delegate --sovereign --budget` (apps/cli/src/subcommands/delegate.ts):
 *     parsed with `parseDollarsToMicro` before any key use.
 *   - `parseDollarsToMicro` (packages/protocol/src/money.ts): exact BigInt
 *     conversion, no float.
 *
 * Each entry removes or weakens one of these and must turn the named test red.
 *
 *   node scripts/tampers/budget-ceiling.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const RELAY_DELEGATION = "packages/runtime/src/relay-delegation.ts";
const RUNTIME = "packages/runtime/src/motebit-runtime.ts";
const DELEGATE = "apps/cli/src/subcommands/delegate.ts";
const MONEY = "packages/protocol/src/money.ts";

const LIVE_TEST = "src/__tests__/budget-ceiling.test.ts";
const DRY_TEST = "src/__tests__/execute-granted-budget-ceiling.test.ts";
const CLI_TEST = "src/__tests__/delegate-sovereign-budget.test.ts";
const PROTOCOL_TEST = "src/__tests__/parse-dollars-to-micro.test.ts";

const GUARD_D = "resolveAndSubmitP2pDelegation — a malformed ceiling refuses before any request";
const guardRed = (label: string) =>
  `${GUARD_D} maxTotalMicro ${label} ⇒ budget_exceeded; no fetch, no token, no ledger read, no build`;
const LEGS_D = "resolveAndSubmitP2pDelegation — every resolved leg is checked under a set ceiling";
const BOUND_D = "resolveAndSubmitP2pDelegation — the ceiling compare at the exact boundary";
const DRY_D = "executeGrantedDelegation dry run — resolved legs under the per-call ceiling";
const CLI_D = "motebit delegate --sovereign --budget";
const cliRefusal = (bad: string) =>
  `${CLI_D} --budget ${JSON.stringify(bad)} exits 1 before any key use; nothing unlocked or sent`;

const RED = {
  liveNegativeLeg: `${LEGS_D} a pre-flight of worker 5000000 / fee -4000000 under a 1000000 ceiling ⇒ budget_exceeded (a sum-only check passes it)`,
  liveFractionalLeg: `${LEGS_D} a pre-flight of worker 1500000.5 / fee 0 under a 2000000 ceiling ⇒ budget_exceeded (a fractional leg)`,
  dryListing: `${DRY_D} a $2 listing under a 1000000 ceiling ⇒ code budget_exceeded, from the resolver (the ceiling is threaded into it)`,
  dryNegativeLeg: `${DRY_D} a pre-flight of worker 5000000 / fee -4000000 under a 1000000 ceiling ⇒ code budget_exceeded`,
  dryFractionalLeg: `${DRY_D} a pre-flight of worker 1500000.5 / fee 0 under a 2000000 ceiling ⇒ code budget_exceeded`,
  totalEqualsCeiling: `${BOUND_D} total == ceiling ⇒ proceeds to buildP2pPayment (the ceiling is inclusive)`,
  ceilingBelowTotal: `${BOUND_D} ceiling == total - 1 ⇒ budget_exceeded; nothing built or recorded`,
  ceilingZero: `${BOUND_D} ceiling 0 ⇒ refuses a paid resolution; nothing built or recorded`,
  wiring: `${CLI_D} --budget 0.5 reaches resolveAndSubmitP2pDelegation as maxTotalMicro 500000`,
  exact:
    "parseDollarsToMicro converts exactly, with no float rounding (off by one micro through toMicro(parseFloat))",
};

// --- the fixed text each entry edits -------------------------------------

const GUARD_IF =
  "  if (maxTotalMicro != null && !(Number.isSafeInteger(maxTotalMicro) && maxTotalMicro >= 0)) {";
const GUARD_PREDICATE = "!(Number.isSafeInteger(maxTotalMicro) && maxTotalMicro >= 0)";

const LEG_LOOP = `  for (const [name, micro] of legs) {
    if (!(Number.isSafeInteger(micro) && micro >= 0)) {
      return {
        ok: false,
        message: \`The relay resolved a \${name} leg of \${String(micro)} micro, which is not a non-negative whole number of micro-units, under the budget ceiling \${maxTotalMicro} micro — nothing was broadcast.\`,
      };
    }
  }
`;
const LEG_PREDICATE = "if (!(Number.isSafeInteger(micro) && micro >= 0)) {";

const COMPARE_IF = "  if (totalMicro > maxTotalMicro) {";
const COMPARE_BLOCK = `  if (totalMicro > maxTotalMicro) {
    return {
      ok: false,
      message: \`Resolved payment total \${totalMicro} micro (worker + fees) exceeds the budget ceiling \${maxTotalMicro} micro — nothing was broadcast.\`,
    };
  }
`;

// The dry run's ceiling is the resolver's, reached only through this spread.
const DRY_THREAD = `          ...(maxTotalMicro != null ? { maxTotalMicro } : {}),
          logger: this._logger,
        });
        if (!resolved.ok) return { ok: false, code: resolved.error.code };`;

const CLI_PARSE = `    const { parseDollarsToMicro } = await import("@motebit/protocol");
    const parsed = parseDollarsToMicro(config.budget);`;
const CLI_BLOCK = `  let budgetMicro: number | undefined;
  if (config.sovereign && config.budget != null) {
    const { parseDollarsToMicro } = await import("@motebit/protocol");
    const parsed = parseDollarsToMicro(config.budget);
    if (parsed == null) {
      console.error(
        \`--budget \${JSON.stringify(config.budget)} is not a dollar amount (digits with up to 6 decimals, e.g. 0.50; no sign, $, exponent or spaces). Nothing was unlocked or sent.\`,
      );
      process.exit(1);
    }
    budgetMicro = parsed;
  }
`;
const CLI_AFTER_AUTH = `  const capability = config.capability ?? "web_search";\n`;
const CLI_SPREAD = "      ...(budgetMicro != null ? { maxTotalMicro: budgetMicro } : {}),\n";

const BIGINT = `  const micro = BigInt(whole) * 1_000_000n + BigInt(frac.padEnd(6, "0"));
  if (micro > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(micro);`;

// --- entries --------------------------------------------------------------

const live = (name: string, red: string, edits: TamperEntry["edits"]): TamperEntry => ({
  name,
  pkg: "@motebit/runtime",
  test: LIVE_TEST,
  red,
  edits,
});
const dry = (name: string, red: string, edits: TamperEntry["edits"]): TamperEntry => ({
  name,
  pkg: "@motebit/runtime",
  test: DRY_TEST,
  red,
  edits,
});
const cli = (name: string, red: string, edits: TamperEntry["edits"]): TamperEntry => ({
  name,
  pkg: "motebit",
  test: CLI_TEST,
  red,
  edits,
});

const removeGuard = [
  {
    file: RELAY_DELEGATION,
    from: GUARD_IF,
    to: "  if ((false as boolean) && maxTotalMicro != null) {",
  },
];
const dropLegs = [{ file: RELAY_DELEGATION, from: LEG_LOOP, to: "" }];
const legsNonNegativeOnly = [
  { file: RELAY_DELEGATION, from: LEG_PREDICATE, to: "if (!(micro >= 0)) {" },
];
const legsFiniteNonNegative = [
  {
    file: RELAY_DELEGATION,
    from: LEG_PREDICATE,
    to: "if (!(Number.isFinite(micro) && micro >= 0)) {",
  },
];
const removeCompare = [{ file: RELAY_DELEGATION, from: COMPARE_BLOCK, to: "" }];
const dropDryThread = [
  {
    file: RUNTIME,
    from: DRY_THREAD,
    to: DRY_THREAD.replace("          ...(maxTotalMicro != null ? { maxTotalMicro } : {}),\n", ""),
  },
];

const TAMPERS: TamperEntry[] = [
  // Runtime step 0: the ceiling itself.
  live("remove the runtime ceiling guard (NaN)", guardRed("NaN"), removeGuard),
  live("remove the runtime ceiling guard (Infinity)", guardRed("Infinity"), removeGuard),
  live("weaken the runtime guard to Number.isFinite", guardRed("1.5"), [
    {
      file: RELAY_DELEGATION,
      from: GUARD_PREDICATE,
      to: "!(Number.isFinite(maxTotalMicro) && maxTotalMicro >= 0)",
    },
  ]),
  live("drop >= 0 from the runtime guard", guardRed("-1"), [
    {
      file: RELAY_DELEGATION,
      from: GUARD_PREDICATE,
      to: "!Number.isSafeInteger(maxTotalMicro)",
    },
  ]),

  // CLI: parse before any key use.
  cli("revert the CLI to toMicro(parseFloat) ($5)", cliRefusal("$5"), [
    {
      file: DELEGATE,
      from: CLI_PARSE,
      to: `    const { toMicro } = await import("@motebit/protocol");
    const parsed = toMicro(parseFloat(config.budget));`,
    },
  ]),
  cli("revert the CLI to toMicro(parseFloat) (5abc)", cliRefusal("5abc"), [
    {
      file: DELEGATE,
      from: CLI_PARSE,
      to: `    const { toMicro } = await import("@motebit/protocol");
    const parsed = toMicro(parseFloat(config.budget));`,
    },
  ]),
  cli("move the CLI check after getRelayAuthHeaders", cliRefusal("abc"), [
    { file: DELEGATE, from: CLI_BLOCK, to: "" },
    { file: DELEGATE, from: CLI_AFTER_AUTH, to: CLI_BLOCK + CLI_AFTER_AUTH },
  ]),
  cli("drop the maxTotalMicro spread at the call site", RED.wiring, [
    { file: DELEGATE, from: CLI_SPREAD, to: "" },
  ]),

  // Protocol: exact conversion.
  {
    name: "replace the BigInt conversion with toMicro(parseFloat(s))",
    pkg: "@motebit/protocol",
    test: PROTOCOL_TEST,
    red: RED.exact,
    edits: [
      {
        file: MONEY,
        from: BIGINT,
        to: `  const micro = toMicro(parseFloat(dollars));
  if (micro > Number.MAX_SAFE_INTEGER) return null;
  return micro;`,
      },
    ],
  },

  // Resolved legs (shared helper: each weakening reaches live 3b and the dry run).
  live("drop the per-leg check (keep the > compare), live", RED.liveNegativeLeg, dropLegs),
  dry("drop the per-leg check (keep the > compare), dry run", RED.dryNegativeLeg, dropLegs),
  live("weaken the per-leg predicate to x >= 0, live", RED.liveFractionalLeg, legsNonNegativeOnly),
  dry("weaken the per-leg predicate to x >= 0, dry run", RED.dryFractionalLeg, legsNonNegativeOnly),
  live(
    "weaken the per-leg predicate to isFinite && >= 0, live",
    RED.liveFractionalLeg,
    legsFiniteNonNegative,
  ),
  dry(
    "weaken the per-leg predicate to isFinite && >= 0, dry run",
    RED.dryFractionalLeg,
    legsFiniteNonNegative,
  ),

  // The compare.
  live("weaken the compare > to >=", RED.totalEqualsCeiling, [
    { file: RELAY_DELEGATION, from: COMPARE_IF, to: "  if (totalMicro >= maxTotalMicro) {" },
  ]),
  live("remove the compare (ceiling = total - 1)", RED.ceilingBelowTotal, removeCompare),
  live("remove the compare (ceiling 0)", RED.ceilingZero, removeCompare),

  // The dry-run quote no longer threads its ceiling into the resolver (it
  // has no compare of its own since the move).
  dry(
    "drop maxTotalMicro from the dry run's resolver call (listing)",
    RED.dryListing,
    dropDryThread,
  ),
  dry(
    "drop maxTotalMicro from the dry run's resolver call (negative leg)",
    RED.dryNegativeLeg,
    dropDryThread,
  ),
];

void runTampers(TAMPERS, { root: ROOT });
