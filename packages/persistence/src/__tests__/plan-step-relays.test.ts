/**
 * The step relay table (migration #55; design runtime-relay-binding 4b §3
 * change 3): the relay a delegated plan step was first submitted to
 * round-trips, a second write never replaces it, a step with no row reads
 * null, and a database at v54 upgrades with its existing steps rowless.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createMotebitDatabase } from "../index.js";

describe("plan_step_relays (migration #55)", () => {
  it("records a step's relay once and never overwrites it", () => {
    const db = createMotebitDatabase(":memory:");
    expect(db.planStore.getStepRelay("s1")).toBeNull();
    db.planStore.recordStepRelay({
      step_id: "s1",
      pin_key: "relay-a.invalid",
      public_key: "ab".repeat(32),
      recorded_at: 10,
    });
    db.planStore.recordStepRelay({
      step_id: "s1",
      pin_key: "relay-b.invalid",
      public_key: null,
      recorded_at: 20,
    });
    db.planStore.recordStepRelay({
      step_id: "s2",
      pin_key: "relay-b.invalid",
      public_key: null,
      recorded_at: 30,
    });
    expect(db.planStore.getStepRelay("s1")).toEqual({
      step_id: "s1",
      pin_key: "relay-a.invalid",
      public_key: "ab".repeat(32),
      recorded_at: 10,
    });
    expect(db.planStore.getStepRelay("s2")).toEqual({
      step_id: "s2",
      pin_key: "relay-b.invalid",
      public_key: null,
      recorded_at: 30,
    });
  });

  it("a database at v54 upgrades: the table appears, existing steps have no row", () => {
    const dir = mkdtempSync(join(tmpdir(), "plan-step-relays-55-"));
    const path = join(dir, "motebit.db");
    try {
      const before = createMotebitDatabase(path);
      before.db.exec("DROP TABLE plan_step_relays");
      before.db.pragma("user_version = 54");
      before.close();

      const after = createMotebitDatabase(path);
      const version = after.db.pragma("user_version") as Array<{ user_version: number }>;
      expect(version[0]!.user_version).toBeGreaterThanOrEqual(55);
      expect(after.planStore.getStepRelay("old-step")).toBeNull();
      after.planStore.recordStepRelay({
        step_id: "new-step",
        pin_key: "relay-a.invalid",
        public_key: null,
        recorded_at: 1,
      });
      expect(after.planStore.getStepRelay("new-step")?.pin_key).toBe("relay-a.invalid");
      after.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SqlitePlanStore.startStepUnderRelay (F4a)", () => {
  it("commits the Running transition and the row together, or neither", () => {
    const db = createMotebitDatabase(":memory:");
    const now = Date.now();
    db.planStore.savePlan({
      plan_id: "p1",
      goal_id: "g1",
      motebit_id: "m",
      title: "t",
      status: "active",
      created_at: now,
      updated_at: now,
      current_step_index: 0,
      total_steps: 1,
    } as never);
    db.planStore.saveStep({
      step_id: "s1",
      plan_id: "p1",
      ordinal: 0,
      description: "d",
      prompt: "p",
      depends_on: [],
      optional: false,
      status: "pending",
      result_summary: null,
      error_message: null,
      tool_calls_made: 0,
      started_at: null,
      completed_at: null,
      retry_count: 0,
      updated_at: now,
    } as never);

    // The second write fails: the row written first is rolled back with it.
    const real = db.planStore.updateStep.bind(db.planStore);
    db.planStore.updateStep = () => {
      throw new Error("disk full");
    };
    expect(() =>
      db.planStore.startStepUnderRelay(
        "s1",
        { status: "running" as never, started_at: now },
        { step_id: "s1", pin_key: "relay-a.invalid", public_key: null, recorded_at: now },
      ),
    ).toThrow("disk full");
    expect(db.planStore.getStepRelay("s1")).toBeNull();
    expect(db.planStore.getStep("s1")?.status).toBe("pending");

    db.planStore.updateStep = real;
    db.planStore.startStepUnderRelay(
      "s1",
      { status: "running" as never, started_at: now },
      { step_id: "s1", pin_key: "relay-a.invalid", public_key: null, recorded_at: now },
    );
    expect(db.planStore.getStepRelay("s1")?.pin_key).toBe("relay-a.invalid");
    expect(db.planStore.getStep("s1")?.status).toBe("running");
  });
});
