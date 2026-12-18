#!/usr/bin/env node
// Tamper check for the #1250 catalog re-sync in packages/sdk/src/models.ts.
//
// Each entry restores one half of the drift the scheduled
// check-model-catalog-drift run 49482694933 reported (2026-12-15) and names
// the offline test expected to go red. The shared runner
// (scripts/lib/tamper-runner.ts) applies each tamper in an isolated copy.
//
//   node packages/sdk/src/__tests__/anthropic-catalog-1250.tampers.mjs [--concurrency=N]

import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { runTampers } from "../../../../scripts/lib/tamper-runner.ts";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, "..", "..");
const src = join(pkg, "src", "models.ts");
const test = join(here, "anthropic-picker.test.ts");

const TAMPERS = [
  {
    name: "snapshot loses the live claude-fable-5-2",
    from: `  "claude-fable-5-2",\n  "claude-fable-5-1",`,
    to: `  "claude-fable-5-1",`,
    red: "ANTHROPIC_MODELS tracks the live catalog (#1250) carries the live claude-fable-5-2, selectable by id but off the curated rows",
  },
  {
    name: "snapshot keeps the retired claude-sonnet-4-5-20250929",
    from: `  "claude-opus-4-5-20251101",\n] as const;`,
    to: `  "claude-opus-4-5-20251101",\n  "claude-sonnet-4-5-20250929",\n] as const;`,
    red: "ANTHROPIC_MODELS tracks the live catalog (#1250) no longer offers the retired claude-sonnet-4-5-20250929 (it would 404 a real user)",
  },
];

await runTampers(
  TAMPERS.map((t) => ({
    name: t.name,
    pkg: "@motebit/sdk",
    test: relative(pkg, test),
    red: t.red,
    edits: [{ file: src, from: t.from, to: t.to }],
  })),
  { root: here },
);
