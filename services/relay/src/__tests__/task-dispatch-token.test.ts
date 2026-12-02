/**
 * Task admission — the relay-signed `task:dispatch` artifact
 * (docs/doctrine/task-admission.md).
 *
 * Three things must hold or a priced worker cannot tell an admitted task
 * from a stranger's request:
 *   1. the mint helper produces a token that verifies under the relay key
 *      with `aud` task:dispatch, `mid` = worker, `sub` = task id, short TTL;
 *   2. every MCP forward carries it in the `motebit_task` arguments;
 *   3. the submission response returns it for the submission target, so a
 *      delegator calling the worker directly presents the same artifact.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { SyncRelay } from "../index.js";
// eslint-disable-next-line no-restricted-imports -- tests need direct keypair generation
import { generateKeypair, bytesToHex, hexToBytes, verifySignedToken } from "@motebit/encryption";
import { parseTokenPayloadUnsafe } from "../auth.js";
import type { RelayIdentity } from "../federation.js";
import {
  forwardTaskViaMcp,
  mintRelayMcpBearer,
  mintTaskDispatchToken,
  taskPromptDigest,
  TASK_DISPATCH_TOKEN_TTL_MS,
} from "../task-routing.js";
import { getListingUnitCost, refreshDispatchTokenOnReplay } from "../tasks.js";
import {
  createTestRelay,
  createAgent,
  buildP2pPaymentProof,
  JSON_AUTH,
  jsonAuthWithIdempotency,
  holderWroteSettlementAddresses,
} from "./test-helpers.js";
import { toMicro } from "../accounts.js";

const WORKER_SOLANA_ADDR = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgHkv";
// Fixed ports below the ephemeral range (feedback_test_fixed_ports_below_ephemeral).
const FORWARD_PORT = 18951;
const ROUTE_PORT = 18952;

interface CapturedCall {
  method?: string;
  params?: { name?: string; arguments?: Record<string, unknown> };
}

/** Records every JSON-RPC body the worker's MCP surface receives. */
function capturingWorker(port: number): {
  server: Server;
  bodies: CapturedCall[];
  headers: Array<{ authorization?: string }>;
} {
  const bodies: CapturedCall[] = [];
  const headers: Array<{ authorization?: string }> = [];
  const server = createServer((req, res) => {
    if (req.method === "POST") headers.push({ authorization: req.headers.authorization });
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString();
      if (raw) {
        try {
          bodies.push(JSON.parse(raw) as CapturedCall);
        } catch {
          /* /health GET has no body */
        }
      }
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
    });
  });
  server.listen(port, "127.0.0.1");
  return { server, bodies, headers };
}

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return cond();
}

function setTrust(
  db: import("@motebit/persistence").DatabaseDriver,
  fromId: string,
  toId: string,
): void {
  db.prepare(
    `INSERT OR REPLACE INTO agent_trust
     (motebit_id, remote_motebit_id, trust_level, interaction_count, first_seen_at, last_seen_at)
     VALUES (?, ?, 'verified', 10, ?, ?)`,
  ).run(fromId, toId, Date.now(), Date.now());
}

