#!/usr/bin/env node
// Tamper check for live-script-default-models.test.ts.
//
// Each entry puts back (or re-creates) one way a manual live script's fallback
// model can be wrong — the retired id #1250 removed from ANTHROPIC_MODELS, a
// served model that rejects the budgeted-thinking shape, a usage comment that
// names a different default — and names the test expected to go red. The
// shared runner (scripts/lib/tamper-runner.ts) applies each tamper in an
// isolated copy of the tree.
//
//   node scripts/__tests__/live-script-default-models.tampers.mjs

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runTampers } from "../lib/tamper-runner.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TEST = "scripts/__tests__/live-script-default-models.test.ts";
const VALIDATE = "scripts/validate-extended-thinking-live.ts";
const OBSERVE = "scripts/observe-emergent-interior.ts";
const D = "manual live scripts default to a served model";
const RED_VALIDATE = `${D} validate-extended-thinking-live.ts defaults to a served model that accepts budgeted thinking`;
const RED_OBSERVE = `${D} observe-emergent-interior.ts defaults to a served model, and its usage comment names that default`;

const VALIDATE_LINE = 'process.env.VALIDATE_MODEL ?? "claude-sonnet-4-6"';
const OBSERVE_LINE = 'process.env["OBSERVE_MODEL"] ?? "claude-sonnet-4-6"';

const TAMPERS = [
  {
    name: "validate script falls back to the retired claude-sonnet-4-5-20250929",
    edits: [
      {
        file: VALIDATE,
        from: VALIDATE_LINE,
        to: 'process.env.VALIDATE_MODEL ?? "claude-sonnet-4-5-20250929"',
      },
    ],
    red: RED_VALIDATE,
  },
  {
    name: "validate script falls back to a served model that rejects budget_tokens",
    edits: [
      {
        file: VALIDATE,
        from: VALIDATE_LINE,
        to: 'process.env.VALIDATE_MODEL ?? "claude-sonnet-5-5"',
      },
    ],
    red: RED_VALIDATE,
  },
  {
    name: "observe script falls back to the retired claude-sonnet-4-5-20250929",
    edits: [
      {
        file: OBSERVE,
        from: OBSERVE_LINE,
        to: 'process.env["OBSERVE_MODEL"] ?? "claude-sonnet-4-5-20250929"',
      },
    ],
    red: RED_OBSERVE,
  },
  {
    name: "observe script's usage comment still names the retired default",
    edits: [
      {
        file: OBSERVE,
        from: "OBSERVE_MODEL=claude-sonnet-4-6 (default)",
        to: "OBSERVE_MODEL=claude-sonnet-4-5-20250929 (default)",
      },
    ],
    red: RED_OBSERVE,
  },
];

await runTampers(
  TAMPERS.map((t) => ({ ...t, test: TEST })),
  { root: ROOT },
);
