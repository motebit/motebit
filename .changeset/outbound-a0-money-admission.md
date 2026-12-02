---
"motebit": patch
---

A money tool's spend is now committed at the last step before its handler runs, so a call refused after the decision spends no ceiling and no nonce (outbound-sensitivity containment, F3-core).

Before, `executeToolGated` and the AI loop charged the grant's ceiling and nonce first, then dispatched; a tier rise, an `unregister`, a definition swap, or a model or presence change in between refused a call whose authority was already spent. They now only prepare (check and dry-run), and the registry's money guard commits with the store's synchronous `tryConsumeSync` as the last step before the handler. Every refusal there is a marked refusal recorded as denied, including a SQLite `SQLITE_BUSY*` conflict between two processes sharing `motebit.db`. A decided money call never carries into a later turn: the loop's decisions are bound to the turn and grant and discarded at turn end, and a capability presented in another turn is refused as stale. The rail seam (`moneyBinding: "late"`) meters exactly as before.
