/**
 * Tamper checks for "self-declared listing claims contribute nothing to
 * ranking" — containment under arc A's default-deny principle (2026-11-30).
 *
 * Sites:
 *   - `buildRoutingGraph` (packages/market/src/graph-routing.ts): edge latency
 *     is relay-measured or the neutral default, never `sla.max_latency_ms`;
 *     edge risk is the neutral default, never `regulatory_risk`.
 *   - `computeReliability` (same file): evidence only; `sla.availability_guarantee`
 *     is never a floor (no-history prior, and over the caller's own record).
 *   - `POST /api/v1/agents/:id/listing` (services/relay/src/listings.ts):
 *     out-of-range or non-finite claims refuse 400 before any write.
 *   - The relay's routing call site (`GET /api/v1/market/candidates`) reads
 *     the market build, so one entry rebuilds it and checks the relay.
 *
 * Regression guards (must stay as main had them): measured latency still
 * ranks; workers whose listings declare nothing rank exactly as on main.
 *
 *   node scripts/tampers/listing-claims-no-ranking.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const ROUTING = "packages/market/src/graph-routing.ts";
const LISTINGS = "services/relay/src/listings.ts";
const MARKET_TEST = "src/__tests__/listing-claims-no-ranking.test.ts";
const RELAY_TEST = "src/__tests__/listing-claims-no-ranking.test.ts";

const M = "listing claims contribute nothing to ranking";
const G = "listing claims containment — regression guards";
const V = "POST /listing — self-declared claims must be in range";
const C = "GET /market/candidates — listing claims move nothing; measured latency still does";

const RED = {
  latency: `${M} a worker with no measured latency gets the default latency whatever max_latency_ms it declares`,
  risk: `${M} regulatory_risk of -0.9 or 50 has no effect on the edge or the score`,
  priorFloor: `${M} availability_guarantee does not raise the reliability of a worker with no history`,
  recordFloor: `${M} availability_guarantee does not floor reliability over the caller's own failures`,
  measured: `${G} measured latency still sets the edge and orders otherwise identical workers`,
  golden: `${G} ranking of workers whose listings declare no claims is unchanged from main`,
  availRange: `${V} refuses availability 50 with 400 and stores no listing`,
  latRange: `${V} refuses latency 0 with 400 and stores no listing`,
  riskRange: `${V} refuses risk -0.9 with 400 and stores no listing`,
  priorKept: `${V} a refused update leaves the prior listing stored unchanged`,
  callSite: `${C} a worker declaring latency 1, availability 1, risk 0 scores exactly a worker declaring nothing`,
};

const LATENCY_LINE = "    const latency = measuredLatency ?? UNMEASURED_LATENCY_MS;";
const RISK_LINE = "    const regulatory_risk = UNVERIFIED_REGULATORY_RISK;";
const PRIOR_LINE = "  if (!candidate.trust_record) return UNOBSERVED_RELIABILITY;";
const RECORD_LINE = "  return Math.max(reliability, 0);";

const restoreLatency = {
  file: ROUTING,
  from: LATENCY_LINE,
  to: "    const latency = measuredLatency ?? candidate.listing?.sla?.max_latency_ms ?? UNMEASURED_LATENCY_MS;",
};
const restoreRisk = {
  file: ROUTING,
  from: RISK_LINE,
  to: "    const regulatory_risk = candidate.listing?.regulatory_risk ?? UNVERIFIED_REGULATORY_RISK;",
};
const restorePriorFloor = {
  file: ROUTING,
  from: PRIOR_LINE,
  to: "  if (!candidate.trust_record) return Math.max(candidate.listing?.sla?.availability_guarantee ?? 0, UNOBSERVED_RELIABILITY);",
};
const restoreRecordFloor = {
  file: ROUTING,
  from: RECORD_LINE,
  to: "  return Math.max(reliability, candidate.listing?.sla?.availability_guarantee ?? 0);",
};

const market = (name: string, red: string, edits: TamperEntry["edits"]): TamperEntry => ({
  name,
  pkg: "@motebit/market",
  test: MARKET_TEST,
  red,
  edits,
});
const relay = (name: string, red: string, edits: TamperEntry["edits"]): TamperEntry => ({
  name,
  pkg: "@motebit/relay",
  test: RELAY_TEST,
  red,
  edits,
});

const TAMPERS: TamperEntry[] = [
  // Each claim's use, restored.
  market("latency falls back to the declared sla.max_latency_ms", RED.latency, [restoreLatency]),
  market("edge risk reads the declared regulatory_risk", RED.risk, [restoreRisk]),
  market("declared availability floors the no-history prior", RED.priorFloor, [restorePriorFloor]),
  market("declared availability floors the caller's own record", RED.recordFloor, [
    restoreRecordFloor,
  ]),

  // Regression guards.
  market("measured latency is ignored", RED.measured, [
    {
      file: ROUTING,
      from: LATENCY_LINE,
      to: "    const latency = UNMEASURED_LATENCY_MS + 0 * (measuredLatency ?? 0);",
    },
  ]),
  market("the neutral no-history reliability becomes the relay's stored 0.99", RED.golden, [
    {
      file: ROUTING,
      from: "const UNOBSERVED_RELIABILITY = 0.5;",
      to: "const UNOBSERVED_RELIABILITY = 0.99;",
    },
  ]),
  market("the neutral unmeasured latency changes", RED.golden, [
    {
      file: ROUTING,
      from: "const UNMEASURED_LATENCY_MS = 5000;",
      to: "const UNMEASURED_LATENCY_MS = 30000;",
    },
  ]),

  // Write-time range checks at the relay.
  relay("availability upper bound dropped", RED.availRange, [
    {
      file: LISTINGS,
      from: "(isFiniteNumber(avail) && avail >= 0 && avail <= 1)",
      to: "(isFiniteNumber(avail) && avail >= 0)",
    },
  ]),
  relay("latency > 0 dropped", RED.latRange, [
    {
      file: LISTINGS,
      from: "(isFiniteNumber(lat) && lat > 0)",
      to: "isFiniteNumber(lat)",
    },
  ]),
  relay("risk >= 0 dropped", RED.riskRange, [
    {
      file: LISTINGS,
      from: "(isFiniteNumber(risk) && risk >= 0)",
      to: "isFiniteNumber(risk)",
    },
  ]),

  relay("range check moved below the DELETE of the prior listing", RED.priorKept, [
    {
      file: LISTINGS,
      from: `    const claimRefusal = listingClaimRefusal(body);
    if (claimRefusal) throw new HTTPException(400, { message: claimRefusal });

    const now = Date.now();
    moteDb.db.prepare("DELETE FROM relay_service_listings WHERE motebit_id = ?").run(motebitId);
`,
      to: `    const now = Date.now();
    moteDb.db.prepare("DELETE FROM relay_service_listings WHERE motebit_id = ?").run(motebitId);

    const claimRefusal = listingClaimRefusal(body);
    if (claimRefusal) throw new HTTPException(400, { message: claimRefusal });
`,
    },
  ]),

  // The relay's routing call site, through the market build.
  {
    ...relay("every claim's use restored, seen through /market/candidates", RED.callSite, [
      restoreLatency,
      restoreRisk,
      restorePriorFloor,
      restoreRecordFloor,
    ]),
    rebuild: ["@motebit/market"],
  },
];

void runTampers(TAMPERS, { root: ROOT });
