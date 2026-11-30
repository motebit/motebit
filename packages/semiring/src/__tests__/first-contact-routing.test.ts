/**
 * First contact confers no routing trust.
 *
 * Containment under arc A's default-deny principle: a `FirstContact` row is
 * written for every verified inbound MCP caller (`recordAgentInteraction` in
 * `@motebit/runtime`), so if routing scored it above "no row" a worker could
 * raise its own hiring rank just by calling us. Every selection / ranking
 * consumer in this package reads the level through `routingTrustScore`, which
 * scores `FirstContact` exactly like `Unknown`.
 *
 * Regression guards: Verified / Trusted (earned through receipts or set by the
 * owner) still raise rank, and an owner-set Blocked still excludes.
 *
 * Accepted cost: the lookup reads the level, not who set it, so an owner-set
 * `first_contact` also routes as Unknown (pinned in the runtime test).
 */
import { describe, it, expect } from "vitest";
import { asMotebitId, AgentTrustLevel, trustLevelToScore } from "@motebit/protocol";
import type { AgentTrustRecord } from "@motebit/protocol";
import { rankWorkers, rankWorkersWithBasis } from "../worker-selection.js";
import type { RankableWorker } from "../worker-selection.js";
import { buildAgentGraph } from "../agent-network.js";
import type { AgentProfile } from "../agent-network.js";
import { routingTrustScore } from "../trust-algebra.js";

const SELF = asMotebitId("self-molecule");
const UNKNOWN_SCORE = trustLevelToScore(AgentTrustLevel.Unknown);

/** The row `recordAgentInteraction` leaves after many inbound calls: no tasks. */
function inboundOnlyRow(remoteId: string): AgentTrustRecord {
  return {
    motebit_id: SELF,
    remote_motebit_id: asMotebitId(remoteId),
    trust_level: AgentTrustLevel.FirstContact,
    first_seen_at: 1,
    last_seen_at: 1,
    interaction_count: 200,
  };
}

function earnedRow(remoteId: string, level: AgentTrustLevel): AgentTrustRecord {
  return {
    motebit_id: SELF,
    remote_motebit_id: asMotebitId(remoteId),
    trust_level: level,
    first_seen_at: 1,
    last_seen_at: 1,
    interaction_count: 0,
  };
}

/** The probe scenario: A is slightly cheaper; B has (or lacks) a row. */
function probeCandidates(bRow: AgentTrustRecord | null): RankableWorker[] {
  return [
    { motebit_id: "A", trustRecord: null, unitCost: 0.01 },
    { motebit_id: "B", trustRecord: bRow, unitCost: 0.0105 },
  ];
}

const scores = (r: ReturnType<typeof rankWorkers>): Array<[string, number]> =>
  r.map((x) => [x.motebit_id, x.score]);

describe("first contact confers no routing trust", () => {
  it("routingTrustScore scores FirstContact exactly like no row", () => {
    expect(routingTrustScore(AgentTrustLevel.FirstContact)).toBe(UNKNOWN_SCORE);
    expect(routingTrustScore(undefined)).toBe(UNKNOWN_SCORE);
    expect(routingTrustScore(AgentTrustLevel.Unknown)).toBe(UNKNOWN_SCORE);
  });

  it("exploit mode: B's inbound calls do not change the ranking", () => {
    const none = rankWorkers(SELF, probeCandidates(null));
    const after = rankWorkers(SELF, probeCandidates(inboundOnlyRow("B")));
    expect(none[0]!.motebit_id).toBe("A");
    expect(scores(after)).toEqual(scores(none));
  });

  it("explore mode: B's inbound calls do not change the ranking", () => {
    for (const seed of ["seed-1", "seed-2", "seed-3", "seed-4"]) {
      const explore = { seed, strength: 1 };
      const none = rankWorkers(SELF, probeCandidates(null), { explore });
      const after = rankWorkers(SELF, probeCandidates(inboundOnlyRow("B")), { explore });
      expect(scores(after)).toEqual(scores(none));
    }
  });

  it("the routing transcript freezes Unknown's trust axis for a FirstContact candidate", () => {
    const { basis } = rankWorkersWithBasis(SELF, probeCandidates(inboundOnlyRow("B")));
    const b = basis!.candidates.find((c) => c.motebit_id === "B")!;
    expect(b.trust_axis).toBe(UNKNOWN_SCORE);
  });

  it("agent graph: a FirstContact-only agent's edge trust equals Unknown", () => {
    const profile = (rec: AgentTrustRecord | null): AgentProfile => ({
      motebit_id: asMotebitId("B"),
      trust_record: rec,
      listing: null,
      latency_ms: null,
      reliability: null,
      is_online: true,
    });
    const withRow = buildAgentGraph(SELF, [profile(inboundOnlyRow("B"))]);
    const noRow = buildAgentGraph(SELF, [profile(null)]);
    const edge = (g: ReturnType<typeof buildAgentGraph>) =>
      g.edges().find((e) => e.to === "B")!.weight.trust;
    expect(edge(withRow)).toBe(UNKNOWN_SCORE);
    expect(edge(withRow)).toBe(edge(noRow));
  });

  it("guard: an earned Verified level still raises rank above no row", () => {
    const ranked = rankWorkers(SELF, [
      { motebit_id: "A", trustRecord: null, unitCost: 0.01 },
      { motebit_id: "B", trustRecord: earnedRow("B", AgentTrustLevel.Verified), unitCost: 0.0105 },
    ]);
    expect(ranked[0]!.motebit_id).toBe("B");
    const { basis } = rankWorkersWithBasis(SELF, [
      { motebit_id: "B", trustRecord: earnedRow("B", AgentTrustLevel.Trusted) },
    ]);
    expect(basis!.candidates[0]!.trust_axis).toBe(trustLevelToScore(AgentTrustLevel.Trusted));
  });

  it("guard: an owner-set Blocked level still excludes", () => {
    const ranked = rankWorkers(SELF, probeCandidates(earnedRow("B", AgentTrustLevel.Blocked)));
    expect(ranked.map((r) => r.motebit_id)).toEqual(["A"]);
  });
});
