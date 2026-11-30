/**
 * First contact confers no routing trust — the runtime end.
 *
 * Containment under arc A's default-deny principle. `recordAgentInteraction`
 * writes a `FirstContact` row for every verified inbound MCP caller. That row
 * must not move the runtime's worker selection (the real
 * `firstPersonWorkerSelector` call site, exploit and explore) nor lift the
 * caller in the agent graph's trust maps (profile edges, receipt-edge trust,
 * credential-issuer weighting). Owner-set Verified / Trusted / Blocked still
 * count.
 *
 * Accepted cost, pinned below: the lookup reads the level, not who set it, so
 * an OWNER-set `first_contact` (a downgrade via `/agents trust <id>
 * first_contact` → `setAgentTrustLevel`) also routes as Unknown — trust axis
 * 0.1, where it was 0.3 before this containment.
 */
import { describe, it, expect } from "vitest";
import {
  MotebitRuntime,
  NullRenderer,
  createInMemoryStorage,
  InMemoryAgentTrustStore,
} from "../index";
import { AgentGraphManager } from "../agent-graph.js";
import { asMotebitId, asDeviceId, AgentTrustLevel, trustLevelToScore } from "@motebit/protocol";
import type { AgentTrustRecord, ExecutionReceipt } from "@motebit/protocol";

const SELF = "self-mote";
const UNKNOWN_SCORE = trustLevelToScore(AgentTrustLevel.Unknown);

type Selector = (
  candidates: ReadonlyArray<{ motebit_id: string; unitCost?: number }>,
) => Promise<string | null>;
interface SelectorHost {
  firstPersonWorkerSelector(opts: { capability: string; exploreSeed?: string }): Selector;
}

function makeRuntime(): MotebitRuntime {
  const storage = createInMemoryStorage();
  return new MotebitRuntime(
    { motebitId: SELF, tickRateHz: 0 },
    {
      storage: { ...storage, agentTrustStore: new InMemoryAgentTrustStore() },
      renderer: new NullRenderer(),
    },
  );
}

/** The cold-review probe: A is slightly cheaper, so with equal trust A wins. */
const PROBE = [
  { motebit_id: "A", unitCost: 0.01 },
  { motebit_id: "B", unitCost: 0.0105 },
];

/** The runtime's own selection call site (private; reached for the test). */
function select(
  rt: MotebitRuntime,
  exploreSeed?: string,
  candidates: ReadonlyArray<{ motebit_id: string; unitCost?: number }> = PROBE,
): Promise<string | null> {
  const host = rt as unknown as SelectorHost;
  return host.firstPersonWorkerSelector({
    capability: "web_search",
    ...(exploreSeed != null ? { exploreSeed } : {}),
  })(candidates);
}

async function inboundCalls(rt: MotebitRuntime, id: string, n: number): Promise<void> {
  for (let i = 0; i < n; i++) await rt.recordAgentInteraction(id);
}

describe("first contact confers no routing trust (runtime)", () => {
  it("exploit: B calling us 200 times does not make B the hire", async () => {
    const rt = makeRuntime();
    expect(await select(rt)).toBe("A");
    await inboundCalls(rt, "B", 200);
    expect((await rt.getAgentTrust("B"))?.trust_level).toBe(AgentTrustLevel.FirstContact);
    expect(await select(rt)).toBe("A");
  });

  it("explore: the seeded pick is the same with and without B's inbound row", async () => {
    const seeds = ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"];
    const before = makeRuntime();
    const after = makeRuntime();
    await inboundCalls(after, "B", 50);
    for (const seed of seeds) {
      expect(await select(after, seed)).toBe(await select(before, seed));
    }
  });

  it("guard: an owner-set Verified level still raises B to the hire", async () => {
    const rt = makeRuntime();
    await inboundCalls(rt, "B", 1);
    await rt.setAgentTrustLevel("B", AgentTrustLevel.Verified);
    expect(await select(rt)).toBe("B");
  });

  it("accepted cost: an owner-set first_contact routes exactly as Unknown", async () => {
    const rt = makeRuntime();
    await inboundCalls(rt, "B", 1);
    await rt.setAgentTrustLevel("B", AgentTrustLevel.Verified);
    expect(await select(rt)).toBe("B");
    // The owner downgrades B to first_contact (the CLI `/agents trust` path).
    await rt.setAgentTrustLevel("B", AgentTrustLevel.FirstContact);
    expect((await rt.getAgentTrust("B"))?.trust_level).toBe(AgentTrustLevel.FirstContact);
    // Selection: B now ranks as if it had no row, so the cheaper A wins.
    expect(await select(rt)).toBe("A");
    // Agent graph: B's edge trust is exactly the Unknown score (not 0.3).
    const snapshot = await rt.getAgentGraph().getGraphSnapshot();
    const edge = snapshot.edges.find((e) => e.from === SELF && e.to === "B");
    expect(edge!.weight.trust).toBe(UNKNOWN_SCORE);
  });

  it("guard: an owner-set Blocked level still excludes the worker", async () => {
    const rt = makeRuntime();
    await inboundCalls(rt, "A", 1);
    await rt.setAgentTrustLevel("A", AgentTrustLevel.Blocked);
    expect(await select(rt)).toBe("B");
    // Blocked is excluded, not merely outscored: alone, it is no hire at all.
    expect(await select(rt, undefined, [{ motebit_id: "A", unitCost: 0.01 }])).toBeNull();
  });

  it("agent graph: a FirstContact-only agent's profile edge trust is Unknown", async () => {
    const rt = makeRuntime();
    await inboundCalls(rt, "B", 3);
    const snapshot = await rt.getAgentGraph().getGraphSnapshot();
    const edge = snapshot.edges.find((e) => e.from === SELF && e.to === "B");
    expect(edge!.weight.trust).toBe(UNKNOWN_SCORE);
  });
});

