/**
 * The runtime owns the plan-step adapter (design runtime-relay-binding 4b
 * rev 10.1 §2 "End-game shape", §3 changes 2 and 4, §4).
 *
 * A REAL runtime over an in-memory plan store, a mock provider, and fake
 * relays on `.invalid` hosts (a stubbed fetch + a fake socket per relay).
 * Plan steps are seeded Pending (or held) and driven with `resumePlan`.
 *
 * All of these are red on main: main's `bindRelay` installs no plan-step
 * adapter at all, so a delegated step fails "not available locally" (or a
 * surface-built adapter was the only one, and nothing aborted it). The one
 * exception is marked: "the A wait never receives B's failed frame" is
 * held on main by per-session listener sets, so it guards the new slot.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { MotebitRuntime, NullRenderer, createInMemoryStorage } from "../index";
import type { PlanChunk, PlanStepTransport, StepDelegationAdapter } from "../index";
import type { StreamingProvider } from "@motebit/ai-core";
import type { AIResponse, ContextPack, MotebitId, DeviceId, ExecutionReceipt } from "@motebit/sdk";
import { PlanStatus, SensitivityLevel, StepStatus } from "@motebit/sdk";
import type { PlanStep, PlanId } from "@motebit/sdk";
import { InMemoryPlanStore } from "@motebit/planner";

const ME = "mote-4b";
const RELAY_A = "https://relay-a.invalid";
const RELAY_B = "https://relay-b.invalid";
const PIN_A = "https://relay-a.invalid";

function provider(): StreamingProvider {
  const chat: AIResponse = {
    text: "ok",
    confidence: 0.8,
    memory_candidates: [],
    state_updates: {},
  };
  return {
    model: "mock-model",
    setModel: vi.fn(),
    generate: vi.fn<(ctx: ContextPack) => Promise<AIResponse>>().mockResolvedValue(chat),
    estimateConfidence: vi.fn<() => Promise<number>>().mockResolvedValue(0.9),
    extractMemoryCandidates: vi.fn<(r: AIResponse) => Promise<never[]>>().mockResolvedValue([]),
    async *generateStream(_ctx: ContextPack) {
      yield { type: "text" as const, text: "ok" };
      yield { type: "done" as const, response: chat };
    },
  };
}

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

function step(id: string, planId: string, ordinal: number, over: Partial<PlanStep> = {}): PlanStep {
  return {
    step_id: id,
    plan_id: planId as PlanId,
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

function seedPlan(store: InMemoryPlanStore, planId: string, goalId: string, steps: PlanStep[]) {
  store.savePlan({
    plan_id: planId as PlanId,
    goal_id: goalId,
    motebit_id: ME as MotebitId,
    title: "Hire",
    status: PlanStatus.Active,
    created_at: Date.now(),
    updated_at: Date.now(),
    current_step_index: 0,
    total_steps: steps.length,
    sensitivity: SensitivityLevel.Personal,
  });
  for (const s of steps) store.saveStep(s);
}

interface Req {
  relay: string;
  method: string;
  path: string;
  auth: string | null;
  at: number;
}

function urlOf(input: RequestInfo | URL): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

/** A fake relay: admits a task per POST and answers a task query as pending. */
function fakeRelay(name: string, log: Req[]): typeof fetch {
  let n = 0;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = urlOf(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    log.push({
      relay: name,
      method: init?.method ?? "GET",
      path: new URL(url).pathname,
      auth: headers["Authorization"] ?? null,
      at: Date.now(),
    });
    if (init?.method === "POST") {
      n++;
      return new Response(
        JSON.stringify({ task_id: `${name}-t${n}`, routing_choice: { selected_agent: "worker" } }),
        { status: 201 },
      );
    }
    return new Response(JSON.stringify({ task: { status: "running" }, receipt: null }));
  }) as typeof fetch;
}

/** A fake socket the surface would own: frames are delivered by the test. */
function fakeSocket() {
  const listeners = new Set<(msg: { type: string; [k: string]: unknown }) => void>();
  return {
    listeners,
    sent: [] as string[],
    deliver(msg: { type: string; [k: string]: unknown }) {
      for (const l of [...listeners]) l(msg);
    },
  };
}

