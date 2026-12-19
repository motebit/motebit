/**
 * Fixtures for `executor-is-priced-worker.test.ts` (#923 CP1).
 *
 * Copied in shape from `pinned-target-only-executor.test.ts` (the listing,
 * socket, MCP-recording and peering helpers), widened to price a listing per
 * capability, plus `knownDefect`: the anti-vacuity wrapper every `it.fails`
 * cell in the CP1 file goes through.
 */
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import {
  generateKeypair,
  bytesToHex,
  signExecutionReceipt,
  hash as sha256,
  // eslint-disable-next-line no-restricted-imports -- tests need direct keypair generation
} from "@motebit/encryption";
import type { SyncRelay } from "../index.js";
import {
  AUTH_HEADER,
  JSON_AUTH,
  createAgent,
  createTestRelay,
  holderWroteSettlementAddresses,
} from "./test-helpers.js";
import { operatorConfirm } from "./federation-messages.js";

// ---------------------------------------------------------------------------
// The anti-vacuity wrapper
// ---------------------------------------------------------------------------

/**
 * `MOTEBIT_CP1_CELLS_AS_IT=1` runs every `knownDefect` cell as a plain `it`,
 * so a reviewer (or the fixing PR) sees the exact assertion each cell fails
 * on today. Unset, the cells are `it.fails`.
 */
const CELLS_AS_IT = process.env.MOTEBIT_CP1_CELLS_AS_IT === "1";

/** Runs a cell's behavioural assertions; only a failure in here counts. */
export type Verdict = (assertions: () => void | Promise<void>) => Promise<void>;

/**
 * A cell that main fails. Registered as `it.fails`, but a failure counts
 * ONLY when it is an assertion failure raised inside the cell's `verdict`:
 * any other throw (a setup error, a missing fixture, a typo, a non-201
 * arrange step) makes the `it.fails` resolve, which turns it RED. So the
 * cell can never be "passing" because its body broke for the wrong reason,
 * and it can never be green while main lacks the defect it names.
 *
 * A HANG is the same wrong reason: vitest's own timeout rejects from outside
 * this guard, which `it.fails` would count as the expected failure. So the
 * body races an internal deadline `DEADLINE_MARGIN_MS` below the test
 * timeout; on expiry the cell logs the vacuity line and resolves (RED).
 */
const DEADLINE_MARGIN_MS = 3_000;
class CellDeadline extends Error {}

export function knownDefect(
  title: string,
  body: (verdict: Verdict) => Promise<void>,
  timeout = 20_000,
): void {
  const run = async (): Promise<void> => {
    let atVerdict: unknown = undefined;
    const verdict: Verdict = async (assertions) => {
      try {
        await assertions();
      } catch (err) {
        atVerdict = err;
        throw err;
      }
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new CellDeadline(
              `no outcome within ${timeout - DEADLINE_MARGIN_MS} ms (a hang is not the defect)`,
            ),
          ),
        timeout - DEADLINE_MARGIN_MS,
      );
    });
    try {
      await Promise.race([body(verdict), deadline]);
    } catch (err) {
      const assertion =
        err instanceof Error &&
        (err.name === "AssertionError" || err.constructor.name === "AssertionError");
      if (err === atVerdict && assertion) throw err;
      const reason = err instanceof Error ? err.message : String(err);
      if (CELLS_AS_IT)
        throw new Error(`VACUOUS (failed outside its verdict): ${reason}`, { cause: err });
      // Resolving makes `it.fails` red: this cell failed for the wrong reason.
      process.stderr.write(`[CP1 vacuity guard] ${title}: failed outside its verdict: ${reason}\n`);
    } finally {
      clearTimeout(timer);
    }
  };
  (CELLS_AS_IT ? it : it.fails)(title, run, timeout);
}

// ---------------------------------------------------------------------------
// Relays, agents, listings
// ---------------------------------------------------------------------------

export type Kp = Awaited<ReturnType<typeof generateKeypair>>;
export interface Agent {
  motebitId: string;
  deviceId: string;
  kp: Kp;
}

export const CAP = "web_search";
export const CAP2 = "read_url";
export const CAP3 = "summarize";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export async function waitFor(pred: () => boolean, ms = 3000): Promise<boolean> {
  const t = Date.now();
  while (!pred()) {
    if (Date.now() - t > ms) return false;
    await sleep(20);
  }
  return true;
}

