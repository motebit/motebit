---
"@motebit/relay": minor
---

#923 PR 2 (pinned remote; `spec/delegation-v1.md` 1.7): a pinned remote is priced before admission.

- A non-P2P submission pinned to a worker this relay holds no key for, with capabilities and the relay presenting, is priced against federated discovery before admission by `peerFreeFor` (every capability; unknown pricing is not free). The pinned worker is read by id with no exclusion filter, as the first match in discovery order (the forward's own match).
- Not free, or unknown pricing: 402 `TASK_P2P_PROOF_REQUIRED` before admission, nothing queued, the key freed. Free: admitted at 0 and forwarded on the admission reading, with no second discovery. Not discoverable, or a discovery error: admitted at 0 as in 1.6.
- The residual: a worker not discoverable at admission is priced by id in Phase 1, before the exclusion filter and the route / circuit skips; priced or unknown is refused after admission with the same code, no forward and no dispatch token.
- The message names `payment_proof` only when no refusal the relay can already see applies (no usable price, no settlement address or key, excluded, the submitter, a non-identity submitter); otherwise it names the first such reason.
- The forward-time check stays as a throw, read by `peerFreeFor` (defence in depth; unreachable for a pinned remote).
- Unchanged: `presenter: "submitter"`, no-capability submissions, P2P submissions, locally hosted pins. Deploy: no drain needed.
