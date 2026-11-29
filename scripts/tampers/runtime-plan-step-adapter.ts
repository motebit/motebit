/**
 * Tamper checks for "the runtime owns the plan-step adapter; steps carry
 * their relay" (design runtime-relay-binding 4b rev 10.1, PR 2: §2 "End-game
 * shape", §3 changes 2–6, §4). Each entry removes one piece of the fix and
 * must turn a BEHAVIOUR test red:
 *
 *   - planner: the held-step settle check, the recovery check, the submit
 *     checks, the row written before the step_started yield, the row never
 *     overwritten, findUnresolvedDelegation reading the row, the adapter's
 *     abort (never conclusive, no failure report), the abort-aware wait, the
 *     adapter's relay identity, and a step's relay being its pin key AND its
 *     pinned public key (`sameStepRelay`);
 *   - persistence / browser-persistence: the insert-if-absent row, the
 *     migration's table, the IndexedDB preload and cache;
 *   - runtime: bindRelay installing / unbindRelay aborting / a new
 *     generation aborting the adapter, the same-generation keep and hook
 *     swap, the token read from the current binding, a same-generation bind
 *     without planSteps, the unpinnable refusal, setDelegationAdapter's
 *     abort and its refusal of a relay adapter, the polling adapter owned
 *     (aborted by unbind) and minting a submit token per submission;
 *   - surfaces: web's planSteps and session guard; mobile's rebind per
 *     socket, first relay key and session fetch; spatial's entry unbind,
 *     session guard, Disconnect unbind and bump, and tools:false;
 *   - CLI: the unbound-REPL and daemon/serve capabilities bindings, serve's
 *     call site, delegate --plan's 402 text;
 *   - the gate: A1 (identifiers, runtime-exported aliases), A3 (any key,
 *     the string spelled, an assignment to the property, packages/ in
 *     scope), A6, A7, A8 (a PlanEngine's setDelegationAdapter, by the
 *     file's own bindings);
 *   - cold-review fixes: a re-post that finds no adapter in the gap after
 *     settleHeldStep is held, never failed (engine and runtime sweeps); a
 *     first submission's Running write and its row commit together (the
 *     engine's atomic call and row-first fallback; IndexedDB, SQLite and
 *     Expo single transactions);
 *   - founder decision D1: a step whose row cannot be written fails before
 *     it is sent (engine and runtime goal path), an optional one is
 *     skipped, and an unconfirmable read-back (the row or the status
 *     unreadable) holds without sending or failing; an unreadable row fails
 *     closed;
 *   - founder decision A1: the held-step view's reasons, filter and
 *     since-when; the CLI record (its call site in `goal list`, its
 *     record-only delegation test, its guidance) and the web goals panel
 *     (its call site in `renderGoals`, its guidance).
 *
 * Not tampered, and why: the slot's listener clear and unsubscribe at
 * teardown, the adapter's loop-start abort check, its fetch refusal after
 * abort, and the polling adapter's own abort checks are each backed by
 * another check (an aborted wait resolves at once; the runtime's fetch
 * wrapper refuses on a generation mismatch), so removing one alone is not
 * observable — defense in depth, not a gap in the tests.
 *
 *   node scripts/tampers/runtime-plan-step-adapter.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const ENGINE = "packages/planner/src/plan-engine.ts";
const ADAPTER = "packages/planner/src/delegation-adapter.ts";
const MEMSTORE = "packages/planner/src/types.ts";
const SQLITE = "packages/persistence/src/index.ts";
const MIGRATIONS = "packages/persistence/src/migrations-registry.ts";
const IDB = "packages/browser-persistence/src/plan-store.ts";
const RUNTIME = "packages/runtime/src/motebit-runtime.ts";
const OWNER = "packages/runtime/src/plan-step-adapter.ts";
const WEB = "apps/web/src/web-app.ts";
const MOBILE = "apps/mobile/src/sync-controller.ts";
const SPATIAL = "apps/spatial/src/sync-controller.ts";
const REPL = "apps/cli/src/repl-relay.ts";
const CAPBIND = "apps/cli/src/capabilities-relay-binding.ts";
const DAEMON = "apps/cli/src/daemon.ts";
const DELEGATE = "apps/cli/src/subcommands/delegate.ts";
const GATE = "scripts/check-runtime-single-relay-binding.ts";

const T_TABLE = "src/__tests__/step-relay-table.test.ts";
const T_SQL = "src/__tests__/plan-step-relays.test.ts";
const T_IDB = "src/__tests__/plan-step-relays.test.ts";
const T_OWN = "src/__tests__/plan-step-adapter-ownership.test.ts";
const T_WEB = "src/__tests__/sync-refresh-socket.test.ts";
const T_MOB = "src/__tests__/relay-binding-attempt.test.ts";
const T_MOBSCAN = "src/__tests__/relay-transport-scan.test.ts";
const T_SPA = "src/__tests__/relay-binding-plan-steps.test.ts";
const T_CAP = "src/__tests__/capabilities-read-binding.test.ts";
const T_WIRE = "src/__tests__/plan-step-wiring-4b.test.ts";
const T_GATE = "scripts/__tests__/check-runtime-single-relay-binding.test.ts";

const HELD = "held steps across a rebind (submitted at A, now bound to B)";
const NOROW = "steps with no table row (synced, or from before the migration)";
const TIMING = "row timing";
const ABORT = "an aborted adapter mid-step";
const ROW = "the row is the step's relay, whatever else changes";
const BIND = "bindRelay builds and installs the plan-step adapter";
const UNBIND = "unbind and a new generation remove and abort the adapter";
const KEEP = "a same-generation bindRelay keeps the adapter (#816)";
const SETDA = "setDelegationAdapter is for non-relay adapters";
const POLL = "createPollingDelegationAdapter (delegate --plan)";
const WEB4B = "design 4b: the runtime owns the web plan-step adapter";
const MOB4B = "mobile: the runtime's plan-step adapter follows the attempt's socket (design 4b)";
const SPA1 = "spatial: the relay binding follows the settings (design 4b)";
const SPA2 = "spatial: a stale connect binds nothing";
const SPA3 = "spatial: Disconnect leaves nothing bound";
const GATE4B_F3 =
  "check-runtime-single-relay-binding 4b F3: no alias, subclass or computed key escapes";
const GAP = "the adapter vanishes in the gap after settleHeldStep says resubmit";
const RT_GAP = "unbindRelay in the gap after settleHeldStep says resubmit (#890)";
const ORDER = "the row and the Running transition are never split the wrong way (F4a)";
const EXPO = "apps/mobile/src/adapters/expo-sqlite.ts";
const T_EXPO = "src/__tests__/expo-plan-step-relays.test.ts";
const GATE4B =
  "check-runtime-single-relay-binding 4b: only the runtime builds a relay plan-step adapter";
const T_HOLD = "src/__tests__/plan-row-write-hold.test.ts";
const RTD1 =
  "D1: a step whose relay row cannot be written fails before it is sent (runtime goal path)";
const D1 = "D1: a step whose relay row cannot be written fails before it is sent";
const A1 = "A1: the owner's held-step view";
const RUNNER = "scripts/lib/tamper-runner.ts";
const T_RUNNER_OFFLINE = "scripts/__tests__/tamper-runner.offline.test.ts";
const STEP_RELAY = "packages/planner/src/step-relay.ts";
const KEYED = "the step's relay is its pin key AND its pinned public key";
const CLI_GOALS = "apps/cli/src/subcommands/goals.ts";
const T_CLI_GOALS = "src/__tests__/goal-list-held.test.ts";
const WEB_PANELS = "apps/web/src/ui/gated-panels.ts";
const T_WEB_PANEL = "src/__tests__/goals-panel-held.test.ts";
const CLI_HELD = "apps/cli/src/held-steps.ts";
const T_CLI_HELD = "src/__tests__/held-steps.test.ts";
const WEB_HELD = "apps/web/src/ui/held-steps.ts";
const T_WEB_HELD = "src/__tests__/held-steps-section.test.ts";
const GATE4B_R2 =
  "check-runtime-single-relay-binding 4b r2: A3 covers packages/; A8 a PlanEngine's setDelegationAdapter";

const MAY_POST_BEFORE =
  "          if (!this.mayPost(step.step_id, isRepost, capturedIdentity)) {\n            yield this.boundElsewhereChunk(plan, step);\n            return;\n          }\n          const hadRow";
const MAY_POST_AFTER =
  "          // aborted, so it sends nothing).\n          if (!this.mayPost(step.step_id, isRepost, capturedIdentity)) {\n            yield this.boundElsewhereChunk(plan, step);\n            return;\n          }\n";

const TAMPERS: TamperEntry[] = [
  // ── planner: the step relay table in the engine ──
  {
    name: "settleHeldStep polls a held step through an adapter of another relay",
    edits: [
      {
        file: ENGINE,
        from: '    if (!this.stepBoundTo(step.step_id, adapter)) {\n      yield this.boundElsewhereChunk(plan, step);\n      return { kind: "held" };\n    }\n',
        to: "",
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${HELD} with a task id: not polled at B (resume or recovery)`,
  },
  {
    name: "recovery polls a held step at another relay",
    edits: [
      {
        file: ENGINE,
        from: "        // Polled only at the relay it was submitted to (design 4b §2).\n        if (!this.stepBoundTo(step.step_id, adapter)) continue;\n",
        to: "",
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${NOROW} with a task id: held, never polled (resume or recovery)`,
  },
  {
    name: "the submit checks removed: a step with another relay's row is submitted here",
    edits: [
      { file: ENGINE, from: MAY_POST_BEFORE, to: "          const hadRow" },
      { file: ENGINE, from: MAY_POST_AFTER, to: "          // aborted, so it sends nothing).\n" },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${ROW} a Pending step whose row names another relay is never submitted through this adapter`,
  },
  {
    name: "the row is written after the step_started yield, not before it",
    edits: [
      {
        file: ENGINE,
        from: "            const outcome = this.startUnderRelay(\n              step.step_id,\n              running,\n              capturedIdentity,\n              firstSubmittedAt,\n            );\n",
        to: '            this.store.updateStep(step.step_id, running);\n            const outcome: string = "started";\n',
      },
      {
        file: ENGINE,
        from: "          // Synchronously immediately before the submission: a step that has\n",
        to: "          if (!hadRow && !isRepost && capturedIdentity != null) {\n            this.recordStepRelay(step.step_id, capturedIdentity, firstSubmittedAt);\n          }\n          // Synchronously immediately before the submission: a step that has\n",
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${TIMING} the row is written before the step_started yield`,
  },
  {
    name: "no row written at all: an abort at step_started can never be resubmitted",
    edits: [
      {
        file: ENGINE,
        from: "            const outcome = this.startUnderRelay(\n              step.step_id,\n              running,\n              capturedIdentity,\n              firstSubmittedAt,\n            );\n",
        to: '            this.store.updateStep(step.step_id, running);\n            const outcome: string = "started";\n',
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${TIMING} abort at step_started, then resume: resubmitted once, to the same relay, under the same key (regression guard)`,
  },
  {
    name: "the in-memory store overwrites an existing row",
    edits: [
      { file: MEMSTORE, from: "    if (this.stepRelays.has(record.step_id)) return;\n", to: "" },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${TIMING} an existing row is never overwritten with a different identity`,
  },
  {
    name: "findUnresolvedDelegation ignores the row (local capability now present)",
    edits: [
      {
        file: ENGINE,
        from: "(this.isDelegatedStep(step) || this.mayHaveRow(step.step_id))",
        to: "this.isDelegatedStep(step)",
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${ROW} a held step with a row keeps blocking its goal even when this device now has the capability`,
  },
  {
    name: "an aborted adapter's failure is reported and retried",
    edits: [
      {
        file: ADAPTER,
        from: "        if (this.aborted) throw new DelegationUndeterminedError(step.description, err);\n",
        to: "",
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${ABORT} the step is held (undetermined), not failed; no retry, no failure report; the goal stays blocked`,
  },
  {
    name: "a failed receipt after the abort rotates the key",
    edits: [
      {
        file: ADAPTER,
        from: "        if (this.aborted) throw new DelegationUndeterminedError(step.description, err);\n",
        to: "",
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${ABORT} a failed receipt that arrives after the abort rotates nothing: the key and the task id are kept`,
  },
  {
    name: "a pending wait ignores the abort (an unbound step hangs on the old relay's frame)",
    edits: [
      {
        file: ADAPTER,
        from: '      signal?.addEventListener("abort", onAbort, { once: true });\n',
        to: "",
      },
      { file: ADAPTER, from: "    if (this.aborted) return Promise.resolve(null);\n", to: "" },
    ],
    pkg: "@motebit/runtime",
    test: T_OWN,
    red: `${UNBIND} unbind mid-step: the step is held (undetermined), not failed; nothing more reaches A; no failure report; the goal stays blocked`,
    rebuild: ["@motebit/planner"],
  },
  {
    name: "the relay adapter reports no relay identity (no rows written)",
    edits: [
      {
        file: ADAPTER,
        from: "    this.relayIdentity = config.relayIdentity ?? null;\n",
        to: "    this.relayIdentity = null;\n",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_OWN,
    red: `${UNBIND} a rebind to B aborts A's adapter; B's failed task_result frame for A's task never reaches the A wait (no rotation, task id kept)`,
    rebuild: ["@motebit/planner"],
  },

  {
    name: "a re-post that finds no adapter is failed (the goal opens to a second paid plan)",
    edits: [
      {
        file: ENGINE,
        from: "            !delegationAdapter &&\n            (step.status === StepStatus.Running || this.mayHaveRow(step.step_id))\n",
        to: "            !delegationAdapter &&\n            false\n",
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${GAP} at every microtask depth 0–119 the held step stays held (never Failed) and its goal stays blocked`,
  },
  {
    name: "a re-post that finds no adapter is failed (runtime: unbindRelay in the gap)",
    edits: [
      {
        file: ENGINE,
        from: "            !delegationAdapter &&\n            (step.status === StepStatus.Running || this.mayHaveRow(step.step_id))\n",
        to: "            !delegationAdapter &&\n            false\n",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_OWN,
    red: `${RT_GAP} at every microtask depth 0–119 the held step stays held (never Failed) and its goal stays blocked`,
    rebuild: ["@motebit/planner"],
  },
  {
    name: "the fallback writes the Running transition before the row",
    edits: [
      {
        file: ENGINE,
        from: "    this.recordStepRelay(stepId, identity, at);\n",
        to: "    this.store.updateStep(stepId, running);\n    this.recordStepRelay(stepId, identity, at);\n",
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${ORDER} a store without the atomic write gets the row FIRST, then the Running transition`,
  },
  {
    name: "the engine ignores the store's atomic write",
    edits: [
      {
        file: ENGINE,
        from: "        store.startStepUnderRelay(stepId, running, {\n",
        to: "        void ({\n",
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${ORDER} a store with startStepUnderRelay gets one write for both`,
  },
  {
    name: "IndexedDB writes the Running transition and the row in two transactions",
    edits: [
      {
        file: IDB,
        from: '    const tx = this.db.transaction(["plan_steps", "plan_step_relays"], "readwrite");\n    if (writeRow) {\n      const req = tx.objectStore("plan_step_relays").add({ ...record });',
        to: '    const tx = this.db.transaction(["plan_steps"], "readwrite");\n    if (writeRow) {\n      const req = this.db.transaction("plan_step_relays", "readwrite").objectStore("plan_step_relays").add({ ...record });',
      },
    ],
    pkg: "@motebit/browser-persistence",
    test: T_IDB,
    red: "IdbPlanStore.startStepUnderRelay (F4a) writes the Running transition and the row in ONE transaction over both stores, and both survive a reload",
  },
  {
    name: "SQLite's start write is not one transaction (the row survives a failed Running write)",
    edits: [
      {
        file: SQLITE,
        from: "    this.db.transaction(() => {\n      this.recordStepRelay(record);\n      this.updateStep(stepId, updates);\n    });\n",
        to: "    this.recordStepRelay(record);\n    this.updateStep(stepId, updates);\n",
      },
    ],
    pkg: "@motebit/persistence",
    test: T_SQL,
    red: "SqlitePlanStore.startStepUnderRelay (F4a) commits the Running transition and the row together, or neither",
  },
  {
    name: "Expo's start write is not one transaction",
    edits: [
      {
        file: EXPO,
        from: '    this.db.execSync("BEGIN");\n    try {\n      this.recordStepRelay(record);\n      this.updateStep(stepId, updates);\n      this.db.execSync("COMMIT");\n    } catch (err: unknown) {\n      this.db.execSync("ROLLBACK");\n      throw err;\n    }\n',
        to: "    this.recordStepRelay(record);\n    this.updateStep(stepId, updates);\n",
      },
    ],
    pkg: "@motebit/mobile",
    test: T_EXPO,
    red: "ExpoPlanStore step relay table (mobile v31) startStepUnderRelay commits the Running transition and the row together, or neither",
  },

  // ── persistence ──
  {
    name: "SQLite replaces an existing step relay row",
    edits: [
      {
        file: SQLITE,
        from: "`INSERT OR IGNORE INTO plan_step_relays (step_id, pin_key, public_key, recorded_at) VALUES (?, ?, ?, ?)`",
        to: "`INSERT OR REPLACE INTO plan_step_relays (step_id, pin_key, public_key, recorded_at) VALUES (?, ?, ?, ?)`",
      },
    ],
    pkg: "@motebit/persistence",
    test: T_SQL,
    red: "plan_step_relays (migration #55) records a step's relay once and never overwrites it",
  },
  {
    name: "migration #55 creates no plan_step_relays table",
    edits: [
      {
        file: MIGRATIONS,
        from: "      `CREATE TABLE IF NOT EXISTS plan_step_relays (",
        to: "      `CREATE TABLE IF NOT EXISTS plan_step_relays_unused (",
      },
    ],
    pkg: "@motebit/persistence",
    test: T_SQL,
    red: "plan_step_relays (migration #55) a database at v54 upgrades: the table appears, existing steps have no row",
  },
  {
    name: "IndexedDB preload drops the step relay rows",
    edits: [
      {
        file: IDB,
        from: "      if (this._steps.has(r.step_id)) this._stepRelays.set(r.step_id, r);\n",
        to: "",
      },
    ],
    pkg: "@motebit/browser-persistence",
    test: T_IDB,
    red: "IdbPlanStore step relay table records once, never overwrites, and survives a reload",
  },
  {
    name: "IndexedDB cache overwrites an existing row",
    edits: [{ file: IDB, from: "    if (this._stepRelays.has(record.step_id)) return;\n", to: "" }],
    pkg: "@motebit/browser-persistence",
    test: T_IDB,
    red: "IdbPlanStore step relay table records once, never overwrites, and survives a reload",
  },

  // ── runtime: the adapter follows the binding ──
  {
    name: "bindRelay installs no plan-step adapter",
    edits: [{ file: RUNTIME, from: "    this._planStepAdapter.onBind(snapshot);\n", to: "" }],
    pkg: "@motebit/runtime",
    test: T_OWN,
    red: `${BIND} a plan step reaches the bound relay and completes from a frame on the surface's socket`,
  },
  {
    name: "unbindRelay leaves the adapter installed and running",
    edits: [{ file: RUNTIME, from: "    this._planStepAdapter.onUnbind();\n", to: "" }],
    pkg: "@motebit/runtime",
    test: T_OWN,
    red: `${UNBIND} unbind mid-step: the step is held (undetermined), not failed; nothing more reaches A; no failure report; the goal stays blocked`,
  },
  {
    name: "a new generation keeps the old adapter and its listeners",
    edits: [
      {
        file: OWNER,
        from: "    if (s != null && s.generation !== snapshot.generation) this.teardown();\n",
        to: "",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_OWN,
    red: `${UNBIND} a rebind to B aborts A's adapter; B's failed task_result frame for A's task never reaches the A wait (no rotation, task id kept)`,
  },
  {
    name: "a same-generation bind replaces the adapter (#816)",
    edits: [
      {
        file: OWNER,
        from: "        this.swapTransport(kept, snapshot.planSteps);\n        return;\n      }\n",
        to: "        this.teardown();\n      }\n",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_OWN,
    red: `${KEEP} keeps the installed adapter object; a wait begun on the old socket hears the new one; the next submit uses the new token source`,
  },
  {
    name: "a same-generation bind keeps the old socket's hooks",
    edits: [
      {
        file: OWNER,
        from: "        this.swapTransport(kept, snapshot.planSteps);\n        return;\n",
        to: "        return;\n",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_OWN,
    red: `${KEEP} keeps the installed adapter object; a wait begun on the old socket hears the new one; the next submit uses the new token source`,
  },
  {
    name: "the kept adapter mints from the first binding's token source",
    edits: [
      {
        file: OWNER,
        from: "      authToken: async (audience: TokenAudience) => live().authToken(audience),\n",
        to: "      authToken: async (audience: TokenAudience) => snapshot.authToken(audience),\n",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_OWN,
    red: `${KEEP} keeps the installed adapter object; a wait begun on the old socket hears the new one; the next submit uses the new token source`,
  },
  {
    name: "a same-generation bind without planSteps keeps the adapter",
    edits: [
      {
        file: OWNER,
        from: "        if (snapshot.planSteps == null) {\n          this.teardown();\n          return;\n        }\n        this.swapTransport",
        to: "        if (snapshot.planSteps == null) return;\n        this.swapTransport",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_OWN,
    red: `${UNBIND} a same-generation bind without planSteps removes and aborts the adapter`,
  },
  {
    name: "an unpinnable relay gets a plan-step adapter (identified by its raw URL)",
    edits: [
      {
        file: OWNER,
        from: "    const identity = relayIdentityOf(snapshot);\n    // An unpinnable relay gets no plan-step adapter at all.\n    if (identity == null) return;\n",
        to: "    const identity = relayIdentityOf(snapshot) ?? { pinKey: snapshot.syncUrl, publicKey: null };\n",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_OWN,
    red: `${BIND} a binding whose URL cannot be pinned installs no adapter: nothing is submitted, polled or resubmitted`,
  },
  {
    name: "setDelegationAdapter leaves the runtime-owned adapter running",
    edits: [{ file: RUNTIME, from: "    this._planStepAdapter.release();\n", to: "" }],
    pkg: "@motebit/runtime",
    test: T_OWN,
    red: `${SETDA} aborts and forgets a runtime-owned adapter before installing the caller's`,
  },
  {
    name: "setDelegationAdapter accepts a relay adapter",
    edits: [
      {
        file: RUNTIME,
        from: "    if (adapter != null && adapter.relayIdentity != null) {",
        to: "    if (adapter != null && adapter.relayIdentity === undefined) {",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_OWN,
    red: `${SETDA} refuses an adapter that reports a relay identity`,
  },
  {
    name: "the polling adapter is not runtime-owned (unbind does not abort it)",
    edits: [
      {
        file: OWNER,
        from: '    this.slot = {\n      generation: snapshot.generation,\n      kind: "polling",',
        to: '    const unowned: Slot = {\n      generation: snapshot.generation,\n      kind: "polling",',
      },
      {
        file: OWNER,
        from: "    this.deps.install(adapter);\n    return adapter;",
        to: "    void unowned;\n    this.deps.install(adapter);\n    return adapter;",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_OWN,
    red: `${POLL} is built from the binding: per-submit token, the binding's relay identity, the bound relay; aborted by unbind`,
  },
  {
    name: "the polling adapter mints no task:submit token for its submission",
    edits: [
      {
        file: OWNER,
        from: '    const submitHeaders = await headers("task:submit", true);\n',
        to: '    const submitHeaders = await headers("task:query", true);\n',
      },
    ],
    pkg: "@motebit/runtime",
    test: T_OWN,
    red: `${POLL} is built from the binding: per-submit token, the binding's relay identity, the bound relay; aborted by unbind`,
  },

  // ── web ──
  {
    name: "web binds without planSteps (no adapter for its plan steps)",
    edits: [{ file: WEB, from: "        planSteps,\n      });\n", to: "      });\n" }],
    pkg: "@motebit/web",
    test: T_WEB,
    red: `${WEB4B} Disconnect, then a plan step: nothing stays installed and no request reaches the relay`,
  },
  {
    name: "web's bind ignores the session guard (a stale startSync swaps its hooks in)",
    edits: [
      {
        file: WEB,
        from: "    if (session === this._syncSession) {\n      this.runtime.bindRelay({",
        to: "    if (session === session) {\n      this.runtime.bindRelay({",
      },
    ],
    pkg: "@motebit/web",
    // The stale-hooks test in T_WEB holds the first key fetch, which does not
    // isolate this guard; the switch test holds A's key fetch past Connect B.
    test: "src/__tests__/relay-binding-switch.test.ts",
    red: "web relay switch (Connect A, Disconnect, Connect B) Connect B while Connect A is still fetching A's key: everything stays on B",
  },

  // ── mobile ──
  {
    name: "mobile binds once per attempt (a rebuilt socket's frames never reach the wait)",
    edits: [
      {
        file: MOBILE,
        from: "        if (attempt.boundRelayKey == null) {\n          attempt.boundRelayKey = { key: pinnedRelayKey ?? undefined };\n        }\n        const relayKey = attempt.boundRelayKey.key;\n        runtime.bindRelay({",
        to: "        const firstBind = attempt.boundRelayKey == null;\n        if (firstBind) {\n          attempt.boundRelayKey = { key: pinnedRelayKey ?? undefined };\n        }\n        const relayKey = attempt.boundRelayKey!.key;\n        if (firstBind) runtime.bindRelay({",
      },
    ],
    pkg: "@motebit/mobile",
    test: T_MOB,
    red: `${MOB4B} a token-expiry reconnect keeps the installed adapter, and a step's wait hears the rebuilt socket`,
  },
  {
    name: "mobile rebinds with whatever key this cycle resolved (the generation moves mid-attempt)",
    edits: [
      {
        file: MOBILE,
        from: "        if (attempt.boundRelayKey == null) {\n          attempt.boundRelayKey = { key: pinnedRelayKey ?? undefined };\n        }\n",
        to: "        attempt.boundRelayKey = { key: pinnedRelayKey ?? undefined };\n",
      },
    ],
    pkg: "@motebit/mobile",
    test: T_MOB,
    red: "mobile: one delegation relay binding per attempt the second cycle's pin resolves to a key the first did not: still runs, generation unchanged",
  },
  {
    name: "mobile's plan-step transport drops the session's kill-switch fetch",
    edits: [
      {
        file: MOBILE,
        from: "          planSteps: {\n            fetch: session.fetch,\n",
        to: "          planSteps: {\n",
      },
    ],
    pkg: "@motebit/mobile",
    test: T_MOBSCAN,
    red: "relay transport scan (deny-by-default) every plan-step transport handed to bindRelay carries the session's fetch",
  },

  // ── spatial ──
  {
    name: "spatial's connect leaves the old relay bound on an early return",
    edits: [{ file: SPATIAL, from: "      runtimeAtEntry!.unbindRelay();\n", to: "" }],
    pkg: "@motebit/spatial",
    test: T_SPA,
    red: `${SPA1} settings change to B, then connectRelay returns early (sync off): a plan step reaches nothing`,
  },
  {
    name: "spatial binds without the session check (a stale connect wins)",
    edits: [{ file: SPATIAL, from: "    if (session !== this._relaySession) return;\n", to: "" }],
    pkg: "@motebit/spatial",
    test: T_SPA,
    red: `${SPA2} a startup connect to A held, a settings change to B binds, then A resumes: B stays bound (delegation-only fallback)`,
  },
  {
    name: "spatial's Disconnect does not unbind",
    edits: [
      {
        file: SPATIAL,
        from: "    this.deps.getRuntime()?.unbindRelay();\n    this._relaySession++;\n",
        to: "    this._relaySession++;\n",
      },
    ],
    pkg: "@motebit/spatial",
    test: T_SPA,
    red: `${SPA3} after a connect: nothing stays bound and no plan step reaches A`,
  },
  {
    name: "spatial's Disconnect does not end a connect in flight",
    edits: [
      {
        file: SPATIAL,
        from: "    this.deps.getRuntime()?.unbindRelay();\n    this._relaySession++;\n",
        to: "    this.deps.getRuntime()?.unbindRelay();\n",
      },
    ],
    pkg: "@motebit/spatial",
    test: T_SPA,
    red: `${SPA3} Disconnect while a connect is still in flight: the connect binds nothing`,
  },
  {
    name: "spatial registers the delegation tools in its loop",
    edits: [
      {
        file: SPATIAL,
        from: "      tools: false,\n      invokeCapability: false,\n      planSteps,\n",
        to: "      tools: true,\n      invokeCapability: false,\n      planSteps,\n",
      },
    ],
    pkg: "@motebit/spatial",
    test: T_SPA,
    red: `${SPA1} binds for plan steps and the capabilities read only: no delegation tool, no taps`,
  },

  // ── CLI ──
  {
    name: "an unbound REPL binds nothing (the capabilities read names no relay)",
    edits: [
      {
        file: REPL,
        from: '      runtime.bindRelay({\n        ...shared,\n        syncUrl,\n        authToken: () => Promise.resolve(""),\n        tools: false,\n        invokeCapability: false,\n      });\n',
        to: "",
      },
    ],
    pkg: "motebit",
    test: T_CAP,
    red: "an unbound REPL (no key, no operator token) binds the configured relay for the capabilities read only",
  },
  {
    name: "the daemon / serve capabilities binding registers the delegation tools",
    edits: [{ file: CAPBIND, from: "    tools: false,\n", to: "    tools: true,\n" }],
    pkg: "motebit",
    test: T_CAP,
    red: "the daemon / serve capabilities binding binds the configured relay with no delegation tool, no tap and no plan-step adapter",
  },
  {
    name: "serve binds nothing for the capabilities read",
    edits: [
      {
        file: DAEMON,
        from: "    bindRelayForCapabilitiesRead(runtime, {\n      syncUrl,\n      operator,\n      motebitId,\n      deviceId: loadFullConfig().device_id,\n      privateKey: () => servePrivateKey,\n    });\n",
        to: "",
      },
    ],
    pkg: "motebit",
    test: T_WIRE,
    red: "CLI 4b wiring the daemon (handleRun) and serve (handleServe) both bind for the capabilities read",
  },
  {
    name: "delegate --plan's polling adapter loses the CLI's 402 text",
    edits: [
      { file: DELEGATE, from: "      describePaymentRequired: planStep402Remedy,\n", to: "" },
    ],
    pkg: "motebit",
    test: T_WIRE,
    red: "CLI 4b wiring delegate --plan takes its polling adapter from the runtime, with the CLI's 402 text",
  },

  // ── the gate ──
  {
    name: "gate A1 forgets identifiers naming the adapter classes",
    edits: [
      {
        file: GATE,
        from: "        if (ts.isIdentifier(n) && forbiddenNames.has(n.text)) named = n.text;\n",
        to: "        if (ts.isIdentifier(n) && forbiddenNames.has(`${n.text}_off`)) named = n.text;\n",
      },
    ],
    test: T_GATE,
    red: `${GATE4B_F3} A1: a subclass of RelayDelegationAdapter`,
    only: true,
  },
  {
    name: "gate A1 forgets the aliases the runtime exports the classes under",
    edits: [
      {
        file: GATE,
        from: "        if (RELAY_ADAPTER_CLASSES.has(local)) names.set(el.name.text, local);\n",
        to: "        if (RELAY_ADAPTER_CLASSES.has(local) && false) names.set(el.name.text, local);\n",
      },
    ],
    test: T_GATE,
    red: `${GATE4B_F3} A1: an alias the runtime itself exports, used in a surface`,
    only: true,
  },
  {
    name: "gate A3 forgets the delegateStep key spelled as a string",
    edits: [
      {
        file: GATE,
        from: '        n.text === "delegateStep"\n',
        to: '        n.text === "delegateStepRenamed"\n',
      },
    ],
    test: T_GATE,
    red: `${GATE4B_F3} A3: the key through a constant`,
    only: true,
  },
  {
    name: "gate A3 reads only identifier keys (a computed key escapes)",
    edits: [
      {
        file: GATE,
        from: '        const member = members.find((m) => memberKeyOf(m.name) === "delegateStep");\n',
        to: '        const member = members.find((m) => m.name != null && ts.isIdentifier(m.name) && m.name.text === "delegateStep");\n',
      },
      {
        file: GATE,
        from: '        n.text === "delegateStep"\n',
        to: '        n.text === "delegateStepRenamed"\n',
      },
    ],
    test: T_GATE,
    red: `${GATE4B_F3} A3: a computed ["delegateStep"] key`,
    only: true,
  },
  {
    name: "gate A3 forgets hand-built delegateStep adapters",
    edits: [
      {
        file: GATE,
        from: '        const member = members.find((m) => memberKeyOf(m.name) === "delegateStep");\n',
        to: '        const member = members.find((m) => memberKeyOf(m.name) === "delegateStepRenamed");\n',
      },
    ],
    test: T_GATE,
    red: `${GATE4B} A3: a hand-built delegateStep object in apps/`,
    only: true,
  },
  {
    name: "gate A6 accepts an approval row without the relay columns",
    edits: [
      {
        file: GATE,
        from: "            if (!fromChunk && missing.length > 0) {",
        to: "            if (!fromChunk && missing.length > 99) {",
      },
    ],
    test: T_GATE,
    red: `${GATE4B} A6: an approval-row writer without the relay columns; one spreading relayColumnsOf(chunk) passes`,
    only: true,
  },
  {
    name: "gate A7 accepts humanApproved without approvedUnderRelay",
    edits: [
      {
        file: GATE,
        from: '              if (!keys.has("approvedUnderRelay")) {',
        to: '              if (!keys.has("approvedUnderRelay") && false) {',
      },
    ],
    test: T_GATE,
    red: `${GATE4B} A7: invokeLocalTool with humanApproved and no approvedUnderRelay`,
    only: true,
  },
  {
    name: "gate A3 scans apps/ and services/ only (packages/ escapes)",
    edits: [
      {
        file: GATE,
        from: "const HAND_BUILT_DIRS = PRODUCT_DIRS;\n",
        to: 'const HAND_BUILT_DIRS = ["apps/", "services/"];\n',
      },
    ],
    test: T_GATE,
    red: `${GATE4B_R2} A3: a hand-built delegateStep object literal in packages/foo`,
    only: true,
  },
  {
    name: "gate A8 accepts a PlanEngine's setDelegationAdapter outside the runtime",
    edits: [
      {
        file: GATE,
        from: "        if (recv !== undefined && planEngineNames.has(recv)) {\n",
        to: '        if (recv !== undefined && planEngineNames.has(recv) && recv === "") {\n',
      },
    ],
    test: T_GATE,
    red: `${GATE4B_R2} A8: a planner PlanEngine's setDelegationAdapter called outside packages/runtime`,
    only: true,
  },
  {
    name: "gate A8 forgets the file's own PlanEngine bindings",
    edits: [
      {
        file: GATE,
        from: "      names.add(n.name.text);\n",
        to: "      void n;\n",
      },
    ],
    test: T_GATE,
    red: `${GATE4B_R2} A8: a planner PlanEngine's setDelegationAdapter called outside packages/runtime`,
    only: true,
  },
  // ── D1: a step whose relay row cannot be written fails before it is sent ──
  {
    name: "D1 off: a step whose row was not written is submitted anyway (runtime goal path)",
    edits: [
      {
        file: ENGINE,
        from: '            if (outcome === "not_written") {\n',
        to: '            if (outcome === "not_written" && Number.isNaN(0)) {\n',
      },
    ],
    pkg: "@motebit/runtime",
    test: T_HOLD,
    red: `${RTD1} fire 1 fails P1 with zero submits for step 2; fire 2 re-plans; never an unknown paid outcome`,
    rebuild: ["@motebit/planner"],
  },
  {
    name: "D1 holds instead of failing (the round-3 shape: the goal re-buys)",
    edits: [
      {
        file: ENGINE,
        from: '    return status === StepStatus.Pending ? "not_written" : "uncertain";\n',
        to: '    return status === StepStatus.Pending ? "uncertain" : "uncertain";\n',
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${D1} both writes fail: zero submits; the step and its plan fail; no unknown paid outcome`,
  },
  {
    name: "an unreadable read-back is treated as no row (a Running step is failed)",
    edits: [
      {
        file: ENGINE,
        from: '    if (row === UNREADABLE_ROW) return "uncertain";\n',
        to: '    if (row === UNREADABLE_ROW) return "not_written";\n',
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${D1} the read-back throws after the atomic write landed: nothing sent, no failure written; the Running step blocks its goal`,
  },
  {
    name: "an unreadable step status after a failed row write is treated as Pending (failed)",
    edits: [
      {
        file: ENGINE,
        from: '    } catch {\n      return "uncertain";\n    }\n    return status',
        to: '    } catch {\n      return "not_written";\n    }\n    return status',
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${D1} the step's status cannot be read after a failed row write: held, not failed, nothing sent`,
  },
  {
    name: "a D1 failure of an optional step fails its plan",
    edits: [
      {
        file: ENGINE,
        from: '              yield { type: "step_failed", step: failedStep, error: STEP_RELAY_NOT_RECORDED };\n              if (!step.optional) {\n',
        to: '              yield { type: "step_failed", step: failedStep, error: STEP_RELAY_NOT_RECORDED };\n              if (step.optional || !step.optional) {\n',
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${D1} an optional step whose row cannot be written is failed and skipped; the plan goes on`,
  },
  {
    name: "a row read error reads as no row (F3 fail-open: a Pending step is sent)",
    edits: [
      { file: ENGINE, from: "        return UNREADABLE_ROW;\n", to: "        return null;\n" },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${D1} an unreadable row fails closed: a Pending step is never sent; a Running one blocks its goal`,
  },
  // ── A1: the owner's held-step view ──
  {
    name: "the held view drops Pending steps held for another relay",
    edits: [
      {
        file: ENGINE,
        from: '          reason = running ? "held_elsewhere" : "not_yet_submitted";\n',
        to: '          if (!running) continue;\n          reason = "held_elsewhere";\n',
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${A1} a Pending step whose row names another relay: not yet submitted, since its updated_at`,
  },
  {
    name: "the held view drops unreadable rows",
    edits: [
      {
        file: ENGINE,
        from: '          if (!running && !this.isDelegatedStep(step)) continue;\n          reason = "unreadable";\n',
        to: '          if (running || !running) continue;\n          reason = "unreadable";\n',
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${A1} a Running delegated step whose row is unreadable: unreadable`,
  },
  {
    name: "the held view lists steps bound to the current relay",
    edits: [
      {
        file: ENGINE,
        from: "          if (sameStepRelay(stepRelayIdentityOf(row), current)) continue;\n",
        to: "",
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${A1} steps bound to the current relay, Pending steps with no row, and finished steps are not listed`,
  },
  {
    name: "the held view dates a Pending step by its row, not its updated_at",
    edits: [
      {
        file: ENGINE,
        from: "          since: running ? (step.started_at ?? null) : step.updated_at,\n",
        to: "          since: running ? (step.started_at ?? null) : (relay != null ? 1 : null),\n",
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${A1} a Pending step whose row names another relay: not yet submitted, since its updated_at`,
  },
  {
    name: "the CLI record omits the guidance line",
    edits: [
      {
        file: CLI_HELD,
        from: "    lines.push(`            ${sanitizeRelayText(guidance)}`);\n",
        to: "    void guidance;\n",
      },
    ],
    pkg: "motebit",
    test: T_CLI_HELD,
    red: "formatHeldPlanSteps (CLI held-step record) held elsewhere: names the plan, the step, the relay, since when, and the reconnect guidance",
  },
  {
    name: "the web record omits the guidance line",
    edits: [
      {
        file: WEB_HELD,
        from: "    row.append(title, line, hint);\n",
        to: "    row.append(title, line);\n",
      },
    ],
    pkg: "@motebit/web",
    test: T_WEB_HELD,
    red: "buildHeldStepsSection (web goals panel) held elsewhere: plan, step, relay, since when, and reconnect guidance",
  },
  // ── final-head review ──
  {
    name: "sameStepRelay compares the pin key only (a re-keyed relay settles the step)",
    edits: [
      {
        file: STEP_RELAY,
        from: "  return a.pinKey === b.pinKey && (a.publicKey ?? null) === (b.publicKey ?? null);\n",
        to: "  return a.pinKey === b.pinKey;\n",
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${KEYED} with a task id: never polled through {A, K2} (settle and recovery)`,
  },
  {
    name: "sameStepRelay compares the pin key only (resubmit path)",
    edits: [
      {
        file: STEP_RELAY,
        from: "  return a.pinKey === b.pinKey && (a.publicKey ?? null) === (b.publicKey ?? null);\n",
        to: "  return a.pinKey === b.pinKey;\n",
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${KEYED} with no task id: never resubmitted through {A, null}`,
  },
  {
    name: "gate A3 forgets an adapter assembled by assignment",
    edits: [
      {
        file: GATE,
        from: '        if (key === "delegateStep") {\n',
        to: '        if (key === "delegateStepRenamed") {\n',
      },
    ],
    test: T_GATE,
    red: `${GATE4B_R2} A3: an adapter assembled by X.prototype.delegateStep = … in apps/`,
    only: true,
  },
  {
    name: "goal list renders no held-step record (its call site removed)",
    edits: [
      {
        file: CLI_GOALS,
        from: "  const heldLines = formatHeldPlanSteps(held, Date.now());\n",
        to: "  const heldLines: string[] = held.length < 0 ? [] : [];\n",
      },
    ],
    pkg: "motebit",
    test: T_CLI_GOALS,
    red: "motebit goal list: the held-step record renders a step held at a relay, with the relay it waits for",
  },
  {
    name: "goal list prints no held section when goals are scheduled",
    edits: [
      {
        file: CLI_GOALS,
        from: '  if (heldLines.length > 0) console.log(`${heldLines.join("\\n")}\\n`);\n',
        to: "  void heldLines;\n",
      },
    ],
    pkg: "motebit",
    test: T_CLI_GOALS,
    red: "motebit goal list: the held-step record with goals scheduled, prints the goal table and then the held section",
  },
  {
    name: "goal list's engine gets capabilities (a blocking step drops out of the record)",
    edits: [
      {
        file: CLI_GOALS,
        from: "  const held = new PlanEngine(moteDb.planStore).listHeldSteps(motebitId);\n",
        to: '  const held = new PlanEngine(moteDb.planStore, {\n    localCapabilities: ["file_system" as never],\n  }).listHeldSteps(motebitId);\n',
      },
    ],
    pkg: "motebit",
    test: T_CLI_GOALS,
    red: "motebit goal list: the held-step record a Running step with a required capability and no row or task id blocks the goal runner, so it is listed",
  },
  {
    name: "the CLI record claims a relay is connected now",
    edits: [
      {
        file: CLI_HELD,
        from: "describeHeldPlanStep(h, { relayBound: false })",
        to: "describeHeldPlanStep(h, { relayBound: true })",
      },
    ],
    pkg: "motebit",
    test: T_CLI_HELD,
    red: "formatHeldPlanSteps (CLI held-step record) held elsewhere: names the plan, the step, the relay, since when, and the reconnect guidance",
  },
  {
    name: "the goals panel renders no held-step record (its call site removed)",
    edits: [
      {
        file: WEB_PANELS,
        from: "    if (heldSection != null) goalList.appendChild(heldSection);\n",
        to: "    void heldSection;\n",
      },
    ],
    pkg: "@motebit/web",
    test: T_WEB_PANEL,
    red: "goals panel renderGoals: the held-step record renders .goal-held with the held step when the panel opens",
  },
  // ── scoped review of 633abf41d ──
  {
    name: "the held view drops a Running step whose row is unreadable when it has no capability",
    edits: [
      {
        file: ENGINE,
        from: "          if (!running && !this.isDelegatedStep(step)) continue;\n",
        to: "          if (!this.isDelegatedStep(step)) continue;\n",
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${A1} a Running step whose row is unreadable is listed even with no task id and no capability (it blocks)`,
  },
  {
    name: "a legacy step with no row and no task id is described as submitted to a relay",
    edits: [
      {
        file: ENGINE,
        from: '            status: "No relay or task was recorded for it on this device",\n',
        to: '            status: "No relay was recorded for it on this device",\n',
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${A1} a legacy Running delegated step with no row and no task id is listed: no relay or task recorded`,
  },
  {
    name: "mayPost compares the pin key only (a re-keyed relay first-submits the step)",
    edits: [
      {
        file: ENGINE,
        from: "    return sameStepRelay(stepRelayIdentityOf(row), identity);\n",
        to: "    return identity != null && row.pin_key === identity.pinKey;\n",
      },
    ],
    pkg: "@motebit/planner",
    test: T_TABLE,
    red: `${KEYED} a Pending step whose row is {A, K1} is never first-submitted through {A, K2}`,
  },
  {
    name: "gate A3 forgets a delegateStep member access (destructuring, for…of)",
    edits: [
      {
        file: GATE,
        from: '        n.name.text === "delegateStep" &&\n',
        to: '        n.name.text === "delegateStepRenamed" &&\n',
      },
    ],
    test: T_GATE,
    red: `${GATE4B_R2} A3: delegateStep as a for…of target in apps/`,
    only: true,
  },
  {
    name: "a slot's env drops the corepack network fence",
    edits: [{ file: RUNNER, from: "    ...offlineCorepackEnv(),\n", to: "" }],
    test: T_RUNNER_OFFLINE,
    red: "tamper-runner applies the fence where it spawns a slot's child env: the caller's corepack cache (never the slot's HOME) and no network",
  },
  {
    name: "makePlan's pnpm lookup drops the corepack network fence",
    edits: [{ file: RUNNER, from: "        env: packageLookupEnv(),\n", to: "" }],
    test: T_RUNNER_OFFLINE,
    red: "tamper-runner applies the fence where it spawns makePlan's pnpm lookup is spawned with that env",
  },
];

void runTampers(TAMPERS, { root: ROOT });
