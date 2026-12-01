/**
 * ACTIVATION conformance for #357, at the seam where #357 actually lived.
 *
 * docs/doctrine/composition-preserves-enforcement.md Inc 2. The Inc 1 severing
 * test (packages/runtime, execute-granted-delegation.test.ts) proved the
 * RUNTIME goes dormant without signing keys — but it constructs MotebitRuntime
 * directly, one level BELOW the composition root that caused #357:
 * `defaultCreateMoneyRuntime` never passed `signingKeys`, so every deployed
 * molecule's producer was dormant while every runtime-level test stayed green.
 * A test that does not invoke the real builder would stay green if the builder
 * dropped the keys again.
 *
 * So THIS test drives the REAL production builder: `defaultCreateMoneyRuntime`
 * with a real keypair identity, the real self-grant path (`selfIssueGrant` +
 * `mintTick` — the exact artifacts a deployed Clerk mints), and a real ranked
 * paid hire through `executeGrantedDelegation`. The positive assertion binds
 * the minted transcript to the BUILDER's key wiring: `delegator_public_key`
 * must equal the identity hex the builder received. If the builder ever stops
 * threading `signingKeys` (the #357 regression), the producer is dormant and
 * this test goes red — proven by perturbation (removing the builder's
 * signingKeys line makes this fail; see the PR record).
 *
 * Layering note (honest scope): the payment leg runs the REAL sovereign rail
 * the builder constructs, which fails against the stubbed RPC — that is fine
 * and deliberate, because the transcript mints at worker SELECTION, before
 * broadcast (reveals-never-authorizes: minting failure never fails the hire,
 * and hire failure never un-mints the record). The result-seam egress
 * (`execResult.routingTranscript`) is pinned at the runtime layer by the Inc 1
 * happy-path test; this file pins the composition root. Together they cover
 * the chain that #357 + #358 broke.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  generateKeypair,
  bytesToHex,
  verifyRoutingTranscript,
  signDelegationRevocation,
  signStandingDelegation,
} from "@motebit/crypto";
import { createInMemoryStorage } from "@motebit/runtime";
import { InMemoryToolRegistry } from "@motebit/tools";
import { SolanaWalletRail, USDC_MINT_DEVNET } from "@motebit/wallet-solana";
import type { SolanaRpcAdapter } from "@motebit/wallet-solana";
import type { BootstrapAndEmitIdentityResult } from "@motebit/mcp-server";
import type { MoleculeConfig } from "../index.js";
import {
  defaultCreateMoneyRuntime,
  selfIssueGrant,
  mintTick,
  MOLECULE_SPENDABLE_MINTS,
} from "../index.js";
import { RiskLevel } from "@motebit/sdk";

/** Structural view of the fields this test asserts (the full type lives in
 * `@motebit/protocol`, not a declared dep of this package). */
type MintedTranscript = {
  delegator_motebit_id: string;
  delegator_public_key: string;
  seed: string;
  capability: string;
  winner_motebit_id: string;
  candidates: ReadonlyArray<unknown>;
};

const RELAY_URL = "https://mock-relay.test";
const SOLANA_RPC = "https://mock-solana-rpc.test";

async function realIdentity(): Promise<BootstrapAndEmitIdentityResult> {
  const kp = await generateKeypair();
  return {
    motebitId: "mot_activation_357",
    deviceId: "dev_activation",
    publicKeyHex: bytesToHex(kp.publicKey),
    publicKey: kp.publicKey,
    privateKey: kp.privateKey,
    identityContent: "# motebit.md\n",
    identityPath: "/data/motebit.md",
    isFirstLaunch: true,
  };
}

function moneyConfig(): MoleculeConfig {
  return {
    dataDir: "/tmp/motebit-activation-test",
    dbPath: "/tmp/motebit-activation-test/test.db",
    port: 9999,
    serviceName: "motebit-activation-test",
    displayName: "Activation Test",
    serviceDescription: "Composition-root activation conformance",
    capabilities: ["research"],
    syncUrl: RELAY_URL,
    moneyExecution: {
      solanaRpcUrl: SOLANA_RPC,
      // Devnet mint: these tests expect LIVE spends to reach the rail, and a
      // molecule's rail signs only for MOLECULE_SPENDABLE_MINTS (the mainnet
      // default is refused before discovery — money-refused.test.ts).
      usdcMint: USDC_MINT_DEVNET,
      relayPublicKeyHex: SIGNING_PINNED_HEX,
      spendCeiling: { schema: "motebit.spend-ceiling.v1", lifetime_limit_micro: 1_000_000 },
    },
  };
}

