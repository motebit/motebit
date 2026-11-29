/**
 * Steps carry their relay (design runtime-relay-binding 4b rev 10.1 §2
 * "Steps carry their relay", §3 change 3, §4).
 *
 * A delegated step submitted to relay A is never resubmitted or polled at
 * relay B. The engine records the relay of the adapter it captured for the
 * step's first submission in a runtime-local table keyed by `step_id`, in
 * the same synchronous block as the Running transition (before the
 * `step_started` yield). A held step whose row names another relay, or that
 * has no row, is held as `bound_elsewhere`: it keeps blocking new plans for
 * its goal (#890) and settles only at its own relay.
 *
 * The setups are behaviour-only (a step is "submitted at A" by running it
 * through adapter A), so each test also runs on main. Labels:
 *   - red on main: the B resubmit, the B poll, the no-row resubmit/poll,
 *     the abort tests, and every `getStepRelay` / `listHeldSteps` assertion;
 *   - regression guards, green on main: createPlan refused on B, settling
 *     back at A, the abort-at-step_started resume, and "nothing is
 *     submitted to B" when the rebind lands at the step_started yield.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { PlanStatus, StepStatus } from "@motebit/sdk";
import type {
  DelegatedStepResult,
  ExecutionReceipt,
  PlanStep,
  MotebitId,
  DeviceId,
  PlanId,
  SensitivityCleared,
} from "@motebit/sdk";
import type { MotebitLoopDependencies } from "@motebit/ai-core";
import { PlanEngine, STEP_RELAY_NOT_RECORDED, describeHeldPlanStep } from "../plan-engine.js";
import type { PlanChunk, StepDelegationAdapter } from "../plan-engine.js";
import { InMemoryPlanStore } from "../types.js";
import {
  DelegationUndeterminedError,
  RelayDelegationAdapter,
  planStepIdempotencyKey,
} from "../delegation-adapter.js";
import { PlanDriverLocks } from "../plan-lease.js";

const MOTE = "mote-4b";
const GOAL = "goal-4b";
const PLAN = "plan-4b" as PlanId;
const deps = {} as SensitivityCleared<MotebitLoopDependencies>;

function receipt(taskId: string, status: "completed" | "failed" = "completed"): ExecutionReceipt {
  return {
    task_id: taskId,
    motebit_id: "worker" as MotebitId,
    device_id: "dev" as DeviceId,
    submitted_at: 1,
    completed_at: 2,
    status,
    result: "the work",
    tools_used: [],
    memories_formed: 0,
    prompt_hash: "p",
    result_hash: "r",
    suite: "motebit-jcs-ed25519-b64-v1",
    signature: "sig",
  };
}

function mkStep(id: string, ordinal: number, over: Partial<PlanStep> = {}): PlanStep {
  return {
    step_id: id,
    plan_id: PLAN,
    ordinal,
    description: `remote ${id}`,
    prompt: "do it",
    depends_on: [],
    optional: false,
    required_capabilities: ["stdio_mcp" as never],
    status: StepStatus.Pending,
    result_summary: null,
    error_message: null,
    tool_calls_made: 0,
    started_at: null,
    completed_at: null,
    retry_count: 0,
    updated_at: 0,
    ...over,
  };
}

function planStore(steps: PlanStep[]): InMemoryPlanStore {
  const store = new InMemoryPlanStore();
  store.savePlan({
    plan_id: PLAN,
    goal_id: GOAL,
    motebit_id: MOTE as MotebitId,
    title: "Hire",
    status: PlanStatus.Active,
    created_at: 1,
    updated_at: 1,
    current_step_index: 0,
    total_steps: steps.length,
  });
  for (const s of steps) store.saveStep(s);
  return store;
}

async function collect(
  gen: AsyncGenerator<PlanChunk>,
  onChunk?: (c: PlanChunk) => void,
): Promise<PlanChunk[]> {
  const out: PlanChunk[] = [];
  for await (const c of gen) {
    out.push(c);
    onChunk?.(c);
  }
  return out;
}

type Mode = "lost" | "held" | "complete";

/**
 * A relay adapter double named by its relay. `lost`: the POST's answer never
 * arrives (no task id), the step is held. `held`: the task id is learned,
 * then the outcome is undetermined. `complete`: the task completes.
 */
class Relay implements StepDelegationAdapter {
  readonly resubmitsIdempotently = true;
  readonly relayIdentity: { pinKey: string; publicKey: string | null };
  readonly submits: string[] = [];
  readonly polls: string[] = [];
  /** Whether a poll finds the receipt. */
  settled = false;
  constructor(
    readonly name: string,
    public mode: Mode,
    publicKey: string | null = null,
  ) {
    this.relayIdentity = { pinKey: name, publicKey };
  }
  delegateStep(
    step: PlanStep,
    _t: number,
    onTaskSubmitted?: (taskId: string) => void,
  ): Promise<DelegatedStepResult> {
    const key = planStepIdempotencyKey(step, step.retry_count);
    this.submits.push(key);
    const taskId = `${this.name}-task-${step.step_id}`;
    if (this.mode === "lost") {
      return Promise.reject(new DelegationUndeterminedError(step.description));
    }
    onTaskSubmitted?.(taskId);
    if (this.mode === "held") {
      return Promise.reject(new DelegationUndeterminedError(step.description));
    }
    return Promise.resolve({
      step_id: step.step_id,
      task_id: taskId,
      receipt: receipt(taskId),
      result_text: "the work",
    });
  }
  pollTaskResult(taskId: string, stepId: string): Promise<DelegatedStepResult | null> {
    this.polls.push(taskId);
    if (!this.settled) return Promise.resolve(null);
    return Promise.resolve({
      step_id: stepId,
      task_id: taskId,
      receipt: receipt(taskId),
      result_text: "settled at its relay",
    });
  }
}