export const cleanups: Array<() => Promise<void>> = [];
export async function runCleanups(): Promise<void> {
  for (const c of cleanups.splice(0).reverse()) await c().catch(() => {});
  vi.unstubAllGlobals();
}

export async function newRelay(
  overrides?: Parameters<typeof createTestRelay>[0],
): Promise<SyncRelay> {
  const relay = await createTestRelay(overrides);
  cleanups.push(() => relay.close());
  return relay;
}

export async function newAgent(relay: SyncRelay): Promise<Agent> {
  const kp = await generateKeypair();
  const { motebitId, deviceId } = await createAgent(relay, bytesToHex(kp.publicKey));
  return { motebitId, deviceId, kp };
}

/** A request-recording HTTP server standing in for a worker's MCP surface. */
export function recordingServer(): Promise<{ url: string; requests: string[] }> {
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url ?? ""}`);
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} }));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
      const port = (server.address() as AddressInfo).port;
      resolve({ url: `http://127.0.0.1:${port}/mcp`, requests });
    });
  });
}

export interface ListOpts {
  /** Registered capabilities (default `[CAP]`). */
  caps?: string[];
  /** Listing pricing entries; default: every cap at `unitCost` (default 0). */
  pricing?: Array<{ capability: string; unit_cost: number }>;
  unitCost?: number;
  /** MCP endpoint; none = a socket-only agent (the registry row carries ''). */
  endpoint?: string;
  settlementAddress?: string;
  payTo?: string;
  /** Register only — leave no listing row at all. */
  noListing?: boolean;
}

/** Register `agent` on the discovery shelf, with a listing priced per `opts`. */
export async function list(relay: SyncRelay, agent: Agent, opts: ListOpts = {}): Promise<void> {
  const caps = opts.caps ?? [CAP];
  const reg = await relay.app.request("/api/v1/agents/register", {
    method: "POST",
    headers: JSON_AUTH,
    body: JSON.stringify({
      motebit_id: agent.motebitId,
      endpoint_url: opts.endpoint ?? "http://127.0.0.1:1/mcp",
      capabilities: caps,
      public_key: bytesToHex(agent.kp.publicKey),
      ...(opts.settlementAddress != null
        ? { settlement_address: opts.settlementAddress, settlement_modes: "relay,p2p" }
        : {}),
    }),
  });
  holderWroteSettlementAddresses(relay);
  expect(reg.status, "arrange: registered").toBeLessThan(300);
  if (opts.endpoint == null) {
    relay.moteDb.db
      .prepare("UPDATE agent_registry SET endpoint_url = '' WHERE motebit_id = ?")
      .run(agent.motebitId);
  }
  if (opts.noListing) {
    relay.moteDb.db
      .prepare("DELETE FROM relay_service_listings WHERE motebit_id = ?")
      .run(agent.motebitId);
    return;
  }
  const pricing = (
    opts.pricing ?? caps.map((c) => ({ capability: c, unit_cost: opts.unitCost ?? 0 }))
  ).map((p) => ({ ...p, currency: "USD", per: "task" }));
  const listing = await relay.app.request(`/api/v1/agents/${agent.motebitId}/listing`, {
    method: "POST",
    headers: JSON_AUTH,
    body: JSON.stringify({
      capabilities: caps,
      pricing,
      sla: { max_latency_ms: 5000, availability_guarantee: 0.99 },
      description: "executor-is-priced-worker agent",
      ...(opts.payTo != null ? { pay_to_address: opts.payTo } : {}),
    }),
  });
  expect(listing.status, "arrange: listed").toBeLessThan(300);
}

/** Overwrite an agent's stored listing pricing with raw text (a malformed listing). */
export function setRawPricing(relay: SyncRelay, motebitId: string, raw: string): void {
  const n = relay.moteDb.db
    .prepare("UPDATE relay_service_listings SET pricing = ? WHERE motebit_id = ?")
    .run(raw, motebitId).changes;
  expect(n, "arrange: the listing row exists to corrupt").toBeGreaterThan(0);
}

