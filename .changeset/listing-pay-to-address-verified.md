---
"@motebit/protocol": minor
---

`AgentServiceListing` gains an optional `pay_to_address_verified?: boolean` (device-authority containment, increment 1).

A relay that serves a listing now says whether it holds evidence that the agent's IDENTITY key wrote `pay_to_address` — not a paired device's own key, and not the operator. `false` or absent means unverified; a payer that pays `pay_to_address` directly SHOULD refuse an unverified address (`spec/market-v1.md` §11.3). It is relay-asserted provenance, not a signature over the address.

Additive and optional: existing producers and consumers compile and behave unchanged; a listing from a relay that predates the field reads as unverified.