function engineOn(store: InMemoryPlanStore, adapter: StepDelegationAdapter): PlanEngine {
  return new PlanEngine(store, {
    delegationAdapter: adapter,
    localCapabilities: [],
    enableReflection: false,
    driverLocks: new PlanDriverLocks(),
  });
}

/** Submit step s1 at A (in the given mode) and leave it held. */
async function heldAtA(
  mode: "lost" | "held",
  publicKey: string | null = null,
): Promise<{
  store: InMemoryPlanStore;
  engine: PlanEngine;
  a: Relay;
}> {
  const store = planStore([mkStep("s1", 0), mkStep("s2", 1)]);
  const a = new Relay("relay-a.invalid", mode, publicKey);
  const engine = engineOn(store, a);
  const first = await collect(engine.executePlan(PLAN, deps));
  expect(first.map((c) => c.type)).toContain("plan_undetermined");
  expect(store.getStep("s1")!.status).toBe(StepStatus.Running);
  return { store, engine, a };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the step's relay is its pin key AND its pinned public key", () => {
  // Held under {A, K1}; a binding of the same pin key with no key or another
  // key is another relay (a re-keyed or unpinned A), never this step's.
  const others: Array<[string, string | null]> = [
    ["{A, null}", null],
    ["{A, K2}", "key-2"],
  ];
  for (const [label, key] of others) {
    it(`with a task id: never polled through ${label} (settle and recovery)`, async () => {
      const { store, engine } = await heldAtA("held", "key-1");
      const other = new Relay("relay-a.invalid", "complete", key);
      other.settled = true;
      engine.setDelegationAdapter(other);

      await collect(engine.resumePlan(PLAN, deps));
      await collect(engine.recoverDelegatedSteps(MOTE, deps));

      expect(other.polls).toEqual([]);
      expect(other.submits).toEqual([]);
      expect(store.getStep("s1")!.status).toBe(StepStatus.Running);
    });

    it(`with no task id: never resubmitted through ${label}`, async () => {
      const { store, engine } = await heldAtA("lost", "key-1");
      const other = new Relay("relay-a.invalid", "complete", key);
      engine.setDelegationAdapter(other);

      await collect(engine.resumePlan(PLAN, deps));

      expect(other.submits).toEqual([]);
      expect(store.getStep("s1")!.status).toBe(StepStatus.Running);
    });
  }

  for (const [label, key] of others) {
    it(`a Pending step whose row is {A, K1} is never first-submitted through ${label}`, async () => {
      const store = planStore([mkStep("s1", 0)]);
      store.recordStepRelay({
        step_id: "s1",
        pin_key: "relay-a.invalid",
        public_key: "key-1",
        recorded_at: 1,
      });
      const other = new Relay("relay-a.invalid", "complete", key);

      await collect(engineOn(store, other).executePlan(PLAN, deps));

      expect(other.submits).toEqual([]);
      expect(store.getStep("s1")!.status).toBe(StepStatus.Pending);
    });
  }

  it("a Pending step whose row is {A, K1} is first-submitted through {A, K1} (positive control)", async () => {
    const store = planStore([mkStep("s1", 0)]);
    store.recordStepRelay({
      step_id: "s1",
      pin_key: "relay-a.invalid",
      public_key: "key-1",
      recorded_at: 1,
    });
    const same = new Relay("relay-a.invalid", "complete", "key-1");

    await collect(engineOn(store, same).executePlan(PLAN, deps));

    expect(same.submits).toEqual([planStepIdempotencyKey({ plan_id: PLAN, step_id: "s1" }, 0)]);
  });

  it("through {A, K1} itself the held step settles (positive control)", async () => {
    const { store, engine } = await heldAtA("held", "key-1");
    const same = new Relay("relay-a.invalid", "complete", "key-1");
    same.settled = true;
    engine.setDelegationAdapter(same);

    await collect(engine.resumePlan(PLAN, deps));

    expect(same.polls).toEqual(["relay-a.invalid-task-s1"]);
    expect(store.getStep("s1")!.status).toBe(StepStatus.Completed);
  });
});

