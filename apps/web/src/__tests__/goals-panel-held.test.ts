/**
 * @vitest-environment jsdom
 *
 * The goals panel's `renderGoals` renders the held-step record (design 4b
 * A1) from `runtime.listHeldPlanSteps()`, above the goal cards and in the
 * empty state alike. Loads the real index.html so the panel's DOM is the
 * shipped one.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeEach, vi } from "vitest";

// chat.ts (imported by the panels) builds a Web Speech TTS at load; jsdom
// has no speechSynthesis.
vi.hoisted(() => {
  (globalThis as { speechSynthesis?: unknown }).speechSynthesis = {
    getVoices: () => [{ name: "test", lang: "en-US" }],
    addEventListener: () => {},
    removeEventListener: () => {},
    speak: () => {},
    cancel: () => {},
  };
});
import { PlanStatus, StepStatus } from "@motebit/sdk";
import type { HeldPlanStep } from "@motebit/runtime";
import { initGatedPanels } from "../ui/gated-panels";
import type { WebContext } from "../types";

const HTML = readFileSync(
  resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "index.html"),
  "utf-8",
);

const HELD: HeldPlanStep = {
  plan: {
    plan_id: "p1",
    goal_id: "g",
    motebit_id: "m",
    title: "Hire for the report",
    status: PlanStatus.Active,
    created_at: 0,
    updated_at: 0,
    current_step_index: 0,
    total_steps: 1,
  } as never,
  step: {
    step_id: "s1",
    plan_id: "p1",
    ordinal: 0,
    description: "Summarize",
    status: StepStatus.Running,
  } as never,
  reason: "held_elsewhere",
  relay: { pinKey: "relay-a.invalid", publicKey: null },
  pinKey: "relay-a.invalid",
  since: Date.now() - 60_000,
};

function ctxWith(held: HeldPlanStep[]): WebContext {
  const overrides: Record<string, unknown> = {
    getRuntime: () => ({ listHeldPlanSteps: () => held }),
    getGoalsController: () => ({
      getState: () => ({ goals: [] }),
      subscribe: () => () => {},
      refresh: async () => {},
    }),
    getGoalsScheduler: () => null,
  };
  // Every other app method the panels touch at init answers "nothing".
  const app = new Proxy(overrides, {
    get: (t, k) => (k in t ? t[k as string] : () => undefined),
  });
  return {
    app: app as never,
    getConfig: () => null,
    setConfig: () => {},
    addMessage: () => {},
    showToast: () => {},
    bootstrapProxy: async () => false,
  };
}

beforeEach(() => {
  document.documentElement.innerHTML = new DOMParser().parseFromString(
    HTML,
    "text/html",
  ).documentElement.innerHTML;
});

describe("goals panel renderGoals: the held-step record", () => {
  it("renders .goal-held with the held step when the panel opens", () => {
    initGatedPanels(ctxWith([HELD])).openGoals();
    const section = document.querySelector("#goal-list .goal-held");
    expect(section).not.toBeNull();
    expect(section!.textContent).toContain("Hire for the report — step 1: Summarize");
    expect(section!.textContent).toContain("reconnect relay relay-a.invalid");
  });

  it("renders no .goal-held when nothing is held", () => {
    initGatedPanels(ctxWith([])).openGoals();
    expect(document.querySelector(".goal-held")).toBeNull();
  });
});
