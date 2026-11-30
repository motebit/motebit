/**
 * Tamper checks for "first contact confers no routing trust" — containment
 * under arc A's default-deny principle: contact that produced no bound outcome
 * confers no routing trust.
 *
 * Sites (every selection / ranking reader of the categorical level in the
 * fence):
 *   - `routingTrustScore` (packages/semiring/src/trust-algebra.ts): FirstContact
 *     scores as Unknown. Reverting it restores FirstContact's 0.3.
 *   - `rankWorkers` exploit trust axis and `rankWorkersWithBasis` frozen
 *     trust_axis (packages/semiring/src/worker-selection.ts) — the runtime's
 *     selection call site (`firstPersonWorkerSelector`) ranks through these.
 *   - `buildAgentGraph` edge trust (packages/semiring/src/agent-network.ts).
 *   - `AgentGraphManager` receipt-edge trust map, issuer-trust map, and the
 *     credential-blend static trust (packages/runtime/src/agent-graph.ts).
 *
 * Guards: an earned/owner-set Verified still raises rank; Blocked still
 * excludes.
 *
 *   node scripts/tampers/first-contact-no-routing-trust.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const ALGEBRA = "packages/semiring/src/trust-algebra.ts";
const SELECTION = "packages/semiring/src/worker-selection.ts";
const NETWORK = "packages/semiring/src/agent-network.ts";
const GRAPH = "packages/runtime/src/agent-graph.ts";

const SEMIRING = "@motebit/semiring";
const RUNTIME = "@motebit/runtime";
const TEST = "src/__tests__/first-contact-routing.test.ts";

const S_D = "first contact confers no routing trust";
const R_D = "first contact confers no routing trust (runtime)";
const G_D = "first contact confers no routing trust (agent-graph trust maps)";

/** Restores FirstContact's protocol score (0.3) at the routing boundary. */
const RESTORE_03 = {
  file: ALGEBRA,
  from: "  if (level == null || level === (AgentTrustLevel.FirstContact as string)) {",
  to: "  if (level == null) {",
};

const firstContactAt03 = (expr: string) =>
  `(${expr} === AgentTrustLevel.FirstContact ? 0.3 : routingTrustScore(${expr}))`;

/**
 * Blocked is excluded twice: the explicit `continue` in `rankWorkers`, and its
 * 0 score annihilating the edge. Removing one alone leaves the other holding,
 * so the guard removes both and the Blocked test must then go red.
 */
const BLOCKED_ADMITTED = [
  {
    file: SELECTION,
    from: "    if (c.trustRecord?.trust_level === AgentTrustLevel.Blocked) continue;\n    // In explore mode",
    to: "    // In explore mode",
  },
  {
    file: ALGEBRA,
    from: "  if (level == null || level === (AgentTrustLevel.FirstContact as string)) {",
    to: "  if (level == null || level === (AgentTrustLevel.FirstContact as string) || level === (AgentTrustLevel.Blocked as string)) {",
  },
];

