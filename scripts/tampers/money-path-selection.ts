/**
 * Tamper checks for the money-path selection containments (design rev 6.1,
 * C0 + C1 + C2; founder decisions D2 major, D3 refuse, D4 one code, D5 pin,
 * D6 keep).
 *
 *   C0  one price: `exactPrice` (the exact-capability entry or nothing), the
 *       amount and fee binds, the `MAX_ACCEPTED_FEE_RATE` cap on every rate,
 *       the ceiling at all three priced exits of the resolver (validated
 *       there), the dry run threading `maxTotalMicro` into it, the
 *       pay-forward adapter's price, and the grant meter as the only
 *       reservation.
 *   C1  no paid hire by discovery order: the selector on every unpinned set,
 *       named refusals that never degrade to relay mode, a blocked pin
 *       refused at every door, and the transcript signing rule (mint iff the
 *       payment is committed, after the send, awaited, never failing the
 *       hire).
 *   C2  an exact paid tie at the top hires nobody, prices quantised first.
 *
 * Each entry removes or weakens one of these and must turn the named test
 * red. The ceiling-guard, per-leg and compare entries live in
 * `budget-ceiling.ts` (re-pointed at the resolver).
 *
 *   node scripts/tampers/money-path-selection.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEdit, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const RD = "packages/runtime/src/relay-delegation.ts";
const RT = "packages/runtime/src/motebit-runtime.ts";
const METER = "packages/runtime/src/money-meter.ts";
const ADAPTER = "packages/planner/src/sovereign-delegation-adapter.ts";
const DELEGATE = "apps/cli/src/subcommands/delegate.ts";

const PRICE_TEST = "src/__tests__/paid-hire-price.test.ts";
const SEL_TEST = "src/__tests__/paid-hire-selection.test.ts";
const DOORS_TEST = "src/__tests__/paid-hire-selection-doors.test.ts";
const RD_TEST = "src/__tests__/relay-delegation.test.ts";
const ABB_TEST = "src/__tests__/admission-before-broadcast.test.ts";
const BC_TEST = "src/__tests__/budget-ceiling.test.ts";
const EGBC_TEST = "src/__tests__/execute-granted-budget-ceiling.test.ts";
const PIC_TEST = "src/__tests__/paid-intent-concurrency.test.ts";
const PLANNER_TEST = "src/__tests__/sovereign-pay-forward-price.test.ts";
const CLI_TEST = "src/__tests__/delegate-sovereign-target.test.ts";

const PRICE = "C0 — the ranked price is the paid price";
const CAP = "C0 — the fee rate is capped at MAX_ACCEPTED_FEE_RATE";
const CEIL = "C0 — the ceiling sits inside the resolver, at every priced exit";
const SEL = "C1 — the selector chooses every unpinned paid hire";
const PIN = "C1 — a pin overrides the ranking, never the owner's block";
const NAMED = "C1 — named refusals never reach the relay /task (no relay-mode degrade)";
const F5 = "F5 — the transcript is minted iff the payment is committed, after the send";
const EGD = "C1 at executeGrantedDelegation — never a blocked worker";
const TAP = "C1 at the tap and the AI loop — the owner's selector, the owner's block";
const F5_EGD =
  "F5 at executeGrantedDelegation — no transcript for a hire that stopped before paying";
const C2 = "C2 — an exact paid tie hires nobody";
const DRY = "executeGrantedDelegation dry run — resolved legs under the per-call ceiling";
const LEGS = "resolveAndSubmitP2pDelegation — every resolved leg is checked under a set ceiling";
const ADAPT =
  "SovereignDelegationAdapter — pays the ranked price, in micro-units, plus a bound fee";
const CLI = "motebit delegate --sovereign names the worker it pays";

const entry =
  (pkg: string, test: string) =>
  (name: string, red: string, edits: TamperEdit[]): TamperEntry => ({
    name,
    pkg,
    test,
    red,
    edits,
  });
const price = entry("@motebit/runtime", PRICE_TEST);
const sel = entry("@motebit/runtime", SEL_TEST);
const doors = entry("@motebit/runtime", DOORS_TEST);
const rd = entry("@motebit/runtime", RD_TEST);
const abb = entry("@motebit/runtime", ABB_TEST);
const bc = entry("@motebit/runtime", BC_TEST);
const egbc = entry("@motebit/runtime", EGBC_TEST);
const pic = entry("@motebit/runtime", PIC_TEST);
const planner = entry("@motebit/planner", PLANNER_TEST);
const payforward = entry(
  "@motebit/runtime",
  "src/__tests__/sovereign-payforward-exactly-once.test.ts",
);
const PAYFWD =
  "runtime pay-forward — the fee leg is wired to the pinned relay's signed, capped rate";
const cli = entry("motebit", CLI_TEST);

/** `if (X) {` → `if ((false as boolean) && X) {` (the branch never runs). */
function off(file: string, condition: string): TamperEdit {
  return {
    file,
    from: condition,
    to: condition.replace(/^(\s*(?:\} else )?if \()/, "$1(false as boolean) && "),
  };
}

