---
"@motebit/runtime": patch
---

`resolveAndSubmitP2pDelegation` refuses a malformed spend ceiling before it makes any request. A present `maxTotalMicro` that is not a non-negative safe integer (`NaN`, `Infinity`, negative, fractional) now fails `budget_exceeded` before discovery, the paid-intent interlock, pricing or signing. Before, `x > NaN` and `x > Infinity` are false, so the ceiling was skipped and the payment was broadcast. `executeGrantedDelegation` already refused these values with the same code.

With a ceiling set, every relay-resolved leg (worker, fee, executor fee when present) must also be a non-negative safe integer, or the payment refuses `budget_exceeded` before it is built. A pre-flight of worker 5000000 and fee -4000000 sums to 1000000 and passed a sum-only check under a 1000000 ceiling; only the SPL encoder stopped it. The new helper `checkResolvedPaymentAgainstCeiling` holds the per-leg check and the compare, and both the live pre-broadcast check and the granted dry-run quote call it, so the quote and the pay cannot drift. Without a ceiling, nothing changes.

The published-package side (the `parseDollarsToMicro` export and the CLI flag) is in `budget-ceiling.md`.
