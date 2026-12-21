/**
 * differential-vs-main fail-closed tamper checks (#851, #974) — each fix,
 * removed alone, must turn its case in
 * scripts/__tests__/differential-vs-main.test.ts red:
 *   - #851: a failed probe run, or zero observations, on either side exits 1
 *     (never `✓ … 0 observation(s)` / "0 DIFF");
 *   - a failed pretest, a missing observation file and an unparsable one are
 *     each named failures (exit 1), never a crash or a comparison;
 *   - #974: the probe's host is always built in each tree when it has a build,
 *     so a genuine change in its built entry reads DIFF even when the probe
 *     reaches the entry by a computed path.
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
/** The pre-#974 rule: build the host only when another reached package imports it. */
const BUILD_HOST = {
  from: "    [...reach].filter((d) => baseBuildCommand(graph.get(d)?.scripts.build) != null),",
  to: "    [...reach].filter(\n      (d) =>\n        (d !== host ||\n          [...reach].some((x) => x !== host && dependencyClosure(x, graph, implicit).has(host))) &&\n        baseBuildCommand(graph.get(d)?.scripts.build) != null,\n    ),",
};
const BUILT_ENTRY_DIFF =
  "a probe that boots its host's built entry by a computed path gets the host built in each tree, so a genuine DIFF reads DIFF (#974)";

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
  // --- the other ways a side can fail ----------------------------------------
  entry(
    "a failed pretest ignored (the probe runs anyway)",
    SCRIPT,
    "    return { failure: `the pretest failed: ${firstError(msg)}` };",
    "    if (false as boolean) return { failure: `the pretest failed: ${firstError(msg)}` };",
    "a failed pretest on either side exits 1, names the side and the pretest's error",
  ),
  entry(
    "a missing observation file not named as such",
    SCRIPT,
    "  if (!existsSync(obsFile)) {",
    "  if ((false as boolean) && !existsSync(obsFile)) {",
    "no observation file on one side exits 1 and says the probe wrote none",
  ),
  entry(
    "an unparsable observation file escapes as a crash, not a named failure",
    SCRIPT,
    "  } catch (err) {\n    return {\n      failure: `the observation file is not JSON:",
    "  } catch (err) {\n    if (true as boolean) throw err;\n    return {\n      failure: `the observation file is not JSON:",
    "an observation file that is not JSON exits 1 and says so",
  ),
  // --- #974: the host is always built (when it has a build) --------------------
  entry(
    "#974: the host built only when imported (end to end)",
    TREE,
    BUILD_HOST.from,
    BUILD_HOST.to,
    BUILT_ENTRY_DIFF,
  ),
  entry(
    "#974: the host built only when imported (unit)",
    TREE,
    BUILD_HOST.from,
    BUILD_HOST.to,
    "always builds the probe's host when it has a build script, imported or not (#974)",
    UNITS,
  ),
];

await runTampers(TAMPERS, { root: ROOT });