// --- C0: the price rule -------------------------------------------------

const EXACT_MISS = `  if (entry == null) return { kind: "unrankable" };
  const value = entry.unit_cost;`;
const EXACT_BAD = `  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {`;
const LISTING_ENTRY = `      const entry = exactPrice(data.pricing, capability);`;
const RECHECK_ENTRY = `    const priced = exactPrice(listed.pricing, params.capability);`;
const firstEntryAs = (expr: string, cap: string) =>
  `exactPrice(\n      Array.isArray(${expr}) && ${expr}.length > 0\n        ? [{ ...(${expr}[0] as object), capability: ${cap} }]\n        : ${expr},\n      ${cap},\n    )`;

// --- C0: binds, cap, ceiling placement -----------------------------------

const AMOUNT_BIND = "          if (amountMicro !== rankedMicro) {";
const FEE_BIND = "          if (feeMicro !== expectedFee) {";
const CAP_IF = "  if (feeRate > MAX_ACCEPTED_FEE_RATE) {";
const CEILING_THEN_BIND = `  if (params.maxTotalMicro != null) {
    const ceiling = checkResolvedPaymentAgainstCeiling(priced.paymentRequest, params.maxTotalMicro);
    if (!ceiling.ok) return fail("budget_exceeded", ceiling.message);
  }
  const bound = await bind();
  if (bound != null) return bound;`;
const BIND_THEN_CEILING = `  const bound = await bind();
  if (bound != null) return bound;
  if (params.maxTotalMicro != null) {
    const ceiling = checkResolvedPaymentAgainstCeiling(priced.paymentRequest, params.maxTotalMicro);
    if (!ceiling.ok) return fail("budget_exceeded", ceiling.message);
  }`;
const exitWithoutCeiling = (label: string): TamperEdit => ({
  file: RD,
  from: `    // EXIT ${label}: ceiling, then bind.\n    return pricedExit(\n      params,`,
  to: `    // EXIT ${label}: ceiling, then bind.\n    return pricedExit(\n      { ...params, maxTotalMicro: undefined },`,
});
const RESOLVER_VALIDATION = `  const ceilingRefusal = malformedCeiling(params.maxTotalMicro);
  if (ceilingRefusal != null) return ceilingRefusal;
`;
const DRY_THREAD = `          ...(maxTotalMicro != null ? { maxTotalMicro } : {}),
          logger: this._logger,
        });
        if (!resolved.ok) return { ok: false, code: resolved.error.code };`;
const RECHECK_CODE =
  '    fail("price_mismatch", `Pre-broadcast re-check: ${why} — nothing was sent.`);';

// --- C1 -------------------------------------------------------------------

const NULL_PICK =
  "      chosen = chosenId != null ? rankable.find((r) => r.a.motebit_id === chosenId) : undefined;";
const SELECTOR_BRANCH = "    } else if (params.selectWorker != null) {";
const SELECTOR_CATCH = `      } catch (err: unknown) {
        return fail(
          "worker_selection_required",
          \`The worker selector failed`;
const BLOCK_CATCH = `      blocked = await params.isWorkerBlocked(params.targetWorkerId);
    } catch (err: unknown) {
      return fail(`;
const FALLBACK_LIST = `      p2p.error.code !== "no_routing" &&`;
const ABSENT_BRANCH = `    if (verdict.status === "absent") {
      // Every transaction this hire signed is authoritatively dead: nothing
      // moved, and their entries stop locking.`;
