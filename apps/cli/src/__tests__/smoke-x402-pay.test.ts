/**
 * `motebit smoke x402` — the buyer signs only what the smoke expects.
 *
 * Every wiring test here drives the REAL `paySmokeTask` (the real
 * `x402Client`, `registerExactEvmScheme`, policy, extensions guard and
 * `wrapFetchWithPayment`) with a recording fake signer and a stub fetch, so
 * dropping the policy or the guard turns them red. No network: the stub
 * fetch answers every request, and every host is `.invalid`.
 *
 * Numbers are the design's test plan (smoke-x402 ceiling, rev 2.2, §5).
 */

import { describe, it, expect } from "vitest";
import { PLATFORM_FEE_RATE } from "@motebit/sdk";

import {
  SMOKE_CEILING_ATOMIC,
  SMOKE_FEE_PPM,
  SMOKE_UNIT_COST_MICRO,
  ceilingAtomic,
  paySmokeTask,
  smokePaymentPolicy,
  smokeRequirementRefusal,
  type SmokeSigner,
} from "../subcommands/smoke-x402-pay.js";

const SEPOLIA = "eip155:84532";
const SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAY_TO = "0x2222222222222222222222222222222222222222";
const BUYER = "0x1111111111111111111111111111111111111111";
const RELAY = "https://relay.invalid";

const HONEST = {
  scheme: "exact",
  network: SEPOLIA,
  asset: SEPOLIA_USDC,
  amount: "10526",
  payTo: PAY_TO,
  maxTimeoutSeconds: 300,
  extra: { name: "USDC", version: "2" },
};

// ── the recording fake signer (the viem shape the permit2 branches check for) ──

type SignerMethod =
  | "signTypedData"
  | "signTransaction"
  | "readContract"
  | "getTransactionCount"
  | "estimateFeesPerGas";

interface Recorded {
  signer: SmokeSigner;
  calls: Record<SignerMethod, number>;
  typed: Array<{
    domain: Record<string, unknown>;
    primaryType: string;
    message: Record<string, unknown>;
  }>;
}

function fakeSigner(opts: { throwOnSign?: boolean } = {}): Recorded {
  const calls: Record<SignerMethod, number> = {
    signTypedData: 0,
    signTransaction: 0,
    readContract: 0,
    getTransactionCount: 0,
    estimateFeesPerGas: 0,
  };
  const typed: Recorded["typed"] = [];
  const signer = {
    address: BUYER as `0x${string}`,
    signTypedData: async (m: {
      domain: Record<string, unknown>;
      primaryType: string;
      message: Record<string, unknown>;
    }) => {
      calls.signTypedData++;
      if (opts.throwOnSign === true) throw new Error("device refused to sign");
      typed.push(m);
      return `0x${"ab".repeat(65)}` as `0x${string}`;
    },
    signTransaction: async () => {
      calls.signTransaction++;
      return `0x02${"cd".repeat(40)}` as `0x${string}`;
    },
    readContract: async () => {
      calls.readContract++;
      return 0n;
    },
    getTransactionCount: async () => {
      calls.getTransactionCount++;
      return 0;
    },
    estimateFeesPerGas: async () => {
      calls.estimateFeesPerGas++;
      return { maxFeePerGas: 1n, maxPriorityFeePerGas: 1n };
    },
  };
  return { signer: signer as unknown as SmokeSigner, calls, typed };
}

function totalCalls(r: Recorded): number {
  return Object.values(r.calls).reduce((a, b) => a + b, 0);
}

// ── the stub fetch ────────────────────────────────────────────────────────────

type Step = Response | (() => Response) | Error;

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64");
}

function v2PaymentRequired(accepts: unknown[], extensions?: unknown): Response {
  const pr: Record<string, unknown> = {
    x402Version: 2,
    resource: { url: `${RELAY}/agent/worker/task` },
    accepts,
  };
  if (extensions !== undefined) pr.extensions = extensions;
  return new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": b64(pr) } });
}