/** Trust edges so `to` ranks well from every self the router may use. */
export function trust(relay: SyncRelay, from: string[], to: string): void {
  for (const f of from) {
    relay.moteDb.db
      .prepare(
        `INSERT OR REPLACE INTO agent_trust
         (motebit_id, remote_motebit_id, trust_level, interaction_count, successful_tasks, failed_tasks, first_seen_at, last_seen_at)
         VALUES (?, ?, 'verified', 20, 20, 0, ?, ?)`,
      )
      .run(f, to, Date.now() - 86_400_000, Date.now());
  }
}

/** A fake OPEN socket for `motebitId`, announcing `caps`; records every frame. */
export function fakeSocket(
  relay: SyncRelay,
  motebitId: string,
  caps: string[] = [CAP],
): { frames: string[] } {
  const frames: string[] = [];
  const ws = { readyState: 1, send: (f: string) => frames.push(f), close: () => {} };
  const peers = relay.connections.get(motebitId) ?? [];
  peers.push({ ws: ws as never, deviceId: `dev-${motebitId}`, capabilities: caps } as never);
  relay.connections.set(motebitId, peers);
  return { frames };
}

export const taskRequestsIn = (frames: string[]): string[] =>
  frames
    .map((f) => JSON.parse(f) as { type: string; task?: { task_id: string } })
    .filter((m) => m.type === "task_request")
    .map((m) => m.task!.task_id);

export function routesOf(relay: SyncRelay, taskId: string): string[] {
  return (
    relay.moteDb.db
      .prepare("SELECT executor_id FROM relay_task_routes WHERE task_id = ?")
      .all(taskId) as Array<{ executor_id: string }>
  ).map((r) => r.executor_id);
}

export function queuedByPrompt(relay: SyncRelay, prompt: string): number {
  return (
    relay.moteDb.db
      .prepare("SELECT COUNT(*) AS n FROM relay_task_queue WHERE prompt = ?")
      .get(prompt) as {
      n: number;
    }
  ).n;
}

export function allocationsFor(relay: SyncRelay, taskId: string): number {
  return (
    relay.moteDb.db
      .prepare("SELECT COUNT(*) AS n FROM relay_allocations WHERE task_id = ?")
      .get(taskId) as {
      n: number;
    }
  ).n;
}

export function settlementPayees(relay: SyncRelay, taskId: string): string[] {
  return (
    relay.moteDb.db
      .prepare("SELECT motebit_id FROM relay_settlements WHERE task_id = ?")
      .all(taskId) as Array<{ motebit_id: string }>
  ).map((r) => r.motebit_id);
}

export function balanceOf(relay: SyncRelay, motebitId: string): number {
  const row = relay.moteDb.db
    .prepare("SELECT balance FROM relay_accounts WHERE motebit_id = ?")
    .get(motebitId) as { balance: number } | undefined;
  return row?.balance ?? 0;
}

/** Decode a dispatch token's claims (no verification; the test reads `mid`). */
export function tokenMid(token: unknown): string | undefined {
  if (typeof token !== "string") return undefined;
  const [payload] = token.split(".");
  try {
    return (JSON.parse(Buffer.from(payload!, "base64url").toString("utf8")) as { mid?: string })
      .mid;
  } catch {
    return undefined;
  }
}

export interface Submitted {
  status: number;
  body: Record<string, unknown>;
  prompt: string;
}

/**
 * POST `/agent/<path>/task` under the master token. `submittedBy` undefined
 * sends no `submitted_by` (operator shape B).
 */
