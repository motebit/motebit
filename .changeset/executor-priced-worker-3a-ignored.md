---
"@motebit/relay": minor
---

#923 PR 3a (the money core; `spec/delegation-v1.md` 1.6): a task that holds a price names its executor at admission.

- One reading of a submission (`submissionTerms`, used by the x402 gate and the handler) decides price, pin and routing, in order: the existing pins; a self-path submission is a capability-routing request priced 0 (no hold, never charged by x402); an operator submission (no submitter, a label, or an unknown id) to a priced path agent is pinned to it at its own price; a free operator submission is a routing request. An unknown `submitted_by` counts as a label.
- A routing request runs only on a worker free for every required capability (`free-for.ts`), at Phase 1 local (every capability, the latest listing row, no LIMIT before the filter), Phase 1 federated (a peer's null or absent pricing is not free and is no longer read as `[]`), and Phase 3 (every capability).
- Before admission: 402 `TASK_P2P_PROOF_REQUIRED` for a routing request no free worker other than the requester can take (P2P remedy first, then `target_agent = <own id>` on a self-path request), with the self-lister exemption until PR 3b; 503 `TASK_ROUTING_UNAVAILABLE` when an active peer's discovery does not answer and no free worker was found (`fetchFederatedCandidates` now reports `failedPeers`; never with no active peers; the self-lister exemption still admits). Nothing is refused after admission.
- Breaks, accepted (design Q2): a priced operator submission can no longer buy a ranked worker; a device-key self-path submission on a priced agent is accepted at 0 instead of refused; a self-delegation must name itself as `target_agent`; federated workers with unknown pricing stop receiving free tasks.
- Deploy: the `deploy-sync.yml` drain gate (`services/relay/scripts/straddle-drain.sh`) waits up to 15 minutes for the census to read zero, fails closed, and has a `workflow_dispatch` override with a required reason; the deploy job's ceiling is 50 minutes. At boot the relay logs `straddle.unpinned_priced_entry_present` with the ids of any unpinned priced entry still queued (read-only).
