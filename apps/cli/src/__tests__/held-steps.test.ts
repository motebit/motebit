/**
 * The CLI's held-step record under `motebit goal list` (design 4b A1): one
 * entry per held step naming the plan, the step, the reason, the relay and
 * since when, with honest guidance and no action that ends a step.
 */
import { describe, it, expect } from "vitest";
import { PlanStatus, StepStatus } from "@motebit/sdk";
import type { Plan, PlanStep } from "@motebit/sdk";
import type { HeldPlanStep, HeldPlanStepReason } from "@motebit/runtime";
import { formatHeldPlanSteps } from "../held-steps.js";

const NOW = 10 * 3_600_000;

function held(reason: HeldPlanStepReason, pinKey: string | null): HeldPlanStep {
  const plan = {
    plan_id: "plan-1234abcd",
    goal_id: "g",
    motebit_id: "m",
    title: "Hire for the report",
    status: PlanStatus.Active,
    created_at: 0,
    updated_at: 0,
    current_step_index: 1,
    total_steps: 2,
  } as unknown as Plan;
  const step = {
    step_id: "s2",
    plan_id: "plan-1234abcd",
    ordinal: 1,
    description: "Summarize the sources",
    status: reason === "not_yet_submitted" ? StepStatus.Pending : StepStatus.Running,
  } as unknown as PlanStep;
  return {
    plan,
    step,
    reason,
    relay: pinKey != null ? { pinKey, publicKey: null } : null,
    pinKey,
    since: NOW - 2 * 3_600_000,
  };
}

describe("formatHeldPlanSteps (CLI held-step record)", () => {
  it("prints nothing when nothing is held", () => {
    expect(formatHeldPlanSteps([], NOW)).toEqual([]);
  });

  it("held elsewhere: names the plan, the step, the relay, since when, and the reconnect guidance", () => {
    const out = formatHeldPlanSteps([held("held_elsewhere", "relay-a.invalid")], NOW).join("\n");
    expect(out).toContain("Held delegated steps (1):");
    expect(out).toContain("plan-123  Hire for the report — step 2: Summarize the sources");
    expect(out).toContain("Submitted to relay relay-a.invalid");
    expect(out).toContain("(since 2h ago)");
    expect(out).toContain(
      "Waiting for relay relay-a.invalid: it settles when this device is connected to it.",
    );
    // `goal list` binds no relay: it never claims one is connected now.
    expect(out).not.toContain("connected now");
  });

  it("not yet submitted: names the relay it is recorded for", () => {
    const out = formatHeldPlanSteps([held("not_yet_submitted", "relay-b.invalid")], NOW).join("\n");
    expect(out).toContain("Not yet submitted; recorded for relay relay-b.invalid");
    expect(out).toContain(
      "Waiting for relay relay-b.invalid: it is sent when this device is connected to it.",
    );
    expect(out).not.toContain("connected now");
  });

  it("no relay recorded, and unreadable: honest waiting text without a relay", () => {
    const out = formatHeldPlanSteps(
      [held("no_relay_recorded", null), held("unreadable", null)],
      NOW,
    ).join("\n");
    expect(out).toContain("No relay or task was recorded for it on this device");
    expect(out).toContain("Its relay record could not be read");
    expect(out).toContain("Waiting for its result");
    expect(out).toContain("Waiting for its relay record");
  });

  it("offers no action that ends a step", () => {
    const reasons: HeldPlanStepReason[] = [
      "held_elsewhere",
      "not_yet_submitted",
      "no_relay_recorded",
      "unreadable",
    ];
    const out = formatHeldPlanSteps(
      reasons.map((r) => held(r, "relay-a.invalid")),
      NOW,
    ).join("\n");
    expect(out).not.toMatch(/abandon|cancel|discard|delete|retry|motebit goal remove/i);
  });
});
