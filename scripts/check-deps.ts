/**
 * Architectural dependency enforcement for the Motebit monorepo.
 *
 * Ten checks:
 *   1. No circular dependencies between @motebit/* packages
 *   2. No imports from internal paths (@motebit/foo/src/* or /dist/*)
 *   3. Layer ordering — lower layers cannot depend on higher layers
 *   4. Export surface — every package with src/ must have src/index.ts
 *   5. Undeclared dependencies — every @motebit/* import must be in package.json
 *   6. package.json field order — name, version, license, private for private packages
 *   7. tsconfig.json references — must match production @motebit/* dependencies
 *   8. No license text in source files — license lives in package.json, not headers
 *   9. Permissive purity — permissive-floor packages must not import from BSL packages
 *  10. Permissive export surface — permissive-floor packages must export only types, enums,
 *      branded casts, and constants (no algorithms)
 *
 * Identifiers track the architectural role (PERMISSIVE_*), not the specific license instance
 * (Apache-2.0 today). The role is load-bearing; the instance is replaceable. Same pattern as
 * cryptosuite agility — one SuiteId registry, multiple underlying suites.
 *
 * Exit code 1 on any violation. Designed to run in CI before typecheck.
 */

import { readdirSync, readFileSync, existsSync, statSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

// ── Layer map ──────────────────────────────────────────────────────────
// Layer N may depend on layers 0..N-1 (production) or 0..N (devDependencies).
// Apps/services are Layer 5 and may depend on anything.

const LAYER: Record<string, number> = {
  // Layer 0 — Foundation (Apache-2.0, zero internal deps). The protocol-
  // reference surface: types, primitives, algebra. Anyone
  // implementing motebit in any language consumes this layer as the
  // open standard. Permissive license is load-bearing — a BSL
  // package at Layer 0 would break the sovereignty invariant
  // ("anyone can implement"). See docs/doctrine/protocol-model.md.
  "@motebit/protocol": 0,
  "@motebit/sdk": 0,
  "@motebit/crypto": 0,
  // Node built-ins only: the commit-signature leaf @motebit/verify bundles.
  "@motebit/crypto-openpgp": 0,

  // Layer 1 — Primitives (depend only on Layer 0)
  // The published Apache-2.0 verification libraries: each depends only on
  // `@motebit/protocol` + `@motebit/crypto` (both layer 0), so layer 1 is their
  // measured layer, not a courtesy. Previously parked at 6 and unenforced (#544).
  "@motebit/verifier": 1,
  "@motebit/state-export-client": 1,
  "create-motebit": 1,
  "@motebit/voice": 1,
  "@motebit/encryption": 1,
  "@motebit/gradient": 1,
  "@motebit/event-log": 1,
  "@motebit/policy": 1,
  "@motebit/tools": 1,
  "@motebit/semiring": 1,
  "@motebit/policy-invariants": 1,
  "@motebit/wallet-solana": 1,
  "@motebit/circuit-breaker": 1,
  "@motebit/runtime-host": 1,
  "@motebit/sqlite-migrations": 1,
  "@motebit/settlement-rails": 1,
  "@motebit/evm-rpc": 1,
  "@motebit/virtual-accounts": 1,
  "@motebit/deposit-detector": 1,
  "@motebit/treasury-reconciliation": 1,
  "@motebit/self-knowledge": 1,
  "@motebit/wire-schemas": 1,

  // Layer 2 — Engines (depend on Layer 0–1)
  "@motebit/crypto-android-keystore": 2,
  "@motebit/crypto-appattest": 2,
  "@motebit/crypto-tpm": 2,
  "@motebit/crypto-webauthn": 2,
  "@motebit/market": 2,
  "@motebit/behavior-engine": 2,
  "@motebit/state-vector": 2,
  "@motebit/render-engine": 2,
  "@motebit/memory-graph": 2,
  "@motebit/core-identity": 2,
  "@motebit/sync-engine": 2,
  "@motebit/mcp-client": 2,
  "@motebit/relay-client": 2,
  "@motebit/identity-file": 2,
  "@motebit/skills": 2,

  // Layer 3 — Lower composites (depend on Layer 0–2)
  // The `motebit-verify` CLI aggregator: bundles the layer-2 platform
  // attestation leaves on top of the layer-1 verifier. Layer 3 is the lowest
  // layer that admits those deps (#544).
  "@motebit/verify": 3,
  "@motebit/privacy-layer": 3,
  "@motebit/ai-core": 3,
  "@motebit/mcp-server": 3,
  "@motebit/surface-kit": 3,

  // Layer 4 — Upper composites (depend on Layer 0–3)
  "@motebit/persistence": 4,
  "@motebit/planner": 4,
  "@motebit/reflection": 4,

  // Layer 5 — Orchestrator
  "@motebit/runtime": 5,
  "@motebit/browser-persistence": 5,
  "@motebit/panels": 5,

  // Layer 6 — Application-tier libraries (packages that sit above the
  // orchestrator but are still libraries, not apps).
  "@motebit/molecule-runner": 6,
};

/**
 * The application tier — `apps/*` and `services/*`, which may depend on any
 * layer. Deliberately unenforced: an app IS the top of the DAG.
 *
 * It sits ABOVE the seven package layers (0–6) rather than being one of them.
 * That distinction is the fix for #544. `APP_LAYER` used to be `6`, and both
 * layer checks are written as `... && effectiveLayer !== APP_LAYER` — so every
 * package EXPLICITLY mapped to 6 silently inherited the app tier's exemption
 * and received zero layer enforcement. That bucket was not only apps: it held
 * `@motebit/verifier`, `@motebit/verify` and `@motebit/state-export-client` —
 * three PUBLISHED Apache-2.0 libraries, one of which (`verifier`) external
 * consumers build against under the `check-api-surface` guarantee. An
 * accidental `@motebit/runtime` production dependency added to `verifier` would
 * not have been caught.
 *
 * The proof was already in the tree: `@motebit/verify` had production
 * dependencies on `@motebit/verifier` and `@motebit/state-export-client`, all
 * three at layer 6. A same-layer production dependency fails anywhere else in
 * the DAG and is not on `SAME_LAYER_PROD_ALLOWED`; it passed only because the
 * check never ran for these packages.
 *
 * Those three now carry their TRUE layers (measured from their actual
 * dependencies, not asserted): `verifier` and `state-export-client` depend only
 * on layer 0, so they are layer 1; `verify` depends on the layer-2 platform
 * attestation adapters, so it is layer 3. `create-motebit` likewise needed only
 * layer 1. `@motebit/molecule-runner` genuinely belongs at 6 (it depends on the
 * layer-5 runtime) and is now ENFORCED there rather than exempt.
 *
 * Keeping this sentinel strictly above every package layer is what makes the
 * "7 architectural layers" claim in README / architecture.mdx true: seven
 * enforced package layers (0–6), with applications on top.
 */
const APP_LAYER = 7;

// Permissive-floor packages (Apache-2.0 today) — must not import from BSL packages,
// must export only types. The platform-attestation adapters sit on the permissive
// floor because each one answers "how is this artifact verified?" against a published
// public trust anchor (Apple root, Google JWKS, vendor TPM roots, FIDO roots) — the
// permissive side of the protocol-model boundary test. Motebit-canonical composition
// (bundle IDs, RP IDs, the CLI shape) stays BSL in @motebit/verify, which aggregates
// these four leaves.
const PERMISSIVE_PACKAGES = new Set([
  "@motebit/protocol",
  "@motebit/sdk",
  "@motebit/crypto",
  "create-motebit",
  "@motebit/verifier",
  "@motebit/verify",
  "@motebit/state-export-client",
  "@motebit/crypto-android-keystore",
  "@motebit/crypto-appattest",
  "@motebit/crypto-openpgp",
  "@motebit/crypto-tpm",
  "@motebit/crypto-webauthn",
]);

// Permissive-floor packages allowed to import from other permissive-floor packages only
// (plus external deps). create-motebit is bundled (tsup) so devDeps are inlined — but
// only permissive-floor deps allowed. @motebit/verifier ships unbundled and depends on
// @motebit/crypto at runtime.
const PERMISSIVE_IMPORT_ALLOWED = new Set([
  "@motebit/protocol",
  "@motebit/sdk",
  "@motebit/crypto",
  "create-motebit",
  "@motebit/verifier",
  "@motebit/verify",
  "@motebit/state-export-client",
  "@motebit/crypto-android-keystore",
  "@motebit/crypto-appattest",
  "@motebit/crypto-openpgp",
  "@motebit/crypto-tpm",
  "@motebit/crypto-webauthn",
]);

// Allowlisted non-trivial exported functions in permissive-floor packages.
// These are reviewed and confirmed safe: branded casts, parse/verify utilities.
// Any new function export in a permissive-floor package requires explicit allowlisting here.
const PERMISSIVE_ALLOWED_FUNCTIONS: Record<string, Set<string>> = {
  "@motebit/protocol": new Set([
    // Branded ID casts
    "asMotebitId",
    "asDeviceId",
    "asNodeId",
    "asGoalId",
    "asEventId",
    "asConversationId",
    "asPlanId",
    "asAllocationId",
    "asSettlementId",
    "asListingId",
    "asProposalId",
    "isDepositableRail",
    "isWithdrawableRail",
    "isBatchableRail",
    // Semiring algebra — protocol-level primitives (open standard)
    "productSemiring",
    "recordSemiring",
    "mappedSemiring",
    "optimalPaths",
    "optimalPath",
    "transitiveClosure",
    "optimalPathTrace",
    "trustLevelToScore",
    "trustAdd",
    "trustMultiply",
    "composeTrustChain",
    "joinParallelRoutes",
    // Cryptosuite registry — pure type guard + lookup over a frozen record
    "isSuiteId",
    "getSuiteEntry",
    // Content-digest algorithm — pure type guard over a frozen union (evidence-provenance)
    "isDigestAlgorithm",
    // Why a run's evidence pointer was withheld — pure type guard over a
    // frozen union, same shape as `isDigestAlgorithm` above
    "isRunEvidenceWithheldReason",
    // Tool-mode taxonomy — pure sort-priority lookup over a closed union
    "toolModePriority",
    // Sensitivity ladder algebra — pure math over the closed
    // SensitivityLevel enum. The ladder is interop law (every
    // implementation must agree on which tier dominates which);
    // hosting the math here lets every consumer derive comparison
    // decisions from one canonical source. Past trigger as of
    // 2026-05-07: rankSensitivity had three local copies + a
    // fourth-shaped table in policy-invariants.
    "rankSensitivity",
    "maxSensitivity",
    "sensitivityPermits",
    // Drag-drop perception — pure default-target resolver over a closed union
    "resolveDropTarget",
    // Money primitives — interop law for integer-unit accounting. Pure
    // algebra over numbers (Math.round + multiply/divide); two
    // reference precisions cover USDC-grade ledger work and Stripe-grade
    // fiat. The canonical converter family every motebit ledger and
    // settlement rail routes through; `scripts/check-money-boundary.ts`
    // forbids inline copies in money-touching packages.
    "toMicro",
    "fromMicro",
    "toCents",
    "fromCents",
    // Exact decimal-dollar string → integer micro-units (or null): a pure
    // grammar check plus BigInt arithmetic, no float, no I/O. The boundary
    // parse for a typed amount (CLI `--budget`) where a malformed value must
    // refuse rather than convert to NaN.
    "parseDollarsToMicro",
    // P2P settlement fee math — pure integer micro-unit algebra over a float
    // rate. Interop law on the money path: the relay's settlement validator
    // and the delegator client that builds the proof must compute the fee
    // identically (a one-micro disagreement rejects the proof), so the formula
    // is hosted here as the single canonical source consumed by both sides.
    "computeP2pFeeMicro",
    // Cross-operator federated P2P fee-from-budget split (§7.1) — same interop-law
    // rationale: origin relay validator + delegator client must agree leg-by-leg.
    "computeFederatedFeeSplit",
    // Conserving (net, fee) → whole-micro rounding for the relay-custody lane.
    // Same money-algebra category as the two above: pure, deterministic, no
    // I/O. Rounding the legs independently breaks `net + fee === gross` on 5%
    // of grosses, and the recorded pair is signed dispute-grade history feeding
    // the treasury reconciler — so the conserving form is hosted here with the
    // sibling fee math rather than inlined at each relay call site.
    "roundSettlementSplitMicro",
    // base58btc codec — pure, chain-agnostic byte → string encoding (Bitcoin
    // alphabet; shared by Solana addresses, IPFS CIDv0, etc.). Same category as
    // the money converters above: deterministic byte math, no I/O, no chain
    // awareness. Hosting it here lets the runtime derive a sovereign address
    // (`base58Encode(ed25519_pubkey)`) without depending on a settlement-rail
    // package. NOT a Solana primitive — the "address = base58(pubkey)" knowledge
    // stays at the call site.
    "base58Encode",
    // Fixed-width hex decode — pure deterministic byte math, fail-closed on
    // malformed input. The single shared prelude to the identity-binding checks
    // in wallet-solana and the rail-agnostic runtime, so the "address = base58
    // derivation of key" invariant has ONE decoder, not a per-package copy.
    "hexToBytes32",
    // Token audiences — pure type guard over a frozen closed-union
    // registry. Same shape as `isSuiteId` above.
    "isTokenAudience",
    // Relay route → audience — pure lookup over the frozen
    // `RELAY_ROUTE_AUDIENCES` table (segment match, no I/O). The table is
    // wire law (spec/auth-token-v1.md §5); clients must resolve the audience
    // a route verifies from it rather than guess (#827).
    "relayRouteAudience",
    // Event-log vocabulary — pure type guard over the frozen
    // `ALL_EVENT_TYPES` array. The sixth registered closed registry
    // per docs/doctrine/registry-pattern-canonical.md. Same shape as
    // `isSuiteId` / `isTokenAudience`.
    "isEventType",
    // Settlement-mode vocabulary — pure type guard over the frozen
    // `ALL_SETTLEMENT_MODES` array. The seventh registered closed
    // registry per docs/doctrine/registry-pattern-canonical.md.
    // Same shape as `isEventType`.
    "isSettlementMode",
    // Settlement-asset vocabulary — pure type guard over the frozen
    // `ALL_SETTLEMENT_ASSETS` array. Sub-phase A of the asset-
    // pluggability commitment per docs/doctrine/off-ramp-as-user-action.md;
    // promotes to the 8th registered registry per
    // docs/doctrine/registry-pattern-canonical.md on second-asset
    // consumer. Same shape as `isSettlementMode`.
    "isSettlementAsset",
    // Agent-revocation reason vocabulary — pure type guard over the
    // frozen `ALL_AGENT_REVOCATION_REASONS` array. The ninth registered
    // closed registry per docs/doctrine/registry-pattern-canonical.md.
    // Same shape as `isSettlementMode`.
    "isAgentRevocationReason",
    // Eval-kind vocabulary — pure type guard over the frozen
    // `ALL_EVAL_KINDS` array (EvalAttestation measurement families).
    // The eleventh registered closed registry per
    // docs/doctrine/registry-pattern-canonical.md; the fail-closed
    // wire-intake consumer is verifyEvalAttestation in @motebit/crypto.
    // Same shape as `isSettlementMode`.
    "isEvalKind",
    // Memory-source provenance vocabulary — pure type guard over the
    // frozen `ALL_MEMORY_SOURCES` array. The tenth registered closed
    // registry per docs/doctrine/registry-pattern-canonical.md.
    // Same shape as `isSettlementMode`.
    "isMemorySource",
    // Accrual (leverage) kind guard — pure type guard over the frozen
    // `ALL_ACCRUAL_KINDS`. A structural-lock LOCAL closed union (felt
    // leverage attributions are owner-facing and never synced), not a
    // registered wire registry. Doctrine: docs/doctrine/felt-accumulation.md.
    "isAccrualKind",
    // Commitment-bond structural guard — pure shape check over the
    // BondCommitment fields (NOT signature/binding validity, which is
    // @motebit/crypto's verifyBondCommitment). An anti-sybil staked signal;
    // doctrine: docs/doctrine/commitment-bond.md.
    "isBondCommitment",
    // Machine roster (docs/doctrine/machine-roster.md) — structural guards
    // for the two sovereign-signed membership artifacts. Pure shape checks:
    // no I/O, no decision; signature verification lives in @motebit/crypto.
    "isHostEnrollment",
    "isHostRetirement",
    // Well-formed Unicode for signed artifacts (spec/execution-ledger-v1.md
    // §11.4): pure string repair / code-point-safe truncation, no decision —
    // the canonical-bytes family beside canonical JSON. Producers call them
    // before hashing and signing so no receipt carries an unpaired surrogate.
    "toWellFormedText",
    "truncateWellFormed",
  ]),
  "@motebit/crypto": new Set([
    // Artifact verification (original verify package)
    "verify",
    "verifyIdentityFile",
    "parse",
    // Signing primitives
    "canonicalJson",
    "bytesToHex",
    "hexToBytes",
    "toBase64Url",
    "fromBase64Url",
    "base58btcEncode",
    "base58btcDecode",
    "didKeyToPublicKey",
    "publicKeyToDidKey",
    "hexPublicKeyToDidKey",
    "hash",
    "sha256",
    "generateKeypair",
    "ed25519Sign",
    "ed25519Verify",
    "getPublicKeyBySuite",
    "createSignedToken",
    "verifySignedToken",
    "parseScopeSet",
    "isScopeNarrowed",
    // Artifact signing
    "signExecutionReceipt",
    "verifyExecutionReceipt",
    "verifyReceipt",
    "verifyReceiptVerdict",
    // Pure flattening of a verifyReceipt result — the one nested walk both receipt CLIs read.
    "collectReceiptTreeErrors",
    "verifyDelegationTokenVerdict",
    "verifyEvidenceProvenance",
    "isFullyVerified",
    "signSovereignPaymentReceipt",
    "verifyReceiptChain",
    "verifyReceiptSequence",
    "signDelegation",
    "verifyDelegation",
    "verifyDelegationChain",
    "signStandingDelegation",
    "verifyStandingDelegation",
    "verifyTokenAgainstGrant",
    "signDelegationRevocation",
    "verifyDelegationRevocation",
    "findGrantRevocation",
    "subjectBindingDigest",
    "verifySubjectBinding",
    "signKeySuccession",
    "signGuardianRecoverySuccession",
    "verifyKeySuccession",
    "verifySuccessionChain",
    "verifyKeyBindingAtTime",
    "identityLogLeaf",
    "verifyIdentityBindingAnchored",
    "deriveSovereignMotebitId",
    "verifySovereignBinding",
    "verifyMigratingKeyBinding",
    "verifyPairingIdentityBinding",
    "identityVerifyOutcome",
    "signGuardianRevocation",
    "verifyGuardianRevocation",
    "signCollaborativeReceipt",
    "verifyCollaborativeReceipt",
    // Credential signing
    "signVerifiableCredential",
    "verifyVerifiableCredential",
    "signVerifiablePresentation",
    "verifyVerifiablePresentation",
    "issueGradientCredential",
    "issueReputationCredential",
    "issueTrustCredential",
    "createPresentation",
    // Credential anchoring (credential-anchor-v1.md §3, §5.2)
    "computeCredentialLeaf",
    "verifyCredentialAnchor",
    // Skill signing + verification (skills-v1.md §5)
    "canonicalizeSkillManifestBytes",
    "canonicalizeSkillEnvelopeBytes",
    "signSkillManifest",
    "signSkillEnvelope",
    "verifySkillManifest",
    "verifySkillManifestDetailed",
    "verifySkillEnvelope",
    "verifySkillEnvelopeDetailed",
    "decodeSkillSignaturePublicKey",
    // Bundle-shape full verify (envelope sig + body hash + per-file
    // hashes). Pure, browser-safe; the canonical primitive every
    // surface-level skill verifier delegates to (CLI directory walker
    // and motebit.com/skills both end up here). No I/O, no policy —
    // the shape on either side of the call is identical.
    "verifySkillBundle",
    // Merkle inclusion-proof primitive (extracted from credential-anchor
    // for reuse in witness-omission disputes). Pure, browser-safe.
    "verifyMerkleInclusion",
    // Content-artifact provenance — C2PA-shape manifest signature
    // over arbitrary content bytes + producer identity + invocation
    // context. Same canonical-JSON + Ed25519 + suite-dispatch pattern
    // as `signExecutionReceipt` / `signSkillManifest`. Closes the
    // self-attesting-system gap for state-export and future generated
    // artifacts. See `docs/doctrine/nist-alignment.md` §8.
    "signContentArtifact",
    "verifyContentArtifact",
    // Witness-omission dispute (retention phase 4b-3) — sign + verify +
    // canonicalization. Permissive-floor primitive for Path A quorum
    // accountability on append_only_horizon certs.
    "canonicalizeWitnessOmissionDispute",
    "signWitnessOmissionDispute",
    "verifyWitnessOmissionDispute",
  ]),
};

// ── Types ──────────────────────────────────────────────────────────────

interface PkgInfo {
  name: string;
  dir: string;
  deps: string[]; // @motebit/* production dependencies
  devDeps: string[]; // @motebit/* dev dependencies
  exports: Record<string, unknown> | undefined;
}

// ── Helpers ────────────────────────────────────────────────────────────

function discoverPackages(): PkgInfo[] {
  const dirs = ["packages", "apps", "services"];
  const result: PkgInfo[] = [];

  for (const base of dirs) {
    const absBase = join(ROOT, base);
    if (!existsSync(absBase)) continue;
    for (const entry of readdirSync(absBase)) {
      const pkgJson = join(absBase, entry, "package.json");
      if (!existsSync(pkgJson)) continue;
      const pkg = JSON.parse(readFileSync(pkgJson, "utf-8")) as Record<string, unknown>;
      const name = pkg.name as string | undefined;
      if (!name) continue;

      const allDeps = pkg.dependencies as Record<string, string> | undefined;
      const allDevDeps = pkg.devDependencies as Record<string, string> | undefined;

      result.push({
        name,
        dir: join(absBase, entry),
        deps: Object.keys(allDeps ?? {}).filter(isWorkspacePkg),
        devDeps: Object.keys(allDevDeps ?? {}).filter(isWorkspacePkg),
        exports: pkg.exports as Record<string, unknown> | undefined,
      });
    }
  }
  return result;
}

/**
 * Is this dependency name one of ours?
 *
 * The three workspace-visible shapes are the `@motebit/*` scope, the
 * `create-motebit` scaffolder, and the bare `motebit` CLI (`apps/cli`,
 * BUSL-1.1). The last one used to be missing here, which made it invisible to
 * the cycle check, the layer check AND the permissive-purity check at once
 * (#544) — `BUNDLED_PACKAGES` already knew the name, so this read as an
 * oversight rather than a decision. `packages/create-motebit/package.json`
 * carries `"motebit": "workspace:*"` in devDependencies: a permissive-floor
 * package with a previously undetectable edge to a BSL one.
 */
function isWorkspacePkg(name: string): boolean {
  return name.startsWith("@motebit/") || name === "create-motebit" || name === "motebit";
}

/** Extract the workspace package name from an import specifier. */
function extractPkgName(specifier: string): string | null {
  if (specifier === "create-motebit") return "create-motebit";
  // Exact name or a subpath import of the CLI — but never a merely
  // name-prefixed third-party package such as `motebit-foo`.
  if (specifier === "motebit" || specifier.startsWith("motebit/")) return "motebit";
  const m = /^(@motebit\/[^/]+)/.exec(specifier);
  return m ? m[1] : null;
}

/** Extract sub-path from an import specifier (e.g., "browser" from "@motebit/ai-core/browser"). */
function extractSubPath(specifier: string): string | null {
  if (specifier === "create-motebit") return null;
  const m = /^@motebit\/[^/]+\/(.+)$/.exec(specifier);
  return m ? m[1] : null;
}

/** Get declared sub-path export keys from a package's exports field. */
function getDeclaredSubPaths(exports: Record<string, unknown> | undefined): Set<string> {
  const paths = new Set<string>();
  if (!exports) return paths;
  for (const key of Object.keys(exports)) {
    if (key === ".") continue;
    // "./browser" → "browser", "./dist/*" → wildcard (skip)
    const sub = key.replace(/^\.\//, "");
    if (sub.includes("*")) continue; // wildcards are not allowed — they undermine boundary enforcement
    paths.add(sub);
  }
  return paths;
}

/** Recursively collect all .ts/.tsx files under a directory, excluding node_modules and dist. */
function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  if (!existsSync(dir)) return files;

  function walk(d: string): void {
    for (const entry of readdirSync(d)) {
      if (entry === "node_modules" || entry === "dist" || entry === ".next" || entry === ".turbo")
        continue;
      const full = join(d, entry);
      const stat = statSync(full);
      if (stat.isDirectory()) {
        walk(full);
      } else if (/\.tsx?$/.test(entry) && !entry.endsWith(".d.ts")) {
        files.push(full);
      }
    }
  }
  walk(dir);
  return files;
}

/** Extract all @motebit/* import specifiers from a source file. */
function extractImports(
  filePath: string,
): Array<{ specifier: string; line: number; typeOnly: boolean }> {
  const content = readFileSync(filePath, "utf-8");
  const results: Array<{ specifier: string; line: number; typeOnly: boolean }> = [];
  const lines = content.split("\n");

  // Track multi-line `import type { ... } from "..."` blocks. The line
  // carrying the `from` clause is what matches the @motebit/* regex,
  // but the `import type` keyword sits on an earlier line for any
  // import the prettier multi-line wrap touches. Single-pass state
  // machine: enter `inTypeImportBlock` on a bare `import type {`, exit
  // on the matching `}` line, mark every `from` match in between as
  // type-only.
  let inTypeImportBlock = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Single-line case: `import type { ... } from "..."` on one line.
    const singleLineTypeImport = /^\s*import\s+type\s/.test(line);

    // Multi-line entry: `import type {` with no closing brace on the
    // same line (prettier wraps when the imported-symbol list is long).
    if (!inTypeImportBlock && /^\s*import\s+type\s*\{/.test(line) && !line.includes("}")) {
      inTypeImportBlock = true;
    }

    const isTypeImport = singleLineTypeImport || inTypeImportBlock;

    // Match: import ... from "@motebit/...", a bare side-effect
    // `import "@motebit/..."` (no `from`, still loads the module),
    // require("@motebit/..."), import("@motebit/...")
    const patterns = [
      /^\s*import\s+['"](@motebit\/[^'"]+)['"]/g,
      /from\s+['"](@motebit\/[^'"]+)['"]/g,
      /from\s+['"](create-motebit)['"]/g,
      /require\(\s*['"](@motebit\/[^'"]+)['"]\s*\)/g,
      /import\(\s*['"](@motebit\/[^'"]+)['"]\s*\)/g,
    ];
    for (const pattern of patterns) {
      let match;
      while ((match = pattern.exec(line)) !== null) {
        results.push({ specifier: match[1], line: i + 1, typeOnly: isTypeImport });
      }
    }

    // Multi-line exit: the closing `}` of an `import type { ... }` block
    // (typically followed by ` from "..."` on the same line, but
    // tolerate either form).
    if (inTypeImportBlock && line.includes("}")) {
      inTypeImportBlock = false;
    }
  }
  return results;
}

function isTestFile(filePath: string): boolean {
  return (
    filePath.includes("__tests__") || filePath.endsWith(".test.ts") || filePath.endsWith(".spec.ts")
  );
}

/**
 * Auto-generated TS modules may carry committed data containing verbatim
 * license tokens or import-shaped substrings (e.g., a README code fence
 * showing `import { verify } from "@motebit/crypto"` lands as a data
 * string in a corpus index). These are DATA, not imports — the generator,
 * not a human, owns the file. Checks that scan header/source text should
 * skip these.
 */
const AUTOGEN_BANNER = /AUTO-GENERATED|@generated/i;

function isAutoGenerated(filePath: string): boolean {
  const content = readFileSync(filePath, "utf-8");
  const header = content.split("\n").slice(0, 20).join("\n");
  return AUTOGEN_BANNER.test(header);
}

// ── Checks ─────────────────────────────────────────────────────────────

const violations: string[] = [];

function fail(check: string, msg: string): void {
  violations.push(`[${check}] ${msg}`);
}

// Check 1: Circular dependencies (DFS)
function checkCircularDeps(packages: PkgInfo[]): void {
  const graph = new Map<string, string[]>();
  for (const pkg of packages) {
    graph.set(pkg.name, pkg.deps);
  }

  const visited = new Set<string>();
  const stack = new Set<string>();

  function dfs(node: string, path: string[]): void {
    if (stack.has(node)) {
      const cycleStart = path.indexOf(node);
      const cycle = path.slice(cycleStart).concat(node);
      fail("circular", `Cycle detected: ${cycle.join(" → ")}`);
      return;
    }
    if (visited.has(node)) return;

    visited.add(node);
    stack.add(node);

    for (const dep of graph.get(node) ?? []) {
      if (graph.has(dep)) {
        dfs(dep, [...path, node]);
      }
    }

    stack.delete(node);
  }

  for (const name of graph.keys()) {
    dfs(name, []);
  }
}

// Check 2: No internal path imports
function checkInternalImports(packages: PkgInfo[]): void {
  // Build map of allowed sub-paths per package
  const allowedSubPaths = new Map<string, Set<string>>();
  for (const pkg of packages) {
    allowedSubPaths.set(pkg.name, getDeclaredSubPaths(pkg.exports));
  }

  for (const pkg of packages) {
    const srcDir = join(pkg.dir, "src");
    if (!existsSync(srcDir)) continue;

    for (const file of collectSourceFiles(srcDir)) {
      for (const imp of extractImports(file)) {
        const subPath = extractSubPath(imp.specifier);
        if (!subPath) continue;

        const targetPkg = extractPkgName(imp.specifier);
        if (!targetPkg) continue;

        // Check if this sub-path is declared in the target's exports
        const allowed = allowedSubPaths.get(targetPkg);
        if (!allowed || !allowed.has(subPath)) {
          const rel = relative(ROOT, file);
          fail(
            "internal-import",
            `${rel}:${imp.line} imports internal path "${imp.specifier}" — ` +
              `only root or declared sub-path exports are allowed`,
          );
        }
      }
    }
  }
}

/** Is this package filesystem-derived into the application tier? */
function isAppDir(dir: string): boolean {
  return dir.includes("/apps/") || dir.includes("/services/");
}

/**
 * DEPENDENCY-side layer exceptions, `consumer->dependency`.
 *
 * `create-motebit` (permissive-floor scaffolder, layer 1) carries a
 * `workspace:*` devDependency on the `motebit` CLI (application tier). It is
 * unused by source today — no import in `src/`, no reference in any script, so
 * tsup inlines nothing — and it long predates this gate being able to see the
 * bare `motebit` name at all (#544). Recorded here as a decision rather than
 * removed, because deleting a dependency from a PUBLISHED package's manifest is
 * a release-affecting change and the deletion policy says a workspace dep is
 * never removed on import analysis alone.
 *
 * The edge is bounded: `checkPermissivePurity` still fails on any real (non
 * type-only) source import of `motebit` from this package, so allowlisting the
 * manifest edge does not allowlist actually using it.
 */
const DEV_DEP_LAYER_ALLOWED = new Set(["create-motebit->motebit"]);

// Check 3: Layer ordering
function checkLayerOrdering(packages: PkgInfo[]): void {
  // Resolve EVERY package to a layer, including the filesystem-derived
  // application tier. Without this, `LAYER[dep]` is `undefined` for any app or
  // service and the dependency is silently skipped — so a library depending on
  // an APPLICATION, the most inverted edge possible, was never checked (#544).
  const layerOfDep = new Map<string, number>();
  for (const p of packages) {
    const l = LAYER[p.name] ?? (isAppDir(p.dir) ? APP_LAYER : undefined);
    if (l !== undefined) layerOfDep.set(p.name, l);
  }

  for (const pkg of packages) {
    const pkgLayer = LAYER[pkg.name];

    // Apps and services are implicitly the application layer
    const isApp = isAppDir(pkg.dir);
    const effectiveLayer = pkgLayer ?? (isApp ? APP_LAYER : undefined);

    if (effectiveLayer === undefined) {
      fail(
        "layer",
        `Package "${pkg.name}" is not registered in the layer map — add it to scripts/check-deps.ts`,
      );
      continue;
    }

    // Production deps must be strictly lower layer.
    // Exception: same-layer re-export deps (sdk re-exports protocol, both Layer 0).
    const SAME_LAYER_PROD_ALLOWED = new Set(["@motebit/sdk->@motebit/protocol"]);
    for (const dep of pkg.deps) {
      const depLayer = layerOfDep.get(dep);
      if (depLayer === undefined) continue; // external or unregistered (caught above)
      if (depLayer >= effectiveLayer && effectiveLayer !== APP_LAYER) {
        const pair = `${pkg.name}->${dep}`;
        if (depLayer === effectiveLayer && SAME_LAYER_PROD_ALLOWED.has(pair)) continue;
        fail(
          "layer",
          `"${pkg.name}" (layer ${effectiveLayer}) depends on "${dep}" (layer ${depLayer}) — ` +
            `production dependencies must be in a strictly lower layer`,
        );
      }
    }

    // Dev deps may be same layer or lower (not higher)
    for (const dep of pkg.devDeps) {
      const depLayer = layerOfDep.get(dep);
      if (depLayer === undefined) continue;
      if (DEV_DEP_LAYER_ALLOWED.has(`${pkg.name}->${dep}`)) continue;
      if (depLayer > effectiveLayer && effectiveLayer !== APP_LAYER) {
        fail(
          "layer",
          `"${pkg.name}" (layer ${effectiveLayer}) has devDependency on "${dep}" (layer ${depLayer}) — ` +
            `devDependencies must not be in a higher layer`,
        );
      }
    }
  }
}

// Check 4: Export surface
function checkExportSurface(packages: PkgInfo[]): void {
  for (const pkg of packages) {
    // Skip apps and services — they don't export
    if (pkg.dir.includes("/apps/") || pkg.dir.includes("/services/")) continue;

    const srcDir = join(pkg.dir, "src");
    if (!existsSync(srcDir)) continue;

    const indexTs = join(srcDir, "index.ts");
    if (!existsSync(indexTs)) {
      fail(
        "export-surface",
        `"${pkg.name}" has src/ but no src/index.ts — every package must export from src/index.ts`,
      );
    }
  }
}

// Packages that bundle workspace deps via tsup — devDependencies are inlined
// at build time, so importing them in production source is correct.
const BUNDLED_PACKAGES = new Set(["motebit", "create-motebit"]);

// Check 5: Undeclared dependencies
function checkUndeclaredDeps(packages: PkgInfo[]): void {
  for (const pkg of packages) {
    const srcDir = join(pkg.dir, "src");
    if (!existsSync(srcDir)) continue;

    const declaredDeps = new Set([...pkg.deps, ...pkg.devDeps]);
    const prodDeps = new Set(pkg.deps);
    const isBundled = BUNDLED_PACKAGES.has(pkg.name);

    for (const file of collectSourceFiles(srcDir)) {
      // Auto-generated files (e.g. @motebit/self-knowledge's corpus) may
      // contain import-shaped strings inside data — code-fence samples
      // from embedded docs. Skip the undeclared-deps scan for them; the
      // generator owns the file, not a human.
      if (isAutoGenerated(file)) continue;
      for (const imp of extractImports(file)) {
        const depName = extractPkgName(imp.specifier);
        if (!depName) continue;
        if (depName === pkg.name) continue; // self-import

        if (!declaredDeps.has(depName)) {
          const rel = relative(ROOT, file);
          fail(
            "undeclared",
            `${rel}:${imp.line} imports "${depName}" but it is not in ${pkg.name}/package.json dependencies`,
          );
        } else if (!isTestFile(file) && !prodDeps.has(depName)) {
          // Non-test file importing a devDependency
          // Allowed cases:
          //   1. Type-only imports (erased at compile time)
          //   2. Bundled packages (tsup inlines devDeps)
          if (imp.typeOnly || isBundled) continue;

          const rel = relative(ROOT, file);
          fail(
            "undeclared",
            `${rel}:${imp.line} imports "${depName}" which is only a devDependency of ${pkg.name} — ` +
              `move it to dependencies or use "import type" if type-only`,
          );
        }
      }
    }
  }
}

// Check 6: package.json field order for private packages
// Canonical order: name, version, license, private, type, main, types
function checkPackageJsonOrder(packages: PkgInfo[]): void {
  for (const pkg of packages) {
    // Skip apps and services
    if (pkg.dir.includes("/apps/") || pkg.dir.includes("/services/")) continue;

    const pkgPath = join(pkg.dir, "package.json");
    const raw = readFileSync(pkgPath, "utf-8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;

    // Only check private packages (published packages have different structure)
    if (!parsed.private) continue;

    const keys = Object.keys(parsed);
    const nameIdx = keys.indexOf("name");
    const versionIdx = keys.indexOf("version");
    const licenseIdx = keys.indexOf("license");
    const privateIdx = keys.indexOf("private");

    if (versionIdx !== -1 && nameIdx !== -1 && nameIdx > versionIdx) {
      fail("pkg-order", `${pkg.name}: "name" must come before "version" in package.json`);
    }
    if (versionIdx !== -1 && licenseIdx !== -1 && licenseIdx < versionIdx) {
      fail("pkg-order", `${pkg.name}: "version" must come before "license" in package.json`);
    }
    if (versionIdx !== -1 && privateIdx !== -1 && privateIdx < versionIdx) {
      fail("pkg-order", `${pkg.name}: "version" must come before "private" in package.json`);
    }

    // Check main/types use ./dist/ prefix
    const main = parsed.main as string | undefined;
    const types = parsed.types as string | undefined;
    if (main && main.startsWith("dist/") && !main.startsWith("./dist/")) {
      fail("pkg-order", `${pkg.name}: "main" should use "./dist/" prefix, got "${main}"`);
    }
    if (types && types.startsWith("dist/") && !types.startsWith("./dist/")) {
      fail("pkg-order", `${pkg.name}: "types" should use "./dist/" prefix, got "${types}"`);
    }
  }
}

// Check 7: tsconfig.json references match production @motebit/* dependencies
function checkTsconfigReferences(packages: PkgInfo[]): void {
  for (const pkg of packages) {
    // Skip apps and services
    if (pkg.dir.includes("/apps/") || pkg.dir.includes("/services/")) continue;

    const tscPath = join(pkg.dir, "tsconfig.json");
    if (!existsSync(tscPath)) continue;

    const tsc = JSON.parse(readFileSync(tscPath, "utf-8")) as Record<string, unknown>;
    const refs = (tsc.references as Array<{ path: string }> | undefined) ?? [];
    const refPaths = new Set(refs.map((r) => r.path.replace("../", "")));

    // Expected: every @motebit/* production dep should have a reference
    const expectedDeps = pkg.deps
      .filter((d) => d.startsWith("@motebit/"))
      .map((d) => d.replace("@motebit/", ""));

    for (const dep of expectedDeps) {
      if (!refPaths.has(dep)) {
        fail(
          "tsconfig-refs",
          `${pkg.name}: tsconfig.json missing reference for production dep "@motebit/${dep}"`,
        );
      }
    }

    // No extra references that aren't production deps
    for (const ref of refPaths) {
      if (!expectedDeps.includes(ref)) {
        fail(
          "tsconfig-refs",
          `${pkg.name}: tsconfig.json has reference "../${ref}" but "@motebit/${ref}" is not a production dependency`,
        );
      }
    }

    // Packages with no @motebit/* deps should have no references
    if (expectedDeps.length === 0 && refs.length > 0) {
      fail(
        "tsconfig-refs",
        `${pkg.name}: tsconfig.json has references but no @motebit/* production dependencies`,
      );
    }
  }
}

// Check 8: No license text in source file headers
function checkNoLicenseInSource(packages: PkgInfo[]): void {
  const licensePattern = /\bBSL[-\s]1\.1\b|\bMIT\s+licens|\bApache\s+Licens/i;

  for (const pkg of packages) {
    const srcDir = join(pkg.dir, "src");
    if (!existsSync(srcDir)) continue;

    for (const file of collectSourceFiles(srcDir)) {
      if (isTestFile(file)) continue;
      if (isAutoGenerated(file)) continue;
      const content = readFileSync(file, "utf-8");
      // Only check the first 20 lines (file header)
      const header = content.split("\n").slice(0, 20).join("\n");
      if (licensePattern.test(header)) {
        const rel = relative(ROOT, file);
        fail(
          "license-in-source",
          `${rel}: license text in source header — license belongs in package.json, not code`,
        );
      }
    }
  }
}

// Check 9: Permissive purity — permissive-floor packages must not import from BSL packages
function checkPermissivePurity(packages: PkgInfo[]): void {
  for (const pkg of packages) {
    if (!PERMISSIVE_PACKAGES.has(pkg.name)) continue;

    // The DECLARED production dependencies, before any source is read.
    //
    // This check used to scan `src/` imports only (#544), so a permissive-floor
    // package could declare a BSL production dependency and stay green for as
    // long as nothing imported it — an edge that ships in the published
    // package.json, is installed by every consumer, and is a licensing fact
    // whether or not any line of code reaches for it. A manifest edge is a
    // commitment; it does not need an import to be real.
    //
    // Production only: devDependencies are a build-time concern and are
    // governed by the layer check (with `DEV_DEP_LAYER_ALLOWED` recording the
    // one sanctioned exception), so checking them here would double-report the
    // same edge under two different names.
    for (const dep of pkg.deps) {
      if (dep === pkg.name) continue;
      if (!PERMISSIVE_IMPORT_ALLOWED.has(dep)) {
        fail(
          "permissive-purity",
          `${pkg.name}/package.json — permissive-floor package "${pkg.name}" declares a production ` +
            `dependency on BSL package "${dep}". A manifest edge ships to every consumer; ` +
            `remove it or add "${dep}" to PERMISSIVE_IMPORT_ALLOWED in scripts/check-deps.ts.`,
        );
      }
    }

    const srcDir = join(pkg.dir, "src");
    if (!existsSync(srcDir)) continue;

    for (const file of collectSourceFiles(srcDir)) {
      if (isTestFile(file)) continue; // tests can import anything
      for (const imp of extractImports(file)) {
        const depName = extractPkgName(imp.specifier);
        if (!depName) continue;
        if (depName === pkg.name) continue; // self-import
        if (imp.typeOnly) continue; // type-only imports are erased at compile time

        if (!PERMISSIVE_IMPORT_ALLOWED.has(depName)) {
          const rel = relative(ROOT, file);
          fail(
            "permissive-purity",
            `${rel}:${imp.line} — permissive-floor package "${pkg.name}" imports BSL package "${depName}". ` +
              `Permissive-floor packages must only import from other permissive-floor packages (or use "import type").`,
          );
        }
      }
    }
  }
}

// Check 10: Permissive export surface — permissive-floor packages must not export unapproved functions
function checkPermissiveExportSurface(packages: PkgInfo[]): void {
  // Check packages that publish typed exports. create-motebit is excluded (bin-only, no library API).
  const CHECKED_PERMISSIVE = ["@motebit/protocol", "@motebit/sdk", "@motebit/crypto"];

  for (const pkg of packages) {
    if (!CHECKED_PERMISSIVE.includes(pkg.name)) continue;

    const indexPath = join(pkg.dir, "src", "index.ts");
    if (!existsSync(indexPath)) continue;
    const content = readFileSync(indexPath, "utf-8");
    const lines = content.split("\n");

    const allowed = PERMISSIVE_ALLOWED_FUNCTIONS[pkg.name] ?? new Set<string>();

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;

      // Match "export function NAME" or "export async function NAME"
      const fnMatch = /^export\s+(?:async\s+)?function\s+(\w+)/.exec(line);
      if (fnMatch) {
        const fnName = fnMatch[1]!;
        if (!allowed.has(fnName)) {
          fail(
            "permissive-export",
            `${pkg.name} src/index.ts:${i + 1} exports function "${fnName}" — ` +
              `permissive-floor packages must export only types, enums, and allowlisted utilities. ` +
              `Move this function to a BSL package or add it to PERMISSIVE_ALLOWED_FUNCTIONS in check-deps.ts.`,
          );
        }
      }

      // Match re-exported non-type names: export { a, b, c } from "..."
      // Skip lines with "export type {" — those are type-only re-exports
      if (/^export\s+type\s/.test(line)) continue;
      const reExportMatch = /^export\s*\{([^}]+)\}\s*from\s/.exec(line);
      if (reExportMatch) {
        const names = reExportMatch[1]!.split(",").map((n) =>
          n
            .trim()
            .split(/\s+as\s+/)
            .pop()!
            .trim(),
        );
        for (const name of names) {
          if (!name || /^[A-Z]/.test(name)) continue; // Skip types/classes/enums (PascalCase)
          if (!allowed.has(name)) {
            fail(
              "permissive-export",
              `${pkg.name} src/index.ts:${i + 1} re-exports function "${name}" — ` +
                `permissive-floor packages must export only types, enums, and allowlisted utilities. ` +
                `Add to PERMISSIVE_ALLOWED_FUNCTIONS in check-deps.ts if intentional.`,
            );
          }
        }
      }
    }
  }
}

// Check 11: Subpath-only imports — a consumer may reach a dual-ring package
// ONLY through its contract subpath, never its root.
//
// `@motebit/render-engine` is two rings in one package: `./spec` is the Ring-1
// contract (types, CANONICAL_SPEC, embodiment-mode contracts — no three.js),
// while the root re-exports the Ring-3 renderer (creature.ts, adapter.ts, …)
// that imports three.js. The interior (`@motebit/runtime`) binds to the
// contract, never the renderer (docs/doctrine/motebit-computer.md "Contract is
// Ring 1; renderer is Ring 3"; docs/doctrine/creature-canon.md). A root import
// silently drags three.js into the runtime's module graph.
//
// Type-only root imports COUNT. `import type` from the root resolves through
// `dist/index.d.ts`, whose re-exports reference `three`'s declarations, so a
// type-only edge still makes the interior's typecheck depend on the renderer
// surface — and every symbol the interior needs already lives in `./spec`, so
// there is no legitimate reason to reach the root. Test files are exempt
// (they are not in the published dist and may exercise the renderer).
const SUBPATH_ONLY_IMPORTS: ReadonlyArray<{
  consumer: string;
  target: string;
  allowedSubPaths: ReadonlySet<string>;
  doctrine: string;
}> = [
  {
    consumer: "@motebit/runtime",
    target: "@motebit/render-engine",
    allowedSubPaths: new Set(["spec"]),
    doctrine: "docs/doctrine/motebit-computer.md",
  },
];

function checkSubpathOnlyImports(packages: PkgInfo[]): void {
  let filesScanned = 0;
  let importsChecked = 0;
  for (const rule of SUBPATH_ONLY_IMPORTS) {
    const pkg = packages.find((p) => p.name === rule.consumer);
    if (!pkg) {
      fail(
        "subpath-only",
        `rule consumer "${rule.consumer}" not found — update SUBPATH_ONLY_IMPORTS`,
      );
      continue;
    }
    for (const file of collectSourceFiles(join(pkg.dir, "src"))) {
      if (isTestFile(file)) continue;
      filesScanned++;
      for (const imp of extractImports(file)) {
        if (extractPkgName(imp.specifier) !== rule.target) continue;
        importsChecked++;
        const subPath = extractSubPath(imp.specifier);
        if (subPath !== null && rule.allowedSubPaths.has(subPath)) continue;
        const allowed = [...rule.allowedSubPaths].map((s) => `${rule.target}/${s}`).join(", ");
        fail(
          "subpath-only",
          `${relative(ROOT, file)}:${imp.line} imports "${imp.specifier}"` +
            `${imp.typeOnly ? " (type-only)" : ""} — ${rule.consumer} may import ` +
            `${rule.target} only via ${allowed}. Repair: change the specifier to ${allowed} ` +
            `(export the symbol from the contract module if missing, without pulling the ` +
            `renderer in); canonical rule: SUBPATH_ONLY_IMPORTS in scripts/check-deps.ts, ` +
            `doctrine ${rule.doctrine}.`,
        );
      }
    }
  }
  console.log(
    `  subpath-only: ${SUBPATH_ONLY_IMPORTS.length} rule(s), ${filesScanned} non-test source file(s) scanned, ` +
      `${importsChecked} target import(s) checked`,
  );
}

// Check for wildcard exports (warnings, not errors)
function warnWildcardExports(packages: PkgInfo[]): void {
  for (const pkg of packages) {
    if (!pkg.exports) continue;
    for (const key of Object.keys(pkg.exports)) {
      if (key.includes("*")) {
        console.warn(
          `  WARN: "${pkg.name}" declares wildcard export "${key}" — ` +
            `this undermines boundary enforcement. Use explicit sub-path exports instead.`,
        );
      }
    }
  }
}

// ── Main ───────────────────────────────────────────────────────────────

console.log("Checking architectural dependencies...\n");

const packages = discoverPackages();
console.log(`  Found ${packages.length} workspace packages\n`);

warnWildcardExports(packages);

checkCircularDeps(packages);
checkInternalImports(packages);
checkLayerOrdering(packages);
checkExportSurface(packages);
checkUndeclaredDeps(packages);
checkPackageJsonOrder(packages);
checkTsconfigReferences(packages);
checkNoLicenseInSource(packages);
checkPermissivePurity(packages);
checkPermissiveExportSurface(packages);
checkSubpathOnlyImports(packages);

if (violations.length === 0) {
  console.log("\n  All architectural checks passed.\n");
  process.exit(0);
} else {
  console.error(`\n  ${violations.length} violation(s) found:\n`);
  for (const v of violations) {
    console.error(`  ERROR ${v}`);
  }
  console.error(
    "\n  Fix: the canonical layer DAG + permissive-floor membership live in the LAYER and\n" +
      "       PERMISSIVE_PACKAGES tables in scripts/check-deps.ts (mirrored in\n" +
      "       apps/docs/content/docs/operator/architecture.mdx).\n" +
      "       • layer/cycle violation — move the offending import down the DAG, or invert the\n" +
      "         dependency; a workspace dep encodes layer membership, so don't just delete it.\n" +
      "       • permissive-floor purity — keep judgment/data out of protocol/crypto/sdk, or add\n" +
      "         the symbol to the gate's allowlist with a reason if it is genuinely floor-pure.\n" +
      "       • tsconfig references — align the package's tsconfig `references` with its deps.\n" +
      "       • subpath-only — import the contract subpath named in the error (SUBPATH_ONLY_IMPORTS).\n",
  );
  process.exit(1);
}
