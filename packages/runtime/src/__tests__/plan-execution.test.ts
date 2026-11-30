import { describe, it, expect, vi, beforeEach } from "vitest";
import { MotebitRuntime, NullRenderer, createInMemoryStorage } from "../index";
import type { PlatformAdapters, PlanChunk } from "../index";
import type { StreamingProvider, AgenticChunk } from "@motebit/ai-core";
import type { AIResponse, ContextPack } from "@motebit/sdk";
import { PlanStatus, SensitivityLevel, StepStatus } from "@motebit/sdk";
import { InMemoryPlanStore } from "@motebit/planner";

// === Mock ai-core: override runTurnStreaming, keep everything else real ===

const mockRunTurnStreaming = vi.fn();

vi.mock("@motebit/ai-core", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("@motebit/ai-core");
  return {
    ...actual,
    runTurnStreaming: (...args: unknown[]) =>
      mockRunTurnStreaming(...args) as AsyncGenerator<AgenticChunk>,
    // Stub summarization/reflection to avoid side effects
    summarizeConversation: vi.fn().mockResolvedValue(null),
    shouldSummarize: vi.fn().mockReturnValue(false),
    reflect: vi
      .fn()
      .mockResolvedValue({ insights: [], planAdjustments: [], patterns: [], selfAssessment: "" }),
  };
});

// === Helpers ===

function createMockProvider(
  planSteps?: Array<{ description: string; prompt: string }>,
): StreamingProvider {
  const steps = planSteps ?? [
    { description: "Step 1: Research", prompt: "Research the topic" },
    { description: "Step 2: Summarize", prompt: "Summarize findings" },
  ];

  const decompositionResponse: AIResponse = {
    text: JSON.stringify({
      title: "Test plan",
      steps,
    }),
    confidence: 0.9,
    memory_candidates: [],
    state_updates: {},
  };

  const chatResponse: AIResponse = {
    text: "Hello from mock",
    confidence: 0.8,
    memory_candidates: [],
    state_updates: {},
  };

  return {
    model: "mock-model",
    setModel: vi.fn(),
    generate: vi.fn<(ctx: ContextPack) => Promise<AIResponse>>().mockImplementation(async (ctx) => {
      // Decomposition calls include "Decompose this goal" in user_message
      if (ctx.user_message.includes("Decompose this goal")) {
        return decompositionResponse;
      }
      return chatResponse;
    }),
    estimateConfidence: vi.fn<() => Promise<number>>().mockResolvedValue(0.9),
    extractMemoryCandidates: vi.fn<(r: AIResponse) => Promise<never[]>>().mockResolvedValue([]),
    async *generateStream(_ctx: ContextPack) {
      yield { type: "text" as const, text: "mock stream" };
      yield { type: "done" as const, response: chatResponse };
    },
  };
}

function createAdapters(
  provider?: StreamingProvider,
  planStore?: InMemoryPlanStore,
): PlatformAdapters {
  const storage = planStore ? { ...createInMemoryStorage(), planStore } : createInMemoryStorage();
  return {
    storage,
    renderer: new NullRenderer(),
    ai: provider,
  };
}

function setupStreamMock(responses: string[]): void {
  let callIndex = 0;
  mockRunTurnStreaming.mockImplementation(async function* () {
    const response = responses[callIndex] ?? "default response";
    callIndex++;
    yield { type: "text" as const, text: response };
    yield {
      type: "result" as const,
      result: {
        response,
        memoriesFormed: [],
        memoriesRetrieved: [],
        stateAfter: {
          attention: 0.5,
          processing: 0.1,
          confidence: 0.5,
          affect_valence: 0,
          affect_arousal: 0,
          social_distance: 0.5,
          curiosity: 0.5,
          trust_mode: "full" as never,
          battery_mode: "normal" as never,
        },
        cues: {
          hover_distance: 0.4,
          drift_amplitude: 0.02,
          glow_intensity: 0.3,
          eye_dilation: 0.3,
          smile_curvature: 0,
          speaking_activity: 0,
        },
        iterations: 1,
        toolCallsSucceeded: 0,
        toolCallsBlocked: 0,
        toolCallsFailed: 0,
      },
    };
  });
}

