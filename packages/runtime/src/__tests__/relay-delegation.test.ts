/**
 * classifyRelayError — relay error envelope → closed DelegationErrorCode.
 *
 * Focused on the Arc 3.5 boundary: a paid cross-agent delegation rejected by the
 * P2P-by-default gate returns 402 with `code: "TASK_P2P_PROOF_REQUIRED"`, and the
 * client must report `payment_proof_required` (honest: "this path settles P2P"),
 * NOT `insufficient_balance` (misleading: implies a funding shortfall). The
 * gate-code branch sits before the generic 402 branch; this locks that order.
 */
import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from "vitest";
import {
  bytesToHex,
  canonicalJson,
  deriveSovereignMotebitId,
  getPublicKeyBySuite,
  signBySuite,
} from "@motebit/crypto";
import type { P2pPaymentProof, SovereignP2pPaymentRequest } from "@motebit/protocol";
import {
  base58Encode,
  computeP2pFeeMicro,
  computeFederatedFeeSplit,
  toMicro,
  PLATFORM_FEE_RATE,
} from "@motebit/protocol";
import {
  classifyRelayError,
  submitP2pDelegation,
  resolveAndSubmitP2pDelegation,
  selectAndRunDelegation,
} from "../relay-delegation.js";
import { PaidIntentLedger, SESSION_SUSPEND_THRESHOLD } from "../paid-intent-ledger.js";

const envelope = (code: string, error = "rejected") => JSON.stringify({ code, error });

describe("classifyRelayError — Arc 3.5 402 disambiguation", () => {
  it("maps 402 TASK_P2P_PROOF_REQUIRED → payment_proof_required (not insufficient_balance)", () => {
    const result = classifyRelayError(402, envelope("TASK_P2P_PROOF_REQUIRED"));
    expect(result.code).toBe("payment_proof_required");
    expect(result.status).toBe(402);
  });

  it("maps 402 INSUFFICIENT_FUNDS → insufficient_balance", () => {
    expect(classifyRelayError(402, envelope("INSUFFICIENT_FUNDS")).code).toBe(
      "insufficient_balance",
    );
  });

  it("maps a bare 402 (no code) → insufficient_balance", () => {
    expect(classifyRelayError(402, "Payment Required").code).toBe("insufficient_balance");
  });

  it("preserves the relay's error message for the gate code", () => {
    const result = classifyRelayError(402, envelope("TASK_P2P_PROOF_REQUIRED", "needs a proof"));
    expect(result.message).toBe("needs a proof");
  });
});

// ── submitP2pDelegation — the paid pinned-worker P2P transport core ──────

const PROOF: P2pPaymentProof = {
  tx_hash: "tx-abc",
  chain: "solana",
  network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
  to_address: "Worker1111111111111111111111111111111111111",
  amount_micro: 500_000,
  fee_to_address: "Treasury11111111111111111111111111111111111",
  fee_amount_micro: 26_316,
};

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
    headers: { get: (k: string) => headers[k] ?? null },
  } as unknown as Response;
}

function baseParams() {
  return {
    motebitId: "alice",
    syncUrl: "https://relay.test",
    authToken: vi.fn(async (aud?: string) => `tok-${aud}`),
    prompt: "summarize this",
    targetWorkerId: "bob",
    paymentProof: PROOF,
    logger: { warn: vi.fn() },
  };
}

describe("submitP2pDelegation", () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("submits a pinned p2p body (target_agent + settlement_mode + proof) keyed on the tx_hash", async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { task_id: "task-1" }));
    // A pre-aborted signal makes the poll return immediately — we only assert
    // the submit shape here, not the (timer-bound) poll.
    const controller = new AbortController();
    controller.abort();

    const result = await submitP2pDelegation({ ...baseParams(), signal: controller.signal });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://relay.test/agent/alice/task");
    expect(init.method).toBe("POST");
    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body.target_agent).toBe("bob");
    expect(body.settlement_mode).toBe("p2p");
    expect(body.submitted_by).toBe("alice");
    // Wire key MUST be `payment_proof` — the key the relay's task handler reads
    // (tasks.ts). A prior version sent `p2p_payment_proof` (the relay's internal
    // field name), so the relay saw no proof and 402'd every paid delegation.
    expect((body.payment_proof as P2pPaymentProof).tx_hash).toBe("tx-abc");
    // Idempotency keyed on the onchain tx so a re-submit dedupes, never re-pays.
    expect((init.headers as Record<string, string>)["Idempotency-Key"]).toBe("tx-abc");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("timeout");
  });

  // #885: the proof is an ALREADY-PAID payment, so a submission failure is
  // never a plain failure — it is `payment_not_admitted`, carrying the money
  // and the relay's own answer (`submitError`).
  const noWait = { submitRetry: { sleep: vi.fn(async () => {}) } };

  it("a relay proof rejection (400) → payment_not_admitted (submitError malformed_request), not retried, never polls", async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(400, { code: "TASK_P2P_FEE_AMOUNT_MISMATCH", error: "fee mismatch" }),
    );
    const result = await submitP2pDelegation({ ...baseParams(), ...noWait });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("payment_not_admitted");
      expect(result.error.status).toBe(400);
      expect(result.error.submitError).toMatchObject({ code: "malformed_request", status: 400 });
      expect(result.error.settledPayment).toEqual({
        txHash: "tx-abc",
        paidMicro: 500_000,
        feeMicro: 26_316,
        taskId: "p2p-payment:tx-abc",
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("token minting failing on every attempt → payment_not_admitted (submitError auth_expired), no submit sent", async () => {
    const result = await submitP2pDelegation({
      ...baseParams(),
      ...noWait,
      authToken: vi.fn(async () => {
        throw new Error("no keys");
      }),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("payment_not_admitted");
      expect(result.error.submitError?.code).toBe("auth_expired");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("the submit fetch rejecting on every attempt → payment_admission_unconfirmed (it may have been admitted unseen)", async () => {
    fetchMock.mockRejectedValue(new Error("ECONNREFUSED"));
    const result = await submitP2pDelegation({ ...baseParams(), ...noWait });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("payment_admission_unconfirmed");
      expect(result.error.submitError?.code).toBe("network_unreachable");
    }
    // One attempt plus the three default retries — every one the SAME proof.
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("returns the verified receipt on a successful submit + poll", async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { task_id: "task-2" }))
      .mockResolvedValueOnce(
        jsonResponse(200, { task: { status: "completed" }, receipt: { result_hash: "rh" } }),
      );

    const promise = submitP2pDelegation(baseParams());
    // Flush microtasks (auth + submit) and fire the first poll interval.
    await vi.advanceTimersByTimeAsync(2100);
    const result = await promise;

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.taskId).toBe("task-2");
      expect(result.receipt).toMatchObject({ result_hash: "rh" });
      // The onchain settlement fact is attached from the submitted proof so the
      // caller (and the AI loop) can report payment truthfully. paidMicro =
      // worker net; feeMicro = the single-op fee leg; txHash = the proof's tx.
      expect(result.settlement).toEqual({
        mode: "p2p",
        txHash: "tx-abc",
        paidMicro: 500_000,
        feeMicro: 26_316,
      });
    }
  });

  it("re-mints the task:query token on every poll attempt so long tasks outlive the token TTL (#424)", async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { task_id: "task-ttl" })) // submit
      .mockResolvedValueOnce(jsonResponse(200, { task: { status: "running" }, receipt: null }))
      // A stale-token-style failure mid-poll: warned and retried, and the NEXT
      // attempt carries a freshly minted token — the #424 recovery.
      .mockResolvedValueOnce(jsonResponse(401, { code: "AUTH_TOKEN_EXPIRED" }))
      .mockResolvedValueOnce(
        jsonResponse(200, { task: { status: "completed" }, receipt: { result_hash: "rh" } }),
      );

    const params = baseParams();
    const promise = submitP2pDelegation(params);
    await vi.advanceTimersByTimeAsync(2100); // poll 1 (running)
    await vi.advanceTimersByTimeAsync(2100); // poll 2 (401 — retried)
    await vi.advanceTimersByTimeAsync(2100); // poll 3 (receipt)
    const result = await promise;

    expect(result.ok).toBe(true);
    const auds = params.authToken.mock.calls.map((c) => c[0]);
    // One submit mint, then one FRESH task:query mint per poll attempt —
    // never a pre-minted token reused across the task's lifetime.
    expect(auds.filter((a) => a === "task:submit")).toHaveLength(1);
    expect(auds.filter((a) => a === "task:query")).toHaveLength(3);
  });

  it("sums both fee legs into settlement.feeMicro for a federated 3-leg proof", async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(jsonResponse(200, { task_id: "task-fed" }))
      .mockResolvedValueOnce(
        jsonResponse(200, { task: { status: "completed" }, receipt: { result_hash: "rh" } }),
      );

    // Federated proof carries the executor-relay (B) fee leg; settlement.feeMicro
    // must be origin + executor fee, not just the origin leg.
    const federatedProof: P2pPaymentProof = {
      ...PROOF,
      tx_hash: "tx-fed",
      b_fee_to_address: "BTreasury1111111111111111111111111111111111",
      b_fee_amount_micro: 25_000,
    };
    const promise = submitP2pDelegation({ ...baseParams(), paymentProof: federatedProof });
    await vi.advanceTimersByTimeAsync(2100);
    const result = await promise;

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.settlement).toEqual({
        mode: "p2p",
        txHash: "tx-fed",
        paidMicro: 500_000,
        feeMicro: 26_316 + 25_000,
      });
    }
  });
});

