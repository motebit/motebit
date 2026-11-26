/**
 * The step relay table in IndexedDB (v10; design runtime-relay-binding 4b
 * §3.3): written once, never overwritten, and read back after a reload
 * (preload) so a held step keeps the relay it was submitted to.
 */
import { describe, it, expect } from "vitest";
import { openMotebitDB, idbTransaction } from "../idb.js";
import { IdbPlanStore } from "../plan-store.js";
import type { Plan, PlanStep, PlanId, GoalId, MotebitId } from "@motebit/sdk";
import { PlanStatus, StepStatus } from "@motebit/sdk";

const ME = "m-relay-rows" as MotebitId;

function plan(): Plan {
  return {
    plan_id: "plan-1" as PlanId,
    goal_id: "goal-1" as GoalId,
    motebit_id: ME,
    title: "Hire",
    status: PlanStatus.Active,
    created_at: 1,
    updated_at: 1,
    current_step_index: 0,
    total_steps: 1,
  };
}

function step(): PlanStep {
  return {
    step_id: "s1",
    plan_id: "plan-1" as PlanId,
    ordinal: 0,
    description: "remote",
    prompt: "do it",
    depends_on: [],
    optional: false,
    status: StepStatus.Running,
    result_summary: null,
    error_message: null,
    tool_calls_made: 0,
    started_at: 5,
    completed_at: null,
    retry_count: 0,
    updated_at: 5,
  };
}

describe("IdbPlanStore step relay table", () => {
  it("records once, never overwrites, and survives a reload", async () => {
    const name = `test-step-relays-${crypto.randomUUID()}`;
    const db = await openMotebitDB(name);
    const store = new IdbPlanStore(db);
    store.savePlan(plan());
    store.saveStep(step());
    expect(store.getStepRelay("s1")).toBeNull();
    store.recordStepRelay({
      step_id: "s1",
      pin_key: "relay-a.invalid",
      public_key: null,
      recorded_at: 5,
    });
    store.recordStepRelay({
      step_id: "s1",
      pin_key: "relay-b.invalid",
      public_key: "k",
      recorded_at: 9,
    });
    expect(store.getStepRelay("s1")?.pin_key).toBe("relay-a.invalid");
    // Let the write-through land.
    await idbTransaction(db.transaction("plan_step_relays", "readonly"));
    db.close();

    const reopened = new IdbPlanStore(await openMotebitDB(name));
    await reopened.preload(ME);
    expect(reopened.getStepRelay("s1")).toEqual({
      step_id: "s1",
      pin_key: "relay-a.invalid",
      public_key: null,
      recorded_at: 5,
    });
  });
});
