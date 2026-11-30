/**
 * Tamper checks for "the approval prompt never promises a --budget cap that
 * nothing enforces" (`apps/cli/src/approval-render.ts`, the money band's
 * Amount line).
 *
 * The REPL `--budget` reaches only the approval render; no payment path in
 * the REPL checks it. The band said "capped at $X by --budget", a ceiling
 * that did not exist. Each entry puts back one false-cap wording and must
 * turn the named test red.
 *
 *   node scripts/tampers/approval-budget-not-enforced.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const FILE = "apps/cli/src/approval-render.ts";
const TEST = "src/__tests__/approval-render.test.ts";
const SET_LINE =
  "`  ${dim(`Amount: set by the worker's listing at hire time. --budget $${req.budgetUsd.toFixed(2)} is not enforced at payment time.`)}`";
const UNSET_LINE =
  '`  ${dim("Amount: set by the worker\'s listing at hire time (no --budget set).")}`';

const TAMPERS: TamperEntry[] = [
  {
    name: "the set-budget line claims a cap again (the defect)",
    pkg: "motebit",
    test: TEST,
    red: "renderApprovalRequest names a set --budget as NOT enforced, never as a cap (consent honesty)",
    edits: [
      {
        file: FILE,
        from: SET_LINE,
        to: "`  ${dim(`Amount: the worker's listing price, capped at $${req.budgetUsd.toFixed(2)} by --budget.`)}`",
      },
    ],
  },
  {
    name: "the set-budget line keeps 'not enforced' but adds a ceiling claim",
    pkg: "motebit",
    test: TEST,
    red: "renderApprovalRequest names a set --budget as NOT enforced, never as a cap (consent honesty)",
    edits: [
      {
        file: FILE,
        from: SET_LINE,
        to: "`  ${dim(`Amount: set by the worker's listing at hire time, ceiling $${req.budgetUsd.toFixed(2)} (not enforced at payment time).`)}`",
      },
    ],
  },
  {
    name: "the no-budget line implies a ceiling exists (old wording)",
    pkg: "motebit",
    test: TEST,
    red: "renderApprovalRequest states the pricing RULE instead of inventing an amount (late-bound spend)",
    edits: [
      {
        file: FILE,
        from: UNSET_LINE,
        to: '`  ${dim("Amount: set by the worker\'s listing at hire time (no --budget ceiling set).")}`',
      },
    ],
  },
];

void runTampers(TAMPERS, { root: ROOT });
