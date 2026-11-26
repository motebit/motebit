/**
 * A delegated plan step whose relay row cannot be written is held before
 * its first submission (design runtime-relay-binding 4b rev 10.1 §2 "When
 * the row is written"). Its goal must stay blocked: re-running the goal
 * through the runtime resumes that plan, never makes a second plan that
 * buys the first plan's work again (round-3 cold review, F1), and the held
 * step is submitted exactly once, under its own key, once the store writes.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { MotebitRuntime, NullRenderer, createInMemoryStorage } from "../index";
import type { PlanChunk } from "../index";
import type { StreamingProvider } from "@motebit/ai-core";
import type { AIResponse, ContextPack, DelegatedStepResult, PlanStep } from "@motebit/sdk";
import { PlanStatus, StepStatus } from "@motebit/sdk";
import {
  DelegationUndeterminedError,
  InMemoryPlanStore,
  planStepIdempotencyKey,
} from "@motebit/planner";
import type { PlanEngine, StepDelegationAdapter } from "@motebit/planner";

vi.mock("@motebit/ai-core", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@motebit/ai-core");
  return {
    ...actual,
    summarizeConversation: vi.fn().mockResolvedValue(null),
    shouldSummarize: vi.fn().mockReturnValue(false),
    reflect: vi
      .fn()
      .mockResolvedValue({ insights: [], planAdjustments: [], patterns: [], selfAssessment: "" }),
  };
});

const MOTE = "row-hold";
const GOAL = "goal-row-hold";

function provider(): StreamingProvider {
  const decomposition: AIResponse = {
    text: JSON.stringify({
      title: "Hire twice",
      steps: [
        { description: "remote one", prompt: "p1", required_capabilities: ["stdio_mcp"] },
        { description: "remote two", prompt: "p2", required_capabilities: ["stdio_mcp"] },
      ],
    }),
    confidence: 0.9,
    memory_candidates: [],
    state_updates: {},
  };
  return {
    model: "mock-model",
    setModel: vi.fn(),
    generate: vi.fn<(ctx: ContextPack) => Promise<AIResponse>>().mockResolvedValue(decomposition),
    estimateConfidence: vi.fn<() => Promise<number>>().mockResolvedValue(0.9),
    extractMemoryCandidates: vi.fn<(r: AIResponse) => Promise<never[]>>().mockResolvedValue([]),
    async *generateStream(_ctx: ContextPack) {
      yield { type: "done" as const, response: decomposition };
    },
  };
}

/** A relay adapter double: records each paid submission by idempotency key. */
class Relay implements StepDelegationAdapter {
  readonly resubmitsIdempotently = true;
  readonly relayIdentity = { pinKey: "relay-a.invalid", publicKey: null };
  readonly submits: string[] = [];
  delegateStep(
    step: PlanStep,
    _t: number,
    onTaskSubmitted?: (taskId: string) => void,
  ): Promise<DelegatedStepResult> {
    this.submits.push(planStepIdempotencyKey(step, step.retry_count));
    const taskId = `task-${step.step_id}`;
    onTaskSubmitted?.(taskId);
    return Promise.resolve({
      step_id: step.step_id,
      task_id: taskId,
      receipt: { task_id: taskId, status: "completed", result: "ok" } as never,
      result_text: "ok",
    });
  }
  pollTaskResult(): Promise<DelegatedStepResult | null> {
    return Promise.resolve(null);
  }
}

async function collect(gen: AsyncGenerator<PlanChunk>): Promise<PlanChunk[]> {
  const out: PlanChunk[] = [];
  for await (const c of gen) out.push(c);
  return out;
}

function setup(): {
  runtime: MotebitRuntime;
  store: InMemoryPlanStore;
  relay: Relay;
  ai: StreamingProvider;
  failRows: { on: boolean };
  engine: PlanEngine;
} {
  vi.clearAllMocks();
  const store = new InMemoryPlanStore();
  // The relay table write fails for the SECOND step's row while `on`
  // (the step-1 row is written first); step updates keep working.
  const failRows = { on: true };
  const record = store.recordStepRelay.bind(store);
  let rows = 0;
  store.recordStepRelay = (r) => {
    rows++;
    if (failRows.on && rows >= 2) throw new Error("disk full");
    record(r);
  };
  const ai = provider();
  const runtime = new MotebitRuntime(
    { motebitId: MOTE, tickRateHz: 0 },
    { storage: { ...createInMemoryStorage(), planStore: store }, renderer: new NullRenderer(), ai },
  );
  runtime.setLocalCapabilities([]);
  // The double reports a relay identity, so it is installed on the engine
  // directly (the runtime's setDelegationAdapter refuses a relay adapter).
  const engine = (runtime as unknown as { planEngine: PlanEngine }).planEngine;
  const relay = new Relay();
  engine.setDelegationAdapter(relay);
  return { runtime, store, relay, ai, failRows, engine };
}

function decompositions(ai: StreamingProvider): number {
  return vi
    .mocked(ai.generate)
    .mock.calls.filter((c) => c[0].user_message.includes("Decompose this goal")).length;
}

describe("a step whose relay row cannot be written keeps its goal blocked (4b F1)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("fire 2 resumes the held plan: no second plan, step 1 not re-bought, step 2 submitted exactly once", async () => {
    const { runtime, store, relay, ai, failRows } = setup();

    const fire1 = await collect(runtime.executePlan(GOAL, "Hire twice"));
    expect(fire1.map((c) => c.type)).toContain("plan_undetermined");
    const plans = store.listActivePlans(MOTE);
    expect(plans).toHaveLength(1);
    const p1 = plans[0]!.plan_id;
    const [s1, s2] = store.getStepsForPlan(p1);
    expect(relay.submits).toEqual([planStepIdempotencyKey(s1!, 0)]);
    expect(store.getStep(s2!.step_id)!.status).toBe(StepStatus.Pending);

    failRows.on = false;
    await collect(runtime.executePlan(GOAL, "Hire twice"));

    expect(decompositions(ai)).toBe(1); // no P2
    expect(relay.submits).toEqual([planStepIdempotencyKey(s1!, 0), planStepIdempotencyKey(s2!, 0)]);
    expect(store.getPlan(p1)!.status).toBe(PlanStatus.Completed);

    // A later resume of P1 submits nothing more (the plan is done).
    await expect(collect(runtime.resumePlan(p1))).rejects.toThrow(/not active/);
    expect(relay.submits).toHaveLength(2);
  });

  it("while the row still cannot be written, the goal stays blocked: no new plan, no submit, createPlan refuses", async () => {
    const { runtime, store, relay, ai, engine } = setup();

    await collect(runtime.executePlan(GOAL, "Hire twice"));
    const p1 = store.listActivePlans(MOTE)[0]!.plan_id;
    expect(engine.findUnresolvedDelegation(GOAL, MOTE)?.plan.plan_id).toBe(p1);

    const fire2 = await collect(runtime.executePlan(GOAL, "Hire twice"));
    expect(fire2.map((c) => c.type)).toContain("plan_undetermined");
    expect(decompositions(ai)).toBe(1);
    expect(relay.submits).toHaveLength(1);
    expect(store.listActivePlans(MOTE).map((p) => p.plan_id)).toEqual([p1]);
    await expect(
      engine.createPlan(GOAL, MOTE, { goalPrompt: "Hire twice" }, {} as never),
    ).rejects.toBeInstanceOf(DelegationUndeterminedError);
  });
});
