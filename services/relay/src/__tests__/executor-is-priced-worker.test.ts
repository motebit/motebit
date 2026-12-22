/**
 * #923 CP1 — "the priced worker is the executing worker".
 *
 * The §5.1 proof cells of the #923 design (rev 7.1), landed BEFORE any relay
 * code (PR 1 of the #923 arc). Test-only: nothing here changes production.
 *
 * I-923 (as PR 3a delivers it): a task that holds a price names its executor
 * at admission — the agent whose listing set `price_snapshot` is the only
 * agent the task is presented to, whose receipt is accepted, and whom
 * settlement pays. The relay may choose an executor only for a task that
 * holds nothing, and only among workers whose price, as this relay reads it,
 * is zero for every required capability; an unknown federated price is not
 * zero. Later PRs add: never the party that asked for routing (3b), the
 * pinned remote (2), inbound forwards (4), multi-hop (5).
 *
 * Merge mechanics (design §5.0): a cell that main fails is a `knownDefect`
 * (`it.fails`), and the PR named in its title flips it to `it` and lands its
 * tamper file. A cell whose behaviour already holds on main is a plain `it`
 * from this PR on (a regression lock the fixing PRs must keep green).
 * PR 3a flipped every `[3a]` cell and the 3a half of each `[3a, 3b]` cell
 * (tamper file `scripts/tampers/executor-priced-worker-3a.ts`); the 3b, 2,
 * 4 and 5 cells are still `knownDefect`.
 *
 * Anti-vacuity: `knownDefect` counts a failure only when it is an assertion
 * failure inside the cell's `verdict(...)`. Arrange steps (registration, a
 * 201, peering) assert OUTSIDE the verdict, so a cell that broke for a setup
 * reason turns its `it.fails` RED instead of passing. Run with
 * `MOTEBIT_CP1_CELLS_AS_IT=1` to see every cell's failing assertion on main.
 *
 * Shapes (design §1): A0 self-path unpriced; A1 self-path priced; B master
 * token, no submitter; C label or unknown id; P pinned non-P2P remote;
 * F inbound proofless forward. D4/D7/D8/D9/D10/D11 are the self-execution
 * doors of §1's door table.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serve } from "@hono/node-server";
import type { Hono } from "hono";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import WebSocket from "ws";
import {
  bytesToHex,
  generateKeypair,
  hexToBytes,
  mintAudienceToken,
  signExecutionReceipt,
  // eslint-disable-next-line no-restricted-imports -- tests need direct keypair generation
} from "@motebit/encryption";
import { deriveSovereignMotebitId, signDeviceRegistration } from "@motebit/crypto";
import { PLATFORM_FEE_RATE } from "@motebit/protocol";
import { deriveSolanaAddress } from "@motebit/wallet-solana";
import type { SyncRelay } from "../index.js";
import { TaskQueue } from "../task-queue.js";
import { recordTaskRoute } from "../task-routing.js";
import { submissionTerms } from "../tasks.js";
import {
  JSON_AUTH,
  createTestRelay,
  fakeSolanaTxHash,
  holderWroteSettlementAddresses,
  p2pTreasuryAddress,
  seedBalance,
} from "./test-helpers.js";
import { facilitator, signPayment } from "./x402-fake-facilitator.js";
import { straddleCensusMain } from "../straddle-census.js";
import {
  COUNTED,
  NOT_COUNTED,
  loadReadOnlyOpen,
  seededRelayDbFile,
  tempDir,
} from "./straddle-census.fixtures.js";
import { workRequest } from "./federation-messages.js";
import {
  CAP,
  CAP2,
  CAP3,
  cleanups,
  allocationsFor,
  balanceOf,
  fakeSocket,
  knownDefect,
  list,
  newAgent,
  newRelay,
  peeredPair,
  postResult,
  queuedByPrompt,
  recordingServer,
  routesOf,
  runCleanups,
  setRawPricing,
  settlementPayees,
  signedReceiptBy,
  sleep,
  submit,
  taskRequestsIn,
  tokenMid,
  trust,
  waitFor,
  type Agent,
  type ListOpts,
  type Submitted,
} from "./executor-is-priced-worker.fixtures.js";

vi.mock(
  "../x402-facilitator.js",
  async () => (await import("./x402-fake-facilitator.js")).fakeFacilitatorModule,
);

// Cell 23's discovery error: while `on`, federated discovery REJECTS (the
// whole call, not one peer). `failNext` rejects only the next N calls (the
// PR 2 residual: discovery fails at admission, then Phase 1 discovers).
// Off, the router is untouched.
const discoveryFault = vi.hoisted(() => ({ on: false, failNext: 0 }));
vi.mock("../task-routing.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../task-routing.js")>();
  return {
    ...orig,
    createTaskRouter: (deps: Parameters<typeof orig.createTaskRouter>[0]) => {
      const router = orig.createTaskRouter(deps);
      return new Proxy(router, {
        get(target, prop, receiver) {
          if (prop === "fetchFederatedCandidates" && discoveryFault.on) {
            return () => Promise.reject(new Error("federated discovery unavailable (CP1 fault)"));
          }
          if (prop === "fetchFederatedCandidates" && discoveryFault.failNext > 0) {
            discoveryFault.failNext--;
            return () => Promise.reject(new Error("federated discovery unavailable (one-shot)"));
          }
          return Reflect.get(target, prop, receiver) as unknown;
        },
      });
    },
  };
});

// Every relay log line, BOTH streams: logger.ts writes error-level lines to
// stderr and every other level (warn included) to stdout.
const logLines: string[] = [];
beforeEach(() => {
  facilitator.reset();
  discoveryFault.on = false;
  discoveryFault.failNext = 0;
  logLines.length = 0;
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    vi.spyOn(stream, "write").mockImplementation(((
      chunk: string | Uint8Array,
      ...rest: never[]
    ) => {
      logLines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return write(chunk, ...rest);
    }) as typeof stream.write);
  }
});
afterEach(async () => {
  await runCleanups();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Cell-local helpers
// ---------------------------------------------------------------------------

/**
 * A FIXED cell's verdict (design §5.0: the fixing PR flips its cells from
 * `knownDefect` to plain `it`). The cell's assertions run as written; the
 * body is unchanged, so the flip edits only the wrapper, never a verdict.
 */
const verdict = async (assertions: () => void | Promise<void>): Promise<void> => {
  await assertions();
};

/** A listed worker with a request-recording MCP endpoint. */
async function worker(
  relay: SyncRelay,
  opts: ListOpts = {},
): Promise<{ agent: Agent; mcp: { url: string; requests: string[] } }> {
  const agent = await newAgent(relay);
  const mcp = await recordingServer();
  await list(relay, agent, { endpoint: mcp.url, ...opts });
  return { agent, mcp };
}

/** A free worker listed for `CAP` that nothing can reach (no endpoint, no socket). */
async function unreachableFree(relay: SyncRelay): Promise<Agent> {
  const d = await newAgent(relay);
  await list(relay, d, { unitCost: 0 });
  return d;
}

/** The task's executors on record, other than the path agent's admission route. */
const handedTo = (relay: SyncRelay, taskId: string, pathAgentId: string): string[] =>
  routesOf(relay, taskId).filter((id) => id !== pathAgentId);

async function signedToken(
  agent: Agent,
  aud: "task:submit" | "sync",
  kp = agent.kp,
  did = agent.deviceId,
) {
  return (await mintAudienceToken({ mid: agent.motebitId, did, aud }, kp.privateKey)).token;
}

