/**
 * #923 PR 3a — pins beside the CP1 cells (`executor-is-priced-worker.test.ts`)
 * for the parts of PR 3a no cell reaches:
 *
 *   - Phase 3 (the HTTP MCP fallback) applies the free filter: with the only
 *     free worker unreachable, a priced registered worker is never handed a
 *     routing request through the fallback (mutant M5);
 *   - `localFreeFor` reads exactly `getListingUnitCost`'s rules (the oracle):
 *     the free filter and the price a pinned task holds cannot disagree;
 *   - the boot alarm (design §4.6): a relay booting over a queue holding
 *     unpinned priced entries logs `straddle.unpinned_priced_entry_present`
 *     with exactly the census's ids, and over a clear queue logs nothing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { createServer } from "node:http";
import type { Server, ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import {
  bytesToHex,
  generateKeypair,
  // eslint-disable-next-line no-restricted-imports -- tests need direct keypair generation
} from "@motebit/encryption";
import { PLATFORM_FEE_RATE } from "@motebit/protocol";
import { getListingUnitCost, submissionTerms } from "../tasks.js";
import { localFreeFor, peerFreeFor } from "../free-for.js";
import { createTestRelay } from "./test-helpers.js";
import {
  CAP,
  CAP2,
  fakeSocket,
  list,
  taskRequestsIn,
  waitFor,
  newAgent,
  newRelay,
  peeredPair,
  queuedByPrompt,
  recordingServer,
  runCleanups,
  cleanups,
  sleep,
  submit,
  setRawPricing,
} from "./executor-is-priced-worker.fixtures.js";
import { COUNTED, NOT_COUNTED, seededRelayDbFile, tempDir } from "./straddle-census.fixtures.js";
import { TaskQueue } from "../task-queue.js";

/** Allocation rows for a task (a hold). */
const allocationRows = (relay: Awaited<ReturnType<typeof newRelay>>, taskId: string): number =>
  (
    relay.moteDb.db
      .prepare("SELECT COUNT(*) AS n FROM relay_allocations WHERE task_id = ?")
      .get(taskId) as { n: number }
  ).n;

const logLines: string[] = [];
beforeEach(() => {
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

describe("#923 PR 3a: Phase 3 runs a routing request only on a free worker", () => {
  it("with the only free worker unreachable, a priced registered worker is never handed the task by the MCP fallback", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    // Free, listed, but nothing can reach it (no endpoint, no socket): it
    // keeps the request meetable (201), Phase 1 selects it and cannot route.
    const g = await newAgent(relay);
    await list(relay, g, { unitCost: 0 });
    // Priced, registered with an MCP endpoint: Phase 3's registry set.
    const c = await newAgent(relay);
    const cMcp = await recordingServer();
    await list(relay, c, { unitCost: 0.5, endpoint: cMcp.url });
    const s = await submit(relay, p.motebitId, p.motebitId);
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    await sleep(400);
    expect(cMcp.requests, "priced C is never forwarded a routing request").toEqual([]);
  });
});

describe("#923 PR 3a: Phase 1 applies its limit after the free filter", () => {
  // Cell 19 cannot see M29 alone: its free worker has an MCP endpoint, so
  // Phase 3 (now free-filtered) rescues the task when Phase 1 misses it. Here
  // the free worker is reachable ONLY by its socket, which only Phase 1 uses.
  it("25 priced listings, then a free socket-only worker: Phase 1 finds it and hands it the task", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    for (let i = 0; i < 25; i++) {
      const a = await newAgent(relay);
      await list(relay, a, { unitCost: 0.5 });
    }
    const d = await newAgent(relay);
    await list(relay, d, { unitCost: 0 }); // no endpoint: the registry row carries ''
    const dSock = fakeSocket(relay, d.motebitId);
    const s = await submit(relay, p.motebitId, p.motebitId);
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    expect(
      await waitFor(() => taskRequestsIn(dSock.frames).includes(s.body.task_id as string)),
      "the free worker beyond the first 20 listings takes the task",
    ).toBe(true);
  }, 60_000);
});

