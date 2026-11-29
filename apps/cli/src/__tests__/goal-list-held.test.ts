/**
 * `motebit goal list` renders the held-step record (design 4b A1), and
 * lists only steps the record shows were delegated: the reviewer's case is a
 * step running locally (`file_system` in the daemon), which this command's
 * capability-less engine would otherwise read as a held delegated step.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PlanStatus, StepStatus } from "@motebit/sdk";
import type { PlanStep } from "@motebit/sdk";
import { InMemoryPlanStore } from "@motebit/planner";

const MOTE = "mote-goal-list";
const db = { planStore: new InMemoryPlanStore() };

vi.mock("../config.js", () => ({ loadFullConfig: () => ({ motebit_id: MOTE }) }));
vi.mock("../runtime-factory.js", () => ({ getDbPath: () => "unused.invalid" }));
vi.mock("@motebit/persistence", () => ({
  openMotebitDatabase: async () => ({
    goalStore: { list: () => [] },
    goalOutcomeStore: { listForGoal: () => [] },
    planStore: db.planStore,
    close: () => {},
  }),
}));

import { handleGoalList } from "../subcommands/goals.js";
import type { CliConfig } from "../args.js";

function step(id: string, ordinal: number, over: Partial<PlanStep>): PlanStep {
  return {
    step_id: id,
    plan_id: "plan-held",
    ordinal,
    description: `step ${id}`,
    prompt: "p",
    depends_on: [],
    optional: false,
    status: StepStatus.Running,
    result_summary: null,
    error_message: null,
    tool_calls_made: 0,
    started_at: 1,
    completed_at: null,
    retry_count: 0,
    updated_at: 1,
    ...over,
  } as PlanStep;
}

let out: string[] = [];
beforeEach(() => {
  out = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    out.push(a.map(String).join(" "));
  });
  db.planStore = new InMemoryPlanStore();
  db.planStore.savePlan({
    plan_id: "plan-held",
    goal_id: "g",
    motebit_id: MOTE,
    title: "Hire for it",
    status: PlanStatus.Active,
    created_at: 1,
    updated_at: 1,
    current_step_index: 0,
    total_steps: 2,
  } as never);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("motebit goal list: the held-step record", () => {
  it("renders a step held at a relay, with the relay it waits for", async () => {
    db.planStore.saveStep(step("s1", 0, { required_capabilities: ["stdio_mcp" as never] }));
    db.planStore.recordStepRelay({
      step_id: "s1",
      pin_key: "relay-a.invalid",
      public_key: null,
      recorded_at: 1,
    });

    await handleGoalList({ dbPath: "unused.invalid" } as CliConfig);

    const text = out.join("\n");
    expect(text).toContain("Held delegated steps (1):");
    expect(text).toContain("Hire for it — step 1: step s1");
    expect(text).toContain("Waiting for relay relay-a.invalid");
    expect(text).not.toContain("connected now");
  });

  it("does not list a step running locally (file_system, no row, no task id)", async () => {
    db.planStore.saveStep(step("s1", 0, { required_capabilities: ["file_system" as never] }));

    await handleGoalList({ dbPath: "unused.invalid" } as CliConfig);

    expect(out.join("\n")).not.toContain("Held delegated steps");
  });

  it("lists a Running step with no row when it carries a relay task id", async () => {
    db.planStore.saveStep(
      step("s1", 0, {
        required_capabilities: ["file_system" as never],
        delegation_task_id: "task-1",
      }),
    );

    await handleGoalList({ dbPath: "unused.invalid" } as CliConfig);

    expect(out.join("\n")).toContain("No relay was recorded for it on this device");
  });
});