function hooks(
  sock: ReturnType<typeof fakeSocket>,
  fetchImpl: typeof fetch,
  extra: Partial<PlanStepTransport> = {},
): PlanStepTransport {
  return {
    sendRaw: (d) => sock.sent.push(d),
    onCustomMessage: (cb) => {
      sock.listeners.add(cb);
      return () => {
        sock.listeners.delete(cb);
      };
    },
    fetch: fetchImpl,
    ...extra,
  };
}

function runtimeOn(store: InMemoryPlanStore): MotebitRuntime {
  return new MotebitRuntime(
    { motebitId: ME, tickRateHz: 0 },
    {
      storage: { ...createInMemoryStorage(), planStore: store },
      renderer: new NullRenderer(),
      ai: provider(),
    },
  );
}

async function collect(gen: AsyncGenerator<PlanChunk>): Promise<PlanChunk[]> {
  const out: PlanChunk[] = [];
  for await (const c of gen) out.push(c);
  return out;
}

async function until(cond: () => boolean, ms = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("condition not met in time");
    await new Promise((r) => setTimeout(r, 2));
  }
}

const bindA = (rt: MotebitRuntime, t: PlanStepTransport, token = async () => "tok-a") =>
  rt.bindRelay({
    syncUrl: RELAY_A,
    authToken: token,
    tools: false,
    invokeCapability: false,
    planSteps: t,
  });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("bindRelay builds and installs the plan-step adapter", () => {
  it("a plan step reaches the bound relay and completes from a frame on the surface's socket", async () => {
    const store = new InMemoryPlanStore();
    seedPlan(store, "p1", "g1", [step("s1", "p1", 0)]);
    const rt = runtimeOn(store);
    const log: Req[] = [];
    const sock = fakeSocket();
    bindA(rt, hooks(sock, fakeRelay("A", log)));

    const run = collect(rt.resumePlan("p1"));
    await until(() => log.some((r) => r.method === "POST"));
    sock.deliver({ type: "task_result", task_id: "A-t1", receipt: receipt("A-t1") });
    const chunks = await run;

    expect(chunks.map((c) => c.type)).toContain("plan_completed");
    expect(log.filter((r) => r.method === "POST").map((r) => r.relay)).toEqual(["A"]);
    expect(log[0]!.auth).toBe("Bearer tok-a");
    expect(rt.listHeldPlanSteps()).toEqual([]);
  });

  it("a binding whose URL cannot be pinned installs no adapter: nothing is submitted, polled or resubmitted", async () => {
    const store = new InMemoryPlanStore();
    seedPlan(store, "p1", "g1", [
      step("held-1", "p1", 0, {
        status: StepStatus.Running,
        started_at: Date.now(),
        delegation_task_id: "t-old",
      }),
    ]);
    seedPlan(store, "p2", "g2", [
      step("held-2", "p2", 0, { status: StepStatus.Running, started_at: Date.now() }),
    ]);
    seedPlan(store, "p3", "g3", [step("fresh", "p3", 0)]);
    const rt = runtimeOn(store);
    const log: Req[] = [];
    rt.bindRelay({
      syncUrl: "https://relay-a.invalid/?unpinnable",
      authToken: async () => "tok",
      tools: false,
      invokeCapability: false,
      planSteps: hooks(fakeSocket(), fakeRelay("A", log)),
    });

    await collect(rt.resumePlan("p1"));
    await collect(rt.resumePlan("p2"));
    await collect(rt.recoverDelegatedSteps());
    const fresh = await collect(rt.resumePlan("p3"));

    expect(log).toEqual([]);
    expect(store.getStep("held-1")!.status).toBe(StepStatus.Running);
    expect(store.getStep("held-2")!.status).toBe(StepStatus.Running);
    expect(fresh.find((c) => c.type === "step_failed")).toBeDefined();
    expect(store.getStep("fresh")!.error_message).toMatch(/not available locally/);
  });
});