describe("held steps across a rebind (submitted at A, now bound to B)", () => {
  it("with no task id: not resubmitted to B; the plan stays held and the view names A", async () => {
    const { store, engine } = await heldAtA("lost");
    const b = new Relay("relay-b.invalid", "complete");
    engine.setDelegationAdapter(b);

    const chunks = await collect(engine.resumePlan(PLAN, deps));

    expect(b.submits).toEqual([]);
    expect(store.getStep("s1")!.status).toBe(StepStatus.Running);
    expect(store.getStep("s2")!.status).toBe(StepStatus.Pending);
    expect(store.getPlan(PLAN)!.status).toBe(PlanStatus.Active);
    const held = chunks.find((c) => c.type === "plan_undetermined");
    expect(held?.type === "plan_undetermined" && held.bound_elsewhere?.relay?.pinKey).toBe(
      "relay-a.invalid",
    );
  });

  it("with a task id: not polled at B (resume or recovery)", async () => {
    const { store, engine } = await heldAtA("held");
    const b = new Relay("relay-b.invalid", "complete");
    b.settled = true;
    engine.setDelegationAdapter(b);

    await collect(engine.resumePlan(PLAN, deps));
    await collect(engine.recoverDelegatedSteps(MOTE, deps));

    expect(b.polls).toEqual([]);
    expect(b.submits).toEqual([]);
    expect(store.getStep("s1")!.status).toBe(StepStatus.Running);
    expect(store.getStep("s1")!.delegation_task_id).toBe("relay-a.invalid-task-s1");
  });

  it("createPlan for that goal on B is refused (regression guard: #890)", async () => {
    const { engine } = await heldAtA("held");
    engine.setDelegationAdapter(new Relay("relay-b.invalid", "complete"));
    await expect(engine.createPlan(GOAL, MOTE, { goalPrompt: "again" }, deps)).rejects.toThrow(
      DelegationUndeterminedError,
    );
  });

  it("rebinding to A settles the step (regression guard)", async () => {
    const { store, engine } = await heldAtA("held");
    engine.setDelegationAdapter(new Relay("relay-b.invalid", "complete"));
    await collect(engine.resumePlan(PLAN, deps));

    const aAgain = new Relay("relay-a.invalid", "complete");
    aAgain.settled = true;
    engine.setDelegationAdapter(aAgain);
    await collect(engine.resumePlan(PLAN, deps));

    expect(aAgain.polls).toEqual(["relay-a.invalid-task-s1"]);
    expect(store.getStep("s1")!.status).toBe(StepStatus.Completed);
  });

  it("no API ends the step: the held view is read-only (names A and since when)", async () => {
    const { store, engine } = await heldAtA("held");
    engine.setDelegationAdapter(new Relay("relay-b.invalid", "complete"));
    const before = store.getStep("s1");

    const view = engine.listHeldSteps(MOTE);

    expect(view).toHaveLength(1);
    expect(view[0]!.step.step_id).toBe("s1");
    expect(view[0]!.relay).toEqual({ pinKey: "relay-a.invalid", publicKey: null });
    expect(view[0]!.since).toBe(before!.started_at);
    expect(view[0]!.reason).toBe("held_elsewhere");
    expect(view[0]!.pinKey).toBe("relay-a.invalid");
    expect(store.getStep("s1")).toEqual(before);
    expect(store.getPlan(PLAN)!.status).toBe(PlanStatus.Active);
  });
});

describe("steps with no table row (synced, or from before the migration)", () => {
  function noRowStore(over: Partial<PlanStep>): InMemoryPlanStore {
    return planStore([
      mkStep("s1", 0, { status: StepStatus.Running, started_at: Date.now(), ...over }),
      mkStep("s2", 1),
    ]);
  }

  it("with no task id: held and blocking, never resubmitted", async () => {
    const store = noRowStore({});
    const a = new Relay("relay-a.invalid", "complete");
    const engine = engineOn(store, a);

    await collect(engine.resumePlan(PLAN, deps));

    expect(a.submits).toEqual([]);
    expect(store.getStep("s1")!.status).toBe(StepStatus.Running);
    await expect(engine.createPlan(GOAL, MOTE, { goalPrompt: "again" }, deps)).rejects.toThrow(
      DelegationUndeterminedError,
    );
  });

  it("with a task id: held, never polled (resume or recovery)", async () => {
    const store = noRowStore({ delegation_task_id: "t-synced" });
    const a = new Relay("relay-a.invalid", "complete");
    a.settled = true;
    const engine = engineOn(store, a);

    await collect(engine.resumePlan(PLAN, deps));
    await collect(engine.recoverDelegatedSteps(MOTE, deps));

    expect(a.polls).toEqual([]);
    expect(store.getStep("s1")!.status).toBe(StepStatus.Running);
  });

  it("a non-relay adapter (relayIdentity null) settles no held step", async () => {
    const store = planStore([mkStep("s1", 0)]);
    const anon = new Relay("anon", "held");
    (anon as { relayIdentity: unknown }).relayIdentity = null;
    const engine = engineOn(store, anon);
    await collect(engine.executePlan(PLAN, deps));
    anon.settled = true;
    anon.mode = "complete";

    await collect(engine.resumePlan(PLAN, deps));

    expect(anon.polls).toEqual([]);
    expect(anon.submits).toHaveLength(1);
    expect(engine.getStepRelay("s1")).toBeNull();
  });
});

