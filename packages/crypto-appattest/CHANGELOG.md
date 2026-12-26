# @motebit/crypto-appattest

## 1.0.43

### Patch Changes

- Updated dependencies [dfc09cc]
- Updated dependencies [fea106d]
- Updated dependencies [66b07a1]
- Updated dependencies [a9ecc98]
- Updated dependencies [a676f33]
- Updated dependencies [9c9081e]
- Updated dependencies [343559f]
- Updated dependencies [e9fa97a]
- Updated dependencies [0439665]
  - @motebit/protocol@3.21.0
  - @motebit/crypto@4.2.0

## 1.0.42

### Patch Changes

- 0ab2e3d: The published package now includes its own `CHANGELOG.md`. Until now the `files` allowlist left it out, so npm, yarn and the CDN mirrors showed no changelog, or the repository's root changelog, which stops at 0.3.0. No code changed.
- Updated dependencies [972de5e]
- Updated dependencies [8df8acb]
- Updated dependencies [ce129e1]
- Updated dependencies [ce129e1]
- Updated dependencies [3156fc4]
- Updated dependencies [0ab2e3d]
- Updated dependencies [796deb8]
- Updated dependencies [ce129e1]
- Updated dependencies [ce129e1]
- Updated dependencies [ce129e1]
- Updated dependencies [ce129e1]
- Updated dependencies [33a1d37]
- Updated dependencies [33a1d37]
- Updated dependencies [ce129e1]
- Updated dependencies [ce129e1]
  - @motebit/crypto@4.1.0
  - @motebit/protocol@3.20.0

## 1.0.41

### Patch Changes

- Updated dependencies
  - @motebit/crypto@4.0.1

## 1.0.40

_1.0.39 is reserved by the pending main release train, so this security release takes 1.0.40._

### Patch Changes

- Updated dependencies [17a81e5]
- Updated dependencies [3e9f65f]
  - @motebit/crypto@4.0.0

## 1.0.38

### Patch Changes

- Updated dependencies [6a71079]
  - @motebit/crypto@3.21.2

## 1.0.37

### Patch Changes

- Updated dependencies [fc27444]
  - @motebit/crypto@3.21.1

## 1.0.36

### Patch Changes

- Updated dependencies [22c133c]
- Updated dependencies [1889764]
- Updated dependencies [22d6607]
- Updated dependencies [002c6dd]
- Updated dependencies [97a0695]
- Updated dependencies [c7bea85]
- Updated dependencies [6e621cf]
- Updated dependencies [2d8a7ba]
- Updated dependencies [a86dd02]
- Updated dependencies [be23c6d]
- Updated dependencies [fa009df]
- Updated dependencies [36f4432]
- Updated dependencies [97f0838]
- Updated dependencies [b6e1b2d]
- Updated dependencies [0c9c304]
- Updated dependencies [ac80972]
- Updated dependencies [fcf9bee]
- Updated dependencies [1c509ab]
  - @motebit/protocol@3.19.0
  - @motebit/crypto@3.21.0

## 1.0.35

### Patch Changes

- Updated dependencies [965136f]
- Updated dependencies [4ebe62b]
- Updated dependencies [89d3d08]
- Updated dependencies [f8dd5b3]
- Updated dependencies [578cf94]
- Updated dependencies [337bff7]
- Updated dependencies [62d9069]
- Updated dependencies [2db131e]
- Updated dependencies [1d0f3ec]
  - @motebit/protocol@3.18.0
  - @motebit/crypto@3.20.0

## 1.0.34

### Patch Changes

- Updated dependencies [73a099a]
  - @motebit/protocol@3.17.0
  - @motebit/crypto@3.19.1

## 1.0.33

### Patch Changes

- Updated dependencies [40d7b6e]
  - @motebit/protocol@3.16.0
  - @motebit/crypto@3.19.1

## 1.0.32

### Patch Changes

