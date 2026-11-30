/**
 * `motebit goal list` renders the held-step record (design 4b A1). Its
 * engine has no local capabilities, exactly like the engine that runs this
 * database's goals (`daemon.ts` scheduler), so the record lists every step
 * that engine blocks a goal on, and nothing it does not: a blocked goal
 * never shows an empty record.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { PlanStatus, StepStatus } from "@motebit/sdk";
import type { PlanStep } from "@motebit/sdk";
import { InMemoryPlanStore, PlanEngine } from "@motebit/planner";

const MOTE = "mote-goal-list";
const db: { planStore: InMemoryPlanStore; goals: unknown[] } = {
  planStore: new InMemoryPlanStore(),
  goals: [],
};

vi.mock("../config.js", () => ({ loadFullConfig: () => ({ motebit_id: MOTE }) }));
vi.mock("../runtime-factory.js", () => ({ getDbPath: () => "unused.invalid" }));
vi.mock("@motebit/persistence", () => ({
  openMotebitDatabase: async () => ({
    goalStore: { list: () => db.goals },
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

/** Does the goal-runner's engine (no local capabilities) block goal "g"? */
function blocks(): boolean {
  return new PlanEngine(db.planStore).findUnresolvedDelegation("g", MOTE) != null;
}

let out: string[] = [];
beforeEach(() => {
  out = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
    out.push(a.map(String).join(" "));
  });
  db.goals = [];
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

  it("with goals scheduled, prints the goal table and then the held section", async () => {
    db.goals = [
      {
        goal_id: "g-12345678",
        prompt: "Write the weekly report",
        interval_ms: 3_600_000,
        status: "active",
      },
    ];
    db.planStore.saveStep(step("s1", 0, { required_capabilities: ["stdio_mcp" as never] }));
    db.planStore.recordStepRelay({
      step_id: "s1",
      pin_key: "relay-a.invalid",
      public_key: null,
      recorded_at: 1,
    });

    await handleGoalList({ dbPath: "unused.invalid" } as CliConfig);

    const text = out.join("\n");
    expect(text).toContain("Goals (1):");
    expect(text).toContain("Write the weekly report");
    expect(text).toContain("Held delegated steps (1):");
    expect(text.indexOf("Held delegated steps")).toBeGreaterThan(text.indexOf("Goals (1):"));
  });

  it("a Running step with a required capability and no row or task id blocks the goal runner, so it is listed", async () => {
    db.planStore.saveStep(step("s1", 0, { required_capabilities: ["file_system" as never] }));
    expect(blocks()).toBe(true);

    await handleGoalList({ dbPath: "unused.invalid" } as CliConfig);

    const text = out.join("\n");
    expect(text).toContain("Held delegated steps (1):");
    expect(text).toContain("No relay or task was recorded for it on this device");
  });

  it("a Running step that runs locally (no capability, no row) does not block, so it is not listed", async () => {
    db.planStore.saveStep(step("s1", 0, { required_capabilities: [] }));
    expect(blocks()).toBe(false);

    await handleGoalList({ dbPath: "unused.invalid" } as CliConfig);

    expect(out.join("\n")).not.toContain("Held delegated steps");
  });

  it("a Running step whose row cannot be read blocks, so it is listed unreadable (no task id)", async () => {
    db.planStore.saveStep(step("s1", 0, { required_capabilities: [] }));
    db.planStore.getStepRelay = () => {
      throw new Error("io error");
    };
    expect(blocks()).toBe(true);

    await handleGoalList({ dbPath: "unused.invalid" } as CliConfig);

    expect(out.join("\n")).toContain("Its relay record could not be read");
  });

  it("a Running step with no row and a relay task id is listed with the submitted wording", async () => {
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
