# @motebit/crypto

Protocol cryptography for Motebit — sign and verify all artifacts.

Receipts, credentials, delegations, successions, presentations. Zero runtime dependencies. Apache-2.0 licensed (with explicit patent grant).

## Install

```bash
npm install @motebit/crypto
```

Zero runtime dependencies: nothing else is loaded at runtime. The type declarations reference the wire types in [`@motebit/protocol`](https://www.npmjs.com/package/@motebit/protocol), declared as a (type-only) peer dependency — npm ≥ 7 and pnpm install it automatically, so a standalone TypeScript install type-checks with `skipLibCheck: false`.

## Verify

```typescript
import fs from "node:fs";
import { verify } from "@motebit/crypto";

// Identity file
const r1 = await verify(fs.readFileSync("motebit.md", "utf-8"));
if (r1.type === "identity" && r1.valid) {
  console.log(r1.did); // did:key:z...
}

// Execution receipt (object or JSON string)
const receipt = JSON.parse(fs.readFileSync("receipt.json", "utf-8"));
const r2 = await verify(receipt);
if (r2.type === "receipt" && r2.valid) {
  console.log(r2.signer); // did:key of the signing agent
}

// Verifiable credential
const credential = JSON.parse(fs.readFileSync("credential.json", "utf-8"));
const r3 = await verify(credential);
if (r3.type === "credential" && r3.valid) {
  console.log(r3.issuer); // did:key of the issuer
}
```

## Sign

```typescript
import { signExecutionReceipt, generateKeypair } from "@motebit/crypto";

const { publicKey, privateKey } = await generateKeypair();

const signed = await signExecutionReceipt(receipt, privateKey, publicKey);
// signed.signature is base64url Ed25519 over canonical JSON
```

```typescript
import { signDelegation } from "@motebit/crypto";

const token = await signDelegation(
  {
    delegator_id,
    delegator_public_key,
    delegate_id,
    delegate_public_key,
    scope,
    issued_at,
    expires_at,
  },
  delegatorPrivateKey,
);
```

```typescript
import { issueReputationCredential } from "@motebit/crypto";

const vc = await issueReputationCredential(
  {
    success_rate: 0.95,
    avg_latency_ms: 120,
    task_count: 50,
    trust_score: 0.8,
    availability: 0.99,
    measured_at: Date.now(),
  },
  privateKey,
  publicKey,
  subjectDid,
);
```

## API

### Verification

- **`verify(artifact, options?)`** — Verify any artifact. Detects type automatically. Returns discriminated union.
- **`parse(content)`** — Parse a `motebit.md` without verifying.
- **`verifyReceiptVerdict(receipt)`** — Structured `VerificationVerdict` for a signed receipt: independent axes (integrity, identityBinding, authority, revocation, temporalBasis, evidenceBasis) + a first-class `repair`, with no top-level `valid` boolean to over-read. See [`docs/doctrine/verify-family-fail-closed.md`](https://github.com/motebit/motebit/blob/main/docs/doctrine/verify-family-fail-closed.md).
- **`verifyDelegationTokenVerdict(token, grant, options?)`** — Structured `VerificationVerdict` for a per-tick token against its standing grant. Keeps `authority` and `revocation` orthogonal (a revoked grant reads `authority: "valid"` + `revocation: "revoked"`); `temporalMode: "wall_clock" | "ordering"` selects `temporalBasis` (`local_clock` vs `clockless`) so a clock-rollback is load-bearing in one and irrelevant in the other.
- **`isFullyVerified(verdict)`** — Fail-closed collapse of a verdict to a boolean: `true` only when every load-bearing axis passes (integrity verified, identity bound, authority valid, revocation fresh). Stricter than the legacy per-function booleans by design.
- **`verifyEvalAttestation(attestation)`** — Verify the envelope of a signed third-party-measurement artifact (`EvalAttestation`, subject ≠ signer): pinned `EVAL_ATTESTATION_SUITE`, closed-registry `eval_kind` intake (mirrored locally as `EVAL_KINDS_MIRROR` — crypto keeps zero runtime monorepo deps; locked to the protocol registry by `check-eval-kind-canonical`), non-empty results, issuer-key shape, and the signature over canonical bytes. Establishes "this issuer said this about this subject" — deliberately never measurement truth, issuer authority, key→id binding, or freshness. See [`spec/eval-attestation-v1.md`](https://github.com/motebit/motebit/blob/main/spec/eval-attestation-v1.md).
- **`signRoutingTranscript(body, delegatorPrivateKey)` / `verifyRoutingTranscript(transcript)`** — Sign and verify the routing-decision transcript (`RoutingDecisionTranscript`, subject = signer — receipt-family: the delegator's own record of why a worker won a paid hire). The verify law is the INTEGRITY rung: pinned `ROUTING_TRANSCRIPT_SUITE`, spec discriminator (mirrored locally as `ROUTING_TRANSCRIPT_SPEC_MIRROR`), non-empty frozen candidate set, winner-membership, key/signature shape, signature over canonical bytes — deliberately never decision faithfulness (the recomputation rung in `@motebit/semiring`), input truth, or key→id binding. See [`spec/routing-transcript-v1.md`](https://github.com/motebit/motebit/blob/main/spec/routing-transcript-v1.md).
- **`signSyncHoldReceipt(body, relayPrivateKey)` / `verifySyncHoldReceipt(receipt, { expectedPublicKey, expectedNonce, expectedMotebitId })` / `computeSyncEventDigest(entry)`** — Sign and verify the relay's sync hold receipt (`SyncHoldReceipt`, subject = signer — receipt-family: the relay's own record of which synced event ids it stores). Pinned `SYNC_HOLD_RECEIPT_SUITE`, spec discriminator (mirrored locally as `SYNC_HOLD_RECEIPT_SPEC_MIRROR`), shape (`nonce` required), page-range consistency, the REQUIRED relay-key pin, nonce echo and `motebit_id` (fail-closed: a missing expectation is `missing_expectation` — there is no unpinned mode), signature over canonical bytes. `computeSyncEventDigest` is the per-event digest (SHA-256 of the JCS-canonical entry) both producer and verifier compute. `computeSyncEventDigestSync(entry, hash?)` is the same digest computed synchronously (for a producer digesting a whole page; `hash` may inject a native SHA-256). A page receipt may list a subset of its page — an event whose redaction status the relay cannot establish is omitted, never credited. See [`spec/sync-hold-receipt-v1.md`](https://github.com/motebit/motebit/blob/main/spec/sync-hold-receipt-v1.md).
- **`signRevocationSetAttestation(body, relayPrivateKey)` / `verifyRevocationSetAttestation(attestation, { pinnedRelayPublicKey, challenge, delegatorMotebitId, now, lastSeenSeq })` / `signRevocationInclusionReceipt` / `verifyRevocationInclusionReceipt(receipt, { pinnedRelayPublicKey, revocation })` / `computeRevocationRecordsDigest(entries)` / `verifyRevocationOmissionProof(receipt, attestation)` / `verifyRevocationEquivocationProof(a, b)`** — Signed revocation evidence for standing grants (`standing-delegation@1.3`): the relay's set attestation over one delegator's revocation set (signer ≠ subject) and its inclusion receipt for one recorded revocation (signer = subject). Both artifacts sign under the pinned `DELEGATION_REVOCATION_EVIDENCE_SUITE`; their spec discriminators are mirrored locally as `DELEGATION_REVOCATION_SET_ATTESTATION_SPEC_MIRROR` and `DELEGATION_REVOCATION_INCLUSION_RECEIPT_SPEC_MIRROR`. A verified set attestation is the only source of "no revocation for this delegator as of `as_of`": checked in spec order (schema, pinned key, signature, challenge and delegator, ascending seq within `seq_high_water`, count, `records_digest` = SHA-256 of the JCS entries, freshness with `REFERENCE_REVOCATION_SET_ATTESTATION_MAX_AGE_MS` plus `REFERENCE_REVOCATION_SET_ATTESTATION_CLOCK_SKEW_MS`, rollback), every expectation required (the challenge must be fresh per request with at least 128 bits of entropy; its length must lie within `REVOCATION_SET_ATTESTATION_CHALLENGE_MIN_LENGTH`–`REVOCATION_SET_ATTESTATION_CHALLENGE_MAX_LENGTH`, 32–256 characters, or it is refused as `weak_challenge`), unknown fields refused, and the verdict structured (`revocation_evidence_invalid | _stale | _rollback` plus a reason). It never confers authority, and it does not prove completeness against omission or non-equivocation. The two proof verifiers return `{ valid: true }` (the proof holds) only for a relay self-contradiction signed by one key, and a typed `reason` otherwise. See [`spec/standing-delegation-v1.md`](https://github.com/motebit/motebit/blob/main/spec/standing-delegation-v1.md) §5.2–§5.3, §8.1.
- **`verifyEvidenceProvenance(bytes, provenance, { resolveProjection? })`** — Re-verify a verdict's evidence down to the primary record: the named `span` is an exact substring of `projection(bytes)`, where the bytes content-address to `digest`. Re-verifiable PRESENCE, never truth, no oracle. The projection is an injected seam (domain-blind — absent ⇒ raw bytes; present + no resolver ⇒ fails closed). See [`docs/doctrine/evidence-provenance.md`](https://github.com/motebit/motebit/blob/main/docs/doctrine/evidence-provenance.md).

### Signing

- **`signEvalAttestation(body, issuerPrivateKey)`** — Sign an eval attestation with the issuer's identity key (JCS + Ed25519 + base64url under the pinned suite). The body carries `issuer.public_key` self-describingly; each result embeds a whole per-axis `VerificationVerdict`.

- **`signExecutionReceipt(receipt, privateKey, publicKey?)`** — Sign a receipt with Ed25519.
- **`signSovereignPaymentReceipt(input, privateKey, publicKey)`** — Sign a sovereign onchain payment receipt. `result_hash` is computed from the receipt's own `result` text; `input.result_hash` (the paid service's result hash, 64 lowercase hex characters) is signed as `service_result_hash`.
- **`signDelegation(delegation, delegatorPrivateKey)`** — Sign a delegation token.
- **`signKeySuccession(oldPrivateKey, newPrivateKey, newPublicKey, oldPublicKey)`** — Sign a key rotation.
- **`signCollaborativeReceipt(receipt, initiatorPrivateKey)`** — Sign a collaborative receipt.
- **`signVerifiableCredential(vc, privateKey, publicKey)`** — Sign a W3C VC (eddsa-jcs-2022).
- **`signVerifiablePresentation(vp, privateKey, publicKey)`** — Sign a W3C VP.

### Remote Command Envelopes (`signed-request-envelope@1.0`)

- **`signAgentCommandEnvelope(opts)`** — Sign a remote command targeting an agent: the agent's own identity signs, audience-bound to `agentCommandAudience(motebitId)` (`agent-command/{motebit_id}`), digest-bound to `agentCommandPayload(command, args)`.
- **`verifyAgentCommandEnvelope(opts)`** — Fail-closed verification consumers run before executing a relay-forwarded `command_request`; returns an `AgentCommandVerdict` with an honest rejection reason (missing envelope, foreign identity, bad signature, stale timestamp, audience mismatch, payload tamper).
- **`agentCommandAudience(motebitId)`** / **`agentCommandPayload(command, args?)`** — the shared audience + canonical-payload convention both sides bind to.
- **Sealed agent commands** (`spec/signed-request-envelope-v1.md` §11) — a runtime verb's arguments and answer travel as AES-GCM ciphertext the relay cannot read. `signAgentCommandEnvelope({ sealedArgs, nonce, … })` signs the sealed shape; `verifyAgentCommandEnvelope({ sealedArgs, … })` accepts either shape, the envelope's audience choosing, and answers `{ ok: true, sealed: true }` for a sealed one.
  - **`agentCommandSealedAudience(motebitId)`** (`agent-command-sealed/{motebit_id}`) / **`agentCommandSealedPayload(command, sealed_args)`** — the sealed audience and payload. A verifier that predates sealing rejects a sealed envelope on audience.
  - **`agentCommandRequestAad(opts)`** / **`agentCommandResponseAad(opts)`** — the AAD both ends bind the ciphertext to: `JCS({v, motebit_id, verb, direction, envelope_nonce})`, the response adding the request signature's SHA-256.
  - **`AGENT_COMMAND_REFUSALS`**, **`agentCommandRefusal(code)`**, **`readAgentCommandRefusal(result)`** — the closed, content-free set of plaintext refusals a runtime may send for a runtime verb, and the reader a requester shows them through.
  - **`AGENT_COMMAND_RUNTIME_VERBS`** — the verbs a requester seals; **`AGENT_COMMAND_SEALED_CAPABILITY`** (`sealed_commands`) — what a responder announces so the relay routes sealed requests to it.

### Federation Signed Messages (`relay-federation@1.5` §3.5)

Relay-to-relay messages domain-separated by role, signer, intended verifier — by relay id AND public key (`recipient_public_key`; relay ids are not self-certifying, so the verifier compares the key to its own before anything else) — and freshness. Signed bytes are `"motebit-fed/v2\0" ‖ kind ‖ "\0" ‖ JCS(envelope)` under `motebit-jcs-ed25519-hex-v1` (`FEDERATION_MESSAGE_DOMAIN`, `FEDERATION_MESSAGE_SUITE`); kinds and their freshness windows live in `FEDERATION_MESSAGE_KINDS` (`heartbeat`, `heartbeat-ack`, `peer-remove`, `peer-challenge`, `peer-confirm`).

```ts
import { signFederationMessage, verifyFederationMessage } from "@motebit/crypto";

const message = await signFederationMessage({
  kind: "heartbeat",
  sender: myRelayId,
  recipient: peerRelayId,
  recipientPublicKey: peerPublicKeyHex, // the key you verified the peer under
  body: { agent_count: 3, revocations: [] },
  privateKey,
});

// At the recipient: refuses another recipient (by key or id), kind, stale ts, altered body or key.
const verdict = await verifyFederationMessage(message, {
  kind: "heartbeat",
  self: peerRelayId,
  selfPublicKeyHex: peerPublicKeyHex,
  senderPublicKeyHex,
  body: { agent_count: 3, revocations: [] },
});
// verdict.ok → record verdict.envelope.nonce for its sender in the same transaction as the write.
```

`parseFederationMessage` reads a wire value strictly (exactly the eight envelope fields) so a verifier can look up the sender's key first; `federationMessageBytes` and `federationBodyDigest` expose the signed bytes and the `body_sha256` rule.

### Credential Issuance

- **`issueGradientCredential(snapshot, privateKey, publicKey)`** — Issue an intelligence gradient VC.
- **`issueReputationCredential(snapshot, privateKey, publicKey, subjectDid)`** — Issue a reputation VC.
- **`issueTrustCredential(trustRecord, privateKey, publicKey, subjectDid)`** — Issue a trust VC.
- **`createPresentation(credentials, privateKey, publicKey)`** — Bundle VCs into a signed VP.

### Chain Verification

- **`verifyReceiptChain(receipt, knownKeys)`** — Recursively verify a delegation receipt tree.
- **`collectReceiptTreeErrors(result)`** — Flatten a `verifyReceipt` result into every node's own failures (depth, `task_id`, failing field, message), empty iff the tree is valid. With `strictHashBinding`, `result_hash` is checked on every node, including one whose key is missing or malformed (that node also fails its signature check). Under `strictHashBinding` a receipt containing an unpaired UTF-16 surrogate is invalid: it has no UTF-8 encoding (spec/execution-ledger-v1.md §11.4). The signature-only default accepts it, as it always has.
- **`verifyReceiptSequence(chain)`** — Verify a flat sequence of receipts.
- **`verifyDelegation(delegation, options?)`** — Verify a delegation token signature.
- **`verifyDelegationChain(chain)`** — Verify a chain of delegations with scope narrowing.
- **`verifyKeySuccession(record, guardianPublicKeyHex?)`** — Verify a key rotation record.
- **`verifySuccessionChain(chain, guardianPublicKeyHex?)`** — Verify a full key rotation chain.
- **`verifyKeyBindingAtTime(identity, signingKeyHex, atTimestampMs, trustedGuardianPublicKeyHex?)`** — Sovereign-root identity binding with time-windowing: was this key the motebit's legitimate key _at_ a given time? Verifies the succession chain, then checks the key's active window. Returns `KeyBindingResult`. **A guardian named only by the identity file being verified never binds:** a chain with a guardian-recovery link binds only when the caller passes `trustedGuardianPublicKeyHex`, a guardian it trusts independently of that file (never one copied out of it). Without it the result is `bound: false` for every key of that chain, the genesis key included; only a well-formed 32-byte hex value counts as supplied. The result reports four properties apart: `genesisCommitment` (the id commits to the genesis key; a fact that authorizes nothing alone), `successionIntegrity` (the links' signatures and order verify), `guardianAuthority` (`not_required` / `caller_trusted` / `not_established`: where the guardian came from, not whether the link verified, so read it together with `successionIntegrity`), and current authority, which no offline verifier establishes and no field claims.
- **`identityLogLeaf(motebitId, currentKeyHex)`** — Canonical SHA-256 leaf of the identity-transparency log (the operator's `motebit_id → current key` commitment). Shared convention for the relay producer and the verifier.
- **`verifyIdentityBindingAnchored(identity, signingKeyHex, atTimestampMs, proof, trustedGuardianPublicKeyHex?)`** — Anchored binding: sovereign-root binding AND Merkle inclusion of the current key in the transparency log under `proof.anchoredRoot`. Confirming the root is on-chain is the caller's cross-check. The guardian rule is the same as `verifyKeyBindingAtTime`'s.
- **`deriveSovereignMotebitId(genesisPublicKeyHex)`** — The sovereign commitment of a genesis key: a deterministic UUIDv8 from `sha256(genesisKey)`. A sovereign-minted motebit's `motebit_id` IS this value, so the id↔key binding is self-certifying (offline, no operator). Second-preimage resistance ~2^122.
- **`verifySovereignBinding(motebitId, genesisPublicKeyHex)`** — True iff `motebitId` is the sovereign commitment to the genesis key. `verifyKeyBindingAtTime` sets `sovereign: true` on its result when this holds.
- **`verifyMigratingKeyBinding(motebitId, presentedKeyHex, identityFile?, trustedGuardianPublicKeyHex?)`** — Is `presentedKeyHex` a key the identity's own lineage binds to `motebitId`? The migration key↔id check ([`spec/migration-v1.md`](https://github.com/motebit/motebit/blob/main/spec/migration-v1.md) §8.2 step 6), fail-closed on malformed input: a sovereign id binds its genesis key directly; any other key binds via the identity file's sovereign-rooted succession chain. Composes `verifySovereignBinding` and `verifyKeyBindingAtTime`; a chain through a guardian-recovery link binds only under the caller's `trustedGuardianPublicKeyHex`, never the file's own guardian. **It establishes binding, not current authority.** The genesis check runs first and ignores any rotation, so a retired genesis key still returns `true`; the function also never proves possession of the private key. Before an authorization decision, verify the identity's current key state from an authenticated, sufficiently fresh source (succession and revocation included) and require proof of possession; if current authority cannot be established, refuse the operation.
- **`verifyPairingIdentityBinding(motebitId, transferredPublicKeyHex, { successionSources?, relaySuccession?, guardianKey? })`** — May a pairing device adopt the relay-supplied `motebitId` together with the identity key the pairing transferred? Refused (`malformed_id`) unless the id is a canonical spelling (lowercase UUIDv7 / UUIDv8 / UUIDv4, or a `did:key`); accepted at `sovereign` when the id commits to that key, or — for a rotated UUIDv8 / `did:key` — when the succession records (tried source by source, each verified; a source is never trusted) connect the id's genesis key to it; refused when no verified lineage does (`no_verified_lineage`), or only through a guardian-recovery link with no guardian key pinned on the device (`guardian_recovery_unverifiable`); once bound, refused (`identity_fork`) when a verified record in the relay's served chain (`relaySuccession`, always fetched) supersedes the key or forks its lineage, with `relayCheck` reporting `no_conflict` / `unreachable` / `not_checked` on acceptance; accepted at `unverified` for a legacy UUIDv7 or UUIDv4 that commits to no key. Never throws.
- **`identityVerifyOutcome(result)`** — Folds an identity `verify()` result into the one answer a surface shows: intact only when the signature AND the succession chain verify (`valid` on the raw result covers the signature alone).

### Settlement anchoring

- **`verifyAgentSettlementAnchor(record, proof, chainVerifier?)`** — Worker-side self-verification of a per-agent settlement Merkle inclusion proof ([`spec/agent-settlement-anchor-v1.md`](https://github.com/motebit/motebit/blob/main/spec/agent-settlement-anchor-v1.md)): the held `SettlementRecord` hashes to the anchored leaf, the Merkle path reconstructs to the root, and the relay's batch signature (suite `AGENT_SETTLEMENT_ANCHOR_SUITE`) checks out — all offline, with only the record, the proof, and the relay's public key. SCITT / RFC 6962 shape. The optional `chainVerifier` adds the onchain non-repudiation cross-check.
- **`computeAgentSettlementLeaf(record)`** — The leaf hash for a `SettlementRecord`: `SHA-256(canonicalJson(record))` over the whole signed object (never a field projection), so producer and holder derive the identical leaf from the bytes they each hold.
- **`verifyFederationSettlementAnchor(record, proof, chainVerifier?)`** — Peer-side self-verification of an inter-relay settlement Merkle inclusion proof ([`spec/relay-federation-v1.md`](https://github.com/motebit/motebit/blob/main/spec/relay-federation-v1.md) §7.6): the held `FederationSettlementRecord` hashes to the anchored leaf, the Merkle path reconstructs to the root, and the relay's batch signature (suite `FEDERATION_SETTLEMENT_ANCHOR_SUITE`) checks out — all offline, with only the record, the proof, and the relay's public key. The federation analogue of `verifyAgentSettlementAnchor`; same SCITT / RFC 6962 shape. The optional `chainVerifier` adds the onchain non-repudiation cross-check.
- **`computeFederationSettlementLeaf(record)`** — The leaf hash for a `FederationSettlementRecord`: `SHA-256(canonicalJson(record))` over the whole signed object (never a field projection), so producer and holder derive the identical leaf from the bytes they each hold.

### Hardware attestation

- **`verifyHardwareAttestationClaim(claim, expectedIdentityPublicKeyHex, verifiers?, deviceCheckContext?)`** — Verify a `HardwareAttestationClaim`: a platform trust anchor's hardware-backed key signs a canonical body binding itself to the motebit's Ed25519 identity key (`deviceCheckContext` supplies the fields an injected App Attest verifier re-derives that body from). `secure_enclave` (Apple Secure Enclave, ECDSA P-256) verifies natively; the hardware platforms with published leaf packages dispatch to a verifier injected at the call site — [`@motebit/crypto-appattest`](https://www.npmjs.com/package/@motebit/crypto-appattest) (`device_check`), [`@motebit/crypto-android-keystore`](https://www.npmjs.com/package/@motebit/crypto-android-keystore), [`@motebit/crypto-tpm`](https://www.npmjs.com/package/@motebit/crypto-tpm), [`@motebit/crypto-webauthn`](https://www.npmjs.com/package/@motebit/crypto-webauthn). This package never imports a platform adapter — the `HardwareAttestationVerifiers` injection keeps dispatch explicit, auditable, and tree-shakable, and a claim whose platform has no verifier wired fails closed with a named-missing-adapter error. Hardware attestation is additive scoring on top of the software identity floor, never an admission gate. See [`docs/doctrine/hardware-attestation.md`](https://github.com/motebit/motebit/blob/main/docs/doctrine/hardware-attestation.md).

### Primitives

- **`generateKeypair()`** — Generate an Ed25519 keypair.
- **`ed25519Sign(message, privateKey)`** — Raw Ed25519 sign.
- **`ed25519Verify(signature, message, publicKey)`** — Raw Ed25519 verify.
- **`canonicalJson(obj)`** — Deterministic JSON serialization (JCS/RFC 8785).
- **`canonicalJsonForSigning(obj)`** — `canonicalJson`, but throws `UnpairedSurrogateError` when any string value or object key, at any depth (embedded receipts included), holds an unpaired UTF-16 surrogate. Every signer in this package signs through it; verifiers keep `canonicalJson`, so artifacts signed earlier still verify. Repair text where it is produced (`toWellFormedText` / `truncateWellFormed` in `@motebit/protocol`), not at the signer.
- **`UnpairedSurrogateError`** — What `canonicalJsonForSigning` (and every signer) throws on such text; `path` names the first offending location.
- **`hasUnpairedSurrogate(value)`** — The deep predicate behind both: true when any string value or object key holds an unpaired UTF-16 surrogate. Strict readers run it before any shape check.
- **`hash(data)`** — SHA-256 hex string. Async; takes raw bytes (`Uint8Array`), never a string — for objects, use `canonicalSha256`.
- **`canonicalSha256(obj)`** — Hex SHA-256 of the UTF-8 bytes of `canonicalJson(obj)`. The canonical object-hashing path.
- **`hashLeaf(entry, treeHashVersion?)`** — Merkle leaf hash under a `MerkleTreeVersion`: `SHA-256(entry)` for `merkle-sha256-plain-v1` (default), `SHA-256(0x00 ‖ entry)` for the RFC 6962 §2.1 `merkle-sha256-rfc6962-v2` leaf tag. The single dispatch point every leaf builder routes through; throws on an unimplemented version.
- **`canonicalLeaf(value, treeHashVersion?)`** — JCS-canonicalize `value` then `hashLeaf` it. `canonicalLeaf(x)` (v1 default) is byte-identical to `canonicalSha256(x)`.
- **`resolveTreeHashVersion(raw)`** — Verifier-boundary resolver for a proof's wire `tree_hash_version`: `absent ⇒ merkle-sha256-plain-v1`, a known value to itself, an unknown string to `null` so the caller rejects fail-closed (never silent-downgrade). See [`docs/doctrine/merkle-tree-hash-versioning.md`](https://github.com/motebit/motebit/blob/main/docs/doctrine/merkle-tree-hash-versioning.md).
- **`createSignedToken(payload, privateKey)`** — Create a signed auth token.
- **`verifySignedToken(token, publicKey)`** — Verify a signed auth token.
- **`publicKeyToDidKey(publicKey)`** / **`didKeyToPublicKey(did)`** — did:key conversion.

### Cryptosuite dispatch (`@motebit/crypto/suite-dispatch`)

The published `./suite-dispatch` subpath is the cryptosuite-agility entry point: **`verifyBySuite`** / **`signBySuite`** map a wire artifact's `suite` value — a complete verification recipe (algorithm + canonicalization + encoding) — to the underlying primitive, fail-closed on missing or unknown suites. Every verifier in this package routes through it; a new suite (post-quantum ML-DSA / SLH-DSA) is a registry addition plus a dispatch arm, never a wire-format break.

## What can it do?

| Operation | Artifacts                                                                                  | Format                      |
| --------- | ------------------------------------------------------------------------------------------ | --------------------------- |
| Sign      | Receipts, delegations, credentials, presentations, successions, payment receipts           | Ed25519 over canonical JSON |
| Verify    | Identity files, receipts, credentials, presentations, delegation chains, succession chains | Offline — no network calls  |
| Issue     | Gradient, reputation, and trust credentials                                                | W3C VC 2.0, eddsa-jcs-2022  |

All operations are **offline** — no network calls, no relay lookup, no runtime dependency. Everything needed for signing and verification is in the artifact itself.

## Related

- [`@motebit/verifier`](https://www.npmjs.com/package/@motebit/verifier) — library that wraps `verify()` for third-party offline verification
- [`@motebit/verify`](https://www.npmjs.com/package/@motebit/verify) — the `motebit-verify` CLI, with every hardware-attestation platform verifier bundled
- [`@motebit/crypto-appattest`](https://www.npmjs.com/package/@motebit/crypto-appattest) — iOS App Attest chain verifier (hardware-attestation leaf)
- [`@motebit/crypto-android-keystore`](https://www.npmjs.com/package/@motebit/crypto-android-keystore) — Android Hardware-Backed Keystore Attestation verifier (hardware-attestation leaf)
- [`@motebit/crypto-tpm`](https://www.npmjs.com/package/@motebit/crypto-tpm) — Windows / Linux TPM 2.0 EK chain verifier (hardware-attestation leaf)
- [`@motebit/crypto-webauthn`](https://www.npmjs.com/package/@motebit/crypto-webauthn) — WebAuthn platform-authenticator attestation verifier (hardware-attestation leaf)
- [`@motebit/protocol`](https://www.npmjs.com/package/@motebit/protocol) — wire-format types for the artifacts this package signs and verifies
- [`@motebit/sdk`](https://www.npmjs.com/package/@motebit/sdk) — developer contract for building Motebit-powered agents
- [`create-motebit`](https://www.npmjs.com/package/create-motebit) — scaffold a signed agent identity
- [`motebit`](https://www.npmjs.com/package/motebit) — reference runtime and operator console
- [Motebit docs](https://docs.motebit.com) — guides and reference for the whole protocol surface

## License

Apache-2.0 — see [LICENSE](./LICENSE).

"Motebit" is a trademark. The Apache License grants rights to this software, not to any Motebit trademarks, logos, or branding. You may not use Motebit branding in a way that suggests endorsement or affiliation without written permission.