const SEND = "    proof = await params.buildP2pPayment(request, hooks);";
const COMMIT = `  //        awaits it, and a mint failure never fails or alters the hire.
  await commitPayment(params);`;
const COMMIT_CATCH = `  } catch (err: unknown) {
    params.logger.warn("routing.transcript_mint_failed", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}`;
const LIVE_BLOCK_WIRE = `        isWorkerBlocked,
        // The hire's transcript`;
const DRY_BLOCK_WIRE = `          isWorkerBlocked,
          ...(ack === true ? { acknowledgeNoHistoryRisk: true } : {}),
          ...(maxTotalMicro != null ? { maxTotalMicro } : {}),`;
const SELECT_RUN_BLOCK_WIRE = `        : {}),
      ...(params.isWorkerBlocked != null ? { isWorkerBlocked: params.isWorkerBlocked } : {}),
      relayPublicKeyHex: params.relayPublicKey,`;
const TAP_BLOCK_WIRE =
  "        isWorkerBlocked: (workerId: string) => this.isWorkerBlockedInLedger(workerId),\n";
const LOOP_SELECTION_WIRE = `      workerSelectionFor: (capability: string) => this.workerSelection({ capability }),
      retrieveTaskResult`;
const TAP_SELECTION_WIRE = `        workerSelectionFor: (capability: string) => this.workerSelection({ capability }),
        isWorkerBlocked:`;
const CLI_BLOCK_WIRE = `      isWorkerBlocked: async (workerId: string) =>
        (await ledgerDb.agentTrustStore.getAgentTrust(motebitId, workerId))?.trust_level ===
        AgentTrustLevel.Blocked,
`;

// --- C2 -------------------------------------------------------------------

const TIE_COUNT = "        tied.length >= 2 &&\n";
const TIE_PRICE =
  "        tied.some((t) => (rankable.find((r) => r.motebit_id === t.motebit_id)?.unitCost ?? 0) > 0)";
const TIE_TOP = "      const tied = topScoreTie(ranking);";
const QUANTISE = "unitCost: fromMicro(toMicro(c.unitCost))";

