/**
 * #923 PR 0 follow-up: `motebit delegate --plan` prints relay- and
 * worker-controlled text only through `sanitizeRelayText`: a step's failure,
 * a plan's failure and held reason (cap 500, because the planner's prefix and
 * the step description come before the relay's reason), a worker's result
 * summary (default cap 200), and a failed sovereign attempt's error (cap 500).
 *
 * Each input carries raw control bytes (OSC with BEL, CSI, a bare BEL) and
 * more than its cap, so a revert to the raw value prints them and fails.
 *
 * Tampered by `scripts/tampers/executor-priced-worker-0.ts`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlanChunk } from "@motebit/planner";
import type { Plan, PlanStep } from "@motebit/sdk";
import {
  planChunkLines,
  printPlanChunks,
  sovereignAttemptFailedLine,
} from "../subcommands/delegate.js";

const hostile = (n: number): string =>
  "\u001b]0;pwned\u0007\u001b[2Jrefused\u0007now " + "x".repeat(n);
/** `sanitizeRelayText(hostile(n), cap)`: sequences gone, BEL a space, capped. */
const printed = (n: number, cap: number): string =>
  `refused now ${"x".repeat(cap - 12)}… (${n + 12 - cap} more characters)`;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const step = { ordinal: 0, result_summary: hostile(300) } as unknown as PlanStep;
const plan = { title: "Plan" } as unknown as Plan;

function lines(chunk: PlanChunk): string[] {
  const out = planChunkLines(chunk, { stepCount: 1, completedCount: 0 }).map((l) => l.text);
  for (const line of out) expect(line.replace(/\n/g, "")).not.toMatch(CONTROL);
  return out;
}

const D = "#923 PR 0 follow-up: delegate --plan sanitizes relay and worker text";

describe(D, () => {
  it("step_failed: the error is printed clean and capped at 500", () => {
    expect(lines({ type: "step_failed", step, error: hostile(600) })).toEqual([
      `  ✗ ${printed(600, 500)}\n`,
    ]);
  });

  it("plan_failed: the reason is printed clean and capped at 500", () => {
    expect(lines({ type: "plan_failed", plan, reason: hostile(600) })).toEqual([
      `\nPlan failed: ${printed(600, 500)}`,
    ]);
  });

  it("plan_undetermined: the reason is printed clean and capped at 500", () => {
    expect(
      lines({ type: "plan_undetermined", plan, step, reason: hostile(600) } as PlanChunk),
    ).toEqual([`\nAwaiting result: ${printed(600, 500)}`]);
  });

  it("step_completed: the worker's result summary is printed clean and capped at 200", () => {
    expect(lines({ type: "step_completed", step })).toEqual([`  ✓ ${printed(300, 200)}\n`]);
  });

  it("step_delegated: hostile task and agent ids are printed clean, as their first 12 characters", () => {
    expect(
      lines({
        type: "step_delegated",
        step,
        // An OSC 52 clipboard write fits in 12 characters; ESC[2J clears the screen.
        task_id: "\u001b]52;c;YQ==\u0007task-0123456789",
        routing_choice: { selected_agent: "\u001b[2Jagent-0123456789" },
      } as unknown as PlanChunk),
    ).toEqual(["  → Delegated to agent-012345... (task: task-0123456...)"]);
  });

  it("a failed sovereign attempt's error is printed clean and capped at 500", () => {
    const line = sovereignAttemptFailedLine(0, hostile(600));
    expect(line).toBe(`  ✗ Sovereign attempt 1 failed: ${printed(600, 500)}`);
    expect(line).not.toMatch(CONTROL);
  });
});

const LOOP_D = "#923 PR 0 follow-up: delegate --plan's print loop";

describe(LOOP_D, () => {
  afterEach(() => vi.restoreAllMocks());

  it("each line goes to its stream (step_failed to stdout; plan_failed, plan_undetermined, plan_busy to stderr), clean", async () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      stdout.push(a.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      stderr.push(a.map(String).join(" "));
    });
    async function* chunks(): AsyncGenerator<PlanChunk> {
      yield {
        type: "step_delegated",
        step,
        task_id: "\u001b]52;c;YQ==\u0007task-0123456789",
        routing_choice: { selected_agent: "\u001b[2Jagent-0123456789" },
      } as unknown as PlanChunk;
      yield { type: "step_failed", step, error: hostile(600) };
      yield { type: "plan_failed", plan, reason: hostile(600) };
      yield { type: "plan_undetermined", plan, step, reason: hostile(600) } as PlanChunk;
      yield { type: "plan_busy", plan } as unknown as PlanChunk;
    }
    await printPlanChunks(chunks());
    expect(stdout).toEqual([
      "  → Delegated to agent-012345... (task: task-0123456...)",
      `  ✗ ${printed(600, 500)}\n`,
    ]);
    expect(stderr).toEqual([
      `\nPlan failed: ${printed(600, 500)}`,
      `\nAwaiting result: ${printed(600, 500)}`,
      "\nThis plan is being run elsewhere right now — try again shortly.",
    ]);
    for (const line of [...stdout, ...stderr]) {
      expect(line.replace(/\n/g, "")).not.toMatch(CONTROL);
    }
  });
});
