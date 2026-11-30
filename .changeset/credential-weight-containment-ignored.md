---
"@motebit/market": major
"@motebit/relay": patch
---

Credential-weight CONTAINMENT: a peer credential never determines its own routing weight. This is a containment, not the end-game — the reputation redesign is arc A.

- `@motebit/market`: `aggregateCredentialReputation(credentials, getIssuerTrust, observedTaskCount, config?)` and `aggregateHardwareAttestation(credentials, getIssuerTrust, observedTaskCount, config?)` take a required `observedTaskCount: ObservedTaskCount` (new exported type) — the caller's OWN count of an issuer's hires of the subject. In both, at most one credential contributes per (issuer, subject), the most recent surviving one, and an issuer with no observed hires (0, negative or NaN) contributes nothing. In the reputation aggregate the task count is `min(claimed task_count, observed)`. Before this, every credential contributed and its confidence came from the `task_count` it claimed: one issuer with one real hire posting 20 credentials at `task_count: 50` moved the subject's routing weight 0.002 → 2.002. In the hardware aggregate, one credential from any unhired key holder at unknown-issuer trust set the weighted-average `attestation_score` that replaces the candidate's own claim on the routing edge (20 unhired issuers → score 1, weight 2.0); the claim a peer credential carries is the issuer's word, never re-verified. Both aggregators now drop a credential whose `validUntil` has passed or does not parse (new optional `validUntil` on `ReputationVC` / `TrustVC`). A `validFrom` that does not parse is read as issuance time 0 (very stale) rather than poisoning the aggregate with NaN.
- `@motebit/relay`: scored routing (`buildCandidateProfiles`) passes `observedHiresByIssuer(db, candidate)` to both aggregators: the distinct depth-0 `relay_receipts` signed by the candidate whose task's `relay_settlements` row (for that receipt's signature, or a pre-column row) names a `delegator_id` holding the issuer's key (`keysHeldBy`). Nested (depth > 0) receipt copies never count. Blind spots under-count (less weight, never more): tasks executed here for a peer relay's submitter, self-delegations, answered-but-unsettled tasks, issuers whose key this relay holds for no identity. Free hires are real hires and count, so a submitter can still raise its own count with zero-cost tasks, bounded by the saturation constant and one credential per issuer (arc A).

Not changed here: routing's revocation check still asks by the credential's own top-level `id`, which credentials minted by `@motebit/crypto` do not carry (the relay files them as `submitted-<uuid>`), so a credential revoked by its relay row id still reaches the aggregators.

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
