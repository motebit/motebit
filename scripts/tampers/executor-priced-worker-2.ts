/**
 * #923 PR 2 tamper checks — a pinned remote is priced before admission
 * (design rev 7.2.4 §5, spec/delegation-v1.md 1.7).
 *
 * Sites:
 *   - the pre-admission check in the submit handler (tasks.ts): M18 removed,
 *     M19 `find` instead of `peerFreeFor`, M36 unknown pricing read as free,
 *     M72 a discovery error refuses, M73 the refusal keeps the key, M74
 *     detection keyed on `body.payment_proof`, M75 the exclusion / submitter
 *     filter applied to the pin. Red: cells 14a, 14b, 14e, 14f, 14g, 14k,
 *     14l, 14m.
 *   - Phase 1 (tasks.ts): M39 the captured pin discovered again; the
 *     residual's M77 priced after the exclusion step, M78 null pricing read
 *     as free, M80 absence passed to the price reading. Red: cells 14d, 14h,
 *     14o, 14p, 14r.
 *   - the refusal message (pinned-remote.ts): M76 the second message names
 *     `payment_proof`; M79 each visible-refusal check dropped (one entry
 *     each). Red: cells 14i, 14n, 14p, 14q.
 *
 * The backstop (the forward-time `peerFreeFor` throw) has no entry: no
 * end-to-end cell can reach it (design §3 step 5, §5).
 *
 *   node scripts/tampers/executor-priced-worker-2.ts
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const PKG = "@motebit/relay";
const TASKS = "services/relay/src/tasks.ts";
const REMOTE = "services/relay/src/pinned-remote.ts";
const CELLS = "src/__tests__/executor-is-priced-worker.test.ts";

const D = "#923 PR 2: a pinned remote is priced before admission";
const Q =
  "#923 PR 2: the refusal message names P2P only when no visible refusal applies [cell 14q]";

const CELL = {
  c14a: `${D} [cell 14][2] pinned remote, priced: 402 before admission (not after COMMIT)`,
  c14b: `${D} [cell 14][2] pinned remote, unknown pricing (no listing at the peer): 402 before admission`,
  c14d: `${D} [cell 14d][2] not discoverable: 201, as in 1.6`,
  c14e: `${D} [cell 14e][2] discovery throws: 201, as in 1.6 (Q3)`,
  c14f: `${D} [cell 14f][2] multi-capability ceiling: X prices CAP only, the task requires CAP2 (advertised, unpriced): 402`,
  c14g: `${D} [cell 14g][2] a refusal mints no token, records no route, and frees the key: the same key is processed fresh`,
  c14h: `${D} [cell 14h][2] peer pricing changes between submit and Phase 1: the forward follows the admission reading, with one discovery call`,
  c14i: `${D} [cell 14i][2] the unknown-pricing message does not name payment_proof as the remedy`,
  c14k: `${D} [cell 14k][2] shape P with a stray payment_proof (no target_agent): 402 before admission`,
  c14l: `${D} [cell 14l][2] X priced and named in exclude_agents: 402 before admission, no token`,
  c14m: `${D} [cell 14m][2] X priced, an operator self-pin (submitted_by = target_agent = X): 402 before admission`,
  c14n: `${D} [cell 14n][2] the ceiling case's message does not name payment_proof`,
  c14o: `${D} [cell 14o][2] the residual with X in exclude_agents: discovery fails at admission, Phase 1 sees a priced X: 402, no forward, no token`,
  c14p: `${D} [cell 14p][2] the residual with null pricing and X in exclude_agents: 402, no forward, no token, the second message`,
  c14r: `${D} [cell 14r][2] the residual with X absent at admission and in Phase 1: 201, as on main (Q3)`,
  q14Price: `${Q} second message: a zero first entry (no usable price)`,
  q14Address: `${Q} second message: no settlement address on file`,
  q14Submitter: `${Q} second message: X is the submitter (14m)`,
  q14Excluded: `${Q} second message: X is excluded by the request (14l)`,
  q14Label: `${Q} second message: a label submitter`,
};

/** One cell, one edit set; runs only that cell (the cells are independent). */
const cell = (name: string, red: string, edits: TamperEntry["edits"]): TamperEntry => ({
  name,
  edits,
  pkg: PKG,
  test: CELLS,
  red,
  only: true,
});

// ── The pre-admission check ───────────────────────────────────────────────
const M18 = [
  {
    file: TASKS,
    from: "    if (pinnedRemote && pin != null) {\n      try {\n",
    to: "    if ((false as boolean) && pin != null) {\n      try {\n",
  },
];
const M75 = [
  {
    file: TASKS,
    from: "        const x = pinnedCandidate(found.candidates, pin);\n",
    to:
      "        const x = pinnedCandidate(found.candidates.filter((fc) => " +
      "!(Array.isArray(body.exclude_agents) && body.exclude_agents.includes(fc.profile.motebit_id)) && " +
      "fc.profile.motebit_id !== submittedBy), pin);\n",
  },
];

// ── Phase 1: the residual ─────────────────────────────────────────────────
const M80 = [
  {
    file: TASKS,
    from:
      "          if (xNow != null && !peerFreeFor(xNow.profile.listing?.pricing, requiredCaps)) {\n" +
      "            throw pinnedRemoteRefusal(pin, xNow, pinnedRemoteCtx);\n",
    to:
      "          if (!peerFreeFor(xNow?.profile.listing?.pricing, requiredCaps)) {\n" +
      '            throw new TaskError("TASK_P2P_PROOF_REQUIRED", "absent read as priced", 402);\n',
  },
];