async function collectChunks(gen: AsyncGenerator<PlanChunk>): Promise<PlanChunk[]> {
  const chunks: PlanChunk[] = [];
  for await (const chunk of gen) {
    chunks.push(chunk);
  }
  return chunks;
}

// === Tests ===

describe("MotebitRuntime.executePlan", () => {
  let runtime: MotebitRuntime;
  let provider: StreamingProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    provider = createMockProvider();
    runtime = new MotebitRuntime(
      { motebitId: "plan-test", tickRateHz: 0 },
      createAdapters(provider),
    );
  });

  it("throws without AI provider", async () => {
    const headless = new MotebitRuntime({ motebitId: "no-ai" }, createAdapters());
    await expect(async () => {
      for await (const _chunk of headless.executePlan("goal-1", "Do something")) {
        /* consume */
      }
    }).rejects.toThrow("AI not initialized");
  });

  it("creates and executes a plan, streaming PlanChunks", async () => {
    setupStreamMock(["research result", "summary result"]);

    const chunks = await collectChunks(runtime.executePlan("goal-1", "Research and summarize"));

    const types = chunks.map((c) => c.type);
    expect(types).toContain("plan_created");
    expect(types).toContain("step_started");
    expect(types).toContain("step_completed");
    expect(types).toContain("plan_completed");
  });

  it("#885: a money warning a plan step stashed is logged loudly when the plan stream ends", async () => {
    setupStreamMock(["research result", "summary result"]);
    const warn = vi.fn();
    const rt = new MotebitRuntime(
      { motebitId: "plan-notice", tickRateHz: 0, logger: { warn } } as never,
      createAdapters(createMockProvider()),
    );
    (
      rt as unknown as { interactiveDelegation: { paymentNotices: Array<Record<string, unknown>> } }
    ).interactiveDelegation.paymentNotices.push({
      type: "payment_notice",
      notice: "This hire's wallet ALSO sent another payment (tx sigP, landed)",
      extra_payments: [{ tx_hash: "sigP", status: "landed" }],
    });
    await collectChunks(rt.executePlan("goal-1", "Research and summarize"));
    expect(warn).toHaveBeenCalledWith(
      "delegation.payment_notice",
      expect.objectContaining({ extra_payments: [{ tx_hash: "sigP", status: "landed" }] }),
    );
  });

  it("plan_created chunk includes plan and steps", async () => {
    setupStreamMock(["step 1 done", "step 2 done"]);

    const chunks = await collectChunks(runtime.executePlan("goal-2", "Build something"));

    const planCreated = chunks.find((c) => c.type === "plan_created");
    expect(planCreated).toBeDefined();
    if (planCreated && planCreated.type === "plan_created") {
      expect(planCreated.plan.goal_id).toBe("goal-2");
      expect(planCreated.plan.motebit_id).toBe("plan-test");
      expect(planCreated.plan.status).toBe(PlanStatus.Active);
      expect(planCreated.steps.length).toBe(2);
    }
  });

  it("yields step_chunk events with text content", async () => {
    setupStreamMock(["step 1 output", "step 2 output"]);

    const chunks = await collectChunks(runtime.executePlan("goal-3", "Do work"));

    const stepChunks = chunks.filter((c) => c.type === "step_chunk");
    expect(stepChunks.length).toBeGreaterThan(0);
  });

  it("completes plan with correct final status", async () => {
    setupStreamMock(["done 1", "done 2"]);

    const chunks = await collectChunks(runtime.executePlan("goal-4", "Finish task"));

    const planCompleted = chunks.find((c) => c.type === "plan_completed");
    expect(planCompleted).toBeDefined();
    if (planCompleted && planCompleted.type === "plan_completed") {
      expect(planCompleted.plan.status).toBe(PlanStatus.Completed);
    }
  });

  it("passes available tools to decomposition context", async () => {
    // Register a tool before executing a plan
    runtime
      .getToolRegistry()
      .register({ name: "test_tool", description: "Test", inputSchema: {} }, async () => ({
        ok: true,
      }));

    setupStreamMock(["step done"]);

    // Execute plan — provider.generate will receive availableTools via the decomposition prompt
    const chunks = await collectChunks(runtime.executePlan("goal-5", "Use tools"));

    // Verify plan was created (decomposition succeeded)
    expect(chunks.some((c) => c.type === "plan_created")).toBe(true);

    // The decomposition prompt should have included tool names
    const generateCalls = (provider.generate as ReturnType<typeof vi.fn>).mock.calls;
    const decompositionCall = generateCalls.find((call: unknown[]) =>
      (call[0] as ContextPack).user_message.includes("Available tools"),
    );
    expect(decompositionCall).toBeDefined();
  });
});

