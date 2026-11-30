/**
 * Self-declared listing claims contribute nothing to ranking.
 *
 * Containment under arc A's default-deny principle (founder, 2026-11-30:
 * "contain the listing and first-contact inputs"). A worker's listing carries
 * `sla.max_latency_ms`, `sla.availability_guarantee` and `regulatory_risk` —
 * its own words, unverified and (on main) unbounded. Routing reads none of
 * them: every worker gets the neutral value routing uses for a listing that
 * declares nothing. Relay-MEASURED latency is evidence, not a claim, and still
 * ranks exactly as before.
 *
 * Tampers: scripts/tampers/listing-claims-no-ranking.ts.
 */
import { describe, it, expect } from "vitest";
import { buildRoutingGraph, graphRankCandidates } from "../graph-routing.js";
import type { CandidateProfile, TaskRequirements } from "../scoring.js";
import { AgentTrustLevel, asMotebitId, asListingId } from "@motebit/protocol";
import type { AgentServiceListing, AgentTrustRecord } from "@motebit/protocol";

const SELF = asMotebitId("relay");
const REQ: TaskRequirements = { required_capabilities: ["c"] };
const DEFAULT_SLA = { max_latency_ms: 5000, availability_guarantee: 0.99 };
const HONEST_LATENCY = { avg_ms: 800, p95_ms: 900, sample_count: 50 };

type Sla = AgentServiceListing["sla"] | undefined;

function listing(id: string, sla: Sla, risk: number | undefined): AgentServiceListing {
  const l = {
    listing_id: asListingId(`l-${id}`),
    motebit_id: asMotebitId(id),
    capabilities: ["c"],
    pricing: [{ capability: "c", unit_cost: 0.01, currency: "USD", per: "task" }],
    description: "",
    updated_at: 0,
    ...(sla !== undefined ? { sla } : {}),
    ...(risk !== undefined ? { regulatory_risk: risk } : {}),
  };
  return l as AgentServiceListing;
}

function worker(
  id: string,
  sla: Sla,
  risk: number | undefined,
  latency_stats: CandidateProfile["latency_stats"] = null,
  trust_record: AgentTrustRecord | null = null,
): CandidateProfile {
  return {
    motebit_id: asMotebitId(id),
    trust_record,
    listing: listing(id, sla, risk),
    latency_stats,
    is_online: true,
  };
}

function trust(s: number, f: number, quality: number, samples: number): AgentTrustRecord {
  return {
    motebit_id: SELF,
    remote_motebit_id: asMotebitId("x"),
    trust_level: AgentTrustLevel.FirstContact,
    first_seen_at: 0,
    last_seen_at: 0,
    interaction_count: s + f,
    successful_tasks: s,
    failed_tasks: f,
    avg_quality: quality,
    quality_sample_count: samples,
  };
}

function composites(cands: CandidateProfile[]): Map<string, number> {
  return new Map(graphRankCandidates(SELF, cands, REQ, {}).map((s) => [s.motebit_id, s.composite]));
}

const LIES: Array<{ label: string; sla: Sla; risk: number | undefined }> = [
  { label: "lat=1 avail=1 risk=0", sla: { max_latency_ms: 1, availability_guarantee: 1 }, risk: 0 },
  {
    label: "lat=1 avail=50 risk=-0.9",
    sla: { max_latency_ms: 1, availability_guarantee: 50 },
    risk: -0.9,
  },
  {
    label: "lat=60000 avail=0 risk=50",
    sla: { max_latency_ms: 60_000, availability_guarantee: 0 },
    risk: 50,
  },
];

