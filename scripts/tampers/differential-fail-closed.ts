/**
 * differential-vs-main fail-closed tamper checks (#851, #974) — each fix,
 * removed alone, must turn its case in
 * scripts/__tests__/differential-vs-main.test.ts red:
 *   - #851: a failed probe run, or zero observations, on either side exits 1
 *     (never `✓ … 0 observation(s)` / "0 DIFF");
 *   - a skipped or todo probe test, or a run where no test passed, fails the
 *     side even though vitest exits 0;
 *   - the aperture names the side (base, head, or neither) whose probe
 *     package has no build script;
 *   - a failed pretest, a missing observation file and an unparsable one are
 *     each named failures (exit 1), never a crash or a comparison;
 *   - #974: the probe's host is always built in each tree when it has a build,
 *     so a genuine change in its built entry reads DIFF even when the probe
 *     reaches the entry by a computed path;
 *   - PR #1359's CI failure: a failed side names the THROWN error, de-coloured,
 *     under CI's colour conditions. The extraction (the reporter's structured
 *     message first, ANSI stripped before any parse) and the echo (stripped
 *     before printing) each hold it; colour off in every tree child makes the
 *     output deterministic on top. The end-to-end case can only go red once
 *     colour reaches the probe, so each end-to-end entry also reverts the
 *     colour-off; each layer alone has its own case.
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

function multi(
  name: string,
  edits: { file: string; from: string; to: string }[],
  red: string,
  suite = FX,
): TamperEntry {
  return { name, edits, test: TEST, red: `${suite} ${red}`, only: true };
}

/** The scraped first-error line parses the raw (coloured) text. */
const NO_STRIP_PARSE = {
  file: TREE,
  from: "  const lines = stripAnsi(text)\n    .split(",
  to: "  const lines = text\n    .split(",
};
/** The reporter's structured message is ignored: the text is always scraped. */
const NO_STRUCTURED = {
  file: SCRIPT,
  from: '    typeof recorded === "string"\n',
  to: '    (false as boolean) && typeof recorded === "string"\n',
};
/** Tree children inherit the caller's colour settings. */
const COLOUR_ON = {
  file: TREE,
  from: '  delete env.FORCE_COLOR;\n  env.NO_COLOR = "1";\n',
  to: "",
};
/** The failed run's output is echoed with its escapes. */
const NO_STRIP_ECHO = {
  file: SCRIPT,
  from: '    console.error(stripAnsi(stdout).split("\\n").slice(-25).join("\\n"));\n    console.error(stripAnsi(stderr).split("\\n").slice(-10).join("\\n"));',
  to: '    console.error(stdout.split("\\n").slice(-25).join("\\n"));\n    console.error(stderr.split("\\n").slice(-10).join("\\n"));',
};
const CI_COLOUR =
  "under CI's colour conditions a failed probe still names the thrown error on each side, and nothing printed carries an ANSI escape";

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
    "    return { failure: `the pretest failed: ${firstErrorLine(msg)}` };",
    "    if (false as boolean) return { failure: `the pretest failed: ${firstErrorLine(msg)}` };",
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
  // --- vitest exit 0 is not "every check ran" ---------------------------------
  entry(
    "a skipped real check beside a passing one accepted",
    SCRIPT,
    "  if (c.skipped > 0) why.push(`${c.skipped} skipped test(s)`);",
    "  if ((false as boolean) && c.skipped > 0) why.push(`${c.skipped} skipped test(s)`);",
    "a skipped real check beside a passing one exits 1 on both sides: vitest's exit 0 is not every check run",
  ),
  entry(
    "a run where no test passed accepted (all skipped, module-scope observations)",
    SCRIPT,
    '  if (c.passed === 0) why.push("no test passed");',
    '  if ((false as boolean) && c.passed === 0) why.push("no test passed");',
    "every test skipped, with observations written at module scope, exits 1: no test passed",
  ),
  entry(
    "the test counts never consulted (all skipped, module-scope observations)",
    SCRIPT,
    "  if (notRun != null) return { failure: notRun };",
    "  if ((false as boolean) && notRun != null) return { failure: notRun };",
    "every test skipped, with observations written at module scope, exits 1: no test passed",
  ),
  entry(
    "a todo beside a passing check accepted",
    SCRIPT,
    "  if (c.todo > 0) why.push(`${c.todo} todo test(s)`);",
    "  if ((false as boolean) && c.todo > 0) why.push(`${c.todo} todo test(s)`);",
    "a todo beside a passing check exits 1 on both sides",
  ),
  // --- the aperture names the side without a build ------------------------------
  entry(
    "the aperture checks only the base tree for the probe package's build",
    SCRIPT,
    "  const headLacks = !a.headFromWorkingTree && !a.builtHead.includes(host);",
    "  const headLacks = (false as boolean) && !a.builtHead.includes(host);",
    "the aperture names the side whose probe package has no build script",
  ),
  // --- PR #1359's CI failure: coloured probe output ------------------------------
  multi(
    "the ANSI-robust extraction reverted, with colour reaching the probe (the CI failure)",
    [NO_STRIP_PARSE, NO_STRUCTURED, COLOUR_ON],
    CI_COLOUR,
  ),
  multi(
    "the failed run's output echoed with its escapes, with colour reaching the probe",
    [NO_STRIP_ECHO, COLOUR_ON],
    CI_COLOUR,
  ),
  multi(
    "the scraped first error parses the coloured text (unit)",
    [NO_STRIP_PARSE],
    "the first error line of coloured vitest output is the thrown error's message, de-coloured",
    UNITS,
  ),
  multi(
    "the reporter's structured message ignored: a logged decoy line wins",
    [NO_STRUCTURED],
    "the first error is the thrown error's message, never an earlier logged line that reads like one",
  ),
  multi(
    "tree children inherit the caller's colour (unit)",
    [COLOUR_ON],
    "every child in a tree runs with colour off, whatever the caller's FORCE_COLOR",
    UNITS,
  ),
  entry(
    "a failed tree command's output kept coloured in its error",
    TREE,
    '  const tail = stripAnsi(out).split("\\n")',
    '  const tail = out.split("\\n")',
    "a failed tree command's error carries its output de-coloured",
    UNITS,
  ),
];

await runTampers(TAMPERS, { root: ROOT });
