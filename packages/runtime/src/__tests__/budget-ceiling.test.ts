/**
 * The spend ceiling on `resolveAndSubmitP2pDelegation` (`maxTotalMicro`).
 *
 * Law: a ceiling that is present but not a non-negative safe integer refuses
 * before anything is requested, signed or sent; it never degrades to "no
 * ceiling" (`x > NaN` and `x > Infinity` are false). With a ceiling set, every
 * relay-resolved leg must be a non-negative safe integer, and the total must
 * not exceed the ceiling, before the payment is built.
 *
 * Every refusal test asserts the code AND that nothing past the refusal ran:
 * on the parent commit a `-1` or `1.5` ceiling already fails `budget_exceeded`
 * at 3b, but only after discovery and pricing requests.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { P2pPaymentProof, SovereignP2pPaymentRequest } from "@motebit/protocol";
import {
  checkResolvedPaymentAgainstCeiling,
  resolveAndSubmitP2pDelegation,
} from "../relay-delegation.js";
import { PaidIntentLedger } from "../paid-intent-ledger.js";
import {
  SIGNING_PINNED_HEX,
  isRelayMetadataUrl,
  relayMetadataResponse,
} from "./helpers/signed-relay-metadata.js";

const RELAY = "https://relay.test";
const WORKER_ADDR = "BobWorkerAddr1111111111111111111111111111111";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * A fake relay. `preflight` set ⇒ the eligibility pre-flight returns those
 * canonical amounts (the client pays them, no listing read); unset ⇒ the
 * client prices from the listing at `unitCost`. Discovery lists the worker at
 * `unitCost` too (default $1, the price the pre-flight `LEGS` carry), so the
 * worker is ranked on the price it is paid.
 */
function relayFetch(opts: { preflight?: { amount: number; fee: number }; unitCost?: unknown }) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (isRelayMetadataUrl(url)) return relayMetadataResponse();
    if (url.includes("/api/v1/agents/discover")) {
      return json(200, {
        agents: [
          {
            motebit_id: "bob",
            settlement_address: WORKER_ADDR,
            settlement_modes: "p2p,relay",
            pricing: [{ capability: "web_search", unit_cost: opts.unitCost ?? 1 }],
          },
        ],
      });
    }
    if (url.includes("/p2p-eligibility")) {
      return json(200, {
        allowed: true,
        settlement_address: WORKER_ADDR,
        ...(opts.preflight != null
          ? {
              expected_amount_micro: opts.preflight.amount,
              expected_fee_micro: opts.preflight.fee,
            }
          : {}),
      });
    }
    if (url.includes("/listing")) {
      return json(200, {
        pricing: [{ capability: "web_search", unit_cost: opts.unitCost ?? 1 }],
      });
    }
    // The submit is refused so a test that reaches the build stops there.
    if (url.endsWith("/task") && init?.method === "POST") {
      return json(400, { code: "TASK_P2P_FEE_AMOUNT_MISMATCH" });
    }
    throw new Error(`unexpected fetch: ${url}`);
  });
}

function params(over: Record<string, unknown> = {}) {
  const ledger = new PaidIntentLedger();
  const check = vi.spyOn(ledger, "check");
  const recordBroadcast = vi.spyOn(ledger, "recordBroadcast");
  const authToken = vi.fn(async (aud?: string) => `tok-${aud}`);
  const buildP2pPayment = vi.fn(
    async (req: SovereignP2pPaymentRequest): Promise<P2pPaymentProof> => ({
      tx_hash: "p2p-tx",
      chain: "solana",
      network: "solana:x",
      to_address: req.workerAddress,
      amount_micro: req.amountMicro,
      fee_to_address: req.treasuryAddress,
      fee_amount_micro: req.feeAmountMicro,
    }),
  );
  return {
    p: {
      motebitId: "alice",
      syncUrl: RELAY,
      authToken,
      prompt: "summarize",
      capability: "web_search",
      relayPublicKeyHex: SIGNING_PINNED_HEX,
      buildP2pPayment,
      paidIntentLedger: ledger,
      logger: { warn: vi.fn() },
      ...over,
    },
    spies: { check, recordBroadcast, authToken, buildP2pPayment },
  };
}

// The pre-flight's canonical amounts for the boundary tests: a $1 worker and
// its 5% fee-on-top leg. Total 1_052_632.
const LEGS = { amount: 1_000_000, fee: 52_632 };
const TOTAL = LEGS.amount + LEGS.fee;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resolveAndSubmitP2pDelegation — a malformed ceiling refuses before any request", () => {
  for (const [label, bad] of [
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-1", -1],
    ["1.5", 1.5],
  ] as const) {
    it(`maxTotalMicro ${label} ⇒ budget_exceeded; no fetch, no token, no ledger read, no build`, async () => {
      const fetchMock = relayFetch({ preflight: LEGS });
      vi.stubGlobal("fetch", fetchMock);
      const { p, spies } = params({ maxTotalMicro: bad });
      const result = await resolveAndSubmitP2pDelegation(p);
      // Nothing past the refusal ran (checked first: on the parent commit a
      // -1 or 1.5 ceiling fails budget_exceeded too, but only after requests).
      expect(fetchMock).not.toHaveBeenCalled();
      expect(spies.authToken).not.toHaveBeenCalled();
      expect(spies.check).not.toHaveBeenCalled();
      expect(spies.recordBroadcast).not.toHaveBeenCalled();
      expect(spies.buildP2pPayment).not.toHaveBeenCalled();
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("budget_exceeded");
        expect(result.error.message).toContain("nothing was sent");
        expect(result.error.settledPayment).toBeUndefined();
      }
    });
  }
});