// ── The message ───────────────────────────────────────────────────────────
const M76 = [
  {
    file: REMOTE,
    from: "it cannot be hired P2P from this request: ${reason}.`;\n",
    to: "it cannot be hired P2P from this request: ${reason}. Submit with target_agent and a payment_proof.`;\n",
  },
];

const TAMPERS: TamperEntry[] = [
  cell("M18: the pre-admission check removed (priced)", CELL.c14a, M18),
  cell("M18: the pre-admission check removed (unknown pricing)", CELL.c14b, M18),
  cell("M19: the pre-check reads `find` instead of `peerFreeFor`", CELL.c14f, [
    {
      file: TASKS,
      from: "      if (x != null && !peerFreeFor(x.profile.listing?.pricing, pinnedRemoteCtx.caps)) {\n",
      to:
        "      if (x != null && (x.profile.listing?.pricing?.find((p) => " +
        "(pinnedRemoteCtx.caps as readonly string[]).includes(p.capability))?.unit_cost ?? 0) > 0) {\n",
    },
  ]),
  cell("M36: the pre-check treats unknown pricing as free", CELL.c14b, [
    {
      file: TASKS,
      from: "      if (x != null && !peerFreeFor(x.profile.listing?.pricing, pinnedRemoteCtx.caps)) {\n",
      to:
        "      if (x != null && x.profile.listing?.pricing != null && " +
        "!peerFreeFor(x.profile.listing?.pricing, pinnedRemoteCtx.caps)) {\n",
    },
  ]),
  cell("M39: Phase 1 discovers a captured pin again", CELL.c14h, [
    { file: TASKS, from: "            pinnedRemoteCapture ??\n", to: "" },
  ]),
  cell("M72: a discovery error refuses instead of admitting", CELL.c14e, [
    {
      file: TASKS,
      from: '        // Q3: a discovery error admits at 0, as "not found" does.\n',
      to: '        throw new TaskError("TASK_P2P_PROOF_REQUIRED", "discovery failed", 402);\n',
    },
  ]),
  cell("M73: the refusal does not free the key", CELL.c14g, [
    {
      file: TASKS,
      from: "        throw pinnedRemoteRefusal(pin, x, pinnedRemoteCtx);\n",
      to:
        '        c.set("idempotencyClaim" as never, undefined as never);\n' +
        "        throw pinnedRemoteRefusal(pin, x, pinnedRemoteCtx);\n",
    },
  ]),
  cell("M74: detection keyed on the absence of body.payment_proof", CELL.c14k, [
    { file: TASKS, from: "      !terms.p2p &&\n", to: "      !body.payment_proof &&\n" },
  ]),
  cell(
    "M75: the pre-check applies the exclude_agents / submitter filter (excluded)",
    CELL.c14l,
    M75,
  ),
  cell(
    "M75: the pre-check applies the exclude_agents / submitter filter (self-pin)",
    CELL.c14m,
    M75,
  ),
  cell("M76: the second message names payment_proof (unknown pricing)", CELL.c14i, M76),
  cell("M76: the second message names payment_proof (ceiling)", CELL.c14n, M76),
  cell("M76: the second message names payment_proof (residual)", CELL.c14p, M76),
  cell("M77: the residual prices the pin after the exclusion step (as on main)", CELL.c14o, [
    {
      file: TASKS,
      from: "          const xNow = pinnedCandidate(phase1Discovered, pin);\n",
      to:
        "          const xNow = pinnedCandidate(phase1Discovered.filter((fc) => " +
        "!excludeSet.has(fc.profile.motebit_id)), pin);\n",
    },
  ]),
  cell("M78: the residual reads null pricing as free", CELL.c14p, [
    {
      file: TASKS,
      from: "          if (xNow != null && !peerFreeFor(xNow.profile.listing?.pricing, requiredCaps)) {\n",
      to:
        "          if (xNow != null && xNow.profile.listing?.pricing != null && " +
        "!peerFreeFor(xNow.profile.listing?.pricing, requiredCaps)) {\n",
    },
  ]),
  cell("M79: the message choice drops the price check", CELL.q14Price, [
    {
      file: REMOTE,
      from: "    first == null || parsePositiveMicro(first.unit_cost) === null\n",
      to: "    (false as boolean)\n",
    },
  ]),
  cell("M79: the message choice drops the settlement address / key check", CELL.q14Address, [
    {
      file: REMOTE,
      from: "      : !candidate._settlement_address || candidate._public_key == null\n",
      to: "      : (false as boolean)\n",
    },
  ]),
  cell("M79: the message choice drops the excluded check", CELL.q14Excluded, [
    { file: REMOTE, from: "        : excluded\n", to: "        : (false as boolean)\n" },
  ]),
  cell("M79: the message choice drops the submitter check", CELL.q14Submitter, [
    {
      file: REMOTE,
      from: "          : ctx.submitter === pin\n",
      to: "          : (false as boolean)\n",
    },
  ]),
  cell("M79: the message choice drops the label-submitter check", CELL.q14Label, [
    {
      file: REMOTE,
      from: "            : ctx.submitter == null || !ctx.submitterIsIdentity\n",
      to: "            : (false as boolean)\n",
    },
  ]),
  cell("M80: the residual passes an absent pin to the price reading (both absent)", CELL.c14r, M80),
  cell(
    "M80: the residual passes an absent pin to the price reading (not discoverable)",
    CELL.c14d,
    M80,
  ),
];

// Run only when invoked directly, so the entries can be read without running.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runTampers(TAMPERS, { root: ROOT }).catch((err: unknown) => {
    console.error(err);
    process.exit(2);
  });
}

export { TAMPERS };
