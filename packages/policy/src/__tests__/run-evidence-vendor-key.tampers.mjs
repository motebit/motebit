#!/usr/bin/env node
// Tamper check for the run-evidence vendor-key fixture. The OpenAI-project-key
// fixture in run-evidence.test.ts is assembled at runtime (no literal
// key-shaped token in the source, which GitHub secret scanning flagged). This
// entry proves the assembled value still exercises the redactor's `sk-…`
// VENDOR_KEY branch: drop `sk` from that pattern and the test must go red.
// The shared runner (scripts/lib/tamper-runner.ts) applies it in an isolated copy.
//
//   node packages/policy/src/__tests__/run-evidence-vendor-key.tampers.mjs

import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { runTampers } from "../../../../scripts/lib/tamper-runner.ts";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, "..", "..");
const redaction = join(pkg, "src", "redaction.ts");
const test = join(here, "run-evidence.test.ts");

await runTampers(
  [
    {
      name: "VENDOR_KEY pattern no longer recognizes the sk- prefix",
      pkg: "@motebit/policy",
      test: relative(pkg, test),
      red: "PolicyGate.recordEvidence — the sibling artifact recordResult names catches vendor key formats the older pattern let through",
      edits: [{ file: redaction, from: "/\\b(?:(?:sk|pk|rk)[-_]", to: "/\\b(?:(?:pk|rk)[-_]" }],
    },
  ],
  { root: here },
);
