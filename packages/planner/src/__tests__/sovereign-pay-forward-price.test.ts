/**
 * Sovereign pay-forward adapter — the price rule and the fee leg (design:
 * money-path selection containments rev 6.1, C0 (d)).
 *
 * The adapter is disabled (#887); these lock what it would pay before the
 * gate is ever lifted:
 *   - a worker is ranked and paid on its per-task entry for the EXACT
 *     capability, in DOLLARS converted with `toMicro` ($2 ⇒ 2,000,000 micro) —
 *     never another capability's entry, never a per-call price, never a
 *     default;
 *   - a free winner refuses (this adapter has no relay fallback);
 *   - a fee leg is paid to the relay treasury, bound to the protocol formula
 *     at the relay's signed rate, and a rate above the cap refuses before
 *     any money moves.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { SovereignDelegationAdapter, payForwardPrice } from "../sovereign-delegation-adapter.js";
import type { SovereignDelegationConfig } from "../sovereign-delegation-adapter.js";
import type { PlanStep } from "@motebit/sdk";
import { StepStatus, asPlanId, computeP2pFeeMicro } from "@motebit/sdk";

const CAP = "web_search";

function makeStep(): PlanStep {
  return {
    step_id: "step-1",
    plan_id: asPlanId("plan-1"),
    ordinal: 0,
    description: "test step",
    prompt: "do the thing",
    depends_on: [],
    optional: false,
    status: StepStatus.Pending,
    required_capabilities: [CAP] as unknown as PlanStep["required_capabilities"],
    result_summary: null,
    error_message: null,
    tool_calls_made: 0,
    started_at: null,
    completed_at: null,
    retry_count: 0,
    updated_at: Date.now(),
  };
}

/** Discovery lists one worker with `pricing`; every MCP call fails (the task is never delivered). */
function stubDiscovery(pricing: unknown[]) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.includes("/api/v1/market/candidates")) {
        return {
          ok: true,
          json: () =>
            Promise.resolve({
              candidates: [
                {
                  motebit_id: "bob",
                  composite: 0.5,
                  endpoint_url: "https://bob.test/mcp",
                  pay_to_address: "bob-addr",
                  pricing,
                  is_online: true,
                },
              ],
            }),
        } as unknown as Response;
      }
      throw new Error("worker offline in this test");
    }),
  );
}

function config(feeRate: number): SovereignDelegationConfig {
  return {
    discoveryUrl: "https://relay.test",
    selectWorker: (c) => c[0]?.motebit_id ?? null,
    motebitId: "agent-alice",
    deviceId: "device-alice",
    signingKeys: { privateKey: new Uint8Array(32), publicKey: new Uint8Array(32) },
    walletRail: {
      send: vi.fn(async (to: string) => ({ signature: `sig-${to}` })),
      chain: "solana",
      asset: "USDC",
    },
    relayFee: async () => ({ treasuryAddress: "TreasuryAddr", feeRate }),
    mintAudienceToken: vi.fn().mockResolvedValue({ token: "t" }),
    verifyReceipt: vi.fn().mockResolvedValue(true),
    hexToBytes: vi.fn().mockReturnValue(new Uint8Array(32)),
    hash: vi.fn().mockResolvedValue("h"),
    sleep: () => Promise.resolve(),
    maxRetries: 0,
  };
}

const sends = (c: SovereignDelegationConfig) =>
  (c.walletRail.send as ReturnType<typeof vi.fn>).mock.calls.map((x) => [x[0], x[1]]);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("payForwardPrice — the pay-forward price rule", () => {
  it("only a per-task entry for the exact capability is a price", () => {
    expect(payForwardPrice([{ capability: CAP, unit_cost: 2, per: "task" }], CAP)).toEqual({
      kind: "priced",
      unitCost: 2,
    });
    expect(payForwardPrice([{ capability: CAP, unit_cost: 2, per: "call" }], CAP)).toEqual({
      kind: "unrankable",
    });
    expect(payForwardPrice([{ capability: "other", unit_cost: 2, per: "task" }], CAP)).toEqual({
      kind: "unrankable",
    });
    expect(payForwardPrice([], CAP)).toEqual({ kind: "free" });
  });
});

