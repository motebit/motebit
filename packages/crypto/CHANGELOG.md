# @motebit/crypto Changelog

## 4.2.0

### Minor Changes

- fea106d: Published types now describe what the code does (#1001). No runtime or wire-format change: the signed bytes, the verification results and the emitted JavaScript are unchanged.

  - `ExecutionReceipt` gains the optional fields `@motebit/protocol`'s `ExecutionReceipt` carries and the signature covers: `suite` (always `"motebit-jcs-ed25519-b64-v1"`, stamped by `signExecutionReceipt`), `relay_task_id`, `source_digest`, `source_projection`, `source_projection_class` and `invocation_origin`. A receipt literal carrying them no longer fails an excess-property check when passed to `verifyReceipt`. `suite` stays optional on this verification input because `verifyReceipt` has always accepted a receipt without it.
  - `createPresentation` accepts a credential of any subject type (`credentials: readonly VerifiableCredential<object>[]`), so it takes the typed credentials this package's own `issueReputationCredential`, `issueTrustCredential` and `issueGradientCredential` return, and readonly arrays. This is a parameter widening rather than a type parameter: a single inferred subject would reject an array that mixes credentials of different subjects, which compiles today (`packages/encryption`'s tests do it). The returned `VerifiablePresentation` is unchanged.
  - `signExecutionReceipt`, `signToolInvocationReceipt`, `signComputerSessionReceipt` and `signApprovalDecision` declare the `public_key?: string` they embed when given a public key, so `signed.public_key` type-checks.

  Bump note: `minor`. Every change adds an optional property or widens a parameter, so calls to these functions and values passed to them that compiled against 4.1 still compile, and calls that failed before (typed credentials, receipt literals with `suite`) now compile. Two theoretical narrowings remain, and no previously valid caller of either is named in the workspace or on the documented consumer surface:

  - An object that is not a literal and holds one of the new `ExecutionReceipt` field names with a type that contradicts the protocol (for example `suite: string`) was assignable to `ExecutionReceipt` before and is not now. Such an object was never a well-formed receipt under the protocol type.
  - An implementation typed as `typeof createPresentation` whose parameter is a mutable array, for example `const d: typeof createPresentation = async (creds: VerifiableCredential[]) => …`, no longer type-checks (TS2322), because the parameter is now `readonly VerifiableCredential<object>[]`.

  Workspace evidence: `turbo run typecheck --filter=...@motebit/crypto` (151 build and typecheck tasks) passes unchanged. Most packages' test files are outside their typecheck.

- e9fa97a: Signed revocation evidence for standing grants (`standing-delegation@1.3`, spec §5.2–§5.3). Additive; nothing calls it on a money path yet.

  - `@motebit/protocol`: `DelegationRevocationSetAttestation` (the relay's signed attestation of every revocation it holds for one delegator up to `seq_high_water`, answering a consumer challenge, committing to its entries by `records_digest`), `DelegationRevocationSetAttestationEntry`, `DelegationRevocationInclusionReceipt` (the relay's signed receipt that it recorded one revocation at `seq`), and the spec ids `DELEGATION_REVOCATION_SET_ATTESTATION_SPEC_ID` / `DELEGATION_REVOCATION_INCLUSION_RECEIPT_SPEC_ID`.
  - `@motebit/crypto`: `signRevocationSetAttestation` / `verifyRevocationSetAttestation` (required expectations: pinned relay key, challenge, delegator, clock, last accepted seq; checked in spec order; returns a structured verdict with a `revocation_evidence_invalid | _stale | _rollback` refusal and a fine-grained reason, never a bare boolean), `signRevocationInclusionReceipt` / `verifyRevocationInclusionReceipt`, `computeRevocationRecordsDigest`, `verifyRevocationOmissionProof` (receipt + later set attestation from the same key that covers the seq but lacks the record), `verifyRevocationEquivocationProof` (two set attestations, same key, same delegator, same `seq_high_water`, different digests); both return `{ valid, reason? }` where `valid` means the proof holds, and the reference freshness defaults `REFERENCE_REVOCATION_SET_ATTESTATION_MAX_AGE_MS` / `REFERENCE_REVOCATION_SET_ATTESTATION_CLOCK_SKEW_MS` (60 s each).

  The verifiers are strict like the wire schemas (unknown top-level, entry and record fields refused). The consumer's challenge MUST be fresh per request with at least 128 bits of entropy; `verifyRevocationSetAttestation` refuses a caller challenge outside `REVOCATION_SET_ATTESTATION_CHALLENGE_MIN_LENGTH`–`REVOCATION_SET_ATTESTATION_CHALLENGE_MAX_LENGTH` (32–256 characters) as `weak_challenge`, and `lastSeenSeq` is tracked per relay identity, never per key.

  A verified set attestation guarantees integrity, freshness, no rollback and relay accountability; no replay holds only under the challenge MUST. It does not guarantee completeness against omission or non-equivocation, and a receipt plus a later set attestation proves relay self-contradiction, not independent acceptance (spec §8.1).

- 0439665: Sealed agent commands (`spec/signed-request-envelope-v1.md` §11), and a CLI with no identity key no longer syncs at all.

  - `@motebit/crypto`: a remote command for a runtime verb may now be SEALED. New exports: `agentCommandSealedAudience` (`agent-command-sealed/{motebit_id}`), `agentCommandSealedPayload` (`{command, sealed_args}`), the AAD builders `agentCommandRequestAad` / `agentCommandResponseAad`, the closed set of plaintext refusals (`AGENT_COMMAND_REFUSALS`, `agentCommandRefusal`, `readAgentCommandRefusal`, types `AgentCommandRefusal` / `AgentCommandRefusalResult`), `AGENT_COMMAND_RUNTIME_VERBS` and `AGENT_COMMAND_SEALED_CAPABILITY` (`sealed_commands`). `signAgentCommandEnvelope` takes an optional `sealedArgs` (exactly one of `args` / `sealedArgs`; a sealed command requires a `nonce`). `verifyAgentCommandEnvelope` takes an optional `sealedArgs` and accepts either shape, the envelope's audience choosing which; a frame carrying both fields, or the one its audience does not name, or a sealed envelope with no nonce, is rejected; a sealed envelope verifies as `{ ok: true, sealed: true }`. Callers that pass neither new field see no change. A verifier that predates this rejects a sealed envelope on audience.
  - `motebit`: `halt --remote` (and every remote command the CLI sends) goes sealed: the arguments and the answer cross the relay as AES-GCM ciphertext. `motebit run` and `motebit serve` announce `sealed_commands`, answer only the sealed shape, refuse a plaintext runtime verb with "this device requires sealed commands; update the requesting client" (the verb is not executed), and seal every answer, error text included. A replay refusal no longer carries the replay store's error text.
  - `motebit`: with no identity key (no passphrase, a failed decrypt) the CLI builds no sync transport: no event push, plan sync, conversation sync or HTTP fallback, and `motebit run` holds no relay socket. It prints "sync paused: unlock the identity to enable encrypted sync" and runs offline; goals still run locally, and a remote command is answered "nothing delivered" by the relay. Before, all of that synced in plaintext.

  Behaviour change: a phone or CLI that predates this is refused by an updated runtime ("update the requesting client"), and an updated requester gets "device needs update" (nothing delivered) from the relay when the only connected runtime predates it.

## 4.1.0

### Minor Changes

- 972de5e: Federation signed messages v2 (`spec/relay-federation-v1.md` §3.5): `signFederationMessage` / `verifyFederationMessage`, the one producer and one verifier of relay-to-relay signatures that are domain-separated by role (`kind`), signer (`sender`), intended verifier (`recipient` AND `recipient_public_key` — relay ids are not self-certifying, so the signer commits to the key it verified the recipient under, `signFederationMessage({ recipientPublicKey })`, and the verifier compares it to its own, `verifyFederationMessage(…, { selfPublicKeyHex })`, before anything else) and freshness (`ts` + single-use `nonce`), committing to the body by `body_sha256`. Signed bytes are `"motebit-fed/v2\0" ‖ kind ‖ "\0" ‖ JCS(envelope)` (eight envelope fields) under `motebit-jcs-ed25519-hex-v1`. Kinds today: `heartbeat`, `heartbeat-ack`, `peer-remove`, and the peering handshake's `peer-challenge` (body `{ request_nonce, nonce, proposer_endpoint_url }`) and `peer-confirm` (body `{ nonce, endpoint_url }`, to the ONE relay that issued the nonce). Verification is pure and fail-closed with a named refusal (`malformed`, `wrong_recipient_key`, `unknown_kind`, `kind_mismatch`, `unsupported_suite`, `wrong_recipient`, `wrong_sender`, `stale`, `body_mismatch`, `bad_signature`); the caller records the nonce in the same transaction as the write the message authorizes. The signer canonicalizes through `canonicalJsonForSigning` (an unpaired surrogate in the body or envelope throws `UnpairedSurrogateError`, nothing signed); `federationMessageBytes` takes an optional canonicalizer (default `canonicalJson`, the verifier's). Additive — no existing export changes.
- 8df8acb: Federation signed messages v2 gain the four WORK kinds (`spec/relay-federation-v1.md` §3.5): `discover`, `task-forward`, `task-result` and `settlement-forward` join `FEDERATION_MESSAGE_KINDS` (each with the 300 000 ms window). `signFederationMessage` / `verifyFederationMessage` are unchanged and remain the one producer and one verifier: a work message names its ONE recipient by id and by key, and the verifier compares `recipient_public_key` to its own key before anything else, exactly as for the control kinds. Additive for callers; a consumer that switches exhaustively over `FederationMessageKind` sees four new members.
- ce129e1: New `hasUnpairedSurrogate(value)` reports whether any string value or object key (at any depth) holds an unpaired UTF-16 surrogate, which has no UTF-8 encoding.
- ce129e1: Strict `result_hash` binding no longer depends on whether a receipt's key is present or well-formed: `verifyReceipt(receipt, { strictHashBinding: true })` checks `result_hash` on every node of the delegation tree, including a node with no `public_key` or a malformed one (which still fails its signature check). Under strict binding a `public_key` that is not 64 hex characters is unusable rather than decoded leniently. New `collectReceiptTreeErrors(result)` flattens a `verifyReceipt` result into per-node failures (depth, `task_id`, path, message); `motebit verify receipt` now reads its signature and `result_hash` checks from it at every delegation depth, so it can no longer report a tree as bound while `motebit-verify` rejects it.

  Under strict hash binding, a receipt that contains an unpaired UTF-16 surrogate in any string is invalid (`verifyReceipt(receipt, { strictHashBinding: true })` reports the §11.4 reason as a `result_hash` failure): UTF-8 is undefined for such a string (spec/execution-ledger-v1.md §11.4), and substituting U+FFFD would let two distinct results share one signature and one `result_hash`. Signature-only verification is unchanged: `verifyExecutionReceipt`, `verifyExecutionReceiptDetailed`, `verifyReceiptVerdict` and `verifyReceipt` without strict binding return exactly the verdicts they returned before, so receipts already signed keep verifying in the runtime and the relay. Under strict binding a `delegation_receipts` entry that is not an object reads invalid (§11.5) instead of throwing; the default keeps its existing behaviour there too.

- ce129e1: Receipt producers never emit an unpaired UTF-16 surrogate (spec/execution-ledger-v1.md §11.4). `buildServiceReceipt`, the runtime's task handler, the CLI daemon's direct mode and `motebit smoke x402` repair the text they produce (U+FFFD, the same bytes a UTF-8 encoder writes, so a `result_hash` computed earlier still binds) before hashing; anything still malformed when it reaches the signer is refused, not repaired (see the signing-boundary changeset), and the `read_url`, `web_search`, `read_file` and `shell_exec` tools truncate their output without splitting a surrogate pair.
- ce129e1: One signing boundary for well-formed text. New `canonicalJsonForSigning(obj)` is `canonicalJson`, fail-closed: it throws the new `UnpairedSurrogateError` (with the offending `path`) when any string value or object key, at any depth, holds an unpaired UTF-16 surrogate, which has no UTF-8 encoding (spec/execution-ledger-v1.md §11.4). Every receipt signer in `@motebit/crypto` signs through it (`signExecutionReceipt` and so `signSovereignPaymentReceipt`, `buildServiceReceipt`, the runtime task handler, the smoke worker), as do the tool-invocation, computer-session, delegation, approval, dispute-filing, consolidation, identity, content-artifact, deletion-certificate, eval, routing-transcript, skill and roster signers. It refuses rather than repairs: `signExecutionReceipt` no longer rewrites a malformed `result` to U+FFFD, and it refuses to embed an old `delegation_receipts` child that carries one. Repair belongs where text is produced (`toWellFormedText` / `truncateWellFormed`). Well-formed input signs byte-identically. Verifiers keep `canonicalJson`: every default reader returns exactly its previous verdict, and receipts signed before this change still verify. A static gate, `check-signed-text-wellformed`, fails any signer that reaches `ed25519Sign` / `signBySuite` over canonical JSON without the guard; money-record signers (settlement, withdrawal, invoice, cost, bond, waiver, dispute resolution) and relay-side signers are pinned as known exceptions for their own review.

  `motebit verify receipt` (strict default) now checks well-formedness before the wire schema, so a surrogate in any field or object key reports the §11.4 reason instead of a schema error; `--lenient` is unchanged.

- ce129e1: Sovereign payment receipts now bind every hash to the bytes it names. `signSovereignPaymentReceipt` sets `result_hash` to `hex(SHA-256(UTF-8(result)))` of the receipt's own synthesized `result` text, so the receipt verifies under strict hash binding (`motebit-verify`, `motebit verify receipt`). Before this change it signed the caller-supplied hash of the paid service's result as `result_hash`, so a strict verifier rejected every real sovereign payment receipt.

  The paid service's result hash now travels in a new optional, signature-bound `ExecutionReceipt` field, `service_result_hash`: the SHA-256 of the paid service's result bytes, as asserted by the payer and signed by the payee (`spec/settlement-v1.md` §7). The field is additive. It is absent on every other receipt, and receipts without it sign and verify byte-identically to before. When present, strict verifiers (`motebit-verify`, `motebit verify receipt`, `verifyReceipt(…, { strictHashBinding: true })`) check that it is a 64-character lowercase hex digest, and every verifier reports it. The signature-only defaults (`verifyReceipt` / `verify` / `verifyArtifact` without strict binding, `verifyReceiptVerdict`) do not check its shape and return exactly their previous verdicts. Deprecation note: the defaults will check the shape too in the next major of `@motebit/crypto` / `@motebit/verifier`; a producer should emit only a SHA-256 hex digest there today. `signSovereignPaymentReceipt` refuses an input `result_hash` that is not such a digest. Receipts issued before this change still verify signature-only (`--lenient`); under strict binding they fail, because their `result_hash` does not bind their `result`.

### Patch Changes

- ce129e1: `verifyReceipt(receipt, { strictHashBinding: true })` now applies the `result_hash` binding check recursively to every `delegation_receipts` entry at every depth. Previously only the outer receipt was checked, so a signed chain whose nested child carried a `result_hash` that is not `hex(SHA-256(UTF-8(result)))` verified as valid under strict mode. A failing child is reported invalid, its error names its delegation depth and `task_id`, and the parent's `§11.5` delegation error carries the child's reasons. Behaviour without `strictHashBinding` is unchanged (signature-only at every depth, identical messages); the option type is unchanged.
- 3156fc4: Delegation-family keys verify only in their canonical spelling (64 lowercase hex, the pattern the committed `standing-delegation-v1` / `delegation-token-v1` / `delegation-revocation-v1` JSON Schemas already declare). `findGrantRevocation` binds a revocation to a grant by exact `delegator_public_key` equality, but the verifiers decoded keys leniently (`"AB"` ≡ `"ab"`, `"0g"` ≡ `"00"`), so a revocation the delegator signed with another spelling of its key verified yet bound nothing, and a grant spelled in uppercase verified yet could not be revoked by the delegator's canonical revocation — `verifyDelegationTokenVerdict` reported `revocation: fresh` and `isFullyVerified: true`, and the runtime's `verifyGrantForTurn` returned a verified grant, for a revoked grant. Now `verifyDelegation` and `verifyStandingDelegation` reject a non-canonical delegator or delegate key, `verifyDelegationRevocation` rejects a non-canonical delegator key, and `signDelegation`, `signStandingDelegation` and `signDelegationRevocation` throw on one rather than emit an artifact every verifier rejects (spec §5: a producer MUST NOT emit a non-canonical key).

  Stricter verification: a delegation artifact whose key is uppercase, mixed-case or non-hex no longer verifies. Fresh mints and the CLI emit lowercase (`bytesToHex`), and the wire schemas already refuse other spellings, so no artifact a schema accepts is affected. A stored identity config could carry another spelling of the same key; the molecule-runner self-grant mint now canonicalizes it (see the ignored changeset). The relay's comparison of a revocation's key against the keys it holds for the delegator stays case-insensitive (legacy device rows); only the artifact's own key must be canonical.

  `motebit` (CLI): `motebit grant revoke` on a stored grant whose delegator key is not canonical prints one line saying the grant verifies nowhere and is already inert, and exits 1 — before the passphrase prompt — instead of dying on the signer's throw.

