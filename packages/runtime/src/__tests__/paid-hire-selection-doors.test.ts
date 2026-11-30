/**
 * C1 + C2 at the runtime's doors (design: money-path selection containments
 * rev 6.1).
 *
 *   - `executeGrantedDelegation` (dry run and live), the AI loop
 *     (`delegate_to_agent`) and the tap (`invokeCapability`) choose an
 *     unpinned paid hire with the owner's first-person selector, never by
 *     discovery order: a blocked worker is never paid, an all-blocked set
 *     hires nobody.
 *   - A pin to a blocked worker is `worker_blocked` at every door.
 *   - C2: an EXACT tie at the top, with a price above 0 among the tied, hires
 *     nobody (`worker_selection_required`) and leaves no transcript — prices
 *     quantised to micro-units first. An all-free tie is not refused.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { MotebitRuntime, NullRenderer, createInMemoryStorage } from "../index";
import type { PlatformAdapters } from "../index";
import type { StreamingProvider } from "@motebit/ai-core";
import type {
  AIResponse,
  ContextPack,
  AgentTrustRecord,
  P2pPaymentProof,
  SovereignP2pPaymentRequest,
  SovereignWalletRail,
} from "@motebit/sdk";
import {
  generateKeypair,
  bytesToHex,
  signDelegation,
  signStandingDelegation,
} from "@motebit/crypto";
import { RiskLevel, AgentTrustLevel } from "@motebit/protocol";
import type { DelegationToken, StandingDelegation } from "@motebit/protocol";
import {
  SIGNING_PINNED_HEX,
  isRelayMetadataUrl,
  relayMetadataResponse,
} from "./helpers/signed-relay-metadata.js";
import { runToolHandler } from "./helpers/money-tool-handler.js";

const ME = "clerk-001";
const RELAY = "https://doors-relay.test";
const CAP = "research";
const HOUR = 3_600_000;
const NOW = Date.now();
const CLERK = await generateKeypair();

function adapters(storage = createInMemoryStorage()): PlatformAdapters {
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
  return { storage, renderer: new NullRenderer(), ai };
}

async function grantAndTick(
  lifetimeMicro = 100_000_000,
): Promise<{ grant: StandingDelegation; token: DelegationToken }> {
  const grant = await signStandingDelegation(
    {
      grant_id: "grant-doors-1",
      delegator_id: ME,
      delegator_public_key: bytesToHex(CLERK.publicKey),
      delegate_id: ME,
      delegate_public_key: bytesToHex(CLERK.publicKey),
      scope: "delegate_to_agent",
      subject: `market:capability=${CAP}`,
      cadence_ms: 24 * HOUR,
      issued_at: NOW,
      not_before: null,
      expires_at: NOW + 90 * 24 * HOUR,
      max_token_ttl_ms: HOUR,
      spend_ceiling: { schema: "motebit.spend-ceiling.v1", lifetime_limit_micro: lifetimeMicro },
    },
    CLERK.privateKey,
  );
  const token = await signDelegation(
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
    CLERK.privateKey,
  );
  return { grant, token };
}

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Worker = { id: string; cost: number };
const addr = (id: string) => `${id}-addr`;

/** A relay listing `workers` for CAP (and for web-free tests, any price). */
function stubRelay(workers: Worker[]) {
  const fn = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (isRelayMetadataUrl(url)) return relayMetadataResponse();
    if (url.includes("/api/v1/agents/discover"))
      return json(200, {
        agents: workers.map((w) => ({
          motebit_id: w.id,
          settlement_address: addr(w.id),
          settlement_modes: "relay,p2p",
          pricing: [{ capability: CAP, unit_cost: w.cost }],
        })),
      });
    const id = /\/api\/v1\/agents\/([^/?]+)\//.exec(url)?.[1];
    if (url.includes("/p2p-eligibility"))
      return json(200, { allowed: true, settlement_address: id != null ? addr(id) : undefined });
    if (url.includes("/listing"))
      return json(200, {
        pricing: [{ capability: CAP, unit_cost: workers.find((w) => w.id === id)?.cost ?? 0 }],
      });
    // Any task submission stops the hire here (paid or relay-mode).
    if (url.includes("/task") && init?.method === "POST") return json(400, { code: "STOP" });
    return json(404, {});
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

function wallet(): { rail: SovereignWalletRail; built: SovereignP2pPaymentRequest[] } {
  const built: SovereignP2pPaymentRequest[] = [];
  const rail = {
    chain: "solana",
    asset: "USDC",
    address: "ClerkAddr111111111111111111111111111111111",
    async buildP2pPayment(req: SovereignP2pPaymentRequest): Promise<P2pPaymentProof> {
      built.push(req);
      return {
        tx_hash: `tx-${built.length}`,
        chain: "solana",
        network: "solana:x",
        to_address: req.workerAddress,
        amount_micro: req.amountMicro,
        fee_to_address: req.treasuryAddress,
        fee_amount_micro: req.feeAmountMicro,
      };
    },
    async getBalance() {
      return 100_000_000n;
    },
    async isAvailable() {
      return true;
    },
  } as unknown as SovereignWalletRail;
  return { rail, built };
}

async function runtimeWith(
  trust: Record<string, Partial<AgentTrustRecord>> = {},
  logger?: { warn(message: string, context?: Record<string, unknown>): void },
): Promise<{ runtime: MotebitRuntime; built: SovereignP2pPaymentRequest[] }> {
  const storage = createInMemoryStorage();
  const store = storage.agentTrustStore as {
    setAgentTrust: (r: AgentTrustRecord) => Promise<void>;
  };
  for (const [id, rec] of Object.entries(trust)) {
    await store.setAgentTrust({
      motebit_id: ME,
      remote_motebit_id: id,
      trust_level: AgentTrustLevel.Unknown,
      first_seen_at: NOW - 100 * HOUR,
      last_seen_at: NOW,
      interaction_count: 0,
      successful_tasks: 0,
      failed_tasks: 0,
      ...rec,
    } as AgentTrustRecord);
  }
  const { rail, built } = wallet();
  const runtime = new MotebitRuntime(
    {
      motebitId: ME,
      tickRateHz: 0,
      signingKeys: CLERK,
      solanaWallet: rail,
      policy: { requireApprovalAbove: RiskLevel.R1_DRAFT, denyAbove: RiskLevel.R4_MONEY },
      ...(logger != null ? { logger } : {}),
    },
    adapters(storage),
  );
  runtime.bindRelay({
    syncUrl: RELAY,
    authToken: async () => "test-token",
    relayPublicKey: SIGNING_PINNED_HEX,
    acknowledgeNoHistoryRisk: true,
    tools: true,
    invokeCapability: true,
  });
  return { runtime, built };
}

const BLOCKED = { trust_level: AgentTrustLevel.Blocked };

async function granted(
  runtime: MotebitRuntime,
  opts: {
    dryRun: boolean;
    targetWorkerId?: string;
    maxTotalMicro?: number;
    lifetimeMicro?: number;
  },
): Promise<{ ok: boolean; code?: string; workerMotebitId?: string }> {
  const { grant, token } = await grantAndTick(opts.lifetimeMicro);
  const r = await runtime.executeGrantedDelegation({
    capability: CAP,
    prompt: "survey",
    delegation: { token, grant },
    dryRun: opts.dryRun,
    ...(opts.targetWorkerId != null ? { targetWorkerId: opts.targetWorkerId } : {}),
    ...(opts.maxTotalMicro != null ? { maxTotalMicro: opts.maxTotalMicro } : {}),
  });
  if (r.ok) return { ok: true, ...(r.dryRun ? { workerMotebitId: r.workerMotebitId } : {}) };
  return { ok: false, code: r.code };
}

async function tap(
  runtime: MotebitRuntime,
  targetWorkerId?: string,
): Promise<Array<{ type: string; code?: string }>> {
  const out: Array<{ type: string; code?: string }> = [];
  for await (const c of runtime.invokeCapability(CAP, "survey", {
    ...(targetWorkerId != null ? { targetWorkerId } : {}),
  }))
    out.push(c as { type: string; code?: string });
  return out;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("C1 at executeGrantedDelegation — never a blocked worker", () => {
  for (const dryRun of [true, false]) {
    const mode = dryRun ? "dry run" : "live";

    it(`${mode}: a single blocked candidate ⇒ worker_selection_required, nothing built`, async () => {
      stubRelay([{ id: "bob", cost: 0.5 }]);
      const { runtime, built } = await runtimeWith({ bob: BLOCKED });
      const r = await granted(runtime, { dryRun });
      expect(r).toEqual({ ok: false, code: "worker_selection_required" });
      expect(built).toHaveLength(0);
    });

    it(`${mode}: an all-blocked set ⇒ worker_selection_required, nothing built`, async () => {
      stubRelay([
        { id: "bob", cost: 0.5 },
        { id: "carol", cost: 0.7 },
      ]);
      const { runtime, built } = await runtimeWith({ bob: BLOCKED, carol: BLOCKED });
      const r = await granted(runtime, { dryRun });
      expect(r).toEqual({ ok: false, code: "worker_selection_required" });
      expect(built).toHaveLength(0);
    });

    it(`${mode}: a pin to a blocked worker ⇒ worker_blocked, before any request`, async () => {
      const fetchFn = stubRelay([{ id: "bob", cost: 0.5 }]);
      const { runtime, built } = await runtimeWith({ bob: BLOCKED });
      const r = await granted(runtime, { dryRun, targetWorkerId: "bob" });
      expect(r).toEqual({ ok: false, code: "worker_blocked" });
      expect(built).toHaveLength(0);
      expect(fetchFn).not.toHaveBeenCalled();
    });
  }
});

describe("C1 at the tap and the AI loop — the owner's selector, the owner's block", () => {
  it("tap: a pin to a blocked worker ⇒ invoke_error worker_blocked, nothing built", async () => {
    const fetchFn = stubRelay([{ id: "bob", cost: 0.5 }]);
    const { runtime, built } = await runtimeWith({ bob: BLOCKED });
    const chunks = await tap(runtime, "bob");
    expect(chunks.find((c) => c.type === "invoke_error")?.code).toBe("worker_blocked");
    expect(built).toHaveLength(0);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("tap (unpinned): the selector skips the blocked worker — the unblocked one is paid", async () => {
    stubRelay([
      { id: "bob", cost: 0.5 },
      { id: "carol", cost: 0.5 },
    ]);
    const { runtime, built } = await runtimeWith({ bob: BLOCKED });
    await tap(runtime);
    expect(built.map((b) => b.workerAddress)).toEqual([addr("carol")]);
  });

  it("AI loop: the selector skips the blocked worker — the unblocked one is paid", async () => {
    stubRelay([
      { id: "bob", cost: 0.5 },
      { id: "carol", cost: 0.5 },
    ]);
    const { runtime, built } = await runtimeWith({ bob: BLOCKED });
    await runToolHandler(runtime.getToolRegistry(), "delegate_to_agent", {
      prompt: "survey",
      required_capabilities: [CAP],
    });
    expect(built.map((b) => b.workerAddress)).toEqual([addr("carol")]);
  });

  it("K3: a free tie at a seedless door (tap) is not worker_selection_required", async () => {
    stubRelay([
      { id: "bob", cost: 0 },
      { id: "carol", cost: 0 },
    ]);
    const { runtime, built } = await runtimeWith();
    const chunks = await tap(runtime);
    expect(chunks.find((c) => c.type === "invoke_error")?.code).not.toBe(
      "worker_selection_required",
    );
    expect(built).toHaveLength(0);
  });
});

describe("F5 at executeGrantedDelegation — no transcript for a hire that stopped before paying", () => {
  it("a ranked live hire refused by the ceiling (before the builder) leaves no transcript", async () => {
    stubRelay([
      { id: "bob", cost: 2 },
      { id: "carol", cost: 2 },
    ]);
    const { runtime, built } = await runtimeWith({
      carol: {
        trust_level: AgentTrustLevel.Trusted,
        interaction_count: 20,
        successful_tasks: 20,
        failed_tasks: 0,
      },
    });
    const r = await granted(runtime, { dryRun: false, maxTotalMicro: 1_000_000 });
    expect(r).toEqual({ ok: false, code: "budget_exceeded" });
    expect(built).toHaveLength(0);
    expect(runtime.getRecentRoutingTranscripts()).toHaveLength(0);
  });

  it("a ranked dry-run quote the grant meter denies leaves no transcript", async () => {
    stubRelay([
      { id: "bob", cost: 2 },
      { id: "carol", cost: 2 },
    ]);
    const { runtime } = await runtimeWith({
      carol: {
        trust_level: AgentTrustLevel.Trusted,
        interaction_count: 20,
        successful_tasks: 20,
        failed_tasks: 0,
      },
    });
    // A $1 lifetime ceiling under a $2 quote: the dry meter refuses it.
    const r = await granted(runtime, { dryRun: true, lifetimeMicro: 1_000_000 });
    expect(r.ok).toBe(false);
    expect(r.code).not.toBe("worker_selection_required");
    expect(runtime.getRecentRoutingTranscripts()).toHaveLength(0);
  });
});

describe("C2 — an exact paid tie hires nobody", () => {
  it("a refused tie is refused before any freeze or log: no routing.worker_selected", async () => {
    stubRelay([
      { id: "bob", cost: 2 },
      { id: "carol", cost: 2 },
    ]);
    const logger = { warn: vi.fn() };
    const { runtime } = await runtimeWith({}, logger);
    const r = await granted(runtime, { dryRun: true });
    expect(r).toEqual({ ok: false, code: "worker_selection_required" });
    expect(logger.warn.mock.calls.map((c) => c[0])).not.toContain("routing.worker_selected");
  });

  it("control: a tie BELOW the top refuses nothing — the clear winner is hired", async () => {
    stubRelay([
      { id: "bob", cost: 2 },
      { id: "carol", cost: 2 },
      { id: "dave", cost: 2 },
    ]);
    const { runtime } = await runtimeWith({
      carol: {
        trust_level: AgentTrustLevel.Trusted,
        interaction_count: 20,
        successful_tasks: 20,
        failed_tasks: 0,
      },
    });
    const r = await granted(runtime, { dryRun: true });
    expect(r).toEqual({ ok: true, workerMotebitId: "carol" });
  });

  it("a $2 cold tie (including an all-zero id) ⇒ worker_selection_required; no transcript", async () => {
    stubRelay([
      { id: "00000000-0000-0000-0000-000000000000", cost: 2 },
      { id: "bob", cost: 2 },
    ]);
    const { runtime, built } = await runtimeWith();
    const r = await granted(runtime, { dryRun: true });
    expect(r).toEqual({ ok: false, code: "worker_selection_required" });
    expect(runtime.getRecentRoutingTranscripts()).toHaveLength(0);
    const live = await granted(runtime, { dryRun: false });
    expect(live).toEqual({ ok: false, code: "worker_selection_required" });
    expect(built).toHaveLength(0);
    expect(runtime.getRecentRoutingTranscripts()).toHaveLength(0);
  });

  it("a 5/0 historied tie ⇒ worker_selection_required", async () => {
    stubRelay([
      { id: "bob", cost: 2 },
      { id: "carol", cost: 2 },
    ]);
    const history = {
      trust_level: AgentTrustLevel.Verified,
      interaction_count: 5,
      successful_tasks: 5,
      failed_tasks: 0,
    };
    const { runtime } = await runtimeWith({ bob: history, carol: history });
    const r = await granted(runtime, { dryRun: true });
    expect(r).toEqual({ ok: false, code: "worker_selection_required" });
  });

  it("prices are quantised before the tie check: 1.9999999 vs 2 is a tie ⇒ refused", async () => {
    stubRelay([
      { id: "bob", cost: 1.9999999 },
      { id: "carol", cost: 2 },
    ]);
    const { runtime } = await runtimeWith();
    const r = await granted(runtime, { dryRun: true });
    expect(r).toEqual({ ok: false, code: "worker_selection_required" });
  });

  it("control: a $0.01 tie at a seeded door is explored and hired (no exact tie)", async () => {
    stubRelay([
      { id: "bob", cost: 0.01 },
      { id: "carol", cost: 0.01 },
    ]);
    const { runtime } = await runtimeWith();
    const r = await granted(runtime, { dryRun: true });
    expect(r.ok).toBe(true);
    expect(["bob", "carol"]).toContain(r.workerMotebitId);
    // The quote keeps its transcript (D6).
    expect(runtime.getRecentRoutingTranscripts()).toHaveLength(1);
  });

  it("control: a proven incumbent at $2 is hired over a cold worker", async () => {
    stubRelay([
      { id: "bob", cost: 2 },
      { id: "carol", cost: 2 },
    ]);
    const { runtime } = await runtimeWith({
      carol: {
        trust_level: AgentTrustLevel.Trusted,
        interaction_count: 20,
        successful_tasks: 20,
        failed_tasks: 0,
      },
    });
    const r = await granted(runtime, { dryRun: true });
    expect(r).toEqual({ ok: true, workerMotebitId: "carol" });
  });

  it("control: an all-free tie is not refused by the selector (no money on it)", async () => {
    stubRelay([
      { id: "bob", cost: 0 },
      { id: "carol", cost: 0 },
    ]);
    const { runtime } = await runtimeWith();
    const r = await granted(runtime, { dryRun: true });
    // The free winner is `no_routing` (nothing to pay P2P), never a refusal.
    expect(r).toEqual({ ok: false, code: "no_routing" });
  });
});