const TAMPERS: TamperEntry[] = [
  {
    name: "routingTrustScore: FirstContact back to 0.3 (semiring exploit ranking)",
    edits: [RESTORE_03],
    pkg: SEMIRING,
    test: TEST,
    red: `${S_D} exploit mode: B's inbound calls do not change the ranking`,
  },
  {
    name: "routingTrustScore: FirstContact back to 0.3 (runtime selection call site)",
    edits: [RESTORE_03],
    pkg: RUNTIME,
    test: TEST,
    rebuild: [SEMIRING],
    red: `${R_D} exploit: B calling us 200 times does not make B the hire`,
  },
  {
    name: "rankWorkers exploit trust axis reads FirstContact as 0.3",
    edits: [
      {
        file: SELECTION,
        from: "      : routingTrustScore(c.trustRecord?.trust_level);",
        to: `      : ${firstContactAt03("c.trustRecord?.trust_level")};`,
      },
    ],
    pkg: SEMIRING,
    test: TEST,
    red: `${S_D} exploit mode: B's inbound calls do not change the ranking`,
  },
  {
    name: "rankWorkersWithBasis freezes FirstContact's trust axis at 0.3",
    edits: [
      {
        file: SELECTION,
        from: "        trust_axis: routingTrustScore(c.trustRecord?.trust_level),",
        to: `        trust_axis: ${firstContactAt03("c.trustRecord?.trust_level")},`,
      },
    ],
    pkg: SEMIRING,
    test: TEST,
    red: `${S_D} the routing transcript freezes Unknown's trust axis for a FirstContact candidate`,
  },
  {
    name: "buildAgentGraph edge trust reads FirstContact as 0.3",
    edits: [
      {
        file: NETWORK,
        from: "routingTrustScore(agent.trust_record?.trust_level);",
        to: `${firstContactAt03("agent.trust_record?.trust_level")};`,
      },
    ],
    pkg: SEMIRING,
    test: TEST,
    red: `${S_D} agent graph: a FirstContact-only agent's edge trust equals Unknown`,
  },
  {
    name: "AgentGraphManager receipt-edge trust map reads FirstContact as 0.3",
    edits: [
      {
        file: GRAPH,
        from: "trustMap.set(id, routingTrustScore(rec?.trust_level));",
        to: `trustMap.set(id, ${firstContactAt03("rec?.trust_level")});`,
      },
    ],
    pkg: RUNTIME,
    test: TEST,
    red: `${G_D} receipt-edge trust for a FirstContact-only sub-worker equals no row`,
  },
  {
    name: "AgentGraphManager issuer-trust map reads FirstContact as 0.3",
    edits: [
      {
        file: GRAPH,
        from: "      const score = routingTrustScore(rec.trust_level);",
        to: `      const score = ${firstContactAt03("rec.trust_level")};`,
      },
    ],
    pkg: RUNTIME,
    test: TEST,
    red: `${G_D} a FirstContact-only issuer weighs a credential exactly like an unknown issuer`,
  },
  {
    name: "AgentGraphManager credential-blend static trust reads FirstContact as 0.3",
    edits: [
      {
        file: GRAPH,
        from: "const staticTrust = routingTrustScore(record.trust_level);",
        to: `const staticTrust = ${firstContactAt03("record.trust_level")};`,
      },
    ],
    pkg: RUNTIME,
    test: TEST,
    red: `${G_D} a credentialed FirstContact subject blends from the Unknown static trust`,
  },
  {
    name: "routingTrustScore: FirstContact back to 0.3 (owner-set first_contact cost pinned)",
    edits: [RESTORE_03],
    pkg: RUNTIME,
    test: TEST,
    rebuild: [SEMIRING],
    red: `${R_D} accepted cost: an owner-set first_contact routes exactly as Unknown`,
  },
  // ── The pre-existing tests whose expected value this change moved (exact) ──
  {
    name: "credential-blend static trust at 0.3 (exact blend in agent-trust.test.ts)",
    edits: [
      {
        file: GRAPH,
        from: "const staticTrust = routingTrustScore(record.trust_level);",
        to: `const staticTrust = ${firstContactAt03("record.trust_level")};`,
      },
    ],
    pkg: RUNTIME,
    test: "src/__tests__/agent-trust.test.ts",
    red: "MotebitRuntime bumpTrustFromReceipt credential-blended trust affects graph edge weight",
  },
  {
    // The first edge `find` returns for "leaf" is the self→leaf profile edge
    // (buildAgentGraph), so this assertion pins the agent-network site.
    name: "buildAgentGraph edge trust at 0.3 (exact leaf edge in agent-graph.test.ts)",
    edits: [
      {
        file: NETWORK,
        from: "routingTrustScore(agent.trust_record?.trust_level);",
        to: `${firstContactAt03("agent.trust_record?.trust_level")};`,
      },
    ],
    pkg: RUNTIME,
    test: "src/__tests__/agent-graph.test.ts",
    rebuild: [SEMIRING],
    red: "AgentGraphManager.addReceiptEdges — async store + latency wiring walks the entire receipt tree to pre-fetch trust + latency in one pass",
  },
  {
    name: "receipt-edge trust map at 0.3 (exact sub-delegation edge in agent-graph.test.ts)",
    edits: [
      {
        file: GRAPH,
        from: "trustMap.set(id, routingTrustScore(rec?.trust_level));",
        to: `trustMap.set(id, ${firstContactAt03("rec?.trust_level")});`,
      },
    ],
    pkg: RUNTIME,
    test: "src/__tests__/agent-graph.test.ts",
    red: "AgentGraphManager.addReceiptEdges — async store + latency wiring uses real trust scores from an async store (not the 0.1 fallback)",
  },
  // ── Guards: the containment must not flatten earned / owner-set levels ──
  {
    name: "guard: routingTrustScore flattens every level to Unknown (semiring)",
    edits: [
      {
        file: ALGEBRA,
        from: "  return trustLevelToScore(level);\n}",
        to: "  return level === AgentTrustLevel.Blocked ? 0 : trustLevelToScore(AgentTrustLevel.Unknown);\n}",
      },
    ],
    pkg: SEMIRING,
    test: TEST,
    red: `${S_D} guard: an earned Verified level still raises rank above no row`,
  },
  {
    name: "guard: routingTrustScore flattens every level to Unknown (runtime)",
    edits: [
      {
        file: ALGEBRA,
        from: "  return trustLevelToScore(level);\n}",
        to: "  return level === AgentTrustLevel.Blocked ? 0 : trustLevelToScore(AgentTrustLevel.Unknown);\n}",
      },
    ],
    pkg: RUNTIME,
    test: TEST,
    rebuild: [SEMIRING],
    red: `${R_D} guard: an owner-set Verified level still raises B to the hire`,
  },
  {
    name: "guard: Blocked admitted (exclusion removed, scored as Unknown)",
    edits: BLOCKED_ADMITTED,
    pkg: SEMIRING,
    test: TEST,
    red: `${S_D} guard: an owner-set Blocked level still excludes`,
  },
  {
    name: "guard: Blocked admitted (exclusion removed, scored as Unknown) (runtime)",
    edits: BLOCKED_ADMITTED,
    pkg: RUNTIME,
    test: TEST,
    rebuild: [SEMIRING],
    red: `${R_D} guard: an owner-set Blocked level still excludes the worker`,
  },
];

await runTampers(TAMPERS, { root: ROOT });