export async function submit(
  relay: SyncRelay,
  pathAgentId: string,
  submittedBy: string | undefined,
  extra: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<Submitted> {
  const prompt = `cp1 ${crypto.randomUUID()}`;
  const res = await relay.app.request(`/agent/${pathAgentId}/task`, {
    method: "POST",
    headers: { ...JSON_AUTH, "Idempotency-Key": crypto.randomUUID(), ...headers },
    body: JSON.stringify({
      prompt,
      ...(submittedBy != null ? { submitted_by: submittedBy } : {}),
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

export async function signedReceiptBy(
  signer: Agent,
  taskId: string,
  prompt: string,
  extra: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
  const enc = new TextEncoder();
  const result = `done by ${signer.motebitId}`;
  return (await signExecutionReceipt(
    {
      task_id: taskId,
      relay_task_id: taskId,
      motebit_id: signer.motebitId as never,
      device_id: signer.deviceId as never,
      public_key: bytesToHex(signer.kp.publicKey),
      submitted_at: Date.now() - 1000,
      completed_at: Date.now(),
      status: "completed" as const,
      result,
      tools_used: [],
      memories_formed: 0,
      prompt_hash: await sha256(enc.encode(prompt)),
      result_hash: await sha256(enc.encode(result)),
      ...extra,
    },
    signer.kp.privateKey,
  )) as unknown as Record<string, unknown>;
}

export async function postResult(
  relay: SyncRelay,
  pathAgentId: string,
  taskId: string,
  receipt: Record<string, unknown>,
): Promise<number> {
  const res = await relay.app.request(`/agent/${pathAgentId}/task/${taskId}/result`, {
    method: "POST",
    headers: JSON_AUTH,
    body: JSON.stringify(receipt),
  });
  return res.status;
}

// ---------------------------------------------------------------------------
// Federation
// ---------------------------------------------------------------------------

export const URL_A = "http://relay-a.test:3000";
export const URL_B = "http://relay-b.test:3001";

/**
 * Route relay-to-relay `fetch` calls to the right in-process relay. `rewrite`
 * may edit a peer's JSON response (a discover response is not signed).
 */
export function installFederationFetch(
  relays: Record<string, SyncRelay>,
  rewrite?: (url: string, json: Record<string, unknown>) => Record<string, unknown>,
): void {
  const originalFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    for (const [base, relay] of Object.entries(relays)) {
      if (url.startsWith(base)) {
        const res = (await relay.app.request(url.slice(base.length), {
          method: init?.method ?? "GET",
          headers: init?.headers as Record<string, string>,
          body: init?.body as string,
        })) as unknown as Response;
        if (rewrite == null || !res.ok) return res;
        const json = (await res.json()) as Record<string, unknown>;
        return new Response(JSON.stringify(rewrite(url, json)), {
          status: res.status,
          headers: { "Content-Type": "application/json" },
        });
      }
    }
    return originalFetch(input, init);
  });
}

/** The relay-federation@1.5 §3.1 handshake, both directions. */
export async function establishPeering(
  relayA: SyncRelay,
  urlA: string,
  relayB: SyncRelay,
  urlB: string,
): Promise<void> {
  const idOf = async (r: SyncRelay) =>
    (await (await r.app.request("/federation/v1/identity")).json()) as {
      relay_motebit_id: string;
      public_key: string;
    };
  const idA = await idOf(relayA);
  const idB = await idOf(relayB);
  const propose = async (to: SyncRelay, from: typeof idA, url: string, name: string) => {
    const res = await to.app.request("/federation/v1/peer/propose", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        relay_id: from.relay_motebit_id,
        public_key: from.public_key,
        endpoint_url: url,
        display_name: name,
        nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(32))),
      }),
    });
    expect(res.status, "arrange: peer propose").toBe(200);
    return ((await res.json()) as { nonce: string }).nonce;
  };
  const nB = await propose(relayB, idA, urlA, "Relay A");
  const nA = await propose(relayA, idB, urlB, "Relay B");
  const confirm = async (to: SyncRelay, signer: SyncRelay, nonce: string, id: typeof idA) => {
    const res = await to.app.request("/federation/v1/peer/confirm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        await operatorConfirm(signer, nonce, AUTH_HEADER, {
          id: id.relay_motebit_id,
          publicKey: id.public_key,
        }),
      ),
    });
    expect(res.status, "arrange: peer confirm").toBe(200);
  };
  await confirm(relayB, relayA, nB, idB);
  await confirm(relayA, relayB, nA, idA);
}

/** Two peered relays, A (origin) and B (executor), with in-process federation. */
export async function peeredPair(
  rewrite?: (url: string, json: Record<string, unknown>) => Record<string, unknown>,
): Promise<{ relayA: SyncRelay; relayB: SyncRelay }> {
  const relayA = await newRelay({
    enableDeviceAuth: false,
    federation: { endpointUrl: URL_A, displayName: "A" },
  });
  const relayB = await newRelay({
    enableDeviceAuth: false,
    federation: { endpointUrl: URL_B, displayName: "B" },
  });
  installFederationFetch({ [URL_A]: relayA, [URL_B]: relayB }, rewrite);
  await establishPeering(relayA, URL_A, relayB, URL_B);
  return { relayA, relayB };
}