describe("mintTaskDispatchToken", () => {
  it("verifies under the relay key with aud task:dispatch, mid = worker, sub = task id, short TTL", async () => {
    const kp = await generateKeypair();
    const relayIdentity: RelayIdentity = {
      relayMotebitId: "relay-test",
      publicKey: kp.publicKey,
      privateKey: kp.privateKey,
      publicKeyHex: bytesToHex(kp.publicKey),
      did: "did:key:relay-test",
    };
    const token = await mintTaskDispatchToken(relayIdentity, "worker-1", "task-1", "do the thing");
    const payload = await verifySignedToken(token, kp.publicKey);
    expect(payload).not.toBeNull();
    expect(payload!.aud).toBe("task:dispatch");
    expect(payload!.mid).toBe("worker-1");
    expect(payload!.sub).toBe("task-1");
    expect(payload!.digest).toBe(await taskPromptDigest("do the thing"));
    expect(payload!.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(payload!.did).toBe("did:key:relay-test");
    expect(payload!.exp - payload!.iat).toBe(TASK_DISPATCH_TOKEN_TTL_MS);
    expect(TASK_DISPATCH_TOKEN_TTL_MS).toBeLessThanOrEqual(15 * 60 * 1000);
    // Not verifiable under any other key — the pinned relay key is the trust root.
    const other = await generateKeypair();
    expect(await verifySignedToken(token, other.publicKey)).toBeNull();
  });
});

describe("forwardTaskViaMcp carries the dispatch token", () => {
  let server: Server | undefined;
  afterEach(async () => {
    if (server) await new Promise<void>((r) => server!.close(() => r()));
    server = undefined;
  });

  it("puts dispatch_token beside relay_task_id in the motebit_task arguments", async () => {
    const w = capturingWorker(FORWARD_PORT);
    server = w.server;
    const logger = { info: () => {}, warn: () => {} };
    let minted = 0;
    await forwardTaskViaMcp(
      `http://127.0.0.1:${FORWARD_PORT}`,
      "task-77",
      "do it",
      "worker-77",
      new Map(),
      logger,
      "master",
      undefined,
      "disp.token",
      { allowPrivateNetwork: true },
      async () => `relay.bearer.${++minted}`,
    );
    const call = w.bodies.find((b) => b.method === "tools/call");
    expect(call?.params?.name).toBe("motebit_task");
    expect(call?.params?.arguments).toEqual({
      prompt: "do it",
      relay_task_id: "task-77",
      dispatch_token: "disp.token",
    });
    // The relay authenticates AS ITSELF with a bearer minted fresh for EVERY
    // request (#981) — never the dispatch token, never the master token
    // passed positionally.
    expect(w.headers.map((h) => h.authorization)).toEqual(
      w.headers.map((_, i) => `Bearer motebit:relay.bearer.${i + 1}`),
    );
    for (const h of w.headers) {
      expect(h.authorization).not.toContain("disp.token");
      expect(h.authorization).not.toContain("master");
    }
    expect(w.headers.length).toBe(3); // initialize, initialized, tools/call
  });

  it("#981: the relay's bearer is an mcp:call token bound to the worker, signed by the relay key, one per request", async () => {
    const relayKp = await generateKeypair();
    const identity: RelayIdentity = {
      relayMotebitId: "relay-981",
      publicKey: relayKp.publicKey,
      privateKey: relayKp.privateKey,
      publicKeyHex: bytesToHex(relayKp.publicKey),
      did: "did:key:relay-981",
    };
    const a = await mintRelayMcpBearer(identity, "worker-981");
    const b = await mintRelayMcpBearer(identity, "worker-981");
    const pa = await verifySignedToken(a, relayKp.publicKey);
    const pb = await verifySignedToken(b, relayKp.publicKey);
    expect(pa?.aud).toBe("mcp:call");
    expect(pa?.sub).toBe("worker-981");
    expect(pa?.mid).toBe("relay-981");
    expect(pa?.did).toBe("did:key:relay-981");
    expect(pa!.exp - pa!.iat).toBeLessThanOrEqual(60_000);
    expect(pa?.jti).not.toBe(pb?.jti);
  });

  it("refuses to forward at all without a bearer minter (there is nothing to authenticate with)", async () => {
    const w = capturingWorker(FORWARD_PORT);
    server = w.server;
    const warns: Array<{ msg: string; reason?: unknown }> = [];
    const logger = {
      info: () => {},
      warn: (m: string, ctx: Record<string, unknown>) => warns.push({ msg: m, reason: ctx.reason }),
    };
    await forwardTaskViaMcp(
      `http://127.0.0.1:${FORWARD_PORT}`,
      "task-79",
      "do it",
      "worker-79",
      new Map(),
      logger,
      "master",
      undefined,
      "disp.token",
      { allowPrivateNetwork: true },
    );
    expect(w.bodies).toHaveLength(0);
    expect(w.headers).toHaveLength(0);
    expect(warns).toContainEqual({ msg: "task.mcp_forward_refused", reason: "no_relay_bearer" });
  });

  it("refuses to forward at all without a dispatch token (there is nothing to authenticate with)", async () => {
    const w = capturingWorker(FORWARD_PORT);
    server = w.server;
    const warns: string[] = [];
    const logger = { info: () => {}, warn: (m: string) => warns.push(m) };
    await forwardTaskViaMcp(
      `http://127.0.0.1:${FORWARD_PORT}`,
      "task-78",
      "do it",
      "worker-78",
      new Map(),
      logger,
      "master",
      undefined,
      undefined,
      { allowPrivateNetwork: true },
      async () => "relay.bearer",
    );
    expect(w.bodies).toHaveLength(0);
    expect(warns).toContain("task.mcp_forward_refused");
  });
});

describe("getListingUnitCost — an unlisted capability never prices a priced worker at 0", () => {
  it("prices an unknown capability at the listing ceiling; a listed one at its own price; unpriced stays 0", async () => {
    const relay = await createTestRelay();
    try {
      const w = await createAgent(relay, bytesToHex((await generateKeypair()).publicKey));
      await relay.app.request(`/api/v1/agents/${w.motebitId}/listing`, {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({
          capabilities: ["web_search", "read_url"],
          pricing: [
            { capability: "web_search", unit_cost: 0.05, currency: "USD", per: "task" },
            { capability: "read_url", unit_cost: 0.5, currency: "USD", per: "task" },
          ],
          sla: { max_latency_ms: 5000, availability_guarantee: 0.99 },
          description: "priced",
        }),
      });
      expect(getListingUnitCost(relay.moteDb, w.motebitId, "web_search")).toBe(0.05);
      expect(getListingUnitCost(relay.moteDb, w.motebitId, "bogus")).toBe(0.5);
      expect(getListingUnitCost(relay.moteDb, w.motebitId)).toBeCloseTo(0.55);

      const free = await createAgent(relay, bytesToHex((await generateKeypair()).publicKey));
      await relay.app.request(`/api/v1/agents/${free.motebitId}/listing`, {
        method: "POST",
        headers: JSON_AUTH,
        body: JSON.stringify({
          capabilities: ["echo"],
          pricing: [{ capability: "echo", unit_cost: 0, currency: "USD", per: "task" }],
          sla: { max_latency_ms: 5000, availability_guarantee: 0.99 },
          description: "free",
        }),
      });
      expect(getListingUnitCost(relay.moteDb, free.motebitId, "bogus")).toBe(0);
    } finally {
      await relay.close();
    }
  });
});

describe("POST /agent/:worker/task — one presenter per admission", () => {
  let relay: SyncRelay;
  let delegator: { motebitId: string };
  let worker: { motebitId: string };
  const servers: Server[] = [];

  beforeEach(async () => {
    relay = await createTestRelay();
    worker = await createAgent(relay, bytesToHex((await generateKeypair()).publicKey));
    delegator = await createAgent(relay, bytesToHex((await generateKeypair()).publicKey));
  });
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
    await relay.close();
  });

  async function registerWorker(endpointUrl: string): Promise<void> {
    await relay.app.request("/api/v1/agents/register", {
      method: "POST",
      headers: JSON_AUTH,
      body: JSON.stringify({
        motebit_id: worker.motebitId,
        endpoint_url: endpointUrl,
        capabilities: ["web_search"],
        settlement_address: WORKER_SOLANA_ADDR,
        settlement_modes: "relay,p2p",
      }),
    });
    holderWroteSettlementAddresses(relay);
    await relay.app.request(`/api/v1/agents/${worker.motebitId}/listing`, {
      method: "POST",
      headers: JSON_AUTH,
      body: JSON.stringify({
        capabilities: ["web_search"],
        pricing: [{ capability: "web_search", unit_cost: 0.5, currency: "USD", per: "task" }],
        sla: { max_latency_ms: 5000, availability_guarantee: 0.99 },
        description: "dispatch token test worker",
        pay_to_address: WORKER_SOLANA_ADDR,
      }),
    });
    setTrust(relay.moteDb.db, delegator.motebitId, worker.motebitId);
  }

  async function submitPinnedPaid(prompt: string): Promise<Response> {
    const proof = buildP2pPaymentProof(relay, {
      workerAddress: WORKER_SOLANA_ADDR,
      unitCostMicro: toMicro(0.5),
    });
    return relay.app.request(`/agent/${delegator.motebitId}/task`, {
      method: "POST",
      headers: { ...jsonAuthWithIdempotency(), "Idempotency-Key": proof.tx_hash },
      body: JSON.stringify({
        prompt,
        submitted_by: delegator.motebitId,
        target_agent: worker.motebitId,
        settlement_mode: "p2p",
        payment_proof: proof,
        required_capabilities: ["web_search"],
      }),
    });
  }

  it("relay-routed: the forward carries a token bound to the pinned worker + prompt, and the submitter gets NONE", async () => {
    const w = capturingWorker(ROUTE_PORT);
    servers.push(w.server);
    await registerWorker(`http://127.0.0.1:${ROUTE_PORT}/mcp`);

    const res = await submitPinnedPaid("admission probe");
    expect(res.status).toBe(201);
    const body = (await res.json()) as { task_id: string; dispatch_token?: string };
    expect(body.dispatch_token).toBeUndefined();

    const arrived = await waitFor(() => w.bodies.some((b) => b.method === "tools/call"), 5000);
    expect(arrived).toBe(true);
    const call = w.bodies.find((b) => b.method === "tools/call")!;
    expect(call.params?.arguments?.relay_task_id).toBe(body.task_id);
    const fwdPayload = await verifySignedToken(
      call.params?.arguments?.dispatch_token as string,
      hexToBytes(relay.relayIdentity.publicKeyHex),
    );
    expect(fwdPayload?.aud).toBe("task:dispatch");
    expect(fwdPayload?.mid).toBe(worker.motebitId);
    expect(fwdPayload?.sub).toBe(body.task_id);
    expect(fwdPayload?.digest).toBe(await taskPromptDigest("admission probe"));
  });

  it("unroutable paid worker: the submitter gets a token bound to the PINNED worker (not the URL agent)", async () => {
    // Registered, then the registry row EXPIRES: no WebSocket and no live
    // endpoint → Phase 0 logs task.p2p_pinned_unroutable and leaves the task
    // pending, so the submitter is the one presenter.
    await registerWorker(`http://127.0.0.1:${ROUTE_PORT}/mcp`);
    relay.moteDb.db
      .prepare("UPDATE agent_registry SET expires_at = 0 WHERE motebit_id = ?")
      .run(worker.motebitId);
    const res = await submitPinnedPaid("direct presentation");
    expect(res.status).toBe(201);
    const body = (await res.json()) as { task_id: string; dispatch_token?: string };
    expect(typeof body.dispatch_token).toBe("string");
    const payload = await verifySignedToken(
      body.dispatch_token!,
      hexToBytes(relay.relayIdentity.publicKeyHex),
    );
    expect(payload?.mid).toBe(worker.motebitId);
    expect(payload?.sub).toBe(body.task_id);
    expect(payload?.digest).toBe(await taskPromptDigest("direct presentation"));
  });

  it("plain unrouted submission: token bound to the URL worker", async () => {
    const res = await relay.app.request(`/agent/${worker.motebitId}/task`, {
      method: "POST",
      headers: jsonAuthWithIdempotency(),
      body: JSON.stringify({ prompt: "hello", submitted_by: worker.motebitId }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { task_id: string; dispatch_token?: string };
    const payload = await verifySignedToken(
      body.dispatch_token!,
      hexToBytes(relay.relayIdentity.publicKeyHex),
    );
    expect(payload?.mid).toBe(worker.motebitId);
    expect(payload?.sub).toBe(body.task_id);
  });
});

describe("idempotent replay re-mints an aged-out dispatch token for a receiptless task (relay half of the retry gap)", () => {
  let relay: SyncRelay;
  let worker: { motebitId: string; deviceId: string };
  beforeEach(async () => {
    relay = await createTestRelay();
    worker = await createAgent(relay, bytesToHex((await generateKeypair()).publicKey));
  });
  afterEach(async () => {
    vi.useRealTimers();
    await relay.close();
  });

  const relayKey = () => hexToBytes(relay.relayIdentity.publicKeyHex);

  it("route: the same Idempotency-Key 16 minutes later returns the SAME task id with a FRESH token (same sub + digest, later exp)", async () => {
    const key = crypto.randomUUID();
    const submit = () =>
      relay.app.request(`/agent/${worker.motebitId}/task`, {
        method: "POST",
        headers: { ...jsonAuthWithIdempotency(), "Idempotency-Key": key },
        body: JSON.stringify({ prompt: "hello", submitted_by: worker.motebitId }),
      });
    const first = (await (await submit()).json()) as { task_id: string; dispatch_token: string };
    const firstPayload = await verifySignedToken(first.dispatch_token, relayKey());
    expect(firstPayload?.sub).toBe(first.task_id);

    // Only the clock moves — past the 15-minute TTL, inside the 24-hour window.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + TASK_DISPATCH_TOKEN_TTL_MS + 60_000);

    const replay = (await (await submit()).json()) as { task_id: string; dispatch_token: string };
    expect(replay.task_id).toBe(first.task_id);
    expect(replay.dispatch_token).not.toBe(first.dispatch_token);
    // The old token is dead now; the new one verifies and admits the SAME work.
    expect(await verifySignedToken(first.dispatch_token, relayKey())).toBeNull();
    const fresh = await verifySignedToken(replay.dispatch_token, relayKey());
    expect(fresh?.sub).toBe(first.task_id);
    expect(fresh?.mid).toBe(worker.motebitId);
    expect(fresh?.digest).toBe(firstPayload?.digest);
    expect(fresh!.exp).toBeGreaterThan(firstPayload!.exp);
  });

  it("route: a replay inside the TTL returns the original token untouched", async () => {
    const key = crypto.randomUUID();
    const submit = () =>
      relay.app.request(`/agent/${worker.motebitId}/task`, {
        method: "POST",
        headers: { ...jsonAuthWithIdempotency(), "Idempotency-Key": key },
        body: JSON.stringify({ prompt: "hello", submitted_by: worker.motebitId }),
      });
    const first = (await (await submit()).json()) as { dispatch_token: string };
    const replay = (await (await submit()).json()) as { dispatch_token: string };
    expect(replay.dispatch_token).toBe(first.dispatch_token);
  });

  it("helper: a task that already has a receipt, one that aged out of the queue, and a body without a token are all replayed untouched", async () => {
    const kp = await generateKeypair();
    const rid: RelayIdentity = {
      relayMotebitId: "relay-test",
      publicKey: kp.publicKey,
      publicKeyHex: bytesToHex(kp.publicKey),
      privateKey: kp.privateKey,
      did: "did:key:relay-test",
    };
    const expired = await mintTaskDispatchToken(rid, worker.motebitId, "t-1", "p");
    const past = () => Date.now() + TASK_DISPATCH_TOKEN_TTL_MS + 1;
    const base = { task_id: "t-1", status: "pending", dispatch_token: expired };
    const deps = (entry: unknown) => ({
      taskQueue: { get: () => entry as never },
      relayIdentity: rid,
      parseTokenPayloadUnsafe,
      now: past,
    });
    // Receipt present ⇒ untouched.
    const done = await refreshDispatchTokenOnReplay(
      base,
      deps({
        task: { prompt: "p", status: "completed" },
        receipt: { task_id: "t-1" },
      }),
    );
    expect(done.dispatch_token).toBe(expired);
    // Aged out of the queue ⇒ untouched.
    expect((await refreshDispatchTokenOnReplay(base, deps(undefined))).dispatch_token).toBe(
      expired,
    );
    // No token ⇒ untouched.
    const noToken = { task_id: "t-1", status: "pending" };
    expect(
      await refreshDispatchTokenOnReplay(
        noToken,
        deps({ task: { prompt: "p", status: "pending" } }),
      ),
    ).toEqual(noToken);
    // Receiptless + expired ⇒ fresh token, same sub, same digest.
    const fresh = await refreshDispatchTokenOnReplay(
      base,
      deps({ task: { prompt: "p", status: "pending" } }),
    );
    expect(fresh.dispatch_token).not.toBe(expired);
    const a = parseTokenPayloadUnsafe(expired)! as { sub?: string; exp?: number; digest?: string };
    const b = parseTokenPayloadUnsafe(fresh.dispatch_token as string)! as {
      sub?: string;
      exp?: number;
      digest?: string;
    };
    expect(b.sub).toBe(a.sub);
    expect((b as { digest?: string }).digest).toBe((a as { digest?: string }).digest);
    expect(b.exp!).toBeGreaterThan(a.exp!);
  });
});
