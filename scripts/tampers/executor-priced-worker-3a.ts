/**
 * #923 PR 3a tamper checks — the money core (design rev 7.1 §5.2, every
 * mutant tagged PR 3a, plus M62 on cell 43 and the PR 3a pins beside the
 * cells: the Phase 3 free filter, the boot alarm and the drain gate).
 *
 * Sites:
 *   - `submissionTerms` (services/relay/src/tasks.ts): the one reading —
 *     M1 (a) ignored, M2 self-path priced, M52 (a) before the routing row,
 *     M41 unknown id as identity. Red: cells 2, 3, 4, 8, 28.
 *   - the x402 gate (tasks.ts): M34 the gate re-prices the path agent.
 *     Red: cell 25.
 *   - `free-for.ts`: M43 / M44 the ceiling rule dropped, local / federated;
 *     M61 (b) null peer pricing read as free. Red: cells 30, 42 and the
 *     `peerFreeFor` unit test.
 *   - `buildCandidateProfiles` / `listingMembershipSql` (task-routing.ts):
 *     M3 the Phase 1 local filter dropped, M29 the limit before the filter,
 *     M46 any listing row; M61 (a) `?? []` restored at discovery.
 *     Red: cells 1, 19, 32, 42.
 *   - Phase 1 / Phase 3 in the submit handler (tasks.ts): M7 the routing
 *     request not marked free-only (a priced worker gets the forward and its
 *     dispatch token), M35 first cap only, M4 the federated filter dropped,
 *     M5 the Phase 3 filter dropped, M45 Phase 3 on caps[0]. Red: cells 1,
 *     6, 26, 31 and the Phase 3 pin.
 *   - `routingRequestAdmissible` (routing-request.ts) and its refusal: M8
 *     admit when unmeetable, M9 refuse after COMMIT, M10 409, M42 no P2P
 *     line, M47 the no-caps check runs, M48 (the 3a direction) the
 *     exemption removed; and the active-peer rule (founder decision
 *     2026-12-19, superseding Q14): (i) the check inverted, (ii) the
 *     no-active-peers branch admits, a suspended peer counted as active.
 *     Red: cells 9, 33, 34 and the active-peer pins.
 *   - the two readers of a peer's `pricing` (tasks.ts): M64 (a) / (b) the
 *     optional chaining dropped. Red: cell 42 (a), (b).
 *   - `getListingUnitCost` (tasks.ts): M62 throws on a malformed listing.
 *     Red: cell 43 (the regression lock that orders PR 5 before PR 6).
 *   - the boot alarm (index.ts) and the drain gate
 *     (services/relay/scripts/straddle-drain.sh, .github/workflows/deploy-sync.yml).
 *
 *   node scripts/tampers/executor-priced-worker-3a.ts
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const PKG = "@motebit/relay";
const TASKS = "services/relay/src/tasks.ts";
const ROUTING = "services/relay/src/task-routing.ts";
const FREE_FOR = "services/relay/src/free-for.ts";
const ADMISSIBLE = "services/relay/src/routing-request.ts";
const INDEX = "services/relay/src/index.ts";
const DRAIN = "services/relay/scripts/straddle-drain.sh";
const WORKFLOW = ".github/workflows/deploy-sync.yml";

const CELLS = "src/__tests__/executor-is-priced-worker.test.ts";
const PINS = "src/__tests__/executor-priced-worker-3a.test.ts";
const DRAIN_TEST = "scripts/__tests__/deploy-sync-straddle-drain.test.ts";

const FREE = "#923 PR 3a: a free routing request never reaches a priced worker";
const TERMS = "#923 PR 3a: one reading of the submission (submissionTerms)";
const REFUSE = "#923 PR 3a: refusals before admission";
const LABEL = "#923 PR 3a/3b: unknown id and label planner";
const FALLBACK = "#923 PR 5 / PR 6: settleSubAnswer's listing fallback";

const CELL = {
  c1: `${FREE} [cell 1][3a] A0: free D is used; priced C gets no forward and no token`,
  c6: `${FREE} [cell 6][3a] unpinned federated: a priced remote candidate is filtered out; the free local worker takes it`,
  c19: `${FREE} [cell 19][3a] 25 priced listings, then one free: 201 and routed to the free worker, never 402 and never a priced one`,
  c26: `${FREE} [cell 26][3a] multi-cap: a worker free for the first cap but priced for the second is not free`,
  c30local: `${FREE} [cell 30][3a] ceiling rule, local: a cap a priced worker lists but does not price is priced at its ceiling`,
  c30fed: `${FREE} [cell 30][3a] ceiling rule, federated: a remote whose pricing omits the cap but prices another is not free`,
  c31: `${FREE} [cell 31][3a] Phase 3 requires every capability, not only the first`,
  c32: `${FREE} [cell 32][3a] the free filter reads the latest listing row only`,
  c33: `${FREE} [cell 33][3a] no caps: the check is skipped and the task routes as on main (Phase 2 to the path agent)`,
  c20: `${FREE} [cell 20][3a] a registered agent with caps and NO listing is eligible at price 0 (the PR 7 gap, as main prices it): 201, no false 402`,
  c8: `${TERMS} [cell 8][3a] submissionTerms truth table: existing pin, self-path, (a) for B and C, free operator shape`,
  c2: `${TERMS} [cell 2][3a] A1: a self-path submission on its own priced listing is priced 0 and takes no hold`,
  c3: `${TERMS} [cell 3][3a] B is pinned to P; C is refused at answer and settlement`,
  c4: `${TERMS} [cell 4][3a] C (x402): a label's x402-paid submission is pinned to the pricing agent`,
  c25: `${TERMS} [cell 25][3a] x402 gate: a routing request on a priced self-lister is never charged`,
  c9: `${REFUSE} [cell 9][3a] unmeetable, not exempt: 402 TASK_P2P_PROOF_REQUIRED before admission through both runtime adapters, P2P remedy first`,
  c34: `${REFUSE} [cell 34][3a, 3b] exemption (3a): a self-lister with only priced others is admitted at 0 and runs on itself`,
  c42: `${REFUSE} [cell 42][3a] federated unknown pricing (null, and no pricing key) is not free: never forwarded; with an active peer the request is admitted at 0, holding nothing (founder decision 2026-12-19 supersedes Q14)`,
  c42a: `${REFUSE} [cell 42 (a)][3a] a federated P2P submission to a remote with null pricing: 400 before admission, never a 500`,
  c42b: `${REFUSE} [cell 42 (b)][3a] a PINNED non-P2P remote with null pricing forwards as main does, with no forward error swallowed`,
  c28: `${LABEL} [cell 28][3a, 3b] an unknown-id submitter counts as a label (3a): a routing request, never pinned; with only priced C, 402 and C never runs it`,
  c43: `${FALLBACK} [cell 43][lock from PR 1; guards PR 6] settleSubAnswer on a malformed listing: settles the parent, throws nothing, locks nothing, moves no money`,
};
const ACTIVE = "#923 PR 3a: the active-peer rule (admission)";
const MULTI = "#923 PR 3a: multi-capability, free for the first cap but priced for the second";
const STUB = "#923 PR 3a: stub peers on the wire (the active-peer rule)";
const PIN = {
  noPeers402: `${ACTIVE} (a) no active peers, only a priced local worker: 402 TASK_P2P_PROOF_REQUIRED before admission`,
  stubNoWorker: `${STUB} (b) one active peer offering no worker, only a priced local worker: 201 at price 0, no hold, priced C untouched, nothing forwarded`,
  stubSuspended: `${STUB} (e) a SUSPENDED-only peer counts as no active peers: 402 before admission`,
  stubPending: `${STUB} (e') a PENDING-only peer (peering not confirmed) counts as no active peers: 402 before admission`,
  peerFreeForNull:
    "#923 PR 3a: localFreeFor reads getListingUnitCost's rules peerFreeFor: null, absent and unreadable pricing are not free; [] is",
  multiPhase3: `${MULTI} Phase 3: a registered worker priced for CAP2 is never handed a [CAP, CAP2] routing request by the MCP fallback`,
  multiFederated: `${MULTI} Phase 1 federated: a remote priced for CAP2 is never forwarded a [CAP, CAP2] routing request`,
  multiAdmission: `${MULTI} admission: with only a worker priced for CAP2, a [CAP, CAP2] routing request is refused 402 before admission`,
  phase1Limit:
    "#923 PR 3a: Phase 1 applies its limit after the free filter 25 priced listings, then a free socket-only worker: Phase 1 finds it and hands it the task",
  phase3:
    "#923 PR 3a: Phase 3 runs a routing request only on a free worker with the only free worker unreachable, a priced registered worker is never handed the task by the MCP fallback",
  bootAlarm:
    "#923 PR 3a: the boot alarm a relay booting over unpinned priced entries names exactly the census's ids",
};
const D = "straddle-drain.sh (behaviour, fake flyctl)";
const SHAPE = "deploy-sync.yml: the #923 drain step (shape)";

/** One cell, one edit set; runs only that cell (the cells are independent). */
const cell = (
  name: string,
  red: string,
  edits: TamperEntry["edits"],
  test = CELLS,
): TamperEntry => ({ name, edits, pkg: PKG, test, red, only: true });

