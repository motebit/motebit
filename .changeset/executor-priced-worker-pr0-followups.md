---
"motebit": patch
---

Plan steps now stop retrying a refused submission because the refusal is marked where it is read, not because the error message contains "Relay task submission failed" or "HTTP 402" (#923 PR 0 follow-up). This covers both the relay-socket adapter and the HTTP-polling adapter used by `motebit delegate --plan`. A relay refusal, including a 402, is still reported once and never retried. A worker's failed receipt whose text happens to contain either phrase is now retried on another worker, as any other worker failure is.

Relay text is sanitized at more of the places that print it:

- `motebit delegate` and the REPL's `/delegate` sanitize a 402's relay error code, capped at 64 characters. A 402's message is now capped at 200 characters with a "… (N more characters)" suffix, so text such as emoji is no longer cut off at 300 UTF-16 units without the suffix.
- `motebit delegate` sanitizes a discovery failure.
- The REPL sanitizes relay error text for `/discover`, agent-prefix resolution, proposals and deposits, and for a refused device registration in `/connect`.
- `motebit delegate --plan` and the goal scheduler sanitize a step's failure, a plan's failure or held reason, and the scheduler's "awaiting result" line, capped at 500 characters because the relay's reason comes after the step description.
- `delegate --plan` also sanitizes a worker's result summary (capped at 200, as before), a failed sovereign attempt's error, and the task and agent ids it shows (their first 12 characters).

Not every printed string is covered yet. Single-step `motebit delegate` still prints the worker's full result as it is, and the plan title and step descriptions written by the local model are printed as they are. Deferred: sanitizing relay text where the planner and runtime build their error messages, pending a check that the layer rules allow it, and making sure a long step description cannot push the relay's reason past the cap.

New tests cover the sanitizing of relay text printed or returned by `motebit delegate` (including `--plan`), the REPL's `/delegate` and `/connect`, the goal scheduler and `motebit serve --self-test`.