/** A signed `task:submit` submission by `agent` to `pathAgentId` (the runtime's adapters). */
async function submitSigned(
  relay: SyncRelay,
  agent: Agent,
  pathAgentId: string,
  extra: Record<string, unknown> = {},
  token?: string,
): Promise<Submitted> {
  const prompt = `cp1 signed ${crypto.randomUUID()}`;
  const res = await relay.app.request(`/agent/${pathAgentId}/task`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token ?? (await signedToken(agent, "task:submit"))}`,
      "Idempotency-Key": crypto.randomUUID(),
    },
    body: JSON.stringify({
      prompt,
      submitted_by: agent.motebitId,
      required_capabilities: [CAP],
      ...extra,
    }),
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text) as Record<string, unknown>;
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body, prompt };
}

function admitted(s: Submitted): string {
  expect(s.status, `arrange: admitted (${JSON.stringify(s.body)})`).toBe(201);
  return s.body.task_id as string;
}

const entryOf = (relay: SyncRelay, taskId: string) => new TaskQueue(relay.moteDb.db).get(taskId);

/** Escape a literal for use inside a RegExp. */
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A free self-path routing market: path agent P (unlisted), free D, priced C
 * that P trusts. Main forwards a task to its TOP-ranked worker only (one
 * grant per task), and P's trust ledger is read only for a VERIFIED caller,
 * so under P's signed token main ranks C above D (measured, not assumed);
 * under the master token it ranks D first.
 */
async function freeAndPricedMarket(relay: SyncRelay, pricedOpts: ListOpts = { unitCost: 0.5 }) {
  const p = await newAgent(relay);
  const d = await worker(relay, { unitCost: 0 });
  const c = await worker(relay, pricedOpts);
  trust(relay, [p.motebitId], c.agent.motebitId);
  return { p, d, c };
}

/** Let fire-and-forget forwards land. */
async function settle(mcps: Array<{ requests: string[] }>): Promise<void> {
  await waitFor(() => mcps.some((m) => m.requests.length > 0), 1500);
  await sleep(300);
}

// ===========================================================================
// PR 3a — one reading, the free filter, refusals before admission
// ===========================================================================

describe("#923 PR 3a: a free routing request never reaches a priced worker", () => {
  it("[cell 1][3a] A0: free D is used; priced C gets no forward and no token", async () => {
    const relay = await newRelay();
    const { p, d, c } = await freeAndPricedMarket(relay);
    const taskId = admitted(await submitSigned(relay, p, p.motebitId));
    await settle([d.mcp, c.mcp]);
    await verdict(() => {
      expect(c.mcp.requests, "priced C is never forwarded a free routing request").toEqual([]);
      expect(handedTo(relay, taskId, p.motebitId)).toEqual([d.agent.motebitId]);
    });
  });

  it("[cell 5][3a, 3b] planner differential: the master-token planner and the runtime planner route a free step identically, never to priced C", async () => {
    const relay = await newRelay();
    const { p, d, c } = await freeAndPricedMarket(relay);
    // The master-token planner (`plan_engine` on its own path) and the
    // runtime's plan-step adapter (P's signed token, own path).
    const viaLabel = admitted(await submit(relay, p.motebitId, "plan_engine"));
    const viaIdentity = admitted(await submitSigned(relay, p, p.motebitId, { step_id: "s1" }));
    await settle([d.mcp, c.mcp]);
    await verdict(() => {
      expect({
        label: handedTo(relay, viaLabel, p.motebitId),
        identity: handedTo(relay, viaIdentity, p.motebitId),
      }).toEqual({ label: [d.agent.motebitId], identity: [d.agent.motebitId] });
    });
  });

  it("[cell 6][3a] unpinned federated: a priced remote candidate is filtered out; the free local worker takes it", async () => {
    const { relayA, relayB } = await peeredPair();
    const p = await newAgent(relayA);
    const d = await worker(relayA, { unitCost: 0 });
    const c = await newAgent(relayB);
    await list(relayB, c, { unitCost: 0.5, endpoint: "http://127.0.0.1:1/mcp" });
    const cSock = fakeSocket(relayB, c.motebitId);
    trust(relayA, [p.motebitId], c.motebitId);
    const s = await submit(relayA, p.motebitId, p.motebitId);
    const dTook = await waitFor(() => d.mcp.requests.length > 0);
    await verdict(() => {
      expect(s.status, `a free routing request is not refused (${JSON.stringify(s.body)})`).toBe(
        201,
      );
      expect(taskRequestsIn(cSock.frames)).toEqual([]);
      expect(dTook, "the free local worker takes it").toBe(true);
    });
  });

  it("[cell 19][3a] 25 priced listings, then one free: 201 and routed to the free worker, never 402 and never a priced one", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    const priced: string[] = [];
    for (let i = 0; i < 25; i++) {
      const a = await newAgent(relay);
      await list(relay, a, { unitCost: 0.5, endpoint: "http://127.0.0.1:1/mcp" });
      priced.push(a.motebitId);
    }
    const d = await worker(relay, { unitCost: 0 });
    const s = await submit(relay, p.motebitId, p.motebitId);
    await sleep(500);
    await verdict(() => {
      expect(s.status).toBe(201);
      const to = handedTo(relay, s.body.task_id as string, p.motebitId);
      expect(to, "the free worker beyond the first 20 listings is found").toContain(
        d.agent.motebitId,
      );
      expect(to.filter((id) => priced.includes(id))).toEqual([]);
    });
  }, 60_000);

  it("[cell 26][3a] multi-cap: a worker free for the first cap but priced for the second is not free", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    const d = await worker(relay, { caps: [CAP, CAP2], unitCost: 0 });
    const c = await worker(relay, {
      caps: [CAP, CAP2],
      pricing: [
        { capability: CAP, unit_cost: 0 },
        { capability: CAP2, unit_cost: 0.5 },
      ],
    });
    trust(relay, [p.motebitId], c.agent.motebitId);
    const taskId = admitted(
      await submitSigned(relay, p, p.motebitId, { required_capabilities: [CAP, CAP2] }),
    );
    await settle([d.mcp, c.mcp]);
    await verdict(() => {
      expect(c.mcp.requests).toEqual([]);
      expect(handedTo(relay, taskId, p.motebitId)).toEqual([d.agent.motebitId]);
    });
  });

  it("[cell 30][3a] ceiling rule, local: a cap a priced worker lists but does not price is priced at its ceiling", async () => {
    const relay = await newRelay();
    const { p, d, c } = await freeAndPricedMarket(relay, {
      caps: [CAP, CAP3],
      pricing: [{ capability: CAP3, unit_cost: 0.5 }],
    });
    const taskId = admitted(await submitSigned(relay, p, p.motebitId));
    await settle([d.mcp, c.mcp]);
    await verdict(() => {
      expect(c.mcp.requests).toEqual([]);
      expect(handedTo(relay, taskId, p.motebitId)).toEqual([d.agent.motebitId]);
    });
  });

  it("[cell 30][3a] ceiling rule, federated: a remote whose pricing omits the cap but prices another is not free", async () => {
    const { relayA, relayB } = await peeredPair();
    const p = await newAgent(relayA);
    const d = await worker(relayA, { unitCost: 0 });
    const c = await newAgent(relayB);
    await list(relayB, c, {
      caps: [CAP, CAP3],
      pricing: [{ capability: CAP3, unit_cost: 0.5 }],
      endpoint: "http://127.0.0.1:1/mcp",
    });
    const cSock = fakeSocket(relayB, c.motebitId);
    trust(relayA, [p.motebitId], c.motebitId);
    const s = await submit(relayA, p.motebitId, p.motebitId);
    const dTook = await waitFor(() => d.mcp.requests.length > 0);
    await verdict(() => {
      expect(s.status).toBe(201);
      expect(taskRequestsIn(cSock.frames)).toEqual([]);
      expect(new TaskQueue(relayB.moteDb.db).get(s.body.task_id as string)).toBeUndefined();
      expect(dTook, "the free local worker takes it").toBe(true);
    });
  });

  it("[cell 31][3a] Phase 3 requires every capability, not only the first", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    const e = await worker(relay, { caps: [CAP], noListing: true });
    // A free worker listing BOTH caps that nothing can reach (no endpoint, no
    // socket): it keeps the request meetable, so a correct 3b admits it (201)
    // rather than refusing 422, and Phase 3 still runs (nothing routed).
    const g = await newAgent(relay);
    await list(relay, g, { caps: [CAP, CAP2], unitCost: 0 });
    const taskId = admitted(
      await submit(relay, p.motebitId, p.motebitId, { required_capabilities: [CAP, CAP2] }),
    );
    await verdict(() => {
      // The route is recorded synchronously before any MCP request is sent
      // (presentViaMcp, tasks.ts ≈4265): no timing in this read.
      expect(
        routesOf(relay, taskId),
        "a registry agent lacking the second cap is never handed the task",
      ).not.toContain(e.agent.motebitId);
    });
  });

  it("[cell 32][3a] the free filter reads the latest listing row only", async () => {
    const relay = await newRelay();
    const { p, d, c } = await freeAndPricedMarket(relay);
    // An older, FREE row for C beside its current priced one.
    relay.moteDb.db
      .prepare(
        "INSERT INTO relay_service_listings (listing_id, motebit_id, capabilities, pricing, updated_at) VALUES (?, ?, ?, ?, 0)",
      )
      .run(
        `old-${crypto.randomUUID()}`,
        c.agent.motebitId,
        JSON.stringify([CAP]),
        JSON.stringify([{ capability: CAP, unit_cost: 0, currency: "USD", per: "task" }]),
      );
    const taskId = admitted(await submitSigned(relay, p, p.motebitId));
    await settle([d.mcp, c.mcp]);
    await verdict(() => {
      expect(c.mcp.requests).toEqual([]);
      expect(handedTo(relay, taskId, p.motebitId)).toEqual([d.agent.motebitId]);
    });
  });

  it("[cell 20][3a] a registered agent with caps and NO listing is eligible at price 0 (the PR 7 gap, as main prices it): 201, no false 402", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    const e = await worker(relay, { noListing: true });
    // A priced C beside it (PR 3a cold review): without E counted as a free
    // member, the request would be unmeetable and refused 402 — so this
    // cell's "no false 402" can fail.
    const c = await worker(relay, { unitCost: 0.5 });
    const s = await submit(relay, p.motebitId, p.motebitId);
    expect(s.status).toBe(201);
    expect(await waitFor(() => e.mcp.requests.length > 0)).toBe(true);
    expect(entryOf(relay, s.body.task_id as string)?.price_snapshot).toBeUndefined();
    expect(c.mcp.requests, "priced C is never forwarded the free request").toEqual([]);
  });

  it("[cell 33][3a] no caps: the check is skipped and the task routes as on main (Phase 2 to the path agent)", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    const pSock = fakeSocket(relay, p.motebitId);
    const c = await worker(relay, { unitCost: 0.5 });
    trust(relay, [p.motebitId], c.agent.motebitId);
    const s = await submit(relay, p.motebitId, p.motebitId, { required_capabilities: undefined });
    expect(s.status).toBe(201);
    await sleep(300);
    expect(taskRequestsIn(pSock.frames)).toContain(s.body.task_id);
    expect(c.mcp.requests).toEqual([]);
  });
});

describe("#923 PR 3a: one reading of the submission (submissionTerms)", () => {
  it("[cell 8][3a] submissionTerms truth table: existing pin, self-path, (a) for B and C, free operator shape", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay); // priced path agent
    await list(relay, p, { unitCost: 0.5 });
    const q = await newAgent(relay); // free path agent
    await list(relay, q, { unitCost: 0 });
    const w = await newAgent(relay); // a priced P2P worker
    await list(relay, w, { unitCost: 0.2 });
    const unknown = `unknown-${crypto.randomUUID()}`;
    /**
     * The FULL decision §2/§4.0 assign to the one reading: price, pin,
     * routing request vs pinned, and the excluded executor. Main's
     * `SubmissionTerms` carries only the price and `routedTo`; PR 3a adds
     * the rest. The field names are read in this ONE adapter
     * (`pin`, `routingRequest`, `excludedExecutor`): PR 3a may rename them
     * HERE to match its type, and must never edit the expected table.
     */
    const decision = (id: string, caller: string | undefined, body: Record<string, unknown>) => {
      const t = submissionTerms(
        relay.moteDb,
        id,
        caller,
        { required_capabilities: [CAP], ...body },
        PLATFORM_FEE_RATE,
      );
      if (!t.ok) throw new Error(`arrange: terms refused: ${t.message}`);
      const r = t as unknown as Record<string, unknown>;
      return {
        routedTo: t.routedTo,
        priced: t.price.grossMicro > 0,
        pin: (r.pin as string | null | undefined) ?? null,
        routingRequest: r.routingRequest === true,
        excludedExecutor: (r.excludedExecutor as string | null | undefined) ?? null,
      };
    };
    const P = p.motebitId;
    const Q = q.motebitId;
    const W = w.motebitId;
    const actual = {
      "1 existing pin: P2P target_agent": decision(Q, Q, {
        target_agent: W,
        payment_proof: { tx_hash: "x" },
      }),
      "1 existing pin: explicit target_agent = path agent": decision(P, undefined, {
        target_agent: P,
      }),
      "2 self-path, verified caller = P, priced P": decision(P, P, {}),
      "2 self-path, master token + submitted_by = P, priced P": decision(P, undefined, {
        submitted_by: P,
      }),
      "3 (a) B: master token, no submitter, priced P": decision(P, undefined, {}),
      "3 (a) C: label, priced P": decision(P, undefined, { submitted_by: "plan_engine" }),
      "3 (a) C0: unknown id, priced P": decision(P, undefined, { submitted_by: unknown }),
      "4 free label": decision(Q, undefined, { submitted_by: "plan_engine" }),
      "4 free unknown id": decision(Q, undefined, { submitted_by: unknown }),
      "4 free, no submitter": decision(Q, undefined, {}),
    };
    const pinned = (to: string, at: string) => ({
      routedTo: to,
      priced: true,
      pin: at,
      routingRequest: false,
      excludedExecutor: null,
    });
    const routing = (to: string, excluded: string | null) => ({
      routedTo: to,
      priced: false,
      pin: null,
      routingRequest: true,
      excludedExecutor: excluded,
    });
    await verdict(() => {
      expect(actual).toEqual({
        "1 existing pin: P2P target_agent": pinned(W, W),
        "1 existing pin: explicit target_agent = path agent": pinned(P, P),
        "2 self-path, verified caller = P, priced P": routing(P, P),
        "2 self-path, master token + submitted_by = P, priced P": routing(P, P),
        "3 (a) B: master token, no submitter, priced P": pinned(P, P),
        "3 (a) C: label, priced P": pinned(P, P),
        "3 (a) C0: unknown id, priced P": pinned(P, P),
        "4 free label": routing(Q, Q),
        "4 free unknown id": routing(Q, Q),
        "4 free, no submitter": routing(Q, null),
      });
    });
  });

  it("[cell 2][3a] A1: a self-path submission on its own priced listing is priced 0 and takes no hold", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    await list(relay, p, { unitCost: 0.5 });
    await worker(relay, { unitCost: 0 });
    seedBalance(relay, p.motebitId, 5);
    const taskId = admitted(await submit(relay, p.motebitId, p.motebitId));
    await verdict(() => {
      expect(
        entryOf(relay, taskId)?.price_snapshot,
        "a routing request holds no price",
      ).toBeUndefined();
      expect(allocationsFor(relay, taskId), "and no allocation").toBe(0);
    });
  });

  it("[cell 3][3a] B is pinned to P; C is refused at answer and settlement", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    await list(relay, p, { unitCost: 0.5 });
    const c = await worker(relay, { unitCost: 0.5 });
    seedBalance(relay, p.motebitId, 5);
    const s = await submit(relay, p.motebitId, undefined);
    const taskId = admitted(s);
    await sleep(300);
    await verdict(async () => {
      expect(entryOf(relay, taskId)?.pinned_executor, "(a): pinned to the pricing agent").toBe(
        p.motebitId,
      );
      recordTaskRoute(relay.moteDb.db, taskId, c.agent.motebitId);
      const status = await postResult(
        relay,
        p.motebitId,
        taskId,
        await signedReceiptBy(c.agent, taskId, s.prompt),
      );
      expect(status).toBeGreaterThanOrEqual(400);
      expect(settlementPayees(relay, taskId)).not.toContain(c.agent.motebitId);
    });
  });

  it("[cell 4][3a] C (x402): a label's x402-paid submission is pinned to the pricing agent", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    await list(relay, p, { unitCost: 1, payTo: "0x00000000000000000000000000000000000000a1" });
    const extra = { submitted_by: "plan_engine" };
    const challenge = await relay.app.request(`/agent/${p.motebitId}/task`, {
      method: "POST",
      headers: { ...JSON_AUTH, "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({ prompt: "x402 label", required_capabilities: [CAP], ...extra }),
    });
    expect(challenge.status, "arrange: the label's priced submission is challenged").toBe(402);
    const required = challenge.headers.get("PAYMENT-REQUIRED");
    expect(required, "arrange: PAYMENT-REQUIRED").not.toBeNull();
    const paid = await relay.app.request(`/agent/${p.motebitId}/task`, {
      method: "POST",
      headers: {
        ...JSON_AUTH,
        "Idempotency-Key": crypto.randomUUID(),
        "PAYMENT-SIGNATURE": signPayment(required!, "0xLabel"),
      },
      body: JSON.stringify({ prompt: "x402 label", required_capabilities: [CAP], ...extra }),
    });
    expect(paid.status, `arrange: admitted (${await paid.clone().text()})`).toBe(201);
    const taskId = ((await paid.json()) as { task_id: string }).task_id;
    await verdict(() => {
      expect(entryOf(relay, taskId)?.pinned_executor).toBe(p.motebitId);
    });
  });

  it("[cell 25][3a] x402 gate: a routing request on a priced self-lister is never charged", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    await list(relay, p, { unitCost: 1, payTo: "0x00000000000000000000000000000000000000a1" });
    await worker(relay, { unitCost: 0 });
    const res = await relay.app.request(`/agent/${p.motebitId}/task`, {
      method: "POST",
      headers: { ...JSON_AUTH, "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({
        prompt: "routing request",
        submitted_by: p.motebitId,
        required_capabilities: [CAP],
      }),
    });
    await verdict(() => {
      expect(res.headers.get("PAYMENT-REQUIRED"), "the gate challenges nothing").toBeNull();
      expect(res.status).toBe(201);
      expect(facilitator.settled).toEqual([]);
    });
  });

  it("[cell 35][3a] a device-key self-path submission on a priced agent is accepted at price 0", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    await list(relay, p, { unitCost: 0.5 });
    await worker(relay, { unitCost: 0 });
    // A paired device on its OWN key (not the identity key the holder records).
    const dKp = await generateKeypair();
    const dDevice = `dev-paired-${crypto.randomUUID()}`;
    relay.moteDb.db
      .prepare(
        "INSERT INTO devices (device_id, motebit_id, device_token, public_key, registered_at, device_name) VALUES (?, ?, ?, ?, ?, 'paired')",
      )
      .run(dDevice, p.motebitId, crypto.randomUUID(), bytesToHex(dKp.publicKey), Date.now());
    const s = await submitSigned(
      relay,
      p,
      p.motebitId,
      {},
      await signedToken(p, "task:submit", dKp, dDevice),
    );
    await verdict(() => {
      expect(s.status, JSON.stringify(s.body)).toBe(201);
      expect(entryOf(relay, s.body.task_id as string)?.price_snapshot).toBeUndefined();
    });
  });
});

describe("#923 PR 3a: refusals before admission", () => {
  it("[cell 9][3a] unmeetable, not exempt: 402 TASK_P2P_PROOF_REQUIRED before admission through both runtime adapters, P2P remedy first", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    const c = await worker(relay, { unitCost: 0.5 });
    trust(relay, [p.motebitId], c.agent.motebitId);
    // The plan-step adapter's body and the relay-delegation adapter's body.
    const planStep = await submitSigned(relay, p, p.motebitId, {
      step_id: "step-1",
      routing_strategy: "balanced",
    });
    const delegation = await submitSigned(relay, p, p.motebitId, {
      invocation_origin: "ai-loop",
    });
    await sleep(300);
    await verdict(() => {
      for (const s of [planStep, delegation]) {
        expect(s.status).toBe(402);
        expect(s.body.code).toBe("TASK_P2P_PROOF_REQUIRED");
        // §4.1: the P2P remedy first, then (a self-path request with no
        // target) "name target_agent = your own id". The self-pin remedy is
        // read in its own shape — `target_agent` bound (= or :) to the
        // submitter's OWN id — after the P2P remedy. The generic Arc 3.5
        // text already says "P2P" and "target_agent", and an id that merely
        // appears later (a URL, a request id, "submitter <id>") is not the
        // remedy, so no looser reading proves it.
        const msg = String(s.body.message ?? s.body.error);
        const p2pAt = msg.indexOf("P2P");
        expect(p2pAt, `the P2P remedy is named: ${msg}`).toBeGreaterThanOrEqual(0);
        // Boundary-anchored on both sides: `target_agent` is not a suffix of
        // another name, and the id is the WHOLE id, not a prefix or suffix of
        // one. KNOWN LIMIT: a regex cannot tell a negated remedy ("Do not set
        // target_agent=<id>") from the remedy itself, so PR 3a's reviewer
        // must read the actual refusal text, not trust this cell alone.
        const selfPin = new RegExp(
          `(?<![\\w-])target_agent[\\s"'\`]*[=:][\\s"'\`]*(?:your own id[\\s(:"'\`]*)?${escapeRe(p.motebitId)}(?![\\w-])`,
        );
        expect(
          msg.slice(p2pAt).search(selfPin),
          `after the P2P remedy, the self-pin remedy binds target_agent to the submitter's own id: ${msg}`,
        ).toBeGreaterThanOrEqual(0);
        expect(queuedByPrompt(relay, s.prompt), "refused before admission").toBe(0);
      }
      expect(c.mcp.requests).toEqual([]);
    });
  });

  // Founder decision 2026-12-19 supersedes Q14: the design's expectation here
  // was "503 before admission". A relay with an active federation peer does
  // not know there is no free worker anywhere, so it admits the routing
  // request at price 0 (as main does) and routing offers it only to a free
  // worker, or, as in 1.5 until 1.8, to the path agent's own connected device
  // (the Phase 2 broadcast; on a self-path request that is the requester's
  // own), or to nobody; it never reaches a priced one and holds nothing.
  it("[cell 23][3a] discovery error, an active peer, no free local worker: 201 at price 0, no hold, nothing forwarded to a priced worker (founder decision 2026-12-19 supersedes Q14)", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    const c = await worker(relay, { unitCost: 0.5 });
    // One ACTIVE peer (never contacted: the fault rejects discovery itself).
    relay.moteDb.db
      .prepare(
        `INSERT INTO relay_peers (peer_relay_id, public_key, endpoint_url, display_name, state, missed_heartbeats, agent_count, trust_score, peered_at, last_heartbeat_at)
         VALUES (?, ?, 'http://127.0.0.1:1', 'cell23', 'active', 0, 0, 0.5, ?, ?)`,
      )
      .run(
        `cell23-${crypto.randomUUID()}`,
        bytesToHex((await generateKeypair()).publicKey),
        Date.now(),
        Date.now(),
      );
    discoveryFault.on = true;
    const s = await submit(relay, p.motebitId, p.motebitId);
    await sleep(300);
    await verdict(() => {
      expect(s.status, JSON.stringify(s.body)).toBe(201);
      const taskId = s.body.task_id as string;
      expect(entryOf(relay, taskId)?.price_snapshot, "priced 0").toBeUndefined();
      expect(allocationsFor(relay, taskId), "no hold").toBe(0);
      expect(c.mcp.requests, "the priced worker is never handed it").toEqual([]);
    });
  });

  it("[cell 34][3a, 3b] exemption (3a): a self-lister with only priced others is admitted at 0 and runs on itself", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    await list(relay, p, { unitCost: 0 });
    const pSock = fakeSocket(relay, p.motebitId);
    const c = await worker(relay, { unitCost: 0.5 });
    trust(relay, [p.motebitId], c.agent.motebitId);
    const taskId = admitted(await submit(relay, p.motebitId, p.motebitId));
    await settle([c.mcp]);
    await verdict(() => {
      expect(c.mcp.requests).toEqual([]);
      expect(taskRequestsIn(pSock.frames)).toContain(taskId);
    });
  });

  // The admission half of this cell changed with the founder decision of
  // 2026-12-19 (supersedes Q14): its expectation was "counted for the 402".
  // With an active peer the relay admits the routing request at 0; the
  // unknown-priced remotes are still never forwarded it, and it holds nothing.
  it("[cell 42][3a] federated unknown pricing (null, and no pricing key) is not free: never forwarded; with an active peer the request is admitted at 0, holding nothing (founder decision 2026-12-19 supersedes Q14)", async () => {
    let yId = "";
    const { relayA, relayB } = await peeredPair((url, json) => {
      if (!url.includes("/federation/v1/discover")) return json;
      const agents = (json.agents as Array<Record<string, unknown>>).map((a) => {
        if (a.motebit_id !== yId) return a;
        const { pricing: _drop, ...rest } = a;
        return rest;
      });
      return { ...json, agents };
    });
    const p = await newAgent(relayA);
    const x = await newAgent(relayB);
    await list(relayB, x, { endpoint: "http://127.0.0.1:1/mcp", noListing: true }); // peer emits pricing: null
    const y = await newAgent(relayB);
    yId = y.motebitId;
    await list(relayB, y, { endpoint: "http://127.0.0.1:1/mcp", unitCost: 0 }); // pricing key removed in flight
    const xSock = fakeSocket(relayB, x.motebitId);
    const ySock = fakeSocket(relayB, y.motebitId);
    const s = await submit(relayA, p.motebitId, p.motebitId);
    await sleep(500);
    await verdict(() => {
      expect(taskRequestsIn(xSock.frames), "pricing: null is not free").toEqual([]);
      expect(taskRequestsIn(ySock.frames), "absent pricing is not free").toEqual([]);
      expect(s.status, "an active peer: admitted at 0").toBe(201);
      const taskId = s.body.task_id as string;
      expect(entryOf(relayA, taskId)?.price_snapshot, "priced 0").toBeUndefined();
      expect(allocationsFor(relayA, taskId), "no hold").toBe(0);
    });
  });

  it("[cell 42][3a] sibling: a remote with pricing [] and the cap unlisted is an unpriced agent, free — forwarded", async () => {
    const { relayA, relayB } = await peeredPair();
    const p = await newAgent(relayA);
    const z = await newAgent(relayB);
    await list(relayB, z, { endpoint: "http://127.0.0.1:1/mcp", pricing: [] });
    const zSock = fakeSocket(relayB, z.motebitId);
    const s = await submit(relayA, p.motebitId, p.motebitId);
    expect(s.status).toBe(201);
    expect(
      await waitFor(() => taskRequestsIn(zSock.frames).includes(s.body.task_id as string)),
    ).toBe(true);
  });

  it("[cell 42 (a)][3a] a federated P2P submission to a remote with null pricing: 400 before admission, never a 500", async () => {
    const { relayA, relayB } = await peeredPair();
    const delegator = await newAgent(relayA);
    // A sovereign remote worker whose settlement address is identity-bound.
    const kp = await generateKeypair();
    const hex = bytesToHex(kp.publicKey);
    const xId = await deriveSovereignMotebitId(hex);
    const dev = await relayB.app.request("/api/v1/devices/register-self", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        await signDeviceRegistration(
          {
            motebit_id: xId,
            device_id: `dev-x-${crypto.randomUUID()}`,
            public_key: hex,
            timestamp: Date.now(),
          },
          kp.privateKey,
        ),
      ),
    });
    expect(dev.status, "arrange: the sovereign worker self-registers").toBe(201);
    const xAddr = deriveSolanaAddress(kp.publicKey);
    await list(
      relayB,
      { motebitId: xId, deviceId: "x", kp },
      {
        endpoint: "http://127.0.0.1:1/mcp",
        settlementAddress: xAddr,
        noListing: true,
      },
    );
    holderWroteSettlementAddresses(relayB);
    const bTreasury = p2pTreasuryAddress(relayB);
    const prompt = `fed p2p ${crypto.randomUUID()}`;
    const res = await relayA.app.request(`/agent/${delegator.motebitId}/task`, {
      method: "POST",
      headers: { ...JSON_AUTH, "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({
        prompt,
        submitted_by: delegator.motebitId,
        target_agent: xId,
        required_capabilities: [CAP],
        payment_proof: {
          tx_hash: fakeSolanaTxHash(),
          chain: "solana",
          network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
          to_address: xAddr,
          amount_micro: 902_500,
          fee_to_address: p2pTreasuryAddress(relayA),
          fee_amount_micro: 50_000,
          b_fee_to_address: bTreasury,
          b_fee_amount_micro: 47_500,
        },
      }),
    });
    const text = await res.text();
    expect(res.status, text).toBe(400);
    expect(text).toContain("no priced listing");
    expect(queuedByPrompt(relayA, prompt)).toBe(0);
  });

  // Cell 42 (b) ("a PINNED non-P2P remote with null pricing forwards as main
  // does") was RETIRED by #923 PR 2 (design rev 7.2.4 §5): under Q1 a pinned
  // remote with unknown pricing is refused 402 before admission. Cell 14b
  // replaces it; 3a tamper M64 (b) retired with it.
});