describe("row timing", () => {
  it("abort at step_started, then resume: resubmitted once, to the same relay, under the same key (regression guard)", async () => {
    const store = planStore([mkStep("s1", 0)]);
    const a = new Relay("relay-a.invalid", "complete");
    const engine = engineOn(store, a);
    for await (const c of engine.executePlan(PLAN, deps)) {
      if (c.type === "step_started") break; // the consumer stops at the yield
    }
    expect(a.submits).toEqual([]);

    await collect(engine.resumePlan(PLAN, deps));

    expect(a.submits).toEqual([planStepIdempotencyKey({ plan_id: PLAN, step_id: "s1" }, 0)]);
    expect(store.getStep("s1")!.status).toBe(StepStatus.Completed);
  });

  it("the row is written before the step_started yield", async () => {
    const store = planStore([mkStep("s1", 0)]);
    const engine = engineOn(store, new Relay("relay-a.invalid", "complete"));
    let rowAtYield: unknown = "unread";
    for await (const c of engine.executePlan(PLAN, deps)) {
      if (c.type === "step_started") {
        rowAtYield = engine.getStepRelay("s1")?.pin_key ?? null;
        break;
      }
    }
    expect(rowAtYield).toBe("relay-a.invalid");
  });

  it("a rebind between the step's adapter capture and its submit: the row names A, nothing reaches B", async () => {
    const store = planStore([mkStep("s1", 0)]);
    const a = new Relay("relay-a.invalid", "complete");
    const b = new Relay("relay-b.invalid", "complete");
    const engine = engineOn(store, a);

    await collect(engine.executePlan(PLAN, deps), (c) => {
      if (c.type === "step_started") engine.setDelegationAdapter(b);
    });

    expect(b.submits).toEqual([]);
    expect(a.submits).toHaveLength(1);
    expect(engine.getStepRelay("s1")?.pin_key).toBe("relay-a.invalid");
  });

  it("resubmit across a rebind at the step_started yield: the row still names A; nothing is submitted to B", async () => {
    const { engine, a } = await heldAtA("lost");
    a.mode = "complete";
    const b = new Relay("relay-b.invalid", "complete");

    await collect(engine.resumePlan(PLAN, deps), (c) => {
      if (c.type === "step_started" && c.step.step_id === "s1") engine.setDelegationAdapter(b);
    });

    // This assertion is new in 4b.
    expect(engine.getStepRelay("s1")?.pin_key).toBe("relay-a.invalid");
    // Regression guard: main already submits to the captured A.
    expect(b.submits.filter((k) => k.includes(":s1:"))).toEqual([]);
    expect(a.submits).toHaveLength(2);
  });

  it("an existing row is never overwritten with a different identity", () => {
    const store = new InMemoryPlanStore();
    store.recordStepRelay({ step_id: "s1", pin_key: "a", public_key: null, recorded_at: 1 });
    store.recordStepRelay({ step_id: "s1", pin_key: "b", public_key: "k", recorded_at: 2 });
    expect(store.getStepRelay("s1")).toEqual({
      step_id: "s1",
      pin_key: "a",
      public_key: null,
      recorded_at: 1,
    });
  });
});

describe("an aborted adapter mid-step", () => {
  /**
   * A relay whose POST admits task-1 and whose poll answers per `answer`.
   * The binding ends (abort) right after the POST.
   */
  function abortingRelay(
    answer: () => Response | Promise<Response>,
    abortOn: "post" | "poll" = "post",
  ) {
    const controller = new AbortController();
    const posts: string[] = [];
    const failures: string[] = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts.push((init.headers as Record<string, string>)["Idempotency-Key"]!);
        if (abortOn === "post") queueMicrotask(() => controller.abort());
        return new Response(
          JSON.stringify({ task_id: "task-1", routing_choice: { selected_agent: "worker" } }),
          { status: 201 },
        );
      }
      if (abortOn === "poll") controller.abort();
      return answer();
    });
    const adapter = new RelayDelegationAdapter({
      syncUrl: "https://relay-a.invalid",
      motebitId: MOTE,
      relayIdentity: { pinKey: "relay-a.invalid", publicKey: null },
      fetch: fetchMock as unknown as typeof fetch,
      signal: controller.signal,
      sendRaw: () => {},
      onCustomMessage: () => () => {},
      onDelegationFailure: (_s, _a, err) => failures.push(err),
    });
    return { adapter, posts, failures };
  }

  it("the step is held (undetermined), not failed; no retry, no failure report; the goal stays blocked", async () => {
    const r = abortingRelay(
      () => new Response(JSON.stringify({ task: { status: "running" }, receipt: null })),
    );
    const store = planStore([mkStep("s1", 0)]);
    const engine = new PlanEngine(store, {
      delegationAdapter: r.adapter,
      localCapabilities: [],
      enableReflection: false,
      delegationTimeoutMs: 30,
      driverLocks: new PlanDriverLocks(),
    });

    const chunks = await collect(engine.executePlan(PLAN, deps));

    expect(chunks.map((c) => c.type)).toContain("plan_undetermined");
    expect(r.posts).toHaveLength(1);
    expect(r.failures).toEqual([]);
    expect(store.getStep("s1")!.status).toBe(StepStatus.Running);
    expect(store.getStep("s1")!.delegation_task_id).toBe("task-1");
    expect(store.getPlan(PLAN)!.status).toBe(PlanStatus.Active);
    await expect(engine.createPlan(GOAL, MOTE, { goalPrompt: "again" }, deps)).rejects.toThrow(
      DelegationUndeterminedError,
    );
  });

  it("a failed receipt that arrives after the abort rotates nothing: the key and the task id are kept", async () => {
    let releasePoll!: () => void;
    const pollGate = new Promise<void>((r) => (releasePoll = r));
    const r = abortingRelay(async () => {
      await pollGate;
      return new Response(
        JSON.stringify({ task: { status: "failed" }, receipt: receipt("task-1", "failed") }),
      );
    }, "poll");
    // The poll starts before the abort, then answers "failed" after it.
    const pending = r.adapter.delegateStep(mkStep("s1", 0), 5, undefined, [], () => {
      throw new Error("rotated after abort");
    });
    await new Promise((res) => setTimeout(res, 20));
    releasePoll();

    await expect(pending).rejects.toBeInstanceOf(DelegationUndeterminedError);
    expect(r.posts).toHaveLength(1);
    expect(r.failures).toEqual([]);
  });
});

