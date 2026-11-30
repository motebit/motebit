---
"@motebit/market": major
"@motebit/relay": patch
---

Credential-weight CONTAINMENT: a peer credential never determines its own routing weight. This is a containment, not the end-game — the reputation redesign is arc A.

- `@motebit/market`: `aggregateCredentialReputation(credentials, getIssuerTrust, observedTaskCount, config?)` and `aggregateHardwareAttestation(credentials, getIssuerTrust, observedTaskCount, config?)` take a required `observedTaskCount: ObservedTaskCount` (new exported type) — the caller's OWN count of an issuer's hires of the subject. In both, at most one credential contributes per (issuer, subject), the most recent surviving one, and an issuer with no observed hires (0, negative or NaN) contributes nothing. In the reputation aggregate the task count is `min(claimed task_count, observed)`. Before this, every credential contributed and its confidence came from the `task_count` it claimed: one issuer with one real hire posting 20 credentials at `task_count: 50` moved the subject's routing weight 0.002 → 2.002. In the hardware aggregate, one credential from any unhired key holder at unknown-issuer trust set the weighted-average `attestation_score` that replaces the candidate's own claim on the routing edge (20 unhired issuers → score 1, weight 2.0); the claim a peer credential carries is the issuer's word, never re-verified. Both aggregators now drop a credential whose `validUntil` has passed or does not parse (new optional `validUntil` on `ReputationVC` / `TrustVC`). A `validFrom` that does not parse is read as issuance time 0 (very stale) rather than poisoning the aggregate with NaN.
- `@motebit/relay`: scored routing (`buildCandidateProfiles`) passes `observedHiresByIssuer(db, candidate)` to both aggregators. It counts the distinct depth-0 `relay_receipts` signed by the candidate whose task's `relay_settlements` row is for that same receipt (`receipt_signature`, or a row written before that column) and names a `delegator_id` other than the candidate, and only where THIS relay authenticated that delegator: a relay-custody row (written only for a task this relay admitted itself, through the always-authenticated submit door, so its delegator is the verified token's identity or the operator's own assertion), or a P2P row whose payment the verifier confirmed on chain (`payment_verification_status = 'verified'`) and whose proof claim records the same submitter as token-verified (`relay_p2p_proof_claims.submitter_verified = 1`; admission also bound the proof's payer to that verified key, #918). A peer relay's P2P forward records the `submitted_by` it asserts with `submitter_verified = 0`, so it never counts, whatever its payment status. A hire is credited to an issuer only when the issuer's key is that delegator's SOVEREIGN-bound key: its holder key recorded by E-sov (`register` / `register-self` — the write that checks the id is the key's sovereign commitment and that the request proved possession). The relay does not record the key that verified a submission's token, and registry or device-row keys are written without proof of possession, so neither is used: a hirer that plants another key there lends it nothing. Nested (depth > 0) receipt copies never count.

Stated costs and residuals (not fixed here):

- **Non-sovereign delegators count 0.** An honest legacy-id issuer, an operator-registered service identity (E-op), a sovereign id with no E-sov holder (bootstrap-only), and a rotated identity's new key all lose their credential weight in relay ranking — not closed by any planned arc: relay-side ranking remains advisory for third parties; motebit's own clients stop reading it under arc A3 (caller-side).
- **Other under-counts:** a task executed here for a peer relay's submitter (a free one writes no settlement row here; a P2P one records only the peer's assertion); a P2P hire whose payment is not yet, or never, verified on chain; a P2P hire submitted under the master token; a self-delegation; a task answered but never settled; a failed-then-completed task (the archive keeps the first receipt's signature, the settlement row carries the replacement's, so that honest hire counts 0).
- **Aggregate sybil residual.** Per issuer the weight is bounded by one credential and the saturation constant (K = 50), but the number of issuers is unbounded and free hires count. The blend maximum (`blendCredentialTrust`) needs at least 5 issuers AND `total_weight` ≥ 3: about 10 saturated sybil issuers with no caller (issuer trust 0.3 each, roughly 500 free tasks) or 30 with a caller that does not know them (issuer trust 0.1 each, roughly 1500 free tasks); main needed zero. This is not closed by any planned arc: relay-side ranking remains advisory for third parties; motebit's own clients stop reading it under arc A3 (caller-side).
- **Relay-issued reputation credentials weigh 0 in routing.** With `MOTEBIT_RELAY_ISSUE_CREDENTIALS=true` (default false) the relay issues an `AgentReputationCredential` per completed receipt (`tasks.ts`, receipt-time issuance); its issuer is the relay's own did:key, which is never an observed delegator, so those credentials no longer move routing.
- **Revocation by relay row id.** Routing's revocation check asks by the credential's own top-level `id`, which credentials minted by `@motebit/crypto` do not carry (the relay files them as `submitted-<uuid>`), so a credential revoked by its row id still reaches the aggregators.
- **The discovery hardware badge** (`enrichWithHardwareAttestation`, `agents.ts`) is not contained. It is display, served by discover and federation discovery; no relay routing path reads it (`fetchFederatedCandidates` does not map it).

## Migration

Both aggregators require the observed-hire count. A caller with no record of who hired whom has no basis for weighting a peer credential and must pass a function that returns 0 (every credential then contributes nothing).

Before:

```ts
aggregateCredentialReputation(vcs, getIssuerTrust, { checkRevoked });
aggregateHardwareAttestation(vcs, getIssuerTrust, { checkRevoked });
```

After:

```ts
const observed = observedHiresByIssuer(db, subjectId);
aggregateCredentialReputation(vcs, getIssuerTrust, observed, { checkRevoked });
aggregateHardwareAttestation(vcs, getIssuerTrust, observed, { checkRevoked });
```

Rationale: a default that trusted the credential's own claim is exactly the hole being closed, so there is no default.