const TAMPERS: TamperEntry[] = [
  // ── C0: one price ─────────────────────────────────────────────────────
  price(
    "exactPrice falls back to pricing[0] (p1)",
    `${PRICE} p1: a worker with no exact entry is never ranked on another capability's price (no 50-dollar surprise)`,
    [
      {
        file: RD,
        from: EXACT_MISS,
        to: "  const value = (entry ?? (pricing as Array<{ unit_cost?: unknown }>)[0])?.unit_cost;",
      },
    ],
  ),
  price(
    "exactPrice classes 'abc' as free",
    `${PRICE} an 'abc'-priced candidate beside a priced one is not in the set: the priced one is hired (no selector needed)`,
    [
      {
        file: RD,
        from: EXACT_BAD,
        to: '  if (typeof value !== "number") return { kind: "free" };\n  if (!Number.isFinite(value) || value < 0) {',
      },
    ],
  ),
  price(
    "the pricing[0] fallback restored at the listing read only",
    `${PRICE} the listing lacks the exact entry ⇒ price_mismatch (never its first entry)`,
    [
      {
        file: RD,
        from: LISTING_ENTRY,
        to: `      const entry = ${firstEntryAs("data.pricing", "capability")};`,
      },
    ],
  ),
  price(
    "the pricing[0] fallback restored at the re-discovery only",
    `${PRICE} re-check: a federated worker re-discovered without its exact entry ⇒ price_mismatch, nothing built`,
    [
      {
        file: RD,
        from: RECHECK_ENTRY,
        to: `    const priced = ${firstEntryAs("listed.pricing", "params.capability")};`,
      },
    ],
  ),
  price(
    "delete the amount bind",
    `${PRICE} an inflated pre-flight amount (not the ranked price) ⇒ price_mismatch, nothing built`,
    [off(RD, AMOUNT_BIND)],
  ),
  price(
    "delete the fee equality",
    `${PRICE} an inflated pre-flight fee (not the formula at the signed rate) ⇒ price_mismatch, nothing built`,
    [off(RD, FEE_BIND)],
  ),
  price(
    "delete the fee-rate cap",
    `${CAP} a signed origin rate of 0.98 ⇒ relay_fee_rate_above_cap, no build call`,
    [off(RD, CAP_IF)],
  ),
  price(
    "the cap's > becomes >= (refuses the 0.05 boundary)",
    `${CAP} boundary: a rate of exactly 0.05 passes`,
    [{ file: RD, from: CAP_IF, to: "  if (feeRate >= MAX_ACCEPTED_FEE_RATE) {" }],
  ),
  price(
    "cap only the origin rate",
    `${CAP} a federated executor rate of 0.06 is refused (the cap is per rate, both hops)`,
    [
      {
        file: RD,
        from: CAP_IF,
        to: "  if (args.expectedRelayId == null && feeRate > MAX_ACCEPTED_FEE_RATE) {",
      },
    ],
  ),
  bc(
    "order the bind before the ceiling",
    `${LEGS} a pre-flight of worker 5000000 / fee -4000000 under a 1000000 ceiling ⇒ budget_exceeded (a sum-only check passes it)`,
    [{ file: RD, from: CEILING_THEN_BIND, to: BIND_THEN_CEILING }],
  ),
  price(
    "order the bind before the ceiling (fast path, inflated leg)",
    `${CEIL} fast path: an over-ceiling inflated leg ⇒ budget_exceeded, not price_mismatch`,
    [{ file: RD, from: CEILING_THEN_BIND, to: BIND_THEN_CEILING }],
  ),
  abb(
    "re-map a changed price at the re-check to p2p_ineligible",
    "M3 — invariant: broadcasts == 0 whenever admission was not secured (b, narrowed) federated worker repriced before broadcast ⇒ nothing broadcast (M3a)",
    [
      {
        file: RD,
        from: RECHECK_CODE,
        to: RECHECK_CODE.replace('"price_mismatch"', '"p2p_ineligible"'),
      },
    ],
  ),
  price(
    "the ceiling on the fast path only (listing exit unchecked)",
    `${CEIL} listing path: a $2 listing under a 1,000,000 ceiling ⇒ budget_exceeded`,
    [exitWithoutCeiling("2 of 3 (listing path)")],
  ),
  price(
    "the ceiling on the fast path only (federated exit unchecked)",
    `${CEIL} federated path: a $2 budget under a 1,000,000 ceiling ⇒ budget_exceeded, no build call`,
    [exitWithoutCeiling("3 of 3 (federated)")],
  ),
  price(
    "drop the in-resolver ceiling validation (NaN)",
    `${CEIL} resolver: maxTotalMicro NaN ⇒ budget_exceeded before any request`,
    [{ file: RD, from: RESOLVER_VALIDATION, to: "" }],
  ),
  price(
    "drop the in-resolver ceiling validation (Infinity)",
    `${CEIL} resolver: maxTotalMicro Infinity ⇒ budget_exceeded before any request`,
    [{ file: RD, from: RESOLVER_VALIDATION, to: "" }],
  ),
  egbc(
    "drop maxTotalMicro from the dry run's resolver call (listing)",
    `${DRY} a $2 listing under a 1000000 ceiling ⇒ code budget_exceeded, from the resolver (the ceiling is threaded into it)`,
    [
      {
        file: RT,
        from: DRY_THREAD,
        to: DRY_THREAD.replace(
          "          ...(maxTotalMicro != null ? { maxTotalMicro } : {}),\n",
          "",
        ),
      },
    ],
  ),
  egbc(
    "drop maxTotalMicro from the dry run's resolver call (inflated leg)",
    `${DRY} a pre-flight of worker 5000000 / fee -4000000 under a 1000000 ceiling ⇒ code budget_exceeded`,
    [
      {
        file: RT,
        from: DRY_THREAD,
        to: DRY_THREAD.replace(
          "          ...(maxTotalMicro != null ? { maxTotalMicro } : {}),\n",
          "",
        ),
      },
    ],
  ),
  planner(
    "the adapter pays the dollar price as micro (no toMicro)",
    `${ADAPT} a $2 per-task price is paid as 2,000,000 micro (dollars converted, never read as micro)`,
    [
      {
        file: ADAPTER,
        from: "    const workerMicro = toMicro(chosen.price.unitCost);",
        to: "    const workerMicro = chosen.price.unitCost;",
      },
    ],
  ),
  planner(
    "the adapter ranks a per-call price (any entry, not per task)",
    `${ADAPT} a worker priced only per call is unrankable: nothing is paid (no default price)`,
    [
      {
        file: ADAPTER,
        from: '.find((p) => p != null && p.capability === capability && p.per === "task");',
        to: ".find((p) => p != null && p.capability === capability);",
      },
    ],
  ),
  pic(
    "bypass the grant meter in the builder wrapper",
    "the grant meter is the only reservation (F1) two concurrent grant-authorized hires, each under the window ceiling but over it together: exactly one broadcasts, the other is money_meter_denied cumulative_exceeded",
    [
      {
        file: METER,
        from: "    if (grant == null) return build(request, hooks);",
        to: "    if (grant == null || (true as boolean)) return build(request, hooks);",
      },
    ],
  ),

  // ── C1: the selector, the block, the named refusals ───────────────────
  rd(
    "restore the first-admissible fallback on a null selector",
    "resolveAndSubmitP2pDelegation unpinned + selector returns null → worker_selection_required; never the first admissible, nothing paid",
    [{ file: RD, from: NULL_PICK, to: NULL_PICK.replace(": undefined;", ": rankable[0];") }],
  ),
  sel(
    "restore discovery order with no selector",
    `${SEL} no selector with two candidates (one priced) ⇒ worker_selection_required; never discovery order`,
    [off(RD, '    } else if (rankable.some((r) => r.price.kind === "priced")) {')],
  ),
  doors(
    "skip the selector on a single candidate (dry run)",
    `${EGD} dry run: a single blocked candidate ⇒ worker_selection_required, nothing built`,
    [
      {
        file: RD,
        from: SELECTOR_BRANCH,
        to: "    } else if (params.selectWorker != null && rankable.length > 1) {",
      },
    ],
  ),
  doors(
    "skip the selector on a single candidate (live)",
    `${EGD} live: a single blocked candidate ⇒ worker_selection_required, nothing built`,
    [
      {
        file: RD,
        from: SELECTOR_BRANCH,
        to: "    } else if (params.selectWorker != null && rankable.length > 1) {",
      },
    ],
  ),
  sel(
    "drop the try around the selector",
    `${SEL} the selector throws ⇒ worker_selection_required (never network_unreachable)`,
    [
      {
        file: RD,
        from: SELECTOR_CATCH,
        to: SELECTOR_CATCH.replace(
          "        return fail(",
          "        if (true as boolean) throw err;\n        return fail(",
        ),
      },
    ],
  ),
  sel(
    "drop the blocked check for a pin",
    `${PIN} a blocked pin ⇒ worker_blocked, before any network read`,
    [off(RD, "  if (params.targetWorkerId != null && params.isWorkerBlocked != null) {")],
  ),
  sel(
    "treat a throwing block check as unblocked",
    `${PIN} the block check throws ⇒ worker_selection_required, before any network read`,
    [
      {
        file: RD,
        from: BLOCK_CATCH,
        to: BLOCK_CATCH.replace(
          "      return fail(",
          "      blocked = false;\n      if ((false as boolean)) return fail(",
        ),
      },
    ],
  ),
  sel(
    "add worker_selection_required to the relay-mode fallback list",
    `${NAMED} worker_selection_required (the selector hires nobody) ⇒ surfaced; no /task, no degrade`,
    [
      {
        file: RD,
        from: FALLBACK_LIST,
        to: `${FALLBACK_LIST}\n      p2p.error.code !== "worker_selection_required" &&`,
      },
    ],
  ),

  // ── Review round 1 (F1, M1, M3, M4) ───────────────────────────────────
  sel(
    "accept a discovery set that lists one worker twice",
    "C1 — one entry per worker, or no hire a discovery set listing one worker twice ⇒ worker_selection_required, before the selector runs",
    [off(RD, "    if (duplicateId != null) {")],
  ),
  planner(
    "the pay-forward adapter accepts a discovery set that lists one worker twice",
    `${ADAPT} a discovery set listing one worker twice is refused before the selector runs: nothing is paid`,
    [off(ADAPTER, "    if (duplicateId != null) {")],
  ),
  sel(
    "add relay_fee_rate_above_cap to the relay-mode fallback list",
    `${NAMED} relay_fee_rate_above_cap ⇒ surfaced; no /task, no degrade`,
    [
      {
        file: RD,
        from: FALLBACK_LIST,
        to: `${FALLBACK_LIST}\n      p2p.error.code !== "relay_fee_rate_above_cap" &&`,
      },
    ],
  ),
  doors(
    "mint the dry-run quote's transcript before the meter verdict",
    `${F5_EGD} a ranked dry-run quote the grant meter denies leaves no transcript`,
    [
      {
        file: RT,
        from: '        if (!verdict.allowed) return { ok: false, code: verdict.denial ?? "money_meter_denied" };',
        to: '        await mintCommitted();\n        if (!verdict.allowed) return { ok: false, code: verdict.denial ?? "money_meter_denied" };',
      },
    ],
  ),
  payforward(
    "the pay-forward fee leg ignores the signed-rate refusal",
    `${PAYFWD} a signed rate above the cap refuses before any money moves`,
    [
      {
        file: RT,
        from: "        if (!rate.ok) throw new Error(rate.error.message);\n        return { treasuryAddress: base58Encode(hexToBytes(pinned)), feeRate: rate.feeRate };",
        to: "        return {\n          treasuryAddress: base58Encode(hexToBytes(pinned)),\n          feeRate: rate.ok ? rate.feeRate : 0,\n        };",
      },
    ],
  ),
  payforward(
    "the pay-forward fee leg pays a treasury not derived from the pinned key",
    `${PAYFWD} at the signed rate, the fee leg pays the PINNED key's treasury the protocol fee`,
    [
      {
        file: RT,
        from: "base58Encode(hexToBytes(pinned))",
        to: '"TreasuryFromAFetchedValue111111111111111111"',
      },
    ],
  ),

  // ── C1: the transcript signing rule (F5) ──────────────────────────────
  doors(
    "mint the transcript at selection",
    `${F5_EGD} a ranked live hire refused by the ceiling (before the builder) leaves no transcript`,
    [
      {
        file: RT,
        from: "        opts.onBasis?.(basis);",
        to: "        opts.onBasis?.(basis);\n        await this.mintRoutingTranscript(basis);",
      },
    ],
  ),
  sel(
    "mint on an absent confirm verdict",
    `${F5} a builder throw whose confirm verdict is ABSENT ⇒ not minted (nothing moved)`,
    [{ file: RD, from: ABSENT_BRANCH, to: `${ABSENT_BRANCH}\n      await commitPayment(params);` }],
  ),
  sel(
    "await the mint before the send",
    `${F5} the builder returned (a rail without broadcast hooks) ⇒ minted once, AFTER the send`,
    [{ file: RD, from: SEND, to: `    await commitPayment(params);\n${SEND}` }],
  ),
  sel(
    "do not await the mint before returning the result",
    `${F5} the result waits for the mint (it is awaited before the hire returns)`,
    [
      {
        file: RD,
        from: COMMIT,
        to: COMMIT.replace("  await commitPayment", "  void commitPayment"),
      },
    ],
  ),
  sel(
    "let a mint error throw",
    `${F5} a mint failure never fails or alters the hire; it is logged`,
    [{ file: RD, from: COMMIT_CATCH, to: "  } catch (err: unknown) {\n    throw err;\n  }\n}" }],
  ),

  // ── C1: wiring at the doors ───────────────────────────────────────────
  doors(
    "isWorkerBlocked not passed at executeGrantedDelegation (live)",
    `${EGD} live: a pin to a blocked worker ⇒ worker_blocked, before any request`,
    [{ file: RT, from: LIVE_BLOCK_WIRE, to: "        // The hire's transcript" }],
  ),
  doors(
    "isWorkerBlocked not passed at executeGrantedDelegation (dry run)",
    `${EGD} dry run: a pin to a blocked worker ⇒ worker_blocked, before any request`,
    [
      {
        file: RT,
        from: DRY_BLOCK_WIRE,
        to: DRY_BLOCK_WIRE.replace("          isWorkerBlocked,\n", ""),
      },
    ],
  ),
  sel(
    "isWorkerBlocked not passed at selectAndRunDelegation",
    `${NAMED} worker_blocked on a pinned tap ⇒ surfaced; no /task`,
    [
      {
        file: RD,
        from: SELECT_RUN_BLOCK_WIRE,
        to: "        : {}),\n      relayPublicKeyHex: params.relayPublicKey,",
      },
    ],
  ),
  doors(
    "isWorkerBlocked not wired to the tap",
    `${TAP} tap: a pin to a blocked worker ⇒ invoke_error worker_blocked, nothing built`,
    [{ file: RT, from: TAP_BLOCK_WIRE, to: "" }],
  ),
  cli(
    "isWorkerBlocked not passed at the CLI",
    `${CLI} an unblocked --target reaches the payer pinned, with the owner's block check wired`,
    [{ file: DELEGATE, from: CLI_BLOCK_WIRE, to: "" }],
  ),
  cli(
    "the CLI pays a discovered worker without --target",
    `${CLI} without --target: exits 1 before the auth headers and the passphrase prompt; nothing sent`,
    [
      off(DELEGATE, '    if (config.target == null || config.target === "") {'),
      {
        file: DELEGATE,
        from: "getAgentTrust(motebitId, config.target);",
        to: 'getAgentTrust(motebitId, config.target ?? "");',
      },
    ],
  ),
  cli(
    "the CLI pays a blocked --target",
    `${CLI} a blocked --target: exits 1 before the auth headers and the passphrase prompt; nothing sent`,
    [off(DELEGATE, "    if (trust?.trust_level === AgentTrustLevel.Blocked) {")],
  ),
  doors(
    "selectWorker not passed at the AI loop",
    `${TAP} AI loop: the selector skips the blocked worker — the unblocked one is paid`,
    [{ file: RT, from: LOOP_SELECTION_WIRE, to: "      retrieveTaskResult" }],
  ),
  doors(
    "selectWorker not passed at the tap",
    `${TAP} tap (unpinned): the selector skips the blocked worker — the unblocked one is paid`,
    [{ file: RT, from: TAP_SELECTION_WIRE, to: "        isWorkerBlocked:" }],
  ),

  // ── C2: exact paid ties ───────────────────────────────────────────────
  doors(
    "disable the tie predicate",
    `${C2} a $2 cold tie (including an all-zero id) ⇒ worker_selection_required; no transcript`,
    [{ file: RT, from: TIE_COUNT, to: "        (false as boolean) &&\n" }],
  ),
  doors(
    "restrict the tie predicate to candidates with no history",
    `${C2} a 5/0 historied tie ⇒ worker_selection_required`,
    [
      {
        file: RT,
        from: TIE_COUNT,
        to: `${TIE_COUNT}        tied.every((t) => rankable.find((r) => r.motebit_id === t.motebit_id)?.trustRecord == null) &&\n`,
      },
    ],
  ),
  doors(
    "fire the predicate on any tie, not only the top",
    `${C2} control: a tie BELOW the top refuses nothing — the clear winner is hired`,
    [
      {
        file: RT,
        from: TIE_TOP,
        to: "      const tied = ranking.filter((r) => ranking.filter((o) => o.score === r.score).length >= 2);",
      },
    ],
  ),
  doors(
    "drop the price clause (an all-free tie refuses)",
    `${TAP} K3: a free tie at a seedless door (tap) is not worker_selection_required`,
    [{ file: RT, from: TIE_PRICE, to: "        (true as boolean)" }],
  ),
  doors(
    "move quantisation out of the selector",
    `${C2} prices are quantised before the tie check: 1.9999999 vs 2 is a tie ⇒ refused`,
    [{ file: RT, from: QUANTISE, to: "unitCost: c.unitCost" }],
  ),
  doors(
    "run the tie predicate after the selection log",
    `${C2} a refused tie is refused before any freeze or log: no routing.worker_selected`,
    [
      {
        file: RT,
        from: TIE_TOP,
        to: `      if (winner != null) this._logger.warn("routing.worker_selected", { selected: winner.motebit_id });\n${TIE_TOP}`,
      },
    ],
  ),
];

void runTampers(TAMPERS, { root: ROOT });
