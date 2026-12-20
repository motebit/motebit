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
import { describe, expect, it } from "vitest";
import type { PlanChunk } from "@motebit/planner";
import type { Plan, PlanStep } from "@motebit/sdk";
import { planChunkLines, sovereignAttemptFailedLine } from "../subcommands/delegate.js";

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

  it("a failed sovereign attempt's error is printed clean and capped at 500", () => {
    const line = sovereignAttemptFailedLine(0, hostile(600));
    expect(line).toBe(`  ✗ Sovereign attempt 1 failed: ${printed(600, 500)}`);
    expect(line).not.toMatch(CONTROL);
  });
});