describe("#923 PR 3a: localFreeFor reads getListingUnitCost's rules", () => {
  it("free ⟺ the price getListingUnitCost reads is 0, per capability and summed", async () => {
    const relay = await newRelay();
    const a = await newAgent(relay);
    await list(relay, a, { caps: [CAP, CAP2], unitCost: 0 });
    const listings: string[] = [
      "[]",
      JSON.stringify([{ capability: CAP, unit_cost: 0 }]),
      JSON.stringify([{ capability: CAP, unit_cost: 0.5 }]),
      JSON.stringify([{ capability: CAP2, unit_cost: 0.5 }]), // CAP unlisted on a priced agent
      JSON.stringify([{ capability: CAP2, unit_cost: 0 }]), // CAP unlisted on a free agent
      JSON.stringify([
        { capability: CAP, unit_cost: 0 },
        { capability: CAP2, unit_cost: 0.25 },
      ]),
      JSON.stringify([null, { capability: CAP, unit_cost: 0.5 }]), // malformed: 0 until PR 6
      "{}",
      "not json",
    ];
    for (const pricing of listings) {
      setRawPricing(relay, a.motebitId, pricing);
      for (const cap of [CAP, CAP2]) {
        expect(localFreeFor(pricing, [cap]), `${pricing} / ${cap}`).toBe(
          getListingUnitCost(relay.moteDb, a.motebitId, cap) === 0,
        );
      }
      expect(localFreeFor(pricing, [CAP, CAP2]), `${pricing} / both`).toBe(
        getListingUnitCost(relay.moteDb, a.motebitId, CAP) === 0 &&
          getListingUnitCost(relay.moteDb, a.motebitId, CAP2) === 0,
      );
      expect(localFreeFor(pricing, []), `${pricing} / summed`).toBe(
        getListingUnitCost(relay.moteDb, a.motebitId) === 0,
      );
    }
    // No listing at all prices at 0 (the stated PR 7 gap).
    relay.moteDb.db
      .prepare("DELETE FROM relay_service_listings WHERE motebit_id = ?")
      .run(a.motebitId);
    expect(getListingUnitCost(relay.moteDb, a.motebitId, CAP)).toBe(0);
    expect(localFreeFor(null, [CAP])).toBe(true);
  });

  it("peerFreeFor: null, absent and unreadable pricing are not free; [] is", () => {
    expect(peerFreeFor(null, [CAP])).toBe(false);
    expect(peerFreeFor(undefined, [CAP])).toBe(false);
    expect(peerFreeFor("[]" as never, [CAP])).toBe(false);
    expect(peerFreeFor([null as never], [CAP])).toBe(false);
    expect(peerFreeFor([], [CAP])).toBe(true);
    expect(
      peerFreeFor([{ capability: CAP2, unit_cost: 0.5, currency: "USD", per: "task" }], [CAP]),
    ).toBe(false);
  });

  it("a routing request is priced 0 by the one reading even when the path agent is priced", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    await list(relay, p, { unitCost: 0.5 });
    const t = submissionTerms(
      relay.moteDb,
      p.motebitId,
      p.motebitId,
      { required_capabilities: [CAP] },
      PLATFORM_FEE_RATE,
    );
    expect(t.ok && t.routingRequest && t.price.grossMicro === 0 && t.pin === null).toBe(true);
  });
});

