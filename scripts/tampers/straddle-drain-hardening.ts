/**
 * #923 drain-gate hardening tamper checks (run 50609618937: a memory-starved
 * prod machine hung `flyctl ssh console`, and the drain step was killed at
 * its 17 min timeout with no output at all).
 *
 * Sites, all in services/relay/scripts/straddle-drain.sh:
 *   - the per-attempt watchdog: the timeout marker, the process-GROUP kill,
 *     the KILL escalation after the grace, the clamp of the attempt bound to
 *     the wall. Red: the hang, ignore-SIGTERM and wall tests.
 *   - flyctl's stderr: captured (not /dev/null), last 20 lines only, shown
 *     on every census failure and never on success. Red: the stderr tests.
 *   - `remote_text`, the one filter every piece of remote content (stderr,
 *     a census line, a stuck task id) passes through before the log: ANSI
 *     stripped, control characters stripped, each line prefixed so it can
 *     never start with `::` (a workflow command). Red: the remote-content
 *     tests.
 *   - the reason in the FAILED summary line, in our words only (never the
 *     remote census line). Red: the hang test and the census-line tests.
 *   - temp-directory cleanup. Red: the hang test's no-leftover check.
 *
 * The drain gate's own rules (fail closed, stuck, override) are covered by
 * scripts/tampers/executor-priced-worker-3a.ts.
 *
 *   node scripts/tampers/straddle-drain-hardening.ts
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const DRAIN = "services/relay/scripts/straddle-drain.sh";
const DRAIN_TEST = "scripts/__tests__/deploy-sync-straddle-drain.test.ts";
const D = "straddle-drain.sh (behaviour, fake flyctl)";

const HANG = `${D} a census that hangs is killed at the attempt bound and fails closed, with the reason, no temp file and no orphan`;
const STDERR = `${D} a flyctl failure prints flyctl's stderr (control characters stripped, never a workflow command)`;
const NOT_OBJECT = `${D} a census line that is not one JSON object reaches the log only stripped and prefixed, never in the summary`;
const NOT_CENSUS = `${D} a census line that is not a well-formed census reaches the log only stripped and prefixed, never in the summary`;

const t = (name: string, from: string, to: string, red: string): TamperEntry => ({
  name,
  edits: [{ file: DRAIN, from, to }],
  test: DRAIN_TEST,
  red,
});

const TAMPERS: TamperEntry[] = [
  // ── The watchdog ────────────────────────────────────────────────────────
  t("watchdog: a timeout is not reported as a timeout", '    : > "${WORK}/timedout"\n', "", HANG),
  t(
    "watchdog: the kill reaches flyctl only, not its process group",
    'kill -TERM -- "-${pid}" 2>/dev/null\n    sleep "${KILL_GRACE}"\n    kill -KILL -- "-${pid}"',
    'kill -TERM "${pid}" 2>/dev/null\n    sleep "${KILL_GRACE}"\n    kill -KILL "${pid}"',
    HANG,
  ),
  t(
    "watchdog: no KILL after the grace",
    '    sleep "${KILL_GRACE}"\n    kill -KILL -- "-${pid}" 2>/dev/null\n',
    "",
    `${D} a census that ignores SIGTERM is killed after the grace, leaving no orphan`,
  ),
  t(
    "watchdog: the attempt bound not clamped to the wall",
    "budget=$(( WALL_END - $(date +%s) ))",
    "budget=$(( WALL_END + 100000 ))",
    `${D} the attempt bound never runs past the wall`,
  ),

  // ── flyctl's stderr ─────────────────────────────────────────────────────
  t(
    "stderr: discarded again",
    '2> "${WORK}/stderr" < /dev/null &',
    "2>/dev/null < /dev/null &",
    STDERR,
  ),
  t(
    "stderr: the tail not bounded to 20 lines",
    'tail -n 20 "${WORK}/stderr"',
    'tail -n 40 "${WORK}/stderr"',
    `${D} only the last 20 lines of flyctl's stderr are printed`,
  ),
  t(
    "stderr: not shown on a malformed census",
    '    census_fail "census printed ${census_lines} census lines (exactly 1 required)"',
    '    echo "census printed ${census_lines} census lines (exactly 1 required)" >&2',
    `${D} a malformed census also shows flyctl's stderr`,
  ),
  t(
    "stderr: printed on success",
    "  printf '%s\\n' \"${line}\"\n}",
    "  stderr_tail >&2\n  printf '%s\\n' \"${line}\"\n}",
    `${D} stderr noise on a clear census is not printed, and the deploy proceeds`,
  ),

  // ── remote_text ─────────────────────────────────────────────────────────
  t(
    "remote_text: ANSI escapes not stripped",
    '  LC_ALL=C sed -e "s/${esc}\\[[0-9;?]*[ -\\/]*[@-~]//g" -e "s/${esc}[@-_]//g" \\\n    | ',
    "  cat \\\n    | ",
    STDERR,
  ),
  t(
    "remote_text: control characters not stripped",
    "    | LC_ALL=C tr -d '\\000-\\011\\013-\\037\\177' \\\n",
    "",
    STDERR,
  ),
  t(
    "remote_text: lines not prefixed (a `::` line becomes a workflow command)",
    "    | sed -e 's/^/  | /'\n",
    "    | cat\n",
    STDERR,
  ),
  t(
    "remote_text: a census line echoed raw",
    "    printf '%s\\n' \"$2\" | remote_text >&2\n",
    "    printf '%s\\n' \"$2\" >&2\n",
    NOT_CENSUS,
  ),
  t(
    "remote_text: a not-one-object census line echoed raw",
    "    printf '%s\\n' \"$2\" | remote_text >&2\n",
    "    printf '%s\\n' \"$2\" >&2\n",
    NOT_OBJECT,
  ),
  t(
    "remote_text: stuck task ids printed raw",
    "printf '%s\\n' \"${stuck}\" | remote_text\n",
    "printf '%s\\n' \"${stuck}\"\n",
    `${D} a stuck task id from the census reaches the log only stripped and prefixed`,
  ),

  // ── The reason, and cleanup ─────────────────────────────────────────────
  t(
    "reason: a remote census line joins the reason (and the summary)",
    '    census_fail "census output is not a well-formed census" "${line}"',
    '    census_fail "census output is not a well-formed census: ${line}"',
    NOT_CENSUS,
  ),
  t("reason: not in the FAILED summary line", ': ${reason:-unknown reason}"', '"', HANG),
  t("cleanup: the temp directory left behind", '  rm -rf "${WORK}"\n', "  :\n", HANG),
];

// Run only when invoked directly, so the entries can be read without running.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  runTampers(TAMPERS, { root: ROOT }).catch((err: unknown) => {
    console.error(err);
    process.exit(2);
  });
}

export { TAMPERS };
