/**
 * `topScoreTie` — the workers sharing EXACTLY the top score of a ranking.
 * The runtime's selector refuses a paid hire when two or more share it (the
 * `motebit_id` tie-break must never decide who is paid; design: money-path
 * selection containments, C2). `rankWorkersWithBasis` returns the ranking it
 * reads.
 */
import { describe, it, expect } from "vitest";
import { asMotebitId, AgentTrustLevel } from "@motebit/protocol";
import type { AgentTrustRecord } from "@motebit/protocol";
import { rankWorkersWithBasis, topScoreTie } from "../worker-selection.js";
import type { RankableWorker } from "../worker-selection.js";

const SELF = asMotebitId("self-molecule");

function trusted(id: string): AgentTrustRecord {
  return {
    motebit_id: SELF,
    remote_motebit_id: asMotebitId(id),
    trust_level: AgentTrustLevel.Trusted,
    first_seen_at: 1,
    last_seen_at: 2,
    interaction_count: 20,
    successful_tasks: 20,
    failed_tasks: 0,
  };
}

const cold = (id: string, unitCost: number): RankableWorker => ({
  motebit_id: id,
  trustRecord: null,
  unitCost,
});

describe("topScoreTie", () => {
  it("an empty ranking has no tie", () => {
    expect(topScoreTie([])).toEqual([]);
    expect(rankWorkersWithBasis(SELF, []).ranking).toEqual([]);
  });

  it("a clear winner is the only entry", () => {
    const { ranking } = rankWorkersWithBasis(SELF, [
      cold("bob", 2),
      { motebit_id: "carol", trustRecord: trusted("carol"), unitCost: 2 },
    ]);
    expect(topScoreTie(ranking).map((r) => r.motebit_id)).toEqual(["carol"]);
  });

  it("identical cold workers at one price all share the top score", () => {
    const { ranking, winner } = rankWorkersWithBasis(SELF, [
      cold("bob", 2),
      cold("00000000-0000-0000-0000-000000000000", 2),
      cold("carol", 2),
    ]);
    const tied = topScoreTie(ranking);
    expect(tied).toHaveLength(3);
    // The id tie-break still orders them — which is why a paid hire must not
    // rest on it.
    expect(winner?.motebit_id).toBe("00000000-0000-0000-0000-000000000000");
  });

  it("a tie below the top is not a top tie", () => {
    const { ranking } = rankWorkersWithBasis(SELF, [
      { motebit_id: "carol", trustRecord: trusted("carol"), unitCost: 2 },
      cold("bob", 2),
      cold("dave", 2),
    ]);
    expect(ranking).toHaveLength(3);
    expect(topScoreTie(ranking).map((r) => r.motebit_id)).toEqual(["carol"]);
  });
});
