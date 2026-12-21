/**
 * differential-vs-main fail-closed tamper checks (#851, #974) — each fix,
 * removed alone, must turn its case in
 * scripts/__tests__/differential-vs-main.test.ts red:
 *   - #851: a failed probe run, or zero observations, on either side exits 1
 *     (never `✓ … 0 observation(s)` / "0 DIFF");
 *   - #974: a probe that reads its host's own dist gets the host built in
 *     each tree, so a genuine change in the built entry reads DIFF.
 *
 *   node scripts/tampers/differential-fail-closed.ts
 *
 * Every entry is (file, text to revert, test expected red); the shared runner
 * applies each in an isolated copy of the tree. A guard is switched off with
 * `(false as boolean)` so the edit still type-checks.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = "scripts/differential-vs-main.ts";
const TREE = "scripts/lib/differential-tree.ts";
const TEST = "scripts/__tests__/differential-vs-main.test.ts";
const FX = "differential-vs-main behaviour (fixture)";
const UNITS = "differential-tree units";

function entry(
  name: string,
  file: string,
  from: string,
  to: string,
  red: string,
  suite = FX,
): TamperEntry {
  return { name, edits: [{ file, from, to }], test: TEST, red: `${suite} ${red}`, only: true };
}

const FAILED_RUN = {
  from: "    // A failed run is never a result, even when afterAll still wrote observations (#851).\n    return {",
  to: "    // A failed run is never a result, even when afterAll still wrote observations (#851).\n    if (false as boolean) return {",
};
const ZERO_OBS = {
  from: "  if (Object.keys(parsed).length === 0) {",
  to: "  if ((false as boolean) && Object.keys(parsed).length === 0) {",
};
const BUILD_HOST = {
  from: "  const buildHost = hostImported || hostDist;",
  to: "  const buildHost = hostImported;",
};
const DIST_PATH = {
  from: "  if (/(?:^|[^A-Za-z0-9_$-])dist(?:[/\\\\'\"`]|$)/m.test(probeSource)) return true;",
  to: "  if ((false as boolean) && /(?:^|[^A-Za-z0-9_$-])dist(?:[/\\\\'\"`]|$)/m.test(probeSource)) return true;",
};

const TAMPERS: TamperEntry[] = [
  // --- #851: a failed probe run is a failure, even with observations written ---
  entry(
    "#851: a failed probe run on both sides still compared",
    SCRIPT,
    FAILED_RUN.from,
    FAILED_RUN.to,
    "a probe whose test fails on both sides exits 1, names each side and the first error, and prints no ✓",
  ),
  entry(
    "#851: a failed probe run on the base side only still compared",
    SCRIPT,
    FAILED_RUN.from,
    FAILED_RUN.to,
    "a probe whose test fails on the base side only exits 1 and names the base side",
  ),
  // --- #851 / #974: zero observations is not a result ---------------------------
  entry(
    "#851/#974: {} on both sides reported as 0 DIFF",
    SCRIPT,
    ZERO_OBS.from,
    ZERO_OBS.to,
    "zero observations ({}) on both sides exits 1 instead of reporting 0 DIFF",
  ),
  entry(
    "#851: {} on the head side only compared against the base",
    SCRIPT,
    ZERO_OBS.from,
    ZERO_OBS.to,
    "zero observations on the head side only exits 1 and names the head side",
  ),
  entry(
    "a JSON array accepted as an observation object",
    SCRIPT,
    '  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {',
    '  if (parsed == null || typeof parsed !== "object") {',
    "an observation file that is not a JSON object exits 1",
  ),
  // --- #974: a dist-tier probe's host is built ---------------------------------
  entry(
    "#974: buildOrder ignores a dist-tier probe (end to end)",
    TREE,
    BUILD_HOST.from,
    BUILD_HOST.to,
    "a dist-tier probe gets its host built in each tree, so a genuine DIFF in the built entry reads DIFF (#974)",
  ),
  entry(
    "#974: buildOrder ignores a dist-tier probe (unit)",
    TREE,
    BUILD_HOST.from,
    BUILD_HOST.to,
    "builds the host only when another reached package imports it, or the probe reads its dist (#974)",
    UNITS,
  ),
  entry(
    "#974: a dist path in the probe not detected (end to end)",
    TREE,
    DIST_PATH.from,
    DIST_PATH.to,
    "a dist-tier probe gets its host built in each tree, so a genuine DIFF in the built entry reads DIFF (#974)",
  ),
  entry(
    "#974: a dist path in the probe not detected (unit)",
    TREE,
    DIST_PATH.from,
    DIST_PATH.to,
    "a probe reading its host's dist, by path or by the host's package name, is dist-tier; others are not (#974)",
    UNITS,
  ),
  entry(
    "#974: an import of the host by its package name not detected",
    TREE,
    '  return hostName != null && hostName !== "" && probeSource.includes(hostName);',
    "  return (false as boolean) && hostName != null && probeSource.includes(hostName);",
    "a probe reading its host's dist, by path or by the host's package name, is dist-tier; others are not (#974)",
    UNITS,
  ),
  entry(
    "#974: the script never tells buildTrees the probe is dist-tier",
    SCRIPT,
    "    probeReadsHostDist: hostDist,\n",
    "",
    "a dist-tier probe gets its host built in each tree, so a genuine DIFF in the built entry reads DIFF (#974)",
  ),
];

await runTampers(TAMPERS, { root: ROOT });
