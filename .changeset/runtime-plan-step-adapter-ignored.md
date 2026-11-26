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
- `@motebit/planner`: `StepDelegationAdapter` gains a required `relayIdentity: { pinKey, publicKey } | null`. A runtime-local step relay table (`PlanStepRelayStore`, duck-typed like the plan lease) records, with a step's first submission and before its `step_started` yield, the relay of the adapter the engine captured; a row is never overwritten. `settleHeldStep`, recovery and `findUnresolvedDelegation` check it: a held step whose row names another relay, or that has no row, is held as `bound_elsewhere` (new optional field on `plan_undetermined`), keeps blocking new plans for its goal, and is never resubmitted or polled elsewhere. A store without the table gets an in-process one (lost on restart, which holds the step). `RelayDelegationConfig` gains `relayIdentity`, `signal` (abort) and a `syncUrl` resolver; after abort, failures are not reported to `onDelegationFailure`. New `PlanEngine.getStepRelay` and `listHeldSteps`. A step that may already have been submitted (Running, or with a row) and finds no adapter installed — an unbind landing between a held step's settle and its re-post — is held, never failed, so its goal stays blocked (#890). A first submission's Running transition and its row are written together through the optional `PlanStepRelayStore.startStepUnderRelay` (one transaction in SQLite, Expo and IndexedDB), else the row first: no crash leaves a Running step without its row. If the row cannot be written (both writes fail, or it does not read back), the step is not marked Running and not submitted: it is held (undetermined) and stays Pending in its Active plan, never failed, and is first-submitted once, under its key, on a later run once the store writes. `findUnresolvedDelegation` now also returns a plan holding a Pending step held before its first submission — one with a row, one marked by that hold (`started_at` on a Pending step, or this process's memory if even that write fails), or a delegated one whose row cannot be read — so a re-run resumes that plan and `createPlan` refuses, instead of a new plan buying its work again. A step relay row the store cannot read fails closed: it matches no adapter and blocks the goal.
- `@motebit/persistence`: migration #55 adds `plan_step_relays` (step id, pin key, pinned public key, recorded at); `SqlitePlanStore.getStepRelay` / `recordStepRelay` (insert-if-absent) / `startStepUnderRelay` (one transaction).
- `@motebit/browser-persistence`: IndexedDB v10 adds the `plan_step_relays` store; `IdbPlanStore` preloads it, writes rows insert-if-absent, and writes a first submission's step and row in one transaction. That transaction is atomic between the two stores but commits after the submit: a tab that closes after the POST and before the commit reloads a Pending step with no row (main has the same exposure).
- `@motebit/web`, `@motebit/mobile`, `@motebit/spatial`: they pass `planSteps` hooks in `bindRelay` and no longer construct an adapter. Web's Disconnect leaves none installed. Mobile re-binds on every socket rebuild with the attempt's first relay key (its plan store gains the mobile v31 `plan_step_relays` table). Spatial now binds (no delegation tool, no taps) under a session counter, and unbinds on Disconnect, on a stale connect, and when it connects elsewhere or with sync off.

Stated costs: a delegated step already held at upgrade has no row, so it stays held and keeps its goal blocked even while its relay is live; it resolves only by sync from a device that recorded it. A goal whose step is held at a relay that is gone for good stays blocked until an owner abandon ships (its own design). Disconnecting while a plan step waits for its result holds the step instead of letting the old adapter keep polling.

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