function v1PaymentRequired(accepts: unknown[]): Response {
  return new Response(JSON.stringify({ x402Version: 1, error: "payment required", accepts }), {
    status: 402,
    headers: { "Content-Type": "application/json" },
  });
}

const OK = (): Response =>
  new Response(JSON.stringify({ task_id: "task-1" }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });

function stubFetch(steps: Step[]) {
  const requests: Request[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push(request);
    const step = steps[requests.length - 1];
    if (step === undefined) throw new Error("stub fetch: no more steps");
    if (step instanceof Error) throw step;
    return typeof step === "function" ? step() : step;
  }) as typeof globalThis.fetch;
  return { fetchImpl, requests };
}

function pay(
  signer: SmokeSigner,
  fetchImpl: typeof globalThis.fetch,
  chain: { network: string; asset: string } = { network: SEPOLIA, asset: SEPOLIA_USDC },
): Promise<string> {
  return paySmokeTask({
    relayUrl: RELAY,
    buyerToken: "buyer-token",
    buyerId: "buyer-id",
    workerId: "worker",
    network: chain.network,
    asset: chain.asset,
    signer,
    fetchImpl,
  });
}

const REFUSED_HEAD = "smoke-x402: the relay's 402 asked for a payment this smoke will not sign (";
const REFUSED_TAIL =
  "This smoke signs at most 10526 atomic USDC (EIP-3009) on eip155:84532. Nothing was signed.";
const TRANSPORT_HEAD = "smoke-x402: the request failed before any payment was created (";
const SIGNED_HEAD = "smoke-x402: a payment authorization WAS signed (payer ";

async function failure(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error("expected the payment to fail");
}

function expectRefused(message: string): void {
  expect(message.startsWith(REFUSED_HEAD)).toBe(true);
  expect(message.endsWith(REFUSED_TAIL)).toBe(true);
}

function expectSigned(message: string, r: Recorded): void {
  expect(message.startsWith(SIGNED_HEAD)).toBe(true);
  expect(message).not.toContain("Nothing was signed");
  const nonce = String(r.typed[0]?.message.nonce);
  expect(message).toContain(`payer ${BUYER}, nonce ${nonce}, valid until `);
  expect(message).toContain(`authorizationState(${BUYER}, ${nonce}) on eip155:84532`);
  expect(message).toContain("Do not rerun before it expires.");
  expect(message).toContain("(the list is limited to the most recent records)");
}

// ─────────────────────────────────────────────────────────────────────────────

