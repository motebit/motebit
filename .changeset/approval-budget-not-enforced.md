---
"motebit": patch
---

The approval prompt no longer promises a spend ceiling that nothing enforces. When the REPL was started with `--budget`, a paid hire's approval said "Amount: the worker's listing price, capped at $X by --budget". No payment path in the REPL checks that value, so the cap did not exist. The line now reads "Amount: set by the worker's listing at hire time. --budget $X is not enforced at payment time." Without `--budget` it reads "Amount: set by the worker's listing at hire time (no --budget set)."

The `motebit delegate --budget` help text and the CLI README now say what the flag does: with `--sovereign` it is a spend ceiling, fees included, checked before payment; otherwise it is only a price hint passed to discovery (default 10) and is not checked at payment. The old text ("Max spend in USD (default: from listing price)") claimed a cap on every path and a default that does not exist.

Text only (help, README, the prompt, and a source comment that called the REPL value a ceiling). No behaviour changes.