describe("#923 PR 3a/3b: unknown id and label planner", () => {
  // Master-token shapes: main never reads a trust ledger for them, so with a
  // free D present it already ranks D first (measured). The defect shows
  // where no free worker exists: main hands priced C the task for free
  // (shape C1 "behaves as A0"); 3a refuses it before admission.
  it("[cell 28][3a, 3b] an unknown-id submitter counts as a label (3a): a routing request, never pinned; with only priced C, 402 and C never runs it", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    const c = await worker(relay, { unitCost: 0.5 });
    const s = await submit(relay, p.motebitId, `unknown-${crypto.randomUUID()}`);
    await settle([c.mcp]);
    await verdict(() => {
      expect(c.mcp.requests).toEqual([]);
      // As an identity it would pin the free path agent and admit (201).
      expect(s.status, JSON.stringify(s.body)).toBe(402);
      expect(queuedByPrompt(relay, s.prompt)).toBe(0);
    });
  });

  it("[cell 18][3a, 3b] label planner (3a): a free plan_engine step with only priced C is refused 402, never run by C", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    const c = await worker(relay, { unitCost: 0.5 });
    const s = await submit(relay, p.motebitId, "plan_engine");
    await settle([c.mcp]);
    await verdict(() => {
      expect(c.mcp.requests).toEqual([]);
      expect(s.status, JSON.stringify(s.body)).toBe(402);
      expect(queuedByPrompt(relay, s.prompt)).toBe(0);
    });
  });

  knownDefect(
    "[cell 18][3a, 3b] label planner (3b): the path agent a label excludes is never broadcast its own step",
    async (verdict) => {
      const relay = await newRelay();
      const p = await newAgent(relay);
      const pSock = fakeSocket(relay, p.motebitId);
      await unreachableFree(relay);
      const taskId = admitted(await submit(relay, p.motebitId, "plan_engine"));
      await sleep(300);
      await verdict(() => {
        expect(taskRequestsIn(pSock.frames)).not.toContain(taskId);
      });
    },
  );
});