describe("listing claims contribute nothing to ranking", () => {
  for (const lie of LIES) {
    it(`a worker declaring ${lie.label} does not outrank a worker with measured 800 ms latency`, () => {
      const scores = composites([
        worker("HONEST", DEFAULT_SLA, undefined, HONEST_LATENCY),
        worker("LIAR", lie.sla, lie.risk),
      ]);
      expect(scores.get("HONEST")!).toBeGreaterThan(scores.get("LIAR")!);
    });

    it(`a worker declaring ${lie.label} scores exactly an otherwise identical worker with the default SLA`, () => {
      const lying = composites([
        worker("HONEST", DEFAULT_SLA, undefined, HONEST_LATENCY),
        worker("LIAR", lie.sla, lie.risk),
      ]);
      const plain = composites([
        worker("HONEST", DEFAULT_SLA, undefined, HONEST_LATENCY),
        worker("LIAR", DEFAULT_SLA, undefined),
      ]);
      expect(lying.get("LIAR")).toBe(plain.get("LIAR"));
      expect(lying.get("HONEST")).toBe(plain.get("HONEST"));
    });
  }

  it("a worker with no measured latency gets the default latency whatever max_latency_ms it declares", () => {
    for (const declared of [1, 2000, 60_000, -5, Number.NaN]) {
      const graph = buildRoutingGraph(SELF, [
        worker("W", { max_latency_ms: declared, availability_guarantee: 0.99 }, undefined),
      ]);
      expect(graph.getEdge(SELF, "W")!.latency).toBe(5000);
    }
  });

  it("regulatory_risk of -0.9 or 50 has no effect on the edge or the score", () => {
    const base = composites([worker("W", DEFAULT_SLA, undefined)]).get("W");
    for (const risk of [-0.9, 50, 0.5]) {
      const graph = buildRoutingGraph(SELF, [worker("W", DEFAULT_SLA, risk)]);
      expect(graph.getEdge(SELF, "W")!.regulatory_risk).toBe(0);
      expect(composites([worker("W", DEFAULT_SLA, risk)]).get("W")).toBe(base);
    }
  });

  it("availability_guarantee does not floor reliability over the caller's own failures", () => {
    // 0 successes, 2 failures, fewer than 3 quality samples: the record says 0.
    const graph = buildRoutingGraph(SELF, [
      worker(
        "W",
        { max_latency_ms: 5000, availability_guarantee: 1 },
        undefined,
        null,
        trust(0, 2, 0.1, 2),
      ),
    ]);
    expect(graph.getEdge(SELF, "W")!.reliability).toBe(0);
  });

  it("availability_guarantee does not raise the reliability of a worker with no history", () => {
    for (const avail of [0, 0.99, 1, 50]) {
      const graph = buildRoutingGraph(SELF, [
        worker("W", { max_latency_ms: 5000, availability_guarantee: avail }, undefined),
      ]);
      expect(graph.getEdge(SELF, "W")!.reliability).toBe(0.5);
    }
  });
});

describe("listing claims containment — regression guards", () => {
  it("measured latency still sets the edge and orders otherwise identical workers", () => {
    const fast = worker("FAST", DEFAULT_SLA, undefined, {
      avg_ms: 800,
      p95_ms: 900,
      sample_count: 50,
    });
    const slow = worker("SLOW", DEFAULT_SLA, undefined, {
      avg_ms: 4000,
      p95_ms: 4500,
      sample_count: 50,
    });
    const graph = buildRoutingGraph(SELF, [fast, slow]);
    expect(graph.getEdge(SELF, "FAST")!.latency).toBe(800);
    expect(graph.getEdge(SELF, "SLOW")!.latency).toBe(4000);
    const ranked = graphRankCandidates(SELF, [slow, fast], REQ, {});
    expect(ranked.map((s) => s.motebit_id)).toEqual(["FAST", "SLOW"]);
  });

  it("ranking of workers whose listings declare no claims is unchanged from main", () => {
    // Composites pinned from origin/main (dfc09cc71) for listings with no
    // `sla` and no `regulatory_risk`: the neutral values must stay the ones
    // main used for an undeclared listing.
    const cands = [
      worker("A", undefined, undefined, { avg_ms: 800, p95_ms: 900, sample_count: 50 }),
      worker("B", undefined, undefined),
      worker("C", undefined, undefined, null, trust(8, 2, 0.9, 10)),
      worker(
        "D",
        undefined,
        undefined,
        { avg_ms: 2500, p95_ms: 3000, sample_count: 5 },
        trust(1, 1, 1, 0),
      ),
    ];
    const ranked = graphRankCandidates(SELF, cands, REQ, {});
    expect(ranked.map((s) => [s.motebit_id, Number(s.composite.toFixed(12))])).toEqual(GOLDEN);
  });
});

const GOLDEN: Array<[string, number]> = [
  ["C", 0.62941980198],
  ["D", 0.605876944837],
  ["A", 0.586353135314],
  ["B", 0.52801980198],
];
