/**
 * C1 — no paid hire by discovery order, and never a blocked pin; the
 * transcript signing rule (F5). Resolver- and payer-level.
 *
 *   - The selector runs on every unpinned, non-empty set. A null result, an
 *     unmatched id or a throw is `worker_selection_required`; with no
 *     selector, more than one candidate (one priced) refuses too. None of
 *     these, nor `worker_blocked` / `price_mismatch` /
 *     `relay_fee_rate_above_cap`, degrades to relay mode.
 *   - A pin to a blocked worker is `worker_blocked`, asked before any network
 *     read; an unanswerable block check is `worker_selection_required`.
 *   - `onPaymentCommitted` (which mints the hire's transcript) runs iff the
 *     builder returned, or threw and the confirm verdict is not `absent` —
 *     after the send, awaited, once per hire, and its failure never alters
 *     the hire.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import type { P2pPaymentProof, SovereignP2pPaymentRequest } from "@motebit/protocol";
import {
  resolveAndSubmitP2pDelegation,
  resolveP2pPaymentRequest,
  selectAndRunDelegation,
  type P2pBroadcastHooks,
} from "../relay-delegation.js";
import {
  SIGNING_PINNED_HEX,
  isRelayMetadataUrl,
  relayMetadataResponse,
  signedRelayMetadataWithFeeRate,
} from "./helpers/signed-relay-metadata.js";

const RELAY = "https://relay.test";
const CAP = "web_search";

afterEach(() => {
  vi.unstubAllGlobals();
});

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

type Agent = { motebit_id: string; settlement_address: string; pricing: unknown };
const agent = (id: string, unitCost: number): Agent => ({
  motebit_id: id,
  settlement_address: `${id}-addr`,
  pricing: [{ capability: CAP, unit_cost: unitCost }],
});

/** A relay listing `agents`; the listing prices each at its discovery price. */
function stubRelay(
  agents: Agent[],
  opts: { listing?: unknown[]; metadata?: Record<string, unknown> } = {},
) {
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    if (isRelayMetadataUrl(url))
      return opts.metadata != null ? json(200, opts.metadata) : relayMetadataResponse();
    if (url.includes("/api/v1/agents/discover"))
      return json(200, { agents: agents.map((a) => ({ ...a, settlement_modes: "p2p" })) });
    const id = /\/api\/v1\/agents\/([^/?]+)\//.exec(url)?.[1];
    const a = agents.find((x) => x.motebit_id === id);
    if (url.includes("/p2p-eligibility"))
      return json(200, { allowed: true, settlement_address: a?.settlement_address });
    if (url.includes("/listing")) return json(200, { pricing: opts.listing ?? a?.pricing ?? [] });
    if (url.endsWith("/task") && init?.method === "POST")
      return json(400, { code: "TASK_P2P_FEE_AMOUNT_MISMATCH" });
    throw new Error(`unexpected fetch: ${url}`);
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

const urls = (fn: ReturnType<typeof vi.fn>) => fn.mock.calls.map((c) => String(c[0]));
const taskPosts = (fn: ReturnType<typeof vi.fn>) =>
  fn.mock.calls.filter(
    (c) => String(c[0]).endsWith("/task") && (c[1] as RequestInit | undefined)?.method === "POST",
  );

const proofOf = (req: SovereignP2pPaymentRequest, tx = "p2p-tx"): P2pPaymentProof => ({
  tx_hash: tx,
  chain: "solana",
  network: "solana:x",
  to_address: req.workerAddress,
  amount_micro: req.amountMicro,
  fee_to_address: req.treasuryAddress,
  fee_amount_micro: req.feeAmountMicro,
});

function base(over: Record<string, unknown> = {}) {
  return {
    motebitId: "alice",
    syncUrl: RELAY,
    authToken: vi.fn(async (aud?: string) => `tok-${aud}`),
    prompt: "go",
    capability: CAP,
    relayPublicKeyHex: SIGNING_PINNED_HEX,
    logger: { warn: vi.fn() },
    ...over,
  };
}

describe("C1 — the selector chooses every unpinned paid hire", () => {
  it("no selector with two candidates (one priced) ⇒ worker_selection_required; never discovery order", async () => {
    const fetchFn = stubRelay([agent("carol", 0.5), agent("bob", 0.5)]);
    const r = await resolveP2pPaymentRequest(base());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("worker_selection_required");
    expect(urls(fetchFn)).toEqual([`${RELAY}/api/v1/agents/discover?capability=${CAP}`]);
  });

  it("no selector with ONE candidate hires it (the stated trust in the relay's set)", async () => {
    stubRelay([agent("bob", 0.5)]);
    const r = await resolveP2pPaymentRequest(base());
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.workerMotebitId).toBe("bob");
  });

  it("the selector throws ⇒ worker_selection_required (never network_unreachable)", async () => {
    stubRelay([agent("carol", 0.5), agent("bob", 0.5)]);
    const r = await resolveP2pPaymentRequest(
      base({
        selectWorker: () => {
          throw new Error("trust store offline");
        },
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("worker_selection_required");
  });

  it("the selector names a worker outside the set ⇒ worker_selection_required", async () => {
    stubRelay([agent("carol", 0.5), agent("bob", 0.5)]);
    const r = await resolveP2pPaymentRequest(base({ selectWorker: () => "mallory" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("worker_selection_required");
  });

  it("a single candidate the selector will not hire (blocked) ⇒ worker_selection_required", async () => {
    stubRelay([agent("bob", 0.5)]);
    const selectWorker = vi.fn(() => null);
    const r = await resolveP2pPaymentRequest(base({ selectWorker }));
    expect(selectWorker).toHaveBeenCalledTimes(1);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("worker_selection_required");
  });
});

describe("C1 — one entry per worker, or no hire", () => {
  // The review probe's shape: X at $50, B at $1, X again at $0.000001. The
  // ranking keys candidates by id and the payer takes an entry by id, so a
  // duplicated id lets the price ranked and the price paid differ.
  const dupSet = (): Agent[] => [agent("X", 50), agent("B", 1), agent("X", 0.000001)];

  it("a discovery set listing one worker twice ⇒ worker_selection_required, before the selector runs", async () => {
    const fetchFn = stubRelay(dupSet());
    const selectWorker = vi.fn(() => "X");
    const logger = { warn: vi.fn() };
    const r = await resolveP2pPaymentRequest(base({ selectWorker, logger }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("worker_selection_required");
    expect(selectWorker).not.toHaveBeenCalled();
    expect(urls(fetchFn)).toEqual([`${RELAY}/api/v1/agents/discover?capability=${CAP}`]);
    expect(logger.warn).toHaveBeenCalledWith(
      "delegation.worker_selection_refused",
      expect.objectContaining({ reason: "duplicate_worker_in_discovery", worker: "X" }),
    );
  });

  it("a duplicated PINNED worker is refused too (never one of its two prices)", async () => {
    stubRelay(dupSet());
    const r = await resolveP2pPaymentRequest(base({ targetWorkerId: "X" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("worker_selection_required");
  });

  it("the live path builds nothing for a duplicated set", async () => {
    stubRelay(dupSet());
    const build = vi.fn(async (req: SovereignP2pPaymentRequest) => proofOf(req));
    const r = await resolveAndSubmitP2pDelegation({
      ...base(),
      selectWorker: () => "X",
      buildP2pPayment: build,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("worker_selection_required");
    expect(build).not.toHaveBeenCalled();
  });
});

describe("C1 — a pin overrides the ranking, never the owner's block", () => {
  it("a blocked pin ⇒ worker_blocked, before any network read", async () => {
    const fetchFn = stubRelay([agent("bob", 0.5)]);
    const isWorkerBlocked = vi.fn(async (id: string) => id === "bob");
    const r = await resolveP2pPaymentRequest(base({ targetWorkerId: "bob", isWorkerBlocked }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("worker_blocked");
    expect(isWorkerBlocked).toHaveBeenCalledWith("bob");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("the block check throws ⇒ worker_selection_required, before any network read", async () => {
    const fetchFn = stubRelay([agent("bob", 0.5)]);
    const r = await resolveP2pPaymentRequest(
      base({
        targetWorkerId: "bob",
        isWorkerBlocked: async () => {
          throw new Error("ledger unreadable");
        },
      }),
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("worker_selection_required");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("an unblocked pin is hired", async () => {
    stubRelay([agent("bob", 0.5)]);
    const r = await resolveP2pPaymentRequest(
      base({ targetWorkerId: "bob", isWorkerBlocked: async () => false }),
    );
    expect(r.ok).toBe(true);
  });
});

describe("C1 — named refusals never reach the relay /task (no relay-mode degrade)", () => {
  const selectBase = () => ({
    motebitId: "alice",
    syncUrl: RELAY,
    authToken: vi.fn(async (aud?: string) => `tok-${aud}`),
    prompt: "go",
    requiredCapabilities: [CAP],
    relayPublicKey: SIGNING_PINNED_HEX,
    buildP2pPayment: vi.fn(async (req: SovereignP2pPaymentRequest) => proofOf(req)),
    logger: { warn: vi.fn() },
  });

  it("worker_selection_required (the selector hires nobody) ⇒ surfaced; no /task, no degrade", async () => {
    const fetchFn = stubRelay([agent("carol", 0.5), agent("bob", 0.5)]);
    const onRouteDegrade = vi.fn();
    const r = await selectAndRunDelegation({
      ...selectBase(),
      selection: { selectWorker: () => null },
      onRouteDegrade,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("worker_selection_required");
    expect(taskPosts(fetchFn)).toHaveLength(0);
    expect(onRouteDegrade).not.toHaveBeenCalled();
  });

  it("worker_selection_required with NO selection wired (two candidates) ⇒ no /task", async () => {
    const fetchFn = stubRelay([agent("carol", 0.5), agent("bob", 0.5)]);
    const r = await selectAndRunDelegation(selectBase());
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("worker_selection_required");
    expect(taskPosts(fetchFn)).toHaveLength(0);
  });

  it("worker_blocked on a pinned tap ⇒ surfaced; no /task", async () => {
    const fetchFn = stubRelay([agent("bob", 0.5)]);
    const r = await selectAndRunDelegation({
      ...selectBase(),
      targetWorkerId: "bob",
      isWorkerBlocked: async () => true,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("worker_blocked");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("relay_fee_rate_above_cap ⇒ surfaced; no /task, no degrade", async () => {
    const fetchFn = stubRelay([agent("bob", 0.5)], {
      metadata: await signedRelayMetadataWithFeeRate(0.98),
    });
    const onRouteDegrade = vi.fn();
    const r = await selectAndRunDelegation({ ...selectBase(), onRouteDegrade });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("relay_fee_rate_above_cap");
    expect(taskPosts(fetchFn)).toHaveLength(0);
    expect(onRouteDegrade).not.toHaveBeenCalled();
  });

  it("price_mismatch ⇒ surfaced; no /task, no degrade", async () => {
    const fetchFn = stubRelay([agent("bob", 0.5)], {
      listing: [{ capability: "other", unit_cost: 0.5 }],
    });
    const onRouteDegrade = vi.fn();
    const r = await selectAndRunDelegation({ ...selectBase(), onRouteDegrade });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("price_mismatch");
    expect(taskPosts(fetchFn)).toHaveLength(0);
    expect(onRouteDegrade).not.toHaveBeenCalled();
  });

  it("the unpinned door threads the selection's selector to the resolver", async () => {
    stubRelay([agent("carol", 0.5), agent("bob", 0.5)]);
    const selectWorker = vi.fn(() => "bob");
    const params = selectBase();
    await selectAndRunDelegation({ ...params, selection: { selectWorker } });
    expect(selectWorker).toHaveBeenCalledTimes(1);
    expect(
      (params.buildP2pPayment.mock.calls[0]![0] as SovereignP2pPaymentRequest).workerAddress,
    ).toBe("bob-addr");
  });
});

describe("F5 — the transcript is minted iff the payment is committed, after the send", () => {
  it("the builder returned (a rail without broadcast hooks) ⇒ minted once, AFTER the send", async () => {
    stubRelay([agent("bob", 0.5)]);
    const order: string[] = [];
    const onPaymentCommitted = vi.fn(async () => {
      order.push("commit");
    });
    const res = await resolveAndSubmitP2pDelegation({
      ...base(),
      selectWorker: () => "bob",
      onPaymentCommitted,
      buildP2pPayment: async (req: SovereignP2pPaymentRequest) => {
        order.push("send");
        return proofOf(req);
      },
    });
    expect(res.ok).toBe(false); // the stub relay refuses the task after payment
    expect(onPaymentCommitted).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["send", "commit"]);
  });

  it("the result waits for the mint (it is awaited before the hire returns)", async () => {
    stubRelay([agent("bob", 0.5)]);
    let minted = false;
    await resolveAndSubmitP2pDelegation({
      ...base(),
      selectWorker: () => "bob",
      buildP2pPayment: async (req: SovereignP2pPaymentRequest) => proofOf(req),
      onPaymentCommitted: async () => {
        await new Promise((r) => setTimeout(r, 20));
        minted = true;
      },
    });
    expect(minted).toBe(true);
  });

  it("two transactions signed (a re-sign) ⇒ exactly one transcript", async () => {
    stubRelay([agent("bob", 0.5)]);
    const onPaymentCommitted = vi.fn(async () => {});
    await resolveAndSubmitP2pDelegation({
      ...base(),
      selectWorker: () => "bob",
      onPaymentCommitted,
      buildP2pPayment: async (req: SovereignP2pPaymentRequest, hooks?: P2pBroadcastHooks) => {
        await hooks?.beforeBroadcast?.({ signature: "tx-1", lastValidBlockHeight: 1 });
        await hooks?.beforeBroadcast?.({ signature: "tx-2", lastValidBlockHeight: 2 });
        return proofOf(req, "tx-2");
      },
      confirmP2pPayment: async () => ({ status: "absent" }),
    });
    expect(onPaymentCommitted).toHaveBeenCalledTimes(1);
  });

  it("a builder throw whose confirm verdict is UNKNOWN ⇒ minted (money may have moved)", async () => {
    stubRelay([agent("bob", 0.5)]);
    const onPaymentCommitted = vi.fn(async () => {});
    const r = await resolveAndSubmitP2pDelegation({
      ...base(),
      selectWorker: () => "bob",
      onPaymentCommitted,
      buildP2pPayment: async (_req: SovereignP2pPaymentRequest, hooks?: P2pBroadcastHooks) => {
        await hooks?.beforeBroadcast?.({ signature: "tx-1", lastValidBlockHeight: 1 });
        throw new Error("rpc dropped");
      },
      confirmP2pPayment: async () => ({ status: "unknown", reason: "rpc down" }),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("payment_status_unknown");
    expect(onPaymentCommitted).toHaveBeenCalledTimes(1);
  });

  it("a builder throw whose confirm verdict is ABSENT ⇒ not minted (nothing moved)", async () => {
    stubRelay([agent("bob", 0.5)]);
    const onPaymentCommitted = vi.fn(async () => {});
    const r = await resolveAndSubmitP2pDelegation({
      ...base(),
      selectWorker: () => "bob",
      onPaymentCommitted,
      buildP2pPayment: async (_req: SovereignP2pPaymentRequest, hooks?: P2pBroadcastHooks) => {
        await hooks?.beforeBroadcast?.({ signature: "tx-1", lastValidBlockHeight: 1 });
        throw new Error("blockhash expired");
      },
      confirmP2pPayment: async () => ({ status: "absent" }),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("payment_broadcast_failed");
    expect(onPaymentCommitted).not.toHaveBeenCalled();
  });

  it("stops before the builder ran (ceiling, meter denial) ⇒ not minted", async () => {
    stubRelay([agent("bob", 0.5)]);
    const onPaymentCommitted = vi.fn(async () => {});
    const over = await resolveAndSubmitP2pDelegation({
      ...base(),
      selectWorker: () => "bob",
      onPaymentCommitted,
      maxTotalMicro: 1,
      buildP2pPayment: async (req: SovereignP2pPaymentRequest) => proofOf(req),
    });
    expect(over.ok).toBe(false);
    const denied = await resolveAndSubmitP2pDelegation({
      ...base(),
      selectWorker: () => "bob",
      onPaymentCommitted,
      buildP2pPayment: async () => {
        const err = new Error("over the grant's ceiling") as Error & { denial: string };
        err.name = "MoneyMeterDeniedError";
        err.denial = "cumulative_exceeded";
        throw err;
      },
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe("money_meter_denied");
    expect(onPaymentCommitted).not.toHaveBeenCalled();
  });

  it("a mint failure never fails or alters the hire; it is logged", async () => {
    stubRelay([agent("bob", 0.5)]);
    const logger = { warn: vi.fn() };
    const build = vi.fn(async (req: SovereignP2pPaymentRequest) => proofOf(req));
    const r = await resolveAndSubmitP2pDelegation({
      ...base({ logger }),
      selectWorker: () => "bob",
      buildP2pPayment: build,
      onPaymentCommitted: async () => {
        throw new Error("signing key erased");
      },
    });
    // The same outcome as with no mint at all: paid, then the stub relay's 400.
    expect(build).toHaveBeenCalledTimes(1);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("payment_not_admitted");
    expect(logger.warn).toHaveBeenCalledWith(
      "routing.transcript_mint_failed",
      expect.objectContaining({ error: "signing key erased" }),
    );
  });

  it("a degrade to relay mode mints nothing", async () => {
    // A free winner ⇒ no_routing ⇒ relay mode: nothing was paid on P2P.
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      if (isRelayMetadataUrl(url)) return relayMetadataResponse();
      if (url.includes("/api/v1/agents/discover"))
        return json(200, {
          agents: [{ ...agent("bob", 0), settlement_modes: "p2p" }],
        });
      if (url.endsWith("/task") && init?.method === "POST") return json(400, { code: "BAD" });
      throw new Error(`unexpected fetch: ${url}`);
    });
    vi.stubGlobal("fetch", fetchFn);
    const onPaymentCommitted = vi.fn(async () => {});
    const onRouteDegrade = vi.fn();
    await selectAndRunDelegation({
      motebitId: "alice",
      syncUrl: RELAY,
      authToken: vi.fn(async (aud?: string) => `tok-${aud}`),
      prompt: "go",
      requiredCapabilities: [CAP],
      relayPublicKey: SIGNING_PINNED_HEX,
      buildP2pPayment: vi.fn(async (req: SovereignP2pPaymentRequest) => proofOf(req)),
      selection: { selectWorker: () => "bob", onPaymentCommitted },
      onRouteDegrade,
      logger: { warn: vi.fn() },
    });
    expect(onRouteDegrade).toHaveBeenCalledTimes(1);
    expect(onPaymentCommitted).not.toHaveBeenCalled();
  });
});
