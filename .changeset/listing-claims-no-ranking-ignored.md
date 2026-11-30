---
"@motebit/market": patch
"@motebit/relay": patch
---

Self-declared listing claims no longer steer ranking — containment under arc A's default-deny principle.

- `@motebit/market`: `buildRoutingGraph` / `computeReliability` read none of a listing's `sla.max_latency_ms`, `sla.availability_guarantee` or `regulatory_risk`. Every worker gets the neutral values routing used for a listing that declares none (latency 5000 ms when unmeasured, reliability prior 0.5 / the caller's own record, risk 0). Relay-measured latency and the caller's trust record rank exactly as before. Before this, a worker with no record declaring latency 1, availability 1, risk 0 outranked one with relay-measured 800 ms, and availability 50 / risk -0.9 scored ~9.9.
- `@motebit/relay`: `POST /api/v1/agents/:id/listing` refuses (400, nothing stored) a non-finite or out-of-range claim — availability outside [0, 1], latency ≤ 0, regulatory risk < 0 (the published range is [0, ∞)). The fields are still stored and shown as declared, unverified claims; no wire or listing schema change.

Accepted cost — federated candidates: a candidate discovered through a peer relay (`services/relay/src/task-routing.ts` `fetchFederatedCandidates`) carries a relay-fabricated synthetic listing with `sla.availability_guarantee: 0.99` (`task-routing.ts:693`). Its via-leg reliability was `max(0.99, 0.5) = 0.99` and is now the 0.5 no-history prior, so federated candidates rank below local workers whose own record is above 0.5. That `sla` literal is now dead data: ranking no longer reads it and no other reader of a federated profile's `listing.sla` exists (it stays because `AgentServiceListing.sla` is a required field). The peer → agent placeholder edge's `reliability: 0.99` (`task-routing.ts:674`) was already ignored for these candidates, since the via-leg computed from the profile is authoritative.

Required follow-up (not in this change; protocol artifacts need founder approval): the published field descriptions now overstate how these claims are used and must be revised in `packages/wire-schemas/src/agent-service-listing.ts` and regenerated into `spec/schemas/agent-service-listing-v1.json`:

- `sla.max_latency_ms` (`agent-service-listing.ts:92`, `agent-service-listing-v1.json:62`): "Matchers penalize listings whose declared latency exceeds the consumer's tolerance" — the reference matcher no longer reads it.
- `sla.availability_guarantee` (`agent-service-listing.ts:97`, `agent-service-listing-v1.json:66`): "consumed by matchers as a soft ranking signal" — no longer consumed.
- `regulatory_risk` (`agent-service-listing.ts:119`, `agent-service-listing-v1.json:82`): "Accumulates along delegation chains via the RegulatoryRiskSemiring" — the reference relay's routing no longer reads the listing's value (still read by `@motebit/semiring` `buildAgentGraph`, `agent-network.ts:122`, a separate reported item).
