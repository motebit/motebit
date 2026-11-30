---
"@motebit/semiring": patch
"@motebit/runtime": patch
---

First contact confers no routing trust — containment under arc A's default-deny principle (contact that produced no bound outcome confers no routing trust). Both packages are private (ignored); there is no published-package sibling.

`recordAgentInteraction` writes a `FirstContact` row for every verified inbound MCP caller, and routing scored `FirstContact` at 0.3 against 0.1 for no row, so a worker could raise its own hiring rank just by calling us.

- `@motebit/semiring`: new `routingTrustScore(level)` — the protocol score, except `FirstContact` (and an absent level) score as `Unknown`. `rankWorkers` (exploit trust axis), `rankWorkersWithBasis` (frozen `trust_axis`) and `buildAgentGraph` (edge trust) read the level through it. Explore mode was already level-neutral for `FirstContact` (uniform prior) and stays so.
- `@motebit/runtime`: `AgentGraphManager`'s receipt-edge trust map, credential-issuer trust map and credential-blend static trust read through `routingTrustScore`. The selection call site (`firstPersonWorkerSelector`) ranks through `rankWorkersWithBasis`, so it inherits the fix.

Unchanged: the `AgentTrustLevel` enum, the wire, `TRUST_LEVEL_SCORES`, what `recordAgentInteraction` writes, `WORKER_SELECTION_ALGORITHM_VERSION` (the level → `trust_axis` lookup is a frozen ledger read that recomputation never repeats, so every `@1` transcript stays verifiable), and Verified / Trusted / Blocked scoring whether earned or owner-set. A first-receipt `FirstContact` row keeps its earned task counts on the reliability axis.

Costs, accepted deliberately: the lookup reads the level, not who set it, so an **owner-set** `first_contact` (e.g. a downgrade via `/agents trust <id> first_contact` → `setAgentTrustLevel`) now also routes as Unknown — trust axis 0.1, was 0.3 — pinned by a runtime test. A worker with one to four verified receipts (still `FirstContact`, short of the Verified promotion) likewise loses the 0.3 trust-axis lift; its receipts still count on the reliability axis. Tamper evidence: `node scripts/tampers/first-contact-no-routing-trust.ts`.