- 083867e: README fleet audit: correct every published-package README against the shipped bytes.

  Highlights: the CLI README now documents the recovery arc (`motebit restore`, `motebit seed`), the `grant` standing-delegation family, `id`/`wallet`, and the `--sovereign`/`--pay-new-agents` delegate flags; `@motebit/state-export-client` fixes a wrong first parameter on `verifyManifestAgainstBytes` (raw header string, not a parsed manifest); `create-motebit`'s agent quick start adds the required `MOTEBIT_PASSPHRASE`; `@motebit/crypto-appattest` fixes a non-JCS canonical-body example that produced the wrong digest when reproduced; `@motebit/crypto` drops a function removed at 3.0.0 and documents the hardware-attestation leaf family; `@motebit/protocol`'s example now typechecks; false zero-dependency claims corrected (sdk, verifier); `@motebit/verifier` is consistently described as library-only with `@motebit/verify` as the CLI; all relative repo links replaced with absolute URLs that survive npm rendering.

  An adversarial review pass then corrected two overstated scoring claims (android-keystore StrongBox, webauthn attestation_kind — both fields are surfaced but informational today), a wrong flag name (`skills audit --event-type`, also fixed in the CLI's own usage string), and an under-documented `deviceCheckContext` parameter on `verifyHardwareAttestationClaim`.

- Updated dependencies [083867e]
  - @motebit/protocol@3.15.1
  - @motebit/crypto@3.19.1

## 1.0.31

### Patch Changes

- 37ab2f5: Bump `cbor2` 1 → 2 in the attestation verifiers. API-compatible for our decode
  surface (COSE/CBOR attestation objects); build + full fixture-based tests pass
  unchanged. `@peculiar/x509` held at v1 deliberately — its v2 adds a
  tsyringe/`reflect-metadata` global-polyfill requirement that warrants its own
  scoped change on this security-sensitive path.
- Updated dependencies [5b9ca67]
- Updated dependencies [25d1e71]
- Updated dependencies [84fad0f]
  - @motebit/crypto@3.19.0
  - @motebit/protocol@3.15.0

## 1.0.30

### Patch Changes

- Updated dependencies [e50d388]
- Updated dependencies [8548351]
  - @motebit/protocol@3.14.0
  - @motebit/crypto@3.18.0

## 1.0.29

### Patch Changes

- Updated dependencies [e2c06cd]
  - @motebit/protocol@3.13.0
  - @motebit/crypto@3.17.0

## 1.0.28

### Patch Changes

- Updated dependencies [e5d09c9]
- Updated dependencies [e5d09c9]
  - @motebit/protocol@3.12.0
  - @motebit/crypto@3.17.0

## 1.0.27

### Patch Changes

- Updated dependencies [35af346]
  - @motebit/protocol@3.11.0
  - @motebit/crypto@3.16.0

## 1.0.26

### Patch Changes

- Updated dependencies [e651f19]
- Updated dependencies [052cfbd]
  - @motebit/protocol@3.10.0
  - @motebit/crypto@3.16.0

## 1.0.25

### Patch Changes

- Updated dependencies [74d2f67]
- Updated dependencies [74d2f67]
- Updated dependencies [74d2f67]
- Updated dependencies [6b6ce77]
- Updated dependencies [932fad9]
- Updated dependencies [74d2f67]
- Updated dependencies [74d2f67]
  - @motebit/protocol@3.9.0
  - @motebit/crypto@3.16.0

## 1.0.24

### Patch Changes

- Updated dependencies [85c0b10]
  - @motebit/protocol@3.8.0
  - @motebit/crypto@3.15.0

## 1.0.23

### Patch Changes

- Updated dependencies [17304af]
- Updated dependencies [09f4704]
- Updated dependencies [b4a1c9e]
- Updated dependencies [96a09fd]
  - @motebit/crypto@3.14.0
  - @motebit/protocol@3.7.0

## 1.0.22

### Patch Changes

- Updated dependencies [7941af4]
- Updated dependencies [0045b07]
- Updated dependencies [a730451]
  - @motebit/protocol@3.6.0
  - @motebit/crypto@3.13.0

## 1.0.21

### Patch Changes

- Updated dependencies [f460df1]
  - @motebit/crypto@3.12.0

## 1.0.20

### Patch Changes

- Updated dependencies [6ae637f]
- Updated dependencies [ba4a654]
- Updated dependencies [695ba00]
- Updated dependencies [6654297]
  - @motebit/crypto@3.11.0

## 1.0.19

### Patch Changes

- Updated dependencies [901f134]
- Updated dependencies [8ce3410]
  - @motebit/protocol@3.5.0
  - @motebit/crypto@3.10.0

## 1.0.18

### Patch Changes

- Updated dependencies [5b1103e]
- Updated dependencies [d6ae64c]
- Updated dependencies [21e035d]
  - @motebit/crypto@3.9.0
  - @motebit/protocol@3.4.0

## 1.0.17

### Patch Changes

- Updated dependencies [f6d820a]
  - @motebit/crypto@3.8.0

## 1.0.16

### Patch Changes

- Updated dependencies [f15fbc2]
  - @motebit/crypto@3.7.0

## 1.0.15

### Patch Changes

- Updated dependencies [a0fb79c]
- Updated dependencies [dee96b8]
- Updated dependencies [2f6852f]
- Updated dependencies [99819c4]
- Updated dependencies [93ff63c]
- Updated dependencies [93ff63c]
- Updated dependencies [3044a2a]
  - @motebit/protocol@3.3.0
  - @motebit/crypto@3.6.0

## 1.0.14

### Patch Changes

- Updated dependencies [8ec1140]
- Updated dependencies [0166f45]
  - @motebit/protocol@3.2.0
  - @motebit/crypto@3.5.0

## 1.0.13

### Patch Changes

- Updated dependencies [c8a5819]
  - @motebit/crypto@3.4.0

## 1.0.12

### Patch Changes

- Updated dependencies [5180ec1]
  - @motebit/crypto@3.3.0

## 1.0.11

### Patch Changes

- Updated dependencies [8935905]
- Updated dependencies [2a767e9]
  - @motebit/crypto@3.2.0

## 1.0.10

### Patch Changes

- Updated dependencies [ac2d6e3]
- Updated dependencies [ffe7323]
  - @motebit/protocol@3.1.0
  - @motebit/crypto@3.1.0

## 1.0.9

### Patch Changes

- Updated dependencies [26f4040]
  - @motebit/crypto@3.0.1

## 1.0.8

### Patch Changes

- c0faba1: Recalibrate coverage thresholds for the vitest-4 `coverage-v8` measurement change. vitest 4's coverage-v8 counts branches/statements more granularly than v2 (notably JSX/conditional branches in render-heavy code), so measured coverage dropped across the workspace even though the actual tests and source are unchanged — the ruler changed, not the code. This is a forced consequence of the vitest-4 security upgrade (closed critical GHSA-5xrq-8626-4rwp; cannot be reverted without re-opening the CVE, and coverage-v8 must match the vitest major). Each failing threshold is set to its new v4-measured floor; passing thresholds are untouched.

  This is a one-time recalibration to a new measurement tool, not a relaxation of the testing bar — the same tests cover the same code. The recalibrated thresholds are a temporary floor: they should be raised back toward the prior targets as coverage improves under the new tool. Money/identity-path packages all stayed ≥80% after recalibration (crypto branches 85, crypto-appattest statements 86, etc.), so none crossed the `coverage-graduation.json` <80% raise-by trigger. Doctrine: `docs/doctrine/foundational-tool-adoption.md` (vitest-4 worked example).

- 882b392: Upgrade the test runner from vitest 2.1.9 to 4.1.8 (with @vitest/coverage-v8), closing critical advisory GHSA-5xrq-8626-4rwp (Vitest UI server arbitrary file read/execute, fixed in 4.1.0). This is a dev-dependency change only — no runtime, API, or wire-format change to any published package; the bump is recorded as a patch because each package's published `package.json` devDependencies move to vitest ^4.1.8.

  vitest 4 bundles vite (^6 || ^7 || ^8), so the existing vite-^6 surfaces, jsdom 25, and @types/node ^22 are unchanged. Test-only migration fallout was handled in the same change: `ViteUserConfig` rename in the shared config, typed-mock assignability under v4 (`vi.fn()` now `Mock<Procedure|Constructable>`), constructor mocks converted from arrows to `function` (v4 disallows `new` on arrow mock implementations), the removed `environmentMatchGlobs` replaced by the per-file `@vitest-environment` directive, and an explicit `dist/` test-exclude restored for the one config-less package (vitest 4's default `exclude` no longer covers `dist/`).

- Updated dependencies [aefe5f6]
- Updated dependencies [781dbc0]
- Updated dependencies [c0faba1]
- Updated dependencies [cf26f38]
- Updated dependencies [85f7e10]
- Updated dependencies [403a725]
- Updated dependencies [ebd3ff5]
- Updated dependencies [19d1584]
- Updated dependencies [9cf876a]
- Updated dependencies [e3fb1f7]
- Updated dependencies [9ca54fd]
- Updated dependencies [271bb5c]
- Updated dependencies [7a2797f]
- Updated dependencies [810175b]
- Updated dependencies [8195e65]
- Updated dependencies [0f47485]
- Updated dependencies [49338ad]
- Updated dependencies [882b392]
  - @motebit/protocol@3.0.0
  - @motebit/crypto@3.0.0

## 1.0.7

### Patch Changes

- 8ee9db6: Migrate to `@noble/curves` v2 + `@noble/hashes` v2 (and `@noble/ed25519` 3.1.0). v2 reorganized the entrypoints (`sha256`/`sha512` → `@noble/hashes/sha2.js`; `p256` → `@noble/curves/nist.js`) and renamed APIs (`utils.randomPrivateKey` → `randomSecretKey`; `sign()` returns encoded bytes with an explicit `{ format }` instead of a Signature object, so DER is requested via `{ format: "der" }`). Internal-only: signing/hashing/verification output is byte-identical (Ed25519/SHA-2/P-256 are standards), no public API change.
- Updated dependencies [9633741]
- Updated dependencies [becd049]
- Updated dependencies [0d031b9]
- Updated dependencies [8ee9db6]
- Updated dependencies [e1274cb]
- Updated dependencies [4629ac9]
- Updated dependencies [b296474]
- Updated dependencies [d905fea]
  - @motebit/crypto@2.1.0
  - @motebit/protocol@2.0.1

## 1.0.6

### Patch Changes

- Updated dependencies [b0d068b]
- Updated dependencies [92c2800]
- Updated dependencies [6a46f33]
- Updated dependencies [02d09da]
- Updated dependencies [de086d7]
- Updated dependencies [31ceae3]
- Updated dependencies [1a7201c]
- Updated dependencies [e4389bc]
- Updated dependencies [53e11b5]
- Updated dependencies [2428248]
- Updated dependencies [1c90c5d]
- Updated dependencies [f1d3308]
- Updated dependencies [a5abc51]
- Updated dependencies [904d744]
- Updated dependencies [91b582e]
- Updated dependencies [4ea0127]
- Updated dependencies [46189c6]
- Updated dependencies [00585fc]
- Updated dependencies [ecc15f3]
- Updated dependencies [7dd54da]
- Updated dependencies [44e55f0]
- Updated dependencies [be9275a]
- Updated dependencies [343e81f]
- Updated dependencies [8262902]
- Updated dependencies [421dafd]
  - @motebit/protocol@2.0.0
  - @motebit/crypto@2.0.0

## 1.0.5

### Patch Changes

- cf41fff: Publish-surface README audit — every public package now documents every named value export.

  The triggering incident: `@motebit/state-export-client@0.2.0` (the inner-receipt recursive verifier release) shipped `verifyInnerSignedReceipts` as a new public export, but the README still described only the prior surface. A consumer landing on the npm page wouldn't have discovered the new function. Audit across the publish surface revealed the same code-shaped-prose-drift shape in five other packages — each with a small set of legitimate but undocumented exports.

  **`@motebit/state-export-client`**: README rewritten — quick-start now covers both the outer-envelope path (`verifiedStateExportFetch`) and the inner-receipt path (`verifyInnerSignedReceipts`); programmatic-surface table lists every named export with its role; failure-reasons section covers outer + inner; onchain-anchor consumers (`lookupTransparencyAnchor`, `verifyDeclarationOnchainAnchor`) are documented.

  **`@motebit/verify`**: README extended with a second programmatic code block showing `HardwareVerifierBundleConfig` (custom bundle IDs, custom RP ID, custom root PEM overrides, revocation snapshot) — the surface a third-party verifier needs to wire motebit-flavor verification against forked or federated builds.

  **`@motebit/verifier`**: README extended to document `verifySkillDirectory` (path-to-skill-directory → result, for skill bundles shipped as a tree rather than a single file).

  **`@motebit/crypto-appattest` / `-tpm` / `-webauthn` / `-android-keystore`**: each README now carries a "Lower-level primitives" section listing the bare-metal verifier entries (`verifyAppAttestReceipt`, `verifyTpmQuote`, `verifyWebAuthnAttestation`, `verifyAndroidKeystoreAttestation`), parsers, format-string constants, security-level / verified-boot-state literals, and the pinned vendor-root PEM identifiers exported for `HardwareVerifierBundleConfig` override. Same shape across all four leaves — sibling consistency holds.

  Doctrine surfaces synced in the same pass: `apps/docs/content/docs/concepts/public-surface.mdx` now lists `@motebit/state-export-client` in the Apache-2.0 publish set (was previously omitted from the bulleted list despite the count saying 11); `apps/docs/content/docs/operator/architecture.mdx` extends the package's one-liner to mention the v1.1 inner-receipt verifier.

  Structural lock added: `check-readme-public-exports` (drift-defense #91) — every named value export from a publish-surface package's `src/index.ts` MUST appear as a word in that package's `README.md`. `WAIVED_EXPORTS` registers acknowledged debt (currently 148 entries across `@motebit/protocol` and `@motebit/crypto` — categorical, traceable, ratchet-downward). Adversarial probe in `check-gates-effective` (probe #84). Without this gate, the next minor bump that adds a public export without README mention silently reproduces the 2026-05-11 shape; with it, CI catches the drift in the same commit.

- Updated dependencies [f1ba621]
- Updated dependencies [a5bf96e]
- Updated dependencies [1f5b8aa]
- Updated dependencies [45aff03]
- Updated dependencies [891a11b]
- Updated dependencies [f083b7a]
- Updated dependencies [f4aa40d]
- Updated dependencies [f9fd8f2]
- Updated dependencies [a2daccd]
- Updated dependencies [f174164]
- Updated dependencies [5851a24]
- Updated dependencies [5286de2]
- Updated dependencies [c47251c]
- Updated dependencies [b4c38fb]
- Updated dependencies [ea6dc4d]
- Updated dependencies [88d8550]
- Updated dependencies [4bb65d8]
- Updated dependencies [22b6a39]
- Updated dependencies [b7f79b2]
- Updated dependencies [b42cee1]
- Updated dependencies [9c39980]
- Updated dependencies [3f2e370]
- Updated dependencies [e383c63]
- Updated dependencies [eeebf19]
- Updated dependencies [9def0cd]
- Updated dependencies [91299fd]
- Updated dependencies [7ba2761]
- Updated dependencies [c243dd2]
- Updated dependencies [7b87916]
- Updated dependencies [b0f38a8]
- Updated dependencies [f78a82a]
- Updated dependencies [28added]
- Updated dependencies [0c6196c]
- Updated dependencies [ee5f70f]
- Updated dependencies [ef49992]
  - @motebit/protocol@1.3.0
  - @motebit/crypto@1.3.0

## 1.0.4

### Patch Changes

- e0860a8: README cleanup — drop the `Related` section bullet pointing at `@motebit/crypto-play-integrity`.

  The package was deprecated 2026-04-26, removed from the monorepo 2026-05-03, and the final published artifact (`@motebit/crypto-play-integrity@1.1.3`) carries an npm registry-level deprecation pointing at `@motebit/crypto-android-keystore`. The npm-shipping READMEs of the three sibling crypto-leaves still listed it as a deprecated-but-current sibling, which is no longer accurate — the package is gone from the monorepo and registry-deprecated across all 5 published versions. This patch ships clean READMEs to npm so a reader landing on any sibling's npm page sees the four canonical platform leaves only (`crypto-appattest`, `crypto-android-keystore`, `crypto-tpm`, `crypto-webauthn`) without a stale link to a removed package.

  No code changes; no API changes; just README prose. The `crypto-appattest` package's `CLAUDE.md` rule 5 (sibling-list naming) and the `crypto-tpm` package's `CLAUDE.md` rule 3 (cross-platform error-shape note) were also corrected to drop "future Play Integrity" / "deprecated `@motebit/crypto-play-integrity` for one minor cycle" prose; those CLAUDE.md changes are workspace-internal documentation, not part of the npm tarball, so they don't expand this patch's surface beyond the README cleanup itself.

## 1.0.3

### Patch Changes

- Updated dependencies [c29e767]
  - @motebit/crypto@1.2.1

## 1.0.2

### Patch Changes

- Updated dependencies [355b719]
- Updated dependencies [08592c0]
- Updated dependencies [c8c6312]
- Updated dependencies [e1d86f2]
- Updated dependencies [64bc630]
- Updated dependencies [74042b2]
- Updated dependencies [44d25cd]
- Updated dependencies [0233325]
- Updated dependencies [79dd661]
- Updated dependencies [fe0996e]
- Updated dependencies [25ba977]
- Updated dependencies [374a960]
- Updated dependencies [9e80887]
- Updated dependencies [a2ce037]
- Updated dependencies [4d05d70]
- Updated dependencies [98c1273]
- Updated dependencies [87e2f17]
- Updated dependencies [2a48142]
- Updated dependencies [cabf61d]
- Updated dependencies [9b4a296]
  - @motebit/crypto@1.2.0
  - @motebit/protocol@1.2.0

## 1.0.1

### Patch Changes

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

- Updated dependencies [a428cf9]
- Updated dependencies [26f38c4]
- Updated dependencies [8405782]
- Updated dependencies [950555c]
- Updated dependencies [9923185]
- Updated dependencies [9858c14]
  - @motebit/protocol@1.1.0
  - @motebit/crypto@1.1.0

## 1.0.0

### Major Changes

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

### Minor Changes

- d969e7c: Ship `@motebit/crypto-appattest` — the Apple App Attest chain verifier. Verifies a `HardwareAttestationClaim` with `platform: "device_check"` by decoding Apple's CBOR attestation object, chain-verifying the leaf + intermediate against the pinned Apple App Attestation Root CA, checking the `1.2.840.113635.100.8.2` nonce-binding extension against `SHA256(authData || clientDataHash)`, and asserting `authData.rpIdHash === SHA256(bundleId)`. Apache-2.0 Layer 2 permissive-floor leaf — metabolizes `@peculiar/x509` + `cbor2` while `@motebit/crypto` stays permissive-floor-pure.

  `@motebit/crypto::verifyHardwareAttestationClaim` now accepts an optional `HardwareAttestationVerifiers` record; consumers wire `deviceCheckVerifier(...)` from `@motebit/crypto-appattest` into `verify(cred, { hardwareAttestation: { deviceCheck } })` to enable App Attest verification. Unwired platforms fail-closed with a named-missing-adapter error. The dispatcher's return type is now `HardwareAttestationVerifyResult | Promise<HardwareAttestationVerifyResult>` — the SE path remains synchronous; injected adapters may return a Promise.

  Mobile mint path now cascades App Attest → Secure Enclave → software via the new `expo-app-attest` native module (iOS `DCAppAttestService`, Android stub). The canonical composer `composeHardwareAttestationCredential` and the drift gates stay unchanged — every surface still delegates VC envelope + eddsa-jcs-2022 signing to the single source of truth.

### Patch Changes

- Updated dependencies [bce38b7]
- Updated dependencies [9dc5421]
- Updated dependencies [ceb00b2]
- Updated dependencies [8cef783]
- Updated dependencies [e897ab0]
- Updated dependencies [1690469]
- Updated dependencies [c64a2fb]
- Updated dependencies [bd3f7a4]
- Updated dependencies [54158b1]
- Updated dependencies [d969e7c]
- Updated dependencies [009f56e]
- Updated dependencies [25b14fc]
- Updated dependencies [3539756]
- Updated dependencies [28c46dd]
- Updated dependencies [620394e]
- Updated dependencies [4eb2ebc]
- Updated dependencies [85579ac]
- Updated dependencies [2d8b91a]
- Updated dependencies [f69d3fb]
- Updated dependencies [e17bf47]
- Updated dependencies [58c6d99]
- Updated dependencies [54e5ca9]
- Updated dependencies [3747b7a]
- Updated dependencies [db5af58]
- Updated dependencies [1e07df5]
  - @motebit/crypto@1.0.0
  - @motebit/protocol@1.0.0