describe("resolveAndSubmitP2pDelegation — every resolved leg is checked under a set ceiling", () => {
  it("a unit_cost of 'abc' is unrankable ⇒ no_routing; nothing priced, built or recorded", async () => {
    // A non-numeric price never reaches a leg: the price rule drops the
    // candidate before ranking, so the set is empty.
    vi.stubGlobal("fetch", relayFetch({ unitCost: "abc" }));
    const { p, spies } = params({ maxTotalMicro: 1_000_000 });
    const result = await resolveAndSubmitP2pDelegation(p);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("no_routing");
    expect(spies.buildP2pPayment).not.toHaveBeenCalled();
    expect(spies.recordBroadcast).not.toHaveBeenCalled();
  });

  it("a pre-flight of worker 5000000 / fee -4000000 under a 1000000 ceiling ⇒ budget_exceeded (a sum-only check passes it)", async () => {
    vi.stubGlobal("fetch", relayFetch({ preflight: { amount: 5_000_000, fee: -4_000_000 } }));
    const { p, spies } = params({ maxTotalMicro: 1_000_000 });
    const result = await resolveAndSubmitP2pDelegation(p);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("budget_exceeded");
    expect(spies.buildP2pPayment).not.toHaveBeenCalled();
    expect(spies.recordBroadcast).not.toHaveBeenCalled();
  });

  it("a pre-flight of worker 1500000.5 / fee 0 under a 2000000 ceiling ⇒ budget_exceeded (a fractional leg)", async () => {
    vi.stubGlobal("fetch", relayFetch({ preflight: { amount: 1_500_000.5, fee: 0 } }));
    const { p, spies } = params({ maxTotalMicro: 2_000_000 });
    const result = await resolveAndSubmitP2pDelegation(p);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("budget_exceeded");
    expect(spies.buildP2pPayment).not.toHaveBeenCalled();
    expect(spies.recordBroadcast).not.toHaveBeenCalled();
  });
});

describe("resolveAndSubmitP2pDelegation — the ceiling compare at the exact boundary", () => {
  it("total == ceiling ⇒ proceeds to buildP2pPayment (the ceiling is inclusive)", async () => {
    vi.stubGlobal("fetch", relayFetch({ preflight: LEGS }));
    const { p, spies } = params({ maxTotalMicro: TOTAL });
    await resolveAndSubmitP2pDelegation(p);
    expect(spies.buildP2pPayment).toHaveBeenCalledTimes(1);
    const req = spies.buildP2pPayment.mock.calls[0]![0];
    expect(req.amountMicro + req.feeAmountMicro).toBe(TOTAL);
  });

  it("ceiling == total - 1 ⇒ budget_exceeded; nothing built or recorded", async () => {
    vi.stubGlobal("fetch", relayFetch({ preflight: LEGS }));
    const { p, spies } = params({ maxTotalMicro: TOTAL - 1 });
    const result = await resolveAndSubmitP2pDelegation(p);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("budget_exceeded");
    expect(spies.buildP2pPayment).not.toHaveBeenCalled();
    expect(spies.recordBroadcast).not.toHaveBeenCalled();
  });

  it("ceiling 0 ⇒ refuses a paid resolution; nothing built or recorded", async () => {
    vi.stubGlobal("fetch", relayFetch({ preflight: LEGS }));
    const { p, spies } = params({ maxTotalMicro: 0 });
    const result = await resolveAndSubmitP2pDelegation(p);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("budget_exceeded");
    expect(spies.buildP2pPayment).not.toHaveBeenCalled();
    expect(spies.recordBroadcast).not.toHaveBeenCalled();
  });
});

describe("checkResolvedPaymentAgainstCeiling — the shared per-leg predicate and compare", () => {
  it("checks the executor fee leg when present (federated 3-leg payment)", () => {
    expect(
      checkResolvedPaymentAgainstCeiling(
        { amountMicro: 900_000, feeAmountMicro: 50_000, executorFeeAmountMicro: -1 },
        1_000_000,
      ).ok,
    ).toBe(false);
    expect(
      checkResolvedPaymentAgainstCeiling(
        { amountMicro: 900_000, feeAmountMicro: 50_000, executorFeeAmountMicro: 50_000 },
        1_000_000,
      ),
    ).toEqual({ ok: true, totalMicro: 1_000_000 });
  });
});
