/**
 * `PolicyGate.classifyFresh` (F3-core): the uncached classification the
 * runtime's money admission reads, while `classify` keeps its sticky name
 * cache (a name once classified as money stays money).
 */
import { describe, it, expect } from "vitest";
import { RiskLevel } from "@motebit/sdk";
import type { ToolDefinition } from "@motebit/sdk";
import { PolicyGate, InMemoryGrantSpendStore } from "../index.js";

const R0: ToolDefinition = {
  name: "zz_tool",
  mode: "api",
  description: "a tool",
  inputSchema: { type: "object", properties: {} },
  riskHint: { risk: RiskLevel.R0_READ },
};
const R4: ToolDefinition = { ...R0, riskHint: { risk: RiskLevel.R4_MONEY } };

describe("PolicyGate.classifyFresh", () => {
  it("reads the current definition; classify stays sticky by name", () => {
    const gate = new PolicyGate();
    expect(gate.classify(R4).risk).toBe(RiskLevel.R4_MONEY);
    // A replace to R0: the cached name entry stays money (main's sticky cache).
    expect(gate.classify(R0).risk).toBe(RiskLevel.R4_MONEY);
    // The fresh read sees the current definition.
    expect(gate.classifyFresh(R0).risk).toBe(RiskLevel.R0_READ);
    expect(gate.classifyFresh(R4).risk).toBe(RiskLevel.R4_MONEY);
  });

  it("never writes the cache", () => {
    const gate = new PolicyGate();
    expect(gate.classifyFresh(R4).risk).toBe(RiskLevel.R4_MONEY);
    expect(gate.classify(R0).risk).toBe(RiskLevel.R0_READ);
  });

  it("applies riskOverrides like classify", () => {
    const gate = new PolicyGate({ riskOverrides: { zz_tool: RiskLevel.R4_MONEY } });
    expect(gate.classifyFresh(R0).risk).toBe(RiskLevel.R4_MONEY);
  });
});

describe("InMemoryGrantSpendStore.tryConsumeSync", () => {
  it("commits in-run and re-reads current state (a repeated nonce is a replay)", () => {
    const store = new InMemoryGrantSpendStore();
    const input = {
      grant_id: "g",
      ceiling: { lifetime_limit_micro: 5_000_000 },
      action: { amount_micro: 1_000_000, counterparty: "c" },
      nonce: 3,
      now: 1,
    };
    expect(store.tryConsumeSync(input).allowed).toBe(true);
    expect(store.tryConsumeSync({ ...input, now: 2 })).toMatchObject({
      allowed: false,
      denial: "replay",
    });
    expect(store.peek("g")?.lifetime_spent_micro).toBe(1_000_000);
    expect(store.peek("g")?.high_water_nonce).toBe(3);
  });
});