describe("MotebitRuntime.resumePlan", () => {
  let runtime: MotebitRuntime;
  let planStore: InMemoryPlanStore;

  beforeEach(() => {
    vi.clearAllMocks();
    planStore = new InMemoryPlanStore();
    const provider = createMockProvider();
    runtime = new MotebitRuntime(
      { motebitId: "resume-test", tickRateHz: 0 },
      {
        storage: { ...createInMemoryStorage(), planStore },
        renderer: new NullRenderer(),
        ai: provider,
      },
    );
  });

  it("throws without AI provider", async () => {
    const headless = new MotebitRuntime({ motebitId: "no-ai" }, createAdapters());
    await expect(async () => {
      for await (const _chunk of headless.resumePlan("plan-1")) {
        /* consume */
      }
    }).rejects.toThrow("AI not initialized");
  });

  it("resumes a plan from where it left off", async () => {
    // Set up a plan with one completed step and one pending step
    planStore.savePlan({
      plan_id: "plan-resume",
      goal_id: "goal-1",
      motebit_id: "resume-test",
      title: "Resume test plan",
      status: PlanStatus.Active,
      created_at: Date.now(),
      updated_at: Date.now(),
      current_step_index: 1,
      total_steps: 2,
      // Created by this runtime: stamped at its tier.
      sensitivity: SensitivityLevel.Personal,
    });

    planStore.saveStep({
      step_id: "step-done",
      plan_id: "plan-resume",
      ordinal: 0,
      description: "Already done",
      prompt: "Was already done",
      depends_on: [],
      optional: false,
      status: StepStatus.Completed,
      result_summary: "Previously completed",
      error_message: null,
      tool_calls_made: 1,
      started_at: Date.now() - 1000,
      completed_at: Date.now() - 500,
      retry_count: 0,
      updated_at: Date.now(),
    });

    planStore.saveStep({
      step_id: "step-pending",
      plan_id: "plan-resume",
      ordinal: 1,
      description: "Still pending",
      prompt: "Do this next",
      depends_on: [],
      optional: false,
      status: StepStatus.Pending,
      result_summary: null,
      error_message: null,
      tool_calls_made: 0,
      started_at: null,
      completed_at: null,
      retry_count: 0,
      updated_at: Date.now(),
    });

    setupStreamMock(["step 2 result"]);

    const chunks = await collectChunks(runtime.resumePlan("plan-resume"));

    // Should only start one step (the pending one)
    const stepStarteds = chunks.filter((c) => c.type === "step_started");
    expect(stepStarteds).toHaveLength(1);

    const types = chunks.map((c) => c.type);
    expect(types).toContain("step_completed");
    expect(types).toContain("plan_completed");

    // Verify final plan status
    const finalPlan = planStore.getPlan("plan-resume");
    expect(finalPlan!.status).toBe(PlanStatus.Completed);
  });

  it("throws when plan does not exist", async () => {
    await expect(async () => {
      for await (const _chunk of runtime.resumePlan("nonexistent")) {
        /* consume */
      }
    }).rejects.toThrow("Plan not found");
  });

  it("throws when plan is not active", async () => {
    planStore.savePlan({
      plan_id: "plan-completed",
      goal_id: "goal-1",
      motebit_id: "resume-test",
      title: "Completed plan",
      status: PlanStatus.Completed,
      created_at: Date.now(),
      updated_at: Date.now(),
      current_step_index: 0,
      total_steps: 0,
      // Created by this runtime: stamped at its tier.
      sensitivity: SensitivityLevel.Personal,
    });

    await expect(async () => {
      for await (const _chunk of runtime.resumePlan("plan-completed")) {
        /* consume */
      }
    }).rejects.toThrow("not active");
  });
});