/**
 * The pinned relay's key and its SIGNED discovery metadata. A paid hire reads
 * the relay's fee rate from `/.well-known/motebit.json` signed by the pinned
 * key (spec/discovery-v1.md §3), so the fake relay serves it. Ed25519 is
 * deterministic: these literals come from the fixed seed
 * `new Uint8Array(32).fill(7)` (the fixture in
 * packages/runtime/src/__tests__/helpers/signed-relay-metadata.ts). No
 * `fee_rate` ⇒ the 0.05 reference default.
 */
const SIGNING_PINNED_HEX = "ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c";
const SIGNED_RELAY_METADATA = {
  protocol_version: "1.0",
  relay_id: "test-relay",
  public_key: SIGNING_PINNED_HEX,
  endpoint_url: "https://relay.test",
  suite: "motebit-jcs-ed25519-hex-v1",
  signature:
    "caee9335accca4025e16e85777179db08dc77034b8de0ef024763a7d4905aaecd371829876064a228b9ad2c040fdbffaf648c373cec948fecef981b83591570e",
};

/** Typed URL extraction from a fetch-mock call arg (no default stringify). */
function reqUrl(input: string | URL | Request): string {
  return typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** The registered settlement address the stubbed relay holds per worker (= the discovered one). */
const REGISTERED_ADDRESS: Record<string, string> = {
  "worker-a": "WorkerAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "worker-b": "WorkerBbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
};

/**
 * The current relay's `/p2p-eligibility` answer: cold-start pairs are eligible
 * only with the ack, and the worker's REGISTERED settlement address is
 * confirmed (the payer refuses a pre-flight that confirms none).
 */
function eligibilityResponse(url: string): Response {
  const workerId = /\/agents\/([^/]+)\/p2p-eligibility/.exec(url)?.[1] ?? "";
  return jsonResponse({
    allowed: url.includes("acknowledge_no_history_risk=true"),
    settlement_address: REGISTERED_ADDRESS[decodeURIComponent(workerId)],
  });
}

/** Two rankable local workers so the selector runs a REAL ranked pass. */
function stubRelayAndRpcFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/.well-known/motebit.json")) return jsonResponse(SIGNED_RELAY_METADATA);
      if (url.startsWith(SOLANA_RPC)) {
        // The REAL sovereign rail the builder constructed would reach here on
        // a payment leg; the dry-run quote below never pays, so it is never
        // asked.
        return new Response("rpc unavailable (test)", { status: 503 });
      }
      if (url.includes("/api/v1/agents/discover"))
        return jsonResponse({
          agents: [
            {
              motebit_id: "worker-a",
              settlement_address: "WorkerAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              settlement_modes: "p2p",
              pricing: [{ capability: "research", unit_cost: 0.05 }],
            },
            {
              motebit_id: "worker-b",
              settlement_address: "WorkerBbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
              settlement_modes: "p2p",
              pricing: [{ capability: "research", unit_cost: 0.05 }],
            },
          ],
        });
      if (url.includes("/p2p-eligibility")) return eligibilityResponse(url);
      if (url.includes("/listing"))
        return jsonResponse({ pricing: [{ capability: "research", unit_cost: 0.05 }] });
      if (url.endsWith("/task")) return jsonResponse({ task_id: "t1" }, 201);
      return new Response("not found", { status: 404 });
    }),
  );
}

type ActivationRuntime = {
  executeGrantedDelegation: (params: {
    capability: string;
    prompt: string;
    delegation: { token: unknown; grant: unknown; revocations?: unknown[] };
    dryRun: boolean;
  }) => Promise<{ ok: boolean; code?: string }>;
  getRecentRoutingTranscripts: () => ReadonlyArray<MintedTranscript>;
  stop?: () => void;
};