describe("#923 PR 3a: the boot alarm", () => {
  const alarmLines = () =>
    logLines.filter((l) => l.includes('"straddle.unpinned_priced_entry_present"'));

  it("a relay booting over unpinned priced entries names exactly the census's ids", async () => {
    const t = tempDir("boot-alarm");
    cleanups.push(async () => t.cleanup());
    const path = join(t.dir, "relay.db");
    await seededRelayDbFile(path);
    logLines.length = 0;
    const relay = await createTestRelay({ dbPath: path });
    cleanups.push(() => relay.close());
    const lines = alarmLines();
    expect(lines, "one alarm line at boot").toHaveLength(1);
    const logged = JSON.parse(lines[0]!.trim()) as { count: number; task_ids: string[] };
    expect(logged.count).toBe(COUNTED.length);
    expect([...logged.task_ids].sort()).toEqual(COUNTED.map((c) => c.task_id).sort());
    for (const id of NOT_COUNTED) expect(logged.task_ids).not.toContain(id);
  });

  it("a relay booting over a clear queue raises no alarm", async () => {
    const t = tempDir("boot-alarm-clear");
    cleanups.push(async () => t.cleanup());
    const path = join(t.dir, "relay.db");
    await seededRelayDbFile(path, false);
    logLines.length = 0;
    const relay = await createTestRelay({ dbPath: path });
    cleanups.push(() => relay.close());
    expect(alarmLines()).toEqual([]);
    expect(logLines.filter((l) => l.includes('"straddle.boot_census_failed"'))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The active-peer rule (founder decision 2026-12-19, superseding Q14). With
// NO active federation peer the relay's knowledge is complete: an unmet
// routing request is refused 402 before admission. With an active peer it is
// admitted at price 0 and routing offers it only to a free federated worker,
// or, as in 1.5 until 1.8, to the path agent's own connected device (the
// Phase 2 broadcast; on a self-path request that is the requester's own), or
// to nobody; admission never calls federated discovery.
// ---------------------------------------------------------------------------

/** Make every peer's discovery answer 500 (the transport, not the router). */
function peerDiscoveryDown(): void {
  const inner = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/federation/v1/discover")) return new Response("down", { status: 500 });
    return inner(input, init);
  });
}

describe("#923 PR 3a: the active-peer rule (admission)", () => {
  it("(a) no active peers, only a priced local worker: 402 TASK_P2P_PROOF_REQUIRED before admission", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    const c = await newAgent(relay);
    const cMcp = await recordingServer();
    await list(relay, c, { unitCost: 0.5, endpoint: cMcp.url });
    const s = await submit(relay, p.motebitId, p.motebitId);
    expect(s.status, JSON.stringify(s.body)).toBe(402);
    expect(s.body.code).toBe("TASK_P2P_PROOF_REQUIRED");
    expect(queuedByPrompt(relay, s.prompt)).toBe(0);
    expect(cMcp.requests).toEqual([]);
  });

  it("the self-lister exemption: an active peer whose discovery is down, the requester lists the cap itself: 201", async () => {
    const { relayA } = await peeredPair();
    const p = await newAgent(relayA);
    await list(relayA, p, { unitCost: 0 });
    const c = await newAgent(relayA);
    await list(relayA, c, { unitCost: 0.5, endpoint: "http://127.0.0.1:1/mcp" });
    peerDiscoveryDown();
    const s = await submit(relayA, p.motebitId, p.motebitId);
    expect(s.status, JSON.stringify(s.body)).toBe(201);
  });

  it("a free local worker is read first: an active peer whose discovery is down does not change the outcome (201)", async () => {
    const { relayA } = await peeredPair();
    const p = await newAgent(relayA);
    const d = await newAgent(relayA);
    const dMcp = await recordingServer();
    await list(relayA, d, { unitCost: 0, endpoint: dMcp.url });
    peerDiscoveryDown();
    const s = await submit(relayA, p.motebitId, p.motebitId);
    expect(s.status, JSON.stringify(s.body)).toBe(201);
  });

  it("an active peer answering with only a priced candidate: 201 at price 0, no hold, never forwarded to it", async () => {
    const { relayA, relayB } = await peeredPair();
    const p = await newAgent(relayA);
    const x = await newAgent(relayB);
    await list(relayB, x, { unitCost: 0.5, endpoint: "http://127.0.0.1:1/mcp" });
    const xSock = fakeSocket(relayB, x.motebitId);
    const s = await submit(relayA, p.motebitId, p.motebitId);
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    const taskId = s.body.task_id as string;
    expect(new TaskQueue(relayA.moteDb.db).get(taskId)?.price_snapshot).toBeUndefined();
    expect(allocationRows(relayA, taskId)).toBe(0);
    await sleep(400);
    expect(taskRequestsIn(xSock.frames), "the priced remote is never forwarded it").toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The multi-capability law at every site (cold review, item 2): a worker free
// for CAP but priced for CAP2 is not free for a [CAP, CAP2] request.
// ---------------------------------------------------------------------------

const MIXED = [
  { capability: CAP, unit_cost: 0 },
  { capability: CAP2, unit_cost: 0.5 },
];

describe("#923 PR 3a: multi-capability, free for the first cap but priced for the second", () => {
  it("Phase 3: a registered worker priced for CAP2 is never handed a [CAP, CAP2] routing request by the MCP fallback", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    // Free for both caps but unreachable: keeps the request meetable (201);
    // Phase 1 selects it and cannot route, so Phase 3 runs.
    const g = await newAgent(relay);
    await list(relay, g, { caps: [CAP, CAP2], unitCost: 0 });
    const e = await newAgent(relay);
    const eMcp = await recordingServer();
    await list(relay, e, { caps: [CAP, CAP2], pricing: MIXED, endpoint: eMcp.url });
    const s = await submit(relay, p.motebitId, p.motebitId, {
      required_capabilities: [CAP, CAP2],
    });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    await sleep(400);
    expect(eMcp.requests, "E is priced for CAP2: never forwarded").toEqual([]);
  });

  it("Phase 1 federated: a remote priced for CAP2 is never forwarded a [CAP, CAP2] routing request", async () => {
    const { relayA, relayB } = await peeredPair();
    const p = await newAgent(relayA);
    const d = await newAgent(relayA);
    const dMcp = await recordingServer();
    await list(relayA, d, { caps: [CAP, CAP2], unitCost: 0, endpoint: dMcp.url });
    const c = await newAgent(relayB);
    await list(relayB, c, {
      caps: [CAP, CAP2],
      pricing: MIXED,
      endpoint: "http://127.0.0.1:1/mcp",
    });
    const cSock = fakeSocket(relayB, c.motebitId, [CAP, CAP2]);
    const s = await submit(relayA, p.motebitId, p.motebitId, {
      required_capabilities: [CAP, CAP2],
    });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    expect(await waitFor(() => dMcp.requests.length > 0), "the free local worker takes it").toBe(
      true,
    );
    await sleep(300);
    expect(taskRequestsIn(cSock.frames), "the remote priced for CAP2 is never forwarded").toEqual(
      [],
    );
  });

  it("admission: with only a worker priced for CAP2, a [CAP, CAP2] routing request is refused 402 before admission", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    const c = await newAgent(relay);
    const cMcp = await recordingServer();
    await list(relay, c, { caps: [CAP, CAP2], pricing: MIXED, endpoint: cMcp.url });
    const s = await submit(relay, p.motebitId, p.motebitId, {
      required_capabilities: [CAP, CAP2],
    });
    expect(s.status, JSON.stringify(s.body)).toBe(402);
    expect(s.body.code).toBe("TASK_P2P_PROOF_REQUIRED");
    expect(queuedByPrompt(relay, s.prompt)).toBe(0);
    expect(cMcp.requests).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Stub peers: real `node:http` servers on 127.0.0.1, inserted as
// `relay_peers` rows, so Phase 1's federated discovery runs through the real
// router and the real transport. With an active peer admission admits at 0
// and never calls discovery; Phase 1 forwards only to a free federated worker
// holding every capability (`peerFreeFor`, the origin's all-caps filter).
// ---------------------------------------------------------------------------

type StubHandler = (path: string, body: string, res: ServerResponse) => void;
type TestRelay = Awaited<ReturnType<typeof newRelay>>;

/** A stub peer relay on 127.0.0.1; `handle` answers each request. */
async function stubPeer(
  relay: TestRelay,
  handle: StubHandler,
  state: "active" | "suspended" | "pending" = "active",
): Promise<{ id: string; url: string; requests: Array<{ path: string; body: string }> }> {
  const requests: Array<{ path: string; body: string }> = [];
  const sockets = new Set<Socket>();
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c: Buffer) => {
      body += c.toString("utf8");
    });
    req.on("end", () => {
      requests.push({ path: req.url ?? "", body });
      handle(req.url ?? "", body, res);
    });
  });
  server.on("connection", (s: Socket) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  cleanups.push(
    () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  );
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const id = `stub-peer-${crypto.randomUUID()}`;
  relay.moteDb.db
    .prepare(
      `INSERT INTO relay_peers (peer_relay_id, public_key, endpoint_url, display_name, state, missed_heartbeats, agent_count, trust_score, peered_at, last_heartbeat_at)
       VALUES (?, ?, ?, ?, ?, 0, 0, 0.5, ?, ?)`,
    )
    .run(
      id,
      bytesToHex((await generateKeypair()).publicKey),
      url,
      id,
      state,
      Date.now(),
      Date.now(),
    );
  return { id, url, requests };
}

const reply = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};

/** A discover answer listing `agents` (every other path answers 200 `{}`). */
const discoverAnswer =
  (agents: Array<Record<string, unknown>>): StubHandler =>
  (path, _body, res) => {
    reply(res, 200, path.includes("/federation/v1/discover") ? { agents } : {});
  };

const remoteAgent = (
  caps: string[],
  pricing: Array<{ capability: string; unit_cost: number }> | null,
): Record<string, unknown> => ({
  motebit_id: `remote-${crypto.randomUUID()}`,
  capabilities: caps,
  pricing: pricing?.map((p) => ({ ...p, currency: "USD", per: "task" })) ?? null,
  endpoint_url: "http://127.0.0.1:1/mcp",
  source_relay: "stub",
});

const forwardsTo = (stub: { requests: Array<{ path: string; body: string }> }): string[] =>
  stub.requests.filter((r) => r.path.includes("/federation/v1/task/forward")).map((r) => r.body);

/** A local priced worker C with a recording MCP endpoint. */
async function pricedLocal(relay: TestRelay, caps = [CAP]): Promise<{ requests: string[] }> {
  const c = await newAgent(relay);
  const mcp = await recordingServer();
  await list(relay, c, { caps, unitCost: 0.5, endpoint: mcp.url });
  return mcp;
}

describe("#923 PR 3a: stub peers on the wire (the active-peer rule)", () => {
  it("(b) one active peer offering no worker, only a priced local worker: 201 at price 0, no hold, priced C untouched, nothing forwarded", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    const cMcp = await pricedLocal(relay);
    const peer = await stubPeer(relay, discoverAnswer([]));
    const s = await submit(relay, p.motebitId, p.motebitId);
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    const taskId = s.body.task_id as string;
    expect(new TaskQueue(relay.moteDb.db).get(taskId)?.price_snapshot).toBeUndefined();
    expect(allocationRows(relay, taskId), "no hold").toBe(0);
    await sleep(400);
    expect(cMcp.requests, "the priced local worker is never handed it").toEqual([]);
    expect(forwardsTo(peer), "no free worker at the peer: no forward").toEqual([]);
  });

  it("(c) an active peer offering a free all-caps worker: 201, forwarded to it", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    const cMcp = await pricedLocal(relay, [CAP, CAP2]);
    const free = remoteAgent(
      [CAP, CAP2],
      [
        { capability: CAP, unit_cost: 0 },
        { capability: CAP2, unit_cost: 0 },
      ],
    );
    const peer = await stubPeer(relay, discoverAnswer([free]));
    const s = await submit(relay, p.motebitId, p.motebitId, {
      required_capabilities: [CAP, CAP2],
    });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    expect(await waitFor(() => forwardsTo(peer).length > 0), "forwarded to the free remote").toBe(
      true,
    );
    expect(forwardsTo(peer)[0]).toContain(free.motebit_id as string);
    await sleep(200);
    expect(cMcp.requests).toEqual([]);
  });

  it("(d) an active peer offering only a worker free for CAP and priced for CAP2: 201, never forwarded to it", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    const peer = await stubPeer(
      relay,
      discoverAnswer([
        remoteAgent(
          [CAP, CAP2],
          [
            { capability: CAP, unit_cost: 0 },
            { capability: CAP2, unit_cost: 0.5 },
          ],
        ),
      ]),
    );
    const s = await submit(relay, p.motebitId, p.motebitId, {
      required_capabilities: [CAP, CAP2],
    });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    expect(allocationRows(relay, s.body.task_id as string)).toBe(0);
    await sleep(400);
    expect(forwardsTo(peer), "priced for CAP2: never forwarded").toEqual([]);
  });

  it("(e) a SUSPENDED-only peer counts as no active peers: 402 before admission", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    await pricedLocal(relay);
    await stubPeer(relay, discoverAnswer([]), "suspended");
    const s = await submit(relay, p.motebitId, p.motebitId);
    expect(s.status, JSON.stringify(s.body)).toBe(402);
    expect(s.body.code).toBe("TASK_P2P_PROOF_REQUIRED");
    expect(queuedByPrompt(relay, s.prompt)).toBe(0);
  });

  it("(e') a PENDING-only peer (peering not confirmed) counts as no active peers: 402 before admission", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    await pricedLocal(relay);
    await stubPeer(relay, discoverAnswer([]), "pending");
    const s = await submit(relay, p.motebitId, p.motebitId);
    expect(s.status, JSON.stringify(s.body)).toBe(402);
    expect(s.body.code).toBe("TASK_P2P_PROOF_REQUIRED");
    expect(queuedByPrompt(relay, s.prompt)).toBe(0);
  });

  it("mixed peers: one refuses, another answers with a free remote — 201, forwarded to the free remote, priced local C untouched", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    const cMcp = await pricedLocal(relay);
    await stubPeer(relay, (_path, _body, res) => {
      reply(res, 500, { error: "down" });
    });
    const free = remoteAgent([CAP], [{ capability: CAP, unit_cost: 0 }]);
    const good = await stubPeer(relay, discoverAnswer([free]));
    const s = await submit(relay, p.motebitId, p.motebitId);
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    expect(await waitFor(() => forwardsTo(good).length > 0)).toBe(true);
    expect(forwardsTo(good)[0]).toContain(free.motebit_id as string);
    await sleep(200);
    expect(cMcp.requests, "the priced local worker is never handed the task").toEqual([]);
  });

  it("all-caps membership at the origin: a free remote holding only CAP is never forwarded a [CAP, CAP2] request (201)", async () => {
    const relay = await newRelay();
    const p = await newAgent(relay);
    await pricedLocal(relay, [CAP, CAP2]);
    const peer = await stubPeer(relay, discoverAnswer([remoteAgent([CAP], [])]));
    const s = await submit(relay, p.motebitId, p.motebitId, {
      required_capabilities: [CAP, CAP2],
    });
    expect(s.status, JSON.stringify(s.body)).toBe(201);
    await sleep(400);
    expect(forwardsTo(peer), "the CAP-only remote is never forwarded it").toEqual([]);
  });
});