describe("MotebitRuntime plan execution with custom PlanStoreAdapter", () => {
  it("uses planStore from StorageAdapters when provided", async () => {
    vi.clearAllMocks();
    const planStore = new InMemoryPlanStore();
    const provider = createMockProvider([{ description: "Single step", prompt: "Do it" }]);

    const runtime = new MotebitRuntime(
      { motebitId: "custom-store", tickRateHz: 0 },
      {
        storage: { ...createInMemoryStorage(), planStore },
        renderer: new NullRenderer(),
        ai: provider,
      },
    );

    setupStreamMock(["done"]);

    const chunks = await collectChunks(runtime.executePlan("goal-1", "Simple task"));

    const planCreated = chunks.find((c) => c.type === "plan_created");
    expect(planCreated).toBeDefined();

    // The plan should be stored in our custom planStore
    if (planCreated && planCreated.type === "plan_created") {
      const storedPlan = planStore.getPlan(planCreated.plan.plan_id);
      expect(storedPlan).not.toBeNull();
    }
  });

  it("defaults to InMemoryPlanStore when not provided", async () => {
    vi.clearAllMocks();
    const provider = createMockProvider([{ description: "Single step", prompt: "Do it" }]);

    const runtime = new MotebitRuntime(
      { motebitId: "default-store", tickRateHz: 0 },
      createAdapters(provider),
    );

    setupStreamMock(["done"]);

    // Should not throw — uses default InMemoryPlanStore
    const chunks = await collectChunks(runtime.executePlan("goal-1", "Simple task"));
    expect(chunks.some((c) => c.type === "plan_created")).toBe(true);
    expect(chunks.some((c) => c.type === "plan_completed")).toBe(true);
  });
});

