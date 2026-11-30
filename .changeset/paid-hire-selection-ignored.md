---
"@motebit/runtime": patch
"@motebit/planner": patch
"@motebit/semiring": patch
"@motebit/web": patch
---

Money-path selection containments (ignored-package half; the published `@motebit/protocol` + `motebit` half is `paid-hire-selection.md`).

- `@motebit/runtime`: one price per hire. `exactPrice` ranks a worker on its entry for the exact capability or not at all (no `pricing[0]` fallback anywhere); the amount the relay asks must be the ranked price and the fee must be `computeP2pFeeMicro` at the relay's signed rate — on the pre-flight fast path too, which now reads the signed rate — else `price_mismatch`. Every signed rate (local origin, federated origin and executor) is capped at `MAX_ACCEPTED_FEE_RATE` (`relay_fee_rate_above_cap`). The spend ceiling is validated and compared inside `resolveP2pPaymentRequest`, at all three priced exits and before the binds; the granted dry run passes `maxTotalMicro` into it. The first-person selector runs on every unpinned set at every door (granted, AI loop, tap); a null result, an unmatched id or a throw is `worker_selection_required`, and so is a discovery set that lists one worker twice (refused whole, before the selector runs), and a pin to a blocked worker is `worker_blocked`. An exact paid tie at the top hires nobody (prices quantised first). None of the new codes degrades to relay mode. The routing transcript is frozen at selection and minted only when the payment is committed, after the send, awaited, never failing the hire.
- `@motebit/planner`: the (disabled) pay-forward adapter ranks and pays the exact-capability per-task price converted with `toMicro` (no default price), refuses a free winner, and pays a fee leg bound to the relay's capped signed rate.
- `@motebit/semiring`: `rankWorkersWithBasis` also returns the full ranking; `topScoreTie` names the workers sharing exactly the top score.
- `@motebit/web`: user copy for `worker_selection_required`, `worker_blocked`, `price_mismatch` and `relay_fee_rate_above_cap`.
