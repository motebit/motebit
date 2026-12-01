/**
 * The granted dry-run quote (`executeGrantedDelegation({ dryRun: true })`)
 * applies the same per-leg check and ceiling compare as the live path: the
 * ceiling is passed INTO the shared resolver, which compares it at every
 * priced exit before the price binds, so the quote and the pay cannot drift.
 *
 * Each test asserts the CODE: on the parent commit the meter already refuses
 * a NaN amount as `unmeterable_action`, so a bare "refused" is green there.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MotebitRuntime, NullRenderer, createInMemoryStorage } from "../index";
import type { PlatformAdapters } from "../index";
import type { StreamingProvider } from "@motebit/ai-core";
import type { AIResponse, ContextPack } from "@motebit/sdk";
import {
  generateKeypair,
  bytesToHex,
  signDelegation,
  signStandingDelegation,
} from "@motebit/crypto";
import { RiskLevel } from "@motebit/protocol";
import type { DelegationToken, StandingDelegation } from "@motebit/protocol";
import {
  SIGNING_PINNED_HEX,
  isRelayMetadataUrl,
  relayMetadataResponse,
} from "./helpers/signed-relay-metadata.js";

type Kp = { publicKey: Uint8Array; privateKey: Uint8Array };
const HOUR = 3_600_000;
const NOW = Date.now();
const WORKER_ADDR = "BobWorkerAddr1111111111111111111111111111111";
const CLERK = await generateKeypair();

function createAdapters(): PlatformAdapters {
  const response: AIResponse = {
    text: "unused",
    confidence: 0.8,
    memory_candidates: [],
    state_updates: {},
  };
  const ai: StreamingProvider = {
    model: "mock-model",
    setModel: vi.fn(),
    generate: vi.fn<(ctx: ContextPack) => Promise<AIResponse>>().mockResolvedValue(response),
    estimateConfidence: vi.fn<() => Promise<number>>().mockResolvedValue(0.8),
    extractMemoryCandidates: vi.fn<(r: AIResponse) => Promise<never[]>>().mockResolvedValue([]),
    async *generateStream(_ctx: ContextPack) {
      yield { type: "done" as const, response };
    },
  };
  return { storage: createInMemoryStorage(), renderer: new NullRenderer(), ai };
}

/** A self-issued grant with a $10 lifetime ceiling — above every per-call ceiling below. */
async function makeGrant(kp: Kp): Promise<StandingDelegation> {
  return signStandingDelegation(
    {
      grant_id: "grant-budget-1",
      delegator_id: "clerk-001",
      delegator_public_key: bytesToHex(kp.publicKey),
      delegate_id: "clerk-001",
      delegate_public_key: bytesToHex(kp.publicKey),
      scope: "delegate_to_agent",
      subject: "market:capability=research",
      cadence_ms: 24 * HOUR,
      issued_at: NOW,
      not_before: null,
      expires_at: NOW + 90 * 24 * HOUR,
      max_token_ttl_ms: HOUR,
      spend_ceiling: { schema: "motebit.spend-ceiling.v1", lifetime_limit_micro: 10_000_000 },
    },
    kp.privateKey,
  );
}

async function mintTick(grant: StandingDelegation, kp: Kp): Promise<DelegationToken> {
  return signDelegation(
    {
      delegator_id: grant.delegator_id,
      delegator_public_key: grant.delegator_public_key,
      delegate_id: grant.delegate_id,
      delegate_public_key: grant.delegate_public_key,
      scope: grant.scope,
      issued_at: NOW,
      expires_at: NOW + HOUR,
      grant_id: grant.grant_id,
    },
    kp.privateKey,
  );
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Relay state for the current test: pre-flight amounts, or a listing price. */
let relay: { preflight?: { amount: number; fee: number }; unitCost?: unknown } = {};
const originalFetch = globalThis.fetch;

async function dryRun(maxTotalMicro: number) {
  const grant = await makeGrant(CLERK);
  const token = await mintTick(grant, CLERK);
  const runtime = new MotebitRuntime(
    {
      motebitId: "clerk-001",
      tickRateHz: 0,
      signingKeys: CLERK,
      policy: { requireApprovalAbove: RiskLevel.R1_DRAFT, denyAbove: RiskLevel.R4_MONEY },
    },
    createAdapters(),
  );
  runtime.bindRelay({
    syncUrl: "https://mock-relay.test",
    authToken: async () => "test-token",
    relayPublicKey: SIGNING_PINNED_HEX,
    acknowledgeNoHistoryRisk: true,
    tools: true,
    invokeCapability: false,
  });
  return runtime.executeGrantedDelegation({
    capability: "research",
    prompt: "survey",
    delegation: { token, grant },
    dryRun: true,
    maxTotalMicro,
  });
}

describe("executeGrantedDelegation dry run — resolved legs under the per-call ceiling", () => {
  beforeEach(() => {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (isRelayMetadataUrl(url)) return relayMetadataResponse();
      if (url.includes("/api/v1/agents/discover")) {
        return json({
          agents: [
            {
              motebit_id: "bob-worker",
              settlement_address: WORKER_ADDR,
              settlement_modes: "relay,p2p",
              pricing: [{ capability: "research", unit_cost: relay.unitCost ?? 0.05 }],
            },
          ],
        });
      }
      if (url.includes("/p2p-eligibility")) {
        return json({
          allowed: true,
          settlement_address: WORKER_ADDR,
          ...(relay.preflight != null
            ? {
                expected_amount_micro: relay.preflight.amount,
                expected_fee_micro: relay.preflight.fee,
              }
            : {}),
        });
      }
      if (url.includes("/listing")) {
        return json({ pricing: [{ capability: "research", unit_cost: relay.unitCost ?? 0.05 }] });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    relay = {};
  });

  it("a unit_cost of 'abc' is unrankable ⇒ code no_routing (never priced)", async () => {
    relay = { unitCost: "abc" };
    const result = await dryRun(1_000_000);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("no_routing");
  });

  it("a pre-flight of worker 5000000 / fee -4000000 under a 1000000 ceiling ⇒ code budget_exceeded", async () => {
    relay = { preflight: { amount: 5_000_000, fee: -4_000_000 } };
    const result = await dryRun(1_000_000);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("budget_exceeded");
  });

  it("a $2 listing under a 1000000 ceiling ⇒ code budget_exceeded, from the resolver (the ceiling is threaded into it)", async () => {
    // No pre-flight amounts: the listing path. The dry run has no compare of
    // its own; only the resolver's, reached through `maxTotalMicro`.
    relay = { unitCost: 2 };
    const result = await dryRun(1_000_000);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("budget_exceeded");
  });

  it("a pre-flight of worker 1500000.5 / fee 0 under a 2000000 ceiling ⇒ code budget_exceeded", async () => {
    relay = { preflight: { amount: 1_500_000.5, fee: 0 } };
    const result = await dryRun(2_000_000);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("budget_exceeded");
  });
});