describe("unbind and a new generation remove and abort the adapter", () => {
  it("unbind mid-step: the step is held (undetermined), not failed; nothing more reaches A; no failure report; the goal stays blocked", async () => {
    const store = new InMemoryPlanStore();
    seedPlan(store, "p1", "g1", [step("s1", "p1", 0), step("s2", "p1", 1)]);
    const rt = runtimeOn(store);
    const log: Req[] = [];
    const failures: string[] = [];
    bindA(
      rt,
      hooks(fakeSocket(), fakeRelay("A", log), {
        onDelegationFailure: (_s, _a, e) => failures.push(e),
      }),
    );

    const run = collect(rt.resumePlan("p1"));
    await until(() => log.some((r) => r.method === "POST"));
    rt.unbindRelay();
    const unboundAt = log.length;
    const chunks = await run;

    expect(chunks.map((c) => c.type)).toContain("plan_undetermined");
    expect(chunks.map((c) => c.type)).not.toContain("step_failed");
    expect(log.slice(unboundAt)).toEqual([]);
    expect(failures).toEqual([]);
    expect(store.getStep("s1")!.status).toBe(StepStatus.Running);
    expect(store.getStep("s1")!.delegation_task_id).toBe("A-t1");
    expect(store.getStep("s1")!.retry_count).toBe(0);
    expect(store.getStep("s2")!.status).toBe(StepStatus.Pending);
    expect(store.getPlan("p1" as PlanId)!.status).toBe(PlanStatus.Active);

    // A later plan step reaches no relay: nothing is installed.
    seedPlan(store, "p9", "g9", [step("s9", "p9", 0)]);
    await collect(rt.resumePlan("p9"));
    expect(log.slice(unboundAt)).toEqual([]);
    expect(store.getStep("s9")!.error_message).toMatch(/not available locally/);
  });

  it("a rebind to B aborts A's adapter; B's failed task_result frame for A's task never reaches the A wait (no rotation, task id kept)", async () => {
    // Guard for the new slot: main held this through per-session listener sets.
    const store = new InMemoryPlanStore();
    seedPlan(store, "p1", "g1", [step("s1", "p1", 0)]);
    const rt = runtimeOn(store);
    const logA: Req[] = [];
    const logB: Req[] = [];
    const sockA = fakeSocket();
    const sockB = fakeSocket();
    bindA(rt, hooks(sockA, fakeRelay("A", logA)));

    const run = collect(rt.resumePlan("p1"));
    await until(() => logA.some((r) => r.method === "POST"));
    rt.bindRelay({
      syncUrl: RELAY_B,
      authToken: async () => "tok-b",
      tools: false,
      invokeCapability: false,
      planSteps: hooks(sockB, fakeRelay("B", logB)),
    });
    sockB.deliver({ type: "task_result", task_id: "A-t1", receipt: receipt("A-t1", "failed") });
    sockA.deliver({ type: "task_result", task_id: "A-t1", receipt: receipt("A-t1", "failed") });
    await run;

    expect(store.getStep("s1")!.status).toBe(StepStatus.Running);
    expect(store.getStep("s1")!.retry_count).toBe(0);
    expect(store.getStep("s1")!.delegation_task_id).toBe("A-t1");
    expect(logA.filter((r) => r.method === "POST")).toHaveLength(1);
    expect(logB).toEqual([]);
    // The held view names A.
    const held = rt.listHeldPlanSteps();
    expect(held.map((h) => [h.step.step_id, h.relay?.pinKey, h.boundElsewhere])).toEqual([
      ["s1", PIN_A, true],
    ]);
  });

  it("a same-generation bind without planSteps removes and aborts the adapter", async () => {
    const store = new InMemoryPlanStore();
    seedPlan(store, "p1", "g1", [step("s1", "p1", 0)]);
    const rt = runtimeOn(store);
    const log: Req[] = [];
    bindA(rt, hooks(fakeSocket(), fakeRelay("A", log)));

    const run = collect(rt.resumePlan("p1"));
    await until(() => log.some((r) => r.method === "POST"));
    rt.bindRelay({
      syncUrl: RELAY_A,
      authToken: async () => "tok-a",
      tools: false,
      invokeCapability: false,
    });
    const at = log.length;
    const chunks = await run;

    expect(chunks.map((c) => c.type)).toContain("plan_undetermined");
    expect(log.slice(at)).toEqual([]);
    seedPlan(store, "p2", "g2", [step("s2", "p2", 0)]);
    await collect(rt.resumePlan("p2"));
    expect(log.slice(at)).toEqual([]);
    expect(store.getStep("s2")!.error_message).toMatch(/not available locally/);
  });
});