// ===========================================================================
// PR 3b — the excluded executor at every self-execution door
// ===========================================================================

describe("#923 PR 3b: the party that asked for routing never executes it", () => {
  knownDefect(
    "[cell 10][3b] a routing request with caps and no eligible worker at all: 422",
    async (verdict) => {
      const relay = await newRelay();
      const p = await newAgent(relay);
      const s = await submitSigned(relay, p, p.motebitId);
      await verdict(() => {
        expect(s.status).toBe(422);
        expect(queuedByPrompt(relay, s.prompt)).toBe(0);
      });
    },
  );

  knownDefect("[cell 11][3b] a routing request with no caps: 400", async (verdict) => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    const s = await submitSigned(relay, p, p.motebitId, { required_capabilities: undefined });
    await verdict(() => {
      expect(s.status).toBe(400);
    });
  });

  knownDefect(
    "[cell 12][3b] every door, D4: the submitter's socket is never broadcast its own routing request",
    async (verdict) => {
      const relay = await newRelay();
      const p = await newAgent(relay);
      await list(relay, p, { unitCost: 0 });
      const pSock = fakeSocket(relay, p.motebitId);
      await unreachableFree(relay);
      const taskId = admitted(await submitSigned(relay, p, p.motebitId));
      await sleep(300);
      await verdict(() => {
        expect(taskRequestsIn(pSock.frames)).not.toContain(taskId);
      });
    },
  );

  knownDefect(
    "[cell 12][3b] every door, D8: no incidental dispatch token binds the submitter",
    async (verdict) => {
      const relay = await newRelay();
      const p = await newAgent(relay);
      await unreachableFree(relay);
      const s = await submitSigned(relay, p, p.motebitId);
      admitted(s);
      await verdict(() => {
        expect(tokenMid(s.body.dispatch_token)).not.toBe(p.motebitId);
      });
    },
  );

  knownDefect(
    "[cell 12][3b] every door, D7: the submitter's reconnecting body is neither presented nor granted its own routing request",
    async (verdict) => {
      const relay = await createTestRelay();
      const server = serve({ fetch: relay.app.fetch, port: 0, hostname: "127.0.0.1" });
      (relay.app as Hono & { injectWebSocket: (s: unknown) => void }).injectWebSocket(server);
      await new Promise<void>((r) =>
        server.listening ? r() : server.once("listening", () => r()),
      );
      cleanups.push(async () => {
        await relay.close();
        await new Promise<void>((r) => server.close(() => r()));
      });
      const port = (server.address() as AddressInfo).port;
      const p = await newAgent(relay);
      await unreachableFree(relay);
      const taskId = admitted(await submitSigned(relay, p, p.motebitId));
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws/sync/${p.motebitId}?token=${await signedToken(p, "sync")}&device_id=${p.deviceId}`,
      );
      ws.on("error", () => {});
      cleanups.push(async () => {
        ws.terminate();
      });
      const replies: Array<{ type: string; task_id?: string; task?: { task_id?: string } }> = [];
      ws.on("message", (raw: Buffer) => {
        try {
          replies.push(JSON.parse(raw.toString()) as (typeof replies)[number]);
        } catch {
          /* not JSON */
        }
      });
      expect(
        await waitFor(() => (relay.connections.get(p.motebitId)?.length ?? 0) > 0),
        "arrange: connected",
      ).toBe(true);
      await sleep(200);
      ws.send(JSON.stringify({ type: "task_claim", task_id: taskId }));
      expect(
        await waitFor(() =>
          replies.some(
            (r) =>
              (r.type === "task_claimed" || r.type === "task_claim_rejected") &&
              r.task_id === taskId,
          ),
        ),
        "arrange: the claim is answered",
      ).toBe(true);
      await verdict(() => {
        expect(
          replies.filter((r) => r.type === "task_request" && r.task?.task_id === taskId),
        ).toEqual([]);
        expect(
          replies.find((r) => r.type === "task_claimed" && r.task_id === taskId),
        ).toBeUndefined();
      });
    },
  );

  knownDefect(
    '[cell 16][3b] presenter: a routing request\'s presenter:"submitter" never binds a token to the submitter (D10)',
    async (verdict) => {
      const relay = await newRelay();
      const p = await newAgent(relay);
      await worker(relay, { unitCost: 0 });
      const s = await submitSigned(relay, p, p.motebitId, { presenter: "submitter" });
      // Admitted, so a 5xx (no token at all) can never satisfy the verdict.
      // The design does not say whether 3b refuses this shape 4xx instead;
      // if it does, PR 3b edits THIS arrange line, never the verdict.
      admitted(s);
      await verdict(() => {
        expect(tokenMid(s.body.dispatch_token)).not.toBe(p.motebitId);
      });
    },
  );

  knownDefect(
    "[cell 17][3b] D9: a released forward is never re-presented to the submitter's sockets",
    async (verdict) => {
      const relay = await newRelay();
      const p = await newAgent(relay);
      const pSock = fakeSocket(relay, p.motebitId);
      const d = await newAgent(relay);
      await list(relay, d, { unitCost: 0, endpoint: "http://127.0.0.1:1/mcp" }); // refuses: the grant is released
      const taskId = admitted(await submitSigned(relay, p, p.motebitId));
      expect(routesOf(relay, taskId), "arrange: forwarded to D").toContain(d.motebitId);
      expect(
        await waitFor(() => entryOf(relay, taskId)?.task.status === "pending"),
        "arrange: the forward ended and released its grant",
      ).toBe(true);
      await sleep(300);
      await verdict(() => {
        expect(taskRequestsIn(pSock.frames)).not.toContain(taskId);
      });
    },
  );

  knownDefect(
    "[cell 27][3b] route record (D11): the submitter's own receipt for its routing request is refused",
    async (verdict) => {
      const relay = await newRelay();
      const p = await newAgent(relay);
      await worker(relay, { unitCost: 0 });
      const s = await submitSigned(relay, p, p.motebitId);
      const taskId = admitted(s);
      const status = await postResult(
        relay,
        p.motebitId,
        taskId,
        await signedReceiptBy(p, taskId, s.prompt),
      );
      await verdict(() => {
        expect(status).toBeGreaterThanOrEqual(400);
        expect(entryOf(relay, taskId)?.receipt?.motebit_id).not.toBe(p.motebitId);
      });
    },
  );

  knownDefect(
    "[cell 28][3a, 3b] unknown id (3b): the path agent it excludes is never broadcast the task",
    async (verdict) => {
      const relay = await newRelay();
      const p = await newAgent(relay);
      const pSock = fakeSocket(relay, p.motebitId);
      await unreachableFree(relay);
      const taskId = admitted(await submit(relay, p.motebitId, `unknown-${crypto.randomUUID()}`));
      await sleep(300);
      await verdict(() => {
        expect(taskRequestsIn(pSock.frames)).not.toContain(taskId);
      });
    },
  );

  knownDefect(
    "[cell 29][3b] excludedOf: self-path excludes the submitter, a label the path agent, no submitter nobody",
    async (verdict) => {
      const relay = await newRelay();
      const p = await newAgent(relay);
      const pSock = fakeSocket(relay, p.motebitId);
      await unreachableFree(relay);
      const self = admitted(await submit(relay, p.motebitId, p.motebitId));
      const label = admitted(await submit(relay, p.motebitId, "plan_engine"));
      const none = admitted(await submit(relay, p.motebitId, undefined));
      await sleep(300);
      const reached = (id: string) => taskRequestsIn(pSock.frames).includes(id);
      await verdict(() => {
        expect({ self: reached(self), label: reached(label), none: reached(none) }).toEqual({
          self: false,
          label: false,
          none: true,
        });
      });
    },
  );

  knownDefect(
    "[cell 34][3a, 3b] exemption (3b): removed — a self-lister with only priced others gets 402",
    async (verdict) => {
      const relay = await newRelay();
      const p = await newAgent(relay);
      await list(relay, p, { unitCost: 0 });
      fakeSocket(relay, p.motebitId);
      await worker(relay, { unitCost: 0.5 });
      const s = await submitSigned(relay, p, p.motebitId);
      await verdict(() => {
        expect(s.status).toBe(402);
        expect(queuedByPrompt(relay, s.prompt)).toBe(0);
      });
    },
  );

  it("[cell 21][3b] molecule-runner's sub-task (signed caller, addressed to a free target) is unchanged: pinned to the target", async () => {
    const relay = await newRelay();
    const caller = await newAgent(relay);
    const t = await worker(relay, { unitCost: 0 });
    const s = await submitSigned(relay, caller, t.agent.motebitId);
    expect(s.status).toBe(201);
    expect(entryOf(relay, s.body.task_id as string)?.pinned_executor).toBe(t.agent.motebitId);
    expect(await waitFor(() => t.mcp.requests.length > 0)).toBe(true);
  });
});

// ===========================================================================
// PR 0 (client first) — the relay side of the bodies PR 0 sends
// ===========================================================================

describe("#923 PR 0: the relay accepts the client bodies PR 0 sends", () => {
  it("[cell 13][PR 0, 3b] self-pinned self-test (target_agent = self): admitted, pinned to self, never routed to priced C", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    await list(relay, p, { unitCost: 0 });
    const pSock = fakeSocket(relay, p.motebitId);
    const c = await worker(relay, { unitCost: 0.5 });
    trust(relay, [p.motebitId], c.agent.motebitId);
    const s = await submitSigned(relay, p, p.motebitId, { target_agent: p.motebitId });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    const taskId = s.body.task_id as string;
    await sleep(300);
    expect(entryOf(relay, taskId)?.pinned_executor).toBe(p.motebitId);
    expect(taskRequestsIn(pSock.frames)).toContain(taskId);
    expect(c.mcp.requests).toEqual([]);
  });

  it("[cell 24][PR 0] REPL /delegate <id> (target_agent = the addressed agent): admitted and pinned to it", async () => {
    const relay = await newRelay();
    const me = await newAgent(relay);
    const t = await worker(relay, { unitCost: 0 });
    const s = await submitSigned(relay, me, t.agent.motebitId, { target_agent: t.agent.motebitId });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    expect(entryOf(relay, s.body.task_id as string)?.pinned_executor).toBe(t.agent.motebitId);
  });
});

// ===========================================================================
// PR 2 — pinned remote; PR 4 — inbound forward
// ===========================================================================

// The PR 2 harness: an origin relay A and an executor relay B, peered; a
// remote worker X on B; every relay-to-relay URL A fetches recorded.
const PR2 = "#923 PR 2";
const urlOfInput = (input: string | URL | Request): string =>
  typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

interface RemoteOpts extends ListOpts {
  /** Give X an identity-bound settlement address (default true). */
  bound?: boolean;
  /** Edit a discover response, given how many discover calls preceded it (0-based). */
  discover?: (agents: Array<Record<string, unknown>>, call: number, xId: string) => unknown[];
}

async function pinnedRemoteMarket(opts: RemoteOpts = {}) {
  let xId = "";
  let discoverCalls = 0;
  const { relayA, relayB } = await peeredPair((url, json) => {
    if (!url.includes("/federation/v1/discover")) return json;
    const call = discoverCalls++;
    if (opts.discover == null) return json;
    return {
      ...json,
      agents: opts.discover(json.agents as Array<Record<string, unknown>>, call, xId),
    };
  });
  const urls: string[] = [];
  const routed = globalThis.fetch;
  vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
    urls.push(urlOfInput(input));
    return routed(input, init);
  });
  const delegator = await newAgent(relayA);
  const x = await newAgent(relayB);
  xId = x.motebitId;
  const { bound = true, discover: _d, ...listOpts } = opts;
  await list(relayB, x, {
    unitCost: 0.5,
    endpoint: "http://127.0.0.1:1/mcp",
    ...(bound ? { settlementAddress: deriveSolanaAddress(x.kp.publicKey) } : {}),
    ...listOpts,
  });
  const xSock = fakeSocket(relayB, x.motebitId, listOpts.caps ?? [CAP]);
  return {
    relayA,
    relayB,
    delegator,
    x,
    xSock,
    discoverCalls: () => discoverCalls,
    forwards: () => urls.filter((u) => u.includes("/federation/v1/task/forward")),
  };
}

/** POST a fixed body under a fixed Idempotency-Key (the master token). */
async function submitKeyed(
  relay: SyncRelay,
  pathAgentId: string,
  body: Record<string, unknown>,
  key: string,
): Promise<Submitted> {
  const res = await relay.app.request(`/agent/${pathAgentId}/task`, {
    method: "POST",
    headers: { ...JSON_AUTH, "Idempotency-Key": key },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status, body: parsed, prompt: body.prompt as string };
}

const keyHeld = (relay: SyncRelay, key: string): boolean =>
  relay.moteDb.db
    .prepare("SELECT 1 FROM relay_idempotency_keys WHERE idempotency_key = ?")
    .get(key) !== undefined;

/** A shape-P submission: an identity submitter on X's path (pinned to X). */
const shapeP = (
  delegatorId: string | undefined,
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  prompt: `pr2 ${crypto.randomUUID()}`,
  ...(delegatorId != null ? { submitted_by: delegatorId } : {}),
  required_capabilities: [CAP],
  ...extra,
});

/** A refusal BEFORE admission: 402, the stable code, zero tasks, the key freed, no token. */
function refusedBeforeAdmission(relay: SyncRelay, s: Submitted, key: string): void {
  expect(s.status, JSON.stringify(s.body)).toBe(402);
  expect(s.body.code).toBe("TASK_P2P_PROOF_REQUIRED");
  expect(queuedByPrompt(relay, s.prompt), "zero tasks for the key").toBe(0);
  expect(keyHeld(relay, key), "the key is freed").toBe(false);
  expect(s.body.dispatch_token, "no dispatch token").toBeUndefined();
}

/** The residual (after COMMIT by design): 402, a queued task, no forward, no token. */
function refusedAfterAdmission(relay: SyncRelay, s: Submitted, forwards: () => string[]): void {
  expect(s.status, JSON.stringify(s.body)).toBe(402);
  expect(s.body.code).toBe("TASK_P2P_PROOF_REQUIRED");
  expect(queuedByPrompt(relay, s.prompt), "the residual's task stays queued").toBe(1);
  expect(forwards(), "nothing reached the peer's forward endpoint").toEqual([]);
  expect(s.body.dispatch_token, "no dispatch token").toBeUndefined();
}

const messageOf = (s: Submitted): string => (typeof s.body.error === "string" ? s.body.error : "");
const SECOND = "and it cannot be hired P2P from this request";
/** Drop X from every discover response. */
const withoutX = (agents: Array<Record<string, unknown>>, _call: number, xId: string) =>
  agents.filter((a) => a.motebit_id !== xId);

describe(`${PR2}: a pinned remote is priced before admission`, () => {
  it("[cell 14][2] pinned remote, priced: 402 before admission (not after COMMIT)", async () => {
    const m = await pinnedRemoteMarket();
    const key = crypto.randomUUID();
    const s = await submitKeyed(m.relayA, m.x.motebitId, shapeP(m.delegator.motebitId), key);
    await verdict(() => {
      refusedBeforeAdmission(m.relayA, s, key);
      expect(m.forwards()).toEqual([]);
    });
  });

  it("[cell 14][2] pinned remote, unknown pricing (no listing at the peer): 402 before admission", async () => {
    const m = await pinnedRemoteMarket({ noListing: true });
    const key = crypto.randomUUID();
    const s = await submitKeyed(m.relayA, m.x.motebitId, shapeP(m.delegator.motebitId), key);
    await verdict(() => refusedBeforeAdmission(m.relayA, s, key));
  });

  it("[cell 14c][2] free pinned remote: 201 and forwarded to it", async () => {
    const m = await pinnedRemoteMarket({ unitCost: 0 });
    const s = await submitKeyed(
      m.relayA,
      m.x.motebitId,
      shapeP(m.delegator.motebitId),
      crypto.randomUUID(),
    );
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    const taskId = s.body.task_id as string;
    expect(await waitFor(() => taskRequestsIn(m.xSock.frames).includes(taskId))).toBe(true);
  });

  it("[cell 14d][2] not discoverable: 201, as in 1.6", async () => {
    const m = await pinnedRemoteMarket({ discover: withoutX });
    const s = await submitKeyed(
      m.relayA,
      m.x.motebitId,
      shapeP(m.delegator.motebitId),
      crypto.randomUUID(),
    );
    expect(s.status, JSON.stringify(s.body)).toBe(201);
  });

  it("[cell 14e][2] discovery throws: 201, as in 1.6 (Q3)", async () => {
    const m = await pinnedRemoteMarket();
    discoveryFault.on = true;
    const s = await submitKeyed(
      m.relayA,
      m.x.motebitId,
      shapeP(m.delegator.motebitId),
      crypto.randomUUID(),
    );
    expect(s.status, JSON.stringify(s.body)).toBe(201);
  });

  it("[cell 14f][2] multi-capability ceiling: X prices CAP only, the task requires CAP2 (advertised, unpriced): 402", async () => {
    const m = await pinnedRemoteMarket({
      caps: [CAP, CAP2],
      pricing: [{ capability: CAP, unit_cost: 0.5 }],
    });
    const key = crypto.randomUUID();
    const s = await submitKeyed(
      m.relayA,
      m.x.motebitId,
      shapeP(m.delegator.motebitId, { required_capabilities: [CAP2] }),
      key,
    );
    refusedBeforeAdmission(m.relayA, s, key);
  });

  it("[cell 14g][2] a refusal mints no token, records no route, and frees the key: the same key is processed fresh", async () => {
    const m = await pinnedRemoteMarket();
    const key = crypto.randomUUID();
    const body = shapeP(m.delegator.motebitId);
    const first = await submitKeyed(m.relayA, m.x.motebitId, body, key);
    refusedBeforeAdmission(m.relayA, first, key);
    const routesToX = m.relayA.moteDb.db
      .prepare("SELECT COUNT(*) AS n FROM relay_task_routes WHERE executor_id = ?")
      .get(m.x.motebitId) as { n: number };
    expect(routesToX.n, "no route record").toBe(0);
    // X becomes free; the same key and body are evaluated afresh, never replayed.
    await list(m.relayB, m.x, {
      unitCost: 0,
      endpoint: "http://127.0.0.1:1/mcp",
      settlementAddress: deriveSolanaAddress(m.x.kp.publicKey),
    });
    const second = await submitKeyed(m.relayA, m.x.motebitId, body, key);
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    const taskId = second.body.task_id as string;
    expect(await waitFor(() => taskRequestsIn(m.xSock.frames).includes(taskId))).toBe(true);
  });

  it("[cell 14h][2] peer pricing changes between submit and Phase 1: the forward follows the admission reading, with one discovery call", async () => {
    // Free at the first discover call; priced at any later one.
    const m = await pinnedRemoteMarket({
      unitCost: 0,
      discover: (agents, call, xId) =>
        call === 0
          ? agents
          : agents.map((a) =>
              a.motebit_id !== xId
                ? a
                : {
                    ...a,
                    pricing: [{ capability: CAP, unit_cost: 0.5, currency: "USD", per: "task" }],
                  },
            ),
    });
    const s = await submitKeyed(
      m.relayA,
      m.x.motebitId,
      shapeP(m.delegator.motebitId),
      crypto.randomUUID(),
    );
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    const taskId = s.body.task_id as string;
    expect(await waitFor(() => taskRequestsIn(m.xSock.frames).includes(taskId))).toBe(true);
    expect(m.discoverCalls(), "no second discovery").toBe(1);
  });

  it("[cell 14i][2] the unknown-pricing message does not name payment_proof as the remedy", async () => {
    const m = await pinnedRemoteMarket({ noListing: true });
    const key = crypto.randomUUID();
    const s = await submitKeyed(m.relayA, m.x.motebitId, shapeP(m.delegator.motebitId), key);
    refusedBeforeAdmission(m.relayA, s, key);
    expect(messageOf(s)).toContain(SECOND);
    expect(messageOf(s)).toContain("its relay reports no usable price");
    expect(messageOf(s)).not.toContain("payment_proof");
  });

  it("[cell 14j][2] the residual: discovery fails at admission, then Phase 1 sees a priced X: 402, no forward, no token", async () => {
    const m = await pinnedRemoteMarket();
    discoveryFault.failNext = 1;
    const s = await submitKeyed(
      m.relayA,
      m.x.motebitId,
      shapeP(m.delegator.motebitId),
      crypto.randomUUID(),
    );
    refusedAfterAdmission(m.relayA, s, m.forwards);
  });

  it("[cell 14k][2] shape P with a stray payment_proof (no target_agent): 402 before admission", async () => {
    const m = await pinnedRemoteMarket();
    const key = crypto.randomUUID();
    const s = await submitKeyed(
      m.relayA,
      m.x.motebitId,
      shapeP(m.delegator.motebitId, {
        payment_proof: { tx_hash: fakeSolanaTxHash(), chain: "solana" },
      }),
      key,
    );
    refusedBeforeAdmission(m.relayA, s, key);
  });

  it("[cell 14l][2] X priced and named in exclude_agents: 402 before admission, no token", async () => {
    const m = await pinnedRemoteMarket();
    const key = crypto.randomUUID();
    const s = await submitKeyed(
      m.relayA,
      m.x.motebitId,
      shapeP(m.delegator.motebitId, { exclude_agents: [m.x.motebitId] }),
      key,
    );
    refusedBeforeAdmission(m.relayA, s, key);
  });

  it("[cell 14m][2] X priced, an operator self-pin (submitted_by = target_agent = X): 402 before admission", async () => {
    const m = await pinnedRemoteMarket();
    const key = crypto.randomUUID();
    const s = await submitKeyed(
      m.relayA,
      m.x.motebitId,
      shapeP(m.x.motebitId, { target_agent: m.x.motebitId }),
      key,
    );
    refusedBeforeAdmission(m.relayA, s, key);
  });

  it("[cell 14n][2] the ceiling case's message does not name payment_proof", async () => {
    const m = await pinnedRemoteMarket({
      caps: [CAP, CAP2],
      pricing: [{ capability: CAP, unit_cost: 0.5 }],
    });
    const key = crypto.randomUUID();
    const s = await submitKeyed(
      m.relayA,
      m.x.motebitId,
      shapeP(m.delegator.motebitId, { required_capabilities: [CAP2] }),
      key,
    );
    refusedBeforeAdmission(m.relayA, s, key);
    expect(messageOf(s)).toContain(SECOND);
    expect(messageOf(s)).not.toContain("payment_proof");
  });

  it("[cell 14o][2] the residual with X in exclude_agents: discovery fails at admission, Phase 1 sees a priced X: 402, no forward, no token", async () => {
    const m = await pinnedRemoteMarket();
    discoveryFault.failNext = 1;
    const s = await submitKeyed(
      m.relayA,
      m.x.motebitId,
      shapeP(m.delegator.motebitId, { exclude_agents: [m.x.motebitId] }),
      crypto.randomUUID(),
    );
    refusedAfterAdmission(m.relayA, s, m.forwards);
  });

  it("[cell 14p][2] the residual with null pricing and X in exclude_agents: 402, no forward, no token, the second message", async () => {
    const m = await pinnedRemoteMarket({ noListing: true });
    discoveryFault.failNext = 1;
    const s = await submitKeyed(
      m.relayA,
      m.x.motebitId,
      shapeP(m.delegator.motebitId, { exclude_agents: [m.x.motebitId] }),
      crypto.randomUUID(),
    );
    refusedAfterAdmission(m.relayA, s, m.forwards);
    expect(messageOf(s)).toContain(SECOND);
    expect(messageOf(s)).not.toContain("payment_proof");
  });

  it("[cell 14r][2] the residual with X absent at admission and in Phase 1: 201, as on main (Q3)", async () => {
    const m = await pinnedRemoteMarket({ discover: withoutX });
    discoveryFault.failNext = 1;
    const s = await submitKeyed(
      m.relayA,
      m.x.motebitId,
      shapeP(m.delegator.motebitId),
      crypto.randomUUID(),
    );
    expect(s.status, JSON.stringify(s.body)).toBe(201);
  });
});

describe(`${PR2}: the refusal message names P2P only when no visible refusal applies [cell 14q]`, () => {
  /** Submit a priced-X refusal and return its message (refused before admission). */
  async function refusalMessage(
    opts: RemoteOpts,
    body: (m: Awaited<ReturnType<typeof pinnedRemoteMarket>>) => Record<string, unknown>,
    caps?: string[],
  ): Promise<string> {
    const m = await pinnedRemoteMarket(opts);
    const key = crypto.randomUUID();
    const b = body(m);
    if (caps != null) b.required_capabilities = caps;
    const s = await submitKeyed(m.relayA, m.x.motebitId, b, key);
    refusedBeforeAdmission(m.relayA, s, key);
    return messageOf(s);
  }

  it("first message: a positive first entry, a settlement address and key, an identity submitter", async () => {
    const msg = await refusalMessage({}, (m) => shapeP(m.delegator.motebitId));
    expect(msg).not.toContain(SECOND);
    expect(msg).toContain("goes P2P");
    expect(msg).toContain("payment_proof");
  });

  it("second message: a zero first entry (no usable price)", async () => {
    const msg = await refusalMessage(
      {
        caps: [CAP, CAP2],
        pricing: [
          { capability: CAP, unit_cost: 0 },
          { capability: CAP2, unit_cost: 0.5 },
        ],
      },
      (m) => shapeP(m.delegator.motebitId),
      [CAP, CAP2],
    );
    expect(msg).toContain(`${SECOND}: its relay reports no usable price`);
    expect(msg).not.toContain("payment_proof");
  });

  it("second message: no settlement address on file", async () => {
    const msg = await refusalMessage({ bound: false }, (m) => shapeP(m.delegator.motebitId));
    expect(msg).toContain(`${SECOND}: it has no settlement address or key on file`);
    expect(msg).not.toContain("payment_proof");
  });

  it("second message: X is the submitter (14m)", async () => {
    const msg = await refusalMessage({}, (m) =>
      shapeP(m.x.motebitId, { target_agent: m.x.motebitId }),
    );
    expect(msg).toContain(`${SECOND}: it is the submitter`);
    expect(msg).not.toContain("payment_proof");
  });

  it("second message: X is excluded by the request (14l)", async () => {
    const msg = await refusalMessage({}, (m) =>
      shapeP(m.delegator.motebitId, { exclude_agents: [m.x.motebitId] }),
    );
    expect(msg).toContain(`${SECOND}: it is excluded by this request`);
    expect(msg).not.toContain("payment_proof");
  });

  it("second message: a label submitter", async () => {
    const msg = await refusalMessage({}, (m) =>
      shapeP(`label-${crypto.randomUUID()}`, { target_agent: m.x.motebitId }),
    );
    expect(msg).toContain(`${SECOND}: the submitter is not an identity`);
    expect(msg).not.toContain("payment_proof");
  });
});

describe("#923 PR 4: an inbound proofless forward to a priced local worker", () => {
  knownDefect(
    "[cell 22][4] is rejected payment_proof_required, mapped to HTTP 402",
    async (verdict) => {
      const { relayA, relayB } = await peeredPair();
      const w = await newAgent(relayB);
      await list(relayB, w, { unitCost: 0.5, endpoint: "http://127.0.0.1:1/mcp" });
      const wSock = fakeSocket(relayB, w.motebitId);
      const aPriv = hexToBytes(
        (
          relayA.moteDb.db.prepare("SELECT private_key_hex FROM relay_identity").get() as {
            private_key_hex: string;
          }
        ).private_key_hex,
      );
      const taskId = crypto.randomUUID();
      const req = await workRequest({
        route: "/federation/v1/task/forward",
        body: {
          task_id: taskId,
          origin_relay: relayA.relayIdentity.relayMotebitId,
          target_agent: w.motebitId,
          task_payload: {
            prompt: "inbound",
            required_capabilities: [CAP],
            submitted_by: "someone",
          },
        },
        privateKey: aPriv,
        recipient: relayB.relayIdentity,
      });
      const res = await relayB.app.request("/federation/v1/task/forward", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(req),
      });
      await sleep(200);
      await verdict(() => {
        expect(res.status).toBe(402);
        expect(taskRequestsIn(wSock.frames)).not.toContain(taskId);
      });
    },
  );
});

// ===========================================================================
// PR 5 — multi-hop; cell 43 — the regression lock that guards PR 6
// ===========================================================================

/** A parent self-task on P whose answer nests S's receipt for a FREE sub-task. */
async function settleParentNestingFreeSub(
  relay: SyncRelay,
  subListing: (s: Agent) => void | Promise<void>,
): Promise<{ p: Agent; s: Agent; subTaskId: string; parentStatus: number }> {
  const p = await newAgent(relay);
  const s = await newAgent(relay);
  await list(relay, s, { unitCost: 0 });
  fakeSocket(relay, s.motebitId);
  // The sub-task: addressed to S by P, free when admitted (no price_snapshot).
  const sub = await submit(relay, s.motebitId, p.motebitId);
  const subTaskId = admitted(sub);
  expect(entryOf(relay, subTaskId)?.price_snapshot, "arrange: a free sub-task").toBeUndefined();
  await subListing(s);
  const parent = await submit(relay, p.motebitId, undefined, { required_capabilities: undefined });
  const parentId = admitted(parent);
  const nested = await signExecutionReceipt(
    {
      task_id: subTaskId,
      relay_task_id: subTaskId,
      motebit_id: s.motebitId as never,
      device_id: s.deviceId as never,
      public_key: bytesToHex(s.kp.publicKey),
      submitted_at: Date.now() - 500,
      completed_at: Date.now(),
      status: "completed" as const,
      result: "sub-work done, long enough to clear any quality floor ".repeat(3).trim(),
      tools_used: [CAP],
      memories_formed: 0,
      prompt_hash: "abc",
      result_hash: "def",
    },
    s.kp.privateKey,
  );
  const parentReceipt = await signedReceiptBy(p, parentId, parent.prompt, {
    delegation_receipts: [nested],
  });
  const parentStatus = await postResult(relay, p.motebitId, parentId, parentReceipt);
  return { p, s, subTaskId, parentStatus };
}

describe("#923 PR 5 / PR 6: settleSubAnswer's listing fallback", () => {
  knownDefect(
    "[cell 15][5] multi-hop: a free sub-task (no price_snapshot) is never priced from its executor's current listing",
    async (verdict) => {
      const relay = await newRelay();
      const { subTaskId, parentStatus } = await settleParentNestingFreeSub(relay, (s) =>
        setRawPricing(
          relay,
          s.motebitId,
          JSON.stringify([{ capability: CAP, unit_cost: 0.5, currency: "USD", per: "task" }]),
        ),
      );
      expect(parentStatus, "arrange: the parent's answer is taken").toBe(200);
      await sleep(100);
      await verdict(() => {
        const fired = logLines.filter(
          (l) => l.includes("multihop.settlement.relay_residual_fired") && l.includes(subTaskId),
        );
        expect(fired, "a free sub-task never reaches the relay-mode settlement write").toEqual([]);
      });
    },
  );

  it("[cell 43][lock from PR 1; guards PR 6] settleSubAnswer on a malformed listing: settles the parent, throws nothing, locks nothing, moves no money", async () => {
    const relay = await newRelay();
    const before: Record<string, number> = {};
    const { p, s, subTaskId, parentStatus } = await settleParentNestingFreeSub(relay, (sub) => {
      setRawPricing(
        relay,
        sub.motebitId,
        JSON.stringify([null, { capability: CAP, unit_cost: 0.5, currency: "USD", per: "task" }]),
      );
      before.s = balanceOf(relay, sub.motebitId);
    });
    expect(parentStatus).toBe(200);
    // The sub-task's answer is admitted AND its settlement step completes:
    // a throw in the step is swallowed by `admitReceipt` and leaves the entry
    // claimed (`settling`) but never `settled` — that is the M62 signature.
    expect(
      await waitFor(() => entryOf(relay, subTaskId)?.settled === true),
      "the free sub-task's settlement step completed",
    ).toBe(true);
    expect(entryOf(relay, subTaskId)?.receipt?.motebit_id).toBe(s.motebitId);
    expect(allocationsFor(relay, subTaskId)).toBe(0);
    expect(settlementPayees(relay, subTaskId)).toEqual([]);
    expect(balanceOf(relay, s.motebitId)).toBe(before.s);
    expect(balanceOf(relay, p.motebitId)).toBe(0);
    const forSub = logLines.filter((l) => l.includes(subTaskId));
    expect(
      forSub.filter((l) =>
        /"(settlement\.step_failed|settlement\.failed|multihop\.settlement\.(sub_error|relay_residual_fired|unfunded_skipped))"/.test(
          l,
        ),
      ),
      "no failed, swallowed or relay-mode settlement line for the sub-task (stdout and stderr)",
    ).toEqual([]);
  });
});

// ===========================================================================
// PR 3a-0 — the census
// ===========================================================================

describe("#923 PR 3a-0: the straddle census", () => {
  // The census (`scripts/straddle-census.ts`, built to the image as
  // `dist/scripts/straddle-census.js`) over a relay database seeded through
  // the relay's own queue serializer, read through the census's real
  // read-only open. Its guards are `straddle-census.test.ts`.
  const runCensus = async (dbPath: string) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = straddleCensusMain({
      env: { MOTEBIT_DB_PATH: dbPath },
      open: await loadReadOnlyOpen(),
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    });
    return { code, out, err };
  };

  it("[cell 7][3a-0] census predicate on a seeded queue: counts unpinned + priced + relay + unsettled in each state, none of expired_unclaimed / pinned / P2P / free / settled", async () => {
    const t = tempDir("cell7");
    cleanups.push(async () => t.cleanup());
    const path = join(t.dir, "relay.db");
    await seededRelayDbFile(path);
    const r = await runCensus(path);
    expect(r.err, "arrange: the census ran").toEqual([]);
    expect(r.code).toBe(0);
    const census = JSON.parse(r.out[0]!) as {
      total_rows: number;
      blocking_count: number;
      blocking: Array<{ task_id: string; state: string }>;
    };
    expect(census.total_rows).toBe(COUNTED.length + NOT_COUNTED.length);
    expect(census.blocking).toEqual([...COUNTED]);
    expect(census.blocking_count).toBe(COUNTED.length);
    for (const id of NOT_COUNTED) {
      expect(census.blocking.map((b) => b.task_id)).not.toContain(id);
    }
  });

  it("[cell 7][3a-0] M63: a missing database exits non-zero and never reports count 0", async () => {
    const t = tempDir("cell7-missing");
    cleanups.push(async () => t.cleanup());
    const r = await runCensus(join(t.dir, "motebit.db"));
    expect(r.code).not.toBe(0);
    expect(r.out, "no count printed").toEqual([]);
    expect(r.err.join("\n")).not.toMatch(/blocking_count/);
  });
});
