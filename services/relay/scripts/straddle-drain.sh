#!/usr/bin/env bash
# #923 PR 3a drain gate (design rev 7.1 §4.6, founder decision B "drain before
# deploy"). Run by .github/workflows/deploy-sync.yml in the `deploy` job,
# BEFORE "Deploy to Fly.io", with the job's FLY_API_TOKEN.
#
# PR 3a gives an unpinned submission new semantics (a routing request holds no
# price). An unpinned PRICED entry admitted under the previous release keeps
# main's semantics, and the drain makes sure none is queued when the new
# release starts. The census (`node /app/dist/scripts/straddle-census.js`,
# PR 3a-0) runs inside the running machine and prints
# `{ db_path, total_rows, blocking_count, blocking: [{ task_id, state }] }`.
#
#   - blocking_count 0: exit 0, the deploy proceeds.
#   - otherwise: poll every STRADDLE_POLL_SECONDS (60) for up to
#     STRADDLE_DRAIN_SECONDS (900 = TTL 10 min + one 60 s cleanup tick +
#     margin); every normally flowing pending entry has left or become
#     `expired_unclaimed` by then. Entries still counted are STUCK: listed by
#     id and state, exit 1 (a renewing claim, an undetermined grant, an
#     answered-but-unsettled claim). The operator re-runs later, resolves them
#     through the existing paths, or overrides.
#   - FAIL CLOSED: any census failure (flyctl/SSH error, non-zero exit, no
#     JSON line, a JSON line that is not a census) fails the step. A count is
#     never assumed.
#   - BOUNDED ATTEMPTS: one census is one `flyctl ssh console` call, run in
#     its own process group. When it outlives its attempt bound the group gets
#     TERM, then KILL after KILL_GRACE (2 s), and the attempt fails with
#     "census timed out after Ns". After EVERY attempt (timed out or not) the
#     group is sent KILL once more, so a child that ignored TERM or was left in
#     the background does not outlive the attempt. A process that moves itself
#     out of the group (setsid, setpgid) is not reached. A memory-starved
#     machine once hung that call until the step's own timeout killed the job
#     with no output at all (run 50609618937).
#   - REMOTE TEXT: flyctl's stderr is kept in a temp file and, on a census
#     failure only, its last 20 lines are printed. That stderr, a rejected
#     census line and stuck task ids reach the log only through remote_text
#     (see there): no remote line can start with `::` or contain `##[`, the
#     two forms the runner reads as workflow commands. The FAILED summary
#     line carries the reason in this script's words only.
#   - Time arithmetic (the step has timeout-minutes 17 = 1020 s). The attempt
#     bound is min(STRADDLE_ATTEMPT_SECONDS (120), time left before
#     STRADDLE_WALL_SECONDS (990) since the script started). A census starts
#     only after a census that came back before the drain deadline, then one
#     poll: so the last one starts at most BOUND + POLL = 900 + 60 = 960 s in
#     and still gets 30 s. Every attempt ends by WALL + KILL_GRACE = 992 s, so
#     the script reports (stuck, failed or clear) inside the 1020 s step
#     instead of being killed silently. Raise POLL, BOUND or the attempt bound
#     only with WALL, and WALL only below the step timeout.
#   - Override: only on `workflow_dispatch`, SKIP_STRADDLE_DRAIN=true with a
#     non-blank SKIP_STRADDLE_DRAIN_REASON. The reason (and a best-effort
#     census) is recorded in the step summary. Skipping is safe for holds:
#     the counted entries settle with main's (pre-#923) attribution.
#
# Inputs (env): FLY_APP (default motebit-sync), EVENT_NAME, SKIP_STRADDLE_DRAIN,
# SKIP_STRADDLE_DRAIN_REASON, GITHUB_STEP_SUMMARY (optional),
# STRADDLE_POLL_SECONDS, STRADDLE_DRAIN_SECONDS, STRADDLE_ATTEMPT_SECONDS,
# STRADDLE_WALL_SECONDS, FLYCTL (default flyctl).
set -uo pipefail

APP="${FLY_APP:-motebit-sync}"
FLYCTL="${FLYCTL:-flyctl}"
POLL="${STRADDLE_POLL_SECONDS:-60}"
BOUND="${STRADDLE_DRAIN_SECONDS:-900}"
ATTEMPT="${STRADDLE_ATTEMPT_SECONDS:-120}"
WALL="${STRADDLE_WALL_SECONDS:-990}"
KILL_GRACE=2
SUMMARY="${GITHUB_STEP_SUMMARY:-/dev/null}"
CENSUS_CMD="node /app/dist/scripts/straddle-census.js"
START="$(date +%s)"
WALL_END=$(( START + WALL ))