describe("the row is the step's relay, whatever else changes", () => {
  it("a held step with a row keeps blocking its goal even when this device now has the capability", async () => {
    // No task id: only the row says the step was delegated.
    const { store } = await heldAtA("lost");
    // A later engine on a device that now has the step's capability locally.
    const engine = new PlanEngine(store, {
      delegationAdapter: new Relay("relay-b.invalid", "complete"),
      localCapabilities: ["stdio_mcp" as never],
      enableReflection: false,
      driverLocks: new PlanDriverLocks(),
    });
    await expect(engine.createPlan(GOAL, MOTE, { goalPrompt: "again" }, deps)).rejects.toThrow(
      DelegationUndeterminedError,
    );
  });

  it("a Pending step whose row names another relay is never submitted through this adapter", async () => {
    const store = planStore([mkStep("s1", 0)]);
    store.recordStepRelay({
      step_id: "s1",
      pin_key: "relay-a.invalid",
      public_key: null,
      recorded_at: 1,
    });
    const b = new Relay("relay-b.invalid", "complete");
    const engine = engineOn(store, b);

    const chunks = await collect(engine.executePlan(PLAN, deps));

    expect(b.submits).toEqual([]);
    expect(chunks.map((c) => c.type)).toContain("plan_undetermined");
    expect(engine.getStepRelay("s1")?.pin_key).toBe("relay-a.invalid");
  });
});

describe("the adapter vanishes in the gap after settleHeldStep says resubmit", () => {
  it("at every microtask depth 0–119 the held step stays held (never Failed) and its goal stays blocked", async () => {
    const failedAt: number[] = [];
    const unblockedAt: number[] = [];
    for (let depth = 0; depth < 120; depth++) {
      // A step submitted at A whose answer was lost: Running, no task id, a row.
      const { store, engine } = await heldAtA("lost");
      expect(engine.getStepRelay("s1")?.pin_key).toBe("relay-a.invalid");
      let p: Promise<void> = Promise.resolve();
      for (let i = 0; i < depth; i++) p = p.then(() => {});
      void p.then(() => engine.setDelegationAdapter(undefined));

      await collect(engine.resumePlan(PLAN, deps));

      const s = store.getStep("s1")!;
      if (s.status === StepStatus.Failed || store.getPlan(PLAN)!.status !== PlanStatus.Active) {
        failedAt.push(depth);
      }
      if (engine.findUnresolvedDelegation(GOAL, MOTE) == null) unblockedAt.push(depth);
    }
    expect(failedAt).toEqual([]);
    expect(unblockedAt).toEqual([]);
  });

  it("a held step with a row and no adapter at all is held, not failed", async () => {
    const { store, engine } = await heldAtA("lost");
    engine.setDelegationAdapter(undefined);

    const chunks = await collect(engine.resumePlan(PLAN, deps));

    expect(chunks.map((c) => c.type)).toEqual(["plan_undetermined"]);
    expect(store.getStep("s1")!.status).toBe(StepStatus.Running);
    await expect(engine.createPlan(GOAL, MOTE, { goalPrompt: "again" }, deps)).rejects.toThrow(
      DelegationUndeterminedError,
    );
  });
});

describe("the row and the Running transition are never split the wrong way (F4a)", () => {
  it("a store without the atomic write gets the row FIRST, then the Running transition", async () => {
    const store = planStore([mkStep("s1", 0)]);
    const order: string[] = [];
    const record = store.recordStepRelay.bind(store);
    const update = store.updateStep.bind(store);
    store.recordStepRelay = (r) => {
      order.push(`row:${r.step_id}`);
      record(r);
    };
    store.updateStep = (id, u) => {
      if (u.status === StepStatus.Running) order.push(`running:${id}`);
      update(id, u);
    };
    const engine = engineOn(store, new Relay("relay-a.invalid", "complete"));

    await collect(engine.executePlan(PLAN, deps));

    expect(order.slice(0, 2)).toEqual(["row:s1", "running:s1"]);
  });

  it("a store with startStepUnderRelay gets one write for both", async () => {
    const store = planStore([mkStep("s1", 0)]);
    const calls: Array<{ id: string; status: unknown; pin: string }> = [];
    (store as unknown as { startStepUnderRelay: unknown }).startStepUnderRelay = (
      id: string,
      u: Partial<PlanStep>,
      r: { pin_key: string; step_id: string; public_key: string | null; recorded_at: number },
    ) => {
      calls.push({ id, status: u.status, pin: r.pin_key });
      store.recordStepRelay(r);
      store.updateStep(id, u);
    };
    const engine = engineOn(store, new Relay("relay-a.invalid", "complete"));

    await collect(engine.executePlan(PLAN, deps));

    expect(calls).toEqual([{ id: "s1", status: StepStatus.Running, pin: "relay-a.invalid" }]);
  });

  it("a crash between the two writes leaves a Pending step with its row: first-submitted once, same key, same relay", async () => {
    const store = planStore([mkStep("s1", 0)]);
    store.recordStepRelay({
      step_id: "s1",
      pin_key: "relay-a.invalid",
      public_key: null,
      recorded_at: 1,
    });
    const a = new Relay("relay-a.invalid", "complete");
    const engine = engineOn(store, a);

    await collect(engine.executePlan(PLAN, deps));

    expect(a.submits).toEqual([planStepIdempotencyKey({ plan_id: PLAN, step_id: "s1" }, 0)]);
    expect(store.getStep("s1")!.status).toBe(StepStatus.Completed);
    expect(engine.getStepRelay("s1")?.recorded_at).toBe(1); // never rewritten
  });
});