describe("a same-generation bindRelay keeps the adapter (#816)", () => {
  it("keeps the installed adapter object; a wait begun on the old socket hears the new one; the next submit uses the new token source", async () => {
    const store = new InMemoryPlanStore();
    seedPlan(store, "p1", "g1", [step("s1", "p1", 0), step("s2", "p1", 1)]);
    const rt = runtimeOn(store);
    const log: Req[] = [];
    const relay = fakeRelay("A", log);
    const sock1 = fakeSocket();
    const sock2 = fakeSocket();
    const engine = (rt as unknown as { planEngine: { setDelegationAdapter: (a: unknown) => void } })
      .planEngine;
    const installs = vi.spyOn(engine, "setDelegationAdapter");
    bindA(rt, hooks(sock1, relay));
    expect(installs).toHaveBeenCalledTimes(1);

    const run = collect(rt.resumePlan("p1"));
    await until(() => log.some((r) => r.method === "POST"));
    // A re-Connect / token-expiry reconnect to the SAME relay: new socket, new token source.
    bindA(rt, hooks(sock2, relay), async () => "tok-a2");
    expect(installs).toHaveBeenCalledTimes(1); // the same adapter object stays installed
    expect(sock1.listeners.size).toBe(0); // the slot left the old socket

    sock2.deliver({ type: "task_result", task_id: "A-t1", receipt: receipt("A-t1") });
    await until(() => log.filter((r) => r.method === "POST").length === 2);
    sock2.deliver({ type: "task_result", task_id: "A-t2", receipt: receipt("A-t2") });
    const chunks = await run;

    expect(chunks.map((c) => c.type)).toContain("plan_completed");
    const posts = log.filter((r) => r.method === "POST");
    expect(posts.map((r) => r.auth)).toEqual(["Bearer tok-a", "Bearer tok-a2"]);
  });
});

describe("setDelegationAdapter is for non-relay adapters", () => {
  it("aborts and forgets a runtime-owned adapter before installing the caller's", async () => {
    const store = new InMemoryPlanStore();
    seedPlan(store, "p1", "g1", [step("s1", "p1", 0)]);
    const rt = runtimeOn(store);
    const log: Req[] = [];
    bindA(rt, hooks(fakeSocket(), fakeRelay("A", log)));

    const run = collect(rt.resumePlan("p1"));
    await until(() => log.some((r) => r.method === "POST"));
    const local: StepDelegationAdapter = {
      relayIdentity: null,
      delegateStep: vi.fn(),
    };
    rt.setDelegationAdapter(local);
    const at = log.length;
    await run;

    expect(log.slice(at)).toEqual([]);
    expect(store.getStep("s1")!.status).toBe(StepStatus.Running);
  });

  it("refuses an adapter that reports a relay identity", () => {
    const rt = runtimeOn(new InMemoryPlanStore());
    expect(() =>
      rt.setDelegationAdapter({
        relayIdentity: { pinKey: PIN_A, publicKey: null },
        delegateStep: vi.fn(),
      }),
    ).toThrow(/non-relay adapter only/);
  });
});

