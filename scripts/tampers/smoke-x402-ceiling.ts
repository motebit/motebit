/**
 * Tamper checks for "the smoke's buyer signs only what the smoke expects"
 * (`apps/cli/src/subcommands/smoke-x402-pay.ts`: the ceiling, the policy, the
 * extensions guard, the three failure classes; `smoke-x402.ts`: `smokeChain`,
 * `submitPaidTask`, `handleSmokeX402`). Design: smoke-x402 ceiling rev 2.2
 * §5 "Tampers". Each entry removes exactly one guard and names the test that
 * must go red.
 *
 *   wiring
 *   - `registerPolicy` dropped (test 2, 10527)
 *   - the extensions guard dropped (test 2, any non-empty extensions)
 *   the predicates
 *   - 1 and 2 dropped: the library refuses both first on 2.22, so only the
 *     pure test 8 can see them (defence in depth)
 *   - 3–7 dropped, each against a wiring refusal case of test 2
 *   - `<=` becomes `<` (test 1)
 *   - `maxAmountRequired ?? amount` read (test 2)
 *   - permit2 allowed (test 2)
 *   - the decimal-digit check dropped (test 2, "0x1")
 *   the ceiling
 *   - rounds down (test 5's floor-differs inputs)
 *   - rounds up (test 2's 10527 refusal; test 5's 10526n pin)
 *   the failure classes
 *   - every thrown error mapped to "Nothing was signed" (test 6)
 *   - a non-OK response with `signed` false reported as SIGNED (test 6, 401)
 *   - the after-hook never sets `signed` (test 6), and the missing-task_id
 *     branch not gated on it (test 6) — beyond the design's list
 *   - `classifyThrown` checks the library prefix before `signed` (the
 *     after-signature hook test) — cold-review gap 1
 *   the policy's inputs (cold-review gaps 2 and 3)
 *   - the policy's network hard-coded to Sepolia (test 1 on Base mainnet)
 *   - the window bound `<= 600` becomes `< 600` (the 600 s boundary)
 *   network and asset from one place
 *   - the pair swapped in `smokeChain` (7a)
 *   - `submitPaidTask` ignores its chain and hard-codes mainnet (7b)
 *   - `handleSmokeX402` passes `smokeChain(true)` unconditionally (7 argv)
 *
 * Not tamper-evidenced (stated in the design): the `Number.isInteger`
 * sub-check of predicate 7 — a fractional window already throws a BigInt
 * conversion error before any signing on 2.22.
 *
 *   node scripts/tampers/smoke-x402-ceiling.ts [--concurrency=N]
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEdit, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const CLI = "motebit";
const PAY = "apps/cli/src/subcommands/smoke-x402-pay.ts";
const SMOKE = "apps/cli/src/subcommands/smoke-x402.ts";
const T_PAY = "src/__tests__/smoke-x402-pay.test.ts";
const T_WIRING = "src/__tests__/smoke-x402-wiring.test.ts";
const T_HOOK = "src/__tests__/smoke-x402-pay-hook.test.ts";

// ── exact test names (describe path + title) ────────────────────────────────

const P = "smoke-x402 payment ceiling";
const T1 = `${P} test 1 — honest run signs one EIP-3009 TransferWithAuthorization for exactly 10526 and sends it`;
const T2 = (c: string): string => `${P} test 2 — refusals: the named error, zero signer calls ${c}`;
const T5_PIN = `${P} test 5 — ceiling equals 10526n and matches the relay formula`;
const T5_ROUND = `${P} test 5 — ceiling rounds half-up like the relay where floor and round differ`;
const T6 = (c: string): string => `${P} test 6 — after signing, and before it ${c}`;
const T8 = (c: string): string => `${P} test 8 — pure policy, predicates 1 and 2 ${c}`;
const W = "smoke-x402 network and asset wiring (design test 7)";

const edit = (file: string, from: string, to: string): TamperEdit => ({ file, from, to });

function pay(name: string, red: string, ...edits: TamperEdit[]): TamperEntry {
  return { name, edits, pkg: CLI, test: T_PAY, red };
}
function wiring(name: string, red: string, ...edits: TamperEdit[]): TamperEntry {
  return { name, edits, pkg: CLI, test: T_WIRING, red };
}

const ROUND_HALF_UP = "  return (2n * netMicro * 1_000_000n + denominator) / (2n * denominator);\n";

const TAMPERS: TamperEntry[] = [
  // ── wiring ──
  pay(
    "registerPolicy dropped",
    T2("amount 10527"),
    // The policy is built (its arguments still evaluate) but never registered.
    edit(PAY, "  client.registerPolicy(\n", "  ((_unregistered: unknown) => _unregistered)(\n"),
  ),
  pay(
    "the extensions guard dropped",
    T2("any non-empty extensions"),
    edit(
      PAY,
      "    if (reason !== null) return Promise.resolve({ abort: true as const, reason });\n",
      "",
    ),
  ),
  // ── the predicates ──
  pay(
    "predicate 1 (version) dropped",
    T8("predicate 1: a v1 requirement on eip155:84532 is filtered out"),
    edit(PAY, "  if (x402Version !== 2) return `x402Version ${String(x402Version)}, not 2`;\n", ""),
  ),
  pay(
    "predicate 2 (scheme) dropped",
    T8("predicate 2: the upto scheme on the right network and asset is filtered out"),
    edit(
      PAY,
      '  if (r.scheme !== "exact") return `scheme ${JSON.stringify(r.scheme)}, not "exact"`;\n',
      "",
    ),
  ),
  pay(
    "predicate 3 (network) dropped",
    T2("another eip155 chain id (eip155:1)"),
    edit(PAY, "  if (r.network !== expect.network) {\n", "  if (false as boolean) {\n"),
  ),
  pay(
    "predicate 4 (asset) dropped",
    T2("another asset (an arbitrary token)"),
    edit(
      PAY,
      '  if (typeof r.asset !== "string" || r.asset.toLowerCase() !== expect.asset.toLowerCase()) {\n',
      "  if (false as boolean) {\n",
    ),
  ),
  pay(
    "predicate 5 (transfer method) dropped",
    T2("assetTransferMethod permit2 without an extension"),
    edit(
      PAY,
      '  if (method !== undefined && method !== "eip3009") {\n',
      "  if (false as boolean) {\n",
    ),
  ),
  pay(
    "predicate 6 (amount) dropped",
    T2("amount 10527"),
    edit(
      PAY,
      '  if (typeof amount !== "string" || !/^[0-9]+$/.test(amount)) {\n',
      "  if (false as boolean) {\n",
    ),
    edit(
      PAY,
      "  if (!(BigInt(amount) <= expect.ceilingAtomic)) {\n",
      "  if (false as boolean) {\n",
    ),
  ),
  pay(
    "predicate 7 (window) dropped",
    T2('maxTimeoutSeconds "99999999" (a string)'),
    edit(PAY, '    typeof timeout !== "number" ||\n', ""),
    edit(PAY, "    !Number.isInteger(timeout) ||\n", ""),
    edit(
      PAY,
      "    !(timeout > 0 && timeout <= SMOKE_MAX_TIMEOUT_SECONDS)\n",
      "    (false as boolean)\n",
    ),
  ),
  pay(
    "`<=` becomes `<`",
    T1,
    edit(
      PAY,
      "  if (!(BigInt(amount) <= expect.ceilingAtomic)) {\n",
      "  if (!(BigInt(amount) < expect.ceilingAtomic)) {\n",
    ),
  ),
  pay(
    "maxAmountRequired ?? amount read",
    T2('v2 with amount "999999999" and maxAmountRequired "1"'),
    edit(
      PAY,
      "  const amount = r.amount;\n",
      "  const amount = r.maxAmountRequired ?? r.amount;\n",
    ),
  ),
  pay(
    "permit2 allowed",
    T2("assetTransferMethod permit2 without an extension"),
    edit(
      PAY,
      '  if (method !== undefined && method !== "eip3009") {\n',
      '  if (method !== undefined && method !== "eip3009" && method !== "permit2") {\n',
    ),
  ),
  pay(
    "the decimal-digit check dropped",
    T2("amount a non-digit string (0x1)"),
    edit(
      PAY,
      '  if (typeof amount !== "string" || !/^[0-9]+$/.test(amount)) {\n',
      '  if (typeof amount !== "string") {\n',
    ),
  ),
  // ── the ceiling ──
  pay(
    "the ceiling rounds down",
    T5_ROUND,
    edit(PAY, ROUND_HALF_UP, "  return (netMicro * 1_000_000n) / denominator;\n"),
  ),
  pay(
    "the ceiling rounds up (the 10527 refusal)",
    T2("amount 10527"),
    edit(
      PAY,
      ROUND_HALF_UP,
      "  return (netMicro * 1_000_000n + denominator - 1n) / denominator;\n",
    ),
  ),
  pay(
    "the ceiling rounds up (the 10526n pin)",
    T5_PIN,
    edit(
      PAY,
      ROUND_HALF_UP,
      "  return (netMicro * 1_000_000n + denominator - 1n) / denominator;\n",
    ),
  ),
  // ── the failure classes ──
  pay(
    'every thrown error mapped to "Nothing was signed"',
    T6("SIGNED: the paid POST throws"),
    edit(PAY, "  if (state.signed) return signedFailure(state, network, err);\n", ""),
    edit(
      PAY,
      "  if (message.startsWith(REFUSED_PREFIX)) return refusedFailure(",
      "  if (message.length >= 0) return refusedFailure(",
    ),
  ),
  pay(
    "a non-OK response with signed false reported as SIGNED",
    T6("TRANSPORT: a 401 on the first POST"),
    edit(
      PAY,
      "    const detail = `paid task POST failed (${String(res.status)}): ${text}`;\n    throw state.signed\n",
      "    const detail = `paid task POST failed (${String(res.status)}): ${text}`;\n    throw (true as boolean)\n",
    ),
  ),
  pay(
    "the after-hook never sets signed",
    T6("SIGNED: the paid POST throws"),
    edit(PAY, "    state.signed = true;\n", ""),
  ),
  pay(
    "the missing-task_id branch not gated on signed",
    T6("SIGNED: a 200 with no task_id"),
    edit(
      PAY,
      '    const detail = "paid task POST returned no task_id";\n    throw state.signed\n',
      '    const detail = "paid task POST returned no task_id";\n    throw (false as boolean)\n',
    ),
  ),
  {
    name: "classifyThrown checks the library prefix before signed",
    pkg: CLI,
    test: T_HOOK,
    red: "smoke-x402 failure class after a signature (classifyThrown order) a library-prefixed failure after signing is SIGNED, with payer, nonce and validBefore",
    edits: [
      edit(
        PAY,
        "  if (state.signed) return signedFailure(state, network, err);\n" +
          "  const message = errorMessage(err);\n" +
          "  if (message.startsWith(REFUSED_PREFIX)) return refusedFailure(state, network, message, err);\n",
        "  const message = errorMessage(err);\n" +
          "  if (message.startsWith(REFUSED_PREFIX)) return refusedFailure(state, network, message, err);\n" +
          "  if (state.signed) return signedFailure(state, network, err);\n",
      ),
    ],
  },
  // ── the policy's network, and the window's upper bound ──
  pay(
    "the policy's network hard-coded to Sepolia",
    `${P} test 1 — honest run on Base mainnet: one 10526 TransferWithAuthorization on eip155:8453 with mainnet USDC`,
    edit(
      PAY,
      "      { network: args.network, asset: args.asset, ceilingAtomic: SMOKE_CEILING_ATOMIC },\n",
      '      { network: "eip155:84532", asset: args.asset, ceilingAtomic: SMOKE_CEILING_ATOMIC },\n',
    ),
  ),
  pay(
    "the window bound `<= 600` becomes `< 600`",
    `${P} the 600 s window boundary maxTimeoutSeconds 600 is signed`,
    edit(
      PAY,
      "    !(timeout > 0 && timeout <= SMOKE_MAX_TIMEOUT_SECONDS)\n",
      "    !(timeout > 0 && timeout < SMOKE_MAX_TIMEOUT_SECONDS)\n",
    ),
  ),
  // ── network and asset from one place ──
  wiring(
    "the network/asset pair swapped in smokeChain",
    `${W} 7a smokeChain: false is Base Sepolia, true is Base mainnet`,
    edit(
      SMOKE,
      "    ? { network: NETWORK_IDS.mainnet, asset: USDC_CONTRACTS.mainnet,",
      "    ? { network: NETWORK_IDS.mainnet, asset: USDC_CONTRACTS.testnet,",
    ),
    edit(
      SMOKE,
      "    : { network: NETWORK_IDS.testnet, asset: USDC_CONTRACTS.testnet,",
      "    : { network: NETWORK_IDS.testnet, asset: USDC_CONTRACTS.mainnet,",
    ),
  ),
  wiring(
    "submitPaidTask ignores its chain and hard-codes mainnet",
    `${W} 7b submitPaidTask passes its chain's network and asset to paySmokeTask`,
    edit(SMOKE, "  const chain = args.chain;\n", "  const chain = smokeChain(true);\n"),
  ),
  wiring(
    "handleSmokeX402 passes smokeChain(true) unconditionally",
    `${W} 7 argv: handleSmokeX402 without --mainnet sends Sepolia values to paySmokeTask`,
    edit(SMOKE, "  const chain = smokeChain(useMainnet);\n", "  const chain = smokeChain(true);\n"),
  ),
];

void runTampers(TAMPERS, { root: ROOT });
