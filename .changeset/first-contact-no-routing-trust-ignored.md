---
"@motebit/semiring": patch
"@motebit/runtime": patch
---

First contact confers no routing trust — containment under arc A's default-deny principle (contact that produced no bound outcome confers no routing trust). Both packages are private (ignored); there is no published-package sibling.

`recordAgentInteraction` writes a `FirstContact` row for every verified inbound MCP caller, and routing scored `FirstContact` at 0.3 against 0.1 for no row, so a worker could raise its own hiring rank just by calling us.

- `@motebit/semiring`: new `routingTrustScore(level)` — the protocol score, except `FirstContact` (and an absent level) score as `Unknown`. `rankWorkers` (exploit trust axis), `rankWorkersWithBasis` (frozen `trust_axis`) and `buildAgentGraph` (edge trust) read the level through it. Explore mode was already level-neutral for `FirstContact` (uniform prior) and stays so.
- `@motebit/runtime`: `AgentGraphManager`'s receipt-edge trust map, credential-issuer trust map and credential-blend static trust read through `routingTrustScore`. The selection call site (`firstPersonWorkerSelector`) ranks through `rankWorkersWithBasis`, so it inherits the fix.

Unchanged: the `AgentTrustLevel` enum, the wire, `TRUST_LEVEL_SCORES`, what `recordAgentInteraction` writes, owner-set levels, and Verified / Trusted / Blocked scoring. A first-receipt `FirstContact` row keeps its earned task counts on the reliability axis. Tamper evidence: `node scripts/tampers/first-contact-no-routing-trust.ts`.