// ── resolveAndSubmitP2pDelegation — discover → price → pay → submit ───────

// Real Ed25519 keys (fixed seeds): the client reads the fee rate from relay
// metadata SIGNED by the pinned key (and, federated, by the peer key the
// pinned origin vouches for), so both relays must be able to sign.
const METADATA_SUITE = "motebit-jcs-ed25519-hex-v1" as const;
const PINNED_PRIV = new Uint8Array(32).fill(7);
const PINNED_BYTES = await getPublicKeyBySuite(PINNED_PRIV, METADATA_SUITE);
const PINNED_HEX = bytesToHex(PINNED_BYTES);
const EXPECTED_TREASURY = base58Encode(PINNED_BYTES);
const PEER_RELAY_ID = "peer-relay";
const PEER_URL = "https://peer.test";
const PEER_PRIV = new Uint8Array(32).fill(9);
const PEER_KEY_BYTES = await getPublicKeyBySuite(PEER_PRIV, METADATA_SUITE);
const PEER_KEY_HEX = bytesToHex(PEER_KEY_BYTES);

/**
 * Drive a fake-timer test to completion. Verifying the relay's signed
 * metadata awaits real (non-timer) async crypto, which a single
 * `advanceTimersByTimeAsync` does not wait for — so alternate a REAL event-loop
 * turn with a fake-clock advance until the promise settles.
 */
const realSetTimeout = globalThis.setTimeout;
async function settleWithFakeTimers<T>(promise: Promise<T>): Promise<T> {
  let settled = false;
  void promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  // Unbounded by iterations (the test timeout bounds it), so a loaded
  // machine where the crypto takes many event-loop turns still settles.
  while (!settled) {
    await new Promise((r) => realSetTimeout(r, 2));
    await vi.advanceTimersByTimeAsync(500);
  }
  return promise;
}

/** Signed RelayMetadata (discovery-v1 §3). No `fee_rate` ⇒ the 0.05 default. */
async function signedRelayMetadata(
  privateKey: Uint8Array,
  publicKeyHex: string,
  relayId: string,
  endpoint: string,
  peers: Array<{ relay_id: string; endpoint_url: string }> = [],
) {
  const body = {
    protocol_version: "1.0",
    relay_id: relayId,
    public_key: publicKeyHex,
    endpoint_url: endpoint,
    federation_peers: peers,
    suite: METADATA_SUITE,
  };
  const sig = await signBySuite(
    METADATA_SUITE,
    new TextEncoder().encode(canonicalJson(body)),
    privateKey,
  );
  return { ...body, signature: bytesToHex(sig) };
}
const ORIGIN_METADATA = await signedRelayMetadata(
  PINNED_PRIV,
  PINNED_HEX,
  "origin-relay",
  "https://relay.test",
  [{ relay_id: PEER_RELAY_ID, endpoint_url: PEER_URL }],
);
const PEER_METADATA = await signedRelayMetadata(PEER_PRIV, PEER_KEY_HEX, PEER_RELAY_ID, PEER_URL);

function routedFetch(handlers: {
  discover?: () => Response;
  eligibility?: () => Response;
  listing?: () => Response;
  submit?: () => Response;
  poll?: () => Response;
}) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "https://relay.test/.well-known/motebit.json")
      return jsonResponse(200, ORIGIN_METADATA);
    if (url === `${PEER_URL}/.well-known/motebit.json`) return jsonResponse(200, PEER_METADATA);
    if (url.includes("/api/v1/agents/discover")) return handlers.discover!();
    // Pre-flight eligibility (single-op LOCAL branch). Default eligible so the
    // existing pricing/broadcast tests aren't blocked; override to test denial.
    // The default models the current relay: it returns the worker's REGISTERED
    // settlement address, which in these tests is the one discovery advertised.
    if (url.includes("/p2p-eligibility")) {
      if (handlers.eligibility) return handlers.eligibility();
      return jsonResponse(200, {
        allowed: true,
        settlement_address: await registeredAddress(url, handlers.discover),
      });
    }
    if (url.includes("/listing")) return handlers.listing!();
    if (url.endsWith("/task") && init?.method === "POST") return handlers.submit!();
    if (url.includes("/task/")) return handlers.poll!();
    throw new Error(`unexpected fetch: ${url}`);
  });
}

