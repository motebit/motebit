---
"motebit": patch
---

Fix small CLI bugs found in review.

- `motebit run` and `motebit serve` no longer send a served task's receipt with `Authorization: Bearer null` (#1300). Both receipt posts now go through one helper, `postTaskResult`. When there is no operator token and no `device_id` to mint a `task:result` token with, the post is skipped and the daemon logs why, because the relay refuses an unauthenticated receipt anyway.
- Piped input drives the REPL (#1296). When stdin is not a terminal, `\n` is Enter (and `\r\n` is one Enter, even split across reads), so `printf '/quit\n' | motebit` exits; on a terminal the keys are unchanged (Ctrl+J is still not Enter). Lines a script sends before the prompt is ready are kept and read in order when stdin is not a terminal. End of input ends the REPL through the same exit as `/quit`; a final line without a trailing newline is still read first.
- A pipe can never answer a y/n consent question. When stdin is not a terminal, the REPL's `Allow? (y/n)` approval prompt answers no without reading and says why, and it never consumes lines queued before it appeared. The same holds for the subcommand y/n questions read from stdin, which changes scripted runs:
  - `motebit sync retire` / `clear-intent`: a piped answer is now no; `--yes` still acts without asking.
  - `motebit skills run`: a piped answer is now no; `--auto-approve` (or `MOTEBIT_AUTO_APPROVE=1`) still approves without asking.
  - `motebit migrate depart --waive`: it has no `--yes`, so a piped run now always cancels.
  - `motebit seed`: a piped "written down" acknowledgment now records nothing.

  Type-to-confirm gates are out of this change: `motebit restore`'s "Type REPLACE IDENTITY" is read from stdin as before.

- `/proposal <id>` no longer ends the REPL when the relay answers without a field it reads (#1298). Every slash command that reads relay JSON (`/propose`, `/proposals`, `/proposal`, its `accept`/`reject`/`counter` answer, `/discover`, `/delegate <prefix>`, `/deposits`, `/ledger`, and `motebit ledger`) now checks the answer's shape first and prints "Unexpected response from relay (…)" naming the bad field. A discovery answer with some malformed rows keeps its valid rows (so `/delegate <prefix>` still resolves a valid match) and prints how many it skipped. Relay text these commands print goes through `sanitizeRelayText`, and relay-supplied proposal ids are URL-encoded in request paths.
- `motebit doctor` and `motebit smoke reconciliation` read the relay's current treasury-reconciliation answer, `chains[]` with one entry per reconciled chain (#973). They used to expect a single top-level `stats`/`loop_enabled`/`chain`: smoke refused every current relay as "older", and doctor reported "probe failed". Each chain is now judged on its own; the relay's verdict is the worst verdict of a chain whose loop is enabled, and a stale or drifting chain fails the probe. **Output format change:** smoke prints the overall `verdict=…` line once, then one `chain=<id> chain_status=<verdict> treasury=<address>` line per chain, with `treasury=` now inline on the chain line, so `grep verdict=` on smoke's standard output matches only the relay's verdict. Relay values on smoke's and doctor's treasury lines are held to a strict format: a chain id or address holding whitespace, `=` or a quote prints as `(malformed)`, and `current_drift_micro` is printed only when it is an integer string (otherwise `(malformed)`), so relay text cannot forge a key or print escape codes on those lines. When the relay probe itself fails, smoke exits 1 with one sanitized `Error:` line on standard error that may quote the relay's error body.

Each of these fixes, including those made in review, is covered by a test that was seen to fail with the fix removed.