describe("#890: executePlan never re-plans a goal whose delegated step has an unknown paid outcome", () => {
  function heldPlan(
    planStore: InMemoryPlanStore,
    taskId: string | null,
    startedAt: number = Date.now() - 1000,
  ): void {
    planStore.savePlan({
      plan_id: "plan-held",
      goal_id: "goal-890",
      motebit_id: "held-test",
      title: "Held plan",
      status: PlanStatus.Active,
      created_at: Date.now(),
      updated_at: Date.now(),
      current_step_index: 0,
      total_steps: 1,
      // Created by this runtime: stamped at its tier.
      sensitivity: SensitivityLevel.Personal,
    });
    planStore.saveStep({
      step_id: "step-held",
      plan_id: "plan-held",
      ordinal: 0,
      description: "Hire for it",
      prompt: "remote work",
      depends_on: [],
      optional: false,
      required_capabilities: ["stdio_mcp" as never],
      status: StepStatus.Running,
      result_summary: null,
      error_message: "Submission unconfirmed",
      tool_calls_made: 0,
      started_at: startedAt,
      completed_at: null,
      retry_count: 0,
      updated_at: Date.now(),
      ...(taskId != null ? { delegation_task_id: taskId } : {}),
    });
    // Submitted by this runtime to HELD_RELAY: it has a step relay row
    // (design 4b §3.3). A step with no row is held unpolled (step-relay-table).
    planStore.recordStepRelay({
      step_id: "step-held",
      pin_key: HELD_RELAY,
      public_key: null,
      recorded_at: startedAt,
    });
  }

  const HELD_RELAY = "https://relay-held.invalid";

  function runtimeWith(planStore: InMemoryPlanStore): {
    runtime: MotebitRuntime;
    provider: StreamingProvider;
    delegateStep: ReturnType<typeof vi.fn>;
    poll: ReturnType<typeof vi.fn>;
  } {
    vi.clearAllMocks();
    const provider = createMockProvider();
    const runtime = new MotebitRuntime(
      { motebitId: "held-test", tickRateHz: 0 },
      {
        storage: { ...createInMemoryStorage(), planStore },
        renderer: new NullRenderer(),
        ai: provider,
      },
    );
    // The relay the step was submitted to, bound with plan-step hooks (the
    // runtime builds the adapter, design 4b §2). `poll` answers a task query;
    // `delegateStep` counts submissions.
    const delegateStep = vi.fn();
    const poll = vi.fn().mockResolvedValue(null);
    const relayFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        delegateStep(url);
        return new Response(JSON.stringify({ task_id: "t-new" }), { status: 201 });
      }
      const parts = String(url).split("/");
      const r = (await poll(parts[parts.length - 1], "step-held")) as {
        receipt?: unknown;
      } | null;
      return new Response(
        JSON.stringify({ task: { status: "running" }, receipt: r?.receipt ?? null }),
      );
    });
    runtime.bindRelay({
      syncUrl: HELD_RELAY,
      authToken: async () => "",
      tools: false,
      invokeCapability: false,
      planSteps: {
        sendRaw: () => {},
        onCustomMessage: () => () => {},
        fetch: relayFetch as unknown as typeof fetch,
      },
    });
    return { runtime, provider, delegateStep, poll };
  }

  it("resumes the held plan — polls the relay, holds, and neither decomposes nor delegates again", async () => {
    const planStore = new InMemoryPlanStore();
    heldPlan(planStore, "task-held");
    const { runtime, provider, delegateStep, poll } = runtimeWith(planStore);

    const chunks = await collectChunks(runtime.executePlan("goal-890", "Hire for it"));

    expect(chunks.map((c) => c.type)).toEqual(["plan_undetermined"]);
    expect(poll).toHaveBeenCalledWith("task-held", "step-held");
    expect(delegateStep).not.toHaveBeenCalled();
    // No decomposition call: no new plan was made.
    expect(
      vi
        .mocked(provider.generate)
        .mock.calls.filter((c) => c[0].user_message.includes("Decompose this goal")),
    ).toHaveLength(0);
    expect(planStore.getPlan("plan-held")!.status).toBe(PlanStatus.Active);
  });

  it("holds a step with no task id without polling, and never delegates it again", async () => {
    const planStore = new InMemoryPlanStore();
    // Past the relay's idempotency window: a re-post could admit a new task,
    // so the step holds (a step inside the window re-posts under its key).
    heldPlan(planStore, null, Date.now() - 21 * 60 * 60 * 1000);
    const { runtime, delegateStep, poll } = runtimeWith(planStore);

    const chunks = await collectChunks(runtime.executePlan("goal-890", "Hire for it"));

    expect(chunks.map((c) => c.type)).toEqual(["plan_undetermined"]);
    expect(poll).not.toHaveBeenCalled();
    expect(delegateStep).not.toHaveBeenCalled();
  });

  it("settles the held step from the relay's receipt and finishes the plan", async () => {
    const planStore = new InMemoryPlanStore();
    heldPlan(planStore, "task-held");
    const { runtime, delegateStep, poll } = runtimeWith(planStore);
    poll.mockResolvedValue({
      step_id: "step-held",
      task_id: "task-held",
      result_text: "the work",
      receipt: { task_id: "task-held", status: "completed", result: "the work" },
    });

    const chunks = await collectChunks(runtime.executePlan("goal-890", "Hire for it"));

    expect(chunks.map((c) => c.type)).toContain("plan_completed");
    expect(delegateStep).not.toHaveBeenCalled();
    expect(planStore.getStep("step-held")!.status).toBe(StepStatus.Completed);
  });
});