/** Records every step update that leaves a Pending step with a `started_at`. */
function watchPendingStartedAt(store: InMemoryPlanStore): string[] {
  const bad: string[] = [];
  const update = store.updateStep.bind(store);
  store.updateStep = (id, u) => {
    update(id, u);
    const s = store.getStep(id);
    if (s?.status === StepStatus.Pending && "started_at" in u && u.started_at != null) {
      bad.push(id);
    }
  };
  return bad;
}

describe("D1: a step whose relay row cannot be written fails before it is sent", () => {
  function failingWrites(store: InMemoryPlanStore): void {
    (store as unknown as { startStepUnderRelay: unknown }).startStepUnderRelay = () => {
      throw new Error("disk full");
    };
    store.recordStepRelay = () => {
      throw new Error("disk full");
    };
  }

  it("both writes fail: zero submits; the step and its plan fail; no unknown paid outcome", async () => {
    const store = planStore([mkStep("s1", 0)]);
    failingWrites(store);
    const a = new Relay("relay-a.invalid", "complete");
    const engine = engineOn(store, a);

    const chunks = await collect(engine.executePlan(PLAN, deps));

    expect(a.submits).toEqual([]);
    expect(store.getStep("s1")!.status).toBe(StepStatus.Failed);
    expect(store.getStep("s1")!.error_message).toBe(STEP_RELAY_NOT_RECORDED);
    expect(store.getPlan(PLAN)!.status).toBe(PlanStatus.Failed);
    const types = chunks.map((c) => c.type);
    expect(types).toContain("plan_failed");
    expect(types).not.toContain("step_started");
    expect(types).not.toContain("plan_undetermined");
    expect(engine.findUnresolvedDelegation(GOAL, MOTE)).toBeNull();
  });

  it("an optional step whose row cannot be written is failed and skipped; the plan goes on", async () => {
    const store = planStore([mkStep("s1", 0, { optional: true })]);
    failingWrites(store);
    const a = new Relay("relay-a.invalid", "complete");

    await collect(engineOn(store, a).executePlan(PLAN, deps));

    expect(a.submits).toEqual([]);
    expect(store.getStep("s1")!.status).toBe(StepStatus.Skipped);
    expect(store.getStep("s1")!.error_message).toBe(STEP_RELAY_NOT_RECORDED);
  });

  it("the read-back throws after the atomic write landed: nothing sent, no failure written; the Running step blocks its goal", async () => {
    const store = planStore([mkStep("s1", 0)]);
    let landed = false;
    (store as unknown as { startStepUnderRelay: unknown }).startStepUnderRelay = (
      id: string,
      u: Partial<PlanStep>,
      r: { step_id: string; pin_key: string; public_key: string | null; recorded_at: number },
    ) => {
      store.recordStepRelay(r);
      store.updateStep(id, u);
      landed = true;
    };
    const read = store.getStepRelay.bind(store);
    store.getStepRelay = (id) => {
      if (landed) throw new Error("io error");
      return read(id);
    };
    const a = new Relay("relay-a.invalid", "complete");
    const engine = engineOn(store, a);

    const chunks = await collect(engine.executePlan(PLAN, deps));

    expect(a.submits).toEqual([]);
    expect(chunks.map((c) => c.type)).toContain("plan_undetermined");
    expect(store.getStep("s1")!.status).toBe(StepStatus.Running);
    expect(store.getStep("s1")!.error_message).toBeNull();
    expect(store.getPlan(PLAN)!.status).toBe(PlanStatus.Active);
    expect(engine.findUnresolvedDelegation(GOAL, MOTE)?.step.step_id).toBe("s1");
  });

  it("the step's status cannot be read after a failed row write: held, not failed, nothing sent", async () => {
    const store = planStore([mkStep("s1", 0)]);
    let armed = false;
    store.recordStepRelay = () => {
      armed = true;
      throw new Error("disk full");
    };
    const get = store.getStep.bind(store);
    store.getStep = (id) => {
      if (armed) {
        armed = false;
        throw new Error("io error");
      }
      return get(id);
    };
    const a = new Relay("relay-a.invalid", "complete");

    const chunks = await collect(engineOn(store, a).executePlan(PLAN, deps));

    expect(a.submits).toEqual([]);
    expect(chunks.map((c) => c.type)).toContain("plan_undetermined");
    expect(get("s1")!.status).toBe(StepStatus.Pending);
    expect(get("s1")!.error_message).toBeNull();
  });

  it("no started_at is ever written on a Pending step (row failure, another relay's row, no adapter)", async () => {
    // Row write failure.
    const s1 = planStore([mkStep("s1", 0)]);
    failingWrites(s1);
    const bad1 = watchPendingStartedAt(s1);
    await collect(engineOn(s1, new Relay("relay-a.invalid", "complete")).executePlan(PLAN, deps));
    // A Pending step whose row names another relay.
    const s2 = planStore([mkStep("s1", 0)]);
    s2.recordStepRelay({
      step_id: "s1",
      pin_key: "relay-b.invalid",
      public_key: null,
      recorded_at: 1,
    });
    const bad2 = watchPendingStartedAt(s2);
    await collect(engineOn(s2, new Relay("relay-a.invalid", "complete")).executePlan(PLAN, deps));
    // A Pending step with a row and no adapter installed.
    const s3 = planStore([mkStep("s1", 0)]);
    s3.recordStepRelay({
      step_id: "s1",
      pin_key: "relay-a.invalid",
      public_key: null,
      recorded_at: 1,
    });
    const bad3 = watchPendingStartedAt(s3);
    const e3 = new PlanEngine(s3, {
      localCapabilities: [],
      enableReflection: false,
      driverLocks: new PlanDriverLocks(),
    });
    await collect(e3.executePlan(PLAN, deps));

    expect([...bad1, ...bad2, ...bad3]).toEqual([]);
    expect(s2.getStep("s1")!.started_at).toBeNull();
    expect(s3.getStep("s1")!.started_at).toBeNull();
  });

  it("a Pending step with a row does not block its goal, and on resume it is submitted once, to its relay", async () => {
    const store = planStore([mkStep("s1", 0)]);
    store.recordStepRelay({
      step_id: "s1",
      pin_key: "relay-a.invalid",
      public_key: null,
      recorded_at: 1,
    });
    const a = new Relay("relay-a.invalid", "complete");
    const engine = engineOn(store, a);

    expect(engine.findUnresolvedDelegation(GOAL, MOTE)).toBeNull();
    await collect(engine.resumePlan(PLAN, deps));
    expect(a.submits).toEqual([planStepIdempotencyKey({ plan_id: PLAN, step_id: "s1" }, 0)]);
  });

  it("an unreadable row fails closed: a Pending step is never sent; a Running one blocks its goal", async () => {
    const pending = planStore([mkStep("s1", 0)]);
    pending.getStepRelay = () => {
      throw new Error("io error");
    };
    const a = new Relay("relay-a.invalid", "complete");
    await collect(engineOn(pending, a).executePlan(PLAN, deps));
    expect(a.submits).toEqual([]);
    expect(pending.getStep("s1")!.status).toBe(StepStatus.Pending);

    // A Running step with a row this device cannot read, and the capability
    // now local: it still blocks (it may have been paid for).
    const running = planStore([
      mkStep("s1", 0, { status: StepStatus.Running, started_at: 5, required_capabilities: [] }),
    ]);
    running.getStepRelay = () => {
      throw new Error("io error");
    };
    expect(engineOn(running, a).findUnresolvedDelegation(GOAL, MOTE)?.step.step_id).toBe("s1");
  });

  it("an Active plan with no held step does not block its goal (regression guard)", () => {
    const store = planStore([mkStep("s1", 0)]);
    const engine = engineOn(store, new Relay("relay-a.invalid", "complete"));
    expect(engine.findUnresolvedDelegation(GOAL, MOTE)).toBeNull();
  });
});