/** The address a stubbed relay holds as registered for the worker in an eligibility URL. */
async function registeredAddress(
  url: string,
  discover: (() => Response) | undefined,
): Promise<string | undefined> {
  const workerId = /\/api\/v1\/agents\/([^/]+)\/p2p-eligibility/.exec(url)?.[1];
  if (!discover || !workerId) return undefined;
  const { agents } = (await discover().json()) as {
    agents?: Array<{ motebit_id?: string; settlement_address?: string }>;
  };
  return agents?.find((a) => a.motebit_id === decodeURIComponent(workerId))?.settlement_address;
}

/** The exact-capability price the fixtures rank (and are paid) on — $0.50 for web_search. */
const WS_05 = [{ capability: "web_search", unit_cost: 0.5 }];
const discoverOk = (agents: unknown[]) => () => jsonResponse(200, { agents });
const listingOk = (pricing: unknown[]) => () => jsonResponse(200, { pricing });

function resolveParams(over: Record<string, unknown> = {}) {
  return {
    motebitId: "alice",
    syncUrl: "https://relay.test",
    authToken: vi.fn(async (aud?: string) => `tok-${aud}`),
    prompt: "summarize",
    capability: "web_search",
    relayPublicKeyHex: PINNED_HEX,
    buildP2pPayment: vi.fn(async (req: SovereignP2pPaymentRequest): Promise<P2pPaymentProof> => ({
      tx_hash: "p2p-tx",
      chain: "solana",
      network: "solana:x",
      to_address: req.workerAddress,
      amount_micro: req.amountMicro,
      fee_to_address: req.treasuryAddress,
      fee_amount_micro: req.feeAmountMicro,
    })),
    logger: { warn: vi.fn() },
    ...over,
  };
}

