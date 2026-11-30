/**
 * Tamper checks for the credential-weight CONTAINMENT (2026-11-30, "contain
 * the credential weight"; not the end-game — arc A). A credential never
 * determines its own weight:
 *
 *   - per-(issuer, subject) dedup removed (reputation) → 20 credentials count 20×;
 *   - the claimed task_count used instead of min(claimed, N_observed);
 *   - the N_observed = 0 rule dropped (an unobserved issuer falls back to its claim);
 *   - over-containment (every credential capped at 1) → the honest regression;
 *   - the null-on-no-weight return removed → the no-credentials regression;
 *   - per-(issuer, subject) dedup removed (hardware sibling);
 *   - the relay's join counting depth>0 nested receipt copies;
 *   - the relay's join counting nothing (honest regression at the call site);
 *   - the relay's issuer-key match dropped (another delegator's hires count);
 *   - the routing call site passing "everything observed" instead of the join.
 *
 * Scope extension (same approval, same class): the hardware-attestation
 * channel (AgentTrustCredential -> attestation_score -> the routing edge's hw
 * score) and credential expiry:
 *
 *   - the hardware observed-hire rule dropped (an unhired issuer sets the score);
 *   - over-containment of hardware (every issuer dropped) -> its regression;
 *   - the reputation expiry check removed; the hardware expiry check removed;
 *   - the hardware call site passing "everything observed" instead of the join.
 *
 * Relay tests read `@motebit/market` through its `dist`, so no relay entry
 * edits the market package; market entries run the market's own tests (source).
 *
 *   node_modules/.bin/tsx scripts/tampers/credential-weight-containment.ts
 *   (plain `node` cannot resolve the runner's `.js` import specifier)
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const WEIGHT = "packages/market/src/credential-weight.ts";
const ROUTING = "services/relay/src/task-routing.ts";
const MARKET = "@motebit/market";
const RELAY = "@motebit/relay";
const MARKET_TEST = "src/__tests__/credential-weight-containment.test.ts";
const RELAY_TEST = "src/__tests__/credential-weight-containment.test.ts";

const M = "credential-weight containment";
const HW = "hardware-attestation containment (per-issuer rule)";
const R = "credential-weight containment at the routing call site";
const HWO = "hardware-attestation containment (observed-hire rule)";
const EXP = "credential-weight containment: expiry";
const RHW = "hardware-attestation containment at the routing call site";

const TAMPERS: TamperEntry[] = [
  {
    name: "reputation: per-(issuer, subject) dedup removed",
    edits: [
      {
        file: WEIGHT,
        from: "    const entry = { issuerDid, vc, issuedAt: issuedAtOrZero };\n    const slot = slotOf.get(issuerDid);",
        to: "    const entry = { issuerDid, vc, issuedAt: issuedAtOrZero };\n    const slot = undefined as number | undefined;",
      },
    ],
    pkg: MARKET,
    test: MARKET_TEST,
    red: `${M} 20 credentials from one issuer about one subject contribute no more than one`,
  },
  {
    name: "reputation: the claimed task_count instead of min(claimed, N_observed)",
    edits: [
      {
        file: WEIGHT,
        from: "    const taskCount = Math.min(claimed, observed);",
        to: "    const taskCount = claimed;",
      },
    ],
    pkg: MARKET,
    test: MARKET_TEST,
    red: `${M} a credential claiming task_count 50 with 1 observed hire contributes as task_count 1`,
  },
  {
    name: "reputation: N_observed = 0 rule dropped (unobserved falls back to the claim)",
    edits: [
      {
        file: WEIGHT,
        from: "    if (!(observed > 0)) continue;\n    const taskCount = Math.min(claimed, observed);",
        to: "    const taskCount = observed > 0 ? Math.min(claimed, observed) : claimed;",
      },
    ],
    pkg: MARKET,
    test: MARKET_TEST,
    red: `${M} a credential from an issuer with zero observed hires of the subject contributes nothing`,
  },
  {
    name: "regression guard: over-containment (every credential capped at 1)",
    edits: [
      {
        file: WEIGHT,
        from: "    const taskCount = Math.min(claimed, observed);",
        to: "    const taskCount = Math.min(claimed, observed, 1);",
      },
    ],
    pkg: MARKET,
    test: MARKET_TEST,
    red: `${M} regression: an honest issuer with N real hires and a matching credential contributes min(N, claim), as before`,
  },
  {
    name: "regression guard: no credentials yields a reputation",
    edits: [
      {
        file: WEIGHT,
        from: "  if (wSum === 0) return null;\n\n  return {\n    success_rate",
        to: "  return {\n    success_rate",
      },
    ],
    pkg: MARKET,
    test: MARKET_TEST,
    red: `${M} regression: no credentials, no reputation`,
  },
  {
    name: "hardware: per-(issuer, subject) dedup removed",
    edits: [
      {
        file: WEIGHT,
        from: "    const entry = { issuerDid, claim, issuedAt: issuedAtOrZero };\n    const slot = slotOf.get(issuerDid);",
        to: "    const entry = { issuerDid, claim, issuedAt: issuedAtOrZero };\n    const slot = undefined as number | undefined;",
      },
    ],
    pkg: MARKET,
    test: MARKET_TEST,
    red: `${HW} one issuer re-posting its claim five times does not outvote another issuer's single claim`,
  },
  {
    name: "relay join: depth>0 nested copies counted",
    edits: [{ file: ROUTING, from: "          AND r.depth = 0\n", to: "" }],
    pkg: RELAY,
    test: RELAY_TEST,
    red: `${R} depth>0 nested receipt copies do not count toward N_observed`,
  },
  {
    name: "regression guard: the relay join counts nothing",
    edits: [
      { file: ROUTING, from: "          AND r.depth = 0\n", to: "          AND r.depth = -1\n" },
    ],
    pkg: RELAY,
    test: RELAY_TEST,
    red: `${R} regression: an honest issuer with N real hires and a matching credential contributes min(N, claim)`,
  },
  {
    name: "relay join: issuer-key match dropped (any delegator's hires count)",
    edits: [
      {
        file: ROUTING,
        from: "      if (!keysByDelegator.get(delegator)?.has(issuerKey)) continue;\n",
        to: "",
      },
    ],
    pkg: RELAY,
    test: RELAY_TEST,
    red: `${R} a credential from an issuer with zero relay-observed hires of the subject contributes nothing`,
  },
  {
    name: "relay call site: every claimed hire treated as observed",
    edits: [
      {
        file: ROUTING,
        from: "return aggregateCredentialReputation(\n    vcs,\n    getIssuerTrust,\n    observedHiresByIssuer(db, subjectMotebitId),\n",
        to: "return aggregateCredentialReputation(\n    vcs,\n    getIssuerTrust,\n    () => Number.POSITIVE_INFINITY,\n",
      },
    ],
    pkg: RELAY,
    test: RELAY_TEST,
    red: `${R} the cold-review probe: one issuer with one real hire and 20 credentials at task_count 50 weighs as one hire`,
  },
  {
    name: "hardware: observed-hire rule dropped (an unhired issuer sets the score)",
    edits: [
      {
        file: WEIGHT,
        from: "    if (!(observedTaskCount(issuerDid) > 0)) continue;\n",
        to: "",
      },
    ],
    pkg: MARKET,
    test: MARKET_TEST,
    red: `${HWO} a hardware claim from an issuer with zero observed hires of the subject contributes nothing`,
  },
  {
    name: "regression guard: hardware over-containment (every issuer dropped)",
    edits: [
      {
        file: WEIGHT,
        from: "    if (!(observedTaskCount(issuerDid) > 0)) continue;\n",
        to: "    continue;\n",
      },
    ],
    pkg: MARKET,
    test: MARKET_TEST,
    red: `${HWO} an unhired issuer does not move a hired issuer's score`,
  },
  {
    name: "reputation: expiry check removed",
    edits: [
      {
        file: WEIGHT,
        from: "    // 0c. Expiry: a credential past its `validUntil` contributes nothing.\n    if (vc.validUntil !== undefined && !(Date.parse(vc.validUntil) > now)) continue;\n",
        to: "",
      },
    ],
    pkg: MARKET,
    test: MARKET_TEST,
    red: `${EXP} an expired reputation credential contributes nothing`,
  },
  {
    name: "hardware: expiry check removed",
    edits: [
      {
        file: WEIGHT,
        from: "    // Expiry filter: a credential past its `validUntil` contributes nothing.\n    if (vc.validUntil !== undefined && !(Date.parse(vc.validUntil) > now)) continue;\n",
        to: "",
      },
    ],
    pkg: MARKET,
    test: MARKET_TEST,
    red: `${HWO} an expired hardware credential contributes nothing`,
  },
  {
    name: "relay hardware call site: every issuer treated as observed",
    edits: [
      {
        file: ROUTING,
        from: "return aggregateHardwareAttestation(\n    vcs,\n    getIssuerTrust,\n    observedHiresByIssuer(db, subjectMotebitId),\n",
        to: "return aggregateHardwareAttestation(\n    vcs,\n    getIssuerTrust,\n    () => Number.POSITIVE_INFINITY,\n",
      },
    ],
    pkg: RELAY,
    test: RELAY_TEST,
    red: `${RHW} a peer hardware claim from an issuer that never hired the subject sets no attestation score`,
  },
];

void runTampers(TAMPERS, { root: ROOT });