describe("defaultCreateMoneyRuntime — transcript producer ACTIVE at the composition root (#357)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("a ranked paid quote through the REAL builder mints a transcript signed by the BUILDER-wired identity keys", async () => {
    const identity = await realIdentity();
    const cfg = moneyConfig();

    // The REAL production builder — the exact function deployed molecules use.
    // No signingKeys are passed by this test; if they reach the runtime, the
    // builder threaded them (the #357 wiring under test). policyOverrides
    // mirror what `runMolecule` ALWAYS feeds (DEFAULT_POLICY_OVERRIDES — both
    // bands at R3; the builder itself raises denyAbove to R4): passing {} here
    // would exercise a config production never runs (legacy two-state → R4
    // denied `missing_scope` before selection — this test found that the hard
    // way).
    const runtime = defaultCreateMoneyRuntime(
      identity,
      createInMemoryStorage(),
      new InMemoryToolRegistry(),
      { requireApprovalAbove: RiskLevel.R3_EXECUTE, denyAbove: RiskLevel.R3_EXECUTE },
      cfg,
      undefined as never, // grantSpendStore ⇒ in-memory fallback
    ) as unknown as ActivationRuntime;

    // The REAL production grant path — what a deployed Clerk self-issues.
    const grant = await selfIssueGrant(identity, cfg.moneyExecution!);
    const token = await mintTick(grant, identity);

    stubRelayAndRpcFetch();
    // A transcript is minted only for a committed payment, or for a
    // successful dry-run quote (docs/doctrine/routing-decision-transcript.md,
    // the signing rule): the quote is the hire's routing decision, signed by
    // the same keys a live hire's would be — and it moves no money.
    const exec = await runtime.executeGrantedDelegation({
      capability: "research",
      prompt: "activation probe",
      delegation: { token, grant },
      dryRun: true,
    });
    runtime.stop?.();
    expect(exec.ok).toBe(true);

    // ACTIVATION: the producer minted for the quote's ranked selection.
    // Absent builder key wiring (#357 reintroduced) this array is empty and
    // the test goes red.
    const transcripts = runtime.getRecentRoutingTranscripts();
    expect(transcripts).toHaveLength(1);
    const t = transcripts[0]!;

    // Bind the artifact to the COMPOSITION ROOT: signed by exactly the
    // identity keys the builder received — not merely "some transcript".
    expect(t.delegator_motebit_id).toBe(identity.motebitId);
    expect(t.delegator_public_key).toBe(identity.publicKeyHex);
    // Seed provenance: the signed tick this test minted through the real path.
    expect(t.seed).toBe((token as { signature: string }).signature);
    expect(t.capability).toBe("research");
    expect(["worker-a", "worker-b"]).toContain(t.winner_motebit_id);
    expect(t.candidates).toHaveLength(2);

    // Rung 1 — the builder-wired keys produced a VERIFIABLE signature.
    expect(
      await verifyRoutingTranscript(t as unknown as Parameters<typeof verifyRoutingTranscript>[0]),
    ).toEqual({ valid: true });
  });
});

/**
 * The policy→action link's composition-root NEGATIVES
 * (docs/doctrine/composition-preserves-enforcement.md — pipeline-link
 * ladder). The fail-closed proofs for money-without-authority all lived one
 * layer below (`execute-granted-delegation.test.ts` constructs
 * MotebitRuntime directly), so a drift in the REAL builder's policy wiring
 * would leave every one of them green. These drive the same refusals through
 * `defaultCreateMoneyRuntime` — the exact function deployed molecules use.
 *
 * Rung honesty: this is the composition-root rung, in-process. The deployed
 * consumer (services/clerk via runMolecule's spend handle) has no
 * booted-artifact rung yet; that rung is the link's remaining step.
 *
 * Discriminating power (severing run, recorded in the PR): the revocation
 * list reaches `verifyGrantForTurn` only through the caller-threaded
 * `params.delegation.revocations ?? []` — a threading with a fail-open
 * default that NO static needle covers (`check-money-authority` pins the
 * verify call, the null-check, and the scope fence, but not revocation
 * threading). Severing it (`?? []` → `[]`) turns the revoked-grant test red
 * while `check-money-authority` stays green — the needle-invisible class.
 */