describe("resolveAndSubmitP2pDelegation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("returns no_sovereign_rail when no rail can build a payment (no fetch, no broadcast)", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const result = await resolveAndSubmitP2pDelegation(
      resolveParams({ buildP2pPayment: undefined }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("no_sovereign_rail");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns malformed_request on an invalid pinned relay key", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const result = await resolveAndSubmitP2pDelegation(
      resolveParams({ relayPublicKeyHex: "nothex" }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("malformed_request");
  });

  it("returns no_routing when no P2P-capable worker advertises the capability", async () => {
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          { motebit_id: "bob", settlement_modes: "relay" }, // advertises relay only, no addr
          { motebit_id: "alice", settlement_address: "self", settlement_modes: "p2p" }, // self
        ]),
      }),
    );
    const result = await resolveAndSubmitP2pDelegation(resolveParams());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("no_routing");
  });

  it("returns worker_not_payable when the worker has no listing (404)", async () => {
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p,relay",
            pricing: WS_05,
          },
        ]),
        listing: () => jsonResponse(404, { message: "no listing" }),
      }),
    );
    const result = await resolveAndSubmitP2pDelegation(resolveParams());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("worker_not_payable");
  });

  it("builds the payment with the PINNED treasury + canonical fee, then submits the pinned proof", async () => {
    const params = resolveParams();
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p,relay",
            pricing: WS_05,
          },
        ]),
        listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
        // Submit 400 stops us before the timer-bound poll — we assert the build
        // legs + that the pinned proof reached the submit.
        submit: () => jsonResponse(400, { code: "TASK_P2P_FEE_AMOUNT_MISMATCH" }),
      }),
    );

    const result = await resolveAndSubmitP2pDelegation(params);

    const build = params.buildP2pPayment as ReturnType<typeof vi.fn>;
    expect(build).toHaveBeenCalledTimes(1);
    const req = build.mock.calls[0]![0] as SovereignP2pPaymentRequest;
    expect(req.workerAddress).toBe("BobAddr");
    // Treasury derived from the PINNED key — never a fetched value.
    expect(req.treasuryAddress).toBe(EXPECTED_TREASURY);
    expect(req.amountMicro).toBe(toMicro(0.5));
    expect(req.feeAmountMicro).toBe(computeP2pFeeMicro(toMicro(0.5), PLATFORM_FEE_RATE));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      // #885: the relay's 400 arrives AFTER the payment — paid, not admitted.
      expect(result.error.code).toBe("payment_not_admitted");
      expect(result.error.submitError?.code).toBe("malformed_request");
    }
  });

  it("carries the settled payment on a post-broadcast poll failure so a caller cannot re-pay (#433)", async () => {
    vi.useFakeTimers();
    const params = resolveParams({ timeoutMs: 1 });
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p,relay",
            pricing: WS_05,
          },
        ]),
        listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
        submit: () => jsonResponse(200, { task_id: "task-paid" }),
        // The payment settled; only the RESULT poll fails (the transient
        // relay 5xx / reaped-task shape that caused the live double-hire).
        poll: () => jsonResponse(503, ""),
      }),
    );

    const result = await settleWithFakeTimers(resolveAndSubmitP2pDelegation(params));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      // The failure is still a failure — but it now names the money, so the
      // caller can tell "paid, undelivered" from "nothing happened".
      expect(result.error.settledPayment).toBeDefined();
      expect(result.error.settledPayment?.txHash).toBe("p2p-tx");
      expect(result.error.settledPayment?.paidMicro).toBe(toMicro(0.5));
      expect(result.error.settledPayment?.taskId).toBe("task-paid");
    }
    // Exactly one broadcast — the payment is never re-built on a poll failure.
    expect(params.buildP2pPayment).toHaveBeenCalledTimes(1);
  });

  it("records a settled-unretrieved payment and refuses the NEXT hire of the same worker+capability BEFORE broadcast (#435/#436)", async () => {
    const ledger = new PaidIntentLedger();
    const fetchStub = routedFetch({
      discover: discoverOk([
        {
          motebit_id: "bob",
          settlement_address: "BobAddr",
          settlement_modes: "p2p,relay",
          pricing: WS_05,
        },
      ]),
      listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
      submit: () => jsonResponse(200, { task_id: "task-paid" }),
      poll: () => jsonResponse(503, ""),
    });
    vi.stubGlobal("fetch", fetchStub);

    // Hire 1: payment settles, result delivery fails — the #433 shape.
    vi.useFakeTimers();
    const firstResult = await settleWithFakeTimers(
      resolveAndSubmitP2pDelegation(resolveParams({ timeoutMs: 1, paidIntentLedger: ledger })),
    );
    vi.useRealTimers();
    expect(firstResult.ok).toBe(false);
    expect(ledger.outstandingCount).toBe(1);

    // Hire 2 (the model's retry): refused mechanically, before any broadcast —
    // regardless of what the model concluded from the first failure message.
    const second = resolveParams({ paidIntentLedger: ledger });
    const secondResult = await resolveAndSubmitP2pDelegation(second);
    expect(secondResult.ok).toBe(false);
    if (!secondResult.ok) {
      expect(secondResult.error.code).toBe("intent_already_paid");
      // The refusal carries the PRIOR payment's facts — re-fetch, never re-pay.
      expect(secondResult.error.settledPayment?.taskId).toBe("task-paid");
      expect(secondResult.error.settledPayment?.txHash).toBe("p2p-tx");
    }
    // The interlock fired before the payment was even built.
    expect(second.buildP2pPayment).not.toHaveBeenCalled();
  });

  it(`suspends ALL paid delegation once ${SESSION_SUSPEND_THRESHOLD} payments are settled-unretrieved`, async () => {
    const ledger = new PaidIntentLedger();
    ledger.recordSettledUnretrieved(
      {
        workerMotebitId: "worker-x",
        capability: "translate",
        taskId: "task-x",
        txHash: "tx-x",
        paidMicro: 100_000,
        feeMicro: 5_000,
        recordedAt: 1,
      },
      "https://relay.test",
    );
    ledger.recordSettledUnretrieved(
      {
        workerMotebitId: "worker-y",
        capability: "code_review",
        taskId: "task-y",
        txHash: "tx-y",
        paidMicro: 100_000,
        feeMicro: 5_000,
        recordedAt: 2,
      },
      "https://relay.test",
    );
    // A THIRD worker, never hired before — still refused: money is leaking.
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p,relay",
            pricing: WS_05,
          },
        ]),
        listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
      }),
    );
    const params = resolveParams({ paidIntentLedger: ledger });
    const result = await resolveAndSubmitP2pDelegation(params);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("intent_already_paid");
      expect(result.error.message).toContain("suspended");
    }
    expect(params.buildP2pPayment).not.toHaveBeenCalled();
  });

  it("leaves settledPayment ABSENT when the failure precedes any broadcast (#433)", async () => {
    // The negative half: a pre-broadcast failure must NOT claim money moved,
    // or every honest retry would be suppressed as a phantom double-pay.
    const params = resolveParams({ maxTotalMicro: toMicro(0.4) });
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p,relay",
            pricing: WS_05,
          },
        ]),
        listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
      }),
    );

    const result = await resolveAndSubmitP2pDelegation(params);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("budget_exceeded");
      expect(result.error.settledPayment).toBeUndefined();
    }
    expect(params.buildP2pPayment).not.toHaveBeenCalled();
  });

  it("refuses an over-budget resolution BEFORE broadcasting — budget_exceeded, nothing paid (#423)", async () => {
    // Worker $0.50 + 5% fee > the $0.40 ceiling. The guard runs on the
    // RESOLVED total (relay-priced), after pricing and before any money moves.
    const params = resolveParams({ maxTotalMicro: toMicro(0.4) });
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p,relay",
            pricing: WS_05,
          },
        ]),
        listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
      }),
    );

    const result = await resolveAndSubmitP2pDelegation(params);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("budget_exceeded");
    expect(params.buildP2pPayment).not.toHaveBeenCalled();
  });

  it("a ceiling exactly equal to the resolved total passes (budget is inclusive)", async () => {
    const total = toMicro(0.5) + computeP2pFeeMicro(toMicro(0.5), PLATFORM_FEE_RATE);
    const params = resolveParams({ maxTotalMicro: total });
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p,relay",
            pricing: WS_05,
          },
        ]),
        listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
        submit: () => jsonResponse(400, { code: "TASK_P2P_FEE_AMOUNT_MISMATCH" }),
      }),
    );

    await resolveAndSubmitP2pDelegation(params);
    expect(params.buildP2pPayment).toHaveBeenCalledTimes(1);
  });

  it("prefers the pre-flight's canonical amounts over the listing (single source of truth)", async () => {
    // The relay's pre-flight returns the SAME amounts the submission gate
    // validates. The client pays those EXACT figures and never re-derives from
    // the listing — closing the amount-mismatch window (unit drift / price race).
    const params = resolveParams();
    const listingSpy = vi.fn(() =>
      jsonResponse(200, { pricing: [{ capability: "web_search", unit_cost: 0.99 }] }),
    );
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p,relay",
            pricing: WS_05,
          },
        ]),
        eligibility: () =>
          jsonResponse(200, {
            allowed: true,
            settlement_address: "BobAddr",
            expected_amount_micro: 500000,
            expected_fee_micro: 26316,
          }),
        listing: listingSpy,
        submit: () => jsonResponse(400, { code: "TASK_P2P_FEE_AMOUNT_MISMATCH" }),
      }),
    );

    const result = await resolveAndSubmitP2pDelegation(params);

    const req = (params.buildP2pPayment as ReturnType<typeof vi.fn>).mock
      .calls[0]![0] as SovereignP2pPaymentRequest;
    // Uses the PRE-FLIGHT amounts (500000/26316), NOT the listing's 0.99 (=990000).
    expect(req.amountMicro).toBe(500000);
    expect(req.feeAmountMicro).toBe(26316);
    expect(req.treasuryAddress).toBe(EXPECTED_TREASURY);
    // And it never reads the listing — the pre-flight is authoritative.
    expect(listingSpy).not.toHaveBeenCalled();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      // #885: the relay's 400 arrives AFTER the payment — paid, not admitted.
      expect(result.error.code).toBe("payment_not_admitted");
      expect(result.error.submitError?.code).toBe("malformed_request");
    }
  });

  it("falls back to the listing read when the pre-flight returns no amounts (older relay)", async () => {
    const params = resolveParams();
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p",
            pricing: WS_05,
          },
        ]),
        eligibility: () => jsonResponse(200, { allowed: true, settlement_address: "BobAddr" }), // no amounts
        listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
        submit: () => jsonResponse(400, { code: "TASK_P2P_FEE_AMOUNT_MISMATCH" }),
      }),
    );
    await resolveAndSubmitP2pDelegation(params);
    const req = (params.buildP2pPayment as ReturnType<typeof vi.fn>).mock
      .calls[0]![0] as SovereignP2pPaymentRequest;
    expect(req.amountMicro).toBe(toMicro(0.5)); // listing-derived fallback
    expect(req.feeAmountMicro).toBe(computeP2pFeeMicro(toMicro(0.5), PLATFORM_FEE_RATE));
  });

  it("maps an insufficient USDC balance to insufficient_balance (nothing submitted)", async () => {
    const buildP2pPayment = vi.fn(async () => {
      throw Object.assign(new Error("need more"), { name: "InsufficientUsdcBalanceError" });
    });
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p",
            pricing: WS_05,
          },
        ]),
        listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
      }),
    );
    const result = await resolveAndSubmitP2pDelegation(resolveParams({ buildP2pPayment }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("insufficient_balance");
  });

  it("a rail spend refusal is rail_spend_refused with NO confirmer: nothing recorded, never payment_status_unknown", async () => {
    // Over a wallet with no confirmer every unclassified throw becomes
    // `payment_status_unknown` and writes an unconfirmed ledger row. The
    // refusal is thrown before signing, so it must be classified first.
    const buildP2pPayment = vi.fn(async () => {
      throw Object.assign(new Error("mint not spendable"), { name: "RailSpendRefusedError" });
    });
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p",
            pricing: WS_05,
          },
        ]),
        listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
      }),
    );
    const ledger = new PaidIntentLedger();
    const result = await resolveAndSubmitP2pDelegation(
      resolveParams({ buildP2pPayment, paidIntentLedger: ledger }),
    );
    expect(buildP2pPayment).toHaveBeenCalledTimes(1);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("rail_spend_refused");
      expect(result.error.unconfirmedPayment).toBeUndefined();
      expect(result.error.settledPayment).toBeUndefined();
    }
    expect(ledger.outstanding()).toEqual([]);
  });

  it("a rail spend refusal is rail_spend_refused WITH a confirmer too (not payment_broadcast_failed)", async () => {
    const buildP2pPayment = vi.fn(async () => {
      throw Object.assign(new Error("mint not spendable"), { name: "RailSpendRefusedError" });
    });
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p",
            pricing: WS_05,
          },
        ]),
        listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
      }),
    );
    const confirmP2pPayment = vi.fn(async () => ({ status: "absent" as const }));
    const ledger = new PaidIntentLedger();
    const result = await resolveAndSubmitP2pDelegation(
      resolveParams({ buildP2pPayment, confirmP2pPayment, paidIntentLedger: ledger }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("rail_spend_refused");
    expect(confirmP2pPayment).toHaveBeenCalledTimes(0);
    expect(ledger.outstanding()).toEqual([]);
  });

  it("the refusal's NAME thrown AFTER a transaction was reported signed is not pre-sign: payment_status_unknown, recorded", async () => {
    // Pre-sign by construction: the class holds only while nothing was
    // signed. A (hypothetical, future) rail that reports a signature and THEN
    // throws this name may have moved money.
    const buildP2pPayment = vi.fn(
      async (
        _req: SovereignP2pPaymentRequest,
        hooks?: {
          beforeBroadcast?: (tx: {
            signature: string;
            lastValidBlockHeight: number;
          }) => void | Promise<void>;
        },
      ): Promise<P2pPaymentProof> => {
        await hooks?.beforeBroadcast?.({ signature: "SigAfterSigning", lastValidBlockHeight: 1 });
        throw Object.assign(new Error("thrown after signing"), { name: "RailSpendRefusedError" });
      },
    );
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p",
            pricing: WS_05,
          },
        ]),
        listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
      }),
    );
    const ledger = new PaidIntentLedger();
    const result = await resolveAndSubmitP2pDelegation(
      resolveParams({ buildP2pPayment, paidIntentLedger: ledger }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("payment_status_unknown");
      expect(result.error.unconfirmedPayment).toBeDefined();
    }
    // The signed transaction stays on record: a re-hire is refused.
    expect(ledger.outstanding()).toHaveLength(1);
  });

  it("a builder throw with no confirmer is payment_status_unknown — never read as 'nothing moved' (#885)", async () => {
    const buildP2pPayment = vi.fn(async () => {
      throw new Error("rpc down");
    });
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p",
            pricing: WS_05,
          },
        ]),
        listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
      }),
    );
    const result = await resolveAndSubmitP2pDelegation(resolveParams({ buildP2pPayment }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("payment_status_unknown");
      expect(result.error.settledPayment).toBeUndefined();
      expect(result.error.unconfirmedPayment?.reason).toMatch(/cannot confirm/);
    }
  });

  it("a builder throw the wallet confirms ABSENT is payment_broadcast_failed (nothing moved)", async () => {
    const buildP2pPayment = vi.fn(async () => {
      throw new Error("rpc down");
    });
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p",
            pricing: WS_05,
          },
        ]),
        listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
      }),
    );
    const result = await resolveAndSubmitP2pDelegation(
      resolveParams({
        buildP2pPayment,
        confirmP2pPayment: vi.fn(async () => ({ status: "absent" as const })),
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("payment_broadcast_failed");
  });

  // ── Target-pinning (P1: the user-tap hire pins WHO) ───────────────────────
  it("pins discovery to targetWorkerId — selects the named worker, not the first candidate", async () => {
    const params = resolveParams({ targetWorkerId: "bob" });
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "carol",
            settlement_address: "CarolAddr",
            settlement_modes: "p2p",
            pricing: WS_05,
          }, // first
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p,relay",
            pricing: WS_05,
          }, // pinned
        ]),
        listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
        // Submit 400 stops before the timer-bound poll; we only assert who was paid.
        submit: () => jsonResponse(400, { code: "TASK_P2P_FEE_AMOUNT_MISMATCH" }),
      }),
    );
    await resolveAndSubmitP2pDelegation(params);
    const build = params.buildP2pPayment as ReturnType<typeof vi.fn>;
    expect(build).toHaveBeenCalledTimes(1);
    const req = build.mock.calls[0]![0] as SovereignP2pPaymentRequest;
    expect(req.workerAddress).toBe("BobAddr"); // the pinned worker, not first-candidate Carol
  });

  it("fails closed (no_routing) when the pinned worker isn't P2P-eligible — never substitutes, never pays", async () => {
    const params = resolveParams({ targetWorkerId: "carol" }); // carol is not in the roster
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p",
            pricing: WS_05,
          }, // eligible but NOT pinned
        ]),
      }),
    );
    const result = await resolveAndSubmitP2pDelegation(params);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("no_routing");
    // The pin must never substitute → no payment was built or broadcast.
    expect(params.buildP2pPayment).not.toHaveBeenCalled();
  });

  // ── First-person worker selection (unpinned ranking) ──────────────────────
  const twoCandidates = () =>
    discoverOk([
      {
        motebit_id: "carol",
        settlement_address: "CarolAddr",
        settlement_modes: "p2p",
        pricing: WS_05,
      }, // first
      {
        motebit_id: "bob",
        settlement_address: "BobAddr",
        settlement_modes: "p2p,relay",
        pricing: WS_05,
      },
    ]);

  it("unpinned + selector → hires the ranked worker, not the first candidate", async () => {
    const params = resolveParams({ selectWorker: () => "bob" });
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: twoCandidates(),
        listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
        submit: () => jsonResponse(400, { code: "TASK_P2P_FEE_AMOUNT_MISMATCH" }),
      }),
    );
    await resolveAndSubmitP2pDelegation(params);
    const build = params.buildP2pPayment as ReturnType<typeof vi.fn>;
    const req = build.mock.calls[0]![0] as SovereignP2pPaymentRequest;
    expect(req.workerAddress).toBe("BobAddr"); // ranked winner, not first-candidate Carol
  });

  it("unpinned + selector returns null → worker_selection_required; never the first admissible, nothing paid", async () => {
    const params = resolveParams({ selectWorker: () => null });
    const fetchStub = routedFetch({
      discover: twoCandidates(),
      listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
      submit: () => jsonResponse(400, { code: "TASK_P2P_FEE_AMOUNT_MISMATCH" }),
    });
    vi.stubGlobal("fetch", fetchStub);
    const result = await resolveAndSubmitP2pDelegation(params);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("worker_selection_required");
    expect(params.buildP2pPayment).not.toHaveBeenCalled();
    // Nothing past discovery: no eligibility, no listing, no /task.
    expect(fetchStub.mock.calls.map((c) => String(c[0]))).toEqual([
      "https://relay.test/api/v1/agents/discover?capability=web_search",
    ]);
  });

  it("a pinned delegation bypasses the selector entirely", async () => {
    const selectWorker = vi.fn(() => "carol");
    const params = resolveParams({ targetWorkerId: "bob", selectWorker });
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: twoCandidates(),
        listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
        submit: () => jsonResponse(400, { code: "TASK_P2P_FEE_AMOUNT_MISMATCH" }),
      }),
    );
    await resolveAndSubmitP2pDelegation(params);
    expect(selectWorker).not.toHaveBeenCalled();
    const build = params.buildP2pPayment as ReturnType<typeof vi.fn>;
    const req = build.mock.calls[0]![0] as SovereignP2pPaymentRequest;
    expect(req.workerAddress).toBe("BobAddr"); // the pin, not the selector's Carol
  });

  it("consults the selector even when only one candidate is admissible", async () => {
    const selectWorker = vi.fn(() => "bob");
    const params = resolveParams({ selectWorker });
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p",
            pricing: WS_05,
          },
        ]),
        listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
        submit: () => jsonResponse(400, { code: "TASK_P2P_FEE_AMOUNT_MISMATCH" }),
      }),
    );
    await resolveAndSubmitP2pDelegation(params);
    // The selector runs on every unpinned, non-empty set: it is where the
    // owner's block and the paid-tie refusal live.
    expect(selectWorker).toHaveBeenCalledTimes(1);
    const build = params.buildP2pPayment as ReturnType<typeof vi.fn>;
    expect((build.mock.calls[0]![0] as SovereignP2pPaymentRequest).workerAddress).toBe("BobAddr");
  });

  it("passes each candidate's capability unit_cost to the selector", async () => {
    let received: ReadonlyArray<{ motebit_id: string; unitCost?: number }> = [];
    const selectWorker = vi.fn((c: ReadonlyArray<{ motebit_id: string; unitCost?: number }>) => {
      received = c;
      return "bob";
    });
    const params = resolveParams({ selectWorker });
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "carol",
            settlement_address: "CarolAddr",
            settlement_modes: "p2p",
            pricing: [{ capability: "web_search", unit_cost: 0.9 }],
          },
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p",
            pricing: [{ capability: "web_search", unit_cost: 0.4 }],
          },
        ]),
        listing: listingOk([{ capability: "web_search", unit_cost: 0.4 }]),
        submit: () => jsonResponse(400, { code: "TASK_P2P_FEE_AMOUNT_MISMATCH" }),
      }),
    );
    await resolveAndSubmitP2pDelegation(params);
    expect(received).toEqual([
      { motebit_id: "carol", unitCost: 0.9 },
      { motebit_id: "bob", unitCost: 0.4 },
    ]);
  });

  it("passes the relay's verified-bond signal to the selector — and only an explicit true", async () => {
    // The discover response's `bonded` (relay-RPC-verified backing) reaches the
    // selector as an exploration-priority input. Absent, null, or false attach
    // nothing — the flag asserts a verified fact or stays silent, so a peer
    // cannot talk its way into bond priority with a falsy-but-present field.
    let received: ReadonlyArray<{ motebit_id: string; unitCost?: number; bonded?: boolean }> = [];
    const selectWorker = vi.fn(
      (c: ReadonlyArray<{ motebit_id: string; unitCost?: number; bonded?: boolean }>) => {
        received = c;
        return "bob";
      },
    );
    const params = resolveParams({ selectWorker });
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "carol",
            settlement_address: "CarolAddr",
            settlement_modes: "p2p",
            pricing: WS_05,
            bonded: true,
          },
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p",
            pricing: WS_05,
            bonded: null, // home relay explicitly unknown — must NOT become a flag
          },
          {
            motebit_id: "dave",
            settlement_address: "DaveAddr",
            settlement_modes: "p2p",
            pricing: WS_05,
          },
        ]),
        listing: listingOk([{ capability: "web_search", unit_cost: 0.5 }]),
        submit: () => jsonResponse(400, { code: "TASK_P2P_FEE_AMOUNT_MISMATCH" }),
      }),
    );
    await resolveAndSubmitP2pDelegation(params);
    expect(received).toEqual([
      { motebit_id: "carol", unitCost: 0.5, bonded: true },
      { motebit_id: "bob", unitCost: 0.5 },
      { motebit_id: "dave", unitCost: 0.5 },
    ]);
  });

  it("pre-flight ineligible → p2p_ineligible WITHOUT broadcasting (no funds move)", async () => {
    // The money-safety guard: the relay's /p2p-eligibility read (BEFORE the
    // broadcast) reports the pair ineligible (e.g. cold-start without the ack),
    // so the client returns p2p_ineligible and NEVER calls buildP2pPayment —
    // closing the broadcast-then-403 fund-loss window. p2p_ineligible is in
    // selectAndRunDelegation's pre-broadcast fallback set (separately tested).
    const params = resolveParams();
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p",
            pricing: WS_05,
          },
        ]),
        eligibility: () => jsonResponse(200, { allowed: false, reason: "cold-start, no ack" }),
      }),
    );
    const result = await resolveAndSubmitP2pDelegation(params);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("p2p_ineligible");
    expect(params.buildP2pPayment, "irreversible payment must NOT be built").not.toHaveBeenCalled();
  });

  it("FAILS CLOSED: pre-flight unavailable (non-200) → p2p_ineligible, NO broadcast", async () => {
    // On the irreversible path we broadcast ONLY on an explicit allowed:true. If
    // the eligibility endpoint can't confirm (older relay missing it, an error),
    // we must NOT move funds — degrade to relay-mode instead of paying blind.
    const params = resolveParams();
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p",
            pricing: WS_05,
          },
        ]),
        eligibility: () => jsonResponse(404, { error: "no such endpoint" }),
      }),
    );
    const result = await resolveAndSubmitP2pDelegation(params);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("p2p_ineligible");
    expect(
      params.buildP2pPayment,
      "must not broadcast on an unconfirmed pre-flight",
    ).not.toHaveBeenCalled();
  });

  it("FAILS CLOSED: pre-flight network error → p2p_ineligible, NO broadcast", async () => {
    const params = resolveParams();
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: "bob",
            settlement_address: "BobAddr",
            settlement_modes: "p2p",
            pricing: WS_05,
          },
        ]),
        eligibility: () => {
          throw new TypeError("fetch failed: ECONNRESET");
        },
      }),
    );
    const result = await resolveAndSubmitP2pDelegation(params);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("p2p_ineligible");
    expect(params.buildP2pPayment).not.toHaveBeenCalled();
  });

  // ── FEDERATED (PR-fed-3): worker on a direct peer — 3-leg fee-from-budget ──

  // A 32-byte peer relay key the origin surfaced in discovery. The executor (B)
  // treasury the client must pay is `base58Encode` of these bytes — identical to
  // the `deriveSolanaAddress` the origin recomputes when validating the forward.
  const EXPECTED_B_TREASURY = base58Encode(PEER_KEY_BYTES);

  // A SOVEREIGN + DERIVED federated worker — the only kind the payer can bind
  // offline before broadcast: its id commits to its key, and its settlement
  // address IS that key's Solana address. A peer cannot forge either
  // (settlement-authority-binding.md). Non-bound federated candidates are now
  // refused pre-broadcast, so the mocks must reflect a real bindable worker.
  const WORKER_KEY_BYTES = new Uint8Array(32).fill(5);
  const WORKER_KEY_HEX = Array.from(WORKER_KEY_BYTES, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  const WORKER_DERIVED_ADDR = base58Encode(WORKER_KEY_BYTES);
  let WORKER_SOVEREIGN_ID: string;
  beforeAll(async () => {
    WORKER_SOVEREIGN_ID = await deriveSovereignMotebitId(WORKER_KEY_HEX);
  });

  /** A rail builder that echoes ALL six legs (incl. the executor-fee leg). */
  const buildFederatedProof = vi.fn(
    async (req: SovereignP2pPaymentRequest): Promise<P2pPaymentProof> => ({
      tx_hash: "fed-p2p-tx",
      chain: "solana",
      network: "solana:x",
      to_address: req.workerAddress,
      amount_micro: req.amountMicro,
      fee_to_address: req.treasuryAddress,
      fee_amount_micro: req.feeAmountMicro,
      ...(req.executorTreasuryAddress != null
        ? { b_fee_to_address: req.executorTreasuryAddress }
        : {}),
      ...(req.executorFeeAmountMicro != null
        ? { b_fee_amount_micro: req.executorFeeAmountMicro }
        : {}),
    }),
  );

  it("federated: prices from discovery + builds the §7.1 3-leg split with the peer-derived B treasury", async () => {
    const params = resolveParams({ buildP2pPayment: buildFederatedProof });
    vi.stubGlobal(
      "fetch",
      routedFetch({
        // A direct-peer candidate: discovery carries the peer relay key AND the
        // pricing (no /listing fetch — the origin can't serve a remote listing).
        discover: discoverOk([
          {
            motebit_id: WORKER_SOVEREIGN_ID,
            public_key: WORKER_KEY_HEX,
            settlement_address: WORKER_DERIVED_ADDR,
            settlement_modes: "p2p",
            source_relay: PEER_RELAY_ID,
            source_relay_public_key: PEER_KEY_HEX,
            pricing: [{ capability: "web_search", unit_cost: 1 }],
          },
        ]),
        // Submit 400 stops us before the timer-bound poll — we assert the legs.
        submit: () => jsonResponse(400, { code: "TASK_P2P_FEE_AMOUNT_MISMATCH" }),
      }),
    );

    const result = await resolveAndSubmitP2pDelegation(params);

    const build = params.buildP2pPayment as ReturnType<typeof vi.fn>;
    expect(build).toHaveBeenCalledTimes(1);
    const req = build.mock.calls[0]![0] as SovereignP2pPaymentRequest;
    const split = computeFederatedFeeSplit(toMicro(1), PLATFORM_FEE_RATE);
    expect(req.workerAddress).toBe(WORKER_DERIVED_ADDR);
    // Worker nets the budget minus BOTH fees — not unit_cost (that's the budget).
    expect(req.amountMicro).toBe(split.workerNetMicro);
    // Origin (A) fee → the PINNED treasury; executor (B) fee → the peer-derived one.
    expect(req.treasuryAddress).toBe(EXPECTED_TREASURY);
    expect(req.feeAmountMicro).toBe(split.originFeeMicro);
    expect(req.executorTreasuryAddress).toBe(EXPECTED_B_TREASURY);
    expect(req.executorFeeAmountMicro).toBe(split.executorFeeMicro);
    // Conservation: the three legs sum to the budget exactly.
    expect(req.amountMicro + req.feeAmountMicro + req.executorFeeAmountMicro!).toBe(toMicro(1));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      // #885: the relay's 400 arrives AFTER the payment — paid, not admitted.
      expect(result.error.code).toBe("payment_not_admitted");
      expect(result.error.submitError?.code).toBe("malformed_request");
    }
  });

  it("federated: no separate /listing fetch (origin can't serve a remote worker's listing)", async () => {
    const listing = vi.fn(() => jsonResponse(200, { pricing: [] }));
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: WORKER_SOVEREIGN_ID,
            public_key: WORKER_KEY_HEX,
            settlement_address: WORKER_DERIVED_ADDR,
            settlement_modes: "p2p",
            source_relay: PEER_RELAY_ID,
            source_relay_public_key: PEER_KEY_HEX,
            pricing: [{ capability: "web_search", unit_cost: 1 }],
          },
        ]),
        listing,
        submit: () => jsonResponse(400, { code: "TASK_P2P_FEE_AMOUNT_MISMATCH" }),
      }),
    );
    await resolveAndSubmitP2pDelegation(resolveParams({ buildP2pPayment: buildFederatedProof }));
    expect(listing).not.toHaveBeenCalled();
  });

  it("federated: a remote candidate that carries no price is free — no_routing (nothing paid here)", async () => {
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: WORKER_SOVEREIGN_ID,
            public_key: WORKER_KEY_HEX,
            settlement_address: WORKER_DERIVED_ADDR,
            settlement_modes: "p2p",
            source_relay: PEER_RELAY_ID,
            source_relay_public_key: PEER_KEY_HEX,
            pricing: null,
          },
        ]),
      }),
    );
    const result = await resolveAndSubmitP2pDelegation(
      resolveParams({ buildP2pPayment: buildFederatedProof }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("no_routing");
  });

  it("federated: malformed_request on a non-hex peer relay key (no broadcast)", async () => {
    const build = vi.fn();
    vi.stubGlobal(
      "fetch",
      routedFetch({
        discover: discoverOk([
          {
            motebit_id: WORKER_SOVEREIGN_ID,
            public_key: WORKER_KEY_HEX,
            settlement_address: WORKER_DERIVED_ADDR,
            settlement_modes: "p2p",
            source_relay_public_key: "nothex",
            pricing: [{ capability: "web_search", unit_cost: 1 }],
          },
        ]),
      }),
    );
    const result = await resolveAndSubmitP2pDelegation(resolveParams({ buildP2pPayment: build }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("malformed_request");
    expect(build).not.toHaveBeenCalled();
  });
});

