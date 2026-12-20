---
"motebit": patch
---

Plan steps now stop retrying a refused submission because the refusal is marked where it is read, not because the error message contains "Relay task submission failed" or "HTTP 402" (#923 PR 0 follow-up). This covers both the relay-socket adapter and the HTTP-polling adapter used by `motebit delegate --plan`. A relay refusal, including a 402, is still reported once and never retried. A worker's failed receipt whose text happens to contain either phrase is now retried on another worker, as any other worker failure is.

Relay text is sanitized in more places before it is printed. `motebit delegate` and the REPL's `/delegate` now sanitize a 402's relay error code and cap it at 64 characters. `motebit delegate` sanitizes a discovery failure. The REPL sanitizes relay error text for `/discover`, agent-prefix resolution, proposals and deposits. New tests pin the sanitizing of relay text printed or returned by `motebit delegate`, the REPL's `/delegate` and `motebit serve --self-test`.
