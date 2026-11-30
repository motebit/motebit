/**
 * @vitest-environment jsdom
 *
 * The goals panel's held-step record (design 4b A1): one row per held step
 * with the plan, step, reason, relay and since-when, honest guidance, and
 * no control that ends a step.
 */
import { describe, it, expect } from "vitest";
import { PlanStatus, StepStatus } from "@motebit/sdk";
import type { Plan, PlanStep } from "@motebit/sdk";
import type { HeldPlanStep, HeldPlanStepReason } from "@motebit/runtime";
import { buildHeldStepsSection } from "../ui/held-steps";

const NOW = 10 * 3_600_000;

function held(reason: HeldPlanStepReason, pinKey: string | null): HeldPlanStep {
  return {
    plan: {
      plan_id: "p1",
      goal_id: "g",
      motebit_id: "m",
      title: "Hire for the report",
      status: PlanStatus.Active,
      created_at: 0,
      updated_at: 0,
      current_step_index: 1,
      total_steps: 2,
    } as unknown as Plan,
    step: {
      step_id: "s2",
      plan_id: "p1",
      ordinal: 1,
      description: "Summarize the sources",
      status: reason === "not_yet_submitted" ? StepStatus.Pending : StepStatus.Running,
    } as unknown as PlanStep,
    reason,
    relay: pinKey != null ? { pinKey, publicKey: null } : null,
    pinKey,
    since: NOW - 3 * 60_000,
  };
}

describe("buildHeldStepsSection (web goals panel)", () => {
  it("renders nothing when nothing is held", () => {
    expect(buildHeldStepsSection([], NOW)).toBeNull();
  });

  it("held elsewhere: plan, step, relay, since when, and reconnect guidance", () => {
    const el = buildHeldStepsSection([held("held_elsewhere", "relay-a.invalid")], NOW)!;
    const row = el.querySelector(".goal-held-step") as HTMLElement;
    expect(row.dataset.reason).toBe("held_elsewhere");
    expect(row.querySelector(".goal-held-title")!.textContent).toBe(
      "Hire for the report — step 2: Summarize the sources",
    );
    expect(row.querySelector(".goal-held-status")!.textContent).toBe(
      "Submitted to relay relay-a.invalid, not the relay connected now · since 3m ago",
    );
    expect(row.querySelector(".goal-held-guidance")!.textContent).toBe(
      "Waiting for this relay: reconnect relay relay-a.invalid to settle it.",
    );
  });

  it("one row per reason, each with waiting guidance", () => {
    const reasons: HeldPlanStepReason[] = [
      "held_elsewhere",
      "not_yet_submitted",
      "no_relay_recorded",
      "unreadable",
    ];
    const el = buildHeldStepsSection(
      reasons.map((r) =>
        held(r, r === "no_relay_recorded" || r === "unreadable" ? null : "relay-b.invalid"),
      ),
      NOW,
    )!;
    const rows = Array.from(el.querySelectorAll<HTMLElement>(".goal-held-step"));
    expect(rows.map((r) => r.dataset.reason)).toEqual(reasons);
    for (const r of rows) {
      expect(r.querySelector(".goal-held-guidance")!.textContent).toMatch(/^Waiting for/);
    }
    expect(el.querySelector(".goal-held-heading")!.textContent).toBe("4 held steps");
  });

  it("is a record: no buttons, links or inputs, and no words that end a step", () => {
    const el = buildHeldStepsSection([held("held_elsewhere", "relay-a.invalid")], NOW)!;
    expect(el.querySelectorAll("button, a, input, select, textarea")).toHaveLength(0);
    expect(el.textContent).not.toMatch(/abandon|cancel|discard|delete|retry|remove/i);
  });
});