summary() { printf '%s\n' "$*" >> "${SUMMARY}"; }

# Scratch space for one census at a time: flyctl's stdout and stderr, the
# timeout marker, the failure reason and the pid of a running flyctl. Removed
# on every exit; a running flyctl group is killed first.
WORK="$(mktemp -d "${TMPDIR:-/tmp}/straddle-drain.XXXXXX")" || {
  echo "::error title=Straddle census failed::could not create a temp directory; the deploy is refused (fail closed)."
  summary "### #923 straddle drain: FAILED (no temp directory; deploy refused)"
  exit 1
}
# shellcheck disable=SC2329 # invoked by the EXIT trap below
cleanup() {
  local p
  for p in "${WORK}/flyctl.pid" "${WORK}/watchdog.pid"; do
    if [ -s "${p}" ]; then kill -KILL -- "-$(cat "${p}")" 2>/dev/null; fi
  done
  rm -rf "${WORK}"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Every piece of REMOTE content that reaches the log (flyctl's stderr, a
# rejected census line, a stuck task id) goes through this filter, in order:
#   1. ANSI escape sequences removed, then every other control character
#      (all of 0x00-0x1f but newline, and 0x7f);
#   2. every "##[" rewritten to "# #[" (the runner reads a legacy command
#      `##[name]` ANYWHERE in a line); done after step 1, so a stripped
#      control character cannot join a "#" and a "#[" into "##[";
#   3. each line prefixed with "  | ", so no line starts with "::".
remote_text() {
  local esc
  esc="$(printf '\033')"
  LC_ALL=C sed -e "s/${esc}\[[0-9;?]*[ -\/]*[@-~]//g" -e "s/${esc}[@-_]//g" \
    | LC_ALL=C tr -d '\000-\011\013-\037\177' \
    | LC_ALL=C sed -e 's/##\[/# #[/g' \
    | sed -e 's/^/  | /'
}

# The last 20 lines of flyctl's stderr, through remote_text.
stderr_tail() {
  if [ -s "${WORK}/stderr" ]; then
    echo "flyctl stderr (last 20 lines):"
    tail -n 20 "${WORK}/stderr" | remote_text
  else
    echo "flyctl stderr: (empty)"
  fi
}

# A census failure: the reason (our words only, kept for the step summary),
# the offending census line if any (remote: through remote_text, never in the
# summary) and flyctl's stderr tail, all on stderr.
census_fail() {
  printf '%s\n' "$1" > "${WORK}/reason"
  echo "$1" >&2
  if [ "$#" -ge 2 ]; then
    echo "census line:" >&2
    printf '%s\n' "$2" | remote_text >&2
  fi
  stderr_tail >&2
  return 1
}

# One census. Prints the census JSON on stdout and returns 0, or prints the
# reason on stderr and returns 1. Never returns 0 without a well-formed census.
census() {
  local out rc line budget pid wpid
  rm -f "${WORK}/stdout" "${WORK}/stderr" "${WORK}/timedout" "${WORK}/reason"
  budget=$(( WALL_END - $(date +%s) ))
  if [ "${budget}" -gt "${ATTEMPT}" ]; then budget="${ATTEMPT}"; fi
  if [ "${budget}" -lt 1 ]; then
    census_fail "census not attempted: no time left before the ${WALL}s wall"
    return 1
  fi
  # Job control on: flyctl and the watchdog each run in their OWN process
  # group, so a kill reaches every child that stays in that group.
  set -m
  "${FLYCTL}" ssh console -a "${APP}" -C "${CENSUS_CMD}" > "${WORK}/stdout" 2> "${WORK}/stderr" < /dev/null &
  pid=$!
  (
    sleep "${budget}"
    : > "${WORK}/timedout"
    kill -TERM -- "-${pid}" 2>/dev/null
    sleep "${KILL_GRACE}"
    kill -KILL -- "-${pid}" 2>/dev/null
  ) > /dev/null 2>&1 < /dev/null &
  wpid=$!
  set +m
  printf '%s\n' "${pid}" > "${WORK}/flyctl.pid"
  printf '%s\n' "${wpid}" > "${WORK}/watchdog.pid"
  wait "${pid}" 2>/dev/null
  rc=$?
  # flyctl has exited; anything still in its group (a child that ignored the
  # watchdog's TERM, or one left in the background after a census) is killed
  # now, on every path, before the watchdog that would have sent KILL is.
  kill -KILL -- "-${pid}" 2>/dev/null || true
  kill -KILL -- "-${wpid}" 2>/dev/null
  wait "${wpid}" 2>/dev/null
  rm -f "${WORK}/flyctl.pid" "${WORK}/watchdog.pid"
  if [ -e "${WORK}/timedout" ]; then
    census_fail "census timed out after ${budget}s (flyctl ssh console to ${APP})"
    return 1
  fi
  if [ "${rc}" -ne 0 ]; then
    census_fail "census command failed (flyctl ssh console exit ${rc})"
    return 1
  fi
  out="$(cat "${WORK}/stdout")"
  # The census line is identified by CONTENT, not shape: every line naming
  # "blocking_count" is a census candidate, whatever precedes it (an ANSI
  # escape, a banner, indentation). Exactly one is required, and that line,
  # trimmed, must parse as ONE JSON object — a "banner {...}" line does not.
  # Anything else is not a census this step can trust: fail closed, never
  # pick one.
  local census_lines
  census_lines="$(printf '%s\n' "${out}" | grep -c '"blocking_count"')"
  if [ "${census_lines}" -ne 1 ]; then
    census_fail "census printed ${census_lines} census lines (exactly 1 required)"
    return 1
  fi
  line="$(printf '%s\n' "${out}" | grep '"blocking_count"' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  if ! printf '%s' "${line}" | jq -se 'length == 1 and (.[0] | type == "object")' > /dev/null 2>&1; then
    census_fail "census line is not one JSON object" "${line}"
    return 1
  fi
  if ! printf '%s' "${line}" | jq -e '
      (.blocking_count | type == "number") and
      (.total_rows | type == "number") and
      (.blocking | type == "array") and
      (.blocking | length) == .blocking_count and
      all(.blocking[]; (.task_id | type == "string") and (.state | type == "string"))
    ' > /dev/null 2>&1; then
    census_fail "census output is not a well-formed census" "${line}"
    return 1
  fi
  printf '%s\n' "${line}"
}

if [ "${SKIP_STRADDLE_DRAIN:-false}" = "true" ]; then
  if [ "${EVENT_NAME:-}" != "workflow_dispatch" ]; then
    echo "::error::skip_straddle_drain is honoured only on workflow_dispatch (event: ${EVENT_NAME:-unset})."
    exit 1
  fi
  reason="$(printf '%s' "${SKIP_STRADDLE_DRAIN_REASON:-}" | tr -d '[:space:]')"
  if [ -z "${reason}" ]; then
    echo "::error::skip_straddle_drain needs skip_straddle_drain_reason: say why the drain is skipped."
    exit 1
  fi
  echo "::warning title=Straddle drain skipped::${SKIP_STRADDLE_DRAIN_REASON}"
  summary "### #923 straddle drain: SKIPPED by operator"
  summary ""
  summary "Reason: ${SKIP_STRADDLE_DRAIN_REASON}"
  summary ""
  summary "Counted entries (if any) settle with main's pre-#923 attribution. Census at skip time:"
  if snapshot="$(census)"; then
    summary '```json'
    summary "${snapshot}"
    summary '```'
  else
    summary "(census unavailable at skip time)"
  fi
  exit 0
fi

deadline=$(( $(date +%s) + BOUND ))
attempt=0
while :; do
  attempt=$((attempt + 1))
  if ! result="$(census)"; then
    echo "::error title=Straddle census failed::The census did not complete, so the deploy is refused (fail closed). Check the running release has PR 3a-0's census (node /app/dist/scripts/straddle-census.js) and that flyctl ssh reaches ${APP}."
    reason="$(head -n 1 "${WORK}/reason" 2>/dev/null)"
    summary "### #923 straddle drain: FAILED (census did not complete; deploy refused): ${reason:-unknown reason}"
    exit 1
  fi
  count="$(printf '%s' "${result}" | jq -r '.blocking_count')"
  echo "attempt ${attempt}: blocking_count=${count}"
  if [ "${count}" = "0" ]; then
    summary "### #923 straddle drain: clear"
    summary '```json'
    summary "${result}"
    summary '```'
    exit 0
  fi
  if [ "$(date +%s)" -ge "${deadline}" ]; then
    break
  fi
  sleep "${POLL}"
done

stuck="$(printf '%s' "${result}" | jq -r '.blocking[] | "\(.task_id) \(.state)"')"
echo "::error title=Straddle drain: stuck entries::${count} unpinned priced entr(y/ies) still queued after the drain bound; the deploy is refused. Re-run later, resolve them (settle, claim_unrecoverable, undetermined-allocation review), or re-dispatch with skip_straddle_drain and a reason."
echo "Stuck entries (task_id state):"
printf '%s\n' "${stuck}" | remote_text
summary "### #923 straddle drain: STUCK (deploy refused)"
summary ""
summary "Entries still counted after the drain bound (task_id state):"
summary '```'
summary "${stuck}"
summary '```'
exit 1
