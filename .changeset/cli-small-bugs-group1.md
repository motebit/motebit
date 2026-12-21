---
"motebit": patch
---

Fix small CLI bugs found in review.

- `motebit run` and `motebit serve` no longer send a served task's receipt with `Authorization: Bearer null` (#1300). Both receipt posts now go through one helper, `postTaskResult`. When there is no operator token and no `device_id` to mint a `task:result` token with, the post is skipped and the daemon logs why, because the relay refuses an unauthenticated receipt anyway.
- Piped input drives the REPL (#1296). `\n` is Enter (and `\r\n` is one Enter, even split across reads), so `printf '/quit\n' | motebit` exits. Lines a script sends before the prompt is ready are kept and read in order when stdin is not a terminal. End of input ends the REPL through the same exit as `/quit`; a final line without a trailing newline is still read first.
- `/proposal <id>` no longer ends the REPL when the relay answers without a field it reads (#1298). Every slash command that reads relay JSON (`/propose`, `/proposals`, `/proposal`, its `accept`/`reject`/`counter` answer, `/discover`, `/delegate <prefix>`, `/deposits`, `/ledger`, and `motebit ledger`) now checks the answer's shape first and prints "Unexpected response from relay (…)" naming the bad field. Relay text these commands print goes through `sanitizeRelayText`, and relay-supplied proposal ids are URL-encoded in request paths.