- 0ab2e3d: The published package now includes its own `CHANGELOG.md`. Until now the `files` allowlist left it out, so npm, yarn and the CDN mirrors showed no changelog, or the repository's root changelog, which stops at 0.3.0. No code changed.
- ce129e1: `verifyReceipt` without `strictHashBinding` (and so `verify`, `@motebit/verifier`'s `verifyArtifact` / `verifyFile` defaults) returns exactly the verdicts it returned before this release line, byte for byte: its existing `public_key` decode and length check, its keyless early return (no extra `§11.5` errors), and its handling of a `delegation_receipts` entry that is not an object. The 64-hex key rule, the full nested walk and the `§11.4` / `§11.5` strictness apply only under `strictHashBinding`. `motebit-verify --lenient` reports a receipt the signature-only verifier throws on as invalid (exit 1) instead of as an unreadable file (exit 2).

## 4.0.1

### Patch Changes

- **Security: a credential or presentation verifies only when its signer is its issuer (or holder).** Credential verification now requires the proof's signer to be the credential's issuer.

  `verifyVerifiableCredential`, `verifyVerifiablePresentation`, and `verify()` (its credential and presentation results) now check that the DID part of `proof.verificationMethod` (before `#`) equals the issuer's DID. The issuer may be a string or an object with an `id`. A presentation's signer must likewise be its `holder`. For `did:key` this is exact DID equality, and the verification key is then derived from that DID. An issuer or holder using any other DID method is refused (fail-closed), because this package cannot resolve which keys such a DID authorizes.

  `verify()` reports a failed binding as an error at path `issuer` (credential) or `holder` (presentation), and `CredentialVerifyResult.issuer` now also reports the `id` of an object-form issuer.

  Credentials and presentations issued through this package's own issuance functions (`issueGradientCredential`, `issueReputationCredential`, `issueTrustCredential`, `createPresentation`) already set the issuer or holder to the signing key's `did:key`, so they are unaffected. A caller who signs a credential with `signVerifiableCredential` must set `issuer` to `publicKeyToDidKey(publicKey)` of the signing key, or the credential will not verify.

## 4.0.0

### Major Changes

- 17a81e5: **Security: a guardian named only by the identity file being verified no longer establishes binding.** `verifyKeyBindingAtTime` fell back to the presented file's own `guardian.public_key` whenever the caller passed no guardian. That guardian is signed only by the file's current key, which is the key a recovery link installs, so it proves nothing. An attacker who knew only a sovereign motebit's genesis **public** key could name their own guardian, sign a guardian-recovery link from the genesis key to their own key, and get `{ bound: true, sovereign: true }` from `verifyKeyBindingAtTime`, `true` from `verifyMigratingKeyBinding`, a bound result from `verifyIdentityBindingAnchored` (given an inclusion proof for that key), and `binding: "sovereign"` from `verifyReceiptDocument(text, { identity })`. No victim secret was needed.

  The rule now: a guardian supplied only by the artifact being verified may be checked for signature integrity, but can never establish authority. The change is fail-closed by default. No flag, option or legacy mode restores the fallback.

  - `@motebit/crypto`:
    - `verifyKeyBindingAtTime`: when the succession chain contains a guardian-recovery link and the caller passes no guardian, it returns `bound: false` with `guardianAuthority: "not_established"`. The links are still checked against the file's guardian, and that result is reported as `successionIntegrity`. The fourth parameter is renamed `trustedGuardianPublicKeyHex`. Its position and type are unchanged. It is the only guardian a recovery link is checked against for binding, and only a well-formed 32-byte hex value counts as supplied (`null`, `""` or malformed reads as `not_established`). The refusal covers every key of such a chain, including the genesis key and prefix keys reached by ordinary rotation before the recovery.
    - `KeyBindingResult` gains three optional fields that keep the properties apart: `genesisCommitment` (the id commits to the genesis key; a fact that authorizes nothing on its own), `successionIntegrity` and `guardianAuthority` (`"not_required" | "caller_trusted" | "not_established"`). Current authority is not established by any offline verifier, and no field claims it.
    - `verifyMigratingKeyBinding` gains an optional fourth parameter, `trustedGuardianPublicKeyHex`. The guardian in the presented file is never used.
    - `verifyIdentityBindingAnchored` renames its last parameter to `trustedGuardianPublicKeyHex`, with the same meaning.
    - The `verify()` identity path is unchanged: `succession.valid` still checks a recovery link against the file's own guardian. That is an integrity claim about the file, never a binding claim.
  - `@motebit/state-export-client`: `verifyReceiptDocument` gains the option `trustedGuardianPublicKey`. Without it, a chain through a recovery link no longer lifts a receipt above `integrity-only`. The exception is a receipt that is sovereign on its own, because its key is the genesis key the id commits to (the receipt-alone check).
  - receipt.computer (`@motebit/verify-web`, not published): no page grade changes. Since #1115 it grades only on its own guardian-stripped served-chain check and the receipt-alone check. The verifier's raw `binding` it receives moves lower for recovery chains, and the page does not grade on that value.

  Tests: `packages/crypto/src/__tests__/guardian-not-trust-root.test.ts`, `packages/state-export-client/src/__tests__/receipt-document-guardian.test.ts` and `apps/verify/src/__tests__/receipt-computer-guardian-grades.test.ts`.

  Tampers: `scripts/tampers/guardian-not-trust-root.ts` has seven entries, all red. Doctrine: `docs/doctrine/identity-binding-verification.md` § "A guardian named by the artifact is never a trust root".

  ## Migration

  **Why major for `@motebit/crypto`.** A verification rule tightened, so previously accepted inputs now fail. `docs/doctrine/release-versioning.md` names that as a major trigger. The broken previously-valid caller is concrete: `verifyKeyBindingAtTime(file, key, t)`, or `verifyMigratingKeyBinding(id, key, file)`, on a legitimate identity whose chain runs through a guardian recovery and whose guardian is only in the file. That call returned bound (or `true`) and now returns `bound: false` (or `false`). The type surface change is additive, but the verdict change is the break. There is no deprecation window, because the old default is the vulnerability (the deprecation-lifecycle "forbidden-silent-compat" case).

  **Why minor for `@motebit/state-export-client` (0.x).** Under 0.x semver a minor is the breaking-change signal (`^0.6.2` does not admit `0.7.0`). A major would promote the package to 1.0.0, which is a separate decision (`docs/doctrine/promoting-private-to-public.md`).

  **Before:** the guardian came from the file being verified.

  ```ts
  const r = await verifyKeyBindingAtTime(identityFile, receipt.public_key, receipt.completed_at);
  // recovery chain + identityFile.guardian present  ->  { bound: true, sovereign: true }

  const view = await verifyReceiptDocument(text, { identity: identityFile });
  // -> binding: "sovereign"
  ```

  **After:** pass a guardian you trust independently of the material you are verifying.

  ```ts
  // pinnedGuardianHex: held on your own device, registered with you under the
  // identity's key, or configured by your operator. NEVER identityFile.guardian.
  const r = await verifyKeyBindingAtTime(
    identityFile,
    receipt.public_key,
    receipt.completed_at,
    pinnedGuardianHex,
  );

  const view = await verifyReceiptDocument(text, {
    identity: identityFile,
    trustedGuardianPublicKey: pinnedGuardianHex,
  });

  const ok = await verifyMigratingKeyBinding(
    motebitId,
    presentedKey,
    identityFile,
    pinnedGuardianHex,
  );
  ```

  If you have no independent guardian, leave the parameter out. A chain through a recovery link then reads as not bound, with `guardianAuthority: "not_established"` and `successionIntegrity` reporting whether the links' signatures hold. Do not copy `identityFile.guardian.public_key` into the parameter. That trusts whoever wrote the file, and it reopens the hole.

  Unaffected: chains made only of ordinary rotations, and never-rotated identities.

  Affected, and easy to miss:

  - **Genesis-key receipts.** Unchanged through `verifyReceiptDocument` and `verifyMigratingKeyBinding`, which have the receipt-alone check. But `verifyKeyBindingAtTime(file, genesisKey, t)` and `verifyIdentityBindingAnchored` now return unbound when the chain contains a recovery link and no trusted guardian is passed.
  - **Prefix keys.** For a chain genesis→k1 (ordinary)→k3 (recovery) with no trusted guardian, k1 at a time before the recovery goes from bound/sovereign to unbound, and a k1 receipt goes from `sovereign` to `integrity-only`. This is deliberately conservative; whether prefix keys may bind without the guardian is an open decision.

### Patch Changes

- 3e9f65f: **A malformed identity file never throws and never binds.** `verifyKeyBindingAtTime` read `identity.succession ?? []` and then used it as an array: a `succession` that was a string threw `TypeError: chain.some is not a function`, an array holding `null` threw on `chain[0].old_public_key`, and an object or number was read as "no rotations", binding the genesis key on a history the file does not actually carry. Every wrapper inherited the throw, including `verifyMigratingKeyBinding` and `verifyIdentityBindingAnchored` (documented never to throw) and `@motebit/state-export-client` `verifyReceiptDocument` (documented "never throws on bad input").

  - `@motebit/crypto`: a `succession` that is present but not an array of record objects, or an identity file with no `identity.public_key` string, now returns `bound: false` with a reason. Absent or `null` still means "never rotated".
  - `@motebit/state-export-client`: `verifyReceiptDocument` contains each binding rung, so a rung whose check throws on an unreadable identity file simply does not lift the receipt; the ladder continues and the result stays at what the receipt's own signature proved.

  Tests: `packages/crypto/src/__tests__/key-binding-malformed-succession.test.ts`, `packages/state-export-client/src/__tests__/receipt-document-malformed-succession.test.ts`; tampers `scripts/tampers/key-binding-malformed-succession.ts`.

## 3.21.2

### Patch Changes

- 6a71079: Make `@motebit/protocol` a required (non-optional) peer dependency. The published type declarations import `@motebit/protocol`, but npm never installs an optional peer, so a plain `npm i @motebit/crypto` failed to type-check under `skipLibCheck: false` (TS2307). npm ≥ 7 and pnpm now install `@motebit/protocol` automatically, so a standalone TypeScript install type-checks. The runtime stays zero-dependency — the protocol import is type-only.

## 3.21.1

### Patch Changes

- fc27444: Declare `@motebit/protocol` as an optional peer dependency. The published type declarations import `@motebit/protocol` (19 `.d.ts` files), but the manifest declared nothing, so a standalone TypeScript consumer with `skipLibCheck: false` failed with `TS2307: Cannot find module '@motebit/protocol'`. The peer is optional and type-only: `dependencies` stays empty, nothing is auto-installed, and runtime behaviour is unchanged. TypeScript consumers that type-check libraries install `@motebit/protocol` alongside. `lint:pack` now packs the package, installs it into a scratch consumer with only its declared dependencies, and type-checks it with `skipLibCheck: false`.

## 3.21.0

### Minor Changes

- 22d6607: A paid P2P delegation pays the fee rate the relay declares, read from the relay's signed metadata — not a hardcoded 5%.

  spec/market-v1.md §5.1 lets a relay set its own fee rate and spec/discovery-v1.md §3.2 has it publish that rate as `fee_rate` in its signed `/.well-known/motebit.json`. The delegator client ignored it and always paid 5%, so against a relay running any other rate the relay rejected the proof after the payment had already been sent.

  - `@motebit/crypto`: new `verifyRelayFeeRate(metadata, trustedPublicKeyHex, { expectedRelayId? })`. It accepts a relay's declared `fee_rate` from a `RelayMetadata` document only when the document is signed by the key the caller already trusts for that relay, never by the key the document names for itself. A verified document returns `declaredFeeRate`, which is `undefined` when the field is missing; the caller then applies `PLATFORM_FEE_RATE`, so crypto takes no value dependency on protocol. A rate that is not a finite number in [0, 1), a different key or `relay_id`, or a bad signature gives `ok: false`. It does no I/O.
  - `@motebit/protocol`: `computeFederatedFeeSplit(budgetMicro, feeRate, executorFeeRate = feeRate)` applies each relay's own rate (relay-federation-v1 §7.1). With two arguments the result is unchanged. `computeP2pFeeMicro` and `computeFederatedFeeSplit` now also reject a `NaN` rate; before, it slipped past the range check.
  - `motebit` (bundled runtime): a P2P hire reads the relay's rate from metadata signed by the pinned relay key. A federated hire reads the executor relay's rate from metadata signed by the peer key the pinned origin vouches for, fetched from the endpoint the origin lists in its own signed `federation_peers`. If the metadata can't be verified or the rate is malformed, the hire stops before the payment is priced, with the new `relay_fee_rate_unverified` error, and no funds move. A relay that does not publish a rate is still paid 5%.

- 97a0695: Pairing binds the relay-supplied `motebit_id` to the transferred identity key — rotated identities included, whether or not the relay ever saw the rotation — refuses a key the relay's verified chain shows superseded or forked, refuses an approval whose key transfer is missing or does not verify, refuses non-canonical ids, and every identity-verify path (the canonical `motebit-verify` included) reads the succession chain.

  `@motebit/crypto`:

  - `verifyPairingIdentityBinding(motebitId, transferredPublicKeyHex, { successionSources?, guardianKey? })` — the binding ladder applied at pairing, offline, with no operator trust:
    - `motebitId` must be a canonical spelling: a lowercase UUIDv7, UUIDv8 or UUIDv4, or a `did:key`. Anything else (case-folded, braced, `urn:uuid:`-prefixed, hyphenless, padded, empty, a non-RFC variant, an unminted UUID version such as v1/v6, or free text) is refused (`malformed_id`), never normalized. UUIDv4 is accepted because desktop/mobile seed-only restore minted `crypto.randomUUID()` ids from 4d19695e (2026-05-15) until 6c0c710c (2026-05-22) and the relay admits them; refusing them locked those identities out of pairing;
    - the id is the self-certifying commitment to the key → accepted (`sovereign`);
    - a UUIDv8 / `did:key` whose CURRENT key (after rotation) is the transferred key → accepted (`sovereign`) only when the succession records connect them: every link verified, the chain continuous and strictly ordered in time, rooted at the key the id commits to, ending at the transferred key. `successionSources` are tried in order (records, or lazy loaders; at most 256 records read from any one source), each later one only when the records so far do not bind; records are self-verifying, so no source is trusted — a withheld, failed or forged chain only refuses;
    - a lineage that runs through a guardian-recovery link with no `guardianKey` pinned on the device → refused with `guardian_recovery_unverifiable` and a sentence saying why and what to do;
    - once a UUIDv8 / `did:key` binds, the relay's served chain (`relaySuccession`, a new option — fetched once, also the last fallback source) is ALWAYS fetched and checked against the lineage: a verified record in it that rotates the transferred key away (the relay chain extends the transfer's), or gives a key on the lineage a second successor (two different successors of one key — equivocation; the transfer's own records are checked for this too) → refused with `identity_fork`, `identity fork detected for motebit_id …`. Only verified records count, so a relay can prove a fork but never manufacture one; a relay chain that equals or is a prefix of the lineage (an offline rotation not yet uploaded) is no conflict;
    - a legacy UUIDv7 or UUIDv4 commits to no key → accepted at `unverified`, and the relay is not consulted.
  - New exported types `PairingIdentityRefusalCode` (incl. `identity_fork`), `PairingSuccessionSource`, `PairingRelayCheck`; `PairingIdentityBindingResult` gains `code`, `relayCheck` (`no_conflict` / `unreachable` / `not_checked`) — how far the acceptance was checked against the relay, reported rather than implied — and `lineage`: on a `sovereign` acceptance, the VERIFIED links genesis → transferred key (empty when the id commits to the key itself), the only records a pairing device may persist.
  - `identityVerifyOutcome(result)` — an identity file is intact only when its signature AND its succession chain verify.

  `@motebit/protocol`: `KeyTransferPayload` gains three optional fields, present together or not at all — `encrypted_succession`, `succession_nonce`, `succession_tag`: Device A's own key-succession records, AES-256-GCM-sealed under the same derived transfer key as the seed. Additive and backward-compatible: a payload without them is the earlier shape; an earlier Device B ignores them; the relay stores the transfer opaquely and passes them through.

  Pairing on mobile, desktop and web:

  - Device A seals its own succession records into the key transfer (the bound identity file's chain and the roster replica's verified links). A sovereign identity rotated while no relay was configured — the relay's `/succession` is `[]` because nothing uploaded the rotation — now pairs; the previous revision of this change could never pair it.
  - Device B runs one shared acceptance path (`openPairingKeyTransfer` in the private `@motebit/encryption`): the transfer is REQUIRED (none, undecryptable, or a seed that does not re-derive its `identity_pubkey_check` → refused), then the binding above — the transferred chain first, the relay's public `GET /api/v1/agents/:motebitId/succession` as the fallback and, whenever the relay is reachable, as the fork check. Refused ⇒ `Pairing refused: …` (a fork: `Pairing refused: identity fork detected …`) with nothing written (keyring/config, in-memory identity, private key and the relay device registration untouched), shown by the pairing UI. The result carries `relayCheck`.
  - Device B persists what it verified: `openPairingKeyTransfer` returns the verified lineage (`succession`), and after acceptance each surface's `completePairing` merges it into its roster replica through one shared helper (`persistVerifiedLineage` in the private `@motebit/surface-kit`, which re-verifies — only a continuous, signature-verified chain to the held key is ever written — and merges idempotently). Before this, B verified the chain and dropped it, so when B (now holding the rotated key) approved the next device C, B's transfer carried no chain and the relay held none: C refused (`does not bind … no verified succession chain`) — a lockout of a current-key holder past the first hop. A → B → C now pairs for every identity kind (never-rotated, rotated online/offline/several times, `did:key`, legacy v7/v4).
  - Restore from a motebit.md on web and mobile keeps the file's verified chain in the roster replica (`persistIdentityFileLineage`): web keeps no identity file and mobile's bootstrap regenerates it without the chain, so a device restored from an offline-rotated identity could never be Device A for it. (Desktop keeps the file itself.)
  - The machine roster's identity-file rule (`boundIdentityFile`) now requires an intact file — signature AND succession chain — before a file contributes records or a guardian.

  `@motebit/verifier` / `@motebit/verify`: `verifyArtifact` / `verifyFile` route an identity file through `identityVerifyOutcome` — a signature-valid `motebit.md` whose succession chain does not verify now reads `valid: false` with a `succession chain invalid: …` error, so `motebit-verify` prints `INVALID (identity)` and exits 1 instead of `VALID (identity)` / exit 0 (what `motebit verify` already said: `Succession: invalid`). A correctness fix to the verdict, not an API change: the pinned surface (`verifyArtifact`, `verifyFile`, `formatHuman`, `VerifyResultWithBinding`, `VerifyResult`) keeps its shape; only a forged chain's verdict changes, from a wrong VALID to INVALID.

  `motebit verify <motebit.md>`, `motebit verify <bundle dir>`, `motebit rotate` (pre-check and post-rotation self-check), `motebit run`/daemon identity load, `create-motebit verify` / `create-motebit rotate` (pre-check and self-check), desktop `verifyIdentityFile`, web/mobile `verifyMotebitMd`, and the shared `importIdentityFile` (restore preview on all three app surfaces) reject a broken succession chain instead of reporting the identity intact.

  Residuals, stated rather than hidden:

  - A legacy UUIDv7 commits to no key, so a relay can still name one for any transferred key (the key transfer is not authenticated against the relay, which knows the pairing code) — that rung stays `unverified`, as it reads everywhere else.
  - A guardian-recovered identity is refused at pairing by design: no guardian key is pinned on the pairing device, and one carried by the pairing could be the relay's, which would let it forge the lineage. The error says so and points to restoring from the identity's motebit.md with its current recovery seed. Seed-only restore does not recover a rotated identity's id.
  - An older Device A sends no chain; then a relay that withholds the chain can deny pairing to a rotated identity (availability, not integrity): it cannot make the device adopt a wrong id.
  - The fork check is only as good as the relay's reachability and its honesty about what it holds. While the relay is unreachable (the fetch fails), a holder of a superseded key can fork: it signs `K_old → K_x`, seals that in the transfer, and Device B accepts `K_x` at `sovereign` with `relayCheck: "unreachable"`, because the transfer chain verifies and nothing it can see contradicts it. Likewise a relay that withholds the real later links (serves a prefix, or `[]`) hides the fork — indistinguishable on Device B from a rotation not yet uploaded. A relay cannot forge a fork (only verified records count), so the worst it can do is hide one or, by serving real conflicting records, deny pairing to a key that is in fact superseded or forked.
  - With no relay configured on Device B (mobile without a sync URL), only the transfer's own records are checked (`relayCheck: "not_checked"`).

- 36f4432: `resolveRosterKeyChain({ motebitId, held, records, guardianKey? })` — the key chain a consumer hands `verifyHostRoster` (machine roster part C, increment C-0).

  It walks backward from the key the client holds, by linkage: at each key, the succession records whose `new_public_key` is that key, each verified with `verifyKeySuccession` (a guardian-recovery link against a pinned guardian key), deduplicated by `(old, new)` only after verification. Timestamps are never read, so two rotations recorded out of order (#706) resolve. `records` is the union of every source the client has (its cache, the relay's `/succession`, local `motebit.md` files) in any order, duplicates allowed; unrelated or malformed records are ignored.

  Ancestry problems are disclosed, never refused, because the roster's active set does not depend on them (spec §6 property 7): `ancestry` is `rooted` (the key binds to a sovereign-shaped id; the genesis ends the walk and its predecessors are listed, not walked), `unrooted`, `forked_below`, `recovery_limited`, or `cycle_below` (a cycle strictly below the held key — an old-key self-loop or 2-cycle — stops the walk before the repeat). Sibling branches below the held key are listed in `branches`; a guardian-verified one sets `suppress_universal_claims`.

  Exactly three refusals come from record content: `duplicate_key` (a cycle through the held key: it is its own verified ancestor, as after a rotation back to it, #775; checked first), `fork_at_held`, and `held_key_superseded` (a verified record rotates the held key away). Each carries the verified records that caused it. A malformed call (not the records) returns `malformed_input`.

- fcf9bee: Add `SyncHoldReceipt` (spec `motebit/sync-hold-receipt@1.0`, Draft): a relay-signed, receipt-family record of which synced event ids the relay stores for an identity. Each entry is `{ event_id, digest, redacted, seq? }`. The receipt echoes the client's request nonce, and on a pull page it covers the page's seq range (`page`).

  - `@motebit/protocol`: `SyncHoldReceipt`, `SyncHeldEvent`, `SyncHoldPage`, `SYNC_HOLD_RECEIPT_SPEC_ID`.
  - `@motebit/crypto`: `signSyncHoldReceipt`, `verifySyncHoldReceipt` (fail-closed, typed reasons; REQUIRED `expectedPublicKey` pin, `expectedNonce` echo and `expectedMotebitId` — `VerifySyncHoldReceiptExpectations`), `computeSyncEventDigest`, `computeSyncEventDigestSync` (the same digest, synchronous, with an injectable SHA-256), `SyncDigestHash`, `SYNC_HOLD_RECEIPT_SUITE`, `SYNC_HOLD_RECEIPT_SPEC_MIRROR`.

  A page receipt may list a subset of its page (an event of unknown redaction status is omitted, never signed as unredacted).

  Additive only. No existing type or verifier changes.

### Patch Changes

- fa009df: `verifyHostEnrollment` / `verifyHostRetirement`: the body verifier no longer carries an unreachable key-shape guard — the shape guards that gate every call already hold `public_key` to 64 lowercase hex. Behavior unchanged (#696).
- 97f0838: Key rotation refuses while the old address holds value or the relay holds an open obligation to it, unless explicitly acknowledged; a derived settlement address moves with the key. A motebit's Solana address IS its current Ed25519 identity key, and a rotation retires that key — the CLI erases it once the relay records the rotation — so rotating with SOL, USDC or any SPL token at the old address, or with a withdrawal or P2P payment still headed there, was a permanent loss with no warning.

  What is enforced: `motebit rotate` reads, before anything is minted, written ahead, submitted or erased, (a) the old address's on-chain SOL and SPL token balances and (b) the relay's open obligations to that address — `pending` / `processing` (including freeze-held) withdrawals whose destination is it, and P2P tasks admitted with it as the worker leg and not yet verified — through a new authenticated read, `GET /api/v1/agents/:motebitId/rotation-obligations?from=<key>` (`account:balance` audience, first-person; `RELAY_ROUTE_AUDIENCES` gains it). It refuses when either shows value, naming the address, each holding and each obligation with its remedy (move the funds off first; cancel or let a withdrawal complete; let a P2P task settle and verify), or `--abandon-funds`. A read that fails refuses too (fail-closed) unless `--abandon-funds` is given, so an emergency rotation of a compromised key stays possible. The relay never rewrites a withdrawal destination or an admitted task's pay-to address (that would be the relay creating destination authority); it only moves a `settlement_address` / listing `pay_to_address` that is derived from the retired key. `npx create-motebit rotate` reads on-chain holdings the same way; it refuses outright for any identity with a relay configured, so it has no relay obligations to read.

  Server-side backstop (chosen: record, not refuse): `applySuccession` reads the same obligations before it writes, returns them as `open_obligations` (in the `/rotate-key` response) and logs them (`succession.open_obligations_to_retired_key`) for every door, including an acknowledged rotation, a guardian recovery and the register door. It does not refuse: a signed acknowledgment field on the succession record would be a wire-format change to a signed artifact, out of scope for this round.

  Deferred, not covered: the window between the balance / obligations read and the erase (a deposit, sweep or new obligation landing in between); token-account rent and stake / nonce authorities held by the old key are not counted as value; an automatic sweep of the old address to the new one. `@motebit/crypto`'s `signGuardianRecoverySuccession` now documents that a recovery cannot reach funds at the old key's address (they stay recoverable only with the old key).

- b6e1b2d: `verifySignedToken` now rejects, fail-closed, a signature-valid token whose core claims are missing or mistyped (spec/auth-token-v1.md §3: "A verifier MUST reject tokens missing any of them"). Previously a token with no `exp` verified as never-expiring (`undefined <= now` is false), and `mid` / `did` / `iat` were never checked. `iat` / `exp` must be safe integers (epoch ms); `mid` / `did` / `jti` / `aud` must be non-empty strings. Every in-repo producer mints through `mintAudienceToken`, which always sets all six, so no conforming token changes verdict. Sibling relay change: `dispute-filer-authority-ignored.md`.
- ac80972: Pin the cryptosuite wherever `suite` sits outside the signed bytes (F-20).

  `verifyTransparencyDeclaration`, `verifyAgentRevocationRecord` and `verifyAgentRevocationFeed` (`@motebit/state-export-client`) and the multi-signature arms of `verifyDeletionCertificate` (`@motebit/crypto`) dispatched signature verification on a `suite` value the signature does not cover, so an artifact whose `suite` was rewritten to any other registered `SuiteId` without re-signing still verified. Each verifier now pins the suite its artifact is produced under (`TRANSPARENCY_SUITE`, `AGENT_REVOCATION_SUITE`, `DELETION_CERTIFICATE_SUITE`) and rejects anything else (`unsupported_suite` / signature invalid). Every producer already stamps exactly these suites, so every previously valid artifact still verifies; the signed bytes are unchanged.

## 3.20.0

### Minor Changes

- f8dd5b3: The machine roster's two artifacts and the reduction over them: `HostEnrollment`, `HostRetirement`, `verifyHostRoster`.

  "Every machine" is a statement about a set, and until now nothing owned the set — a relay inferred a motebit's machines from whichever sockets were live, so an offline machine was simply not a machine, and two attempts to make a verb reach every machine (#681, #687) were withdrawn for reporting against a set they had guessed. Membership is now something the sovereign signs and a relay only transports. Doctrine: `docs/doctrine/machine-roster.md`. Spec: `spec/machine-roster-v1.md` (`motebit/machine-roster@1.0`, the thirty-fifth).

  `@motebit/protocol`: the two wire types, `HOST_ROSTER_SPEC_ID`, the domain tags `HOST_ENROLLMENT_TYPE` / `HOST_RETIREMENT_TYPE`, and the shape guards `isHostEnrollment` / `isHostRetirement`.

  `@motebit/crypto`: `signHostEnrollment` / `verifyHostEnrollment`, `signHostRetirement` / `verifyHostRetirement`, `hostEnrollmentId` / `hostRetirementId`, `verifyHostRoster`. Still verifies standalone: the import from `@motebit/protocol` is type-only and the shape checks are restated locally, pinned to protocol's by a parity table.

  **The law**

  - **A set, not a chain.** Every machine of a motebit holds the same key and nothing coordinates them, so concurrent writers are the normal case. A 2P-set per entry, an observed-remove set per machine, merged by union.
  - **An entry's id is the SHA-256 of its signed body — never the whole artifact.** A signature's spelling is the one part of an artifact nothing signs. The first draft hashed it, and review showed with a probe that anyone holding a copy, with no key, could re-spell a _retired_ enrolment into a new id that still verified.
  - **The unit is the machine, not the entry.** A machine is `active` while any enrolment at its highest epoch stands, and the verdict lists exactly those, so a surface can retire all of them.
  - **A signed domain tag, and a frozen body.** Without `type`, this and a device self-registration are one suite over the same fields but one name. The body is frozen for major 1 — an id is a hash of it and validators are strict, so an added field would silently drop a producer's machines from every existing consumer's roster. Evolution is by new artifact types that reference an enrolment by id.
  - **As strict as the wire schema, even for authentic bytes** — exact keys, the literal suite and tag, lowercase hex, unix ms as an integer in [0, 2^53 − 1] and never `-0`, and a signature in its **one** canonical spelling: 86 characters of unpadded base64url whose last is `A`, `Q`, `g` or `w`. (Eighty-six characters carry four bits more than a signature has; the full alphabet in that last position gave every signature sixteen spellings that all verified.)
  - **An unusable question is refused, never answered with an empty roster.** An empty or non-string `motebit_id`, a missing set, an empty chain, a malformed or repeated key: `{ ok: false, reason }`. "A halt reached every machine" over zero machines is vacuously true, and a throw is something a caller catches and defaults.

  **Rotation — the part that failed review twice, and why it is different now**

  The first draft took two _unordered_ sets of keys, "trusted" and "superseded". Round one: rotating un-retired everything. Round two: a _second_ rotation un-retired a machine. Both were patched as special cases, and the second patch is what made it obvious the model was wrong: a key history is an **ordered chain**, and a verdict that depends on where "today" cuts it is not a verdict about the machine. The reduction now takes `keyChain`, oldest → newest, and two rules replace the special cases:

  - **Rule A — authority flows forward only.** A retirement ends an enrolment iff it was signed at the same epoch or a later one. A stolen old key can never strike a current machine, _and_ a retirement signed before a rotation keeps ending what it ended.
  - **Rule B — a machine's status is a function of its highest-epoch enrolments only.** So the verdict is monotone under rotation: appending a key can turn `active` into `superseded`, and nothing else.

  That design was reviewed adversarially _before_ it was coded, which the first draft's was not. The review found the two rules sound and seven problems around them, all taken: an empty or repeated-key chain now yields **no roster** rather than an empty one ("a halt reached every machine" over zero machines is vacuously true); the verdict carries the **chain head** it was computed under, because a consumer with a stale chain computes a confident wrong roster and nothing can make that fail-safe, only attributable; and each machine carries `authenticated` — **only a status at the current epoch is**. Below it, a holder of an old key can flip `superseded` ↔ `retired` and mint ghost lines, because there is no trusted clock; what it can never do is touch an `active` line, and quantified statements run over those. The spec says so rather than promising a durability it does not have.

  **Nothing a party with no key can add changes the outcome.** Code review of the rebuild found the one place this was false, and it was self-inflicted: a cap of eight signature spellings tried per entry, in sorted order — added to bound a flood — let anyone serve eight garbage copies that sort ahead of a real _retirement_. A consumer unioning that store with an honest one never reached the good copy, and the machine was active again. Withholding cannot do that under union; flooding could. The cap is gone (the spec forbids one), every well-formed copy is tried, a copy that is not well-formed can never displace one that is (`{...e, device_name: undefined}` canonicalizes to the same id _and_ signature), and the spec now requires a store to verify an entry before holding it, so a junk-signature copy cannot squat an id slot. `tombstones` lists only _pending_ ones — a retirement Rule A ignores is not a machine being retired — and `-0` is refused as a time, because it canonicalizes to `0`.

  **A signer refuses to mint what no verifier will accept.** `signHostEnrollment` / `signHostRetirement` build the body field by field — never a spread of the caller's object — check it against the shape guard, and check that `public_key` is the key doing the signing; otherwise they throw. The natural way to re-enrol under a new key is `{ ...oldEnrolment, public_key }`, TypeScript does not excess-check a spread, and the old `signature` rode along _inside the body being signed_: an artifact that signed fine and verified nowhere. A daemon caches and re-presents what it minted, so that is a machine silently absent from "every machine", for good.

  **A repeated key has no roster.** `[A, B, A]` verifies as a succession today. First-index strands the current key in the past; last-index makes `B`'s retirements of `A`-era enrolments stop applying, so rotating _back_ would un-retire machines. With no trusted clock neither reading is sound, so the reduction refuses (`duplicate_key`) and the spec says why; forbidding the rotation is the identity layer's job.

  **How it is tested.** The first draft passed sixteen example tests while wrong in seven ways, so the universal claims are now eleven **property tests** over an authentically signed pool spanning a four-key chain and a stranger — partition, whole-result order/multiplicity invariance, monotonicity under rotation, no backward authority, re-spelling invariance, monotonicity under union, suffix invariance of the active set, relative-order-only, unusable-chain refusal, and — added after review, because every other property drew only from authentically signed input — that no keyless addition (garbage-signature floods, not-well-formed twins, junk) moves any machine. Both of the first draft's real rotation bugs, re-introduced, turn them red. The draws are bounded (at most 8 enrolments and 12 retirements each): every admitted entry costs a signature verification, and unbounded draws made the suite 44 seconds locally and a timeout in CI under coverage. Bounded, it runs in 5 — and the same tampers still turn it red, which was re-checked rather than assumed. Every defect either review found is also a named scenario. Thirty-four rules were tamper-checked; four tests did not bite at first and were fixed — three because they _edited_ a signed artifact, so the signature broke before the rule under test was reached.

- 1d0f3ec: Task admission — priced work enters through the relay's gate (`docs/doctrine/task-admission.md`).

  `@motebit/protocol`: new `TokenAudience` registry entry `task:dispatch` (`TASK_DISPATCH_AUDIENCE`) — the relay-signed per-task admission artifact a worker requires before running `motebit_task` (`mid` = worker, `sub` = relay task id). Registry append; no wire-format change to existing audiences.

  `@motebit/crypto`: `SignedTokenPayload` and `MintAudienceTokenInput` gain optional, audience-specific `sub` (JWT subject) and `digest` (hex SHA-256 of the subject's content) claims, carried under the signature and omitted when absent. Additive — every existing audience is unaffected, and `verifySignedToken` behavior is unchanged.

  Consumers in this repo (private packages, no changeset): `@motebit/mcp-server` `McpServerConfig.taskAdmission` / `ServiceServerConfig.taskAdmission` and the new optional `dispatch_token` argument on `motebit_task` (spec `agent-mcp-surface` §5.1); `@motebit/molecule-runner` exposes `taskAdmission` (code-review and research opt in; the priced-by-default flip is deferred with a recorded trigger and a loud boot warning); the relay attaches the token to every MCP forward and returns it from `POST /agent/:id/task`; the Researcher forwards it to its atoms.

## 3.19.1

### Patch Changes

- 083867e: README fleet audit: correct every published-package README against the shipped bytes.

  Highlights: the CLI README now documents the recovery arc (`motebit restore`, `motebit seed`), the `grant` standing-delegation family, `id`/`wallet`, and the `--sovereign`/`--pay-new-agents` delegate flags; `@motebit/state-export-client` fixes a wrong first parameter on `verifyManifestAgainstBytes` (raw header string, not a parsed manifest); `create-motebit`'s agent quick start adds the required `MOTEBIT_PASSPHRASE`; `@motebit/crypto-appattest` fixes a non-JCS canonical-body example that produced the wrong digest when reproduced; `@motebit/crypto` drops a function removed at 3.0.0 and documents the hardware-attestation leaf family; `@motebit/protocol`'s example now typechecks; false zero-dependency claims corrected (sdk, verifier); `@motebit/verifier` is consistently described as library-only with `@motebit/verify` as the CLI; all relative repo links replaced with absolute URLs that survive npm rendering.

  An adversarial review pass then corrected two overstated scoring claims (android-keystore StrongBox, webauthn attestation_kind — both fields are surfaced but informational today), a wrong flag name (`skills audit --event-type`, also fixed in the CLI's own usage string), and an under-documented `deviceCheckContext` parameter on `verifyHardwareAttestationClaim`.

## 3.19.0

### Minor Changes

- 5b9ca67: Add `mintAudienceToken` — the canonical mint seam for audience-bound auth tokens — and sweep every monorepo mint site through it (drift gate `check-token-mint-canonical`, invariant #147).

  `createSignedToken` deliberately fills no defaults, so every call site restated `iat` / `exp` / `jti` / TTL — 23 sites across 17 files as of 2026-07-23, grown from ~9 a month earlier. Each restatement is a place for the freshness window or replay nonce to silently drift: the identity→authz instance of the shadow-the-constant class named in `docs/doctrine/composition-preserves-enforcement.md` (reduce the seams where enforcement can disappear). The helper owns the assembly (`iat` = now, `exp` = `iat + ttlMs` defaulting to `DEFAULT_SIGNED_TOKEN_TTL_MS`, `jti` from the platform CSPRNG with a fail-closed no-CSPRNG error) and returns `{ token, payload }` so sites that surface expiry read `payload.exp` instead of re-deriving it. Injected-clock callers (relay-client's token cache, runtime-host's attach handshake) pass `nowMs` — the adapter-pattern clock idiom, not a freshness bypass.

  The sweep covers CLI, web, mobile, desktop, spatial, planner, molecule-runner, mcp-client, relay-client, runtime-host, and the relay's browser-sandbox minter; planner's injected `SovereignDelegationConfig.createSignedToken` field became `mintAudienceToken` (mint-shaped) so the seam covers injected minters too. `createSignedToken` stays public API — adversarial test fixtures need exact payload control — but non-test monorepo source minting through it now fails CI. Inventory: 146 → 147 invariants, 134 → 135 hard CI gates.

### Patch Changes

- 84fad0f: Internal cleanup: remove no-op type assertions flagged by typescript-eslint 8.65 (`no-unnecessary-type-assertion`), monorepo-wide. Type-level only — no runtime or API change. Where an assertion was masking a real hazard (`no-base-to-string` on unknown payload fields), the site now narrows with a typeof guard instead.

## 3.18.0

### Minor Changes

- 8548351: RoutingDecisionTranscript — the routing arc's proof artifact (spec/routing-transcript-v1.md, motebit/routing-transcript@1.0). Additive: protocol gains the RoutingDecisionTranscript and TranscriptCandidate types plus ROUTING_TRANSCRIPT_SPEC_ID; crypto gains signRoutingTranscript / verifyRoutingTranscript (the integrity rung — suite, spec, winner-membership, signature over JCS-canonical bytes, fail-closed typed reasons); the verifier re-exports both plus the types. The faithfulness rung (decision recomputation under the pinned algorithm_version) ships in source-available @motebit/semiring, deliberately outside the permissive floor.

## 3.17.0

### Minor Changes

- e5d09c9: Promote `EvalAttestation` — the signed third-party-measurement artifact (subject ≠ signer; `docs/doctrine/evals-as-attestations.md` trigger #1 fired: the Auditor archetype is consumer #1).
  - `@motebit/protocol`: `EvalAttestation` / `EvalResult` wire types; `EvalKind` closed registry (eleventh registered registry — `ALL_EVAL_KINDS`, `isEvalKind`; single member `verification_audit`). Each result embeds a whole per-axis `VerificationVerdict` — no flattened booleans.
  - `@motebit/crypto`: `signEvalAttestation` / `verifyEvalAttestation` (JCS + Ed25519 + base64url under the pinned `EVAL_ATTESTATION_SUITE`). The verify law establishes "this issuer said this about this subject" and deliberately never measurement truth, issuer authority, key→id binding, or freshness; subject == issuer is valid (self-issued floor). Fail-closed structured reasons incl. closed-registry `unknown_eval_kind` intake via the crypto-side `EVAL_KINDS_MIRROR` (zero-runtime-deps discipline; four-way locked by `check-eval-kind-canonical`).
  - `@motebit/wire-schemas`: `EvalAttestationSchema` (+ `EvalResultSchema`, `VerificationVerdictSchema`, `RepairInstructionSchema`, `RevocationVerdictSchema`) with committed JSON Schema `spec/schemas/eval-attestation-v1.json`; spec `spec/eval-attestation-v1.md`; conformance corpus `spec/conformance/eval-attestation/`.
  - `@motebit/verifier`: re-exports the EvalAttestation family and widens the aggregator with the public-verification-surface laws an auditor composes (`verifySovereignBinding`, `verifyKeySuccession`, `verifySuccessionChain`, `verifyBondCommitment`, `verifyMerkleInclusion`) — services consume only the aggregator, never `@motebit/crypto` directly.
  - `@motebit/sdk`: the new protocol types ride the existing star re-export.

- e5d09c9: Graduate the structured verification-verdict vocabulary (`IntegrityVerdict`, `IdentityBindingVerdict`, `AuthorityVerdict`, `RevocationStatus`, `RevocationFreshness`, `RevocationVerdict`, `TemporalBasis`, `RepairInstruction`, `VerdictSubject`, `VerificationVerdict`) from `@motebit/crypto` to `@motebit/protocol` — the closed verdict vocabulary's home, and the prerequisite for `EvalAttestation` (which embeds whole verdicts per measurement and whose wire schema can only see protocol).

  `@motebit/crypto` re-exports every name type-only, so its public surface is name-identical (the `EvidenceRef` graduation precedent); a compile-time `ArtifactType extends VerdictSubject` assert locks the two packages against drift. `VerdictSubject` is restated in protocol as an explicit closed literal union and widened additively with four new measurement subjects: `succession`, `revocation`, `bond_commitment`, `solvency_proof`. Consumers with exhaustive switches over `VerdictSubject` should add arms for the new members; no existing values changed.

## 3.16.0

### Minor Changes

- 74d2f67: `verifyWithdrawalReceipt` — the portable verifier for completed-withdrawal receipts, closing a self-attesting-system gap on the money-out path. A completed withdrawal is a truth the relay asserts (relay CLAUDE.md Rule 6: every such truth must be independently verifiable without relay contact), but until now the relay signed a `WithdrawalReceiptPayload` with no portable verifier — a third party could not confirm it.

  Changes: `WithdrawalReceiptPayload` moves to `@motebit/protocol` (permissive-floor wire law); `signWithdrawalReceipt` moves into the `@motebit/crypto` kernel and gains its mirror `verifyWithdrawalReceipt` (both re-exported from `@motebit/virtual-accounts` for back-compat, and from `@motebit/verifier` so external consumers verify through the pinned aggregate). The market-v1 §2.9 wire record gains `relay_id` — a signed-payload field that was absent, so the response is now self-verifiable from the record alone. Registered in `check-signed-artifact-verifiers` (gap → within/verifier).

## 3.15.0

### Minor Changes

- 85c0b10: settlement-invoice@1.0 kernel — the bill that extends the receipt chain to the money.

  Adds `CostAttestationV1` + `InvoiceV1` (and their structured verdicts) to `@motebit/protocol`, and `executionReceiptDigest` / `costAttestationDigest` / `signCostAttestation` / `verifyCostAttestation` / `signInvoice` / `verifyInvoice` to `@motebit/crypto`. motebit owns the format; the issuer runs the rails — no charge/balance/ledger primitive. Offline-verifiable, structured per-axis verdicts (including the stale-cost-overstatement customer-protection axis). Spec: `spec/settlement-invoice-v1.md`. Forced by agency.computer stage-2 billing.

## 3.14.0

### Minor Changes

- 09f4704: Producer-side evidence provenance — motebit's own grounded-answer output now carries re-verifiable provenance down to the retrieved primary source (dogfooding the evidence-provenance protocol motebit owns; agency.computer was the first producer, this makes motebit one too). Covers both the raw-byte path (`text/*`) and the recipe path (HTML).

  Additive wire surface (back-compat by absence):
  - `@motebit/protocol`:
    - `Citation.provenance?: EvidenceProvenance` — a `"web"` citation's `text_excerpt` as a content-addressed span in the primary record at `locator`, re-checkable with `verifyEvidenceProvenance`.
    - `ToolResult.source_digest?: DigestRef` — set by a fetch-type tool (`read_url`) whose returned `data` is re-derivable from the raw fetched bytes; its presence is the signal. `ToolResult.source_projection?: string` — the byte-deterministic projection recipe id whose output `data` is, set alongside `source_digest` on the recipe path (HTML → `"agency.html-text.v1"`); ABSENT on the raw-byte path (`text/*`).
    - `ExecutionReceipt.source_digest?: DigestRef` + `ExecutionReceipt.source_projection?: string` — the signature-bound attestation of the raw-source digest (and the recipe id, when extracted), threaded from the tool into the signed receipt.
  - `@motebit/crypto`: `SignableReceipt.source_digest?` + `SignableReceipt.source_projection?` so the signer types + canonicalizes the fields (signed over `canonicalJson(body)` like every other field). `verifyEvidenceProvenance` is also re-exported through `@motebit/encryption` (the verify surface services consume).

  The honesty invariant is enforced structurally: the digest is over the RAW served bytes a stranger re-fetches (never extracted text — the not-independent trap). On the raw-byte path `projection` is absent and the span is located over the raw bytes directly. On the recipe path, `read_url` ADOPTS the world-public, content-addressed, immutable recipe `agency.html-text.v1` (the Metabolic Principle — a deterministic HTML→text transform is a solved commodity, not a motebit enzyme; one resolver re-checks both motebit's and agency's HTML citations) and names it in `source_projection`, so a re-verifier re-fetches the raw HTML, re-applies the published recipe, then locates the span. The `@motebit/crypto` verifier stays domain-blind — it injects the resolver, owns no recipe catalog. The production recipe impl (`projectAgencyHtmlTextV1`, exported from `@motebit/tools`) is conformance-tested byte-for-byte against the published fixture; a separate independent impl in `@motebit/crypto` is the §7 byte-determinism guard.

  Behavior change (read_url HTML): extraction is now the byte-deterministic `agency.html-text.v1` recipe — it decodes only the structural entities (`&amp;`/`&lt;`/`&gt;`/`&quot;`/`&apos;`/`&nbsp;` + numeric forms) and passes presentational entities (`&copy;`, `&mdash;`, …) through verbatim, trading cosmetic richness for cross-language re-verifiability. JSON output stays projection-absent (no provenance) until a JSON recipe lands. The browser `proxyUrl` path returns pre-stripped data without provenance — a known coverage gap (the edge proxy is not a producer of signed citations).

  Round-trip e2e proves a stranger re-verifies a real research citation against the raw source on BOTH paths, that the HTML path fails closed without the recipe (`projection_unresolved`), and that a fabricated excerpt fails closed (`span_absent`) — verifiable-locality applied to the agent's own factual answers. Doctrine: `docs/doctrine/evidence-provenance.md`; spec/evidence-provenance-v1.md.

- b4a1c9e: Evidence-provenance: a second projection conformance class (`projectionClass`) to keep §7 binary (agency.computer co-design).

  A PDF cannot meet §7 (`spec-reproducible`): PDF→text is a genuine inference (glyphs at coordinates, reading order is heuristic; `pdftotext`/`pdf.js`/`pdfminer`/`mupdf` disagree byte-for-byte). Shipping such a recipe under the same `projection` umbrella would soften §7 to "usually real" and a "verified" PDF span would silently re-verify only against the producer's exact library. Rather than corrupt §7, the protocol adds a second, honestly-named assurance class.

  `@motebit/protocol`: new closed registry `ProjectionClass` (`spec-reproducible` | `tool-pinned`) + `ALL_PROJECTION_CLASSES` + `isProjectionClass`, mirroring `DigestAlgorithm`'s lighter treatment (not the registered-registry ceremony). New optional `EvidenceProvenance.projectionClass` — ABSENT ⇒ `spec-reproducible`, so the weaker class is opt-in and can never be claimed by omission. Additive, back-compat.

  `@motebit/crypto` + `@motebit/verifier`: re-export `ProjectionClass` so a consumer pinning the aggregator reads the class off the SAME surface it consumes (agency-proof-integration contract). `verifyEvidenceProvenance` is UNCHANGED — the class is carried-but-law-advisory (like `binding`/`locator`); it is the assurance level the consumer policies on.

  `@motebit/wire-schemas`: `projectionClass` added to the zod schema + the committed `spec/schemas/evidence-provenance-v1.json` (parity-checked).

  `tool-pinned` is on-wire (visible per claim, so a consumer can policy-gate it) but its conformance obligations live in `spec/evidence-provenance-v1.md` §7-tool: a content-addressed, world-obtainable, version-pinned tool (reproducible-build preferred) + a committed fixture; the tool digest lives in the app-owned recipe spec (already bound by the immutable-recipe-id rule), never per-span on the wire. No `tool-pinned` recipe ships in-tree yet — this is the class vocabulary + obligations only.

### Patch Changes

- 17304af: Clarify the `verifyEvidenceProvenance` resolver contract: the injected `resolveProjection` is assumed **total** for any recipe it accepts. A resolver that throws PROPAGATES the exception — a resolver fault is a caller bug, not an evidence verdict, and is never swallowed into a false `present: false` (which would let a broken recipe masquerade as "evidence absent" and hide the bug). To signal "I cannot resolve this recipe," a consumer OMITS the resolver for it and lets the no-resolver path fail closed (`projection_unresolved`) — i.e. inject a resolver only for the recipes you own, and let every other recipe fall through.

  Behavior is unchanged — this pins, in the JSDoc contract and an executable test, a property the prose hadn't stated. Surfaced by agency.computer's adoption probe against the published `@motebit/crypto@3.13.0` (the consumer-forces-shape loop): their wrapper already does exactly this. Doctrine: `docs/doctrine/evidence-provenance.md` (Keystone).

## 3.13.0

### Minor Changes

- 0045b07: Commitment bond — the `BondCommitment` wire artifact + verifier (commitment-bond doctrine, phase 1 Inc 1).

  A commitment bond is an agent's OWN sovereign capital, posted as a self-signed proof-of-funds and RPC-verified by the relay, never custodied. **Phase 1 is an anti-sybil staked _signal_, NOT collateral / escrow / recourse** — honest naming is load-bearing; the recourse half (`BondCall` / `BondDefault`) is deferred-with-trigger.

  `@motebit/protocol`:
  - `BondCommitment` — the signed wire type (`motebit/bond@1.0`): `bonded_public_key` + `bonded_address` + `bond_amount_micro` + `asset` + `chain` (CAIP-2) + `issued_at`/`expires_at`. `BOND_COMMITMENT_SPEC_ID` pins the family; `isBondCommitment` is a structural guard (shape only — NOT signature or binding validity).

  `@motebit/crypto`:
  - `signBondCommitment` / `verifyBondCommitment` (+ `BOND_COMMITMENT_SUITE`). The bond is **self-anchoring**: signed by `bonded_public_key`, which IS the bonded address. `verifyBondCommitment` takes no external key and enforces, fail-closed, **the load-bearing anti-sybil binding** — `bonded_address` MUST equal `base58btc(bonded_public_key)` (the Solana address derivation, computed inside `@motebit/crypto` with zero monorepo deps). So one wallet cannot back many identities. Binding the bond to a claimed `motebit_id` (the key→id check) stays the verifying relay's separate responsibility (the `verifySovereignBinding` shape).

  The binding cannot be silently removed: `check-bond-address-binding` (drift invariant #132) locks the type fields, the verifier's fail-closed enforcement, and the `spec/bond-v1.md` §2 foundation law together. The bond is an additive eligibility input, never a new `SettlementMode`. Doctrine: `docs/doctrine/commitment-bond.md`.

- a730451: Evidence provenance — verifiable locality extended from signatures to EVIDENCE (agency.computer co-design).

  A `VerificationVerdict`'s `evidenceBasis` was a list of `{ kind, ref }` POINTERS — naming what a verdict used, but not independently re-checkable. This additive arc makes that pointer resolve to a re-verifiable provenance, so a verdict's evidence axis becomes locally re-checkable down to the primary record.

  `@motebit/protocol` (additive, back-compat by absence): `EvidenceRef` graduates here from `@motebit/crypto`'s free `{kind,ref}` (re-exported from crypto, so the verify-family surface is unchanged) and gains an optional `provenance?: EvidenceProvenance` — `{ digest: { algorithm, value }, projection?, span, locator?, binding? }`. `DigestAlgorithm` (`sha-256` today) rides its own role — a content digest is hashed, not signed, so it does NOT reuse `SuiteId`; a new hash is a registry append, not a wire break.

  `@motebit/crypto` (additive): `verifyEvidenceProvenance(bytes, provenance, { resolveProjection? }) → EvidenceProvenanceResult`, pure and I/O-free. The law: the named `span` is an exact substring of `projection(bytes)`, where the bytes content-address to `digest`. Re-verifies PRESENCE, never truth, no oracle. The projection is an INJECTED SEAM (same shape as `verifyStandingDelegation`'s `isRevoked`) so motebit stays domain-blind — projection absent → checks the raw bytes directly (re-verifiable by construction); projection present + injected resolver → apply, then check; projection present + no resolver → fails closed (`projection_unresolved`). `binding` is carried but NOT verified (issuer authority is app-layer); `locator` is advisory.

  Hostile corpus locks the law (span-absent, digest-mismatch, projection-unresolved fail-closed, raw-byte-happy, projection-applied, projection-divergence, binding-carried-not-verified). Deferred to agency's side (consumer-forces-shape): a published byte-deterministic projection recipe + its committed reference fixture (the real cross-implementation projection-divergence case), and the wire spec. Doctrine: `docs/doctrine/evidence-provenance.md`.

## 3.12.0

### Minor Changes

- f460df1: Teach the sovereign binding check `did:key` delegators — close an identity-binding parity gap caught by agency.computer (second verify-family consumer).

  `verifySovereignBinding(motebitId, genesisPublicKeyHex)` — the shared helper behind `verifyReceiptVerdict` (`receipt.motebit_id` ↔ `receipt.public_key`), `verifyDelegationTokenVerdict` (`token.delegator_id` ↔ `token.delegator_public_key`), and the relay P2P sovereign check — previously recognized only seed-derived canonical `motebit_id`s (case-2 of `identity-binding-verification.md`: id commits to a seed-derived genesis key, recoverable). A `did:key` delegator (case-1: the id IS the key, tautological self-certification) failed the sovereign rung and degraded to `identityBinding: "pinned"`, even though `did:key` is the _stronger_ binding — operator-free, offline, cryptographic by construction.

  Fix: `verifySovereignBinding` now branches on `did:key:` — it decodes the multicodec `ed25519-pub` (`0xed01`) key and byte-compares against the artifact's embedded genesis key. Match → `sovereign`. Motebit still _mints_ case-2 recoverable ids by default (a random/legacy id is unrecoverable from seed); this only teaches the _verify_ side that an inbound `did:key` is sovereign-by-construction. The sovereign rung is id-scheme-agnostic on the read side — documented in `docs/doctrine/identity-binding-verification.md`.

  Conformance: new corpus vector `token-didkey-delegator-sovereign` (a `did:key`-delegator delegation token; asserts `integrity: verified`, `identityBinding: sovereign`, `authority: valid`, `revocation.status: fresh`) appended to `spec/conformance/verification-verdict/corpus.json` (8 cases; the existing 7 are byte-identical — additive, agency re-pins to opt in). The generator's non-circularity guard proves the vector: it writes `sovereign` only because the real producer emits it. Replayed green by `verdict-corpus-conformance.test.ts` (9/9) through the live `verifyDelegationTokenVerdict`.

## 3.11.0

### Minor Changes

- 6ae637f: VerificationVerdict: `verifyReceiptVerdict` integrity now folds STRICT hash binding, not just the Ed25519 signature. Surfaced by consumer #2's parity run against the conformance corpus (their verifier enforces strict binding as load-bearing doctrine).

  `integrity: "verified"` now requires BOTH a valid signature AND `result_hash == hex(SHA-256(result))`. A valid signature over a receipt whose `result_hash` does not bind `result` is a self-inconsistent receipt — a valid signature over a lie — exactly the silent-true this reshape exists to kill (the sovereign-check-was-theater failure mode). It now reads `integrity: "invalid"` with a distinct `integrity.hash_inconsistent` repair, separate from `integrity.signature_invalid` (a bad/altered signature) and `integrity.no_key` (no usable embedded key).

  This refines the unreleased receipt-path producer (Phase A.2.1); the boolean verifiers are untouched (`verifyReceipt`'s strict hash binding stays opt-in via `strictHashBinding`). The conformance corpus is regenerated: valid cases carry real digests, and a new `receipt-signed-hash-inconsistent` vector exercises the hash-inconsistent-but-validly-signed case alongside the bad-signature case.

- ba4a654: VerificationVerdict arc, Phase A.2.1 — the receipt-path verdict producer (additive).

  Adds `verifyReceiptVerdict(receipt)`, which returns the structured `VerificationVerdict` for a signed `ExecutionReceipt`, and `isFullyVerified(verdict)`, the fail-closed collapse to a single boolean. Both are re-exported from `@motebit/verifier`. The existing boolean-returning verifiers are untouched and remain authoritative.

  `verifyReceiptVerdict` composes the existing primitives (`verifyExecutionReceipt` + `verifySovereignBinding`) into axes that cannot silently read as a pass: integrity (verified/invalid), identityBinding (sovereign when the motebit_id commits to the embedded key, else unverified — the embedded-key footgun named honestly), authority (`unknown` — a bare receipt has no authority dimension; not manufactured "valid"), revocation (`unchecked` — no grant context; not manufactured "fresh"), temporalBasis (`clockless`), evidenceBasis, and a first-class `repair` instruction on any failing axis.

  `isFullyVerified` returns `true` ONLY when every load-bearing axis passes (integrity verified, identity bound, authority valid, revocation fresh) — STRICTER than the legacy per-function booleans by design; `unchecked`/`stale`/`unknown`/`unverified`/`revoked` all derive `false`, never a silent `true`.

  Also adds `asserted` to the `RevocationFreshness.basis` enum (the evidence-grade ladder is now `asserted` < `stapled` < `ledger`): holder-asserted freshness with no external anchor, which a consumer should down-weight.

  Ships with an executable conformance test for the receipt path (sovereign-but-not-pinned, tampered, embedded-key-only, no-key, malformed-key, and the fail-closed collapse). The token/grant/revocation verdict path (authority + a real revocation basis) and the versioned `spec/` corpus land in the next increment.

- 695ba00: VerificationVerdict arc, Phase A.2.2 — the token/grant/revocation verdict path, built against consumer #2's three contributed fixtures (additive).

  Adds `verifyDelegationTokenVerdict(token, grant, options?)`, the structured verdict for a per-tick `DelegationToken` evaluated against its `StandingDelegation`. Re-exported from `@motebit/verifier`. The boolean verifiers (`verifyDelegation`, `verifyTokenAgainstGrant`, `verifyStandingDelegation`) are untouched and authoritative.

  The path is built so the axes stay orthogonal — the heart of the reshape:
  - A revoked-grant tick that is itself well-formed and in-TTL reads `authority: "valid"` + `revocation: "revoked"` (not `authority: "insufficient"`): the token genuinely was a valid tick, the only lie is the dead grant. A bare boolean would read a pass; the verdict makes that impossible.
  - `temporalMode: "wall_clock" | "ordering"` selects `temporalBasis` (`local_clock` vs `clockless`). The SAME pre-minted future-slot token reads `authority: "valid"` under ordering (the wall-clock window is not consulted) and `authority: "not_yet_valid"` under wall-clock with a rolled-back clock — proving a consumer must branch on `temporalBasis`, never assume wall-clock.
  - Revocation is checked over the caller's set via `findGrantRevocation`: `revoked` / `fresh` / `unchecked`, with the freshness `basis` (asserted/stapled/ledger) the consumer down-weights; no set supplied reads `unchecked`, never a silent `fresh`.

  Adds `not_yet_valid` to the `AuthorityVerdict` enum and `VerdictSubject` (`ArtifactType | "delegation_token"`) as the verdict's `type` (both additive widenings). Ships with an executable conformance test: agency's three fixtures (revoked-tick-self-mint; clock-rollback ordering; clock-rollback wall-clock anti) plus supporting axis coverage (clean tick, unchecked, expired, scope-widened, unverified-identity, tampered).

  `verifyDelegationTokenVerdict` added to PERMISSIVE_ALLOWED_FUNCTIONS and documented in both READMEs. The versioned `spec/` corpus and the call-site drift gate are the next increment.

- 6654297: Add the `VerificationVerdict` structured-verdict type family (additive, no runtime change). This is Phase A of the VerificationVerdict arc (docs/doctrine/verify-family-fail-closed.md): the API contract that the verify family's bare booleans will eventually become, landing ahead of the coordinated major so a consumer can type its integration against it now.

  The verdict carries independent axes — `integrity`, `identityBinding` (the sovereign/anchored/pinned rung), `authority`, `revocation` (a freshness _basis_ object, not a bare label), `temporalBasis`, `evidenceBasis`, and a first-class `repair` instruction — and deliberately has **no top-level `valid` boolean**, so no unknown/unchecked/stale/integrity-only result can silently read as a pass. Co-designed with consumer #2 (agency.computer): revocation freshness carries `asOf` (wall-clock + deterministic chain anchor) and `basis`; `repair` is machine-readable (code + canonical + fix).

  Types exported from `@motebit/crypto` and re-exported from `@motebit/verifier`. The verify functions that return the verdict, and the fail-closed back-compat adapter, ship in the next increment; the existing boolean-returning verifiers remain authoritative until then.

## 3.10.0

### Minor Changes

- 901f134: Add the `ConsolidationMutationManifest` artifact family — the felt-interior binding (`docs/doctrine/felt-interior.md`, `spec/consolidation-mutation-manifest-v1.md`).

  A motebit's consolidation receipt commits to structural counts only; its privacy boundary is the type. The new mutation manifest is the owner-facing adjunct: a separately-signed commitment to the exact formed/refined mutations of a cycle, joined to its counts-only receipt by `receipt_id` + `receipt_digest`. Each commitment carries a one-way `content_sha256` (never the content), plus the committed `provenance` and `sensitivity`, so a surface can prove the sentences it displays are exactly the signed cycle's mutations — the receipt never carrying memory text. Two artifacts, two privacy boundaries.
  - `@motebit/protocol` — new `ConsolidationMutationManifest` + `ConsolidationMutationCommitment` types. The receipt remains unchanged (counts-only). Domain separation is by a `manifest_type` discriminator inside the signed body, under the existing `motebit-jcs-ed25519-b64-v1` suite — no new `SuiteId`.
  - `@motebit/crypto` — `signConsolidationMutationManifest` / `verifyConsolidationMutationManifest` (fail-closed on suite, `manifest_type`, decode, and primitive failure), plus the shared `consolidationReceiptDigest` and `consolidationContentDigest` helpers producer and verifier use so the binding is reproducible.

- 8ce3410: standing-delegation@1.1: generic `subject_binding` on `StandingDelegation`

  A `StandingDelegation` can now carry an optional, generic `subject_binding`
  (`SubjectBindingV1`) that digest-binds a detached, vertically-typed subject-scope
  artifact. Because it rides in the signed body, the delegator's single signature
  reaches the EXACT resolved subjects the authority covers — closing the gap where
  an interpreter (not the delegator) chose the identities an agent acts on. The
  detached artifact needs no second signature (collision resistance binds it to the
  signed digest, the `SignedRequestEnvelope.payload_digest` pattern).
  - `@motebit/protocol`: new `SubjectBindingV1` type + optional `subject_binding` on
    `StandingDelegation`. Additive — @1.0 grants verify unchanged.
  - `@motebit/crypto`: `subjectBindingDigest(artifact)` (`hex(SHA-256(canonicalJson))`)
    and `verifySubjectBinding(binding, artifact)` (fail-closed: digest method,
    declared `artifact_schema`, digest match). Unsigned artifact ⇒ no signed-artifact
    verifier entry; authority is the grant's signature over the binding.
  - `@motebit/verifier`: re-exports both helpers + the type.

  `digest_method` is a HASH method (`jcs-sha256-hex`), deliberately NOT a signature
  `suite`. Subject _completeness_ (`attempted == signed`) is a monitor receipt-profile
  rule on top, never a property of this generic binding. Higher-assurance consumers
  MUST fail closed when `subject_binding` is absent.

## 3.9.0

### Minor Changes

- 5b1103e: Remote command ingress is now fail-closed (daemon-desktop unification, increment 4). `command_request` — previously an unsigned relay-forwarded message every surface trusted implicitly — requires a `signed-request-envelope@1.0` signed by the agent's own identity, audience-bound to the target (`agent-command/{motebit_id}`, registered in the spec's audience-convention table) and digest-bound to the exact `{command, args}` payload.

  `@motebit/crypto` gains the convention helpers: `signAgentCommandEnvelope`, `verifyAgentCommandEnvelope` (verdict-shaped, honest rejection reasons), `agentCommandAudience`, `agentCommandPayload`. The relay verifies at ingress against the registered identity key as defense in depth and forwards the envelope verbatim; every consuming surface (CLI daemon, `motebit serve`, desktop, mobile, web, spatial) re-verifies fail-closed before executing — the relay remains a convenience layer, never the trust root.

  Breaking only for unsigned senders, of which there are none advertised: the `/command` route was `@internal` with no production callers, so this flip carries no migration window. This closes the product-posture precondition for ever advertising remote-trigger.

## 3.8.0

### Minor Changes

- f6d820a: Close fail-open gaps in the credential verifier and make `suite-dispatch` fail-closed on an unknown suite (cold-audit remediation).

  The credential verify path under-delivered `spec/credential-v1.md`: it checked `validUntil` (expiry) but not `validFrom`, and it ignored `credentialStatus` entirely — a revoked or not-yet-valid trust/reputation credential verified as valid. Same class as the freshness fix; the spec already mandated the behavior (§2.1 makes `validFrom` REQUIRED; §6 makes credentials revocable).
  - `verifyVerifiableCredential(vc, options?)` now checks `validFrom` (not-yet-valid → reject) and accepts an injected `isRevoked(statusId) => boolean` seam — mirroring the standing-delegation `isRevoked` pattern. With no seam wired the JSDoc states plainly that a `true` means "validly signed and within its validity window", NOT "not revoked". `now` defaults to the wall clock.
  - The offline aggregator result (`CredentialVerifyResult`) gains `not_yet_valid?` and `revocation_unchecked?` flags: the I/O-free `verify()` cannot consult a revocation source, so it surfaces that honestly rather than implying "not revoked".
  - `spec/credential-v1.md` §5.4 adds the verification foundation law (signature + expiry + `validFrom`; revocation as a source-dependent step).

  `suite-dispatch` now has explicit `default:` arms: `verifyBySuite` returns `false` on an unknown suite (fail-closed, matching its doc), and `signBySuite` / `getPublicKeyBySuite` THROW (`unsupported cryptosuite: …`) rather than returning `undefined` — honoring the contract their own JSDoc promised and preventing a signer from silently shipping an unsigned artifact when a new `SuiteId` lands without a dispatch arm.

  **Behavior change:** a not-yet-valid credential (future `validFrom`) and an unknown signing suite now reject/throw where they previously passed/returned undefined; both were latent fail-open/fail-silent bugs. Pass `now` to control the clock; wire `isRevoked` to enforce revocation.

## 3.7.0

### Minor Changes

- f15fbc2: `verifyRequestEnvelope` now checks freshness **by default** — closing a fail-open replay window (agency-reported, same-day post-publish).

  The bug: freshness ran only when the caller passed `now`. The obvious call — `verifyRequestEnvelope(env, key, { payload, expectedAud })` — silently skipped it, shipping a **forever** replay window to any consumer who didn't know to pass a clock. This was a code-vs-spec drift in the code's direction: `spec/signed-request-envelope-v1.md` §4 already lists the staleness check as Step 2, mandatory for every verifier, with `now = Date.now()` as the default. The code under-delivered the published contract.

  Fix (additive API, conforms the code to the spec):
  - `now` defaults to `Date.now()` and `windowMs` to 300s, so freshness is enforced even when neither is supplied.
  - New `checkFreshness?: boolean` option (default `true`) — opt out explicitly for re-verifying a _historical_ envelope outside a live request path, mirroring `verifyDelegation`'s `checkExpiry`. A live request-auth verifier MUST NOT disable it (spec §4 foundation law + §10).

  **Behavior change to note:** a caller relying on the old "freshness only when `now` is passed" behavior will now reject stale envelopes by default; pass `checkFreshness: false` to restore the old behavior where that is genuinely wanted. Unlike the I/O-free `isRevoked` seam (fail-open by architectural necessity), freshness is a pure clock comparison — there was no reason to leave it off.

  Spec sharpening in the same change: §4 foundation law spells out the default-on + opt-out semantics; §10 conformance names freshness explicitly; §5 documents that `aud`'s host part is a stable service identifier (not the transport `Host:`); and `seed-escrow-v1.md` §5 gains a custodian foundation law — at placement, `identity_pubkey_check` MUST equal the registered key of the placing identity, so the field is load-bearing at rest, not only at restore (agency-reported).

## 3.6.0

### Minor Changes

- 93ff63c: Land `signed-request-envelope@1.0` — stateless per-request identity authentication.

  A `SignedRequestEnvelope` authenticates a single request from a registered motebit identity to a service endpoint: the key is the login. It binds the requesting `motebit_id`, a timestamp, a SHA-256 digest of the (detached) request body, and an audience into one Ed25519 signature, verified against the identity's **registered** public key — never a key the request self-asserts. The stateless sibling of `auth-token@1.0`, for a different caller and trust root.

  Forced by agency (Q1), who run the inline-payload predecessor in production (`apps/app/lib/signed-request.ts`); their module collapses to a re-export now that the primitives publish.

  Adds:
  - `@motebit/protocol`: the `SignedRequestEnvelope` type.
  - `@motebit/crypto`: `signRequestEnvelope(payload, fields, identityPrivateKey)` + `verifyRequestEnvelope(envelope, registeredPublicKey, options?)` — JCS + Ed25519 + base64url-sig, same suite as the rest of the identity family; the registered key is a verify-side parameter (the trust move). Self-verifiable per crypto rule 4.
  - `@motebit/verifier`: re-exports both, so a consumer validates the whole flow through the package it already pins.
  - `@motebit/wire-schemas` (private): zod schema + committed `spec/schemas/signed-request-envelope-v1.json` (parity-locked).
  - `spec/signed-request-envelope-v1.md` + `scripts/check-signed-artifact-verifiers.ts` REGISTRY entry (`SignedRequestEnvelope` → `verifyRequestEnvelope`).

  Three review improvements over agency's draft are folded in: the detached `payload_digest` (envelope detaches from the body), the verifier MUST parse-then-canonicalize the received body (§7.2), and `aud` is a free-form audience string rather than the coarse `TokenAudience` registry.

- 3044a2a: standing-delegation v1.1 — optional `not_before` on `DelegationToken` makes pre-minting honest.

  agency, building standing monitors on `standing-delegation@1.0`, surfaced a real gap: a sovereign delegator (passkey-gated seed) can't sign per-tick tokens at tick time, so the conformant pattern is **pre-minting** — sign every cadence slot's token at grant-creation. But `DelegationToken` had no activation field and `verifyDelegation` checked only `expires_at`, so a future-windowed pre-minted token verified **early** — offline, a slot's token was indistinguishable from one minted at its slot.

  Fix (additive, fully backward-compatible — 1.0 tokens replay identically):
  - `@motebit/protocol`: `DelegationToken` gains an optional `not_before` (Unix ms).
  - `@motebit/crypto`: `verifyDelegation` rejects when `now < not_before` (gated under `checkExpiry`, so historical chain verification skips it like expiry). `@motebit/wire-schemas` zod + regenerated `spec/schemas/delegation-token-v1.json`.
  - Spec: `standing-delegation-v1.md` §1/§4 reframed — the per-tick token is **signed by the delegator** (the prose said "the delegate mints"; the code rejects delegate-signed ticks, so the prose was the drift), pre-minting is the documented v1.0 model, and cadence is bound cryptographically by the signed token set rather than demoted to a rate-limit. `market-v1.md` §12.1 gains the `not_before` field + verification step.

  Holder-side (delegate-signed) minting stays a deliberate **non-goal in v1.0** — agency's doctrine-grounded call: for a receipts-over-trust product, keeping cadence cryptographic beats deleting pre-mint code. A future version MAY add it behind an explicit trigger.

## 3.5.0

### Minor Changes

- 8ec1140: Add the standing-delegation authorization primitive (standing-delegation@1.0): a `StandingDelegation` grant that authorizes minting short-lived per-tick `DelegationToken`s within a fixed scope ceiling and cadence, for a long-but-finite, revocable lifetime — the missing shape for cadence-scoped standing work ("daily research on subject S until revoked"). Unlike a `DelegationToken`, which authorizes one act and is short-lived by invariant, the standing authority lives only on the grant; each minted token stays 1h/task-scoped; revocation lives on the grant.

  `@motebit/protocol` (Apache-2.0, types only): `StandingDelegation`, `DelegationRevocation`, and an optional `grant_id?` on `DelegationToken` (absent ⇒ today's standalone semantics — backward compatible).

  `@motebit/crypto` (Apache-2.0): `signStandingDelegation` / `verifyStandingDelegation` (signature + `not_before` + expiry + an injected `isRevoked` seam mirroring `isAgentRevoked`), `verifyTokenAgainstGrant` (a per-tick token is a valid tick iff its own signature/expiry verify, `grant_id` matches, the grant verifies, parties match, scope narrows within the grant ceiling, and TTL ≤ `max_token_ttl_ms`), and `signDelegationRevocation` / `verifyDelegationRevocation`. Same suite (`motebit-jcs-ed25519-b64-v1`), JCS + Ed25519 + base64url conventions as `signDelegation`. Self-verifiable per crypto rule 4 — a third party verifies a standing monitor's authorization root, every per-tick token, and a revocation with only this package and the signer's public key, no relay contact.

  Forced by a real external consumer (agency's standing-monitor vertical) and closes a gap that exists independently: delegation previously had no published revocation story. Revocation is terminal in v1; the canonical source of truth is the signed, offline-verifiable revocation (a relay deny-list is a cache, not the authority). Cadence is a mint/relay-side rate limit, not checked by single-token verify.

  Follow-ups (separate): the committed `spec/standing-delegation-v1.md` + wire-schemas, `@motebit/verifier` integration, and the relay-side revocation feed + scheduler seam.

- 0166f45: Make the standing-delegation revocation check safe by default, and re-export the delegation family through `@motebit/verifier`.

  `@motebit/crypto` adds **`findGrantRevocation(grant, revocations)`** — the consumer-side revocation check done correctly. A `DelegationRevocation` is authoritative over a grant only when it targets the `grant_id` **and** is signed by the grant's `delegator_public_key` **and** its signature verifies; matching `grant_id` alone is a foot-gun (a revocation signed by any other key is not authoritative). The helper does all three over a candidate set so a consumer builds the `verifyStandingDelegation` `isRevoked` seam without hand-rolling the key-binding. The `verifyStandingDelegation` docs now state plainly that it checks intrinsic validity (suite, signature, activation, expiry) and that **omitting `isRevoked` means a revoked grant verifies** — revocation is the caller's wired responsibility, not automatic (spec `standing-delegation-v1` §3.1 reframed to match).

  `@motebit/verifier` re-exports the full delegation family so a consumer pinning the verification package validates a standing monitor's authorization root, every per-tick token, a revocation, and the grant↔revocation binding through one package: `verifyDelegation`, `verifyStandingDelegation`, `verifyTokenAgainstGrant`, `verifyDelegationRevocation`, `findGrantRevocation` (plus the `DelegationToken`, `StandingDelegation`, `DelegationRevocation` types). Like the existing `verifyApprovalDecision` re-export, these are **explicit** verifiers — a delegation's authority is its scope/chain (and, for a standing grant, the signed revocation set), not a `motebit_id → key` binding ladder resolvable from the artifact alone — so they are not auto-detected `verifyArtifact` types.

## 3.4.0

### Minor Changes

- c8a5819: Add the self-signed motebit-announcement primitive — `signMotebitAnnouncement` / `verifyMotebitAnnouncement`, the `SignableMotebitAnnouncement` / `MotebitAnnouncementVerifyResult` / `AnnouncementSurface` types, and the `MOTEBIT_ANNOUNCEMENT_SUITE` / `MOTEBIT_ANNOUNCEMENT_MAX_AGE_MS` constants.

  A motebit announcement is the identity's one-time "I exist, count me" against a named relay — the metabolic-intake half of the boundary, and the client side of the sovereign funnel. It mirrors the device-registration pair exactly (JCS + Ed25519 + base64url under `motebit-jcs-ed25519-b64-v1`, 5-minute replay window, public-key-in-body, signature-is-the-auth), with one addition: an `audience` field bound into the signed body. Verification rejects an announcement whose `audience` is not the verifying relay's id (`wrong_audience`), so consent to be counted by one relay cannot be replayed as intake on another — token binding per `docs/doctrine/security-boundaries.md`.

  Additive surface; no behavior change to existing artifacts.

## 3.3.0

### Minor Changes

- 5180ec1: Add opt-in strict hash-binding verification — close the "valid signature ≠ self-consistent receipt" gap.

  A valid Ed25519 signature proves a receipt's bytes are authentic, but **not** that its `result_hash` actually equals `SHA-256(result)` (the spec formula in `spec/execution-ledger-v1.md` § Hash fields). Nothing enforced that — so a mis-minted `ExecutionReceipt` whose `result_hash` doesn't bind its own `result` field still verified `valid:true, sovereign:true`, while a third party recomputing the hash per spec would get a mismatch. A signed receipt whose `result_hash` nobody can reproduce from its `result` is a signed number, not a proof.
  - `@motebit/crypto`: `VerifyOptions.strictHashBinding` — when `true`, `verify()`/`verifyReceipt()` recompute `hex(SHA-256(UTF-8(result)))` for `ExecutionReceipt`s and reject a mismatch (`valid:false`, `result_hash`-path error). Default `false` (signature-only, unchanged). Only `ExecutionReceipt` carries a raw `result`; `ToolInvocationReceipt` (args/result committed by hash only) and other types are unaffected. Verified opt-in-safe: every motebit-produced ExecutionReceipt already satisfies the formula.
  - `@motebit/verifier`: `verifyArtifact`/`verifyFile` forward `strictHashBinding`.
  - `@motebit/verify`: `motebit-verify <receipt> --strict`.

  Use this when you mint receipts and want the in-browser/CLI ✓ to mean _both_ "authentic signature" AND "internally self-consistent" — not just the former.

## 3.2.0

### Minor Changes

- 8935905: `verifyArtifact` / `verify` now auto-detect and verify `ToolInvocationReceipt`s — close the cold-consume seam where a genuine receipt read as forged.

  A cold consumer (agency.computer) verifying a `ToolInvocationReceipt` through the canonical `verifyArtifact` path got `valid:false` — because `detectArtifactType` recognized `ExecutionReceipt` (keyed on `prompt_hash`) but not its sibling, so a genuine receipt fell through to the generic `type:"identity", valid:false` fallback. That conflates "wrong verifier" with "forged" — the one failure mode a proof tool can't have.
  - `@motebit/crypto`: `detectArtifactType` recognizes `ToolInvocationReceipt` on its unique `invocation_id` marker (disjoint from `ExecutionReceipt`'s `prompt_hash` — neither can be classified as the other); `verify()` dispatches it to a new `verifyToolInvocation` wrapper returning a `ToolInvocationVerifyResult` (`type: "tool-invocation"`). Additive: no existing artifact's verdict changes; the only behavior change is a genuine tool-invocation receipt now gets a real verdict.
  - `@motebit/verifier`: `verifyArtifact` computes the sovereign binding rung for `ToolInvocationReceipt`s (same `motebit_id → key` commitment as receipts), and `formatHuman` renders the tool/invocation/task/binding lines.
  - `@motebit/verify`: `--expect tool-invocation` accepted.

  Still deferred (consumer-forced): a distinct "unrecognized artifact type" result so genuinely-unknown artifacts (e.g. a flat `ApprovalDecision` consumed via `verifyArtifact`) read as unrecognized rather than `valid:false` — the general honesty floor, a separate `VerifyResult` variant.

- 2a767e9: `verify` / `verifyArtifact` report unrecognized artifacts as a distinct `type: "unknown"` instead of `valid:false` on a fabricated type — the honesty floor that keeps "I don't recognize this" from reading as "this is forged."

  Before, an artifact `detectArtifactType` didn't recognize returned `{ type: options.expectedType ?? "identity", valid: false }` — so an unrecognized blob (a flat `ApprovalDecision` consumed via `verifyArtifact`, or any foreign JSON) was indistinguishable from a _tampered identity file_. That conflates "unknown type / wrong verifier" with "forged known artifact" — the one ambiguity a proof tool can't have.
  - `@motebit/crypto`: new `UnknownVerifyResult` (`type:"unknown"`, `valid:false`, `reason:"unrecognized_artifact_type"`); `verify()`'s no-detection branch returns it. `detectArtifactType` never yields `"unknown"` (it returns `null`), so the dispatch switch stays exhaustive over exactly the detectable types.
  - `@motebit/verifier`: `formatHuman` renders `UNRECOGNIZED (unknown)`, not `INVALID`.
  - `@motebit/verify`: an unrecognized artifact exits **2** (usage/unrecognized) — distinct from 1 (invalid signature) — per the CLI exit-code contract.

  **Behavior change** (minor; `valid` is unchanged — still `false`): unrecognized input now reports `type:"unknown"` rather than the old `"identity"` (or `expectedType`) fallback. A consumer that branched on the fallback type for unrecognized input should switch on `type === "unknown"`.

  Completes the honesty pass begun with `ToolInvocationReceipt` auto-detect: recognized artifacts get a real verdict, unrecognized artifacts get an honest "I don't know this," and neither reads as forged.

## 3.1.0

### Minor Changes

- ffe7323: Signed approval/consent decisions: the "approve" governance band is now a verifiable artifact, not a plaintext row.

  Interactive approval pause/resume already existed (`streaming.ts` `resumeAfterApproval`/`resolveApprovalVote` across all surfaces, with quorum + timeout + a durable daemon path). The gap was that the consent _decision_ itself was unsigned — a plaintext `approval_queue` row + event, with mid-turn denial injected as the literal string `"User denied this tool call."` This left the governance triad asymmetric: the auto band proves itself with a `ToolInvocationReceipt` and the deny band with an agent-signed `ExecutionReceipt{status:"denied"}`, but the approve band's verdict was unverifiable.
  - `@motebit/protocol`: new `ApprovalDecision` interface — a JCS + Ed25519 signed-artifact-family member committing to `approval_id` (the gated `tool_call_id`, bound so a verdict is non-portable), `args_hash` (never raw args), `risk_level`, `verdict`, and requested/resolved timestamps.
  - `@motebit/crypto`: `signApprovalDecision` / `verifyApprovalDecision` (+ `APPROVAL_DECISION_SUITE`), mirroring `signAdjudicatorVote` and embedding the approver's `public_key` for offline verification. Registered in `check-signed-artifact-verifiers`.
  - `@motebit/runtime`: `resumeAfterApproval` produces and signs the decision with the **approver's** device key (consent is the approver's own assertion, the way the worker signs its own refusal), for every final verdict — single-approver, deny, and quorum-met. Delivered via a new `onApprovalDecision` sink and buffered in `getRecentApprovalDecisions()` — the exact buffer + forward shape as `onToolInvocation` (a sink, not a new StreamChunk variant, so no surface switch changes; and no runtime event-log append, which would double-emit against the daemon's existing goal-audit event).

  The decision verifies offline with the approver's public key, no relay contact. Deferred (consumer-forced shape, mirroring how the refusal path shipped retrieval separately): durable cross-restart archival + a dedicated retrieval surface, per-quorum-vote signing, and signing the timeout-expiry auto-deny.

## 3.0.1

### Patch Changes

- 26f4040: Cite the spec section in `verifyReceipt` failure messages, matching the Python reference verifier byte-for-byte.

  Receipt verification errors now carry their `execution-ledger-v1` section: signature failures report `§11.2 violation: Ed25519 signature did not verify` (and the empty / non-base64url / wrong-length pre-checks cite §11.2 too), a missing embedded key cites §11.3, and a failed delegation cites §11.5. Previously the JS verifier said the generic `Receipt signature verification failed` while the Python reference (`examples/python-receipt-verifier`) already cited `§11.2` — so the two conformance verifiers disagreed on the _reason_ for the same rejection. They now agree string-for-string, which is the point of having two independent verifiers. Surfaces through `@motebit/verifier`'s `formatHuman` (and thus any consumer rendering a tampered-receipt result) as a citation-grade failure. No type or API-surface change; `VerificationError.message` strings only.

## 3.0.0

### Major Changes

- 271bb5c: Remove the API symbols deprecated for removal in 3.0.0.
  - `@motebit/crypto`: removed `verifyIdentityFile` and `LegacyVerifyResult` (deprecated since 1.0.0). Use `verify(content, { expectedType: "identity" })`, which returns the typed `VerifyResult` discriminated union (`type` discriminator + structured `errors: Array<{ message }>`).
  - `@motebit/protocol`: removed `DEFAULT_TRUST_THRESHOLDS` (deprecated since 1.0.1). Use `REFERENCE_TRUST_THRESHOLDS` — a bit-identical value; the `REFERENCE_` prefix signals "reference-implementation default, implementers MAY override," not interop law.

  Internal consumers (`@motebit/semiring`, `@motebit/market`) were migrated to `REFERENCE_TRUST_THRESHOLDS` and no longer re-export the alias.

  ## Migration
  - `@motebit/crypto`: replace `verifyIdentityFile(content)` with `verify(content, { expectedType: "identity" })`. The result is a `VerifyResult` discriminated union — gate on `result.type === "identity" && result.valid`, and read the first error via `result.errors?.[0]?.message` (the old flat `result.error` field is gone). Replace any `LegacyVerifyResult` type annotations with `VerifyResult`.
  - `@motebit/protocol`: replace `DEFAULT_TRUST_THRESHOLDS` with `REFERENCE_TRUST_THRESHOLDS`. The value is bit-identical; only the name changed (reference-implementation default, not interop law).

- 7a2797f: Name the payee in the settlement receipt, and ship the portable per-agent settlement-anchor verifier that closes the self-attesting loop.

  **Why.** A `SettlementRecord` is the proof a worker holds that it was paid. It named the relay-internal `allocation_id` but not the payee — so the receipt could not stand on its own; a verifier had to ask the relay to resolve the allocation. And the per-agent settlement anchor (`AgentSettlementAnchorProof`, served publicly at `/api/v1/settlements/:id/anchor-proof`) had every piece shipped — producer, endpoint, wire types, spec — except the verifier. The verifier was a tracked gap in `check-signed-artifact-verifiers` because it could not be written honestly: the producer's Merkle leaf was a hand-typed field projection that swapped `allocation_id`→`motebit_id` and dropped the optional `x402_*` fields, so it did not equal the hash of the signed record a worker holds. A spec-faithful verifier would have rejected every real proof; a producer-faithful one would have required a field absent from the worker's record. The leaf must be the hash of the exact signed object — the SCITT / RFC 6962 invariant — never a re-typed subset.

  **What changed.**
  - `SettlementRecord` gains a required `motebit_id` — the payee, equal to the executing agent's `ExecutionReceipt.motebit_id`. The receipt now names who was paid in its signed body. (`@motebit/protocol`, major.)
  - `signSettlement` therefore requires `motebit_id` in its input. (`@motebit/crypto`, major.)
  - New portable verifier `verifyAgentSettlementAnchor(record, proof, chainVerifier?)` plus `computeAgentSettlementLeaf(record)` and `AGENT_SETTLEMENT_ANCHOR_SUITE` — a worker verifies offline, with only the signed record, the inclusion proof, and the relay's public key, that the relay anchored exactly that record. The leaf is `SHA-256(canonicalJson(record))` over the whole signed object, never a projection. Third Merkle consumer of the canonical `verifyMerkleInclusion` primitive. (`@motebit/crypto`, additive.)
  - The anchor batch payload now binds `suite` inside the signed bytes (cryptosuite-agility), matching the sibling credential-anchor.

  `check-signed-artifact-verifiers` moves `AgentSettlementAnchorProof` from a tracked gap to a portable verifier (and `AgentSettlementAnchorBatch` to `within`) — one fewer hole in the self-attesting moat.

  ## Migration

  Constructing a `SettlementRecord` (or calling `signSettlement`) now requires the `motebit_id` payee field:

  ```ts
  const record: SettlementRecord = {
    settlement_id,
    allocation_id,
    motebit_id, // NEW — the payee (the executing agent's motebit_id)
    receipt_hash,
    // …unchanged…
  };
  ```

  Relays derive it from the receipt that earned the settlement (`receipt.motebit_id`); `settleOnReceipt` does this automatically. Per-surface SQLite stores add a nullable `motebit_id` column (relay, agent persistence, desktop, mobile migrations included); legacy rows read back an empty payee and fail wire-schema validation, the intended fail-closed signal that the row predates the field.

### Minor Changes

- 403a725: Federation settlement anchoring becomes self-verifiable offline — the closing convergence (PR6) of the RFC 6962 §2.1 tree-hash arc (doctrine: `docs/doctrine/merkle-tree-hash-versioning.md` §8; the deferred item-4 in `spec/agent-settlement-anchor-v1.md` §9.1). The federation settlement stream was the only anchoring stream not yet self-verifiable with `@motebit/crypto` alone; this closes all three counts §9.1 named.

  **`@motebit/protocol` (new types):**
  - `FederationSettlementRecord` — a relay's signed record of one federation settlement (the verbatim-artifact leaf). Each relay signs its own copy; the signature commits the `(gross, fee, net, rate)` tuple so it cannot issue inconsistent records to different peers. Suite `motebit-jcs-ed25519-b64-v1`.
  - `FederationSettlementAnchorProof` (+ `FederationSettlementChainAnchor`) — the self-verifiable Merkle inclusion proof, mirroring `AgentSettlementAnchorProof`: suite-bound `batch_signature`, `siblings`/`layer_sizes`, and the optional `tree_hash_version?` (absent ⇒ `merkle-sha256-plain-v1`, unknown ⇒ reject fail-closed).

  **`@motebit/crypto` (new exports — the FOURTH Merkle consumer):**
  - `verifyFederationSettlementAnchor(record, proof, chainVerifier?)` — the portable peer-audit verifier. A peer holding the signed record, the proof, and the relay's public key verifies offline that the relay anchored exactly that record into a Merkle root (hash → Merkle inclusion → batch signature → optional onchain), dispatching the RFC 6962 leaf/node tags on `proof.tree_hash_version`.
  - `computeFederationSettlementLeaf(record)` — the leaf hash: `canonicalLeaf` over the whole signed record (never a field projection), so producer and holder derive the identical leaf.
  - `signFederationSettlement` / `verifyFederationSettlement` (+ `FEDERATION_SETTLEMENT_RECORD_SUITE`) — sign/verify the record itself.
  - `FEDERATION_SETTLEMENT_ANCHOR_SUITE`, `FederationSettlementAnchorProofFields`, `FederationSettlementAnchorVerifyResult`.

  The convergence replaces the old hand-typed 9-field column projection (a leaf a holder could not reproduce) with the verbatim-artifact hash the per-agent and credential streams already use. The federation producer flips to `merkle-sha256-rfc6962-v2` in the same pass (relay-side change, separate ignored changeset); `relay-federation-v1.md` §7.6 is updated to the converged wire format and §7.6.9 declares the tree-hash version. Backward-compatible: a proof with no `tree_hash_version` resolves to `merkle-sha256-plain-v1`.

- ebd3ff5: Add `treeHashVersion` support to the Merkle primitive `verifyMerkleInclusion` (PR1 part 2a of the RFC 6962 domain-separation migration — doctrine: `docs/doctrine/merkle-tree-hash-versioning.md`). Additive and dormant: the new 6th parameter is optional and defaults to `merkle-sha256-plain-v1`, so all existing 5-arg callers are byte-identical to today. Under `merkle-sha256-rfc6962-v2` the interior-node hash gains the RFC 6962 §2.1 `0x01` domain-separation tag (`node = SHA-256(0x01 ‖ left ‖ right)`), closing the leaf-vs-node second-preimage gap the anchor specs' RFC 6962 citation promises. Unknown/unsupported versions fail closed (return false, never silently downgrade). The node-tag byte layout is pinned by known-answer vectors from `transparency-dev/merkle` `rfc6962/rfc6962_test.go` (commit `78493b07`), including a 3-leaf asymmetric tree cross-verified against the producer primitive in `@motebit/encryption`. No producer emits v2 yet (that lands with the wire field in part 2b → PR2).
- 19d1584: Land the leaf-tag half + the `tree_hash_version?` wire field of the RFC 6962 domain-separation migration (PR1 part 2b — doctrine: `docs/doctrine/merkle-tree-hash-versioning.md`). Additive and dormant: every change is byte-identical under `merkle-sha256-plain-v1` (the absent ⇒ v1 default), so all existing callers and every proof minted to date verify unchanged. No producer emits v2 yet — that lands with the first real producer (agent-settlement) in PR2.

  `@motebit/crypto` gains three exports: `hashLeaf(entry, treeHashVersion?)` — the single dispatch point for the RFC 6962 §2.1 `0x00` leaf-domain tag (the leaf-side mirror of 2a's `0x01` node tag), `canonicalLeaf(value, treeHashVersion?)` — JCS-canonicalize then `hashLeaf` (v1 is byte-identical to `canonicalSha256`), and `resolveTreeHashVersion(raw)` — the verifier-boundary resolver (`absent ⇒ v1`, known ⇒ itself, unknown ⇒ `null` so the caller rejects fail-closed). All four leaf builders route their leaf hash through `canonicalLeaf` (`computeAgentSettlementLeaf`, `computeCredentialLeaf`, `identityLogLeaf`, and the consolidation-anchor leaf via `@motebit/encryption`), and the high-level verifiers (`verifyAgentSettlementAnchor`, `verifyCredentialAnchor`, `verifyConsolidationAnchor`, `verifyIdentityBindingAnchored`) resolve the proof's version at their boundary and thread it to both the leaf builder and the Merkle primitive. Verifiers return false / a fail-closed result on an unknown version (never throw, never silent-downgrade); the producer-side `hashLeaf` throws loud on an unimplemented version.

  `@motebit/protocol` adds the optional `tree_hash_version?: MerkleTreeVersion` wire field to `AgentSettlementAnchorProof`, `CredentialAnchorProof`, and `ConsolidationAnchor`, mirrored in `@motebit/wire-schemas` zod sources and the regenerated `spec/schemas/*.json` (private packages, no version bump). The leaf-tag byte layout is pinned by routing the named `transparency-dev/merkle` `rfc6962_test.go` (`78493b07`) `HashLeaf("L123456")` vector through `hashLeaf` itself, and two end-to-end v2 negative fixtures confirm a stripped `tree_hash_version` is rejected (not silently downgraded): the agent-settlement field-stripped proof fails both hash and Merkle steps, and the consolidation field-stripped anchor fails on Merkle root mismatch.

  `MerkleTreeVersion` becomes the eighth registered registry: the new coverage gate `check-merkle-tree-hash-canonical` (drift-defense #114) is `check-suite-dispatch`-shaped, not vacuous registry self-consistency — it localizes the domain-tag bytes to the two Merkle primitives, asserts every leaf builder routes through `hashLeaf`/`canonicalLeaf` (or sits on a documented exclusion list), keeps the registry ↔ dispatch arms in sync, and carries a dormant Option-A spec-claim arm that activates when the first v2 producer's spec declares it (PR2). `REGISTERED_REGISTRIES` 7 → 8; inventory 115 → 116 invariants, 105 → 106 hard CI gates.

- 49338ad: Narrow the `suite` field of the last 3 straggler signed-artifact types from the
  wide `SuiteId` union to the single `z.literal` each artifact's wire schema (and
  its committed JSON Schema `$id`) already pins — bringing them in line with the
  ~20 other signed artifacts that already pin a literal:
  - `@motebit/protocol`: `SignedTransparencyDeclaration.suite` and
    `RetentionManifest.suite` → `motebit-jcs-ed25519-hex-v1`;
    `HorizonWitnessRequestBody.suite`, the four DeletionCertificate signature
    envelopes (`SubjectSignature` / `OperatorSignature` / `DelegateSignature` /
    `GuardianSignature`), the `append_only_horizon` cert arm, and
    `SkillManifestMotebit.signature.suite` → `motebit-jcs-ed25519-b64-v1`. The
    `TRANSPARENCY_SUITE` const is correspondingly narrowed (`as const`).
  - `@motebit/crypto`: `DELETION_CERTIFICATE_SUITE` narrowed (`as const`) to match.

  Each artifact emits exactly one suite (per its spec signing recipe); cryptosuite
  agility happens through a new artifact version with a new schema pin, never by
  widening to `SuiteId`. A single literal is assignable into any `SuiteId`-typed
  position, so this is breaking only for an external consumer that assigned a
  non-literal `SuiteId` value to one of these specific fields — which no producer
  does (the suite is per-artifact). Aligns the TS type with the published JSON
  Schema. No runtime or wire change.

### Patch Changes

- c0faba1: Recalibrate coverage thresholds for the vitest-4 `coverage-v8` measurement change. vitest 4's coverage-v8 counts branches/statements more granularly than v2 (notably JSX/conditional branches in render-heavy code), so measured coverage dropped across the workspace even though the actual tests and source are unchanged — the ruler changed, not the code. This is a forced consequence of the vitest-4 security upgrade (closed critical GHSA-5xrq-8626-4rwp; cannot be reverted without re-opening the CVE, and coverage-v8 must match the vitest major). Each failing threshold is set to its new v4-measured floor; passing thresholds are untouched.

  This is a one-time recalibration to a new measurement tool, not a relaxation of the testing bar — the same tests cover the same code. The recalibrated thresholds are a temporary floor: they should be raised back toward the prior targets as coverage improves under the new tool. Money/identity-path packages all stayed ≥80% after recalibration (crypto branches 85, crypto-appattest statements 86, etc.), so none crossed the `coverage-graduation.json` <80% raise-by trigger. Doctrine: `docs/doctrine/foundational-tool-adoption.md` (vitest-4 worked example).

- 882b392: Upgrade the test runner from vitest 2.1.9 to 4.1.8 (with @vitest/coverage-v8), closing critical advisory GHSA-5xrq-8626-4rwp (Vitest UI server arbitrary file read/execute, fixed in 4.1.0). This is a dev-dependency change only — no runtime, API, or wire-format change to any published package; the bump is recorded as a patch because each package's published `package.json` devDependencies move to vitest ^4.1.8.

  vitest 4 bundles vite (^6 || ^7 || ^8), so the existing vite-^6 surfaces, jsdom 25, and @types/node ^22 are unchanged. Test-only migration fallout was handled in the same change: `ViteUserConfig` rename in the shared config, typed-mock assignability under v4 (`vi.fn()` now `Mock<Procedure|Constructable>`), constructor mocks converted from arrows to `function` (v4 disallows `new` on arrow mock implementations), the removed `environmentMatchGlobs` replaced by the per-file `@vitest-environment` directive, and an explicit `dist/` test-exclude restored for the one config-less package (vitest 4's default `exclude` no longer covers `dist/`).

## 2.1.0

### Minor Changes

- 9633741: Add `signMigrationRequest` — the agent-side producer for the existing `verifyMigrationRequest` (spec/migration-v1.md §4.1). The agent signs `canonicalJson(request \ signature)` with its identity key; the source relay's `/migrate` verifies it against the agent's registered key, so the request signature is the departure authorization.

  Closes the gap where the verifier shipped without its signer — leaving `/migrate` unable to authenticate departure requests, so any caller could mint a departure token for any agent (and trigger the attestation/export chain). Additive: existing exports unchanged.

- becd049: Add `verifyMigratingKeyBinding` — the offline, operator-free key↔id binding check a destination relay runs before onboarding a migrating agent (spec/migration-v1.md §8.2 step 6). Two tiers, fail-closed: a never-rotated sovereign id binds its key directly (`verifySovereignBinding`); a rotated key binds via its identity file's sovereign-rooted succession chain (`verifyKeyBindingAtTime`). Lets a sovereign agent that has rotated its key migrate — previously locked out, since `motebit_id` commits to the genesis key. Additive.
- e1274cb: Add `signCredentialBundle` — the producer for `verifyCredentialBundle` (spec/migration-v1.md §6). The agent computes `bundle_hash` over the relay-exported (unsigned) bundle and signs it with its identity key, so the agent — not the relay — controls what it presents to a destination. Used by the agent-side migration client (`performMigration`).
- 4629ac9: Add `verifyGoalExecutionManifest` + `computeExecutionTimelineHash` — the missing verifier for the execution-ledger `GoalExecutionManifest`. `replayGoal` signs the manifest (raw Ed25519 over the 32-byte `content_hash`, spec §6) and the spec promises third-party verification, but no verifier shipped — a sign-without-verify asymmetry. The verifier recomputes `content_hash` from the timeline and verifies the signature against the motebit's public key with no relay contact, fail-closed. `computeExecutionTimelineHash` is now the single source of the §6 hash; the runtime's signer delegates to it so signer and verifier never drift on canonical-JSON edge cases. Returns a typed `GoalExecutionManifestVerification`.
- b296474: Add portable verifiers for the migration family — `verifyMigrationRequest`, `verifyMigrationToken`, `verifyDepartureAttestation`, `verifyMigrationPresentation`, `verifyCredentialBundle`. Each verifies a base64url Ed25519 signature over `canonicalJson(body \ signature)` under the declared suite (the bundle also recomputes `bundle_hash`), matching `spec/migration-v1.md` + the published JSON Schemas. Closes the consumer side of agent portability: a migrating agent or destination relay can verify a source relay's authorization/attestation — and an agent's own bundle — with no relay contact, exactly the sovereignty guarantee migration exists to provide. Five of the eleven signed-artifact verifier gaps tracked by `check-signed-artifact-verifiers`.
- d905fea: Add `verifyRelayMetadata` — verifies a `/.well-known/motebit.json` `RelayMetadata` discovery document (hex `motebit-jcs-ed25519-hex-v1` suite) against a public key. Lets a consumer confirm the metadata was signed by a pinned/anchored key (anti-MITM) or, in trust-on-first-use, confirm integrity against the embedded key. Closes the `RelayMetadata` verifier gap and underpins the migration trust-root hardening (the destination relay no longer trusts a source relay's key from an unverified fetch).

### Patch Changes

- 0d031b9: Re-target five past-due deprecation sunsets from `removed in 2.0.0` to `removed in 3.0.0`. These symbols (sdk `OLLAMA_SUGGESTED_MODELS` / `OllamaSuggestedModel`, crypto's `VerifyResult` alias + the typed `verify` overload, protocol's trust-thresholds alias) were promised for removal in 2.0.0 but 2.0.0 shipped with them still present. 2.0.0 is immutable on npm and removing a public export is breaking (major-only), so the honest fix is to keep the trivial since-1.0.0 aliases through 2.x and remove them at the next real 3.0.0. Comment-only change — no API or behavior change.
- 8ee9db6: Migrate to `@noble/curves` v2 + `@noble/hashes` v2 (and `@noble/ed25519` 3.1.0). v2 reorganized the entrypoints (`sha256`/`sha512` → `@noble/hashes/sha2.js`; `p256` → `@noble/curves/nist.js`) and renamed APIs (`utils.randomPrivateKey` → `randomSecretKey`; `sign()` returns encoded bytes with an explicit `{ format }` instead of a Signature object, so DER is requested via `{ format: "der" }`). Internal-only: signing/hashing/verification output is byte-identical (Ed25519/SHA-2/P-256 are standards), no public API change.

## 2.0.0

### Major Changes

- 1a7201c: `@motebit/crypto` publicly exposes the settlement-receipt API whose shape is broken by `@motebit/protocol@2.0.0`'s now-required `SettlementRecord.settlement_mode`. The crypto major versions that break honestly.

  **Why this is a major bump.** `packages/crypto/src/index.ts` does `export * from "./artifacts.js"`, surfacing three breaking changes in crypto's published API:
  1. `signSettlement(settlement: Omit<SettlementRecord, "signature" | "suite">, ...)` now REQUIRES `settlement_mode` in its input — a caller that built the settlement object without it no longer typechecks.
  2. `verifySettlement(settlement: SettlementRecord, ...)` takes the reshaped record.
  3. The re-exported `SettlementRecord` type itself gained the required `settlement_mode` field — `import { SettlementRecord } from "@motebit/crypto"` consumers that construct one break.

  `@motebit/crypto` is the standalone, zero-monorepo-dep verifier, so its published surface is a third-party contract. Shipping a required-field addition to `signSettlement`'s input as a minor would silently break `@motebit/crypto@^1` consumers. It majors in lockstep with the protocol break it re-exposes — the same reasoning as the sibling `@motebit/sdk` major.

  ## Migration

  Supply `settlement_mode: "relay" | "p2p"` when constructing the settlement object passed to `signSettlement`, exactly as for `@motebit/protocol@2.0.0`'s `SettlementRecord` change. Reads of `SettlementRecord` (including via `verifySettlement`) gain the field automatically.

### Minor Changes

- 02d09da: Add `identityLogLeaf` and `verifyIdentityBindingAnchored` — the verifier-side foundation of the anchored binding rung (`docs/doctrine/identity-binding-verification.md`). `identityLogLeaf` is the canonical SHA-256 leaf for the identity-transparency log (the operator's `motebit_id → current key` commitment — the convention the relay producer and verifier must share). `verifyIdentityBindingAnchored` binds only when BOTH hold: the sovereign succession chain places the signing key as time-valid AND the current key is Merkle-included under the supplied anchored root (`IdentityLogInclusionProof`). Confirming the root is the one anchored on-chain — and that `identity.motebit_id` is the receipt's claimed motebit — remains the caller's responsibility.
- de086d7: Add `verifyKeyBindingAtTime` — sovereign-root identity binding with time-windowing. Given a motebit's identity file and a signing key, it verifies the succession chain (link signatures + continuity + temporal order) and then checks the key's active window contains a given timestamp, so a since-rotated key does not bind a newer receipt and a future key does not bind an older one. Returns `KeyBindingResult` (`bound`, `genesisPublicKey`, active window, typed reason). Roots in the motebit's own genesis + rotation signatures — no operator trust. A malformed `created_at` fails closed (the genesis key does not bind). The first verifier slice of the anchored binding rung (see `docs/doctrine/identity-binding-verification.md`).
- 1c90c5d: `verifyKeyBindingAtTime` now falls back to `identity.guardian.public_key` when no explicit guardian key is passed. A guardian-recovery succession record (the key-compromise mechanism in `identity-v1.md` §3.8.3) is guardian-signed, so verifying it requires the guardian key — reading it from the identity file lets a third-party verifier check a recovery rotation carried in that file, instead of failing for lack of a key the file already names. Backward compatible: an explicit `guardianPublicKeyHex` argument still takes precedence.
- ecc15f3: Receipt verification now structurally separates signature integrity from identity binding.

  A verified signature proves the embedded key signed the receipt bytes; it does NOT prove that key belongs to the receipt's `motebit_id` — a forged receipt can embed any key and still verify. The result types now make that distinction unmistakable:
  - `ReceiptVerifyResult` and `ReceiptVerification` carry a `keySource` field. `verifyReceiptChain` records whether the verifying key was resolved from the caller's trusted `knownKeys` map (`"external"` — identity binding established) or fell back to the receipt's own embedded `public_key` (`"embedded"` — byte-integrity only). `verifyReceipt` is always `"embedded"`.
  - The browser inner-receipt verifier surfaces `identityBinding: "embedded-key-unverified"` on successful checks, so a UI never renders "from \<motebit\>" on the strength of an envelope-asserted key alone.

  Callers MUST gate identity claims on `keySource === "external"` (or an external transparency/known-keys anchor). Additive and backward-compatible — callers that ignore the new fields are unaffected.

- 44e55f0: Tightens `SovereignPaymentReceiptInput.asset` from `string` to `SettlementAsset` (re-exported from `@motebit/protocol`). Composes with the sub-phase A asset-pluggability commitment in [`docs/doctrine/off-ramp-as-user-action.md`](../docs/doctrine/off-ramp-as-user-action.md) § "The settlement-asset registry — sub-phase A SHIPPED" — the closed asset vocabulary now reaches the deepest wire-format presence in the codebase (the signed receipt body), not just the sovereign rail interface.

  **Why this closes a coherency gap**: the asset value is embedded in the signed receipt's `result` string via canonical JSON, so it lives in the cryptographically-bound payload that downstream verifiers, federation peers, and audit consumers all read. Leaving the signing-input type as `string` while its sibling `SovereignRail.asset` (in `@motebit/protocol`) was tightened to `SettlementAsset` would have left the receipt-construction site as the asymmetric weak link.

  **Migration**: callers of `signSovereignPaymentReceipt(input, ...)` who pass an unknown asset symbol (anything other than `"USDC"` today) will fail to typecheck. Use a registered asset, or wait for sub-phase B to add a new asset to the registry. The single in-tree caller chain (`MotebitRuntime.handleSovereignReceiptRequest` → `signSovereignPaymentReceipt`) already passes `request.asset` forwarded from `SovereignReceiptRequest.asset`, which is tightened in lockstep in `@motebit/runtime` (private package; type chain compiles end-to-end).

  **Boundary defense (not in this changeset)**: the HTTP transport (`@motebit/runtime`'s `http-receipt-exchange.ts`) narrows the incoming wire payload's `asset` field via `isSettlementAsset` at intake and fails-closed with HTTP 400 on unknown values. This is the structural complement to the type-level tightening: TypeScript-checks for in-process callers, type-guard validation for external wire payloads. Together they make "the signed receipt body always carries a registered asset" structurally true regardless of how the receipt was produced.

  **Sibling sites in lockstep** (no changesets, both private packages):
  - `@motebit/runtime`'s `SovereignReceiptRequest.asset` tightened to `SettlementAsset`
  - `@motebit/runtime`'s `http-receipt-exchange.ts` validates via `isSettlementAsset` at intake
  - `spec/delegation-v1.md` § 8.1 wire-format annotation updated to `SettlementAsset`

  Same shape as the `@motebit/protocol` sub-phase A changeset (`settlement-asset-sub-phase-a.md`) — minor bump with implementer-break note, matching the Arc 3 `WritableSettlementMode` precedent.

- 421dafd: Add the sovereign binding rung. `deriveSovereignMotebitId(genesisKey)` derives a UUIDv8 commitment from `sha256(genesisKey)`, and `verifySovereignBinding(motebitId, genesisKey)` checks it — so a sovereign-minted motebit's `motebit_id` IS the commitment to its genesis key, verifiable offline with no operator. `verifyKeyBindingAtTime` now reports `sovereign: true` on its result, and `verifyReceiptDocument` reaches `binding: "sovereign"` (the strongest rung, needing only the identity file — no anchor, no relay, no chain). The genesis key derives from a 32-byte seed, so sovereign ids are recoverable and rotation still works via succession. Additive: sovereign ids are UUIDv8, existing ids are UUIDv7, so they never collide; minting sovereign ids is opt-in.

### Patch Changes

- 31ceae3: Internal: remove an unreachable branch in `verifyReceiptChain`'s key-source resolution. The no-key case now returns from the `else` arm, so `keySource` is definitely-assigned and emitted directly rather than through a conditional spread whose falsy side could never execute. No behavior change — it restores branch coverage that the dead arm had dropped below threshold.
- e4389bc: Clarify `verifyRevocationAnchor`'s two-timestamp model in its published JSDoc: the revocation memo carries the **effective** revocation time (`proof.timestamp`), while the relay's signed `revocationPayload` carries the **recording** time, and the two are decoupled deliberately (which is why they are separate arguments). No behavior change — documents the producer-side `compromised_at` / succession-timestamp backdating now reflected in `credential-anchor-v1.md` §10.2.

## 1.3.0

### Minor Changes

- f174164: v1.5 — `ComputerSessionReceipt` closes the asymmetry where delegation
  has signed receipt chains but virtual_browser / desktop_drive sessions
  emit only lifecycle events. Every computer-use session now crystallizes
  at close into one signed artifact a third party with the signer's
  public key can verify without contacting any relay — the moat thesis
  ("accumulated trust") applied to the embodiment that previously had
  none.

  `@motebit/protocol` (Apache-2.0, permissive floor) adds three types
  under `computer-use.ts`:
  - `ComputerSessionActionRecord` — per-action structural roll-up
    (`kind` + timing + outcome + `failure_reason`). Carries no targets,
    args, or observation bytes — privacy invariant of the session-level
    receipt is compositional with the audit invariant of per-action
    `ToolInvocationReceipt`s.
  - `SignableComputerSessionReceipt` — body before signing (counts,
    outcomes_summary, failure_breakdown by `ComputerFailureReason`,
    was_halted, max_sensitivity envelope, opened/closed timestamps,
    display dimensions, embodiment_mode, JCS-canonicalized SHA-256
    `actions_hash`).
  - `ComputerSessionReceipt` — signed; `suite:
"motebit-jcs-ed25519-b64-v1"` + `signature` (base64url).

  `@motebit/crypto` adds `signComputerSessionReceipt`,
  `verifyComputerSessionReceipt`, and `hashComputerSessionActions` —
  sibling pattern to `signToolInvocationReceipt` / `hashToolPayload`.
  Same JCS+Ed25519+base64url pipeline; same fail-closed verifier rules.

  `@motebit/runtime` extends `ComputerSessionManager`:
  - Per-action structural ledger appended on every `executeAction`
    call (including halt-rejected calls — `was_halted: true` +
    `user_preempted` failures land in the receipt honestly).
  - Sensitivity envelope lifts off `governance.classifyObservation`'s
    output; uses an explicit `sensitivity_level` when the classifier
    supplies one, falls back to inferring `"financial"` from
    `strip_bytes` (the conservative floor of the medical/financial/secret
    bytes-strip trio per CLAUDE.md). High-water mark, never decays.
  - New `summarize(sessionId, deps)` produces the unsigned body. Caller
    injects the receipt-id generator, the embodiment_mode (apps stamp
    per-dispatcher per v1.1), and the `hashActions` function (typically
    wired to `@motebit/crypto`'s `hashComputerSessionActions`). Closed
    sessions remain summarizable via a bounded post-close retention
    buffer (FIFO, capacity 64).
  - `halt()` now stamps `was_halted: true` on every active session;
    sticky across `resume()` so the receipt commits to "the user paused
    at least once," not to terminal halt state.

  Wiring the signed receipt into the audit-event stream and surfacing it
  on the slab as a detachable artifact is the next slice (the runtime
  piece is the gate; UI follows). 14 crypto sign/verify tests + 11
  runtime summarize tests + all 41 prior session-manager tests pass.

- 5286de2: Close the `ContentArtifactType` registry — `ContentArtifactManifest.artifact_type` is now a typed literal union (`@motebit/protocol`) instead of a free string. Three seed types match the consumers shipping or pending: `audit-trail`, `memory-export`, `execution-ledger`. New exports:

  ```ts
  import {
    type ContentArtifactType,
    ALL_CONTENT_ARTIFACT_TYPES,
    isContentArtifactType,
    AUDIT_TRAIL_ARTIFACT,
    MEMORY_EXPORT_ARTIFACT,
    EXECUTION_LEDGER_ARTIFACT,
  } from "@motebit/protocol";
  ```

  Drift gate `check-artifact-type-canonical` mirrors `check-audience-canonical` — every `artifact_type: "<literal>"` / `artifactType: "<literal>"` site is scanned against the registry. Pre-registry, a producer-site typo (`artifact_type: "audit_trail"` vs `"audit-trail"`) was a verifier-side classification miss with no compile-time signal.

  Type narrowing on `@motebit/crypto` — the `artifact_type` field on `ContentArtifactManifest` and the `artifactType` field on `SignContentArtifactOptions` now require a member of the registry. The primitive was published 2026-05-10 (commit c47251c0) with no external consumers yet; this hardening lands within the same day as the initial shape.

- c47251c: Add `signContentArtifact` + `verifyContentArtifact` + `ContentArtifactManifest` — content-artifact provenance for standalone artifacts that travel independently of the conversation context (memory exports, audit trails, plan dumps, future generated documents/media).

  ```ts
  import { signContentArtifact, verifyContentArtifact } from "@motebit/crypto";

  const content = new TextEncoder().encode("audit entry 1\naudit entry 2\n");

  const manifest = await signContentArtifact(content, {
    artifactType: "audit-trail",
    producer: "did:key:z6Mk…",
    producerPublicKey,
    producerPrivateKey,
    claimGenerator: "motebit/1.x.x",
    invocation: { task_id: "task-42" },
  });

  // Transport manifest separately from content (C2PA-shape: HTTP header,
  // sidecar JSON, embedded metadata). Recipient verifies:
  const { valid, reason } = await verifyContentArtifact(manifest, content);
  ```

  Two-step verification: SHA-256 content-hash recomputation + Ed25519 signature verification over the canonical-JSON manifest. Fail-closed with typed reasons (`content_hash_mismatch` | `signature_invalid` | `malformed_public_key` | `malformed_signature` | `unsupported_suite`).

  Same canonical-JSON + Ed25519 + suite-dispatch pattern as `signExecutionReceipt` and `signSkillManifest` — nothing new at the crypto layer. Pinned suite `motebit-jcs-ed25519-hex-v1` today; PQ migration is a registry append (`@motebit/protocol`'s `SuiteAlgorithm` union pre-types ML-DSA-44/65 and SLH-DSA-SHA2-128s).

  Closes the C2PA-shape provenance gap named in `docs/doctrine/nist-alignment.md` §8 (and previously deferred-with-reason). The primitive is the consumer-agnostic surface; relay state-export endpoints, future content-generation tools, and downloadable bundles all wire into the same shape.

- 4bb65d8: Ship the consumer side of v1.1 inner-receipt recursive verification. Closes the producer-consumer arc the previous commit opened — the v1.1 wire change is no longer invisible truth, every shipping verifier now demands the inner signatures.

  **`@motebit/crypto`** — `verifyReceipt` is now publicly exported (was internal-only). Verifies a single `ExecutionReceipt`'s Ed25519 signature against its embedded `public_key` and walks `delegation_receipts` recursively for multi-hop chains. Returns the standard `ReceiptVerifyResult` shape used elsewhere in the package.

  **`@motebit/state-export-client`** — new export `verifyInnerSignedReceipts(body)`:

  ```ts
  import { verifyInnerSignedReceipts } from "@motebit/state-export-client";

  const result = await verifyInnerSignedReceipts(body);
  if (result.applicable) {
    console.log(`${result.verifiedCount}/${result.totalCount} inner receipts verified`);
    for (const r of result.results) {
      if (!r.valid) console.error(`✗ ${r.taskId} (${r.motebitId}): ${r.reason}`);
    }
  }
  ```

  Parses each entry in `signed_receipts: string[]` as an `ExecutionReceipt`, calls `verifyReceipt`, returns a per-receipt verdict. Detects v1.1 bodies by checking `spec === "motebit/execution-ledger@1.1"` plus a non-empty `signed_receipts` field; returns `applicable: false` for v1.0 bodies, non-execution-ledger bodies, and non-object input. Five typed failure reasons: `malformed_json`, `missing_public_key`, `signature_invalid`, `delegation_failed`, `unknown`. Browser-safe — same dep boundary as the rest of the package.

  **`@motebit/verify`** — `motebit-verify content-artifact` auto-invokes the recursive verifier whenever the manifest's `artifact_type === "execution-ledger"` and the body declares v1.1. No flag required (calm-software default — silent when the field doesn't apply). Per-receipt outcomes surface in both human output and `--json` output. Exit code now gates on outer AND inner — a v1.1 bundle where any inner receipt fails (`signature_invalid`, etc.) fails the overall verification even when the relay's outer signature is valid: the relay is correctly attesting bytes it assembled, but those bytes contain falsified inner claims.

  **Why this matters:** the v1.1 producer commit shipped byte-identical inner receipts into a void — no consumer recursively verified. Today, every motebit-verify run audits inner signatures end-to-end. A federation peer with the relay's transparency-pinned key + a cross-relay state-export + `motebit-verify` can audit every motebit's claim inside without trusting the relay or any intermediary. Cross-relay verification becomes operationally complete, not just structurally possible.

  Drift-locked by `check-execution-ledger-inner-receipt-verified` (drift-defense #90): the gate scans the state-export-client primitive home, the package re-export, and the CLI's import + call site; a refactor that disconnects the consumer-side wiring fails CI.

  Doctrine: `spec/execution-ledger-v1.md` §4.3; `docs/doctrine/nist-alignment.md` §8 "Inner-receipt verifier shipped 2026-05-12."

### Patch Changes

- b4c38fb: Fix the `verify()` dispatcher's artifact-type detection: JSON-parse first, only fall back to YAML-frontmatter identity-file detection if the parse fails. Pre-fix `detectArtifactType` checked `artifact.includes("---")` BEFORE `JSON.parse`, which misclassified ~0.03% of stringified JSON receipts as identity files — base64url's alphabet (`A-Za-z0-9-_`) contains `-`, so a random ed25519 signature draws three consecutive `-` about once per 3000 signatures. Statistical CI flake; the structural fix removes the ambiguity entirely (JSON-parseable strings are never YAML frontmatter). Added a deterministic regression test driving `signature: "AAA---BBB---CCC"` so future refactors can't silently regress.

## 1.2.1

### Patch Changes

- c29e767: Fix tsup-bundle race that shipped a broken `@motebit/crypto@1.2.0` to npm.

  Symptom: `import` of `@motebit/crypto` from a clean `npm install` (post-publish smoke test, `create-motebit` scaffold) fails with `Cannot find package '@noble/ed25519' imported from .../dist/suite-dispatch.js`. The published `dist/suite-dispatch.js` was 8.9 KB with unbundled imports instead of the expected ~100 KB tsup bundle. Confirmed by inspecting the npm tarball directly.

  Root cause: race between this package's own `tsup && tsc --emitDeclarationOnly` build and other workspace packages' `tsc -b` invocations during `pnpm build` (turbo, parallel). Composite project references in `tsconfig.base.json` make `tsc -b` from any package walk into `@motebit/crypto` and recompile it. Without `emitDeclarationOnly` pinned in this package's own tsconfig, the cross-package `tsc -b` invocations emit per-file `.js` into `dist/`, overwriting tsup's bundled output. The CLI flag in `scripts.build` only takes effect when this package's own build runs — too late to protect the bundle from concurrent foreign emit.

  Fix: pin `emitDeclarationOnly: true` in `packages/crypto/tsconfig.json:compilerOptions`. Now every tsc invocation against this project — including `tsc -b` from any other workspace package following references — emits `.d.ts` only, never `.js`. tsup's `dist/index.js` and `dist/suite-dispatch.js` are no longer at risk of being clobbered.

  Reproduced + verified locally:

  ```text
  # Before fix:
  $ pnpm build --force
  $ wc -c packages/crypto/dist/suite-dispatch.js
  8942 packages/crypto/dist/suite-dispatch.js   # broken — multi-file tsc output

  # After fix:
  $ pnpm build --force
  $ wc -c packages/crypto/dist/suite-dispatch.js
  100828 packages/crypto/dist/suite-dispatch.js  # correct — tsup bundle
  $ grep -c "^import" packages/crypto/dist/suite-dispatch.js
  0                                              # zero unbundled imports
  ```

  Other published packages reviewed in the same pass: only `@motebit/crypto` and `motebit` (CLI) use tsup. The CLI declares its externalized deps in `package.json:dependencies` and is structurally fine. No other publishables affected.

  Followup gate candidate: lint `packages/*/tsconfig.json` against `package.json:scripts.build` — if `build` invokes tsup, `tsconfig.json:compilerOptions.emitDeclarationOnly` must be `true`. Would have caught this before publish.

## 1.2.0

### Minor Changes

- 64bc630: `motebit-verify` now verifies skills end-to-end. Any agentskills.io-shaped skill — directory or single envelope JSON — runs through the same canonical verifier with no motebit setup required.

  **Why this exists.** The CLI install path (`packages/skills/src/registry.ts`) has re-verified envelope signature + body/file hashes since skills v1 shipped, but a non-motebit user who downloaded a skill from anywhere had no one-command way to answer "is this signed AND do the bytes match what the publisher signed?" `motebit-verify` already covered identity / receipt / credential / presentation; this ship extends it to skills, the artifact type with the largest external ecosystem (agentskills.io / VoltAgent's awesome-skills / skillsmp.com / Cursor users).

  **Three-package shape, all Apache-2.0:**

  `@motebit/crypto` — adds `SkillVerifyResult` + `SkillFileVerifyResult` to the `VerifyResult` union, extends `ArtifactType` with `"skill"`, extends `detectArtifactType` to recognize the canonical `SkillEnvelope` shape (`spec_version` + `skill` + `manifest` + `body_hash` + `signature`), wires the unified `verify()` dispatcher to call the existing envelope-signature primitive. Bare-envelope verify returns `valid: false` with body/files steps unattempted — full verification needs on-disk bytes, and this layer is honest about what it checked.

  `@motebit/verifier` — adds `verifySkillDirectory(path)` that reads `<dir>/skill-envelope.json`, `<dir>/SKILL.md`, and every entry in `envelope.files[]`, recomputes `sha256` against `envelope.body_hash` and per-file hashes, calls `verify()` for sig, composes the unified `SkillVerifyResult` with all three steps populated. `verifyFile(path)` now path-shape-dispatches: directory → skill walker; file → existing detector. `formatHuman` learns a `"skill"` arm.

  `@motebit/verify` — adds `"skill"` to `EXPECT_VALUES` so `motebit-verify <skill-dir> --expect skill` honors the type pin; updates help text to document directory + envelope-JSON inputs.

  **Result discipline.** `valid: true` iff envelope sig verifies AND body hash matches AND every declared file hash matches. Step-level details on the `steps` field distinguish the three failure modes:
  - `steps.envelope: { valid, reason }` — `wrong_suite`, `bad_public_key`, `bad_signature_value`, `ed25519_mismatch`, or `ok`.
  - `steps.body_hash: { valid, expected, actual } | null` — `null` when only sig was checked.
  - `steps.files: SkillFileVerifyResult[]` — per-file `{ path, valid, expected, actual, reason: "ok" | "hash_mismatch" | "missing" }`.

  `--json` already wired surfaces all three axes in structured form for CI pipelines and third-party verifiers.

  **Faithful to the lineage.** `@motebit/crypto` (primitives, Apache-2.0 floor) → `@motebit/verifier` (file-I/O library, Apache-2.0) → `@motebit/verify` (binary aggregator, Apache-2.0). No new cryptographic logic in the binary; no new BSL-line concerns. The aggregator stays thin so an Apache-2.0-only audit pipeline composes the three packages without license friction.

  Tests: 6 crypto-layer cases (skill detector + dispatch + tamper detection), 9 verifier-layer cases (directory walker happy path + 5 tamper modes + missing file + verifyFile dispatch + formatHuman). All passing.

- fe0996e: Retention policy phase 2 — protocol algebra + signed `DeletionCertificate` verifier dispatcher + retention manifest wire schema.

  Lands the typed surface for `docs/doctrine/retention-policy.md`'s ten phase-1 decisions. New types in `@motebit/protocol`: `RetentionShape` and `DeletionCertificate` discriminated unions (three arms each — `mutable_pruning`, `append_only_horizon`, `consolidation_flush`); `RetentionManifest` for the operator-published, signed declaration; `MAX_RETENTION_DAYS_BY_SENSITIVITY` interop-law ceiling and `REFERENCE_RETENTION_DAYS_BY_SENSITIVITY` reference defaults; `FederationGraphAnchor` and `MerkleInclusionProof` reservations for phase 4's quorum mechanism; per-arm signature blocks (`SubjectSignature`, `OperatorSignature`, `DelegateSignature`, `GuardianSignature`) keyed by the action-class table from decision 5.

  New verifier dispatcher in `@motebit/crypto`: `verifyDeletionCertificate(cert, ctx)` routes by `kind`, checks the reason × signer × mode table for admissible signer composition, then verifies every present signature through `verifyBySuite`. Per-arm sign helpers (`signCertAsSubject`, `signCertAsOperator`, `signCertAsDelegate`, `signCertAsGuardian`, `signHorizonCertAsIssuer`, `signHorizonWitness`) construct the canonical signing bytes once per arm. Multi-signature certs sign identical canonical bytes (cert minus all `*_signature` fields) — same shape as identity-v1 §3.8.1 dual-signature succession. Witnesses on `append_only_horizon` certs sign the body minus `witnessed_by`, so co-signing is asynchronous; the issuer's separate signature commits to the assembled witness array, catching forgery or substitution.

  The legacy unsigned `DeletionCertificate` in `@motebit/encryption` is marked `@deprecated`; the new union is the replacement. Phase 3 wires memory's prune phase to the signed cert path; phase 4 lands the federation co-witness handshake; phase 5 registers conversations and tool-audit under `consolidation_flush`; phase 6 ships `/.well-known/motebit-retention.json` plus the `check-retention-coverage` drift gate.

  Backwards-compatible at the protocol surface — purely additive type and schema growth. The `@motebit/encryption` deprecation is private-package signal only; concrete callers (privacy-layer, runtime consolidation cycle) migrate in phase 3.

- 25ba977: Retention phase 4b-3 commit 2 — sign + verify primitives for witness-omission disputes.

  Adds the crypto-side machinery that consumes the protocol-layer types from commit 1.

  `WITNESS_OMISSION_DISPUTE_WINDOW_MS` is the 24h filing window. `verifyWitnessOmissionDispute` enforces it via two fail-closed gates: receiver wall clock vs `cert.issued_at`, and a sanity check that `dispute.filed_at` falls within `[cert.issued_at, cert.issued_at + WINDOW_MS]` so a backdated `filed_at` cannot widen the window via disputant attestation. `cert.issued_at` is the authoritative clock; the disputant's attested timestamp exists for audit, not window-derivation.

  `verifyDeletionCertificate`'s `append_only_horizon` arm now rejects certs where `federation_graph_anchor.leaf_count = 0` carries a `merkle_root` other than the empty-tree value (hex SHA-256 of zero bytes). A malicious issuer cannot mint a self-witnessed cert with arbitrary anchor bytes to dodge inclusion-proof scrutiny.

  `signWitnessOmissionDispute` signs the dispute body under `motebit-jcs-ed25519-b64-v1` (matching the rest of the dispute family). `verifyWitnessOmissionDispute` runs a four-step ladder: (1) window check, (2) cert binding (`cert_signature` and `cert_issuer` match the resolved cert), (3) disputant Ed25519 signature, (4) evidence dispatch by `evidence.kind` — `inclusion_proof` re-runs `verifyMerkleInclusion` against `cert.federation_graph_anchor.merkle_root`, `alternative_peering` dispatches on the artifact's self-described shape (today: federation Heartbeat under `motebit-concat-ed25519-hex-v1`) and verifies its embedded signature plus a ±5min freshness window around `cert.horizon_ts` (mirrors the heartbeat suspension threshold in `services/relay/src/federation.ts`).

  `verifyMerkleInclusion` is now a top-level export — extracted from `credential-anchor.ts` to a shared `merkle.ts` so both the credential-anchor verifier and the witness-omission verifier consume one primitive. Same algorithm (binary tree, odd-leaf promotion, no duplication), same fail-closed contract.

  11 tests cover the locked scope: round-trip of empty-tree self-witnessed certs, round-trip of multi-witness certs, both positive evidence shapes, both negative window paths (wall-clock-expired and backdated `filed_at`), tampered disputant signature, malformed inclusion proof, inclusion-proof against a self-witnessed cert (rejected by design), and an alternative-peering artifact whose embedded signature was forged by an imposter (rejected — signature does not verify against cert issuer pubkey).

  Backwards-compatible. The empty-anchor sanity check rejects certs that were already non-conforming (a `leaf_count=0` with arbitrary `merkle_root` had no legitimate consumer); existing self-witnessed certs without `federation_graph_anchor` are unaffected. Wire-schemas emission lands in commit 3 (`@motebit/wire-schemas`); relay-side endpoint + horizon-advance flow lands in commit 4.

- 9e80887: Retention phase 4b-3 commit 4 — relay-side witness solicitation endpoints + horizon-advance flow.

  Adds three additive primitives to `@motebit/crypto` consumed by `services/relay`'s new horizon-advance machinery:

  `canonicalizeHorizonWitnessRequestBody(body)` — produces canonical signing bytes for the `HorizonWitnessRequestBody` wire shape. Byte-equal to `canonicalizeHorizonCertForWitness` over the corresponding full cert (since the latter strips `witnessed_by[]` + `signature`); exposed as a separate helper so call sites pass the wire-shaped request body directly without synthesizing a full cert.

  `signHorizonWitnessRequestBody(body, privateKey)` — produces a base64url-encoded Ed25519 signature over the canonical bytes. Used by BOTH the issuer (for `WitnessSolicitationRequest.issuer_signature`) AND each peer witness (for `WitnessSolicitationResponse.signature`). Both roles sign byte-equal canonical bytes by design (session-3 sub-decision: issuer-signature payload IS witness-signature payload). The peer's verify-issuer + sign-as-witness paths share canonical-bytes derivation through this primitive — drift-impossible.

  `verifyHorizonWitnessRequestSignature(body, signatureBase64Url, issuerPublicKey)` — peer-side fail-closed gate. Returns `false` on any malformed signature, suite mismatch, or hash failure — never throws. Same contract as `verifyBySuite`.

  Why these land in `@motebit/crypto` rather than inline at the relay: the new wire shape `HorizonWitnessRequestBody` (commit 3) needed canonical-bytes machinery that didn't exist (`canonicalizeHorizonCertForWitness` operated on full certs, not the request body). Per relay rule 1 ("never inline protocol plumbing"), services consume primitives from the package layer. Adding the three primitives here is what the rule mandates, not creep around it.

  Backwards-compatible. All three exports additive; no rename, no break.

  The relay-side consumer (`services/relay/src/horizon.ts` orchestrator + two new federation endpoints + per-store ledger truncate adapters + revocation-events horizon loop replacing the old `cleanupRevocationEvents` informal-TTL purge) ships under `@motebit/relay` (in changeset-ignored list — private package).

- 87e2f17: Promote `verifySkillBundle` to the canonical pure-function full-verify primitive in `@motebit/crypto`. Browser, Node-library, and CLI callers all converge on the same code path once they have `{ envelope, body: Uint8Array, files?: Record<path, Uint8Array> }`.

  **Why this exists.** The `motebit-verify` ship gave Node consumers a universal verifier; the browser side (`motebit.com/skills`'s "verify locally" button) had a hand-rolled copy in `apps/web/src/skill-bundle-verifier.ts` that no external consumer could import. Third-party browsers (agentskills.io, registries, CI pipelines) couldn't run the same check. This ship promotes the primitive to the permissive-floor package so anyone composing `@motebit/crypto` gets the canonical verify with no inline reimplementation.

  **Three-axis verify, one primitive:**

  ```ts
  import { verifySkillBundle } from "@motebit/crypto";

  const result = await verifySkillBundle({
    envelope: parsedEnvelope,
    body: lfNormalizedSkillMdBytes,
    files: { "scripts/run.sh": fileBytes }, // optional
  });

  // result.steps.envelope.{valid, reason}
  // result.steps.body_hash.{valid, expected, actual} | null
  // result.steps.files: per-path {valid, expected, actual, reason}
  // result.valid iff every axis passed AND every declared file was provided
  ```

  **Refactors:**
  - `@motebit/verifier`'s `verifySkillDirectory` now reads SKILL.md / skill-envelope.json / declared files from disk into the bundle shape and delegates to `verifySkillBundle`. Single source of verification semantics; the directory walker is purely an I/O shim. 15/15 directory tests pass unchanged after the refactor.
  - `apps/web` deletes its hand-rolled `skill-bundle-verifier.ts` (164 lines) and the matching test (160 lines). `skills-panel.ts` decodes base64 → bytes → `verifySkillBundle` from `@motebit/encryption` (which re-exports the new primitive). Browser bundle now uses the same primitive as the CLI.

  **Permissive-floor allowlist:** `verifySkillBundle` added to `PERMISSIVE_ALLOWED_FUNCTIONS` in `scripts/check-deps.ts` per the same pattern as the existing skill-sign / skill-verify entries. The function is pure (no I/O, no policy decisions, no accumulated state) — a third-party Apache-2.0 audit pipeline composing `@motebit/crypto` gets the canonical full-verify with no license friction.

  **Single source of truth.** Same `SkillVerifyResult` shape across the CLI's `motebit-verify` JSON output, `@motebit/verifier`'s library API, the browser's local-verify button, and any third-party consumer. Same step semantics, same failure reasons, same JSON-serializable structure for CI pipelines.

  Faithful to `services/relay/CLAUDE.md` rule 6 ("relay is a convenience layer, not a trust root") at the primitive level: any consumer with bundle bytes from any source — relay-served, tarball-extracted, peer-to-peer — verifies the same way. No per-surface forks.

  Tests: 8 crypto-layer cases covering happy path + each tamper mode at the bundle-shape boundary, 15 verifier directory cases unchanged, web app loses its hand-rolled tests in favor of the upstream primitive's coverage. All passing. Coverage stays above thresholds (verifier 99.06% lines / 87.09% branches; crypto/web/encryption builds clean).

- 9b4a296: Add agentskills.io-compatible procedural-knowledge runtime per `spec/skills-v1.md`.

  Skills are user-installable markdown files containing procedural knowledge — when to use a tool, in what order, with what verifications. Open standard from Anthropic adopted across Claude Code, Codex, Cursor, GitHub Copilot. This release layers motebit-namespaced extensions on top of the standard frontmatter, ignored by non-motebit runtimes.

  **`@motebit/protocol`** — adds wire types for the new skill artifacts:

  ```text
  SkillSensitivity            "none" | "personal" | "medical" | "financial" | "secret"
  SkillPlatform               "macos" | "linux" | "windows" | "ios" | "android"
  SkillSignature              { suite, public_key, value }
  SkillHardwareAttestationGate { required?, minimum_score? }
  SkillManifest               full parsed frontmatter
  SkillEnvelope               content-addressed signed wrapper
  SKILL_SENSITIVITY_TIERS, SKILL_AUTO_LOADABLE_TIERS, SKILL_PLATFORMS  frozen const arrays
  ```

  **`@motebit/crypto`** — adds offline-verifiable sign/verify pipeline using the `motebit-jcs-ed25519-b64-v1` suite (sibling to execution receipts, NOT W3C `eddsa-jcs-2022`):

  ```text
  canonicalizeSkillManifestBytes(manifest, body)  -> Uint8Array
  canonicalizeSkillEnvelopeBytes(envelope)        -> Uint8Array
  signSkillManifest / signSkillEnvelope
  verifySkillManifest / verifySkillEnvelope (+ Detailed variants)
  decodeSkillSignaturePublicKey(sig)              -> Uint8Array
  SKILL_SIGNATURE_SUITE                           const
  ```

  **`motebit`** (CLI) — adds the user-facing surface:

  ```text
  motebit skills install <directory>
  motebit skills list
  motebit skills enable | disable <name>
  motebit skills trust | untrust <name>
  motebit skills verify <name>
  motebit skills remove <name>
  /skills                       (REPL slash — list with provenance badges)
  /skill <name>                 (REPL slash — show full details)
  ```

  Install is permissive (filesystem record, sibling to `mcp_trusted_servers` add); auto-load is provenance-gated (the act layer). The selector filters by enabled+trusted+platform+sensitivity+hardware-attestation before BM25 ranking on description. Manual trust grants emit signed audit events to `~/.motebit/skills/audit.log` without manufacturing cryptographic provenance.

  Two new drift gates land alongside: `check-skill-corpus` (every committed reference skill verifies offline against its committed signature) and `check-skill-cli-coverage` (every public `SkillRegistry` method has a `motebit skills <verb>` dispatch arm).

  Phase 1 ships frontmatter + envelope + signature scheme + sensitivity tiers + trust gate + the eight subcommands + REPL slashes + drift gates + one signed dogfood reference (`skills/git-commit-motebit-style/`). Phase 2: `SkillSelector` wired into the runtime context-injection path, plus `scripts/` quarantine + per-script approval. Phase 3: signed `SkillLoadReceipt` in `execution-ledger-v1`. Phase 4: sibling-surface skill browsers + curated registry.

### Patch Changes

- 355b719: Coverage fix — add 20 tests covering previously-untested branches in `verifyDeletionCertificate`, `verifyRetentionManifest`, the three phase-4b-3 horizon-witness-request-body primitives (`canonicalizeHorizonWitnessRequestBody` / `signHorizonWitnessRequestBody` / `verifyHorizonWitnessRequestSignature`), and `verifyAlternativePeeringArtifact`. Plus `/* c8 ignore */` annotations on two structurally-dead-code defensive catches around `hexToBytes` / `parseInt`-based hex decode (these don't throw on invalid input — `parseInt("zz", 16)` silently returns NaN — so the catches are unreachable today; kept for forward-compat against future hex-decode primitives that might throw).

  Coverage now passes all four thresholds: lines 90.22%, statements 90.22%, functions 96.81%, branches 86.23% (vs required 89/89/91/86).

  Surfaced when CI failed on commit `8503e23a` with branch coverage 85.06% — the phase-4b-3 arc added enough new lines (`witness-omission-dispute.ts`, `merkle.ts`, three new horizon primitives) that previously-untested code in `verifyRetentionManifest` (untested in crypto's own suite, only via services/relay) tipped the percentage below threshold.

  No behavior change. All additions are tests + ignore comments.

  Per `feedback_coverage_thresholds` — never lower coverage thresholds, write tests to meet them.

- 08592c0: Internal lint cleanup. Two error-path template literals in `verifyRetentionManifest` and `verifyWitnessOmissionDispute` were flagged by `@typescript-eslint/restrict-template-expressions` after the phase 4b-3 API surface additions tightened TypeScript's narrowing at the call sites — the spec/suite field narrows to `never` after the equality check fails, making the template literal stringification ambiguous. Wrapped both with explicit `String(...)` to satisfy the lint rule.

  No behavior change. Template literals already perform `String()` coercion at runtime; the explicit wrap is a typing-clarity fix, not a semantics change.

- 74042b2: Retention policy phase 3 — memory registers under `mutable_pruning`, tombstone→erase, signed deletion certs at the call site.

  `@motebit/sdk`: `MemoryStorageAdapter` gains a required `eraseNode(nodeId)` method. Implementations physically remove the node row and every edge that references it; after `eraseNode(id)` resolves, `getNode(id)` returns `null` and `getEdges(id)` returns `[]`. The existing `tombstoneNode` method stays for soft-delete lifecycle paths (decay-pass / notability-pass) that intentionally do not issue a deletion cert. Required-not-optional addition because phase 3 ties the cert format's "bytes are unrecoverable" claim (decision 7) to the storage operation; admitting an adapter without `eraseNode` would silently weaken every cert it produces.

  `@motebit/crypto`: the `self_enforcement` reason in `verifyDeletionCertificate`'s reason × signer × mode table is admitted in every deployment mode (sovereign / mediated / enterprise). The earlier sovereign-only restriction was over-tight — the subject's own runtime drives policy whether an operator exists or not, and only operator-driven enforcement is `retention_enforcement`. The doctrine table at `docs/doctrine/retention-policy.md` §"Decision 5" matches.

  Both changes are caught by typecheck; downstream package implementations of `MemoryStorageAdapter` (browser-persistence, persistence/SQLite, desktop's tauri-storage, mobile's expo-sqlite, runtime's InMemoryMemoryStorage) all carry the new method.

- 44d25cd: Retention policy phase 4a + 4b-1 + 4b-2 — event-log horizon advance (per-motebit + operator-wide), signed `append_only_horizon` cert wiring, four production storage adapters implement `truncateBeforeHorizon`, and phase 3 regression fix.

  `@motebit/protocol`: `EventStoreAdapter` gains an optional `truncateBeforeHorizon(motebitId, horizonTs)` method — whole-prefix retention truncation for `append_only_horizon`-shaped stores per `docs/doctrine/retention-policy.md` §"Decision 4". Distinct from the existing `compact` (state-snapshot, version-clock-keyed); `truncateBeforeHorizon` is the storage operation behind a horizon deletion certificate. Optional in phase 4a (local-only horizon advance ships first); phase 4b tightens to required when federation co-witness lands.

  `@motebit/event-log`: new `EventStore.advanceHorizon(storeId, horizonTs, signer, options?)` — signs the cert via `signHorizonCertAsIssuer` first, then truncates. Order is load-bearing (sign-then-truncate) so no window exists where entries are gone but no cert attests it. Both subject kinds supported: per-motebit (signed by motebit identity key, truncates that motebit's slice) and operator-wide (signed by operator key, takes `motebitIdsForOperator: readonly string[]` and truncates each). Empty motebit set is permitted for no-tenant relays — the cert is still signed and represents the operator's commitment. Witness array stays empty until phase 4b-3 ships the federation co-witness solicitation; `witness_required` is derived as `false` for no-peer deployments per decision 9, which satisfies the verifier today.

  Adapter tightening — every production `EventStoreAdapter` that physically owns bytes now implements `truncateBeforeHorizon`: `@motebit/persistence` (better-sqlite3), `@motebit/browser-persistence` (IndexedDB cursor scan), `apps/desktop/src/tauri-storage.ts` (Tauri SQL plugin), `apps/mobile/src/adapters/expo-sqlite.ts` (expo-sqlite). Sync-engine adapters (ws/http/encrypted) remain proxy-only and don't implement local truncation. The interface stays optional so non-storage adapters can compose without false implementation; `EventStore.advanceHorizon` throws if the bound adapter doesn't implement it.

  Phase 3 regression fix: the consolidation cycle's retention-enforcement path now passes `self_enforcement` (subject's runtime drives policy, signed by motebit identity key) rather than `retention_enforcement` (which requires operator signature per decision 5's reason × signer table). Latent issue — no production consumer was running `verifyDeletionCertificate` against these certs yet, but the cert format was structurally invalid until this fix. Locked by the round-trip test in `@motebit/privacy-layer`. The doctrine table is updated to reflect that `self_enforcement` is admitted in every deployment mode, not sovereign-only.

  Two storage-side cleanups landed alongside: `apps/desktop/src/memory-commands.ts`'s `deleteMemory` UI command now passes `user_request` (was passing the motebit id as the reason string, which normalized silently to `user_request` after phase 3 but obscured the intent). The `MemoryGraph.deleteMemory (tombstoning)` test was renamed and rewritten as `MemoryGraph.deleteMemory (erase)` to match decision 7's storage semantics.

## 1.1.0

### Minor Changes

- a428cf9: Ship `@motebit/crypto-android-keystore` — the canonical Apache-2.0 verifier for Android Hardware-Backed Keystore Attestation. Sibling of `crypto-appattest` / `crypto-tpm` / `crypto-webauthn` in the permissive-floor crypto-leaf set; replaces `crypto-play-integrity` as the sovereign-verifiable Android primitive.

  ## Why

  Hardware attestation has three architectural categories — see `docs/doctrine/hardware-attestation.md` § "Three architectural categories". `crypto-play-integrity` was scaffolded as a sovereign-verifiable leaf, but Google's Play Integrity API is per-app-key / network-mediated by deliberate design — verification cannot satisfy motebit's invariant of public-anchor third-party verifiability. Android Hardware-Backed Keystore Attestation IS the architecturally-correct Android primitive: device chains terminate at Google's published Hardware Attestation roots, exactly the FIDO/Apple-App-Attest pattern.

  Time-sensitive: Google rotated the attestation root family between Feb 1 and Apr 10, 2026. The legacy RSA-4096 root stays valid for factory-provisioned devices; new RKP-provisioned devices switched exclusively to ECDSA P-384 after 2026-04-10. Verifiers shipping today MUST pin both — `crypto-android-keystore` does.

  ## What shipped

  ```text
  @motebit/crypto-android-keystore@1.0.0  (initial release)
    src/google-roots.ts            both Google roots pinned with SHA-256 fingerprints + source attribution
    src/asn1.ts                    hand-rolled DER walker for the AOSP KeyDescription extension
    src/verify.ts                  X.509 chain validation + KeyDescription constraint enforcement
    src/index.ts                   androidKeystoreVerifier(...) factory + public types
    src/__tests__/google-roots.test.ts   trust-anchor attestation (parse, fingerprint, validity)
    src/__tests__/verify.test.ts         25 tests covering happy path + every rejection branch
  ```

  Verification: 28/28 tests pass; coverage 86.01% statements / 74.41% branches / 100% functions / 86.01% lines (thresholds 85/70/100/85); typecheck + lint + build clean; `check-deps`, `check-claude-md`, `check-hardware-attestation-primitives` all pass.

  ## Protocol surface threading
  - `@motebit/protocol` — adds `"android_keystore"` to `HardwareAttestationClaim.platform` union.
  - `@motebit/wire-schemas` — adds to the zod enum + regenerates committed JSON schemas.
  - `@motebit/crypto` — adds `androidKeystore` slot to `HardwareAttestationVerifiers` interface + dispatcher case.
  - `@motebit/semiring` — adds `android_keystore` to the hardware-platform scoring case (same `1.0` floor as siblings).

  All additive; no breaking changes. Consumers that don't emit or accept the new platform are unaffected.

  ## Real-fixture coverage

  Synthetic chain coverage exercises every verifier branch via in-process fabricated certs with the AOSP KeyDescription extension. A real-device fixture (matching the WebAuthn moat-claim pass) ships in a follow-up — privacy review needed because Android Keystore chains carry `verifiedBootKey` and `attestationApplicationId` data that may be device-identifying.

- 26f38c4: `issueTrustCredential` now accepts an optional `hardware_attestation` field on its `trustRecord` parameter, and `TrustCredentialSubject` carries the optional `hardware_attestation?: HardwareAttestationClaim` field.

  ## Why

  Phase 1 of the hardware-attestation peer flow needs the issuing peer (delegator that consumed the worker's signed receipt) to fold a verified `HardwareAttestationClaim` about the worker into the peer-issued `AgentTrustCredential` it stamps. The cascade-mint primitives have shipped on all five surfaces since 2026-04-19, but the credentials they produce have been inert because `/credentials/submit` rejects self-issued credentials by spec §23. The peer flow lifts the verified claim into a credential the relay accepts (issuer ≠ subject) and the routing aggregator scores via `aggregateHardwareAttestation`.

  ## What shipped
  - `TrustCredentialSubject` (in `packages/crypto/src/credentials.ts`) gains an optional `hardware_attestation?: HardwareAttestationClaim` field, mirroring the spec/protocol-side definition. Mirror of the same field on `@motebit/protocol`'s `TrustCredentialSubject` (no new wire format).
  - `issueTrustCredential` accepts an optional `hardware_attestation` on its `trustRecord` parameter and embeds it in the issued credential's subject when present.
  - New exported type `HardwareAttestationClaim` (mirror of `@motebit/protocol`'s same-named type, kept local to preserve permissive-floor zero-internal-deps purity).

  Additive, optional, backward-compatible. Consumers passing the existing `trustRecord` shape get unchanged behavior. The change is `minor` per semver.

- 8405782: Add `mintSecureEnclaveReceiptForTest` test helper.

  ## Why

  Phase 2 of the hardware-attestation peer flow adds end-to-end coverage for the `secure_enclave` platform — proving the same protocol loop the Phase 1 software-sentinel test exercises also works with a real (verified) hardware claim. The existing test helpers (`canonicalSecureEnclaveBodyForTest`, `encodeSecureEnclaveReceiptForTest`) require the caller to supply a P-256 keypair and run ECDSA-SHA256 signing themselves — meaning every cross-workspace test that exercises the SE path has to pull `@noble/curves` into its own dep tree.

  `mintSecureEnclaveReceiptForTest` packages the keypair-generate + sign + encode steps into one call. The helper lives behind a lazy import of `@noble/curves/p256` so it's not pulled into the production verifier's import graph.

  ## What shipped
  - New exported test helper `mintSecureEnclaveReceiptForTest({motebit_id, device_id, identity_public_key, attested_at}) => Promise<{claim, sePublicKeyHex}>` produces a `HardwareAttestationClaim` with `platform: "secure_enclave"` whose `attestation_receipt` verifies via `verifyHardwareAttestationClaim` without injected verifiers.
  - Production callers MUST still mint receipts via the Rust Secure Enclave bridge — the function name carries `ForTest` for that reason.

  Additive; consumers that don't reach for the helper are unaffected. Marked `minor` per semver.

### Patch Changes

- 9923185: Rename `DEFAULT_TRUST_THRESHOLDS` → `REFERENCE_TRUST_THRESHOLDS` (additive + deprecation, no behavior change).

  ## Why

  `DEFAULT_TRUST_THRESHOLDS` is exported from `@motebit/protocol` — the permissive-floor layer whose rule (see `packages/protocol/CLAUDE.md` rule 1) is "types, enums, constants, deterministic math." The values (`promoteToVerified_minTasks: 5`, `demote_belowRate: 0.5`, etc.) are constants, so they technically fit, but the **name** claimed more protocol authority than they carry:
  - The semiring algebra above (`trustAdd`, `trustMultiply`, `TRUST_LEVEL_SCORES`, `TRUST_ZERO`, `TRUST_ONE`) IS interop law — two motebit implementations MUST compute trust the same way to exchange scores across federation boundaries.
  - The transition thresholds (when to promote an agent, when to demote) are **motebit product tuning** — a federated implementation can choose stricter or looser values and still interoperate. The scores are compared; the policy that derives them is not.

  The `DEFAULT_` prefix read as "THE value every motebit implementation uses." `REFERENCE_` correctly signals "motebit's reference default; implementers MAY choose their own."

  ## What shipped
  - New export: `REFERENCE_TRUST_THRESHOLDS` from `@motebit/protocol` (identical values, clearer name)
  - Deprecation: `DEFAULT_TRUST_THRESHOLDS` marked `@deprecated since 1.0.1, removed in 2.0.0` with pointer to the new name and the reason above
  - Internal consumers (`@motebit/semiring`, `@motebit/market`, reference tests) migrated to the new name
  - Parity test in `packages/protocol/src/__tests__/trust-algebra.test.ts` asserts `DEFAULT_TRUST_THRESHOLDS === REFERENCE_TRUST_THRESHOLDS` until the 2.0.0 removal, preventing silent divergence during the deprecation window

  ## Impact

  Zero runtime change. Third-party consumers pinned to `@motebit/protocol@1.x` keep working — the old export is re-exported as an alias. Consumers should migrate to `REFERENCE_TRUST_THRESHOLDS` at their convenience before 2.0.0. The `check-deprecation-discipline` gate (drift-defenses #39) tracks the sunset.

- 9858c14: Sibling-boundary audit cleanup after the Android Keystore + Play Integrity deprecation pass. Per `feedback_engineering_patterns`'s rule: when you fix one boundary, audit all siblings in the same pass.

  ## What this catches

  Six pieces of drift that the previous five commits left behind, all surfaced by a focused audit:
  1. **`@motebit/crypto`** — `credentials.ts` had a parallel mirror of the `HardwareAttestationClaim.platform` union (permissive-floor crypto can't import from protocol, so it carries its own copy). The mirror was missing `"android_keystore"`. Fixed.
  2. **`@motebit/crypto`** — `__tests__/hardware-attestation.test.ts` had parity coverage for "verifier not wired" and "delegates to injected verifier" cases for `tpm` / `play_integrity` / `device_check` / `webauthn` but NOT `android_keystore`. Two new test cases added.
  3. **`@motebit/crypto-appattest`** — the `apple-root.ts` source comment claimed the Apple App Attest Root CA's SHA-256 fingerprint was `bf eb 88 ce…` but the actual fingerprint of the committed PEM is `1c b9 82 3b…`. The bytes were correct (verified against Apple's published cert); the inline-comment fingerprint was wrong from the original commit. The audit-anchor purpose of the fingerprint comment is undermined when it doesn't match the bytes — a third-party auditor following the file's own physics would compute the actual fingerprint, see the mismatch, and not know which is canonical. Fixed.
  4. **`@motebit/crypto-appattest`** — missing `__tests__/apple-root.test.ts` parity test. `crypto-tpm` (`tpm-roots.test.ts`) and `crypto-android-keystore` (`google-roots.test.ts`) both have a trust-anchor attestation test that asserts parse + fingerprint + validity + self-signed + CA constraints. App Attest had no equivalent — which is why the wrong-fingerprint drift survived. Added now; closes the parity gap and would have caught #3 at commit time.
  5. **`@motebit/verify`** — the canonical aggregator was not wiring `crypto-android-keystore`. `package.json` deps + tsconfig refs + `adapters.ts` `buildHardwareVerifiers` factory + `index.ts` doc comment all updated. The Play Integrity arm stays wired during its 1.x deprecation cycle for backward compat with already-minted credentials (and is removed at `crypto-play-integrity@2.0.0`). Aggregator now bundles every canonical leaf cleanly. New optional `androidKeystoreExpectedAttestationApplicationId` config field — the operator pins the package binding at deploy time.
  6. **Doctrine + README + LICENSING + spec drift** — multiple committed artifacts described "the four Apache-2.0 platform leaves" or listed `crypto-{appattest,play-integrity,tpm,webauthn}` enumerated, missing `crypto-android-keystore` and not reflecting the play-integrity deprecation. Updated:
     - `README.md` — package table + permissive-floor list
     - `LICENSING.md` — boundary-test table + permissive-floor description + patent-grant rationale
     - `docs/doctrine/protocol-model.md` — three-layer model package list
     - `docs/doctrine/the-stack-one-layer-up.md` — primitive-mapping table
     - `spec/identity-v1.md` — peer-flow verifier-adapter list
     - `packages/verify/CLAUDE.md` + `README.md` — header description, package-lineage table, hardware-attestation channel table
     - `packages/github-action/README.md` — verify-CLI bundle description
     - `packages/self-knowledge/src/corpus-data.ts` — auto-regenerated from updated source docs via `pnpm build-self-knowledge`

  ## Why this matters

  The motebit-canonical doctrine is the answer-engine corpus, the npm descriptions, the doctrine docs, the spec — every committed artifact a third party encounters. When one boundary changes (a new platform shipped, an old one deprecated, a fingerprint corrected), every sibling artifact has to update OR the protocol-first sniff test fails and motebit-as-published lies about its own state. The wrong fingerprint in `apple-root.ts` had been there for months, undetected, because no parity test existed to catch it. The five-package crypto-leaf set had been "four leaves" in committed prose for two days while the code already had five.

  Bump levels:
  - `@motebit/crypto` patch — internal mirror union update + additive test cases. No public-API change.
  - `@motebit/crypto-appattest` patch — comment-only correction + new test file. No public-API change. The fingerprint _value_ in the comment was wrong, the fingerprint-as-bytes (the PEM) was always right.
  - `@motebit/verify` minor — additive `androidKeystoreExpectedAttestationApplicationId` config field, additive `androidKeystore` arm in the bundled verifiers, new dep on `@motebit/crypto-android-keystore`. Existing callers unaffected.
  - `@motebit/mobile` patch — no behavioral change here; the mint-pivot work that's actually shipped on this surface lives in the previous commit (`07efa3a3`). Bumping to keep `package.json` versions monotonic across the audit's scope.

## 1.0.0

### Major Changes

- 009f56e: Add cryptosuite discriminator to every signed wire-format artifact.

  `@motebit/protocol` now exports `SuiteId`, `SuiteEntry`, `SuiteStatus`,
  `SuiteAlgorithm`, `SuiteCanonicalization`, `SuiteSignatureEncoding`,
  `SuitePublicKeyEncoding`, `SUITE_REGISTRY`, `ALL_SUITE_IDS`, `isSuiteId`,
  `getSuiteEntry`. Every signed artifact type gains a required `suite:
SuiteId` field alongside `signature`. Four Ed25519 suites enumerated
  (`motebit-jcs-ed25519-b64-v1`, `motebit-jcs-ed25519-hex-v1`,
  `motebit-jwt-ed25519-v1`, `motebit-concat-ed25519-hex-v1`) plus the
  existing W3C `eddsa-jcs-2022` for Verifiable Credentials.

  Verifiers reject missing or unknown `suite` values fail-closed. No
  legacy compatibility path. Signers emit `suite` on every new artifact.

  Identity file signature format changed:
  - Old: `<!-- motebit:sig:Ed25519:{hex} -->`
  - New: `<!-- motebit:sig:motebit-jcs-ed25519-hex-v1:{hex} -->`

  The `identity.algorithm` frontmatter field is deprecated (ignored with
  a warning when present; no longer emitted on export).

  Post-quantum migration becomes a new `SuiteId` entry + dispatch arm in
  `@motebit/crypto/suite-dispatch.ts`, not a wire-format change.

  ## Migration

  This release is breaking for every consumer that constructs, signs, or verifies a motebit signed artifact. The change is mechanical — add one field on construction, pass one argument on sign, re-sign identity files once — but there is no legacy acceptance path, so every caller must update in lockstep. Verifiers reject unsuited or unknown-suite artifacts fail-closed. Migration steps follow, grouped by the consumer surface.

  ### For consumers of `@motebit/protocol` types

  Every signed-artifact type now has a required `suite: SuiteId` field.
  Anywhere you construct one (tests, mocks, fixtures), add the correct
  suite value for that artifact class — see `SUITE_REGISTRY`'s
  `description` field for the per-artifact assignment, or consult
  `spec/<artifact>-v1.md §N.N` for the binding wire format.

  ```ts
  // Before
  const receipt: ExecutionReceipt = {
    task_id, motebit_id, ...,
    signature: sigHex,
  };

  // After
  import type { SuiteId } from "@motebit/protocol";
  const receipt: ExecutionReceipt = {
    task_id, motebit_id, ...,
    suite: "motebit-jcs-ed25519-b64-v1" satisfies SuiteId,
    signature: sigHex,
  };
  ```

  ### For consumers of `@motebit/crypto` sign/verify helpers

  Sign helpers that previously accepted just keys now require a `suite`
  parameter constrained to the suites valid for the artifact class:

  ```ts
  // Before
  const receipt = await signExecutionReceipt(body, privateKey);

  // After
  const receipt = await signExecutionReceipt(body, privateKey, {
    suite: "motebit-jcs-ed25519-b64-v1",
  });
  ```

  Verify helpers route through the internal `verifyBySuite` dispatcher;
  direct calls are unchanged at the boundary, but behavior now rejects
  artifacts without a `suite` field (legacy-no-suite path is deleted).

  ### For consumers of `motebit.md` identity files

  Identity files signed before this release will fail to parse. Re-sign
  by running `motebit export --regenerate` (or the CLI equivalent) after
  upgrading. The `identity.algorithm` YAML field is ignored on new
  parses and no longer emitted on export.

  ### For consumers of `DelegationToken` (`@motebit/crypto`)

  `DelegationToken` carries two breaking changes beyond the suite addition.
  Public keys are now **hex-encoded** (64 chars, lowercase) instead of
  base64url — consistent with every other Ed25519-key-carrying motebit
  artifact. And `signDelegation` takes `Omit<DelegationToken, "signature"
| "suite">` (the signer stamps the suite).

  ```ts
  // Before
  const token = await signDelegation(
    {
      delegator_id,
      delegator_public_key: toBase64Url(kp.publicKey),
      delegate_id,
      delegate_public_key: toBase64Url(otherKp.publicKey),
      scope,
      issued_at,
      expires_at,
    },
    kp.privateKey,
  );

  // After
  const token = await signDelegation(
    {
      delegator_id,
      delegator_public_key: bytesToHex(kp.publicKey),
      delegate_id,
      delegate_public_key: bytesToHex(otherKp.publicKey),
      scope,
      issued_at,
      expires_at,
    },
    kp.privateKey,
  );
  // token.suite is stamped as "motebit-jcs-ed25519-b64-v1"
  ```

  Verifiers reject tokens without `suite` (or with any value other than
  `"motebit-jcs-ed25519-b64-v1"`) fail-closed, and decode `delegator_public_key`
  from hex. Base64url-encoded tokens issued before this release do not
  verify — pre-launch, no migration tool is provided; re-issue tokens
  after upgrading.

  ### Running the new drift gates locally

  `pnpm run check` now runs ten drift gates (previously eight). Two new
  gates — `check-suite-declared` and `check-suite-dispatch` — enforce
  that every signed Wire-format spec section names a `suite` field and
  that every verifier in `@motebit/crypto` dispatches via the shared
  `verifyBySuite` function (no direct primitive calls).

- 2d8b91a: **Permissive floor flipped from MIT to Apache-2.0. Every contributor's work on the floor now carries an explicit, irrevocable patent grant and a patent-litigation-termination clause.**

  The `@motebit/protocol`, `@motebit/sdk`, `@motebit/crypto`, `@motebit/verifier`, `create-motebit`, the four `@motebit/crypto-*` hardware-attestation platform leaves (Apple App Attest, Google Play Integrity, TPM 2.0, WebAuthn), and the `motebit-verify` GitHub Action — the permissive-floor packages — have moved from MIT to Apache-2.0 in a coordinated release. The `spec/` tree carries Apache-2.0 too; every committed JSON Schema artifact under `spec/schemas/*.json` carries `"$comment": "SPDX-License-Identifier: Apache-2.0"` as its first field.

  ## Why
  1. **Patent clarity across the floor.** The floor now includes four verifiers operating against vendor attestation chains in heavy patent territory — Apple, Google, Microsoft, Infineon, Nuvoton, STMicroelectronics, Intel, Yubico, the FIDO Alliance. The VC/DID space the protocol builds on also carries patent filings. Apache-2.0 §3 grants every contributor's patent license irrevocably; §4.2 terminates the license of anyone who litigates patent claims against the Work. MIT is silent on patents.
  2. **Convergence.** The BSL runtime converts to Apache-2.0 at the Change Date (four years after each version's first public release). With the floor at MIT, the end state was MIT floor + Apache-2.0 runtime — two licenses forever. With the floor at Apache-2.0, the end state is one license: one posture, one patent grant, one procurement decision. Motebit's meta-principle is "never let spec and code diverge"; a built-in two-license end state is exactly the drift the rest of the codebase is designed to prevent.
  3. **Enterprise and standards-track posture.** Identity infrastructure that serious operators bet on ships Apache-2.0: Kubernetes, Kafka, Envoy, Istio, OpenTelemetry, SPIFFE, Keycloak. The IETF and W3C working groups that may eventually carry motebit specs also ship reference implementations under Apache-2.0. The license is part of the signal that motebit is protocol infrastructure, not an npm utility library.

  ## What changed at npm
  - `@motebit/protocol` `license` field: `"MIT"` → `"Apache-2.0"`.
  - `@motebit/sdk` `license` field: `"MIT"` → `"Apache-2.0"`.
  - `@motebit/crypto` `license` field: `"MIT"` → `"Apache-2.0"`.
  - `@motebit/verifier` `license` field: `"MIT"` → `"Apache-2.0"`.
  - `create-motebit` `license` field: `"MIT"` → `"Apache-2.0"`.
  - Each package's `LICENSE` file is replaced with the canonical Apache-2.0 text plus the existing trademark-reservation paragraph.
  - The `@motebit/crypto-appattest`, `@motebit/crypto-play-integrity`, `@motebit/crypto-tpm`, `@motebit/crypto-webauthn` leaves (currently private, bundled into `@motebit/verify`) also flip to Apache-2.0 at the source level.
  - A new `NOTICE` file at the repository root names the project, copyright holder, and trademark reservation per Apache §4.
  - The orphaned root `LICENSE-MIT` file is removed; the protocol badge and doctrine now point at `LICENSING.md` and the per-package `LICENSE` files.
  - `spec/` LICENSE is rewritten to Apache-2.0; the 52 committed JSON Schema artifacts under `spec/schemas/*.json` carry the `Apache-2.0` SPDX stamp.

  ## Migration

  For downstream consumers of the floor packages: **no code change required**. Apache-2.0 is strictly broader than MIT — everything permitted under MIT remains permitted under Apache-2.0. The `license` field in the npm manifest changes value, the installed `LICENSE` text changes shape, and the published `NOTICE` file appears, but nothing about importing or calling these packages changes.

  ```diff
    // Before — consumer's package.json
    "dependencies": {
  -   "@motebit/protocol": "^0.8.0"   // MIT
  +   "@motebit/protocol": "^1.0.0"   // Apache-2.0
    }
  ```

  ```ts
  // Before and after — no code change; same imports, same behavior
  import type { ExecutionReceipt } from "@motebit/protocol";
  import { verify, signExecutionReceipt } from "@motebit/crypto";
  ```

  For downstream contributors: the contributions you submit to the permissive floor now carry an explicit Apache §3 patent grant and are covered by the §4.2 litigation-termination clause. Inbound = outbound: what you grant to the project is what the project grants to users. The signed CLA (`CLA.md`) is updated in the same commit to reflect the new license instance. No re-signing is required for contributors who have already signed; the inbound-equals-outbound principle does the right thing automatically.

  For operators: the root `LICENSE` BSL text is unchanged. The embedded "Apache-2.0-Licensed Components" section lists the ten permissive-floor packages and `spec/`. A new `NOTICE` file at the repo root carries the Apache §4 attribution. The orphan `LICENSE-MIT` file at the repo root is removed.

  ## Backwards compatibility

  Apache-2.0 is broader than MIT — everything permitted under MIT remains permitted under Apache-2.0. Existing consumers of the floor packages do not need to change anything to continue use. The new additions are the patent grant (you, as a contributor, pass one) and the termination clause (you, as a contributor, lose your license if you sue over patents).

  ## Naming

  Identifier-level code (`PERMISSIVE_PACKAGES`, `PERMISSIVE_IMPORT_ALLOWED`, `PERMISSIVE_ALLOWED_FUNCTIONS`, the `check-spec-permissive-boundary` CI gate, the `permissive-client-only-e2e.test.ts` adversarial test) uses the architectural role name — "permissive floor" — not the specific license instance. Same pattern the codebase already uses for cryptosuite agility (one `SuiteId` registry; specific instances like `motebit-jcs-ed25519-b64-v1` are replaceable). Doctrine prose names `Apache-2.0` concretely where instance-level precision matters.

- e17bf47: Publish the four hardware-attestation platform verifier leaves as first-class
  Apache-2.0 packages, joining the fixed-group release at 1.0.0.

  Stop-ship finding from the 1.0 pre-publish audit: `@motebit/verify@1.0.0`
  declared runtime dependencies on four `@motebit/crypto-*` adapters marked
  `"private": true`, which would have caused `npm install @motebit/verify` to
  404 on the adapters. The root `LICENSE`, `README.md`, `LICENSING.md`, and the
  hardware-attestation doctrine all claim these adapters as public Apache-2.0
  permissive-floor packages — the `"private": true` markers were doctrine drift
  left behind from scaffolding.

  This changeset closes the drift by publishing the adapters and wiring them
  into the fixed group so they bump in lockstep with the rest of the protocol
  surface:
  - `@motebit/crypto-appattest` — Apple App Attest chain verifier (pinned
    Apple root)
  - `@motebit/crypto-play-integrity` — Google Play Integrity JWT verifier
    (pinned Google JWKS; structurally complete, fail-closed by default pending
    operator key wiring)
  - `@motebit/crypto-tpm` — TPM 2.0 Endorsement-Key chain verifier (pinned
    vendor roots)
  - `@motebit/crypto-webauthn` — WebAuthn packed-attestation verifier (pinned
    FIDO roots)

  Each carries the standard permissive-floor manifest (description, `exports`,
  `files`, `sideEffects: false`, `NOTICE`, keywords, homepage/repository/bugs,
  `publishConfig: public`, `lint:pack` with `publint` + `attw`, focused README
  showing how to wire the verifier into `@motebit/crypto`'s
  `HardwareAttestationVerifiers` dispatcher).

  Also in this changeset:
  - `engines.node` aligned to `>=20` across `@motebit/protocol`, `@motebit/sdk`,
    and `@motebit/crypto` — matches the rest of the fixed group and removes
    downstream consumer confusion (a `@motebit/verify` consumer on Node 18
    previously got inconsistent engines-check signals between libraries).
  - `NOTICE` added to `motebit` (the bundled CLI's tarball, required by Apache
    §4(d) because the bundle inlines Apache-licensed code from the permissive
    floor).

  No code changes — all four adapter implementations and public APIs are
  unchanged. The flip is manifest + metadata + README + fixed-group wiring.

  ## Migration

  **For `@motebit/verify` consumers:** no action required. `npm install -g @motebit/verify@1.0.0` now correctly pulls the four platform adapter packages from npm instead of failing on unpublished `workspace:*` refs. Before this changeset, `npm install @motebit/verify@1.0.0` would have 404'd on `@motebit/crypto-appattest@1.0.0` et al.

  **For direct library consumers (new capability):** the four platform adapters can now be imported independently when a third party wants only one platform's verifier without pulling the full CLI. Wiring into `@motebit/crypto`'s dispatcher:

  ```ts
  // Before (1.0.0-rc and earlier — adapters not installable from npm):
  // only possible via @motebit/verify's bundled verifyFile():
  import { verifyFile } from "@motebit/verifier";
  import { buildHardwareVerifiers } from "@motebit/verify";
  const result = await verifyFile("cred.json", {
    hardwareAttestation: buildHardwareVerifiers(),
  });

  // After (1.0.0 — fine-grained composition):
  import { verify } from "@motebit/crypto";
  import { deviceCheckVerifier } from "@motebit/crypto-appattest";
  import { webauthnVerifier } from "@motebit/crypto-webauthn";

  const result = await verify(credential, {
    hardwareAttestation: {
      deviceCheck: deviceCheckVerifier({ expectedBundleId: "com.example.app" }),
      webauthn: webauthnVerifier({ expectedRpId: "example.com" }),
      // tpm / playIntegrity omitted — verifier returns `adapter-not-configured` for those platforms
    },
  });
  ```

  **For Node 18 consumers of `@motebit/protocol`, `@motebit/sdk`, or `@motebit/crypto`:** the `engines.node` field now declares `>=20` across the entire fixed group (previously drifted: protocol/sdk/crypto said `>=18`, other packages said `>=20`). npm does not hard-enforce `engines` by default, so installs continue to succeed — but teams running strict-engine linters should upgrade to Node 20 LTS. Node 18 entered maintenance-only status April 2025.

  **For third-party protocol implementers:** no wire-format changes. The four platform attestation wire formats (`AppAttestCbor`, Play Integrity JWT, `TPMS_ATTEST`, WebAuthn packed attestation) are unchanged — this changeset only publishes the reference TypeScript verifiers for each.

- 58c6d99: **@motebit/verify resurrected as the canonical CLI, three-package lineage locked in.**

  The entire published protocol surface bumps to 1.0.0 in a coordinated release. What changes at npm:
  - **`@motebit/verify@1.0.0`** — fresh lineage superseding the deprecated `0.7.0` zero-dep library. Ships the `motebit-verify` CLI binary with every hardware-attestation platform bundled (Apple App Attest, Google Play Integrity, TPM 2.0, WebAuthn) and motebit-canonical defaults pre-wired (bundle IDs, RP ID, integrity floor). Network-free, self-attesting. License: Apache-2.0 — the aggregator encodes no motebit-proprietary judgment (defaults are overridable flags, not trust scoring or economics), so it sits on the permissive floor alongside the underlying leaves. Runs `npm install -g @motebit/verify` to get the tool, no license friction in CI pipelines or enterprise audit tooling.
  - **`@motebit/verifier@1.0.0`** — library-only. The `motebit-verify` CLI that used to live here has moved to `@motebit/verify` (above). This package now ships only the Apache-2.0 helpers (`verifyFile`, `verifyArtifact`, `formatHuman`, `VerifyFileOptions` with the optional `hardwareAttestation` injection point). Third parties writing Apache-2.0-only TypeScript verifiers compose this with `@motebit/crypto` — and optionally any subset of the four Apache-2.0 `@motebit/crypto-*` platform leaves — without pulling BSL code.
  - **`@motebit/crypto@1.0.0`** — role unchanged; version bump marks 1.0 maturity of the primitive substrate. Apache-2.0 (upgraded from MIT in the same release; the floor flip gives every contributor's work an explicit patent grant and litigation-termination clause), zero monorepo deps.
  - **`@motebit/protocol@1.0.0`** — wire types + algebra. Apache-2.0 permissive floor. 1.0 signals the protocol surface is stable enough to implement against.
  - **`@motebit/sdk@1.0.0`** — stable developer-contract surface. 1.0 locks the provider-resolver / preset / config vocabulary for integrators.
  - **`create-motebit@1.0.0`** — scaffolder bumps to match.
  - **`motebit@1.0.0`** — operator console CLI bumps to match.

  The three-package lineage for verification tooling follows the pattern that survives decades — git / libgit2, cargo / tokio, npm / @npm/arborist:

  ```
  @motebit/verify                Apache-2.0  the CLI motebit-verify + motebit-canonical defaults over the bundled leaves
  @motebit/verifier              Apache-2.0  library: verifyFile, verifyArtifact, formatHuman
  @motebit/crypto                Apache-2.0  primitives: verify, sign, suite dispatch
  @motebit/crypto-appattest      Apache-2.0  Apple App Attest chain verifier (pinned Apple root)
  @motebit/crypto-play-integrity Apache-2.0  Google Play Integrity JWT verifier (pinned Google JWKS)
  @motebit/crypto-tpm            Apache-2.0  TPM 2.0 EK chain verifier (pinned vendor roots)
  @motebit/crypto-webauthn       Apache-2.0  WebAuthn packed-attestation verifier (pinned FIDO roots)
  ```

  All seven packages in the verification lineage ship Apache-2.0 — the full verification surface lives on the permissive floor. Each answers "how is this artifact verified?" against a published public trust anchor, the permissive side of the protocol-model boundary test. The BSL line holds at `motebit` (the operator console) and everything below it, where the actual reference-implementation judgment lives (daemon, MCP server, delegation routing, market integration, federation wiring). See the separate `permissive-floor-apache-2-0` and `verify-cli-apache-2-0` changesets for the rationale behind the floor licensing.

  ## Migration

  The 1.0 release is a coordinated major bump across the fixed release group. The APIs exported by `@motebit/protocol`, `@motebit/sdk`, `@motebit/crypto`, `create-motebit`, and `motebit` have NOT broken — this major marks endgame-pattern maturity, not a code-shape change. The actual behavioral shifts are confined to the verification-tooling lineage:

  **1. `@motebit/verifier` bin removed (breaking).**

  ```ts
  // Before — @motebit/verifier@0.8.x shipped a `motebit-verify` binary.
  // After  — @motebit/verifier@1.0.0 is library-only.
  // Install `@motebit/verify@^1.0.0` for the CLI:
  //   npm install -g @motebit/verify
  //   motebit-verify cred.json
  // The programmatic library surface is unchanged:
  import { verifyFile, formatHuman } from "@motebit/verifier"; // ← still works
  ```

  **2. `@motebit/verify@0.7.0` (deprecated library) → `@motebit/verify@1.0.0` (resurrected CLI).**

  | You were using (0.7.0)                               | Migrate to                                                                          |
  | ---------------------------------------------------- | ----------------------------------------------------------------------------------- |
  | `verify()` function in TypeScript                    | `import { verify } from "@motebit/crypto"` — same shape, more features              |
  | `verifyFile` / `formatHuman` / programmatic wrappers | `import { verifyFile } from "@motebit/verifier"`                                    |
  | Running `motebit-verify` on the command line         | `npm install -g @motebit/verify` at `^1.0.0` — same command, full platform coverage |

  Users pinned to `"@motebit/verify": "^0.7.0"` stay on the deprecated 0.x line automatically — semver prevents auto-bumps to 1.0.0. The 0.x tarballs remain immutable on npm; archaeology is preserved.

  ## Rationale

  The entire published protocol surface hits 1.0 together as the endgame-pattern milestone. The three-package lineage for verification tooling (verify / verifier / crypto) follows the shape long-lived tool families use — git / libgit2, cargo / tokio, npm / @npm/arborist. The coordinated major signals that this is the architecture intended to hold long-term.

  **Operator follow-up — run immediately after `pnpm changeset publish` returns:**

  ```bash
  npm deprecate @motebit/verify@0.7.0 \
    "Superseded by @motebit/verify@1.x — the canonical CLI. For the library, see @motebit/crypto."
  ```

  The current deprecation message on `0.7.0` dates from the 2026-04-09 package rename and still claims "Same MIT license" — factually correct then, stale the moment 1.0.0 ships (the permissive floor is now Apache-2.0). The replacement message points at both migration paths — the CLI (`@motebit/verify@1.x`) and the library (`@motebit/crypto`) — and makes no license claim that can age. Running it immediately after publish keeps the stale-message window down to minutes, not days.

### Minor Changes

- 1690469: Wire `BalanceWaiver` producer + verifier (spec/migration-v1.md §7.2). `@motebit/crypto` adds `signBalanceWaiver` / `verifyBalanceWaiver` / `BALANCE_WAIVER_SUITE` alongside the existing artifact signers; `@motebit/encryption` re-exports them so apps stay on the product-vocabulary surface. `@motebit/virtual-accounts` gains a `"waiver"` `TransactionType` so the debit carries a dedicated audit-trail category. The relay's `/migrate/depart` route now accepts an optional `balance_waiver` body — balance > 0 requires either a confirmed withdrawal (prior behavior) or a valid signed waiver for at least the current balance; the persisted waiver JSON is stored verbatim on the migration row for auditor reverification. The `motebit migrate` CLI gains a `--waive` flag that signs the waiver with the identity key and attaches it to the depart call, with a destructive-action confirmation prompt. Closes the one-pass-delivery gap left over from commit `7afce18c` (wire artifact without consumers).
- 25b14fc: Close dispute-v1 §6.5 foundation-law gap: "A relay must not self-adjudicate when it is the defendant." `@motebit/crypto` adds `signAdjudicatorVote` / `verifyAdjudicatorVote` / `ADJUDICATOR_VOTE_SUITE` and `signDisputeResolution` / `verifyDisputeResolution` / `DISPUTE_RESOLUTION_SUITE` alongside the other artifact signers. The vote signature binds `dispute_id` (spec §6.5 replay-prevention invariant — votes from one dispute cannot be stuffed into another). The resolution verifier re-checks every embedded vote signature when the federation path is populated — aggregated-only verdicts are rejected. `@motebit/encryption` re-exports.

  The relay's `/resolve` route now refuses to self-adjudicate when the relay is the filer or respondent (409 with §6.3/§6.5 pointer) and routes signing through `signDisputeResolution` instead of constructing canonical JSON inline. Leader-side federation orchestration (peer enumeration, vote collection, aggregation, timeout handling) is deferred until the first federation peer peers in production — the primitives are now in place so the orchestrator has no plumbing lag when it lands.

- 3539756: Add `signDisputeRequest` / `verifyDisputeRequest`, `signDisputeEvidence` /
  `verifyDisputeEvidence`, and `signDisputeAppeal` / `verifyDisputeAppeal`
  primitives to `@motebit/crypto` (re-exported through `@motebit/encryption`).

  Each follows the `signAdjudicatorVote` / `signDisputeResolution` shape:
  the signer owns `signature` and `suite`; the verifier fail-closes on
  unknown suite, base64url decode error, and primitive verification
  failure. The associated suite constants (`DISPUTE_REQUEST_SUITE`,
  `DISPUTE_EVIDENCE_SUITE`, `DISPUTE_APPEAL_SUITE`) are added alongside
  and currently equal `motebit-jcs-ed25519-b64-v1`.

  Motivation: the relay now enforces spec/dispute-v1.md §4.2 + §5.2 + §8.2
  foundation law that every dispute artifact MUST be signed by its
  authoring party. Previously these were inline `c.req.json<{…}>()`
  construction inputs at `services/api/src/disputes.ts`; without the
  signature binding the relay could not verify foundation law §4.4
  ("filing party must be a direct party to the task"). Third parties
  implementing motebit/dispute@1.0 now have the canonical sign + verify
  recipes available in Apache-2.0-licensed `@motebit/crypto` with zero monorepo
  dependencies.

  ### Migration

  ```ts
  import { signDisputeRequest } from "@motebit/encryption"; // or @motebit/crypto

  const signed = await signDisputeRequest(
    {
      dispute_id: "dsp-uuid-v7",
      task_id,
      allocation_id,
      filed_by,
      respondent,
      category,
      description,
      evidence_refs,
      filed_at,
    },
    filerPrivateKey,
  );
  // POST signed → /api/v1/allocations/:allocationId/dispute
  ```

- 28c46dd: `getPublicKeyBySuite(privateKey, suite)` — new permissive-floor (Apache-2.0) primitive for suite-dispatched public-key derivation. Closes a real protocol-primitive-blindness violation in the CLI and plugs the regex hole that let it slip past `check-suite-dispatch`.

  A surface-parity audit on 2026-04-18 found that `apps/cli/src/subcommands/delegate.ts` was calling `ed.getPublicKeyAsync(privateKey)` directly via dynamic import — protocol-primitive-blindness as defined in `feedback_protocol_primitive_blindness.md` and the `@motebit/crypto/CLAUDE.md` Rule 1 ("`src/suite-dispatch.ts` is the ONLY file permitted to call `@noble/ed25519` primitives directly"). The violation slipped past `check-suite-dispatch` because its FORBIDDEN_PATTERNS regex `/\bed\.getPublicKey\b/` does not match `ed.getPublicKeyAsync` — `\b` requires a word/non-word transition, and `K` followed by `A` (both word chars) is not a boundary.

  This pass:
  - **`getPublicKeyBySuite(privateKey: Uint8Array, suite: SuiteId): Promise<Uint8Array>`** added to `packages/crypto/src/suite-dispatch.ts`. Sibling to `verifyBySuite` / `signBySuite` / `generateEd25519Keypair` — same exhaustive switch on the `SuiteId` literal union so the TypeScript compiler refuses to compile when ML-DSA / SLH-DSA suites land without an explicit arm. Re-exported through `signing.ts` so it surfaces from `@motebit/crypto`.
  - **Permissive export allowlist updated.** `getPublicKeyBySuite` added to `PERMISSIVE_ALLOWED_FUNCTIONS["@motebit/crypto"]` in `scripts/check-deps.ts`.
  - **CLI delegate path routed through the dispatcher.** `apps/cli/src/subcommands/delegate.ts` now imports `getPublicKeyBySuite` from `@motebit/crypto` instead of dynamically importing `@noble/ed25519`. PQ-ready by construction — when ML-DSA suites land, only the dispatcher arm changes. `apps/cli/package.json` declares `@motebit/crypto` directly (was previously consumed only transitively through `@motebit/runtime`).
  - **Regex hole patched.** `scripts/check-suite-dispatch.ts` adds `\bed\.getPublicKeyAsync\b` to FORBIDDEN_PATTERNS and tightens the existing `\bed\.getPublicKey\b` to `\b...\b(?!Async)` matching the established convention used by `verify` / `sign` (every primitive name has both a sync rule and an explicit Async rule). The next time anyone tries to call `ed.getPublicKeyAsync` outside the dispatcher, CI fails immediately.

  The Ring 1 doctrine ("capability, not form") is unchanged — surfaces correctly continue to consume crypto through `@motebit/encryption` (which re-exports from `@motebit/crypto`) where appropriate. Adding `check-surface-primitives` to mandate dep declarations was considered and rejected: the existing `check-suite-dispatch` already covers the real failure mode (direct `@noble` calls); the dep-declaration question is style, not architecture.

- f69d3fb: Add `./suite-dispatch` subpath export. Edge-neutral bundle exposing `verifyBySuite`, `signBySuite`, `ed25519Sign`, `ed25519Verify`, `generateEd25519Keypair`, and `getPublicKeyBySuite` without the YAML / did:key / credential / credential-anchor surface of the main entry — for Vercel Edge, Workers, and other runtimes where the full package exceeds the bundle budget. Closes the `services/proxy/src/validation.ts` `ed.verifyAsync` waiver; the proxy now routes through `verifyBySuite`.
- 3747b7a: Sign SettlementRecord — protocol-layer support. Closes audit
  finding #1 from the cross-plane review.

  `services/api/CLAUDE.md` rule 6 states: "Every truth the relay
  asserts (credential anchor proofs, revocation memos, settlement
  receipts) is independently verifiable onchain without relay
  contact." Federation settlements deliver this through Merkle
  batching + onchain anchoring (relay-federation-v1.md §7.6). **Per-
  agent settlements did not** — the wire format was unsigned, so a
  relay could issue inconsistent records to different observers (e.g.
  show the worker `{amount_settled: 95, fee: 5}` and an auditor
  `{amount_settled: 80, fee: 20}`) and both would "validate" because
  no signature committed the relay to either claim.

  This commit adds the protocol-layer self-attestation primitive:
  - `SettlementRecord` gains `issuer_relay_id` + `suite` + `signature`
    fields (`@motebit/protocol`)
  - `signSettlement(record, issuerPrivateKey)` and
    `verifySettlement(record, issuerPublicKey)` shipped in
    `@motebit/crypto`, re-exported from `@motebit/encryption`
  - `@motebit/wire-schemas` SettlementRecord flips back to `.strict()`
    with the three new required fields; `additionalProperties: false`
    in the published JSON Schema
  - Spec `delegation-v1.md` §6.3 wire-format table updated; §6.4
    foundation law adds: "Every emitted SettlementRecord MUST be
    signed by its issuer_relay_id. The signature covers the entire
    record except `signature` itself, including `amount_settled`,
    `platform_fee`, and `platform_fee_rate` — committing the relay
    to the exact values it published. A relay that issues
    inconsistent records to different observers fails self-
    attestation: at most one of the records verifies."

  Crypto-layer round-trip + tampering tests added: amount tampering,
  fee_rate tampering, wrong-key, unknown-suite all reject as
  expected. Determinism (same input → same signature) verified.

  ## Migration

  `SettlementRecord.issuer_relay_id`, `suite`, and `signature` are
  now required fields in the wire format. Any consumer constructing
  a `SettlementRecord` literal must add them:

  ```diff
   const record: SettlementRecord = {
     settlement_id: "...",
     allocation_id: "...",
     receipt_hash: "...",
     ledger_hash: null,
     amount_settled: 950_000,
     platform_fee: 50_000,
     platform_fee_rate: 0.05,
     status: "completed",
     settled_at: Date.now(),
  +  issuer_relay_id: "<relay motebit_id>",
  +  suite: "motebit-jcs-ed25519-b64-v1",
  +  signature: "<base64url Ed25519 over canonical body minus signature>",
   };
  ```

  Use `signSettlement(unsignedRecord, issuerPrivateKey)` from
  `@motebit/crypto` (or `@motebit/encryption`) to produce a valid
  signed record from the body fields:

  ```ts
  import { signSettlement } from "@motebit/encryption";

  const signed = await signSettlement(
    {
      settlement_id,
      allocation_id,
      receipt_hash,
      ledger_hash,
      amount_settled,
      platform_fee,
      platform_fee_rate,
      status,
      settled_at,
      issuer_relay_id,
    },
    relayPrivateKey,
  );
  // signed.suite + signed.signature are now set
  ```

  Verifiers use `verifySettlement(record, issuerPublicKey)` —
  returns `true` only if the signature matches the canonical body
  under the embedded suite.

  `@motebit/api` (services/api) is NOT updated by this commit. The
  SettlementRecord-shaped output the relay produces today will fail
  the new wire schema validation until the relay integration commit
  (C) lands. That commit adds the `signature` column to
  `relay_settlements`, signs at INSERT time, and emits the signed
  shape on the audit-facing endpoints. The protocol-layer ships
  first so the contract is unambiguous before consumer code is
  modified.

  Drift defense #22 (zod ↔ TS ↔ JSON) and #23 (spec ↔ schema) both
  green after `api:extract` baseline refresh.

- db5af58: Add `ToolInvocationReceipt` — a per-tool-call signed artifact that
  complements `ExecutionReceipt`. Where the task receipt commits to the
  turn as a whole, the tool-invocation receipt commits to each individual
  tool call inside the turn, letting the agent-workstation surface show
  (and a third party verify) exactly which tool ran, with what argument
  shape, and what it returned — one signature per call.

  Why a sibling artifact instead of a nested field:
  - Third-party verifiers checking a single tool's output do not need the
    enclosing task's receipt — the per-call receipt is independently
    self-verifiable with just the signer's public key.
  - The workstation surface emits these live as tool calls complete,
    before the enclosing task finishes; nesting inside `ExecutionReceipt`
    would force the UI to wait for the outer receipt.
  - Delegation is already recursive at the task level
    (`delegation_receipts`); keeping tool-invocation receipts separate
    avoids tangling two different recursion shapes in one artifact.

  Commits to structural facts only: tool name, JCS-canonical SHA-256
  hashes of the args and the result, the terminal status, the motebit +
  device identities, and timestamps. The raw args and raw result bytes
  are _not_ part of the receipt; a verifier who holds them can recompute
  the hash and check it against the signature.

  New exports — `@motebit/protocol`:
  - `ToolInvocationReceipt` interface.

  New exports — `@motebit/crypto`:
  - `SignableToolInvocationReceipt` interface (structurally compatible
    with the protocol type; matches the existing `SignableReceipt`
    pattern).
  - `TOOL_INVOCATION_RECEIPT_SUITE` constant.
  - `signToolInvocationReceipt` — JCS canonicalize, dispatch through
    `signBySuite`, base64url-encode. Freezes the returned receipt.
  - `verifyToolInvocationReceipt` — fails closed on unknown suite, bad
    base64, or signature mismatch; same rules as `verifyExecutionReceipt`.
  - `hashToolPayload` — canonical SHA-256 helper for args/result hashing.

  Tests: 12 new cases in `verify-artifacts.test.ts` covering round-trip,
  tamper detection on `tool_name` / `result_hash` / `invocation_origin`,
  wrong-key rejection, determinism, public-key embedding, fail-closed
  suite check, and `hashToolPayload` canonicalization invariance.

  This commit lands only the primitive. Emission (extending the
  `tool_status` chunk in `@motebit/ai-core` with args + tool_call_id and
  composing/signing the receipt in `@motebit/runtime`'s streaming
  manager) follows in a separate change. No runtime behavior changes
  yet — adding a new signed artifact to the toolbox.

  Part of the agent-workstation surface work: receipts are the
  motebit-unique layer underneath any execution mode. The workstation
  panel subscribes to these as they land.

### Patch Changes

- bce38b7: Complete the four-field-contract classification pass on every remaining
  `@deprecated` annotation in motebit's source: 14 markers across
  `@motebit/ai-core`, `@motebit/market`, `@motebit/mcp-client`,
  `services/api`, `apps/web`, and `apps/cli` now name `since`,
  `removed in`, replacement, and reason — matching the contract codified
  in `docs/doctrine/deprecation-lifecycle.md`.

  Two small takes-own-medicine fixes landed with the pass:
  `apps/desktop` dropped its re-export of the deprecated
  `OllamaDetectionResult` alias, and `services/api`'s federation-e2e
  tests migrated from the deprecated `PeerRateLimiter` alias to
  `FixedWindowLimiter` directly. The `authToken` field on
  `McpClientConfig` keeps its internal callers intentionally — the
  `StaticCredentialSource` wrapper is the documented deprecation-window
  bridge, matching the doctrine's "wrap + warn + strip at named sunset"
  pattern.

  No runtime behavior change. The post-1.0 `check-deprecation-discipline`
  drift gate (named in the doctrine) will scan a uniform shape across
  the entire codebase with no grandfathered exceptions.

- 9dc5421: Internal hygiene: migrate motebit's own callers off the `verifyIdentityFile`
  legacy shim (`@motebit/crypto`). Every `create-motebit` and `motebit` call
  site now uses the unified `verify()` dispatcher, so the fixed-group 1.0
  publish no longer ships code that consumes its own `@deprecated` API.

  The `verifyIdentityFile` and `LegacyVerifyResult` exports remain published
  from `@motebit/crypto` for external pre-0.4.0 consumers through the
  deprecation window, with their `@deprecated` annotations rewritten to the
  four-field contract (`since 1.0.0, removed in 2.0.0, Use verify(content)
instead, …reason`) required by `docs/doctrine/deprecation-lifecycle.md`.

- d969e7c: Ship `@motebit/crypto-appattest` — the Apple App Attest chain verifier. Verifies a `HardwareAttestationClaim` with `platform: "device_check"` by decoding Apple's CBOR attestation object, chain-verifying the leaf + intermediate against the pinned Apple App Attestation Root CA, checking the `1.2.840.113635.100.8.2` nonce-binding extension against `SHA256(authData || clientDataHash)`, and asserting `authData.rpIdHash === SHA256(bundleId)`. Apache-2.0 Layer 2 permissive-floor leaf — metabolizes `@peculiar/x509` + `cbor2` while `@motebit/crypto` stays permissive-floor-pure.

  `@motebit/crypto::verifyHardwareAttestationClaim` now accepts an optional `HardwareAttestationVerifiers` record; consumers wire `deviceCheckVerifier(...)` from `@motebit/crypto-appattest` into `verify(cred, { hardwareAttestation: { deviceCheck } })` to enable App Attest verification. Unwired platforms fail-closed with a named-missing-adapter error. The dispatcher's return type is now `HardwareAttestationVerifyResult | Promise<HardwareAttestationVerifyResult>` — the SE path remains synchronous; injected adapters may return a Promise.

  Mobile mint path now cascades App Attest → Secure Enclave → software via the new `expo-app-attest` native module (iOS `DCAppAttestService`, Android stub). The canonical composer `composeHardwareAttestationCredential` and the drift gates stay unchanged — every surface still delegates VC envelope + eddsa-jcs-2022 signing to the single source of truth.

- 1e07df5: Ship `@motebit/verifier` — offline third-party verifier for every signed Motebit artifact (identity files, execution receipts, W3C verifiable credentials, presentations). Exposes `verifyFile` / `verifyArtifact` / `formatHuman` as a library and the `motebit-verify` CLI with POSIX exit codes (0 valid · 1 invalid · 2 usage/IO). Zero network, zero deps beyond `@motebit/crypto`. Joins the fixed public-surface version group.

## 0.8.0

### Minor Changes

- b231e9c: MIT/BSL protocol boundary, credential anchoring, unified Solana anchoring
  - **@motebit/crypto** — new package (replaces @motebit/verify). First npm publish. Sign and verify all artifacts with zero runtime deps. New: `computeCredentialLeaf`, `verifyCredentialAnchor` (4-step self-verification).
  - **@motebit/protocol** — new types: `CredentialAnchorBatch`, `CredentialAnchorProof`, `ChainAnchorSubmitter`, `CredentialChainAnchor`. Semiring algebra moved to MIT.
  - **@motebit/sdk** — re-exports new protocol types.
  - **create-motebit** — no API changes.
  - **motebit** — sovereign delegation (`--sovereign` flag), credential anchoring admin panel, unified Solana anchoring for settlement + credential streams.

  New specs: settlement@1.0, auth-token@1.0, credential-anchor@1.0, delegation@1.0 (4 new, 9 total).

## 0.7.0

### Minor Changes

- 9b6a317: Move trust algebra from MIT sdk to BSL semiring — enforce IP boundary.

  **Breaking:** The following exports have been removed from `@motebit/sdk`:
  - `trustLevelToScore`, `trustAdd`, `trustMultiply`, `composeTrustChain`, `joinParallelRoutes`
  - `evaluateTrustTransition`, `composeDelegationTrust`
  - `TRUST_LEVEL_SCORES`, `DEFAULT_TRUST_THRESHOLDS`, `TRUST_ZERO`, `TRUST_ONE`

  These are trust algebra algorithms that belong in the BSL-licensed runtime, not the MIT-licensed type vocabulary. Type definitions (`TrustTransitionThresholds`, `DelegationReceiptLike`, `AgentTrustLevel`, `AgentTrustRecord`) remain in the SDK unchanged.

  Also adds CI enforcement (checks 9-10 in check-deps) preventing algorithm code from leaking into MIT packages in the future.

### Patch Changes

- Typed relay errors, storage parity, deletion policy, dead code cleanup.
  - Wire `SettlementError` and `FederationError` into relay paths (previously generic `Error`)
  - Pluggable logger in sync-engine encrypted adapter (replaces `console.warn`)
  - Scope knip to external deps (`@motebit/*` excluded from dead-code analysis)
  - Remove dead `@noble/ciphers` (Web Crypto API replaced it)
  - Remove dead code: `termWidth`, web error banner cluster (JS + CSS + HTML)
  - Encode deletion policy as architectural invariant in CLAUDE.md
  - Full storage parity: all surfaces wire complete `StorageAdapters` interface
  - Mark `verifyIdentityFile()` as deprecated in verify README
  - Override `@xmldom/xmldom` to >=0.8.12 (GHSA-wh4c-j3r5-mjhp)

## 0.6.11

### Patch Changes

- [`4f40061`](https://github.com/motebit/motebit/commit/4f40061bdd13598e3bf8d95835106e606cd8bb17) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`0cf07ea`](https://github.com/motebit/motebit/commit/0cf07ea7fec3543b041edd2e793abee75180f9e9) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`49d8037`](https://github.com/motebit/motebit/commit/49d8037a5ed45634c040a74206f57117fdb69842) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.6.10

### Patch Changes

- [`d64c5ce`](https://github.com/motebit/motebit/commit/d64c5ce0ae51a8a78578f49cfce854f9b5156470) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`ae0b006`](https://github.com/motebit/motebit/commit/ae0b006bf8a0ec699de722efb471d8a9003edd61) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`94f716d`](https://github.com/motebit/motebit/commit/94f716db4b7b25fed93bb989a2235a1d5efa1421) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`fc765f6`](https://github.com/motebit/motebit/commit/fc765f68f104abafe17754d0e82290e03cae1440) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`d1607ac`](https://github.com/motebit/motebit/commit/d1607ac9da58da7644bd769a95253bd474bcfe3f) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`6907bba`](https://github.com/motebit/motebit/commit/6907bba938c4eaa340b7d3fae7eb0b36a8694c6f) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`067bc39`](https://github.com/motebit/motebit/commit/067bc39401ae91a183fe184c5674a0a563bc59c0) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`3ce137d`](https://github.com/motebit/motebit/commit/3ce137da4efbac69262a1a61a79486989342672f) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`d2f39be`](https://github.com/motebit/motebit/commit/d2f39be1a5e5b8b93418e043fb9b9e3aecc63c05) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`2273ac5`](https://github.com/motebit/motebit/commit/2273ac5581e62d696676eeeb36aee7ca70739df7) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`e3d5022`](https://github.com/motebit/motebit/commit/e3d5022d3a2f34cd90a7c9d0a12197a101f02052) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`dc8ccfc`](https://github.com/motebit/motebit/commit/dc8ccfcb51577498cbbaaa4cf927d7e1a10add26) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`587cbb8`](https://github.com/motebit/motebit/commit/587cbb80ea84581392f2b65b79588ac48fa8ff72) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`21aeecc`](https://github.com/motebit/motebit/commit/21aeecc30a70a8358ebb7ff416a9822baf1fbb17) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`ac2db0b`](https://github.com/motebit/motebit/commit/ac2db0b18fd83c3261e2a976e962b432b1d0d4a9) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`b63c6b8`](https://github.com/motebit/motebit/commit/b63c6b8efcf261e56f84754312d51c8c917cf647) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`fc765f6`](https://github.com/motebit/motebit/commit/fc765f68f104abafe17754d0e82290e03cae1440) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.6.9

### Patch Changes

- [`0563a0b`](https://github.com/motebit/motebit/commit/0563a0bb505583df75766fcbfc2c9a49295f309e) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.6.8

### Patch Changes

- [`6df1778`](https://github.com/motebit/motebit/commit/6df1778caec68bc47aeeaa00cae9ee98631896f9) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`c8928d6`](https://github.com/motebit/motebit/commit/c8928d6e700918fa3ea2bce8714a72eb5d4bfc80) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`c8928d6`](https://github.com/motebit/motebit/commit/c8928d6e700918fa3ea2bce8714a72eb5d4bfc80) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`c8928d6`](https://github.com/motebit/motebit/commit/c8928d6e700918fa3ea2bce8714a72eb5d4bfc80) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`4ae74fe`](https://github.com/motebit/motebit/commit/4ae74fefb4c2f249deafe044052d53c8679c2bf4) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`4ae74fe`](https://github.com/motebit/motebit/commit/4ae74fefb4c2f249deafe044052d53c8679c2bf4) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`c8928d6`](https://github.com/motebit/motebit/commit/c8928d6e700918fa3ea2bce8714a72eb5d4bfc80) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.6.7

### Patch Changes

- [`62cda1c`](https://github.com/motebit/motebit/commit/62cda1cca70562f2f54de6649eae070548a97389) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.6.6

### Patch Changes

- [`349939f`](https://github.com/motebit/motebit/commit/349939f7533ac2a73ef99cf4cc2413cd78849ce7) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`349939f`](https://github.com/motebit/motebit/commit/349939f7533ac2a73ef99cf4cc2413cd78849ce7) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.6.5

### Patch Changes

- [`e3173f0`](https://github.com/motebit/motebit/commit/e3173f0de119d4c0dd3fbe91de185f075ad0df99) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.6.4

### Patch Changes

- [`a58cc9a`](https://github.com/motebit/motebit/commit/a58cc9a6e79fc874151cb7044b4846acd855fbb2) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.6.3

### Patch Changes

- [`15a81c5`](https://github.com/motebit/motebit/commit/15a81c5d4598cacd551b3024db49efb67455de94) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`8899fcd`](https://github.com/motebit/motebit/commit/8899fcd55def04c9f2b6e34a182ed1aa8c59bf71) Thanks [@hakimlabs](https://github.com/hakimlabs)! - Wrong passphrase: calm reset guide instead of jargon error

## 0.6.2

### Patch Changes

- [`f246433`](https://github.com/motebit/motebit/commit/f2464332f3ec068aeb539202bd32f081b23c35b0) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`4a152f0`](https://github.com/motebit/motebit/commit/4a152f029f98145778a2e84b46b379fa811874cb) Thanks [@hakimlabs](https://github.com/hakimlabs)! - First-launch passphrase: explain identity before prompting

## 0.6.1

### Patch Changes

- [`1bdd3ae`](https://github.com/motebit/motebit/commit/1bdd3ae35d2d7464dce1677d07af39f5b0026ba1) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`2c5a6a9`](https://github.com/motebit/motebit/commit/2c5a6a98754a625db8c13bc0b5a686e5198de34d) Thanks [@hakimlabs](https://github.com/hakimlabs)! - First-run UX: calm setup guide instead of raw API key error

## 0.6.0

### Minor Changes

- [`ca36ef3`](https://github.com/motebit/motebit/commit/ca36ef3d686746263ac0216c7f6e72a63248cc12) Thanks [@hakimlabs](https://github.com/hakimlabs)! - v0.6.0: zero-dep verify, memory calibration, CLI republish
  - @motebit/sdk: Core types for the motebit protocol — state vectors, identity, memory, policy, tools, agent delegation, trust algebra, execution ledger, credentials. Zero deps, MIT
  - @motebit/crypto: Verify any motebit artifact — identity files, execution receipts, verifiable credentials, presentations. One function, zero runtime deps (noble bundled), MIT
  - create-motebit: Scaffold signed identity and runnable agent projects. Key rotation with signed succession. --agent mode for MCP-served agents. Zero runtime deps, MIT
  - motebit: Operator console — REPL, daemon, MCP server mode, delegation, identity export/verify/rotate, credential management, budget/settlement. BSL-1.1 (converts to Apache-2.0)
  - Memory system: calibrated tagging prompt, consolidation dedup (REINFORCE no longer creates nodes), self-referential filter, valid_until display filtering across all surfaces
  - Empty-response guard: re-prompt when tag stripping yields no visible text after tool calls
  - Governor fix: candidate modifications (confidence cap, sensitivity reclassification) now respected in turn loop

## 0.5.3

### Patch Changes

- [`268033b`](https://github.com/motebit/motebit/commit/268033b7c7163949ab2510a7d599f60b5279009b) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`8efad8d`](https://github.com/motebit/motebit/commit/8efad8d77a5c537df3866771e28a9123930cf3f8) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`61eca71`](https://github.com/motebit/motebit/commit/61eca719ab4c6478be62fb9d050bdb8a56c8fc88) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`cb26e1d`](https://github.com/motebit/motebit/commit/cb26e1d5848d69e920b59d903c8ccdd459434a6f) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`758efc2`](https://github.com/motebit/motebit/commit/758efc2f29f975aedef04fa8b690e3f198d093e3) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`95c69f1`](https://github.com/motebit/motebit/commit/95c69f1ecd3a024bb9eaa321bd216a681a52d69c) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`c3e76c9`](https://github.com/motebit/motebit/commit/c3e76c9d375fc7f8dc541d514c4d5c8812ee63ff) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`518eaf1`](https://github.com/motebit/motebit/commit/518eaf1f30beab0bd0cad741dfb0d4fb186f5027) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`8eecda1`](https://github.com/motebit/motebit/commit/8eecda1fa7dc087ecaef5f9fdccd8810b77d5170) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`03b3616`](https://github.com/motebit/motebit/commit/03b3616cda615a2239bf8d18d755e0dab6a66a1a) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`ed84cc3`](https://github.com/motebit/motebit/commit/ed84cc332a24b592129160ab7d95e490f26a237f) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`518eaf1`](https://github.com/motebit/motebit/commit/518eaf1f30beab0bd0cad741dfb0d4fb186f5027) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`ba2140f`](https://github.com/motebit/motebit/commit/ba2140f5f8b8ce760c5b526537b52165c08fcd64) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`e8643b0`](https://github.com/motebit/motebit/commit/e8643b00eda79cbb373819f40f29008346b190c8) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`6fa9d8f`](https://github.com/motebit/motebit/commit/6fa9d8f87a4d356ecb280c513ab30648fe02af50) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`10226f8`](https://github.com/motebit/motebit/commit/10226f809c17d45bd8a785a0a62021a44a287671) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`0624e99`](https://github.com/motebit/motebit/commit/0624e99490e313f33bd532eadecbab7edbd5f2cf) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`c4646b5`](https://github.com/motebit/motebit/commit/c4646b5dd382465bba72251e1a2c2e219ab6d7b4) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`0605dfa`](https://github.com/motebit/motebit/commit/0605dfae8e1644b84227d386863ecf5afdb18b87) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`c832ce2`](https://github.com/motebit/motebit/commit/c832ce2155959ef06658c90fd9d7dc97257833fa) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`813ff2e`](https://github.com/motebit/motebit/commit/813ff2e45a0d91193b104c0dac494bf814e68f6e) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`35d92d0`](https://github.com/motebit/motebit/commit/35d92d04cb6b7647ff679ac6acb8be283d21a546) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`b8f7871`](https://github.com/motebit/motebit/commit/b8f78711734776154fa723cbb4a651bcb2b7018d) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`916c335`](https://github.com/motebit/motebit/commit/916c3354f82caf55e2757e4519e38a872bc8e72a) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`401e814`](https://github.com/motebit/motebit/commit/401e8141152eafa67fc8877d8268b02ba41b8462) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`70986c8`](https://github.com/motebit/motebit/commit/70986c81896c337d99d3da8b22dff3eb3df0a52c) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`8632e1d`](https://github.com/motebit/motebit/commit/8632e1d74fdb261704026c4763e06cec54a17dba) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`5427d52`](https://github.com/motebit/motebit/commit/5427d523d7a8232b26e341d0a600ab97b190b6cf) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`78dfb4f`](https://github.com/motebit/motebit/commit/78dfb4f7cfed6c487cb8113cee33c97a3d5d608c) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`dda8a9c`](https://github.com/motebit/motebit/commit/dda8a9cb605a1ceb25d81869825f73077c48710c) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`dd2f93b`](https://github.com/motebit/motebit/commit/dd2f93bcacd99439e2c6d7fb149c7bfdf6dcb28b) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.5.2

### Patch Changes

- [`daa55b6`](https://github.com/motebit/motebit/commit/daa55b623082912eb2a7559911bccb9a9de7052f) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`1d06551`](https://github.com/motebit/motebit/commit/1d06551bff646336aa369b3c126bbd40aa13b806) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`1d06551`](https://github.com/motebit/motebit/commit/1d06551bff646336aa369b3c126bbd40aa13b806) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`fd9c3bd`](https://github.com/motebit/motebit/commit/fd9c3bd496c67394558e608c89af2b43df005fdc) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`5d285a3`](https://github.com/motebit/motebit/commit/5d285a32108f97b7ce69ef70ea05b4a53d324c64) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`54f846d`](https://github.com/motebit/motebit/commit/54f846d066c416db4640835f8f70a4eedaca08e0) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`2b9512c`](https://github.com/motebit/motebit/commit/2b9512c8ba65bde88311ee99ea6af8febed83fe8) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`2ecd003`](https://github.com/motebit/motebit/commit/2ecd003cdb451b1c47ead39e945898534909e8b1) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`fd24d60`](https://github.com/motebit/motebit/commit/fd24d602cbbaf668b65ab7e1c2bcef5da66ed5de) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`7cc64a9`](https://github.com/motebit/motebit/commit/7cc64a90bccbb3ddb8ba742cb0c509c304187879) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`5653383`](https://github.com/motebit/motebit/commit/565338387f321717630f154771d81c3fc608880c) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`753e7f2`](https://github.com/motebit/motebit/commit/753e7f2908965205432330c7f17a93683644d719) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`10a4764`](https://github.com/motebit/motebit/commit/10a4764cd35b74bf828c31d07ece62830bc047b2) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.5.1

### Patch Changes

- [`9cd8d46`](https://github.com/motebit/motebit/commit/9cd8d4659f8e9b45bf8182f5147e37ccda304606) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`d7ca110`](https://github.com/motebit/motebit/commit/d7ca11015e1194c58f7a30d653b2e6a9df93149e) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`48d2165`](https://github.com/motebit/motebit/commit/48d21653416498f2ff83ea7ba570cc9254a4d29b) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`f275b4c`](https://github.com/motebit/motebit/commit/f275b4cccfa4c72e58baf595a8abc231882a13fc) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`8707f90`](https://github.com/motebit/motebit/commit/8707f9019d5bbcaa7ee7013afc3ce8061556245f) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`a20eddd`](https://github.com/motebit/motebit/commit/a20eddd579b47dda7a0f75903dfd966083edb1ea) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`8eef02c`](https://github.com/motebit/motebit/commit/8eef02c777ae6e00ca58f0d0bf92011463d4d3e7) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`a742b1e`](https://github.com/motebit/motebit/commit/a742b1e762a97e520633083d669df2affa132ddf) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`04b9038`](https://github.com/motebit/motebit/commit/04b9038d23dcadec083ae970d4c05b2f3ce27c3f) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`bfafe4d`](https://github.com/motebit/motebit/commit/bfafe4d72a5854db551888a4264058255078eab1) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`527c672`](https://github.com/motebit/motebit/commit/527c672e43b6f389259413f440fb3510fa9e1de0) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

All notable changes to `@motebit/crypto` are documented here. For full project history, see the [root changelog](../../CHANGELOG.md).

## [0.4.0] - 2026-03-17

### Added

- Polymorphic `verify(artifact, options?)` — verifies any Motebit artifact: identity files, execution receipts, verifiable credentials, and verifiable presentations
- Discriminated union result types: `IdentityVerifyResult`, `ReceiptVerifyResult`, `CredentialVerifyResult`, `PresentationVerifyResult`
- Optional `expectedType` for fail-fast type checking
- Execution receipt verification: Ed25519 signature over canonical JSON, recursive delegation chain verification, embedded public key support
- Verifiable credential verification: eddsa-jcs-2022 Data Integrity proof, expiry checking
- Verifiable presentation verification: envelope proof + each contained credential verified independently
- `verifyIdentityFile()` legacy function for backward compatibility

### Changed

- `verify()` now accepts any artifact type (string or object), not just identity file strings
- Identity results include both `.error` (string, backward compat) and `.errors` (array, new)

## [0.3.0] - 2026-03-13

### Added

- `did` field in `VerifyResult` — every verified identity now includes its W3C `did:key` Decentralized Identifier
- Bundle directory verification: validates identity + credentials + presentations as a unit

## [0.2.0] - 2026-03-10

### Added

- Published to npm with provenance

## [0.1.0] - 2026-03-08

### Added

- Ed25519 signature verification for `motebit.md` identity files
- `verifyIdentityFile(content)` — parse, validate, and verify signed agent identities
- MIT licensed, zero monorepo dependencies