describe("SovereignDelegationAdapter — pays the ranked price, in micro-units, plus a bound fee", () => {
  it("a $2 per-task price is paid as 2,000,000 micro (dollars converted, never read as micro)", async () => {
    stubDiscovery([{ capability: CAP, unit_cost: 2, currency: "USD", per: "task" }]);
    const c = config(0);
    await expect(
      new SovereignDelegationAdapter(c).delegateStep(makeStep(), 1000),
    ).rejects.toThrow();
    expect(sends(c)).toEqual([["bob-addr", 2_000_000n]]);
  });

  it("a worker priced only per call is unrankable: nothing is paid (no default price)", async () => {
    stubDiscovery([{ capability: CAP, unit_cost: 2, currency: "USD", per: "call" }]);
    const c = config(0);
    await expect(new SovereignDelegationAdapter(c).delegateStep(makeStep(), 1000)).rejects.toThrow(
      /No candidates/,
    );
    expect(sends(c)).toEqual([]);
  });

  it("a worker priced only for ANOTHER capability is unrankable: nothing is paid", async () => {
    stubDiscovery([{ capability: "translate", unit_cost: 2, currency: "USD", per: "task" }]);
    const c = config(0);
    await expect(new SovereignDelegationAdapter(c).delegateStep(makeStep(), 1000)).rejects.toThrow(
      /No candidates/,
    );
    expect(sends(c)).toEqual([]);
  });

  it("a free winner refuses (no relay fallback here): nothing is paid", async () => {
    stubDiscovery([{ capability: CAP, unit_cost: 0, currency: "USD", per: "task" }]);
    const c = config(0);
    await expect(new SovereignDelegationAdapter(c).delegateStep(makeStep(), 1000)).rejects.toThrow(
      /charges nothing/,
    );
    expect(sends(c)).toEqual([]);
  });

  it("the fee leg is paid to the treasury, bound to the formula at the signed rate", async () => {
    stubDiscovery([{ capability: CAP, unit_cost: 2, currency: "USD", per: "task" }]);
    const c = config(0.05);
    await expect(
      new SovereignDelegationAdapter(c).delegateStep(makeStep(), 1000),
    ).rejects.toThrow();
    expect(sends(c)).toEqual([
      ["bob-addr", 2_000_000n],
      ["TreasuryAddr", BigInt(computeP2pFeeMicro(2_000_000, 0.05))],
    ]);
  });

  it("a discovery set listing one worker twice is refused before the selector runs: nothing is paid", async () => {
    // The review probe's shape: x at $50, b at $1, x again at $0.000001. A
    // selector keyed by id keeps the last x (cheapest) and picks it; the
    // payer would take the first x and pay $50.
    const entry = (id: string, cost: number, addr: string) => ({
      motebit_id: id,
      composite: 0.5,
      endpoint_url: `https://${addr}.test/mcp`,
      pay_to_address: addr,
      pricing: [{ capability: CAP, unit_cost: cost, currency: "USD", per: "task" }],
      is_online: true,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (url.includes("/api/v1/market/candidates")) {
          return {
            ok: true,
            json: () =>
              Promise.resolve({
                candidates: [
                  entry("xworker", 50, "x50"),
                  entry("bworker", 1, "b"),
                  entry("xworker", 0.000001, "xcheap"),
                ],
              }),
          } as unknown as Response;
        }
        throw new Error("worker offline in this test");
      }),
    );
    const c = config(0.05);
    const selectWorker = vi.fn(() => "xworker");
    const logger = { warn: vi.fn() };
    await expect(
      new SovereignDelegationAdapter({ ...c, selectWorker, logger }).delegateStep(makeStep(), 1000),
    ).rejects.toThrow(/worker_selection_required/);
    expect(selectWorker).not.toHaveBeenCalled();
    expect(sends(c)).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(
      "delegation.worker_selection_refused",
      expect.objectContaining({ reason: "duplicate_worker_in_discovery", worker: "xworker" }),
    );
  });

  it("a signed rate above the cap refuses before ANY money moves", async () => {
    stubDiscovery([{ capability: CAP, unit_cost: 2, currency: "USD", per: "task" }]);
    const c = config(0.06);
    await expect(new SovereignDelegationAdapter(c).delegateStep(makeStep(), 1000)).rejects.toThrow(
      /Refused before payment/,
    );
    expect(sends(c)).toEqual([]);
  });
});
