/**
 * Self-declared listing claims (`sla.max_latency_ms`,
 * `sla.availability_guarantee`, `regulatory_risk`) at the relay — containment
 * under arc A's default-deny principle.
 *
 *  - Write time: a claim outside its published range (spec/schemas
 *    agent-service-listing: availability a fraction in [0, 1], latency a
 *    positive number of ms, regulatory risk in [0, ∞)) or non-finite is
 *    refused 400 and nothing is stored.
 *  - Ranking: through the relay's own routing call site
 *    (`GET /api/v1/market/candidates`), a worker's claims move nothing; a
 *    relay-measured latency still does. The ranking rule itself lives in
 *    `@motebit/market` (`listing-claims-no-ranking.test.ts` there).
 *
 * Tampers: scripts/tampers/listing-claims-no-ranking.ts.
 */
import { describe, it, expect, afterEach } from "vitest";
import type { SyncRelay } from "../index.js";
import { AUTH_HEADER, createTestRelay } from "./test-helpers.js";

let relay: SyncRelay | undefined;
afterEach(async () => {
  await relay?.close();
  relay = undefined;
});

const AGENT = "agent-listing-claims";

function postListing(r: SyncRelay, motebitId: string, rawBody: string): Promise<Response> {
  return Promise.resolve(
    r.app.request(`/api/v1/agents/${motebitId}/listing`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...AUTH_HEADER },
      body: rawBody,
    }),
  );
}

function listingCount(r: SyncRelay, motebitId: string): number {
  return (
    r.moteDb.db
      .prepare("SELECT COUNT(*) AS n FROM relay_service_listings WHERE motebit_id = ?")
      .get(motebitId) as { n: number }
  ).n;
}

describe("POST /listing — self-declared claims must be in their published range", () => {
  // Raw JSON bodies: `1e400` parses to Infinity, which JSON.stringify cannot emit.
  const REFUSED: Array<[string, string]> = [
    ["availability 50", '{"sla":{"max_latency_ms":5000,"availability_guarantee":50}}'],
    ["availability -0.1", '{"sla":{"max_latency_ms":5000,"availability_guarantee":-0.1}}'],
    ["availability Infinity", '{"sla":{"max_latency_ms":5000,"availability_guarantee":1e400}}'],
    ["availability string", '{"sla":{"max_latency_ms":5000,"availability_guarantee":"1"}}'],
    ["latency 0", '{"sla":{"max_latency_ms":0,"availability_guarantee":0.99}}'],
    ["latency -1", '{"sla":{"max_latency_ms":-1,"availability_guarantee":0.99}}'],
    ["latency Infinity", '{"sla":{"max_latency_ms":1e400,"availability_guarantee":0.99}}'],
    ["risk -0.9", '{"regulatory_risk":-0.9}'],
    ["risk Infinity", '{"regulatory_risk":1e400}'],
    ["risk string", '{"regulatory_risk":"0"}'],
  ];

  it.each(REFUSED)("refuses %s with 400 and stores no listing", async (_, rawBody) => {
    relay = await createTestRelay();
    const res = await postListing(relay, AGENT, rawBody);
    expect(res.status).toBe(400);
    expect(listingCount(relay, AGENT)).toBe(0);
  });

  const ACCEPTED: Array<[string, string]> = [
    ["no claims", "{}"],
    ["latency 1, availability 0", '{"sla":{"max_latency_ms":1,"availability_guarantee":0}}'],
    ["availability 1", '{"sla":{"max_latency_ms":60000,"availability_guarantee":1}}'],
    ["risk 0", '{"regulatory_risk":0}'],
    ["risk 50 (the spec range is [0, ∞))", '{"regulatory_risk":50}'],
  ];

  it.each(ACCEPTED)("accepts %s", async (_, rawBody) => {
    relay = await createTestRelay();
    const res = await postListing(relay, AGENT, rawBody);
    expect(res.status).toBe(200);
    expect(listingCount(relay, AGENT)).toBe(1);
  });
});

async function registerWorker(r: SyncRelay, motebitId: string, listingBody: object): Promise<void> {
  const reg = await r.app.request("/api/v1/agents/register", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...AUTH_HEADER },
    body: JSON.stringify({
      motebit_id: motebitId,
      endpoint_url: "http://localhost:9999/mcp",
      capabilities: ["claims-cap"],
    }),
  });
  expect(reg.status).toBe(200);
  const res = await postListing(
    r,
    motebitId,
    JSON.stringify({ capabilities: ["claims-cap"], description: motebitId, ...listingBody }),
  );
  expect(res.status).toBe(200);
}

async function candidates(r: SyncRelay): Promise<Map<string, number>> {
  const res = await r.app.request("/api/v1/market/candidates?capability=claims-cap", {
    method: "GET",
    headers: AUTH_HEADER,
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    candidates: Array<{ motebit_id: string; composite: number }>;
  };
  return new Map(body.candidates.map((c) => [c.motebit_id, c.composite]));
}

describe("GET /market/candidates — listing claims move nothing; measured latency still does", () => {
  it("a worker declaring latency 1, availability 1, risk 0 scores exactly a worker declaring nothing", async () => {
    relay = await createTestRelay();
    await registerWorker(relay, "claims-liar", {
      sla: { max_latency_ms: 1, availability_guarantee: 1 },
      regulatory_risk: 0,
    });
    await registerWorker(relay, "claims-plain", {});
    const scores = await candidates(relay);
    expect(scores.get("claims-liar")).toBeDefined();
    expect(scores.get("claims-liar")).toBe(scores.get("claims-plain"));
  });

  it("a worker with relay-measured 800 ms latency outranks one that only declares 1 ms", async () => {
    relay = await createTestRelay();
    await registerWorker(relay, "claims-liar", {
      sla: { max_latency_ms: 1, availability_guarantee: 1 },
      regulatory_risk: 0,
    });
    await registerWorker(relay, "claims-honest", {});
    const insert = relay.moteDb.db.prepare(
      "INSERT INTO relay_latency_stats (motebit_id, remote_motebit_id, latency_ms, recorded_at) VALUES (?, ?, ?, ?)",
    );
    for (let i = 0; i < 10; i++) insert.run("someone", "claims-honest", 800, Date.now() - i);
    const scores = await candidates(relay);
    expect(scores.get("claims-honest")!).toBeGreaterThan(scores.get("claims-liar")!);
  });
});
