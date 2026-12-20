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
#   - Override: only on `workflow_dispatch`, SKIP_STRADDLE_DRAIN=true with a
#     non-blank SKIP_STRADDLE_DRAIN_REASON. The reason (and a best-effort
#     census) is recorded in the step summary. Skipping is safe for holds:
#     the counted entries settle with main's (pre-#923) attribution.
#
# Inputs (env): FLY_APP (default motebit-sync), EVENT_NAME, SKIP_STRADDLE_DRAIN,
# SKIP_STRADDLE_DRAIN_REASON, GITHUB_STEP_SUMMARY (optional),
# STRADDLE_POLL_SECONDS, STRADDLE_DRAIN_SECONDS, FLYCTL (default flyctl).
set -uo pipefail

APP="${FLY_APP:-motebit-sync}"
FLYCTL="${FLYCTL:-flyctl}"
POLL="${STRADDLE_POLL_SECONDS:-60}"
BOUND="${STRADDLE_DRAIN_SECONDS:-900}"
SUMMARY="${GITHUB_STEP_SUMMARY:-/dev/null}"
CENSUS_CMD="node /app/dist/scripts/straddle-census.js"

summary() { printf '%s\n' "$*" >> "${SUMMARY}"; }

# One census. Prints the census JSON on stdout and returns 0, or prints the
# reason on stderr and returns 1. Never returns 0 without a well-formed census.
census() {
  local out rc line
  out="$("${FLYCTL}" ssh console -a "${APP}" -C "${CENSUS_CMD}" 2>/dev/null)"
  rc=$?
  if [ "${rc}" -ne 0 ]; then
    echo "census command failed (flyctl ssh console exit ${rc})" >&2
    return 1
  fi
  # The census line is identified by CONTENT, not shape: every line naming
  # "blocking_count" is a census candidate, whatever precedes it (an ANSI
  # escape, a banner, indentation). Exactly one is required, and that line,
  # trimmed, must parse as ONE JSON object — a "banner {...}" line does not.
  # Anything else is not a census this step can trust: fail closed, never
  # pick one.
  local census_lines
  census_lines="$(printf '%s\n' "${out}" | grep -c '"blocking_count"')"
  if [ "${census_lines}" -ne 1 ]; then
    echo "census printed ${census_lines} census lines (exactly 1 required)" >&2
    return 1
  fi
  line="$(printf '%s\n' "${out}" | grep '"blocking_count"' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  if ! printf '%s' "${line}" | jq -se 'length == 1 and (.[0] | type == "object")' > /dev/null 2>&1; then
    echo "census line is not one JSON object: ${line}" >&2
    return 1
  fi
  if ! printf '%s' "${line}" | jq -e '
      (.blocking_count | type == "number") and
      (.total_rows | type == "number") and
      (.blocking | type == "array") and
      (.blocking | length) == .blocking_count and
      all(.blocking[]; (.task_id | type == "string") and (.state | type == "string"))
    ' > /dev/null 2>&1; then
    echo "census output is not a well-formed census: ${line}" >&2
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
    summary "### #923 straddle drain: FAILED (census did not complete; deploy refused)"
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
printf '%s\n' "${stuck}"
summary "### #923 straddle drain: STUCK (deploy refused)"
summary ""
summary "Entries still counted after the drain bound (task_id state):"
summary '```'
summary "${stuck}"
summary '```'
exit 1
