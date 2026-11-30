/**
 * A delegated plan step whose relay row cannot be written is never sent
 * (design runtime-relay-binding 4b rev 10.1 §2 "When the row is written";
 * founder decision D1): it fails before it starts and its plan fails, as
 * main fails any step. Nothing paid has an unknown outcome, so the goal is
 * not blocked, and re-running it re-plans (main's semantics; one Active
 * plan per goal is its own arc). The reviewer's round-3 scenario, through
 * the runtime's goal path.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { MotebitRuntime, NullRenderer, createInMemoryStorage } from "../index";
import type { PlanChunk } from "../index";
import type { StreamingProvider } from "@motebit/ai-core";
import type { AIResponse, ContextPack, DelegatedStepResult, PlanStep } from "@motebit/sdk";
import { PlanStatus, StepStatus } from "@motebit/sdk";
import {
  InMemoryPlanStore,
  STEP_RELAY_NOT_RECORDED,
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

describe("D1: a step whose relay row cannot be written fails before it is sent (runtime goal path)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("fire 1 fails P1 with zero submits for step 2; fire 2 re-plans; never an unknown paid outcome", async () => {
    const { runtime, store, relay, ai, failRows, engine } = setup();
    const pendingStartedAt: string[] = [];
    const update = store.updateStep.bind(store);
    store.updateStep = (id, u) => {
      update(id, u);
      if (store.getStep(id)?.status === StepStatus.Pending && u.started_at != null) {
        pendingStartedAt.push(id);
      }
    };

    const fire1 = await collect(runtime.executePlan(GOAL, "Hire twice"));
    const types1 = fire1.map((c) => c.type);
    expect(types1).toContain("plan_failed");
    expect(types1).not.toContain("plan_undetermined");
    const failed = fire1.find((c) => c.type === "plan_failed");
    const p1 = (failed as { plan: { plan_id: string } }).plan.plan_id;
    const [s1, s2] = store.getStepsForPlan(p1);
    expect(relay.submits).toEqual([planStepIdempotencyKey(s1!, 0)]); // step 2: zero
    expect(store.getStep(s2!.step_id)!.status).toBe(StepStatus.Failed);
    expect(store.getStep(s2!.step_id)!.error_message).toBe(STEP_RELAY_NOT_RECORDED);
    expect(store.getPlan(p1)!.status).toBe(PlanStatus.Failed);
    // Nothing paid has an unknown outcome, so nothing blocks the goal.
    expect(engine.findUnresolvedDelegation(GOAL, MOTE)).toBeNull();
    expect(runtime.listHeldPlanSteps()).toEqual([]);

    failRows.on = false;
    const fire2 = await collect(runtime.executePlan(GOAL, "Hire twice"));
    expect(fire2.map((c) => c.type)).toContain("plan_completed");
    expect(fire2.map((c) => c.type)).not.toContain("plan_undetermined");
    expect(decompositions(ai)).toBe(2); // fire 2 re-planned (main's semantics)
    const p2 = store.listActivePlans(MOTE).length === 0 ? store.getPlanForGoal(GOAL)! : null;
    expect(p2?.plan_id).not.toBe(p1);
    const [t1, t2] = store.getStepsForPlan(p2!.plan_id);
    expect(relay.submits).toEqual([
      planStepIdempotencyKey(s1!, 0),
      planStepIdempotencyKey(t1!, 0),
      planStepIdempotencyKey(t2!, 0),
    ]);
    // P1's step 2 was never sent, and never is.
    expect(relay.submits).not.toContain(planStepIdempotencyKey(s2!, 0));
    expect(pendingStartedAt).toEqual([]);
  });
});
