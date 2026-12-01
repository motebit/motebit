---
"@motebit/protocol": minor
"motebit": major
---

A paid hire is ranked on, and pays, one price; the worker it pays is chosen by its owner, never by discovery order. (Published half; the runtime, planner, semiring and web half is `paid-hire-selection-ignored.md`.)

- `@motebit/protocol`: adds `MAX_ACCEPTED_FEE_RATE` (0.05), beside `PLATFORM_FEE_RATE` — the highest relay fee rate a paying client accepts from a relay's signed discovery metadata. The client-side enforcement of the 5% fee: a signed rate above it is refused before anything is priced.
- `motebit`: `delegate --sovereign` now requires `--target`, and refuses a target you have blocked. Both refusals happen before any key is unlocked or any request is sent. A sovereign hire also refuses an amount or fee that is not the worker's price for the exact capability (`price_mismatch`) and a relay fee rate above 5% (`relay_fee_rate_above_cap`).

## Migration

**Before:**

```sh
motebit delegate --sovereign "summarize this paper" --capability web_search
```

paid whichever worker the relay's discovery listed first for the capability.

**After:**

```sh
motebit                       # then, in the REPL:
/discover web_search          # pick a worker
motebit delegate --sovereign "summarize this paper" --capability web_search --target <motebit_id>
```

`--target` is required. A target you have blocked is refused: unblock it first to hire it.

**Why:** discovery order, or a listing priced for another capability, chose who was paid. A worker ranked at one price could be asked for its highest price by the relay, and the one-shot CLI has no first-person ranking to choose among workers. Naming the worker makes the paid counterparty the owner's decision.
