---
"@motebit/market": major
"@motebit/relay": patch
---

Credential-weight CONTAINMENT: a reputation credential never determines its own routing weight. This is a containment, not the end-game — the reputation redesign is arc A.

- `@motebit/market`: `aggregateCredentialReputation(credentials, getIssuerTrust, observedTaskCount, config?)` takes a required `observedTaskCount: ObservedTaskCount` (new exported type) — the caller's OWN count of an issuer's hires of the subject. At most one credential contributes per (issuer, subject), the most recent surviving one; its task count is `min(claimed task_count, observed)`, and an issuer with no observed hires (0, negative or NaN) contributes nothing. Before this, every credential contributed and its confidence came from the `task_count` it claimed: one issuer with one real hire posting 20 credentials at `task_count: 50` moved the subject's routing weight 0.002 → 2.002. `aggregateHardwareAttestation` applies the same one-credential-per-issuer rule (an issuer re-posting its claim no longer outvotes another issuer's single claim in the weighted average); the observed-hire cap does not apply to it (a hardware claim carries no task count). A `validFrom` that does not parse is read as issuance time 0 (very stale) rather than poisoning the aggregate with NaN.
- `@motebit/relay`: scored routing (`buildCandidateProfiles`) passes `observedHiresByIssuer(db, candidate)`: the distinct depth-0 `relay_receipts` signed by the candidate whose task's `relay_settlements` row (for that receipt's signature, or a pre-column row) names a `delegator_id` holding the issuer's key (`keysHeldBy`). Nested (depth > 0) receipt copies never count. Blind spots under-count (less weight, never more): tasks executed here for a peer relay's submitter, self-delegations, answered-but-unsettled tasks, issuers whose key this relay holds for no identity. Free hires are real hires and count, so a submitter can still raise its own count with zero-cost tasks, bounded by the saturation constant and one credential per issuer (arc A).

## Migration

`aggregateCredentialReputation` requires the observed-hire count. A caller with no record of who hired whom has no basis for weighting a credential and must pass a function that returns 0 (every credential then contributes nothing).

Before:

```ts
aggregateCredentialReputation(vcs, getIssuerTrust, { checkRevoked });
```

After:

```ts
aggregateCredentialReputation(vcs, getIssuerTrust, observedHiresByIssuer(db, subjectId), {
  checkRevoked,
});
```

Rationale: a default that trusted the credential's claimed `task_count` is exactly the hole being closed, so there is no default.