describe("smoke-x402 payment ceiling", () => {
  describe("test 1 — honest run", () => {
    it("signs one EIP-3009 TransferWithAuthorization for exactly 10526 and sends it", async () => {
      const r = fakeSigner();
      const { fetchImpl, requests } = stubFetch([v2PaymentRequired([HONEST]), OK]);
      await expect(pay(r.signer, fetchImpl)).resolves.toBe("task-1");
      expect(r.calls.signTypedData).toBe(1);
      expect(r.typed[0]?.primaryType).toBe("TransferWithAuthorization");
      expect(r.typed[0]?.message.value).toBe(10526n);
      expect(r.typed[0]?.domain.chainId).toBe(84532);
      expect(String(r.typed[0]?.domain.verifyingContract).toLowerCase()).toBe(
        SEPOLIA_USDC.toLowerCase(),
      );
      expect(r.calls.signTransaction).toBe(0);
      expect(totalCalls(r)).toBe(1);
      expect(requests).toHaveLength(2);
      expect(requests[0]?.headers.get("PAYMENT-SIGNATURE")).toBeNull();
      expect(requests[1]?.headers.get("PAYMENT-SIGNATURE")).toBeTruthy();
    });

    it("on Base mainnet: one 10526 TransferWithAuthorization on eip155:8453 with mainnet USDC", async () => {
      // The policy reads the network and asset paySmokeTask is given, never a
      // fixed one. Stub fetch on .invalid and a fake signer: nothing broadcasts.
      const r = fakeSigner();
      const MAINNET_HONEST = { ...HONEST, network: "eip155:8453", asset: MAINNET_USDC };
      const { fetchImpl, requests } = stubFetch([v2PaymentRequired([MAINNET_HONEST]), OK]);
      await expect(
        pay(r.signer, fetchImpl, { network: "eip155:8453", asset: MAINNET_USDC }),
      ).resolves.toBe("task-1");
      expect(r.calls.signTypedData).toBe(1);
      expect(totalCalls(r)).toBe(1);
      expect(r.typed[0]?.primaryType).toBe("TransferWithAuthorization");
      expect(r.typed[0]?.message.value).toBe(10526n);
      expect(r.typed[0]?.domain.chainId).toBe(8453);
      expect(String(r.typed[0]?.domain.verifyingContract).toLowerCase()).toBe(
        MAINNET_USDC.toLowerCase(),
      );
      expect(requests).toHaveLength(2);
      expect(requests[1]?.headers.get("PAYMENT-SIGNATURE")).toBeTruthy();
    });
  });

  describe("the 600 s window boundary", () => {
    it("maxTimeoutSeconds 600 is signed", async () => {
      const r = fakeSigner();
      const { fetchImpl } = stubFetch([
        v2PaymentRequired([{ ...HONEST, maxTimeoutSeconds: 600 }]),
        OK,
      ]);
      await expect(pay(r.signer, fetchImpl)).resolves.toBe("task-1");
      expect(r.calls.signTypedData).toBe(1);
      expect(totalCalls(r)).toBe(1);
    });

    it("maxTimeoutSeconds 601 is refused", async () => {
      const r = fakeSigner();
      const { fetchImpl } = stubFetch([
        v2PaymentRequired([{ ...HONEST, maxTimeoutSeconds: 601 }]),
        OK,
      ]);
      expectRefused(await failure(pay(r.signer, fetchImpl)));
      expect(totalCalls(r)).toBe(0);
    });
  });

  describe("test 2 — refusals: the named error, zero signer calls", () => {
    const CASES: Array<{ name: string; respond: () => Response }> = [
      { name: "amount 10527", respond: () => v2PaymentRequired([{ ...HONEST, amount: "10527" }]) },
      {
        name: "amount a non-digit string (abc)",
        respond: () => v2PaymentRequired([{ ...HONEST, amount: "abc" }]),
      },
      {
        name: "amount a non-digit string (0x1)",
        respond: () => v2PaymentRequired([{ ...HONEST, amount: "0x1" }]),
      },
      {
        name: "amount a number",
        respond: () => v2PaymentRequired([{ ...HONEST, amount: 10526 }]),
      },
      {
        name: "amount missing",
        respond: () => {
          const { amount: _amount, ...rest } = HONEST;
          return v2PaymentRequired([rest]);
        },
      },
      {
        name: 'v2 with amount "999999999" and maxAmountRequired "1"',
        respond: () =>
          v2PaymentRequired([{ ...HONEST, amount: "999999999", maxAmountRequired: "1" }]),
      },
      {
        name: "an x402Version 1 body (base-sepolia)",
        respond: () =>
          v1PaymentRequired([
            {
              ...HONEST,
              network: "base-sepolia",
              maxAmountRequired: "10526",
              resource: `${RELAY}/agent/worker/task`,
              description: "",
              mimeType: "application/json",
            },
          ]),
      },
      {
        name: "an x402Version 1 body (eip155:84532)",
        respond: () =>
          v1PaymentRequired([
            {
              ...HONEST,
              maxAmountRequired: "10526",
              resource: `${RELAY}/agent/worker/task`,
              description: "",
              mimeType: "application/json",
            },
          ]),
      },
      {
        name: "another network (eip155:8453)",
        respond: () => v2PaymentRequired([{ ...HONEST, network: "eip155:8453" }]),
      },
      {
        name: "another eip155 chain id (eip155:1)",
        respond: () => v2PaymentRequired([{ ...HONEST, network: "eip155:1" }]),
      },
      {
        name: "a non-eip155 network",
        respond: () =>
          v2PaymentRequired([{ ...HONEST, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }]),
      },
      {
        name: "another asset (mainnet USDC on Sepolia)",
        respond: () => v2PaymentRequired([{ ...HONEST, asset: MAINNET_USDC }]),
      },
      {
        name: "another asset (an arbitrary token)",
        respond: () =>
          v2PaymentRequired([{ ...HONEST, asset: "0x3333333333333333333333333333333333333333" }]),
      },
      {
        name: "the upto scheme",
        respond: () => v2PaymentRequired([{ ...HONEST, scheme: "upto" }]),
      },
      {
        name: "assetTransferMethod permit2 without an extension",
        respond: () =>
          v2PaymentRequired([
            { ...HONEST, extra: { ...HONEST.extra, assetTransferMethod: "permit2" } },
          ]),
      },
      {
        name: "assetTransferMethod permit2 with erc20ApprovalGasSponsoring",
        respond: () =>
          v2PaymentRequired(
            [{ ...HONEST, extra: { ...HONEST.extra, assetTransferMethod: "permit2" } }],
            { erc20ApprovalGasSponsoring: { info: {} } },
          ),
      },
      {
        name: "an eip2612GasSponsoring extension (permit2)",
        respond: () =>
          v2PaymentRequired(
            [{ ...HONEST, extra: { ...HONEST.extra, assetTransferMethod: "permit2" } }],
            { eip2612GasSponsoring: { info: {} } },
          ),
      },
      {
        name: "an eip2612GasSponsoring extension (eip3009)",
        respond: () => v2PaymentRequired([HONEST], { eip2612GasSponsoring: { info: {} } }),
      },
      {
        name: "any non-empty extensions",
        respond: () => v2PaymentRequired([HONEST], { bazaar: {} }),
      },
      {
        name: 'maxTimeoutSeconds "99999999" (a string)',
        respond: () => v2PaymentRequired([{ ...HONEST, maxTimeoutSeconds: "99999999" }]),
      },
      {
        name: "maxTimeoutSeconds 1e12",
        respond: () => v2PaymentRequired([{ ...HONEST, maxTimeoutSeconds: 1e12 }]),
      },
      {
        name: "maxTimeoutSeconds 0",
        respond: () => v2PaymentRequired([{ ...HONEST, maxTimeoutSeconds: 0 }]),
      },
      {
        name: "maxTimeoutSeconds -1",
        respond: () => v2PaymentRequired([{ ...HONEST, maxTimeoutSeconds: -1 }]),
      },
      {
        name: "maxTimeoutSeconds 601",
        respond: () => v2PaymentRequired([{ ...HONEST, maxTimeoutSeconds: 601 }]),
      },
      {
        name: "maxTimeoutSeconds 300.5",
        respond: () => v2PaymentRequired([{ ...HONEST, maxTimeoutSeconds: 300.5 }]),
      },
    ];

    for (const c of CASES) {
      it(c.name, async () => {
        const r = fakeSigner();
        const { fetchImpl, requests } = stubFetch([c.respond, OK]);
        expectRefused(await failure(pay(r.signer, fetchImpl)));
        expect(r.calls).toEqual({
          signTypedData: 0,
          signTransaction: 0,
          readContract: 0,
          getTransactionCount: 0,
          estimateFeesPerGas: 0,
        });
        expect(requests).toHaveLength(1);
      });
    }

    it("a signer that throws inside signTypedData: one attempted call, no signature, the named error", async () => {
      const r = fakeSigner({ throwOnSign: true });
      const { fetchImpl, requests } = stubFetch([v2PaymentRequired([HONEST]), OK]);
      const message = await failure(pay(r.signer, fetchImpl));
      expectRefused(message);
      expect(message).toContain("device refused to sign");
      expect(r.calls.signTypedData).toBe(1);
      expect(totalCalls(r)).toBe(1);
      expect(r.typed).toHaveLength(0);
      expect(requests).toHaveLength(1);
    });
  });

  describe("test 3 — selection", () => {
    it("among several requirements, only the matching one is signed", async () => {
      const r = fakeSigner();
      const { fetchImpl, requests } = stubFetch([
        v2PaymentRequired([
          { ...HONEST, amount: "999999999" },
          { ...HONEST, network: "eip155:8453", asset: MAINNET_USDC },
          { ...HONEST, extra: { ...HONEST.extra, assetTransferMethod: "permit2" } },
          HONEST,
          { ...HONEST, maxTimeoutSeconds: 99999 },
        ]),
        OK,
      ]);
      await expect(pay(r.signer, fetchImpl)).resolves.toBe("task-1");
      expect(r.calls.signTypedData).toBe(1);
      expect(totalCalls(r)).toBe(1);
      expect(r.typed[0]?.message.value).toBe(10526n);
      const header = requests[1]?.headers.get("PAYMENT-SIGNATURE");
      const sent = JSON.parse(Buffer.from(String(header), "base64").toString("utf8")) as {
        accepted: unknown;
      };
      expect(sent.accepted).toEqual(HONEST);
    });
  });

  describe("test 4 — no second signature", () => {
    it("the paid retry returns 402 again: one signTypedData, no re-sign", async () => {
      const r = fakeSigner();
      const { fetchImpl, requests } = stubFetch([
        v2PaymentRequired([HONEST]),
        () => v2PaymentRequired([HONEST]),
        OK,
      ]);
      expectSigned(await failure(pay(r.signer, fetchImpl)), r);
      expect(r.calls.signTypedData).toBe(1);
      expect(totalCalls(r)).toBe(1);
      expect(requests).toHaveLength(2);
    });
  });

  describe("test 5 — ceiling", () => {
    /** The relay's gross: `toMicro(computeGrossAmount(net, rate))`, i.e.
     *  `Math.round(net / (1 - rate))` in dollars, back to micro-units. */
    function relayGross(netMicro: number, rate: number): bigint {
      return BigInt(Math.round((netMicro / 1_000_000 / (1 - rate)) * 1_000_000));
    }

    it("equals 10526n and matches the relay formula", () => {
      expect(SMOKE_UNIT_COST_MICRO).toBe(10_000n);
      expect(SMOKE_FEE_PPM).toBe(50_000n);
      expect(SMOKE_CEILING_ATOMIC).toBe(10526n);
      expect(ceilingAtomic(10_000n, 50_000n)).toBe(10526n);
      expect(relayGross(10_000, PLATFORM_FEE_RATE)).toBe(10526n);
    });

    it("rounds half-up like the relay where floor and round differ", () => {
      // net 10 007 at 5% = 10 533.68 → 10 534 (floor 10 533)
      expect(ceilingAtomic(10_007n, 50_000n)).toBe(10534n);
      // net 10 010 at 5% = 10 536.84 → 10 537 (floor 10 536)
      expect(ceilingAtomic(10_010n, 50_000n)).toBe(10537n);
      for (const net of [1, 7, 999, 10_000, 10_007, 10_010, 123_457, 1_000_000]) {
        expect(ceilingAtomic(BigInt(net), SMOKE_FEE_PPM)).toBe(relayGross(net, PLATFORM_FEE_RATE));
      }
    });
  });

  describe("test 6 — after signing, and before it", () => {
    it("SIGNED: the paid POST throws", async () => {
      const r = fakeSigner();
      const { fetchImpl } = stubFetch([v2PaymentRequired([HONEST]), new Error("socket hang up")]);
      expectSigned(await failure(pay(r.signer, fetchImpl)), r);
      expect(r.calls.signTypedData).toBe(1);
    });

    it("SIGNED: the paid POST returns 500", async () => {
      const r = fakeSigner();
      const { fetchImpl } = stubFetch([
        v2PaymentRequired([HONEST]),
        new Response("boom", { status: 500 }),
      ]);
      expectSigned(await failure(pay(r.signer, fetchImpl)), r);
      expect(r.calls.signTypedData).toBe(1);
    });

    it("SIGNED: the paid POST returns 402 again", async () => {
      const r = fakeSigner();
      const { fetchImpl } = stubFetch([
        v2PaymentRequired([HONEST]),
        () => v2PaymentRequired([HONEST]),
      ]);
      expectSigned(await failure(pay(r.signer, fetchImpl)), r);
      expect(r.calls.signTypedData).toBe(1);
    });

    it("SIGNED: a 200 with a malformed body", async () => {
      const r = fakeSigner();
      const { fetchImpl } = stubFetch([
        v2PaymentRequired([HONEST]),
        new Response("not json", { status: 200 }),
      ]);
      expectSigned(await failure(pay(r.signer, fetchImpl)), r);
      expect(r.calls.signTypedData).toBe(1);
    });

    it("SIGNED: a 200 with no task_id", async () => {
      const r = fakeSigner();
      const { fetchImpl } = stubFetch([
        v2PaymentRequired([HONEST]),
        new Response(JSON.stringify({ ok: true }), { status: 200 }),
      ]);
      expectSigned(await failure(pay(r.signer, fetchImpl)), r);
      expect(r.calls.signTypedData).toBe(1);
    });

    it("TRANSPORT: the first POST throws", async () => {
      const r = fakeSigner();
      const { fetchImpl } = stubFetch([new Error("ECONNREFUSED")]);
      const message = await failure(pay(r.signer, fetchImpl));
      expect(message.startsWith(TRANSPORT_HEAD)).toBe(true);
      expect(message).toContain("ECONNREFUSED");
      expect(message.endsWith("Nothing was signed.")).toBe(true);
      expect(totalCalls(r)).toBe(0);
    });

    it("TRANSPORT: a 401 on the first POST", async () => {
      const r = fakeSigner();
      const { fetchImpl } = stubFetch([new Response("unauthorized", { status: 401 })]);
      const message = await failure(pay(r.signer, fetchImpl));
      expect(message.startsWith(TRANSPORT_HEAD)).toBe(true);
      expect(message).toContain("(401)");
      expect(message).not.toContain("WAS signed");
      expect(message.endsWith("Nothing was signed.")).toBe(true);
      expect(totalCalls(r)).toBe(0);
    });

    it("TRANSPORT: a malformed 402", async () => {
      const r = fakeSigner();
      const { fetchImpl } = stubFetch([new Response("{}", { status: 402 })]);
      const message = await failure(pay(r.signer, fetchImpl));
      expect(message.startsWith(TRANSPORT_HEAD)).toBe(true);
      expect(message).not.toContain("WAS signed");
      expect(message.endsWith("Nothing was signed.")).toBe(true);
      expect(totalCalls(r)).toBe(0);
    });
  });

  describe("test 8 — pure policy, predicates 1 and 2", () => {
    const EXPECT = { network: SEPOLIA, asset: SEPOLIA_USDC, ceilingAtomic: SMOKE_CEILING_ATOMIC };
    // Passes every OTHER predicate: v2-valid amount, window, network, asset,
    // assetTransferMethod absent.
    const FIXTURE = { ...HONEST };

    it("predicate 1: a v1 requirement on eip155:84532 is filtered out", () => {
      const policy = smokePaymentPolicy(EXPECT);
      // Sanity: the same fixture under the valid version is kept.
      expect(smokeRequirementRefusal(EXPECT, 2, FIXTURE)).toBeNull();
      expect(policy(2, [FIXTURE])).toEqual([FIXTURE]);
      expect(smokeRequirementRefusal(EXPECT, 1, FIXTURE)).not.toBeNull();
      expect(policy(1, [FIXTURE])).toEqual([]);
    });

    it("predicate 2: the upto scheme on the right network and asset is filtered out", () => {
      const policy = smokePaymentPolicy(EXPECT);
      const upto = { ...FIXTURE, scheme: "upto" };
      // Sanity: the same fixture with the valid scheme is kept.
      expect(policy(2, [{ ...upto, scheme: "exact" }])).toHaveLength(1);
      expect(smokeRequirementRefusal(EXPECT, 2, upto)).not.toBeNull();
      expect(policy(2, [upto])).toEqual([]);
    });
  });
});