// ── AgentGraphManager trust maps ─────────────────────────────────────

const ME = asMotebitId(SELF);

function row(id: string, level: AgentTrustLevel, extra?: Partial<AgentTrustRecord>) {
  return {
    motebit_id: ME,
    remote_motebit_id: asMotebitId(id),
    trust_level: level,
    first_seen_at: 1,
    last_seen_at: 1,
    interaction_count: 1,
    ...extra,
  } satisfies AgentTrustRecord;
}

function receipt(id: string, subs: ExecutionReceipt[] = []): ExecutionReceipt {
  return {
    task_id: `task-${id}`,
    motebit_id: asMotebitId(id),
    device_id: asDeviceId("dev-1"),
    submitted_at: 1,
    completed_at: 2,
    status: "completed",
    result: "ok",
    tools_used: [],
    memories_formed: 0,
    prompt_hash: "p",
    result_hash: "r",
    suite: "motebit-jcs-ed25519-b64-v1",
    signature: "sig",
    ...(subs.length > 0 ? { delegation_receipts: subs } : {}),
  };
}

describe("first contact confers no routing trust (agent-graph trust maps)", () => {
  it("receipt-edge trust for a FirstContact-only sub-worker equals no row", async () => {
    const store = new InMemoryAgentTrustStore();
    await store.setAgentTrust(row("X", AgentTrustLevel.Verified));
    await store.setAgentTrust(row("B", AgentTrustLevel.FirstContact));
    const mgr = new AgentGraphManager(ME, store, null, null);
    await mgr.addReceiptEdges(receipt("X", [receipt("B")]));
    const snap = await mgr.getGraphSnapshot();
    const edge = snap.edges.find((e) => e.from === "X" && e.to === "B");
    expect(edge!.weight.trust).toBe(UNKNOWN_SCORE);
  });

  it("a FirstContact-only issuer weighs a credential exactly like an unknown issuer", async () => {
    const credentialFrom = (issuer: string) => ({
      type: ["VerifiableCredential", "AgentReputationCredential"],
      issuer: `did:motebit:${issuer}`,
      validFrom: new Date().toISOString(),
      credentialSubject: {
        id: "did:motebit:S",
        success_rate: 1,
        avg_latency_ms: 0,
        task_count: 50,
        trust_score: 1,
        availability: 1,
        sample_size: 50,
        measured_at: Date.now(),
      },
    });
    const edgeTrust = async (issuerHasRow: boolean): Promise<number> => {
      const store = new InMemoryAgentTrustStore();
      await store.setAgentTrust(row("S", AgentTrustLevel.Verified));
      if (issuerHasRow) await store.setAgentTrust(row("I", AgentTrustLevel.FirstContact));
      const mgr = new AgentGraphManager(ME, store, null, null, {
        getCredentialsForSubject: (id) => (id === "S" ? [credentialFrom("I")] : []),
      });
      const snap = await mgr.getGraphSnapshot();
      return snap.edges.find((e) => e.from === SELF && e.to === "S")!.weight.trust;
    };
    // Freshness decays with wall-clock between the two builds; 1e-6 absorbs
    // that, while a 0.3 issuer weight would move the blend by > 1e-2.
    expect(await edgeTrust(true)).toBeCloseTo(await edgeTrust(false), 6);
  });

  it("a credentialed FirstContact subject blends from the Unknown static trust", async () => {
    const credential = {
      type: ["VerifiableCredential", "AgentReputationCredential"],
      issuer: "did:motebit:I",
      validFrom: new Date().toISOString(),
      credentialSubject: {
        id: "did:motebit:S",
        success_rate: 1,
        avg_latency_ms: 0,
        task_count: 50,
        trust_score: 1,
        availability: 1,
        sample_size: 50,
        measured_at: Date.now(),
      },
    };
    const edgeTrust = async (subjectLevel: AgentTrustLevel): Promise<number> => {
      const store = new InMemoryAgentTrustStore();
      await store.setAgentTrust(row("I", AgentTrustLevel.Verified));
      await store.setAgentTrust(row("S", subjectLevel));
      const mgr = new AgentGraphManager(ME, store, null, null, {
        getCredentialsForSubject: (id) => (id === "S" ? [credential] : []),
      });
      const snap = await mgr.getGraphSnapshot();
      return snap.edges.find((e) => e.from === SELF && e.to === "S")!.weight.trust;
    };
    expect(await edgeTrust(AgentTrustLevel.FirstContact)).toBeCloseTo(
      await edgeTrust(AgentTrustLevel.Unknown),
      6,
    );
  });
});