describe("createPollingDelegationAdapter (delegate --plan)", () => {
  it("is built from the binding: per-submit token, the binding's relay identity, the bound relay; aborted by unbind", async () => {
    const store = new InMemoryPlanStore();
    seedPlan(store, "p1", "g1", [step("s1", "p1", 0), step("s2", "p1", 1)]);
    const rt = runtimeOn(store);
    expect(rt.createPollingDelegationAdapter()).toBeNull(); // unbound: nothing

    const log: Req[] = [];
    const relay = fakeRelay("A", log);
    let polls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const r = await relay(input, init);
        if ((init?.method ?? "GET") === "GET") {
          polls++;
          const id = urlOf(input).split("/").pop()!;
          // s1's task completes; s2's stays pending.
          if (id === "A-t1") return new Response(JSON.stringify({ receipt: receipt("A-t1") }));
        }
        return r;
      }),
    );
    const audiences: string[] = [];
    rt.bindRelay({
      syncUrl: RELAY_A,
      authToken: async (aud) => {
        audiences.push(String(aud));
        return `tok-${audiences.length}`;
      },
      tools: true,
      invokeCapability: false,
    });
    const adapter = rt.createPollingDelegationAdapter({ pollIntervalMs: 2 })!;
    expect(adapter.relayIdentity).toEqual({ pinKey: PIN_A, publicKey: null });

    const run = collect(rt.resumePlan("p1"));
    await until(() => log.filter((r) => r.method === "POST").length === 2 && polls > 2);
    rt.unbindRelay();
    const at = log.length;
    const chunks = await run;

    expect(chunks.map((c) => c.type)).toContain("plan_undetermined");
    expect(store.getStep("s1")!.status).toBe(StepStatus.Completed);
    expect(store.getStep("s2")!.status).toBe(StepStatus.Running);
    expect(log.slice(at)).toEqual([]);
    expect(log.every((r) => r.relay === "A")).toBe(true);
    // A task:submit token minted for EACH submission.
    expect(audiences.filter((a) => a === "task:submit")).toHaveLength(2);
    const posts = log.filter((r) => r.method === "POST");
    expect(new Set(posts.map((p) => p.auth)).size).toBe(2);
  });

  it("a new generation aborts it", async () => {
    const store = new InMemoryPlanStore();
    seedPlan(store, "p1", "g1", [step("s1", "p1", 0)]);
    const rt = runtimeOn(store);
    const log: Req[] = [];
    vi.stubGlobal("fetch", vi.fn(fakeRelay("A", log)));
    rt.bindRelay({
      syncUrl: RELAY_A,
      authToken: async () => "t",
      tools: true,
      invokeCapability: false,
    });
    rt.createPollingDelegationAdapter({ pollIntervalMs: 2 });

    const run = collect(rt.resumePlan("p1"));
    await until(() => log.some((r) => r.method === "POST"));
    rt.bindRelay({
      syncUrl: RELAY_B,
      authToken: async () => "t",
      tools: true,
      invokeCapability: false,
    });
    const at = log.length;
    await run;

    expect(log.slice(at)).toEqual([]);
    expect(store.getStep("s1")!.status).toBe(StepStatus.Running);
  });
});

describe("unbindRelay in the gap after settleHeldStep says resubmit (#890)", () => {
  it("at every microtask depth 0–119 the held step stays held (never Failed) and its goal stays blocked", async () => {
    const store = new InMemoryPlanStore();
    const rt = runtimeOn(store);
    const log: Req[] = [];
    const relay = fakeRelay("A", log);
    const failedAt: number[] = [];
    for (let depth = 0; depth < 120; depth++) {
      const planId = `p-gap-${depth}`;
      const stepId = `${planId}-s1`;
      // Submitted at A, its answer lost: Running, no task id, a row naming A.
      seedPlan(store, planId, `g-gap-${depth}`, [
        step(stepId, planId, 0, { status: StepStatus.Running, started_at: Date.now() }),
      ]);
      store.recordStepRelay({
        step_id: stepId,
        pin_key: PIN_A,
        public_key: null,
        recorded_at: Date.now(),
      });
      bindA(rt, hooks(fakeSocket(), relay));
      let p: Promise<void> = Promise.resolve();
      for (let i = 0; i < depth; i++) p = p.then(() => {});
      void p.then(() => rt.unbindRelay());

      await collect(rt.resumePlan(planId));

      const s = store.getStep(stepId)!;
      if (
        s.status === StepStatus.Failed ||
        store.getPlan(planId as PlanId)!.status !== PlanStatus.Active
      ) {
        failedAt.push(depth);
      }
    }
    expect(failedAt).toEqual([]);
    // Every one of those goals is still blocked by its held step.
    expect(rt.listHeldPlanSteps()).toHaveLength(120);
  });
});