describe("A1: the owner's held-step view", () => {
  function viewOf(steps: PlanStep[], prep?: (s: InMemoryPlanStore) => void) {
    const store = planStore(steps);
    prep?.(store);
    return engineOn(store, new Relay("relay-a.invalid", "complete")).listHeldSteps(MOTE);
  }
  const row = (id: string, pin: string) => ({
    step_id: id,
    pin_key: pin,
    public_key: null,
    recorded_at: 1,
  });

  it("a Running delegated step with no row: no relay recorded, since its started_at", () => {
    const v = viewOf([mkStep("s1", 0, { status: StepStatus.Running, started_at: 7 })]);
    expect(v.map((h) => [h.step.step_id, h.reason, h.pinKey, h.since])).toEqual([
      ["s1", "no_relay_recorded", null, 7],
    ]);
  });

  it("a Running step whose row names another relay: held elsewhere, with that pin key", () => {
    const v = viewOf([mkStep("s1", 0, { status: StepStatus.Running, started_at: 7 })], (s) =>
      s.recordStepRelay(row("s1", "relay-b.invalid")),
    );
    expect(v.map((h) => [h.reason, h.pinKey, h.since, h.plan.plan_id])).toEqual([
      ["held_elsewhere", "relay-b.invalid", 7, PLAN],
    ]);
  });

  it("a Running delegated step whose row is unreadable: unreadable", () => {
    const v = viewOf([mkStep("s1", 0, { status: StepStatus.Running, started_at: 7 })], (s) => {
      s.getStepRelay = () => {
        throw new Error("io error");
      };
    });
    expect(v.map((h) => [h.reason, h.pinKey, h.since])).toEqual([["unreadable", null, 7]]);
  });

  it("a Pending step whose row names another relay: not yet submitted, since its updated_at", () => {
    const v = viewOf([mkStep("s1", 0, { updated_at: 9 })], (s) =>
      s.recordStepRelay(row("s1", "relay-b.invalid")),
    );
    expect(v.map((h) => [h.reason, h.pinKey, h.since])).toEqual([
      ["not_yet_submitted", "relay-b.invalid", 9],
    ]);
  });

  it("a Pending delegated step whose row is unreadable: unreadable, since its updated_at", () => {
    const v = viewOf([mkStep("s1", 0, { updated_at: 9 })], (s) => {
      s.getStepRelay = () => {
        throw new Error("io error");
      };
    });
    expect(v.map((h) => [h.reason, h.since])).toEqual([["unreadable", 9]]);
  });

  it("steps bound to the current relay, Pending steps with no row, and finished steps are not listed", () => {
    const v = viewOf(
      [
        mkStep("s1", 0, { status: StepStatus.Running, started_at: 7 }),
        mkStep("s2", 1),
        mkStep("s3", 2),
        mkStep("s4", 3, { status: StepStatus.Completed }),
      ],
      (s) => {
        s.recordStepRelay(row("s1", "relay-a.invalid"));
        s.recordStepRelay(row("s3", "relay-a.invalid"));
        s.recordStepRelay(row("s4", "relay-b.invalid"));
      },
    );
    expect(v).toEqual([]);
  });

  it("a Running step whose row is unreadable is listed even with no task id and no capability (it blocks)", () => {
    const store = planStore([
      mkStep("s1", 0, { status: StepStatus.Running, started_at: 7, required_capabilities: [] }),
    ]);
    store.getStepRelay = () => {
      throw new Error("io error");
    };
    const engine = new PlanEngine(store, { driverLocks: new PlanDriverLocks() });
    expect(engine.findUnresolvedDelegation(GOAL, MOTE)?.step.step_id).toBe("s1");
    expect(engine.listHeldSteps(MOTE).map((h) => [h.step.step_id, h.reason])).toEqual([
      ["s1", "unreadable"],
    ]);
  });

  it("a legacy Running delegated step with no row and no task id is listed: no relay or task recorded", () => {
    const store = planStore([
      mkStep("s1", 0, {
        status: StepStatus.Running,
        started_at: 7,
        required_capabilities: ["file_system" as never],
      }),
    ]);
    const engine = new PlanEngine(store, { driverLocks: new PlanDriverLocks() });
    expect(engine.findUnresolvedDelegation(GOAL, MOTE)?.step.step_id).toBe("s1");
    const [h] = engine.listHeldSteps(MOTE);
    expect(h?.reason).toBe("no_relay_recorded");
    const words = describeHeldPlanStep(h!, { relayBound: false });
    expect(words.status).toBe("No relay or task was recorded for it on this device");
    expect(words.guidance).toMatch(/^Waiting for its result/);
    // Nothing records that this step was sent, so the guidance must never say
    // it was submitted to a relay — only that it is never resubmitted here.
    expect(words.guidance).toContain("never resubmitted here");
    expect(words.guidance).not.toMatch(/submitted to/);
  });

  it("every Running step that blocks a goal is in the record, and the record lists no other Running step", () => {
    const steps = [
      mkStep("rowA", 0, { status: StepStatus.Running, started_at: 1 }),
      mkStep("noRow", 1, { status: StepStatus.Running, started_at: 1 }),
      mkStep("task", 2, {
        status: StepStatus.Running,
        started_at: 1,
        required_capabilities: [],
        delegation_task_id: "t",
      }),
      mkStep("local", 3, { status: StepStatus.Running, started_at: 1, required_capabilities: [] }),
      mkStep("unread", 4, { status: StepStatus.Running, started_at: 1, required_capabilities: [] }),
    ];
    for (const only of steps) {
      const store = planStore([only]);
      if (only.step_id === "rowA") store.recordStepRelay(row("rowA", "relay-b.invalid"));
      if (only.step_id === "unread") {
        store.getStepRelay = () => {
          throw new Error("io error");
        };
      }
      const engine = new PlanEngine(store, { driverLocks: new PlanDriverLocks() });
      const blocks = engine.findUnresolvedDelegation(GOAL, MOTE) != null;
      const listed = engine.listHeldSteps(MOTE).length > 0;
      expect([only.step_id, listed]).toEqual([only.step_id, blocks]);
    }
  });

  it("with no relay bound, the owner's words never claim a relay is connected now", () => {
    const base = viewOf([mkStep("s1", 0, { status: StepStatus.Running, started_at: 7 })], (s) =>
      s.recordStepRelay(row("s1", "relay-b.invalid")),
    )[0]!;
    for (const reason of ["held_elsewhere", "not_yet_submitted"] as const) {
      const { status, guidance } = describeHeldPlanStep({ ...base, reason }, { relayBound: false });
      expect(`${status} ${guidance}`).not.toContain("connected now");
      expect(guidance).toMatch(/^Waiting for relay relay-b\.invalid/);
    }
  });

  it("the owner's words name the relay and offer no action that ends a step", () => {
    const base = viewOf([mkStep("s1", 0, { status: StepStatus.Running, started_at: 7 })], (s) =>
      s.recordStepRelay(row("s1", "relay-b.invalid")),
    )[0]!;
    const reasons = [
      "held_elsewhere",
      "not_yet_submitted",
      "no_relay_recorded",
      "unreadable",
    ] as const;
    for (const reason of reasons) {
      const { status, guidance } = describeHeldPlanStep({ ...base, reason });
      expect(`${status} ${guidance}`).not.toMatch(
        /abandon|cancel|discard|delete|retry|end the step/i,
      );
      expect(guidance).toMatch(/^Waiting for/);
    }
    expect(describeHeldPlanStep(base).guidance).toContain("reconnect relay relay-b.invalid");
  });
});
