---
"motebit": patch
---

A plan step delegated over the relay socket now stops retrying a refused submission because the refusal is marked where it is read, not because its error message contains "Relay task submission failed" (#923 PR 0 follow-up). A refusal is still reported once and never retried. A worker's failed receipt whose text happens to contain that phrase is now retried on another worker, as any other worker failure is. New tests pin the sanitizing of relay text that `motebit delegate`, the REPL's `/delegate` and `motebit serve --self-test` print or return for a refused submission.
