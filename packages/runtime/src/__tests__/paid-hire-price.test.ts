/**
 * C0 — a paid hire is ranked on, and pays, ONE price; the fee is bound and
 * the fee rate capped (design: money-path selection containments rev 6.1).
 *
 *   - The price rule (`exactPrice`): a worker is ranked on its entry for the
 *     EXACT capability, or not at all. Another capability's entry
 *     (`pricing[0]`) is never the price — the relay charges the worker's own
 *     price for the capability, so a worker "ranked at 1 micro" could be paid
 *     50 dollars (probe p1).
 *   - The binds: the amount the relay asks must be `toMicro(rankedPrice)`,
 *     and the fee must be `computeP2pFeeMicro(amount, signedRate)` — on the
 *     pre-flight fast path too, which now reads the signed rate.
 *   - The cap: a signed rate above `MAX_ACCEPTED_FEE_RATE` (0.05) refuses —
 *     the origin's, and the federated executor's.
 *   - The ceiling runs INSIDE the resolver at every priced exit, before the
 *     binds, and is validated there before any request.
 */
import { describe, it, expect, vi, beforeAll, afterEach } from "vitest";
import {
  generateKeypair,
  signBySuite,
  canonicalJson,
  bytesToHex,
  deriveSovereignMotebitId,
} from "@motebit/crypto";
import {
  base58Encode,
  computeP2pFeeMicro,
  computeFederatedFeeSplit,
  toMicro,
  MAX_ACCEPTED_FEE_RATE,
} from "@motebit/protocol";
import type { P2pPaymentProof, SovereignP2pPaymentRequest } from "@motebit/protocol";
import {
  exactPrice,
  resolveAndSubmitP2pDelegation,
  resolveP2pPaymentRequest,
} from "../relay-delegation.js";

const RELAY_URL = "https://relay.test";
const PEER_URL = "https://peer.test";
const RELAY_ID = "relay-a-id";
const PEER_ID = "relay-b-id";
const CAP = "web_search";

interface Keys {
  publicKey: Uint8Array;
  privateKey: Uint8Array;
  hex: string;
}
let relay: Keys;
let peer: Keys;
let worker: Keys;
let WORKER_ID: string;

async function keys(): Promise<Keys> {
  const kp = await generateKeypair();
  return { ...kp, hex: bytesToHex(kp.publicKey) };
}

