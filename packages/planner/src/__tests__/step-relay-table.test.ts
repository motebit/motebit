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
import { PlanEngine } from "../plan-engine.js";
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
  ) {
    this.relayIdentity = { pinKey: name, publicKey: null };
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
async function heldAtA(mode: "lost" | "held"): Promise<{
  store: InMemoryPlanStore;
  engine: PlanEngine;
  a: Relay;
}> {
  const store = planStore([mkStep("s1", 0), mkStep("s2", 1)]);
  const a = new Relay("relay-a.invalid", mode);
  const engine = engineOn(store, a);
  const first = await collect(engine.executePlan(PLAN, deps));
  expect(first.map((c) => c.type)).toContain("plan_undetermined");
  expect(store.getStep("s1")!.status).toBe(StepStatus.Running);
  return { store, engine, a };
}

afterEach(() => {
  vi.unstubAllGlobals();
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
    expect(view[0]!.boundElsewhere).toBe(true);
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

  it("a row that cannot be written: nothing is submitted, the step is not Running, and its plan is held, not failed", async () => {
    const store = planStore([mkStep("s1", 0)]);
    (store as unknown as { startStepUnderRelay: unknown }).startStepUnderRelay = () => {
      throw new Error("disk full");
    };
    store.recordStepRelay = () => {
      throw new Error("disk full");
    };
    const a = new Relay("relay-a.invalid", "complete");
    const engine = engineOn(store, a);

    const chunks = await collect(engine.executePlan(PLAN, deps));

    expect(a.submits).toEqual([]); // zero POSTs
    expect(store.getStep("s1")!.status).toBe(StepStatus.Pending);
    expect(engine.getStepRelay("s1")).toBeNull();
    expect(chunks.map((c) => c.type)).toContain("plan_undetermined");
    expect(chunks.map((c) => c.type)).not.toContain("step_started");
    // Held, not failed: the plan stays Active, so a runner resumes it.
    expect(store.getPlan(PLAN)!.status).toBe(PlanStatus.Active);
  });
});

describe("a Pending step held before its first submission keeps its goal blocked (4b F1)", () => {
  function failingRows(store: InMemoryPlanStore): void {
    store.recordStepRelay = () => {
      throw new Error("disk full");
    };
  }

  it("the row-write hold is durable: a fresh engine on the same store still blocks the goal", async () => {
    const store = planStore([mkStep("s1", 0)]);
    failingRows(store);
    await collect(
      engineOn(store, new Relay("relay-a.invalid", "complete")).executePlan(PLAN, deps),
    );

    // A restarted process: a new engine, nothing in memory.
    const fresh = engineOn(store, new Relay("relay-a.invalid", "complete"));
    expect(fresh.findUnresolvedDelegation(GOAL, MOTE)?.step.step_id).toBe("s1");
    await expect(
      fresh.createPlan(GOAL, MOTE, { goalPrompt: "again" }, deps),
    ).rejects.toBeInstanceOf(DelegationUndeterminedError);
  });

  it("when the step cannot be marked either, this process still blocks the goal", async () => {
    const store = planStore([mkStep("s1", 0)]);
    failingRows(store);
    const update = store.updateStep.bind(store);
    store.updateStep = (id, u) => {
      if (u.status === undefined && u.started_at != null) throw new Error("disk full");
      update(id, u);
    };
    const engine = engineOn(store, new Relay("relay-a.invalid", "complete"));
    await collect(engine.executePlan(PLAN, deps));

    expect(store.getStep("s1")!.started_at).toBeNull();
    expect(engine.findUnresolvedDelegation(GOAL, MOTE)?.step.step_id).toBe("s1");
  });

  it("a Pending step with a row (its Running write did not land) blocks the goal, then is submitted once on resume", async () => {
    const store = planStore([mkStep("s1", 0)]);
    store.recordStepRelay({
      step_id: "s1",
      pin_key: "relay-a.invalid",
      public_key: null,
      recorded_at: 1,
    });
    const a = new Relay("relay-a.invalid", "complete");
    const engine = engineOn(store, a);

    expect(engine.findUnresolvedDelegation(GOAL, MOTE)?.step.step_id).toBe("s1");
    await collect(engine.resumePlan(PLAN, deps));
    expect(a.submits).toEqual([planStepIdempotencyKey({ plan_id: PLAN, step_id: "s1" }, 0)]);
    expect(engine.findUnresolvedDelegation(GOAL, MOTE)).toBeNull();
  });

  it("an unreadable row fails closed: a Pending delegated step is not submitted and blocks its goal", async () => {
    const store = planStore([mkStep("s1", 0)]);
    store.getStepRelay = () => {
      throw new Error("io error");
    };
    const a = new Relay("relay-a.invalid", "complete");
    const engine = engineOn(store, a);

    expect(engine.findUnresolvedDelegation(GOAL, MOTE)?.step.step_id).toBe("s1");
    await collect(engine.executePlan(PLAN, deps));
    expect(a.submits).toEqual([]);
    expect(store.getStep("s1")!.status).toBe(StepStatus.Pending);
  });

  it("an Active plan with no held step does not block its goal (regression guard)", () => {
    const store = planStore([mkStep("s1", 0)]);
    const engine = engineOn(store, new Relay("relay-a.invalid", "complete"));
    expect(engine.findUnresolvedDelegation(GOAL, MOTE)).toBeNull();
  });
});