describe("defaultCreateMoneyRuntime — money-without-authority fails CLOSED at the composition root", () => {
  it("a REVOKED self-grant is refused (requires_verified_grant), no selection, no broadcast", async () => {
    const identity = await realIdentity();
    const cfg = moneyConfig();
    const runtime = defaultCreateMoneyRuntime(
      identity,
      createInMemoryStorage(),
      new InMemoryToolRegistry(),
      { requireApprovalAbove: RiskLevel.R3_EXECUTE, denyAbove: RiskLevel.R3_EXECUTE },
      cfg,
      undefined as never,
    ) as unknown as ActivationRuntime;

    const grant = await selfIssueGrant(identity, cfg.moneyExecution!);
    const token = await mintTick(grant, identity);
    const g = grant as unknown as {
      grant_id: string;
      delegator_id: string;
      delegator_public_key: string;
    };
    const revocation = await signDelegationRevocation(
      {
        grant_id: g.grant_id,
        delegator_id: g.delegator_id,
        delegator_public_key: g.delegator_public_key,
        revoked_at: Date.now(),
      },
      identity.privateKey,
    );

    stubRelayAndRpcFetch();
    const exec = await runtime.executeGrantedDelegation({
      capability: "research",
      prompt: "activation probe (revoked)",
      delegation: { token, grant, revocations: [revocation] },
      dryRun: false,
    });
    runtime.stop?.();

    expect(exec).toEqual({ ok: false, code: "requires_verified_grant" });
    // Refusal happened BEFORE selection: no transcript minted, and the real
    // rail was never reached (no RPC call on the stubbed fetch).
    expect(runtime.getRecentRoutingTranscripts()).toHaveLength(0);
    const fetchMock = globalThis.fetch as unknown as {
      mock: { calls: [string | URL | Request][] };
    };
    const rpcCalls = fetchMock.mock.calls.filter(([input]) => reqUrl(input).startsWith(SOLANA_RPC));
    expect(rpcCalls).toHaveLength(0);
  });

  it("an OUT-OF-SCOPE grant is refused (missing_scope), no selection, no broadcast", async () => {
    const identity = await realIdentity();
    const cfg = moneyConfig();
    const runtime = defaultCreateMoneyRuntime(
      identity,
      createInMemoryStorage(),
      new InMemoryToolRegistry(),
      { requireApprovalAbove: RiskLevel.R3_EXECUTE, denyAbove: RiskLevel.R3_EXECUTE },
      cfg,
      undefined as never,
    ) as unknown as ActivationRuntime;

    // Same REAL signing path as selfIssueGrant, wrong SIGNED scope — the
    // grant authorizes a different tool than the spend handle invokes.
    const now = Date.now();
    const grant = await signStandingDelegation(
      {
        grant_id: `clerk-self-grant:${identity.motebitId}`,
        delegator_id: identity.motebitId,
        delegator_public_key: identity.publicKeyHex,
        delegate_id: identity.motebitId,
        delegate_public_key: identity.publicKeyHex,
        scope: "pay_invoice",
        subject: "market:self-funded-delegation",
        cadence_ms: 0,
        issued_at: now,
        not_before: null,
        expires_at: now + 90 * 24 * 60 * 60 * 1000,
        max_token_ttl_ms: 60 * 60 * 1000, // ≥ the tick's real TICK_TTL_MS (1h)
        spend_ceiling: cfg.moneyExecution!.spendCeiling,
      },
      identity.privateKey,
    );
    const token = await mintTick(grant, identity);

    stubRelayAndRpcFetch();
    const exec = await runtime.executeGrantedDelegation({
      capability: "research",
      prompt: "activation probe (out of scope)",
      delegation: { token, grant },
      dryRun: false,
    });
    runtime.stop?.();

    expect(exec).toEqual({ ok: false, code: "missing_scope" });
    expect(runtime.getRecentRoutingTranscripts()).toHaveLength(0);
    const fetchMock = globalThis.fetch as unknown as {
      mock: { calls: [string | URL | Request][] };
    };
    const rpcCalls = fetchMock.mock.calls.filter(([input]) => reqUrl(input).startsWith(SOLANA_RPC));
    expect(rpcCalls).toHaveLength(0);
  });

  it("a TAMPERED grant (ceiling raised after signing) is refused (requires_verified_grant)", async () => {
    const identity = await realIdentity();
    const cfg = moneyConfig();
    const runtime = defaultCreateMoneyRuntime(
      identity,
      createInMemoryStorage(),
      new InMemoryToolRegistry(),
      { requireApprovalAbove: RiskLevel.R3_EXECUTE, denyAbove: RiskLevel.R3_EXECUTE },
      cfg,
      undefined as never,
    ) as unknown as ActivationRuntime;

    const grant = await selfIssueGrant(identity, cfg.moneyExecution!);
    const token = await mintTick(grant, identity);
    const tampered = {
      ...(grant as unknown as Record<string, unknown>),
      spend_ceiling: { schema: "motebit.spend-ceiling.v1", lifetime_limit_micro: 1_000_000_000 },
    };

    stubRelayAndRpcFetch();
    const exec = await runtime.executeGrantedDelegation({
      capability: "research",
      prompt: "activation probe (tampered)",
      delegation: { token, grant: tampered },
      dryRun: false,
    });
    runtime.stop?.();

    expect(exec).toEqual({ ok: false, code: "requires_verified_grant" });
    expect(runtime.getRecentRoutingTranscripts()).toHaveLength(0);
  });

  // ─────────────────────────────────────────────────────────────────────
  // policy→action gates the sovereign WALLET at the composition root.
  //
  // The negatives above fail closed BEFORE selection (no transcript). This
  // pair reaches SELECTION and asserts the injected rail's payment leg
  // (`sendUsdcBatch` — the real outbound spend) fires ONLY under authority:
  // the R4 gate is the sole thing standing between an unauthorized grant and a
  // real money movement. It exercises the `walletOverride` seam on
  // `defaultCreateMoneyRuntime` — the adapter-pattern injection that unblocks
  // the runtime→relay bridge (docs/doctrine/composition-preserves-enforcement.md):
  // a fake `SolanaRpcAdapter` lets the REAL composition root drive its real
  // payment path with no live Solana RPC. The /task POST is stubbed to a
  // definitive 400 refusal so the hire returns immediately after the payment
  // leg — `executeGrantedDelegation` exposes no receipt-poll timeout, and the
  // payment leg (not the poll) is the assertion. Never a 5xx here: since #885 a
  // transient submit failure is retried with the same proof on the REAL
  // 1s/3s/9s backoff, so a 500 made this test sleep 13 s of wall clock and
  // time out under load (#1147). A 400 is not retried (`isRetryableSubmitStatus`).
  // ─────────────────────────────────────────────────────────────────────

  const FAKE_SIG =
    "4vERYvaLiDsLaNaTransaCtiNSignaTuReHashThatis88charsLng1234567891abcDEFghijk1234";

  function fakeRail(): { rail: SolanaWalletRail; sent: () => number } {
    let calls = 0;
    const adapter = {
      ownAddress: "FaKeSo1anaAddr1111111111111111111111111111",
      usdcMint: USDC_MINT_DEVNET, // a live send is expected: the allowed mint
      getUsdcBalance: async () => 100_000_000n,
      getSolBalance: async () => 10_000_000n,
      sendUsdc: async () => ({ ok: true, signature: FAKE_SIG, slot: 1, confirmed: true }),
      sendUsdcBatch: async (legs: readonly unknown[]) => {
        calls++;
        return legs.map(() => ({ ok: true, signature: FAKE_SIG, slot: 1, confirmed: true }));
      },
      getTransaction: async () => ({ status: "not_found" }),
      isReachable: async () => true,
    } as unknown as SolanaRpcAdapter;
    return {
      rail: new SolanaWalletRail(adapter, { spendableMints: MOLECULE_SPENDABLE_MINTS }),
      sent: () => calls,
    };
  }

  function stubToPaymentLeg(): void {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = reqUrl(input);
        if (url.endsWith("/.well-known/motebit.json")) return jsonResponse(SIGNED_RELAY_METADATA);
        if (url.includes("/api/v1/agents/discover"))
          return jsonResponse({
            agents: [
              {
                motebit_id: "worker-a",
                settlement_address: "WorkerAaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                settlement_modes: "p2p",
                pricing: [{ capability: "research", unit_cost: 0.05 }],
              },
              {
                motebit_id: "worker-b",
                settlement_address: "WorkerBbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                settlement_modes: "p2p",
                pricing: [{ capability: "research", unit_cost: 0.05 }],
              },
            ],
          });
        if (url.includes("/p2p-eligibility")) return eligibilityResponse(url);
        if (url.includes("/listing"))
          return jsonResponse({ pricing: [{ capability: "research", unit_cost: 0.05 }] });
        // Fail the submission fast and definitively (no #885 retry) — the
        // payment leg has already run by here.
        if (url.endsWith("/task"))
          return jsonResponse({ code: "malformed_request", error: "submit refused (test)" }, 400);
        return new Response("not found", { status: 404 });
      }),
    );
  }

  it("R4 gates the sovereign WALLET at the composition root: an authorized hire fires the injected payment leg", async () => {
    const identity = await realIdentity();
    const cfg = moneyConfig();
    const { rail, sent } = fakeRail();
    const runtime = defaultCreateMoneyRuntime(
      identity,
      createInMemoryStorage(),
      new InMemoryToolRegistry(),
      { requireApprovalAbove: RiskLevel.R3_EXECUTE, denyAbove: RiskLevel.R3_EXECUTE },
      cfg,
      undefined as never,
      rail, // the walletOverride seam
    ) as unknown as ActivationRuntime;
    const grant = await selfIssueGrant(identity, cfg.moneyExecution!);
    const token = await mintTick(grant, identity);
    stubToPaymentLeg();
    const exec = await runtime.executeGrantedDelegation({
      capability: "research",
      prompt: "authorized",
      delegation: { token, grant },
      dryRun: false,
    });
    runtime.stop?.();
    // The injected rail flowed through the REAL builder to the payment path,
    // and the authorized grant let it fire — a real outbound spend attempt.
    expect(sent()).toBeGreaterThanOrEqual(1);
    // ...and the refused submission ended on the first answer (no backoff).
    expect(exec).toMatchObject({ ok: false });
  });

  it("R4 gates the sovereign WALLET at the composition root: an out-of-scope hire never fires the payment leg", async () => {
    const identity = await realIdentity();
    const cfg = moneyConfig();
    const { rail, sent } = fakeRail();
    const runtime = defaultCreateMoneyRuntime(
      identity,
      createInMemoryStorage(),
      new InMemoryToolRegistry(),
      { requireApprovalAbove: RiskLevel.R3_EXECUTE, denyAbove: RiskLevel.R3_EXECUTE },
      cfg,
      undefined as never,
      rail,
    ) as unknown as ActivationRuntime;
    const now = Date.now();
    const grant = await signStandingDelegation(
      {
        grant_id: `clerk-self-grant:${identity.motebitId}`,
        delegator_id: identity.motebitId,
        delegator_public_key: identity.publicKeyHex,
        delegate_id: identity.motebitId,
        delegate_public_key: identity.publicKeyHex,
        scope: "pay_invoice", // wrong SIGNED scope for a `research` hire
        subject: "market:self-funded-delegation",
        cadence_ms: 0,
        issued_at: now,
        not_before: null,
        expires_at: now + 90 * 24 * 60 * 60 * 1000,
        max_token_ttl_ms: 60 * 60 * 1000,
        spend_ceiling: cfg.moneyExecution!.spendCeiling,
      },
      identity.privateKey,
    );
    const token = await mintTick(grant, identity);
    stubToPaymentLeg();
    const exec = await runtime.executeGrantedDelegation({
      capability: "research",
      prompt: "out of scope",
      delegation: { token, grant },
      dryRun: false,
    });
    runtime.stop?.();
    expect(exec).toEqual({ ok: false, code: "missing_scope" });
    // The gate fail-closed BEFORE selection — the injected wallet never moved.
    expect(sent()).toBe(0);
  });
});