const TAMPERS: TamperEntry[] = [
  // ── One reading: submissionTerms ────────────────────────────────────────
  cell("M1: (a) ignored — a priced operator shape becomes a routing request (B)", CELL.c3, [
    { file: TASKS, from: "  if (price.grossMicro > 0) return pinned(pathAgentId);\n", to: "" },
  ]),
  cell("M1: (a) ignored — a priced label's x402 submission is not pinned (C)", CELL.c4, [
    { file: TASKS, from: "  if (price.grossMicro > 0) return pinned(pathAgentId);\n", to: "" },
  ]),
  cell("M2: self-path priced on its own listing (the routing row dropped)", CELL.c2, [
    {
      file: TASKS,
      from: "  if (submitter != null && submitter === pathAgentId) return routing(submitter);\n",
      to: "",
    },
  ]),
  cell("M52: (a) applied before the self-path routing row", CELL.c8, [
    {
      file: TASKS,
      from: "  if (submitter != null && submitter === pathAgentId) return routing(submitter);\n",
      to: "  if (price.grossMicro > 0) return pinned(pathAgentId);\n  if (submitter != null && submitter === pathAgentId) return routing(submitter);\n",
    },
  ]),
  cell("M41: an unknown id treated as an identity", CELL.c28, [
    {
      file: TASKS,
      from: "submitter != null && (submitter === caller || isKnownIdentity(moteDb.db, submitter));",
      to: "submitter != null && (submitter === caller || true);",
    },
  ]),
  cell("M34: the x402 gate quotes the path agent, not the one reading", CELL.c25, [
    {
      file: TASKS,
      from: "      const { price } = terms;\n",
      to: "      const price = priceSubmission(moteDb, agentId, false, parsed as { required_capabilities?: unknown }, platformFeeRate);\n",
    },
  ]),

  // ── freeFor ─────────────────────────────────────────────────────────────
  cell("M43: the ceiling rule dropped, local (an unlisted cap reads 0)", CELL.c30local, [
    {
      file: FREE_FOR,
      from: "    return caps.every((cap) => capabilityPrice(listing, cap) === 0);\n",
      to: "    return caps.every((cap) => (listing.find((p) => p.capability === cap)?.unit_cost ?? 0) === 0);\n",
    },
  ]),
  cell("M44: the ceiling rule dropped, federated", CELL.c30fed, [
    {
      file: FREE_FOR,
      from: "    return caps.every((cap) => capabilityPrice(pricing, cap) === 0);\n",
      to: "    return caps.every((cap) => (pricing.find((p) => p.capability === cap)?.unit_cost ?? 0) === 0);\n",
    },
  ]),
  cell("M61 (a): discovery restores `pricing ?? []` (unknown read as unpriced)", CELL.c42, [
    {
      file: ROUTING,
      from: "                pricing: agent.pricing ?? null,\n",
      to: "                pricing: agent.pricing ?? [],\n",
    },
  ]),
  // Measured after the founder decision of 2026-12-19: against cell 42 this
  // mutant is GREEN. Admission no longer reads peer pricing, and Phase 1's
  // ranker is handed a null-priced remote with no listing (`rankerView`),
  // which it does not select, so cell 42 cannot see the filter alone. The
  // reading itself is pinned by `peerFreeFor`'s own unit test.
  cell(
    "M61 (b): the federated filter treats null pricing as free",
    PIN.peerFreeForNull,
    [
      {
        file: FREE_FOR,
        from: "  if (pricing == null || !Array.isArray(pricing)) return false;\n",
        to: "  if (pricing == null) return true;\n  if (!Array.isArray(pricing)) return false;\n",
      },
    ],
    PINS,
  ),

  // ── Phase 1 local / federated, Phase 3 ──────────────────────────────────
  cell("M3: the Phase 1 local free filter dropped", CELL.c1, [
    {
      file: ROUTING,
      from: "        .filter((row) => !opts.freeOnly || localFreeFor(row.pricing as string | null, caps))\n",
      to: "        .filter(() => true)\n",
    },
  ]),
  cell(
    "M7: the routing request is not marked free-only at Phase 1 (forward and token to priced C)",
    CELL.c1,
    [
      {
        file: TASKS,
        from: "          { requiredCaps, freeOnly: terms.routingRequest },\n",
        to: "          { requiredCaps, freeOnly: false },\n",
      },
    ],
  ),
  cell("M35: Phase 1 membership and price on the first cap only", CELL.c26, [
    {
      file: TASKS,
      from: "          { requiredCaps, freeOnly: terms.routingRequest },\n",
      to: "          { requiredCaps: [requiredCaps[0]!], freeOnly: terms.routingRequest },\n",
    },
  ]),
  // Measured: against cell 19 alone this mutant is GREEN, because the free
  // worker there has an MCP endpoint and the (free-filtered) Phase 3 fallback
  // reaches it. The pin's free worker is socket-only, so only Phase 1 can.
  cell(
    "M29: the limit applied before the free filter",
    PIN.phase1Limit,
    [
      {
        file: ROUTING,
        from: "      listingRows = members\n        .filter(",
        to: "      listingRows = members\n        .slice(0, limit)\n        .filter(",
      },
    ],
    PINS,
  ),
  cell("M46: any listing row, not the latest", CELL.c32, [
    {
      file: ROUTING,
      from: "           WHERE l.listing_id = (SELECT l2.listing_id FROM relay_service_listings l2 WHERE l2.motebit_id = l.motebit_id ORDER BY l2.updated_at DESC LIMIT 1)\n",
      to: "           WHERE 1 = 1\n",
    },
  ]),
  cell("M4: the Phase 1 federated free filter dropped", CELL.c6, [
    {
      file: TASKS,
      from: "          federatedCandidates = terms.routingRequest\n",
      to: "          federatedCandidates = (false as boolean)\n",
    },
  ]),
  // The same mutant against federation-e2e's PHASE 3 test, whose expectation
  // the founder decision of 2026-12-19 moved from 402 to 201: its "bob is
  // never forwarded" must be what catches a priced remote being offered the
  // routing request.
  {
    name: "M4 (federation-e2e): the Phase 1 federated free filter dropped — priced bob is forwarded",
    edits: [
      {
        file: TASKS,
        from: "          federatedCandidates = terms.routingRequest\n",
        to: "          federatedCandidates = (false as boolean)\n",
      },
    ],
    pkg: PKG,
    test: "src/__tests__/federation-e2e.test.ts",
    red: "Federation E2E Full Pipeline PHASE 3: no proofless PAID federation — a priced remote is never forwarded a routing request; the relay never custodies cross-operator funds",
    only: true,
  },
  cell(
    "M5: the Phase 3 free filter dropped",
    PIN.phase3,
    [
      {
        file: TASKS,
        from: '        return row.motebit_id !== (submittedBy ?? "") && localFreeFor(row.pricing, requiredCaps);\n',
        to: '        return row.motebit_id !== (submittedBy ?? "");\n',
      },
    ],
    PINS,
  ),
  cell("M45: Phase 3 membership on caps[0] only", CELL.c31, [
    {
      file: TASKS,
      from: "              .prepare(registryMembershipSql(requiredCaps.length))\n              .all(now, ...requiredCaps)\n",
      to: "              .prepare(registryMembershipSql(1))\n              .all(now, requiredCaps[0])\n",
    },
  ]),

  // ── Refusals before admission ───────────────────────────────────────────
  cell("M8: admit when unmeetable", CELL.c9, [
    {
      file: ADMISSIBLE,
      from: '  if (localOthers.length > 0) return { ok: false, refusal: "unmeetable" };\n',
      to: "  if (localOthers.length > 0) return { ok: true };\n",
    },
  ]),
  // ── Founder decision 2026-12-19: the active-peer rule ───────────────────
  cell(
    "(i) the active-peer check inverted (402 with peers present, admitted without)",
    PIN.noPeers402,
    [
      {
        file: ADMISSIBLE,
        from: "  if (hasActivePeer(db)) return { ok: true };\n",
        to: "  if (!hasActivePeer(db)) return { ok: true };\n",
      },
    ],
    PINS,
  ),
  cell(
    "(ii) the no-active-peers branch admits instead of refusing 402",
    PIN.noPeers402,
    [
      {
        file: ADMISSIBLE,
        from: '  if (localOthers.length > 0) return { ok: false, refusal: "unmeetable" };\n',
        to: "  if (localOthers.length > 0) return { ok: true };\n",
      },
    ],
    PINS,
  ),
  cell(
    "(i') the active-peer check inverted: with an active peer offering no worker, the request is refused 402",
    PIN.stubNoWorker,
    [
      {
        file: ADMISSIBLE,
        from: "  if (hasActivePeer(db)) return { ok: true };\n",
        to: "  if (!hasActivePeer(db)) return { ok: true };\n",
      },
    ],
    PINS,
  ),
  cell(
    "(e) a suspended peer counted as active (the state clause dropped)",
    PIN.stubSuspended,
    [
      {
        file: ADMISSIBLE,
        from: `  return db.prepare("SELECT 1 FROM relay_peers WHERE state = 'active' LIMIT 1").get() != null;\n`,
        to: `  return db.prepare("SELECT 1 FROM relay_peers LIMIT 1").get() != null;\n`,
      },
    ],
    PINS,
  ),
  cell(
    "(e') a pending peer counted as active (state IN ('active','pending'))",
    PIN.stubPending,
    [
      {
        file: ADMISSIBLE,
        from: `  return db.prepare("SELECT 1 FROM relay_peers WHERE state = 'active' LIMIT 1").get() != null;\n`,
        to: `  return db.prepare("SELECT 1 FROM relay_peers WHERE state IN ('active', 'pending') LIMIT 1").get() != null;\n`,
      },
    ],
    PINS,
  ),
  cell("M9: the unmeetable refusal made after COMMIT", CELL.c9, [
    {
      file: TASKS,
      from: "    if (terms.routingRequest) {\n      const routingCaps",
      to: "    let routingRefusedLate: TaskError | undefined;\n    if (terms.routingRequest) {\n      const routingCaps",
    },
    {
      file: TASKS,
      from: "        throw routingRefusal(admission, {\n",
      to: "        routingRefusedLate = routingRefusal(admission, {\n",
    },
    {
      file: TASKS,
      from: "    c.set(ADMITTED_TASK_KEY as never, admitted as never);\n",
      to: "    c.set(ADMITTED_TASK_KEY as never, admitted as never);\n    if (routingRefusedLate != null) throw routingRefusedLate;\n",
    },
  ]),
  cell("M10: the unmeetable refusal answered 409", CELL.c9, [
    {
      file: TASKS,
      from: '  return new TaskError("TASK_P2P_PROOF_REQUIRED", p2p + self, 402);\n',
      to: '  return new TaskError("TASK_P2P_PROOF_REQUIRED", p2p + self, 409);\n',
    },
  ]),
  cell("M42: no P2P line in the 402", CELL.c9, [
    {
      file: TASKS,
      from: "To hire a priced worker, pay it P2P: submit with",
      to: "To hire a priced worker, pay it onchain: submit with",
    },
  ]),
  cell("M47: the no-caps check runs", CELL.c33, [
    { file: ADMISSIBLE, from: "  if (caps.length === 0) return { ok: true };\n", to: "" },
  ]),
  cell("M48 (3a direction): the self-lister exemption removed", CELL.c34, [
    {
      file: ADMISSIBLE,
      from: "  if (excludedExecutor != null && local.has(excludedExecutor)) return { ok: true };\n",
      to: "",
    },
  ]),

  // ── The two readers of a peer's pricing ─────────────────────────────────
  cell("M64 (a): the federated P2P budget reads pricing unguarded (3721)", CELL.c42a, [
    {
      file: TASKS,
      from: "      const fedPrice = fc.profile.listing?.pricing?.find((p) =>\n",
      to: "      const fedPrice = fc.profile.listing?.pricing!.find((p) =>\n",
    },
  ]),
  cell("M64 (b): the forward-time price check reads pricing unguarded (4812)", CELL.c42b, [
    {
      file: TASKS,
      from: "                const fedPrice = fedProfile?.listing?.pricing?.find((p) =>\n",
      to: "                const fedPrice = fedProfile?.listing?.pricing!.find((p) =>\n",
    },
  ]),

  // ── M62: the lock that orders PR 5 before PR 6 ──────────────────────────
  cell("M62: getListingUnitCost throws on a malformed listing", CELL.c43, [
    {
      file: TASKS,
      from: "    return pricing.reduce((sum, p) => sum + (p.unit_cost ?? 0), 0);\n  } catch {\n    return 0;\n  }\n",
      to: '    return pricing.reduce((sum, p) => sum + (p.unit_cost ?? 0), 0);\n  } catch {\n    throw new Error("malformed listing");\n  }\n',
    },
  ]),

  // ── The boot alarm ──────────────────────────────────────────────────────
  cell(
    "boot alarm: the startup census is not run",
    PIN.bootAlarm,
    [
      {
        file: INDEX,
        from: '  straddleBootAlarm(moteDb.db, createLogger({ service: "relay", module: "straddle" }));\n',
        to: "",
      },
    ],
    PINS,
  ),

  // ── Cold review round 1: the multi-cap law at every site ────────────────
  cell(
    "T5: Phase 3 prices only the first cap",
    PIN.multiPhase3,
    [
      {
        file: TASKS,
        from: '        return row.motebit_id !== (submittedBy ?? "") && localFreeFor(row.pricing, requiredCaps);\n',
        to: '        return row.motebit_id !== (submittedBy ?? "") && localFreeFor(row.pricing, [requiredCaps[0]!]);\n',
      },
    ],
    PINS,
  ),
  cell(
    "T6 / (iii): the Phase 1 federated filter prices only the first cap",
    PIN.multiFederated,
    [
      {
        file: TASKS,
        from: "                peerFreeFor(fc.profile.listing?.pricing, requiredCaps),\n",
        to: "                peerFreeFor(fc.profile.listing?.pricing, [requiredCaps[0]!]),\n",
      },
    ],
    PINS,
  ),
  cell(
    "T8: admission prices only the first cap",
    PIN.multiAdmission,
    [
      {
        file: ADMISSIBLE,
        from: "  if (localOthers.some(([, pricing]) => localFreeFor(pricing, caps))) return { ok: true };\n",
        to: "  if (localOthers.some(([, pricing]) => localFreeFor(pricing, [caps[0]!]))) return { ok: true };\n",
      },
    ],
    PINS,
  ),
  cell("T10: registry rows dropped from admission membership", CELL.c20, [
    {
      file: ADMISSIBLE,
      from: "  for (const row of registered) {\n    if (!members.has(row.motebit_id)) members.set(row.motebit_id, row.pricing);\n  }\n",
      to: "",
    },
  ]),

  // ── Phase 1 federated on the wire (stub peers) ──────────────────────────
  // MD (the origin's all-caps membership filter on peer agents dropped) was
  // removed with the 503: measured GREEN once admission stopped reading peer
  // candidates. Phase 1's ranker applies its own required-capabilities check,
  // so a CAP-only remote is not selected for a [CAP, CAP2] request either way
  // (an equivalent mutant at Phase 1). The all-caps test stays as a lock.
  {
    // The census line is identified by content; this reverts to the shape
    // rule (lines starting with optional whitespace and `{`), under which an
    // ANSI-prefixed second census is not counted and the first one, clear,
    // is read as the census.
    name: "drain: the census line found by shape, not by content",
    edits: [
      {
        file: DRAIN,
        from: '  census_lines="$(printf \'%s\\n\' "${out}" | grep -c \'"blocking_count"\')"\n',
        to: "  census_lines=\"$(printf '%s\\n' \"${out}\" | grep -cE '^[[:space:]]*\\{')\"\n",
      },
      {
        file: DRAIN,
        from: "  line=\"$(printf '%s\\n' \"${out}\" | grep '\"blocking_count\"' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')\"\n",
        to: "  line=\"$(printf '%s\\n' \"${out}\" | grep -E '^[[:space:]]*\\{' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')\"\n",
      },
    ],
    test: DRAIN_TEST,
    red: `${D} fails closed when an ANSI-prefixed second census line`,
  },

  // ── The drain gate ──────────────────────────────────────────────────────
  {
    name: "drain: a non-zero flyctl/SSH exit is read as a census",
    edits: [{ file: DRAIN, from: '  if [ "${rc}" -ne 0 ]; then\n', to: "  if false; then\n" }],
    test: DRAIN_TEST,
    red: `${D} fails closed when flyctl/SSH exits non-zero`,
  },
  {
    name: "drain: the census-shape check dropped",
    edits: [
      {
        file: DRAIN,
        from: "      (.blocking | length) == .blocking_count and\n",
        to: "",
      },
    ],
    test: DRAIN_TEST,
    red: `${D} fails closed when blocking_count disagrees with the list`,
  },
  {
    name: "drain: stuck entries let the deploy through",
    edits: [
      {
        file: DRAIN,
        from: "summary \"${stuck}\"\nsummary '```'\nexit 1\n",
        to: "summary \"${stuck}\"\nsummary '```'\nexit 0\n",
      },
    ],
    test: DRAIN_TEST,
    red: `${D} entries still counted at the bound are listed as stuck, by id and state, and the step fails`,
  },
  {
    name: "drain: the override needs no reason",
    edits: [
      {
        file: DRAIN,
        from: '  if [ -z "${reason}" ]; then\n',
        to: "  if false; then\n",
      },
    ],
    test: DRAIN_TEST,
    red: `${D} the override without a reason fails`,
  },
  {
    name: "drain: the override honoured on a push",
    edits: [
      {
        file: DRAIN,
        from: '  if [ "${EVENT_NAME:-}" != "workflow_dispatch" ]; then\n',
        to: "  if false; then\n",
      },
    ],
    test: DRAIN_TEST,
    red: `${D} the override is refused on any event but workflow_dispatch`,
  },
  {
    name: "workflow: the deploy job's ceiling left at 30",
    edits: [{ file: WORKFLOW, from: "    timeout-minutes: 50\n", to: "    timeout-minutes: 30\n" }],
    test: DRAIN_TEST,
    red: `${SHAPE} deploy.timeout-minutes covers the drain bound plus both deploy-step timeouts`,
  },
  {
    name: "workflow: the drain step tolerates failure",
    edits: [
      {
        file: WORKFLOW,
        from: "      - name: Drain unpinned priced tasks before deploy (#923)\n        timeout-minutes: 17\n",
        to: "      - name: Drain unpinned priced tasks before deploy (#923)\n        continue-on-error: true\n        timeout-minutes: 17\n",
      },
    ],
    test: DRAIN_TEST,
    red: `${SHAPE} the drain step fails closed: no continue-on-error, no condition that could skip it`,
  },
];

// Run only when invoked directly, so the entries can be read without running.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runTampers(TAMPERS, { root: ROOT }).catch((err: unknown) => {
    console.error(err);
    process.exit(2);
  });
}

export { TAMPERS };
