# create-motebit Changelog

## 1.2.14

### Patch Changes

- a676f33: Outbound tools are refused on every path while a session is medical, financial or secret, whatever the provider (outbound-sensitivity containment, increment A0).

  The refusal used to be a wrapper on the AI loop's tool registry only, and it let an on-device provider through. `invokeLocalTool`, `executeToolGated`, the approval resume, the attached surface and every serve path called the raw registry, so an outbound tool's handler ran at Medical. It is now one hook installed on the runtime's tool registry, before the money guard: effective sensitivity ≥ Medical and `outbound !== false` ⇒ refuse. The model's location and the tool's destination are independent boundaries, so the provider-sovereign carve-out stays only on the AI-call boundary.

  - **Behaviour change (motebit):** on-device users lose outbound tools while elevated (web search, read_url, delegation, MCP tools), in the loop and everywhere else. A tool that does not declare `outbound` counts as outbound and is refused while elevated. External and MCP tools are always outbound, even when their definition says `false`.
  - **`motebit serve`:** a served tool executes under the request's served principal. Every HTTP caller, including a static or pluggable bearer whose caller identity is undefined, is a foreign caller and gets a content-free refusal that never reveals the owner's tier or provider mode.
  - The refusal is returned, never thrown, and is recorded as denied, not failed: the AI loop's and `invokeLocalTool`'s receipts, the approval resume's receipt, a `serve --direct` task receipt, and the execution ledger. A refused money tool spends no ceiling and no nonce, and a foreign caller's refusal names neither the tier nor the money meter.
  - **`@motebit/protocol`:** the `ToolDefinition.outbound` doc now states the enforced rule (absent counts as outbound; external tools are forced to `true`). The type is unchanged; making the field required is a deferred major.
  - **`create-motebit`:** the scaffolded `fetch_url` example declares `outbound: true` and `echo` declares `outbound: false`.

- a9717ce: A seed-backup acknowledgment is never carried onto a new identity, and the backup status never reports an old seed as covering a different key or identity.

  - **Carried acknowledgments.** Some writes replace the identity in `~/.motebit/config.json`:
    - a `motebit` first-launch mint;
    - `motebit restore` of another identity;
    - `create-motebit`'s "Overwrite?" path;
    - the desktop's identity switch.

    These writes move the replaced identity's acknowledgment aside into `seed_backup_prior: [{ at, key, motebit_id }]`. It is kept, never deleted, and never treated as current. A restore that records a fresh acknowledgment keeps the fresh one current and keeps the replaced one aside. A stale snapshot saved after the identity changed takes the disk's acknowledgment along with the disk's identity.

  - **Legacy acknowledgments now require one re-confirmation.** An acknowledgment with no bound key is never honoured, whatever the identity file or the clock says. The owner is asked once to re-confirm the recovery seed (`motebit seed reveal`).
  - **The identity is bound too.** A new acknowledgment also records `seed_backed_up_motebit_id`.
    - For another identity it reads "not backed up for this identity", never "retired".
    - "Retired key" is said only for a known earlier key of the same identity.
  - **Reveal race.** `motebit seed reveal` re-reads the config before recording. If the identity or key changed while the seed was on screen, nothing is recorded, and it says so.
  - **Keychain wording.** `motebit keychain enroll` uses the same wording as the other readers.

  Sibling: `seed-backup-not-carried-ignored.md`.

## 1.2.13

### Patch Changes

