---
"@motebit/runtime": major
"@motebit/planner": major
"@motebit/persistence": minor
"@motebit/browser-persistence": minor
"@motebit/web": patch
"@motebit/mobile": patch
"@motebit/spatial": patch
---

The runtime owns the plan-step adapter, and every delegated plan step carries the relay it was submitted to (design runtime-relay-binding 4b, PR 2). The CLI half is in `cli-plan-step-adapter.md`.

- `@motebit/runtime`: `RelayBinding` gains `planSteps?: PlanStepTransport` — the surface's transport hooks only (`sendRaw`, `onCustomMessage`, `fetch`, `getExplorationDrive`, `onDelegationFailure`, `routingStrategy`), never a URL or a token. `bindRelay` builds and installs the plan engine's `RelayDelegationAdapter` from the binding. A bind that keeps the generation keeps the installed adapter object and swaps in the new hooks; the adapter reads the URL and token from the current binding on each request and refuses once its generation has ended. `unbindRelay`, a new generation, or a same-generation bind without `planSteps` removes and aborts it: no new submission, retry or key rotation starts, pending waits end, and the step is held (undetermined), never failed. A binding whose URL cannot be pinned installs no adapter. New `createPollingDelegationAdapter(opts)` (the `delegate --plan` adapter, built from the binding and aborted with it) and `listHeldPlanSteps()` (read-only: which relay a held step was submitted to, since when). `setDelegationAdapter` now takes a non-relay adapter only — it throws on one that reports a `relayIdentity` — and aborts a runtime-owned adapter before installing. `createSovereignDelegationAdapter` takes no URL: it discovers through the bound relay with the binding's token source (null while unbound). Exports `PlanStepTransport`, `PollingPlanStepOptions`, `HeldPlanStep`, `PlanStepRelayIdentity`.
- `@motebit/planner`: `StepDelegationAdapter` gains a required `relayIdentity: { pinKey, publicKey } | null`. A runtime-local step relay table (`PlanStepRelayStore`, duck-typed like the plan lease) records, with a step's first submission and before its `step_started` yield, the relay of the adapter the engine captured; a row is never overwritten. `settleHeldStep`, recovery and `findUnresolvedDelegation` check it: a held step whose row names another relay, or that has no row, is held as `bound_elsewhere` (new optional field on `plan_undetermined`), keeps blocking new plans for its goal, and is never resubmitted or polled elsewhere. A store without the table gets an in-process one (lost on restart, which holds the step). `RelayDelegationConfig` gains `relayIdentity`, `signal` (abort) and a `syncUrl` resolver; after abort, failures are not reported to `onDelegationFailure`. New `PlanEngine.getStepRelay` and `listHeldSteps`. A step that may already have been submitted (Running, or with a row) and finds no adapter installed — an unbind landing between a held step's settle and its re-post — is held, never failed, so its goal stays blocked (#890). A first submission's Running transition and its row are written together through the optional `PlanStepRelayStore.startStepUnderRelay` (one transaction in SQLite, Expo and IndexedDB), else the row first: no crash leaves a Running step without its row. After those writes the row is read back. If it names the relay, the step is sent. If there is no row and the step is still Pending, the step was never sent, so nothing paid has an unknown outcome: it fails before it starts (`STEP_RELAY_NOT_RECORDED`) and its plan fails, as any step failure does, and the next run of the goal re-plans. If the read-back itself fails, or the step's status cannot be confirmed (the atomic write may have landed), nothing is sent and no failure is written: the step is held (`plan_undetermined`); a Running step then blocks its goal. A step relay row the store cannot read fails closed: it matches no adapter, a Pending step with one is never sent, and a Running step with one blocks its goal. `listHeldSteps` (and `runtime.listHeldPlanSteps()`) is the owner's read-only record: each held step's plan, step, `reason` (`held_elsewhere`, `no_relay_recorded`, `unreadable`, `not_yet_submitted`), relay `pinKey` and `since` (`started_at` for a Running step, `updated_at` for a Pending one), covering every Running step `findUnresolvedDelegation` blocks a goal on that is not bound to the current relay (a delegated step with no row, a row naming another relay, or an unreadable row, which counts as a row), and Pending steps whose row names another relay or is unreadable, so a blocked goal never shows an empty record. `HeldPlanStep.boundElsewhere` is replaced by `reason`. New `describeHeldPlanStep(h, { relayBound })` gives the owner's words: what the step waits for, never an action that ends it, and never "connected now" for a reader with no relay bound.
- `@motebit/persistence`: migration #55 adds `plan_step_relays` (step id, pin key, pinned public key, recorded at); `SqlitePlanStore.getStepRelay` / `recordStepRelay` (insert-if-absent) / `startStepUnderRelay` (one transaction).
- `@motebit/browser-persistence`: IndexedDB v10 adds the `plan_step_relays` store; `IdbPlanStore` preloads it, writes rows insert-if-absent, and writes a first submission's step and row in one transaction. That transaction is atomic between the two stores but commits after the submit: a tab that closes after the POST and before the commit reloads a Pending step with no row (main has the same exposure).
- `@motebit/web`, `@motebit/mobile`, `@motebit/spatial`: they pass `planSteps` hooks in `bindRelay` and no longer construct an adapter. Web's Disconnect leaves none installed. Mobile re-binds on every socket rebuild with the attempt's first relay key (its plan store gains the mobile v31 `plan_step_relays` table). Web's goals panel shows the held-step record above the goal cards (read-only: plan, step, reason, relay and since when, with "reconnect relay <pin>" or "waiting for" guidance and no control that ends a step). Spatial now binds (no delegation tool, no taps) under a session counter, and unbinds on Disconnect, on a stale connect, and when it connects elsewhere or with sync off.

Stated costs: a delegated step already held at upgrade has no row, so it stays held and keeps its goal blocked even while its relay is live; it resolves only by sync from a device that recorded it. A goal whose step is held at a relay that is gone for good stays blocked until an owner abandon ships (its own design). Disconnecting while a plan step waits for its result holds the step instead of letting the old adapter keep polling. Interim limitation (B1): a legitimate relay key rotation strands the steps held under the old key, because a step's row names the pinned key and a new key matches no row; they stay held, and their goals blocked, until authenticated key continuity and a governed recovery exist.

## Migration

`StepDelegationAdapter` requires `relayIdentity`. A non-relay adapter (a test double, a collaborative or sovereign adapter) reports `null`; it may submit a step but never settles a held one.

Before:

```ts
runtime.setDelegationAdapter(
  new RelayDelegationAdapter({ syncUrl, motebitId, authToken, sendRaw, onCustomMessage }),
);
```

After:

```ts
runtime.bindRelay({
  syncUrl,
  authToken,
  tools,
  invokeCapability,
  planSteps: { sendRaw, onCustomMessage, fetch },
});
```

`runtime.createSovereignDelegationAdapter(url, opts)` becomes `runtime.createSovereignDelegationAdapter(opts)` after `bindRelay`. Rationale: the runtime is the one holder of the relay a plan step reaches, so a Disconnect or a relay switch cannot leave a step, a resubmit or a recovery on the old relay.
