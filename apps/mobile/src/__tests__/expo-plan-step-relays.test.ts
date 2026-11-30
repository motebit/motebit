/**
 * The mobile step relay table (mobile migration v31; design
 * runtime-relay-binding 4b §3.3) over a mocked `expo-sqlite` handle backed by
 * a real in-memory SQLite (better-sqlite3, resolved from
 * @motebit/persistence), the seam expo-sqlite-sync-cursor.test.ts uses:
 *
 *   - a row is written once and never overwritten;
 *   - a first submission's Running transition and its row commit together
 *     or not at all (F4a: an app killed mid-write never leaves a Running
 *     step without its row, which would hold it and block its goal forever).
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("expo-sqlite", () => ({ openDatabaseSync: vi.fn() }));

import { ExpoPlanStore } from "../adapters/expo-sqlite.js";
import { MOBILE_MIGRATIONS } from "../adapters/expo-sqlite-migrations.js";

interface BetterDb {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...p: unknown[]): { changes: number };
    all(...p: unknown[]): unknown[];
    get(...p: unknown[]): unknown;
  };
}
const NODE_MODULE = "node:module";
const { createRequire } = (await import(/* @vite-ignore */ NODE_MODULE)) as {
  createRequire: (path: string) => (id: string) => unknown;
};
const requireFromPersistence = createRequire(
  decodeURIComponent(
    new URL("../../../../packages/persistence/package.json", import.meta.url).pathname,
  ),
);
const Database = requireFromPersistence("better-sqlite3") as new (path: string) => BetterDb;

function store(): ExpoPlanStore {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE plan_steps (
    step_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
    description TEXT NOT NULL, prompt TEXT NOT NULL, depends_on TEXT NOT NULL DEFAULT '[]',
    optional INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending',
    result_summary TEXT, error_message TEXT, tool_calls_made INTEGER NOT NULL DEFAULT 0,
    started_at INTEGER, completed_at INTEGER, retry_count INTEGER NOT NULL DEFAULT 0,
    required_capabilities TEXT, delegation_task_id TEXT, assigned_motebit_id TEXT,
    updated_at INTEGER
  )`);
  for (const sql of MOBILE_MIGRATIONS.find((m) => m.version === 31)!.statements) db.exec(sql);
  const handle = {
    runSync: (sql: string, params: unknown[] = []) => db.prepare(sql).run(...params),
    getAllSync: (sql: string, params: unknown[] = []) => db.prepare(sql).all(...params),
    getFirstSync: (sql: string, params: unknown[] = []) => db.prepare(sql).get(...params) ?? null,
    execSync: (sql: string) => db.exec(sql),
  };
  const s = new ExpoPlanStore(handle as never);
  s.saveStep({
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
    updated_at: 0,
  } as never);
  return s;
}

const ROW_A = { step_id: "s1", pin_key: "relay-a.invalid", public_key: null, recorded_at: 5 };

describe("ExpoPlanStore step relay table (mobile v31)", () => {
  it("records a row once and never overwrites it", () => {
    const s = store();
    expect(s.getStepRelay("s1")).toBeNull();
    s.recordStepRelay(ROW_A);
    s.recordStepRelay({
      step_id: "s1",
      pin_key: "relay-b.invalid",
      public_key: "k",
      recorded_at: 9,
    });
    expect(s.getStepRelay("s1")).toEqual(ROW_A);
  });

  it("startStepUnderRelay commits the Running transition and the row together, or neither", () => {
    const s = store();
    const real = s.updateStep.bind(s);
    s.updateStep = () => {
      throw new Error("killed mid-write");
    };
    expect(() => s.startStepUnderRelay("s1", { status: "running" as never }, ROW_A)).toThrow();
    expect(s.getStepRelay("s1")).toBeNull();
    expect(s.getStep("s1")?.status).toBe("pending");

    s.updateStep = real;
    s.startStepUnderRelay("s1", { status: "running" as never, started_at: 5 }, ROW_A);
    expect(s.getStepRelay("s1")).toEqual(ROW_A);
    expect(s.getStep("s1")?.status).toBe("running");
  });
});