beforeAll(async () => {
  relay = await keys();
  peer = await keys();
  worker = await keys();
  WORKER_ID = await deriveSovereignMotebitId(worker.hex);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function signedMetadata(opts: {
  signer: Keys;
  relayId: string;
  endpoint: string;
  feeRate?: number;
  peers?: Array<{ relay_id: string; endpoint_url: string }>;
}): Promise<Record<string, unknown>> {
  const body: Record<string, unknown> = {
    protocol_version: "1.0",
    relay_id: opts.relayId,
    public_key: opts.signer.hex,
    endpoint_url: opts.endpoint,
    ...(opts.feeRate !== undefined ? { fee_rate: opts.feeRate } : {}),
    federation_peers: opts.peers ?? [],
    suite: "motebit-jcs-ed25519-hex-v1",
  };
  const sig = await signBySuite(
    "motebit-jcs-ed25519-hex-v1",
    new TextEncoder().encode(canonicalJson(body)),
    opts.signer.privateKey,
  );
  return { ...body, signature: bytesToHex(sig) };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

/** A raw JSON body — for values JSON.stringify cannot carry (`1e999` parses to Infinity). */
const rawJson = (text: string) =>
  new Response(text, { status: 200, headers: { "Content-Type": "application/json" } });

interface Relay {
  originRate?: number;
  peerRate?: number;
  agents: () => Response;
  /** The pre-flight's canonical amounts (absent ⇒ the listing path). */
  preflight?: { amount: number; fee: number };
  listing?: unknown[];
}

function stubRelay(r: Relay) {
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${RELAY_URL}/.well-known/motebit.json`)
      return json(
        200,
        await signedMetadata({
          signer: relay,
          relayId: RELAY_ID,
          endpoint: RELAY_URL,
          ...(r.originRate !== undefined ? { feeRate: r.originRate } : {}),
          peers: [{ relay_id: PEER_ID, endpoint_url: PEER_URL }],
        }),
      );
    if (url === `${PEER_URL}/.well-known/motebit.json`)
      return json(
        200,
        await signedMetadata({
          signer: peer,
          relayId: PEER_ID,
          endpoint: PEER_URL,
          ...(r.peerRate !== undefined ? { feeRate: r.peerRate } : {}),
        }),
      );
    if (url.includes("/api/v1/agents/discover")) return r.agents();
    if (url.includes("/p2p-eligibility"))
      return json(200, {
        allowed: true,
        settlement_address: "BobAddr",
        ...(r.preflight != null
          ? { expected_amount_micro: r.preflight.amount, expected_fee_micro: r.preflight.fee }
          : {}),
      });
    if (url.includes("/listing")) return json(200, { pricing: r.listing ?? [] });
    if (url.endsWith("/task") && init?.method === "POST")
      return json(400, { code: "TASK_P2P_FEE_AMOUNT_MISMATCH" });
    throw new Error(`unexpected fetch: ${url}`);
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

const localBob = (pricing: unknown) => () =>
  json(200, {
    agents: [
      { motebit_id: "bob", settlement_address: "BobAddr", settlement_modes: "p2p", pricing },
    ],
  });

const federatedWorker = (pricing: unknown) => () =>
  json(200, {
    agents: [
      {
        motebit_id: WORKER_ID,
        public_key: worker.hex,
        settlement_address: base58Encode(worker.publicKey),
        settlement_modes: "p2p",
        source_relay: PEER_ID,
        source_relay_public_key: peer.hex,
        hop_distance: 1,
        pricing,
      },
    ],
  });

const params = (over: Record<string, unknown> = {}) => ({
  motebitId: "alice",
  syncUrl: RELAY_URL,
  authToken: vi.fn(async (aud?: string) => `tok-${aud}`),
  capability: CAP,
  relayPublicKeyHex: relay.hex,
  ...over,
});

function liveParams(over: Record<string, unknown> = {}) {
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
    p: { ...params(), prompt: "go", buildP2pPayment, logger: { warn: vi.fn() }, ...over },
    buildP2pPayment,
  };
}

const HALF = toMicro(0.5);
const HALF_FEE = computeP2pFeeMicro(HALF, 0.05);

describe("exactPrice — the price rule", () => {
  it("classes each pricing shape", () => {
    expect(exactPrice([{ capability: CAP, unit_cost: 0 }], CAP)).toEqual({ kind: "free" });
    expect(exactPrice([{ capability: CAP, unit_cost: 2 }], CAP)).toEqual({
      kind: "priced",
      unitCost: 2,
    });
    expect(exactPrice([], CAP)).toEqual({ kind: "free" });
    expect(exactPrice(null, CAP)).toEqual({ kind: "free" });
    expect(exactPrice([{ capability: "other", unit_cost: 2 }], CAP)).toEqual({
      kind: "unrankable",
    });
    for (const bad of [-1, Number.POSITIVE_INFINITY, Number.NaN, "abc", null]) {
      expect(exactPrice([{ capability: CAP, unit_cost: bad }], CAP)).toEqual({
        kind: "unrankable",
      });
    }
  });
});

describe("C0 — the ranked price is the paid price", () => {
  it("p1: a worker with no exact entry is never ranked on another capability's price (no 50-dollar surprise)", async () => {
    // Ranked on pricing[0] at 1 micro, then asked by the relay for its maximum.
    stubRelay({
      agents: localBob([
        { capability: "translate", unit_cost: 0.000001 },
        { capability: "translate_pro", unit_cost: 50 },
      ]),
      preflight: { amount: 50_000_000, fee: computeP2pFeeMicro(50_000_000, 0.05) },
    });
    const r = await resolveP2pPaymentRequest(params());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("no_routing");
  });

  it("an inflated pre-flight amount (not the ranked price) ⇒ price_mismatch, nothing built", async () => {
    stubRelay({
      agents: localBob([{ capability: CAP, unit_cost: 0.5 }]),
      preflight: { amount: 5_000_000, fee: computeP2pFeeMicro(5_000_000, 0.05) },
    });
    const { p, buildP2pPayment } = liveParams();
    const r = await resolveAndSubmitP2pDelegation(p);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("price_mismatch");
    expect(buildP2pPayment).not.toHaveBeenCalled();
  });

  it("an inflated pre-flight fee (not the formula at the signed rate) ⇒ price_mismatch, nothing built", async () => {
    stubRelay({
      agents: localBob([{ capability: CAP, unit_cost: 0.5 }]),
      preflight: { amount: HALF, fee: 100_000 },
    });
    const { p, buildP2pPayment } = liveParams();
    const r = await resolveAndSubmitP2pDelegation(p);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("price_mismatch");
    expect(buildP2pPayment).not.toHaveBeenCalled();
  });

  it("the fast path binds the fee to the SIGNED rate (0.03 ⇒ a 3% fee is paid, a 5% fee refused)", async () => {
    stubRelay({
      originRate: 0.03,
      agents: localBob([{ capability: CAP, unit_cost: 0.5 }]),
      preflight: { amount: HALF, fee: computeP2pFeeMicro(HALF, 0.03) },
    });
    const ok = await resolveP2pPaymentRequest(params());
    expect(ok.ok).toBe(true);
    stubRelay({
      originRate: 0.03,
      agents: localBob([{ capability: CAP, unit_cost: 0.5 }]),
      preflight: { amount: HALF, fee: HALF_FEE },
    });
    const bad = await resolveP2pPaymentRequest(params());
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error.code).toBe("price_mismatch");
  });

  it("the listing lacks the exact entry ⇒ price_mismatch (never its first entry)", async () => {
    stubRelay({
      agents: localBob([{ capability: CAP, unit_cost: 0.5 }]),
      listing: [{ capability: "translate", unit_cost: 0.5 }],
    });
    const r = await resolveP2pPaymentRequest(params());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("price_mismatch");
  });

  it("the listing's exact entry differs from the ranked price ⇒ price_mismatch", async () => {
    stubRelay({
      agents: localBob([{ capability: CAP, unit_cost: 0.5 }]),
      listing: [{ capability: CAP, unit_cost: 2 }],
    });
    const r = await resolveP2pPaymentRequest(params());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("price_mismatch");
  });

  for (const [label, agents] of [
    ["-1", localBob([{ capability: CAP, unit_cost: -1 }])],
    [
      "Infinity",
      () =>
        rawJson(
          `{"agents":[{"motebit_id":"bob","settlement_address":"BobAddr","settlement_modes":"p2p","pricing":[{"capability":"${CAP}","unit_cost":1e999}]}]}`,
        ),
    ],
    ["'abc'", localBob([{ capability: CAP, unit_cost: "abc" }])],
  ] as const) {
    it(`an unrankable price (${label}) is never ranked or paid ⇒ no_routing`, async () => {
      stubRelay({ agents, listing: [{ capability: CAP, unit_cost: 0.5 }] });
      const r = await resolveP2pPaymentRequest(params());
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe("no_routing");
    });
  }

  it("an 'abc'-priced candidate beside a priced one is not in the set: the priced one is hired (no selector needed)", async () => {
    // Were 'abc' classed free, two candidates would remain (one priced) and
    // the hire would refuse for want of a selector.
    stubRelay({
      agents: () =>
        json(200, {
          agents: [
            {
              motebit_id: "carol",
              settlement_address: "CarolAddr",
              settlement_modes: "p2p",
              pricing: [{ capability: CAP, unit_cost: "abc" }],
            },
            {
              motebit_id: "bob",
              settlement_address: "BobAddr",
              settlement_modes: "p2p",
              pricing: [{ capability: CAP, unit_cost: 0.5 }],
            },
          ],
        }),
      listing: [{ capability: CAP, unit_cost: 0.5 }],
    });
    const r = await resolveP2pPaymentRequest(params());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.workerMotebitId).toBe("bob");
  });

  it("re-check: a federated worker re-discovered without its exact entry ⇒ price_mismatch, nothing built", async () => {
    // Priced at $1 for the capability, then re-listed with only another
    // capability's entry at the same $1: never the price for this one.
    let discovers = 0;
    stubRelay({
      agents: () =>
        federatedWorker(
          ++discovers === 1
            ? [{ capability: CAP, unit_cost: 1 }]
            : [{ capability: "translate", unit_cost: 1 }],
        )(),
    });
    const { p, buildP2pPayment } = liveParams();
    const r = await resolveAndSubmitP2pDelegation(p);
    expect(discovers).toBe(2);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("price_mismatch");
    expect(buildP2pPayment).not.toHaveBeenCalled();
  });

  it("q1: a free winner ⇒ no_routing (the relay-mode fallback), nothing priced", async () => {
    stubRelay({ agents: localBob([{ capability: CAP, unit_cost: 0 }]) });
    const r = await resolveP2pPaymentRequest(params());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("no_routing");
  });

  it("federated [y, z] (no entry for the capability) ⇒ no_routing", async () => {
    stubRelay({
      agents: federatedWorker([
        { capability: "y", unit_cost: 1 },
        { capability: "z", unit_cost: 2 },
      ]),
    });
    const r = await resolveP2pPaymentRequest(params());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("no_routing");
  });
});

describe("C0 — the fee rate is capped at MAX_ACCEPTED_FEE_RATE", () => {
  it("a signed origin rate of 0.98 ⇒ relay_fee_rate_above_cap, no build call", async () => {
    stubRelay({
      originRate: 0.98,
      agents: localBob([{ capability: CAP, unit_cost: 2 }]),
      listing: [{ capability: CAP, unit_cost: 2 }],
    });
    const { p, buildP2pPayment } = liveParams();
    const r = await resolveAndSubmitP2pDelegation(p);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("relay_fee_rate_above_cap");
    expect(buildP2pPayment).not.toHaveBeenCalled();
  });

  it("the fast path reads the rate too: a 0.98 rate refuses even with matching pre-flight amounts", async () => {
    stubRelay({
      originRate: 0.98,
      agents: localBob([{ capability: CAP, unit_cost: 0.5 }]),
      preflight: { amount: HALF, fee: computeP2pFeeMicro(HALF, 0.98) },
    });
    const r = await resolveP2pPaymentRequest(params());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("relay_fee_rate_above_cap");
  });

  it("a federated executor rate of 0.06 is refused (the cap is per rate, both hops)", async () => {
    stubRelay({
      originRate: 0.01,
      peerRate: 0.06,
      agents: federatedWorker([{ capability: CAP, unit_cost: 1 }]),
    });
    const r = await resolveP2pPaymentRequest(params());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("relay_fee_rate_above_cap");
  });

  it("boundary: a rate of exactly 0.05 passes", async () => {
    expect(MAX_ACCEPTED_FEE_RATE).toBe(0.05);
    stubRelay({
      originRate: 0.05,
      agents: localBob([{ capability: CAP, unit_cost: 0.5 }]),
      listing: [{ capability: CAP, unit_cost: 0.5 }],
    });
    const r = await resolveP2pPaymentRequest(params());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.paymentRequest.feeAmountMicro).toBe(HALF_FEE);
  });

  it("boundary: a rate of 0.0500001 is refused", async () => {
    stubRelay({
      originRate: 0.0500001,
      agents: localBob([{ capability: CAP, unit_cost: 0.5 }]),
      listing: [{ capability: CAP, unit_cost: 0.5 }],
    });
    const r = await resolveP2pPaymentRequest(params());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("relay_fee_rate_above_cap");
  });

  it("the fee helpers never exceed their 0.05 values for any rate at or below the cap", () => {
    for (const w of [1, 999, 50_000, 500_000, 2_000_000, 123_456_789]) {
      const capFee = computeP2pFeeMicro(w, MAX_ACCEPTED_FEE_RATE);
      const capSplit = computeFederatedFeeSplit(w, MAX_ACCEPTED_FEE_RATE, MAX_ACCEPTED_FEE_RATE);
      for (let i = 0; i <= 50; i++) {
        const r = (MAX_ACCEPTED_FEE_RATE * i) / 50;
        expect(computeP2pFeeMicro(w, r)).toBeLessThanOrEqual(capFee);
        const split = computeFederatedFeeSplit(w, r, r);
        expect(split.originFeeMicro).toBeLessThanOrEqual(capSplit.originFeeMicro);
        expect(split.originFeeMicro + split.executorFeeMicro).toBeLessThanOrEqual(
          capSplit.originFeeMicro + capSplit.executorFeeMicro,
        );
      }
    }
  });
});

describe("C0 — the ceiling sits inside the resolver, at every priced exit", () => {
  for (const [label, bad] of [
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
  ] as const) {
    it(`resolver: maxTotalMicro ${label} ⇒ budget_exceeded before any request`, async () => {
      const fetchFn = stubRelay({ agents: localBob([{ capability: CAP, unit_cost: 0.5 }]) });
      const r = await resolveP2pPaymentRequest(params({ maxTotalMicro: bad }));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.code).toBe("budget_exceeded");
      expect(fetchFn).not.toHaveBeenCalled();
    });
  }

  it("fast path: an over-ceiling inflated leg ⇒ budget_exceeded, not price_mismatch", async () => {
    stubRelay({
      agents: localBob([{ capability: CAP, unit_cost: 0.5 }]),
      preflight: { amount: 5_000_000, fee: computeP2pFeeMicro(5_000_000, 0.05) },
    });
    const r = await resolveP2pPaymentRequest(params({ maxTotalMicro: 1_000_000 }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("budget_exceeded");
  });

  it("listing path: a $2 listing under a 1,000,000 ceiling ⇒ budget_exceeded", async () => {
    stubRelay({
      agents: localBob([{ capability: CAP, unit_cost: 2 }]),
      listing: [{ capability: CAP, unit_cost: 2 }],
    });
    const r = await resolveP2pPaymentRequest(params({ maxTotalMicro: 1_000_000 }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("budget_exceeded");
  });

  it("federated path: a $2 budget under a 1,000,000 ceiling ⇒ budget_exceeded, no build call", async () => {
    stubRelay({ agents: federatedWorker([{ capability: CAP, unit_cost: 2 }]) });
    const { p, buildP2pPayment } = liveParams({ maxTotalMicro: 1_000_000 });
    const r = await resolveAndSubmitP2pDelegation(p);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("budget_exceeded");
    expect(buildP2pPayment).not.toHaveBeenCalled();
  });

  it("federated path, resolver alone: the ceiling is compared there (no caller-side check)", async () => {
    stubRelay({ agents: federatedWorker([{ capability: CAP, unit_cost: 2 }]) });
    const r = await resolveP2pPaymentRequest(params({ maxTotalMicro: 1_000_000 }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("budget_exceeded");
  });
});
