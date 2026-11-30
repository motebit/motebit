---
"@motebit/market": patch
"@motebit/relay": patch
---

Self-declared listing claims no longer steer ranking — containment under arc A's default-deny principle.

- `@motebit/market`: `buildRoutingGraph` / `computeReliability` read none of a listing's `sla.max_latency_ms`, `sla.availability_guarantee` or `regulatory_risk`. Every worker gets the neutral values routing used for a listing that declares none (latency 5000 ms when unmeasured, reliability prior 0.5 / the caller's own record, risk 0). Relay-measured latency and the caller's trust record rank exactly as before. Before this, a worker with no record declaring latency 1, availability 1, risk 0 outranked one with relay-measured 800 ms, and availability 50 / risk -0.9 scored ~9.9.
- `@motebit/relay`: `POST /api/v1/agents/:id/listing` refuses (400, nothing stored) a non-finite or out-of-range claim — availability outside [0, 1], latency ≤ 0, regulatory risk < 0 (the published range is [0, ∞)). The fields are still stored and shown as declared, unverified claims; no wire or listing schema change.