- ce129e1: `create-motebit rotate` signs its key-succession record through a guarded canonicalizer (the inlined mirror of `@motebit/crypto`'s `canonicalJsonForSigning`): a succession `reason` holding an unpaired UTF-16 surrogate is refused before signing instead of being signed in a form with no UTF-8 encoding (spec/execution-ledger-v1.md §11.4).
- 0ab2e3d: The published package now includes its own `CHANGELOG.md`. Until now the `files` allowlist left it out, so npm, yarn and the CDN mirrors showed no changelog, or the repository's root changelog, which stops at 0.3.0. No code changed.

## 1.2.12

### Patch Changes

- Bundles `@motebit/crypto` 4.0.1.

## 1.2.11

_1.2.10 is reserved by the pending main release train, so this security release takes 1.2.11._

### Patch Changes

- ad08627: **Security release.** The scaffold now pins `@motebit/crypto` to the patched `^4.0.0` line (and the `--agent` scaffold pins the patched `motebit` CLI). Projects scaffolded by 1.2.9 and earlier depend on `@motebit/crypto@^3.x`, which cannot reach 4.0.0 and resolves to an affected version; upgrade that dependency to `^4.0.0` by hand. The generated `verify.js` calls only `verify()`, whose behavior is unchanged.

## 1.2.9

### Patch Changes

- 67574f9: Refuse the interactive path when stdin is not a terminal. Running `create-motebit` (scaffold, `--agent`, or `rotate`) without a TTY and without `--yes` used to print the first prompt, create nothing, and exit 0. It now exits 1 with a one-line message pointing at `--yes` and `MOTEBIT_PASSPHRASE`.
- 67574f9: Refuse the interactive path when stdin is not a terminal. Previously a CI or piped run printed the first prompt and exited 0 having created nothing; it now exits 1 with a message pointing to `--yes` and `MOTEBIT_PASSPHRASE`.

## 1.2.8

### Patch Changes

- 9e32cf9: `create-motebit` writes the same `config.json` the `motebit` CLI keeps its identity key in, so it now obeys the same three rules — for the operator's `~/.motebit/config.json` and for a scaffolded agent's own `<agent>/.motebit/config.json`.

  - **Absence is not damage.** A config that exists but cannot be read is refused rather than read as empty. That mattered twice over: the guard that refuses to replace an existing identity decides from `motebit_id` alone, so an unreadable config looked like a fresh machine and was overwritten.
  - **Damage is never overwritten.** With `--force`, the scaffold proceeds and the damaged bytes are kept as `config.json.clobbered-<time>` first; without it, it refuses and changes nothing.
  - **Atomic and owner-only.** Configs (including the scaffolded agent's, which holds its only key copy and was written world-readable) are staged `0600`, fsynced and renamed into place; a pre-existing world-readable config is narrowed to `0600` when read.

  `create-motebit rotate` no longer has a failure point that loses a key. Before any file that names or holds a key is replaced, the current config (the old key) is kept as `config.json.pre-rotation-<time>` and the next config (the new key) is written as `config.json.rotation-next-<time>`, both `0600`. Only then are `motebit.md.backup`, `motebit.md` and the config replaced, each atomically; on success the next-config copy is removed and the old key's copy is KEPT (see the build-3 changeset). If a step fails, the command says which key `motebit.md` names, where each key is held, and the one `mv` that finishes the job (naming the config's real path, so a symlinked config keeps its link). The rotated file is verified before anything is written. (Previously an interrupted rotate could leave `motebit.md` naming a key whose private half existed nowhere.)

  The agent-identity guard now applies to interactive runs too: `create-motebit <dir> --agent` refuses when `<dir>/.motebit/config.json` already exists, unless `--force`. With `--force` — here and when a guided scaffold replaces an existing identity — the replaced config is kept as `config.json.clobbered-<time>` before anything is written.

  Deliberate edges: a symlinked config is replaced at the file it points to (the link survives), and every preserved copy is of the real file's bytes (a byte copy created `0600` from the start; a hard link only for a file this process cannot read), never a second name for the symlink; a config readable by group or others is narrowed to `0600` when read, even if that was deliberate; an empty config is damage, not a first run.

- 9e32cf9: Key-file durability, build 3 (`docs/proposals/key-file-durability-v1.md`, lane A).

  - **`create-motebit rotate` refuses an identity with a relay configured** (`sync_url`, a pinned `relay_public_key`, or `MOTEBIT_SYNC_URL`) and points at `motebit rotate`: this command never talks to a relay, so it would move the key locally while the relay kept the old one. It also refuses while a `motebit rotate` is in flight (`pending-rotation.json`) or an earlier `create-motebit rotate` left its new key stranded in `config.json.rotation-next-*`.
  - **The retired key is kept.** After a successful rotation the old key stays at `config.json.pre-rotation-<time>` (`0600`) and the command says so. The founder's ruling: a retired key is erased only after a relay accepted the succession, which this command cannot know.
  - **No lost update.** Writes compare the identity against what was read and take the same `config.json.lock` the `motebit` CLI takes: a save that does not change the identity keeps a newer key another process committed; a replacement decided on a state that no longer exists is refused.
  - **Replacing an identity keeps its rotation in flight.** A guided replace or `--agent --force` moves the replaced identity's `pending-rotation.json` aside as `pending-rotation.json.clobbered-<time>` instead of leaving it for the next `motebit rotate` to delete.
  - **`motebit.md`** files (project, agent, `~/.motebit` snapshot) are written atomically, and one that names another identity is kept as `motebit.md.clobbered-<time>`. An agent's key is written before the files that name it.
  - A damaged config readable by others is narrowed to `0600` by the read that refuses it; a config symlink whose target is missing is refused, never replaced; preserved copies are byte copies; config directories are created `0700`.

  A kept copy is refused, rather than attempted, when the file to keep cannot be resolved at all (a dangling or looping link, or nothing there): nothing is changed.

  An identity-changing config write also keeps a replaced `motebit_id` / `device_id` / `device_public_key`, and a stale config lock is broken atomically.

  The config lock identifies a lock by its content (`<pid> <nonce>`), never its inode (Linux reuses inodes); a holder releases only its own lock.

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

- 7f1e3ce: Export `preflightRotationFunds` from the rotate module as a test seam, so a shared conformance-vector suite can hold the inlined rotation-funds preflight to the same decisions as `@motebit/encryption`'s `checkRotationFunds`. No behaviour change.
- 97f0838: Key rotation refuses while the old address holds value or the relay holds an open obligation to it, unless explicitly acknowledged; a derived settlement address moves with the key. A motebit's Solana address IS its current Ed25519 identity key, and a rotation retires that key — the CLI erases it once the relay records the rotation — so rotating with SOL, USDC or any SPL token at the old address, or with a withdrawal or P2P payment still headed there, was a permanent loss with no warning.

  What is enforced: `motebit rotate` reads, before anything is minted, written ahead, submitted or erased, (a) the old address's on-chain SOL and SPL token balances and (b) the relay's open obligations to that address — `pending` / `processing` (including freeze-held) withdrawals whose destination is it, and P2P tasks admitted with it as the worker leg and not yet verified — through a new authenticated read, `GET /api/v1/agents/:motebitId/rotation-obligations?from=<key>` (`account:balance` audience, first-person; `RELAY_ROUTE_AUDIENCES` gains it). It refuses when either shows value, naming the address, each holding and each obligation with its remedy (move the funds off first; cancel or let a withdrawal complete; let a P2P task settle and verify), or `--abandon-funds`. A read that fails refuses too (fail-closed) unless `--abandon-funds` is given, so an emergency rotation of a compromised key stays possible. The relay never rewrites a withdrawal destination or an admitted task's pay-to address (that would be the relay creating destination authority); it only moves a `settlement_address` / listing `pay_to_address` that is derived from the retired key. `npx create-motebit rotate` reads on-chain holdings the same way; it refuses outright for any identity with a relay configured, so it has no relay obligations to read.

  Server-side backstop (chosen: record, not refuse): `applySuccession` reads the same obligations before it writes, returns them as `open_obligations` (in the `/rotate-key` response) and logs them (`succession.open_obligations_to_retired_key`) for every door, including an acknowledged rotation, a guardian recovery and the register door. It does not refuse: a signed acknowledgment field on the succession record would be a wire-format change to a signed artifact, out of scope for this round.

  Deferred, not covered: the window between the balance / obligations read and the erase (a deposit, sweep or new obligation landing in between); token-account rent and stake / nonce authorities held by the old key are not counted as value; an automatic sweep of the old address to the new one. `@motebit/crypto`'s `signGuardianRecoverySuccession` now documents that a recovery cannot reach funds at the old key's address (they stay recoverable only with the old key).

## 1.2.7

### Patch Changes

- d36f52d: The scaffolded agent no longer carries a relay API token. `.env.example` drops `MOTEBIT_API_TOKEN`, and the generated README's "Authentication for the relay" section now describes what the runtime actually does: the agent introduces its key through the relay's public bootstrap endpoint on first boot, mints a short-lived Ed25519-signed token per call bound to the audience each route expects, and verifies the relay-signed `task:dispatch` admission token on paid tasks. The operator's master token never leaves the relay, so a worker has nothing to hold. Next-step hints and the project-tree summary are updated to match.

## 1.2.6

### Patch Changes

- 083867e: README fleet audit: correct every published-package README against the shipped bytes.

  Highlights: the CLI README now documents the recovery arc (`motebit restore`, `motebit seed`), the `grant` standing-delegation family, `id`/`wallet`, and the `--sovereign`/`--pay-new-agents` delegate flags; `@motebit/state-export-client` fixes a wrong first parameter on `verifyManifestAgainstBytes` (raw header string, not a parsed manifest); `create-motebit`'s agent quick start adds the required `MOTEBIT_PASSPHRASE`; `@motebit/crypto-appattest` fixes a non-JCS canonical-body example that produced the wrong digest when reproduced; `@motebit/crypto` drops a function removed at 3.0.0 and documents the hardware-attestation leaf family; `@motebit/protocol`'s example now typechecks; false zero-dependency claims corrected (sdk, verifier); `@motebit/verifier` is consistently described as library-only with `@motebit/verify` as the CLI; all relative repo links replaced with absolute URLs that survive npm rendering.

  An adversarial review pass then corrected two overstated scoring claims (android-keystore StrongBox, webauthn attestation_kind — both fields are surfaced but informational today), a wrong flag name (`skills audit --event-type`, also fixed in the CLI's own usage string), and an under-documented `deviceCheckContext` parameter on `verifyHardwareAttestationClaim`.

## 1.2.5

### Patch Changes

- 84fad0f: Internal cleanup: remove no-op type assertions flagged by typescript-eslint 8.65 (`no-unnecessary-type-assertion`), monorepo-wide. Type-level only — no runtime or API change. Where an assertion was masking a real hazard (`no-base-to-string` on unknown payload fields), the site now narrows with a typeof guard instead.

## 1.2.4

### Patch Changes

- 5a9da0b: Forward-compat crypto argument handling: WebCrypto calls (digest/importKey/encrypt/deriveBits) wrap their `Uint8Array` args in `new Uint8Array(...)` so they present an ArrayBuffer-backed `BufferSource`. Behavior-preserving (identical bytes); makes the scaffolding CLI compile cleanly under newer `@types/node` (the generic `Uint8Array<ArrayBufferLike>` change) while remaining valid on the current Node 22 runtime.

## 1.2.3

### Patch Changes

- 30bcb64: Fix the generated agent's entry-point guard being symlink-fragile.

  `makeAgentEntrypoint` emitted `const isMainModule = process.argv[1] === fileURLToPath(import.meta.url)` into every scaffolded agent's `src/index.ts`. Launched through a symlink (a global bin, `npx`), `process.argv[1]` is the link while `import.meta.url` is the realpath, so the compare is false, the `if (isMainModule)` serve-spawn never fires, and the agent silently never starts — the same class as the `@motebit/verify` 1.7.7 and `relay-key` entry-guard sev-1s found in the same sibling audit.

  The guard now compares realpaths (`realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])`), so the agent starts when launched through any path. Recursion prevention is preserved: when `motebit serve --tools <path>` re-imports the file for its tool defs, `argv[1]` is the `motebit` binary (a different realpath), so the guard is correctly false. The existing scaffold regression test (which read the generated file and asserted the _fragile_ pattern — a test coupled to the bug) is updated to lock the realpath-robust pattern and assert the fragile one is gone.

## 1.2.2

### Patch Changes

- c0faba1: Recalibrate coverage thresholds for the vitest-4 `coverage-v8` measurement change. vitest 4's coverage-v8 counts branches/statements more granularly than v2 (notably JSX/conditional branches in render-heavy code), so measured coverage dropped across the workspace even though the actual tests and source are unchanged — the ruler changed, not the code. This is a forced consequence of the vitest-4 security upgrade (closed critical GHSA-5xrq-8626-4rwp; cannot be reverted without re-opening the CVE, and coverage-v8 must match the vitest major). Each failing threshold is set to its new v4-measured floor; passing thresholds are untouched.

  This is a one-time recalibration to a new measurement tool, not a relaxation of the testing bar — the same tests cover the same code. The recalibrated thresholds are a temporary floor: they should be raised back toward the prior targets as coverage improves under the new tool. Money/identity-path packages all stayed ≥80% after recalibration (crypto branches 85, crypto-appattest statements 86, etc.), so none crossed the `coverage-graduation.json` <80% raise-by trigger. Doctrine: `docs/doctrine/foundational-tool-adoption.md` (vitest-4 worked example).

- 882b392: Upgrade the test runner from vitest 2.1.9 to 4.1.8 (with @vitest/coverage-v8), closing critical advisory GHSA-5xrq-8626-4rwp (Vitest UI server arbitrary file read/execute, fixed in 4.1.0). This is a dev-dependency change only — no runtime, API, or wire-format change to any published package; the bump is recorded as a patch because each package's published `package.json` devDependencies move to vitest ^4.1.8.

  vitest 4 bundles vite (^6 || ^7 || ^8), so the existing vite-^6 surfaces, jsdom 25, and @types/node ^22 are unchanged. Test-only migration fallout was handled in the same change: `ViteUserConfig` rename in the shared config, typed-mock assignability under v4 (`vi.fn()` now `Mock<Procedure|Constructable>`), constructor mocks converted from arrows to `function` (v4 disallows `new` on arrow mock implementations), the removed `environmentMatchGlobs` replaced by the per-file `@vitest-environment` directive, and an explicit `dist/` test-exclude restored for the one config-less package (vitest 4's default `exclude` no longer covers `dist/`).

## 1.2.1

### Patch Changes

- 8ee9db6: Migrate to `@noble/curves` v2 + `@noble/hashes` v2 (and `@noble/ed25519` 3.1.0). v2 reorganized the entrypoints (`sha256`/`sha512` → `@noble/hashes/sha2.js`; `p256` → `@noble/curves/nist.js`) and renamed APIs (`utils.randomPrivateKey` → `randomSecretKey`; `sign()` returns encoded bytes with an explicit `{ format }` instead of a Signature object, so DER is requested via `{ format: "der" }`). Internal-only: signing/hashing/verification output is byte-identical (Ed25519/SHA-2/P-256 are standards), no public API change.

## 1.2.0

### Minor Changes

- cd697f4: New identities are now minted **sovereign by default**: `motebit_id` is the UUIDv8 commitment to the genesis key (`sha256(pubkey)`) instead of a random UUIDv7. The id↔key binding is therefore self-certifying — a verifier (e.g. receipt.computer) confirms it offline with no operator — and recoverable from the genesis seed, while rotation still works via succession. Existing identities are unaffected (their random UUIDv7 ids keep working); only freshly-generated identities are sovereign. The device_id stays a random UUIDv7.

## 1.1.3

### Patch Changes

- 454f329: Scaffolded agents are now self-contained, and `--direct` mode produces a minimal tool surface.

  A cold-walk of the published `create-motebit@1.1.2` against the README's "What you see:" block surfaced two architectural drifts that this changeset closes.

  **`create-motebit` — agent identity is local, not global.** The `--agent` scaffold path now writes the encrypted private key to `<agent>/.motebit/config.json` instead of the operator's global `~/.motebit/`. The scaffolded entrypoint pins `MOTEBIT_CONFIG_DIR=<agent>/.motebit` on the spawned `motebit serve` so the runtime reads THIS agent's identity, not whatever sits at the operator's path. The agent directory becomes portable: copy it to another machine, set `MOTEBIT_PASSPHRASE`, run. The identity-clobber gate moves from "global ~/.motebit has an identity" to "this agent dir already has its own .motebit/config.json" — same safety property, scoped correctly. `.gitignore` template now excludes `.motebit/` since it carries the encrypted key.

  **`motebit` — `CONFIG_DIR` honours `MOTEBIT_CONFIG_DIR`.** The runtime previously hardcoded `~/.motebit/`; it now reads `process.env["MOTEBIT_CONFIG_DIR"]` first and falls back to `~/.motebit/` when unset. Operator usage (`motebit relay up`, `motebit run`, etc.) doesn't set the env var, so behavior is unchanged for them. The scaffolded-agent flow above sets it explicitly.

  **`motebit` — `--direct` skips runtime-injected builtin tools.** `buildToolRegistry` previously registered ~12 builtins (memory, fs, web search, time, ...) regardless of mode. With `--direct`, the user has declared "no AI loop, run only my tools" — injecting builtins on top of that breaks the principle of least surprise and means a freshly scaffolded agent advertises a 12-tool MCP surface where the README claims 2. The factory now returns an empty registry when `config.direct` is true; the daemon's `--tools <path>` loader is the only thing that adds entries. Operator console doesn't pass `--direct`, so it keeps all builtins.

  **`create-motebit` — onboarding chain actually loads `.env` at runtime.** The scaffolded `package.json`'s `dev`/`start`/`self-test` scripts now use `node --env-file=.env` (Node ≥ 20.6 native, no dependency added). Without this flag, the `.env` file the user creates from `.env.example` was wallpaper — Node never read it, so `MOTEBIT_PASSPHRASE` set there never reached the runtime, decrypt failed, `motebit_task` stayed disabled. The `.env.example` template's `MOTEBIT_PASSPHRASE` field now leads with a `REQUIRED` comment naming the failure mode. Scaffold success message and the per-agent README's "First run" snippet both call out the passphrase step explicitly. Engines floor moved to `>=20.6.0` so npm warns at install time when Node is too old.

  **Existing 1.1.2-scaffolded agents continue to work** — their identity sits in `~/.motebit` and the runtime's fallback resolves there when the env var is unset. New scaffolds use the local pattern. The two coexist; no migration required for in-the-wild agents. (1.1.2-scaffolded agents that lacked the `--env-file=.env` flag will continue to expect `MOTEBIT_PASSPHRASE` in the shell rather than `.env` — same as before; this fix improves only newly-scaffolded agents.)

  **Migration note (motebit @ minor bump).** `--direct` mode previously exposed a runtime tool registry of ~12 builtins (memory, fs, web search, time, ...). That surface was an accident of `buildToolRegistry` running unconditionally — never documented in the README, never appeared in `--help`, never specified. `--direct` now returns an empty registry; the only tools an agent in direct mode sees are those it loaded explicitly via `--tools <path>`. If you were unwittingly relying on the old 12-tool surface, drop `--direct` to run with the full AI-loop runtime (which keeps all builtins, including write/exec tools when `--operator` is also set).

  **Verified end-to-end** with a _user-following-README_ cold-walk (no shell env exports beyond `MOTEBIT_PASSPHRASE` at scaffold creation; `cp .env.example .env`, edit passphrase value in `.env`, `npm run dev`): scaffold succeeds, `.motebit/` lands in the agent dir, global `~/.motebit/config.json` mtime untouched, `npm run dev` produces output that matches the README's "What you see:" block exactly:

  ```
  Identity: 019d...
  Tool loaded: fetch_url
  Tool loaded: echo
  Agent task handler enabled (direct mode — no LLM)
  Tools loaded: fetch_url, echo
  MCP server running on http://localhost:3100 (StreamableHTTP). 2 tools exposed.
  Policy: ambient mode.
  ```

  **`motebit` — self-sovereign agent registration finally works.** The relay's `/api/v1/agents/*` middleware always accepted two auth shapes: an operator master token, OR a self-signed device token verified against the agent's own registered public key (`audience: "admin:query"`). The `.env.example` claim "Anonymous agents can register and serve for free" was always architecturally correct — the implementation gap was that `daemon.ts` only sent `Bearer ${masterToken}` when a master token existed, never minting the self-signed alternative even though `createSignedToken` was already imported and used elsewhere in the same file (self-test, WebSocket auth). The fix is two coordinated steps the relay already supports: call `/api/v1/agents/bootstrap` first (unauthenticated, idempotent — registers the agent's `(motebit_id, device_id, public_key)` so the relay knows which key to verify against), then mint a 24h `admin:query` signed token and use it as Bearer for `/register` and the heartbeat setInterval. Operator master token, when present, still wins. Result: `Registered with relay: https://relay.motebit.com` lands on first run for every cold-walked scaffolded agent, no `MOTEBIT_API_TOKEN` required. The 24h expiry is wider than the per-call 5-min default to cover the heartbeat window; agents running longer than 24h need restart (or a follow-up to mint per-heartbeat tokens).

  **Three of three architectural claims now hold under the user-following-README cold-walk** — tools count, decrypt-success, relay-registration. The path from `npm create motebit my-agent --agent` → `cd my-agent && npm install` → `cp .env.example .env` → set `MOTEBIT_PASSPHRASE` → `npm run dev` produces output that matches the README's "What you see:" block exactly, with no relay 401, no decrypt-failed warning, no surplus runtime tools. Self-containment, self-sovereign auth, and minimal tool surface are all real properties of the v1 scaffold instead of partially-true ones.

## 1.1.2

### Patch Changes

- 98bea3e: Fix test assertion that coupled create-motebit's own version to the
  `@motebit/crypto` version pinned in scaffold output. The pre-fix
  release.yml run failed at `Test published packages`:

  ```text
  AssertionError: expected '^1.1.0' to be '^1.1.1'
    Expected: "^1.1.1"
    Received: "^1.1.0"
  ```

  The assertion `expect(pkg.dependencies["@motebit/crypto"]).toBe(\`^${VERSION}\`)`asserted the scaffolded crypto pin equals create-motebit's own`PKG.version`. That coupling held by accident before the fix in the
prior commit because the misnamed `**VERIFY_VERSION**` constant made
  all three pinned versions identical to crypto's. After the fix, each
  package pins its actual published version (crypto 1.1.0, sdk 1.0.1,
  motebit 1.0.1, create-motebit's own version independent).

  Test now reads `@motebit/crypto`'s package.json directly and asserts
  the scaffold pins `^${CRYPTO_VERSION}` — same source of truth tsup uses
  to inject `__CRYPTO_VERSION__` at build time. Decouples the test from
  the coincidence.

  48/48 create-motebit tests pass.

## 1.1.1

### Patch Changes

- 7268650: Fix scaffold-emitted version pins for `@motebit/sdk` and `motebit`. The
  1.1.0 release shipped a misconfigured tsup constant: `__VERIFY_VERSION__`
  was misnamed (the variable read `@motebit/crypto`'s version, not
  `@motebit/verify`'s) and was reused for three packages on different
  release cadences. After the 2026-04-27 release: `@motebit/crypto` minor
  to 1.1.0, `@motebit/sdk` patch to 1.0.1, `motebit` patch to 1.0.1 — but
  the scaffold emitted `^1.1.0` for all three. `npm install` failed with
  `ETARGET No matching version found for @motebit/sdk@^1.1.0` — the
  post-publish smoke test caught this immediately.

  Replaces the single misnamed `__VERIFY_VERSION__` constant with three
  correctly-named per-package constants (`__CRYPTO_VERSION__`,
  `__SDK_VERSION__`, `__MOTEBIT_VERSION__`) read from each package's
  `package.json` at tsup-build time. Each scaffold-emitted dep now pins
  the actual published version of the package it names.

  Verified: `node create-motebit dist/index.js test-agent --agent --yes`
  produces `package.json` with `@motebit/sdk: ^1.0.1` and
  `motebit: ^1.0.1` (matching what shipped). `npm install` in the
  scaffolded project resolves cleanly.

  Adds `@motebit/sdk` and `motebit` to create-motebit's devDependencies
  (`workspace:*`) so the tsup build can `require.resolve` them
  deterministically across pnpm workspace hoisting variations.

## 1.1.0

### Minor Changes

- eb843d3: `create-motebit --agent` scaffold is now actually runnable.

  The published `--agent` path was structurally broken in two independent ways, both at 100% reproduction rate, both silent because release.yml's smoke test only exercised the default (identity-only) scaffold. Found in the 2026-04-25 first-time-user walkthrough of the agent path.

  What was broken:
  1. **`npm run build` failed immediately** with three TypeScript errors: `Cannot find module 'node:fs'`, `'node:path'`, `'node:child_process'`. The agent scaffold's `src/index.ts` imports Node built-ins, but the scaffold's `package.json` did not include `@types/node` in `devDependencies` and the `tsconfig.json` had no `types` array — so TypeScript couldn't resolve the type declarations and bailed before ever producing `dist/`.
  2. **The entrypoint recursively spawned `motebit serve` forever.** `motebit serve --tools <path>` re-imports the agent's compiled entrypoint to discover tool definitions. Without a main-module guard, that re-import re-executed the spawn block at module top level, spawning another `motebit serve`, which re-imported, spawning another, recursive. 12 spawns in 8 seconds before manual kill. The agent never registered with the relay, never accepted a task, never did anything.

  What changed:
  - Added `@types/node ^22.0.0` to the agent scaffold's `devDependencies`. Build now compiles cleanly on a fresh checkout.
  - Added a main-module guard to the rendered `src/index.ts` using `process.argv[1] === fileURLToPath(import.meta.url)`. The spawn block now fires only when the file is executed directly (`npm run dev`, `node dist/index.js`); re-importing the file as a tool source returns the default export without side effects.
  - Updated the agent scaffold's `package.json` `verify` script to use `npx -p @motebit/verify motebit-verify motebit.md`, matching the next-steps fix already shipped for the default scaffold.
  - Three new regression tests in `index.test.ts` assert: `@types/node` is in devDependencies, the entrypoint contains the main-module guard pattern with `execFileSync` inside the guard block, and the `verify` script uses the canonical `@motebit/verify` invocation.
  - Extended `.github/workflows/release.yml`'s post-publish smoke to also exercise the `--agent` path: scaffolds, installs, builds, and imports `dist/index.js` as a module (the import would hang or fail without the main-module guard). The default-scaffold smoke remains as the first stage. Both stages run with isolated `MOTEBIT_CONFIG_DIR`s so the smoke can never affect a real motebit identity.

  Migration: none. Existing agents already running locally are unaffected (they presumably have `@types/node` installed). The fix is purely scaffold-side.

- 85fb31f: `create-motebit` refuses to clobber an existing identity in `--yes` mode without explicit `--force`.

  Previously, `npx create-motebit my-agent --yes` silently overwrote the top-level fields of `~/.motebit/config.json` (`motebit_id`, `device_id`, `device_public_key`, `cli_encrypted_key`) if a motebit identity already existed there. The interactive path prompts about this; the non-interactive path did not. Discovered as gap #2 of the 2026-04-25 first-time-user walkthrough — running the CI-style smoke on a developer machine clobbered the user's real identity.

  What changed:
  - `--yes` mode now calls `assertNoExistingIdentity()` before generating; if `motebit_id` is populated in the resolved config (`MOTEBIT_CONFIG_DIR` or `~/.motebit/`), it errors with a message naming both escape hatches.
  - New `--force` flag for explicit replacement.
  - Error message points at `MOTEBIT_CONFIG_DIR=/tmp/foo` for isolated smoke runs and `--force` for intentional re-scaffolding.
  - The gate applies to both the default scaffold and `--agent` mode.
  - Interactive mode is unchanged — it already prompts the user about existing identities and that path was correct.

  Three new regression tests in `index.test.ts` assert: the gate fires and the existing config file is unchanged byte-for-byte; `--force` overrides and merges the new identity over preserved non-identity fields; `--agent --yes` also enforces the gate.

  Migration: automation that relied on `--yes` silently overwriting must add `--force`. CI smokes that run in fresh containers (no pre-existing config) are unaffected — release.yml's smoke test path is one such consumer and continues to work without changes.

  Also: the scaffold's "Next steps" output now points users at `npx -p @motebit/verify motebit-verify motebit.md` (gap #4 from the same walkthrough — the unscoped `npx motebit-verify` returns 404 because the package is published as `@motebit/verify`).

### Patch Changes

- 16e450b: `create-motebit` scaffold polish — READMEs, prestart safety, agent verify next-step.

  **Bump level**: patch. Each item here is a repair (the `npm start` clean-checkout failure, the agent next-steps inconsistency, the default-scaffold's verify-script invocation pointing at a non-canonical path) plus the README addition which the doctrine explicitly classifies as patch-shaped ("doc, comment, README, or test changes"). The package's eventual published version still becomes `create-motebit@1.1.0` — the `--force` changeset shipped earlier in the same release train is the load-bearing minor; this changeset rides that bump without manufacturing a second one.

  Three smaller gaps from the 2026-04-25 first-time-user walkthroughs (default + agent paths) batched into one polish pass:

  **Gap #5 / #A5 — both scaffolds now write a `README.md`.** The "Next steps" output only existed on stdout; closing the terminal lost the instructions. The README is the durable record. Includes the canonical verify commands, the directory contents, the relay-auth model, and pointers to docs + the-stack-one-layer-up doctrine.

  **Gap #A6 — agent scaffold's `package.json` adds a `prestart: "tsc"` hook.** Running `npm start` on a clean checkout used to bail with `Cannot find module dist/index.js`. The prestart hook makes `npm start` build first automatically — npm's canonical pattern for "build before start." `start` itself stays a single-line `node dist/index.js` invocation suitable for production runners that pre-build separately.

  **Gap #A7 — agent scaffold's "Next steps" output adds a `npm run verify` line.** Default scaffold included this; agent scaffold dropped it. New users had no canonical pointer to verify the agent's `motebit.md` signature before putting it on the network. Now both paths are consistent.

  **Default scaffold's `verify` script** also updated to use `npx -p @motebit/verify motebit-verify motebit.md` (matching the agent scaffold and the next-steps output already updated in the previous commit). Replaces the previous `npx create-motebit verify motebit.md` — both work, but the canonical CLI invocation is what users see in next-steps and READMEs everywhere else.

  Three new regression tests:
  - `default scaffold writes a README documenting verify commands and motebit_id`
  - `agent scaffold writes a README and includes prestart for npm start safety`
  - `agent scaffold's next-steps output includes a verify step`

  48/48 create-motebit tests pass. End-to-end verified locally: scaffold, install, build, verify, run all clean.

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

## 0.3.1

### Patch Changes

- [`cc5faa4`](https://github.com/motebit/motebit/commit/cc5faa4044e3c441a40c2da8a56eebcdd8a9994c) Thanks [@hakimlabs](https://github.com/hakimlabs)! - Harden build: switch to tsup for robust shebang injection, inject version strings at build time to eliminate drift, bundle all dependencies into single zero-dep output.

All notable changes to `create-motebit` are documented here. For full project history, see the [root changelog](../../CHANGELOG.md).

## [0.3.0] - 2026-03-13

### Changed

- Uses `@motebit/crypto@0.3.0` with DID and bundle verification support

## [0.2.0] - 2026-03-10

### Changed

- Published to npm with provenance

## [0.1.2] - 2026-03-09

### Fixed

- Dependency on unpublished package; use `@motebit/crypto` directly

## [0.1.1] - 2026-03-09

### Fixed

- License corrected from Community License to MIT

## [0.1.0] - 2026-03-08

### Added

- `npm create motebit` CLI scaffolder for generating signed agent identities
- Ed25519 keypair generation and `motebit.md` file creation
- Interactive prompts for agent name, description, and capabilities
- MIT licensed
