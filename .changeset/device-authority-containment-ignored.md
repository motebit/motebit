---
"@motebit/wire-schemas": minor
"@motebit/relay": minor
---

Device-authority containment, increment 1 (ignored-package half; the published `@motebit/protocol` half is in `listing-pay-to-address-verified.md`).

- `@motebit/relay`: `verifySignedTokenForDevice` takes a REQUIRED key class (`key-class.ts`). The money and identity routes (withdraw, checkout, subscription cancel/resubscribe, sweep-config, listing POST, revoke, revoke-credential, migrate/depart, deregister, revoke-listing, restore-listing, pairing approve) accept only a token verified under the identity's holder key — a paired device's own key is refused `403 identity_key_required`, an identity with no holder `403 no_identity_key_on_file`; an unresolved route under the agents middleware demands the identity key. A priced `task:submit` demands it too, before any x402 settle, and the P2P payer is `derive(holder)` only. A device-class register writes NULL for `settlement_address`, `settlement_modes`, `sweep_threshold` and `guardian_public_key`, and the `relay` default for `settlement_modes` applies only on insert. The sweep, local P2P admission and the payer binding pay a registered `settlement_address` only when it is the holder's derived address or holder-written (migration v62: `agent_registry.settlement_address_by_holder`, `relay_service_listings.pay_to_by_holder`); a holder-less P2P worker is refused. A signed bootstrap runs E-sov; E-sov accepts paired device rows beside the genesis key (pairing-provenance relaxation); the E-op allowance covers a listed legacy first-party molecule (`MOTEBIT_FIRST_PARTY_IDENTITIES`). The identity-authority census gains Q7.
- `@motebit/wire-schemas`: `AgentServiceListingSchema` carries `pay_to_address_verified`; the committed JSON Schema is regenerated.