// ── selectAndRunDelegation — the shared P2P-vs-relay path selector ────────

describe("selectAndRunDelegation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const buildProof = () =>
    vi.fn(async (req: SovereignP2pPaymentRequest): Promise<P2pPaymentProof> => ({
      tx_hash: "p2p-tx",
      chain: "solana",
      network: "solana:x",
      to_address: req.workerAddress,
      amount_micro: req.amountMicro,
      fee_to_address: req.treasuryAddress,
      fee_amount_micro: req.feeAmountMicro,
    }));

  const baseSelect = () => ({
    motebitId: "alice",
    syncUrl: "https://relay.test",
    authToken: vi.fn(async (aud?: string) => `tok-${aud}`),
    prompt: "do it",
    logger: { warn: vi.fn() },
  });

  it("routes to P2P when rail + pinned key + a capability are all present", async () => {
    const buildP2pPayment = buildProof();
    let discovered = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "https://relay.test/.well-known/motebit.json")
          return jsonResponse(200, ORIGIN_METADATA);
        if (url.includes("/api/v1/agents/discover")) {
          discovered = true;
          return jsonResponse(200, {
            agents: [
              {
                motebit_id: "bob",
                settlement_address: "BobAddr",
                settlement_modes: "p2p",
                pricing: [{ capability: "review_pr", unit_cost: 0.5 }],
              },
            ],
          });
        }
        if (url.includes("/p2p-eligibility"))
          return jsonResponse(200, { allowed: true, settlement_address: "BobAddr" });
        if (url.includes("/listing"))
          return jsonResponse(200, { pricing: [{ capability: "review_pr", unit_cost: 0.5 }] });
        if (url.endsWith("/task") && init?.method === "POST")
          return jsonResponse(400, { code: "TASK_P2P_FEE_AMOUNT_MISMATCH" }); // stop before poll
        return jsonResponse(404, {});
      }),
    );

    await selectAndRunDelegation({
      ...baseSelect(),
      requiredCapabilities: ["review_pr"],
      relayPublicKey: PINNED_HEX,
      buildP2pPayment,
    });

    expect(discovered).toBe(true);
    expect(buildP2pPayment).toHaveBeenCalledTimes(1);
  });

  it("falls back to relay-mode when the pre-flight reports the pair P2P-ineligible (no broadcast)", async () => {
    // p2p_ineligible is a PRE-BROADCAST code: the relay's /p2p-eligibility read
    // said no BEFORE any payment, so it's safe to degrade to relay-mode rather
    // than surface a hard error or (the old bug) pay-then-get-403.
    const buildP2pPayment = buildProof();
    let submitBody: Record<string, unknown> | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/api/v1/agents/discover"))
          return jsonResponse(200, {
            agents: [
              {
                motebit_id: "bob",
                settlement_address: "BobAddr",
                settlement_modes: "p2p",
                pricing: [{ capability: "review_pr", unit_cost: 0.5 }],
              },
            ],
          });
        if (url.includes("/p2p-eligibility"))
          return jsonResponse(200, { allowed: false, reason: "cold-start, no ack" });
        if (url.endsWith("/task") && init?.method === "POST") {
          submitBody = JSON.parse(init.body as string) as Record<string, unknown>;
          return jsonResponse(400, { code: "BAD" }); // stop before the poll
        }
        return jsonResponse(404, {});
      }),
    );

    const base = baseSelect();
    const degrades: Array<{ from: string; to: string; code: string }> = [];
    await selectAndRunDelegation({
      ...base,
      requiredCapabilities: ["review_pr"],
      relayPublicKey: PINNED_HEX,
      buildP2pPayment,
      onRouteDegrade: (d) => degrades.push(d),
    });

    // No broadcast (pre-flight blocked it), and the fallback is relay-mode — its
    // body carries no target_agent / payment_proof.
    expect(buildP2pPayment).not.toHaveBeenCalled();
    expect(submitBody!.target_agent).toBeUndefined();
    expect(submitBody!.payment_proof).toBeUndefined();

    // #458: the route switch is NEVER silent — callback fired with the
    // pre-broadcast reason, and the structured log line emitted for headless
    // callers. Witnessed live 2026-07-29: consent framed as sovereign-wallet
    // payment, route degraded to relay, nothing rendered.
    expect(degrades).toEqual([
      { from: "p2p", to: "relay", code: "p2p_ineligible", message: expect.any(String) },
    ]);
    expect(base.logger.warn).toHaveBeenCalledWith(
      "delegation.route_degraded",
      expect.objectContaining({ from: "p2p", to: "relay", code: "p2p_ineligible" }),
    );
  });

  it("no degrade event when P2P is unconfigured (relay-mode was never a switch)", async () => {
    let submitted = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/task") && init?.method === "POST") {
          submitted = true;
          return jsonResponse(400, { code: "BAD" }); // stop before the poll
        }
        return jsonResponse(404, {});
      }),
    );
    const degrades: unknown[] = [];
    await selectAndRunDelegation({
      ...baseSelect(),
      requiredCapabilities: ["review_pr"],
      onRouteDegrade: (d) => degrades.push(d),
    });
    expect(submitted).toBe(true);
    // Relay-mode by CONFIGURATION is not a route switch — no consent was
    // framed around a sovereign payment that then didn't happen.
    expect(degrades).toEqual([]);
  });

  it("uses relay-mode (no P2P, no discovery) when no rail is configured", async () => {
    let submitBody: Record<string, unknown> | null = null;
    let discovered = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/api/v1/agents/discover")) discovered = true;
        if (url.endsWith("/task") && init?.method === "POST") {
          submitBody = JSON.parse(init.body as string) as Record<string, unknown>;
          return jsonResponse(400, { code: "BAD" });
        }
        return jsonResponse(404, {});
      }),
    );

    // relayPublicKey present but NO buildP2pPayment → relay-mode.
    await selectAndRunDelegation({
      ...baseSelect(),
      requiredCapabilities: ["review_pr"],
      relayPublicKey: PINNED_HEX,
    });

    expect(discovered).toBe(false);
    expect(submitBody!.required_capabilities).toEqual(["review_pr"]);
    expect(submitBody!.target_agent).toBeUndefined();
  });

  it("fails closed (no relay-mode substitution) when a pinned hire has no sovereign rail", async () => {
    // The "pin who" hole: targetWorkerId set, but no buildP2pPayment → the P2P
    // branch is skipped. The pin must NOT fall through to relay-mode capability
    // routing (which would pick a different worker for a free task). Fail closed
    // with no_sovereign_rail and submit NOTHING.
    let submitted = false;
    let discovered = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.includes("/api/v1/agents/discover")) discovered = true;
        if (url.endsWith("/task") && init?.method === "POST") {
          submitted = true;
          return jsonResponse(400, { code: "BAD" });
        }
        return jsonResponse(404, {});
      }),
    );

    const result = await selectAndRunDelegation({
      ...baseSelect(),
      requiredCapabilities: ["review_pr"],
      relayPublicKey: PINNED_HEX, // key present, but NO rail
      targetWorkerId: "bob",
    });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("no_sovereign_rail");
    // Never substituted: no discovery, no relay-mode submit.
    expect(discovered).toBe(false);
    expect(submitted).toBe(false);
  });

  it("uses relay-mode when there is no capability to discover by, even if rail+key present", async () => {
    const buildP2pPayment = buildProof();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/task") && init?.method === "POST")
          return jsonResponse(400, { code: "BAD" });
        return jsonResponse(404, {});
      }),
    );

    await selectAndRunDelegation({
      ...baseSelect(),
      requiredCapabilities: [], // nothing to discover by
      relayPublicKey: PINNED_HEX,
      buildP2pPayment,
    });

    expect(buildP2pPayment).not.toHaveBeenCalled();
  });
});
