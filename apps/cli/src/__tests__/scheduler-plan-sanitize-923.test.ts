/**
 * #923 PR 0 follow-up: the goal scheduler prints a plan step's failure and a
 * plan's failure or held reason (relay- or worker-controlled text: it wraps
 * the relay's own refusal) only through `sanitizeRelayText`, capped at 500.
 *
 * The REAL `GoalScheduler` over a REAL `MotebitRuntime` and SQLite store; the
 * plan engine's stream is replaced by chunks carrying raw control bytes (OSC
 * with BEL, CSI, a bare BEL) and more than the cap. Terminal output is
 * captured at `writeLine`, with colors off. Ephemeral keys, no network.
 *
 * Tampered by `scripts/tampers/executor-priced-worker-0.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const out = vi.hoisted(() => ({ lines: [] as string[] }));

vi.mock("@motebit/memory-graph", async () => {
  const actual =
    await vi.importActual<typeof import("@motebit/memory-graph")>("@motebit/memory-graph");
  return { ...actual, embedText: (text: string) => Promise.resolve(actual.embedTextHash(text)) };
});
vi.mock("../terminal.js", async (orig) => ({
  ...(await orig<typeof import("../terminal.js")>()),
  writeLine: (text: string) => {
    out.lines.push(text);
  },
  writeOutput: () => {},
}));
vi.mock("../colors.js", async (orig) => ({
  ...(await orig<typeof import("../colors.js")>()),
  dim: (s: string) => s,
  warn: (s: string) => s,
  error: (s: string) => s,
}));

import { MotebitRuntime, NullRenderer, createInMemoryStorage } from "@motebit/runtime";
import type { StreamingProvider } from "@motebit/ai-core";
import type { AIResponse, ContextPack, PlanStep } from "@motebit/sdk";
import { APPROVAL_PRESET_CONFIGS, SensitivityLevel } from "@motebit/sdk";
import { InMemoryPlanStore, PlanEngine } from "@motebit/planner";
import type { PlanChunk } from "@motebit/planner";
import { createMotebitDatabase, type MotebitDatabase } from "@motebit/persistence";
import { generateKeypair } from "@motebit/crypto";
import { GoalScheduler } from "../scheduler.js";

const ME = "mote-sched-923";
const KEYS = await generateKeypair();

const hostile = "\u001b]0;pwned\u0007\u001b[2Jrefused\u0007now " + "x".repeat(600);
/** `sanitizeRelayText(hostile, 500)`. */
const clean = `refused now ${"x".repeat(488)}… (112 more characters)`;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

/** A provider that plans one step. */
function planner(): StreamingProvider {
  const plain = (text: string): AIResponse => ({
    text,
    confidence: 0.8,
    memory_candidates: [],
    state_updates: {},
  });
  const gen = (ctx: ContextPack): AIResponse =>
    JSON.stringify(ctx.conversation_history ?? []).includes("planning engine")
      ? plain(JSON.stringify({ title: "Plan", steps: [{ description: "do", prompt: "do" }] }))
      : plain("done");
  return {
    model: "mock-model",
    setModel: vi.fn(),
    generate: vi.fn(async (ctx: ContextPack) => gen(ctx)),
    estimateConfidence: vi.fn(async () => 0.8),
    extractMemoryCandidates: vi.fn(async () => []),
    async *generateStream(ctx: ContextPack) {
      const response = gen(ctx);
      if (response.text) yield { type: "text" as const, text: response.text };
      yield { type: "done" as const, response };
    },
  };
}

let db: MotebitDatabase;
const originalFetch = globalThis.fetch;
beforeEach(() => {
  out.lines.length = 0;
  db = createMotebitDatabase(":memory:");
  globalThis.fetch = (async () => {
    throw new Error("no network in this test");
  }) as typeof fetch;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
});

/** Run one plan goal whose stream is `chunks(planId)`; returns the printed lines. */
async function runPlanGoal(
  chunks: (plan: NonNullable<ReturnType<InMemoryPlanStore["getPlan"]>>) => PlanChunk[],
): Promise<string[]> {
  const runtime = new MotebitRuntime(
    { motebitId: ME, tickRateHz: 0, signingKeys: KEYS },
    { storage: createInMemoryStorage(), renderer: new NullRenderer(), ai: planner() },
  );
  runtime.setProviderMode("on-device");
  const planStore = new InMemoryPlanStore();
  const engine = new PlanEngine(planStore);
  engine.executePlan = async function* (planId: string) {
    for (const c of chunks(planStore.getPlan(planId)!)) yield c;
  } as unknown as typeof engine.executePlan;
  db.goalStore.add({
    sensitivity: SensitivityLevel.None,
    goal_id: "goal-923",
    motebit_id: ME,
    prompt: "tidy the inbox",
    interval_ms: 0,
    last_run_at: null,
    enabled: true,
    created_at: Date.now(),
    mode: "recurring",
    status: "active",
    parent_goal_id: null,
    max_retries: 3,
    consecutive_failures: 0,
    wall_clock_ms: null,
    project_id: null,
  });
  const s = new GoalScheduler(
    runtime,
    db.goalStore,
    db.approvalStore,
    db.goalOutcomeStore,
    db.goalRunStore,
    db.toolAuditSink,
    ME,
    APPROVAL_PRESET_CONFIGS["cautious"]!.denyAbove,
  );
  s.setPlanEngine(engine, planStore);
  await s.tickOnce();
  s.stop();
  for (const line of out.lines) expect(line).not.toMatch(CONTROL);
  return out.lines;
}

const step = { ordinal: 0 } as unknown as PlanStep;
const D = "#923 PR 0 follow-up: the scheduler sanitizes plan failure text";

describe(D, () => {
  it("step_failed: the error is printed clean and capped at 500", async () => {
    const lines = await runPlanGoal(() => [{ type: "step_failed", step, error: hostile }]);
    expect(lines).toContain(`\n  [step 1 failed: ${clean}]`);
  });

  it("plan_failed: the reason is printed clean and capped at 500", async () => {
    const lines = await runPlanGoal((plan) => [{ type: "plan_failed", plan, reason: hostile }]);
    expect(lines).toContain(`[plan] failed: ${clean}`);
  });

  it("plan_undetermined: the reason is printed clean and capped at 500", async () => {
    const lines = await runPlanGoal((plan) => [
      { type: "plan_undetermined", plan, step, reason: hostile } as PlanChunk,
    ]);
    expect(lines).toContain(`[plan] awaiting result: ${clean}`);
  });

  it("plan_undetermined: the goal's awaiting-result line is printed clean and capped at 500", async () => {
    const lines = await runPlanGoal((plan) => [
      { type: "plan_undetermined", plan, step, reason: hostile } as PlanChunk,
    ]);
    // `sanitizeRelayText("awaiting result — " + hostile, 500)`.
    expect(lines).toContain(
      `[goal] goal-923 awaiting result — refused now ${"x".repeat(470)}… (130 more characters) (not a failure; the next fire resumes the same task, never a new one)`,
    );
  });
});
