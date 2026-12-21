/**
 * @motebit/crypto — Protocol cryptography for Motebit artifacts.
 *
 * Sign and verify identity files, execution receipts, verifiable credentials,
 * delegation tokens, key successions, and presentations. One package, any
 * artifact, zero monorepo dependencies.
 *
 * Zero monorepo dependencies — only @noble/ed25519 for cryptography.
 *
 * Usage:
 *   import { verify } from "@motebit/crypto";
 *
 *   // Verify any artifact
 *   const result = await verify(fs.readFileSync("motebit.md", "utf-8"));
 *
 *   // Sign an execution receipt
 *   import { signExecutionReceipt } from "@motebit/crypto";
 *   const signed = await signExecutionReceipt(receipt, privateKey, publicKey);
 *
 *   // Issue a verifiable credential
 *   import { issueReputationCredential } from "@motebit/crypto";
 *   const vc = await issueReputationCredential(snapshot, privateKey, publicKey, did);
 */

import type { MerkleTreeVersion } from "@motebit/protocol";
import { verifyBySuite } from "./suite-dispatch.js";
import { verifyMerkleInclusion, canonicalLeaf, resolveTreeHashVersion } from "./merkle.js";
import {
  verifyToolInvocationReceipt,
  verifyExecutionReceipt,
  verifyDelegation,
  verifyStandingDelegation,
  findGrantRevocation,
  type SignableToolInvocationReceipt,
  type SignableReceipt,
} from "./artifacts.js";
import type { DelegationToken, StandingDelegation, DelegationRevocation } from "@motebit/protocol";
import type {
  EvidenceRef,
  EvidenceProvenance,
  DigestRef,
  DigestAlgorithm,
  ProjectionClass,
  IntentOrigin,
  IntegrityVerdict,
  IdentityBindingVerdict,
  AuthorityVerdict,
  RevocationStatus,
  TemporalBasis,
  RevocationFreshness,
  RevocationVerdict,
  RepairInstruction,
  VerdictSubject,
  VerificationVerdict,
} from "@motebit/protocol";
import { hash, hasUnpairedSurrogate, isScopeNarrowed } from "./signing.js";
// The @noble/ed25519 SHA-512 binding is performed in suite-dispatch.ts
// as a side effect of module load. Importing verifyBySuite here is
// enough to guarantee that the primitive is ready before any verify
// call in this module.

// ===========================================================================
// Types — Identity (motebit/identity@1.0 schema)
// ===========================================================================

export interface MotebitIdentityFile {
  spec: string;
  motebit_id: string;
  created_at: string;
  owner_id: string;

  // Service identity fields (optional, spec §3.6)
  type?: "personal" | "service" | "collaborative";
  service_name?: string;
  service_description?: string;
  service_url?: string;
  capabilities?: string[];
  terms_url?: string;

  identity: {
    algorithm: "Ed25519";
    public_key: string;
  };

  governance: {
    trust_mode: "full" | "guarded" | "minimal";
    max_risk_auto: string;
    require_approval_above: string;
    deny_above: string;
    operator_mode: boolean;
  };

  privacy: {
    default_sensitivity: string;
    retention_days: Record<string, number>;
    fail_closed: boolean;
  };

  memory: {
    half_life_days: number;
    confidence_threshold: number;
    per_turn_limit: number;
  };

  /** Organizational guardian for key recovery and enterprise custody (§3.3). */
  guardian?: {
    public_key: string;
    organization?: string;
    organization_id?: string;
    established_at: string;
    /** Ed25519 signature proving guardian governs this agent. */
    attestation?: string;
  };

  devices: Array<{
    device_id: string;
    name: string;
    public_key: string;
    registered_at: string;
  }>;

  succession?: Array<SuccessionRecord>;
}

export interface SuccessionRecord {
  old_public_key: string;
  new_public_key: string;
  timestamp: number;
  reason?: string;
  /**
   * Cryptosuite discriminator. Always `"motebit-jcs-ed25519-hex-v1"`
   * for this artifact today — same suite as the identity frontmatter.
   */
  suite: "motebit-jcs-ed25519-hex-v1";
  old_key_signature?: string;
  new_key_signature: string;
  /** True when succession was authorized by guardian, not old key. */
  recovery?: boolean;
  /** Guardian signature — present only when recovery is true. */
  guardian_signature?: string;
}

// ===========================================================================
// Types — Execution Receipt
// ===========================================================================

export interface ExecutionReceipt {
  task_id: string;
  motebit_id: string;
  /** Signer's Ed25519 public key (hex). Enables verification without relay lookup. */
  public_key?: string;
  device_id: string;
  submitted_at: number;
  completed_at: number;
  status: string;
  result: string;
  tools_used: string[];
  memories_formed: number;
  prompt_hash: string;
  result_hash: string;
  delegation_receipts?: ExecutionReceipt[];
  delegated_scope?: string;
  /**
   * SHA-256 of the paid service's result bytes (lowercase hex), as asserted by
   * the payer and signed by the payee. Present on sovereign payment receipts
   * (spec/settlement-v1.md §7); `verifyReceipt` checks its shape under strict
   * hash binding (the signature-only default does not).
   */
  service_result_hash?: string;
  /**
   * The relay's task id for a relay-mediated task. Signature-bound when
   * present (see @motebit/protocol `ExecutionReceipt.relay_task_id`).
   */
  relay_task_id?: string;
  /**
   * Content digest of the raw primary-source bytes the task retrieved.
   * Signature-bound when present (@motebit/protocol `ExecutionReceipt.source_digest`).
   */
  source_digest?: DigestRef;
  /** Projection recipe id over the raw bytes. Signature-bound when present. */
  source_projection?: string;
  /** How re-checkable `source_projection` is. Signature-bound when present. */
  source_projection_class?: ProjectionClass;
  /** How this task was authorized for invocation. Signature-bound when present. */
  invocation_origin?: IntentOrigin;
  /**
   * Cryptosuite discriminator. `signExecutionReceipt` always stamps
   * `"motebit-jcs-ed25519-b64-v1"` into the signed body, so every receipt it
   * produces carries this field and the signature covers it.
   *
   * Optional on this verification input type (unlike @motebit/protocol's
   * `ExecutionReceipt`, where it is required) because `verifyReceipt` has
   * always accepted a receipt without it — the default signature path
   * dispatches on the one ExecutionReceipt suite and verifies the body as
   * given. Typing it required would reject inputs that compile today.
   */
  suite?: "motebit-jcs-ed25519-b64-v1";
  signature: string;
}

// ===========================================================================
// Types — W3C Verifiable Credentials / Presentations
// Canonical definitions in credentials.ts; re-exported here for verify consumers.
// ===========================================================================

export type {
  DataIntegrityProof,
  VerifiableCredential,
  VerifiablePresentation,
} from "./credentials.js";
import type {
  DataIntegrityProof,
  VerifiableCredential,
  VerifiablePresentation,
} from "./credentials.js";
// Internal binding helpers (deliberately NOT re-exported).
import { namedDidOf, proofSignerIs } from "./credentials.js";
import type { SkillEnvelope } from "@motebit/protocol";
import { verifySkillEnvelopeDetailed, decodeSkillSignaturePublicKey } from "./skills.js";
import type { SkillVerifyReason } from "./skills.js";

// Hardware-attestation verification (secure_enclave handled in-package;
// platform adapters for device_check / tpm / android_keystore / webauthn
// inject via optional-verifier — see `HardwareAttestationVerifiers`).
export {
  verifyHardwareAttestationClaim,
  canonicalSecureEnclaveBodyForTest,
  encodeSecureEnclaveReceiptForTest,
  mintSecureEnclaveReceiptForTest,
} from "./hardware-attestation.js";
export type {
  AttestationPlatform,
  HardwareAttestationError,
  HardwareAttestationVerifyResult,
  HardwareAttestationVerifiers,
  DeviceCheckVerifierContext,
} from "./hardware-attestation.js";
import { verifyHardwareAttestationClaim } from "./hardware-attestation.js";
import { resolveRosterKeyChain } from "./roster-key-chain.js";
import type { KeySuccessionRecord } from "./artifacts.js";
import type {
  HardwareAttestationVerifiers,
  HardwareAttestationVerifyResult,
} from "./hardware-attestation.js";

// ===========================================================================
// Types — Verification Results (discriminated union)
// ===========================================================================

export interface VerificationError {
  message: string;
  path?: string;
}

interface BaseResult {
  valid: boolean;
  errors?: VerificationError[];
}

export interface IdentityVerifyResult extends BaseResult {
  type: "identity";
  identity: MotebitIdentityFile | null;
  did?: string;
  /** First error message. Convenience accessor for backward compatibility. */
  error?: string;
  succession?: {
    valid: boolean;
    genesis_public_key?: string;
    rotations: number;
    error?: string;
  };
}

export interface ReceiptVerifyResult extends BaseResult {
  type: "receipt";
  receipt: ExecutionReceipt | null;
  signer?: string;
  /**
   * Always `"embedded"` when present: `verifyReceipt` resolves the key from
   * the receipt's own `public_key`, which proves byte-integrity but NOT
   * identity binding. Establishing that the key belongs to `motebit_id`
   * requires an external anchor (transparency log / known-keys map /
   * identity file); see `verifyReceiptChain` for the external-key path.
   * Callers MUST NOT present a `valid: true` result as proof of identity
   * on the strength of an embedded key alone.
   */
  keySource?: "embedded";
  delegations?: ReceiptVerifyResult[];
}

export interface ToolInvocationVerifyResult extends BaseResult {
  type: "tool-invocation";
  toolInvocation: SignableToolInvocationReceipt | null;
  signer?: string;
  /**
   * Always `"embedded"` when present: resolved from the receipt's own
   * `public_key` — proves byte-integrity, NOT identity binding (same caveat as
   * `ReceiptVerifyResult.keySource`). The binding rung is computed by the
   * `@motebit/verifier` wrapper, not asserted here.
   */
  keySource?: "embedded";
}

export interface CredentialVerifyResult extends BaseResult {
  type: "credential";
  credential: VerifiableCredential | null;
  issuer?: string;
  subject?: string;
  expired?: boolean;
  /**
   * True when `validFrom` is in the future (with clock skew) — the credential
   * is not yet active. Counts against `valid`, mirroring `expired`. Absent ⇒
   * the credential is within its validity window (or carries no `validFrom`).
   */
  not_yet_valid?: boolean;
  /**
   * True when the credential carries a `credentialStatus` (it is revocable) but
   * this verifier could not consult a revocation source. The offline aggregator
   * `verify()` is I/O-free and CANNOT check revocation — so it does not silently
   * imply "not revoked": it sets this flag, and a consumer that needs revocation
   * MUST check `credentialStatus.id` against its own source (or call
   * `verifyVerifiableCredential` with an injected `isRevoked` seam). `valid` here
   * means "signed by its issuer + temporal validity", NOT "not revoked".
   */
  revocation_unchecked?: boolean;
  /**
   * Hardware-attestation verification outcome. Present only when the
   * credential's subject declared a `hardware_attestation` claim. Absent
   * means "no claim" (not "fails closed" — the credential's own
   * signature is independent of the attestation). Populated by the
   * unified `verify()` dispatcher via `verifyHardwareAttestationClaim`.
   */
  hardware_attestation?: HardwareAttestationVerifyResult;
}

export interface PresentationVerifyResult extends BaseResult {
  type: "presentation";
  presentation: VerifiablePresentation | null;
  holder?: string;
  credentials?: CredentialVerifyResult[];
}

/**
 * Per-file verification outcome inside a `SkillVerifyResult`. Each entry
 * cross-checks `envelope.files[].hash` against `sha256(<file bytes>)`.
 * `actual === null` means the verifier had no on-disk bytes to compare —
 * either the bundle didn't ship the file or a directory walker couldn't
 * locate it. Distinct shape from envelope-signature failure: a missing
 * file is an unverifiable claim, not a forged one.
 */
export interface SkillFileVerifyResult {
  readonly path: string;
  readonly valid: boolean;
  readonly expected: string;
  readonly actual: string | null;
  /** `"ok" | "hash_mismatch" | "missing"`. */
  readonly reason: "ok" | "hash_mismatch" | "missing";
}

/**
 * Verification outcome for a `SkillEnvelope` (per `spec/skills-v1.md` §5)
 * with optional on-disk body + file cross-checks.
 *
 * Three independent verification axes:
 *   - `steps.envelope` — Ed25519 signature over canonical envelope bytes.
 *     Always populated; the primitive lives in this package.
 *   - `steps.body_hash` — `sha256(LF-normalized SKILL.md bytes)` cross-
 *     checked against `envelope.body_hash`. Populated by callers that
 *     read the body from disk (the `@motebit/verifier` directory walker
 *     does this); `null` when this layer was called with bare envelope
 *     JSON and had no body bytes to compare.
 *   - `steps.files` — per-file `sha256` cross-checks. Empty array when
 *     no file bytes were provided to compare; otherwise one entry per
 *     `envelope.files[]` declaration.
 *
 * `valid` reflects "every attempted axis passed AND every declared
 * cross-check was attempted." Calling crypto's `verify(envelope)`
 * directly returns `valid: false` with `body_hash: null` and `files:
 * []` because the bare envelope can only be sig-verified — full
 * verification requires the on-disk bytes. The
 * `@motebit/verifier::verifySkillDirectory` library completes the
 * other two axes; that's the canonical full-verify entry point for
 * skills.
 */
export interface SkillVerifyResult extends BaseResult {
  type: "skill";
  envelope: SkillEnvelope | null;
  /** Compact identifier — `<name>@<version>` from `envelope.skill`. */
  skill?: string;
  /** Echoed from `envelope.signature.public_key`. */
  signer?: string;
  steps: {
    envelope: { valid: boolean; reason: SkillVerifyReason };
    body_hash: { valid: boolean; expected: string; actual: string } | null;
    files: ReadonlyArray<SkillFileVerifyResult>;
  };
}

/**
 * The artifact is not a recognized Motebit type — `detectArtifactType` matched
 * no branch. This is distinct from `valid: false` on a *recognized* type
 * (which means "a known artifact whose signature/structure failed"). A consumer
 * MUST be able to tell "I don't know what this is" apart from "this is a forged
 * receipt/identity/credential" — conflating the two reads an unrecognized blob
 * as a forgery. `valid` is always `false` (nothing was verified). Artifacts that
 * verify through a type-specific primitive rather than auto-detect (e.g. a flat
 * `ApprovalDecision` → `verifyApprovalDecision`) land here under `verify()`.
 */
export interface UnknownVerifyResult extends BaseResult {
  type: "unknown";
  valid: false;
  reason: "unrecognized_artifact_type";
}

export type VerifyResult =
  | IdentityVerifyResult
  | ReceiptVerifyResult
  | ToolInvocationVerifyResult
  | CredentialVerifyResult
  | PresentationVerifyResult
  | SkillVerifyResult
  | UnknownVerifyResult;

export type ArtifactType = VerifyResult["type"];

// ===========================================================================
// Types — Structured Verification Verdict (the VerificationVerdict arc)
//
// The reshape named in docs/doctrine/verify-family-fail-closed.md § "The
// VerificationVerdict arc": the verify family's bare booleans become one
// structured verdict whose every axis states what was ESTABLISHED and what
// remains UNKNOWN. The governing rule — no unknown / unchecked / stale /
// integrity-only result may silently read `true` — is enforced by the SHAPE:
// there is DELIBERATELY no top-level `valid` boolean to over-read; a consumer
// branches on the axis it depends on.
//
// Landing additive-first, ahead of the coordinated major: this type is the API
// contract consumer #2 (agency.computer) codes against now; the verify
// functions that RETURN it, and the fail-closed back-compat adapter that
// derives the old boolean, ship in the next increment. Until then the
// boolean-returning verifiers remain authoritative. Co-designed with consumer
// #2 — revocation as a freshness BASIS (not a bare label), `repair` first-class.
// ===========================================================================

// The verdict vocabulary (IntegrityVerdict … VerificationVerdict) graduated
// to @motebit/protocol — the closed verdict vocabulary's home — in the
// 2026-07-08 EvalAttestation arc: EvalAttestation embeds whole verdicts per
// measurement, and @motebit/wire-schemas (which may only see protocol) needs
// the shape for its zod parity block. Re-exported here type-only (crypto
// keeps zero runtime monorepo deps; the EvidenceRef graduation precedent) so
// the verify family's public surface is unchanged.
export type {
  IntegrityVerdict,
  IdentityBindingVerdict,
  AuthorityVerdict,
  RevocationStatus,
  TemporalBasis,
  RevocationFreshness,
  RevocationVerdict,
  RepairInstruction,
  VerdictSubject,
  VerificationVerdict,
};

// Compile-time drift lock for the graduation: protocol RESTATES VerdictSubject
// as an explicit closed literal union (it cannot derive from crypto's
// VerifyResult — that would be a dependency cycle), so containment is asserted
// here instead. A new VerifyResult member that protocol's union doesn't carry
// turns this line into a build error rather than a silent divergence.
type _ArtifactTypeWithinVerdictSubject = ArtifactType extends VerdictSubject ? true : never;
const _assertVerdictSubjectCoverage: _ArtifactTypeWithinVerdictSubject = true;
void _assertVerdictSubjectCoverage;

/** A reference to the evidence an axis was established from (a receipt hash, a key id, a revocation root). */
// EvidenceRef + the evidence-provenance vocabulary graduated to @motebit/protocol
// (the closed verdict vocabulary's home). Re-exported here (local type bindings,
// import-type only — crypto keeps zero runtime monorepo deps) so the verify
// family's public surface is unchanged. The optional `provenance` makes a
// verdict's evidence axis re-verifiable down to the primary record — see
// `verifyEvidenceProvenance` below (evidence-provenance arc).
export type { EvidenceRef, EvidenceProvenance, DigestRef, DigestAlgorithm, ProjectionClass };

// RepairInstruction, VerdictSubject, and VerificationVerdict graduated to
// @motebit/protocol with the rest of the verdict vocabulary (see the
// re-export block above).

export interface VerifyOptions {
  expectedType?: ArtifactType;
  /** Clock skew tolerance in seconds for credential expiry checks. Default: 60. */
  clockSkewSeconds?: number;
  /**
   * Optional injection of platform-specific hardware-attestation
   * verifiers. Consumers that need `device_check` / `tpm` /
   * `android_keystore` / `webauthn` verification pass the corresponding
   * leaf package's verifier function here (e.g. `deviceCheckVerifier(...)`
   * from `@motebit/crypto-appattest`). Absence keeps the permissive-floor
   * `@motebit/crypto` path pure: unknown platforms fail-closed with a
   * named-missing-adapter error. See
   * `hardware-attestation.ts::HardwareAttestationVerifiers`.
   */
  hardwareAttestation?: HardwareAttestationVerifiers;
  /**
   * When `true`, additionally verify that an `ExecutionReceipt`'s `result_hash`
   * equals `hex(SHA-256(UTF-8(result)))` — the spec formula
   * (`spec/execution-ledger-v1.md` § Hash fields). Default `false`
   * (signature-only), for backward compatibility AND because a valid signature
   * proves the bytes are authentic, NOT that the receipt is internally
   * self-consistent. Strict mode catches a receipt whose committed
   * `result_hash` does not bind its own `result` field — a mis-minted receipt
   * that would otherwise read `valid:true` yet be unrecomputable by a third
   * party (the "signed number nobody can reproduce" failure). On mismatch the
   * receipt verifies `valid:false` with a `result_hash`-path error. Only
   * `ExecutionReceipt` carries a raw `result` to check; other artifact types
   * (incl. `ToolInvocationReceipt`, which commits args/result by hash only) are
   * unaffected.
   */
  strictHashBinding?: boolean;
}

// ===========================================================================
// Minimal YAML parser — handles only the motebit identity schema
// ===========================================================================

function parseYamlValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "null") return null;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "[]") return [];
  if (trimmed === "{}") return {};

  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return JSON.parse(trimmed);
  }

  const num = Number(trimmed);
  if (trimmed !== "" && !isNaN(num) && isFinite(num)) return num;

  return trimmed;
}

function parseYaml(text: string): MotebitIdentityFile {
  const lines = text.split("\n");
  const root: Record<string, unknown> = {};
  const stack: Array<{ obj: Record<string, unknown>; indent: number }> = [
    { obj: root, indent: -1 },
  ];
  let currentArray: unknown[] | null = null;
  let currentArrayIndent = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "" || line.trim().startsWith("#")) continue;

    const lineIndent = line.length - line.trimStart().length;
    const trimmed = line.trimStart();

    if (trimmed.startsWith("- ")) {
      const itemContent = trimmed.slice(2);
      const colonIdx = itemContent.indexOf(": ");

      if (colonIdx !== -1) {
        const obj: Record<string, unknown> = {};
        const key = itemContent.slice(0, colonIdx);
        const val = itemContent.slice(colonIdx + 2);
        obj[key] = parseYamlValue(val);

        for (let j = i + 1; j < lines.length; j++) {
          const nextLine = lines[j]!;
          if (nextLine.trim() === "") continue;
          const nextIndent = nextLine.length - nextLine.trimStart().length;
          const nextTrimmed = nextLine.trimStart();

          if (nextIndent > lineIndent && !nextTrimmed.startsWith("- ")) {
            const nextColonIdx = nextTrimmed.indexOf(": ");
            if (nextColonIdx !== -1) {
              const nk = nextTrimmed.slice(0, nextColonIdx);
              const nv = nextTrimmed.slice(nextColonIdx + 2);
              obj[nk] = parseYamlValue(nv);
              i = j;
            }
          } else {
            break;
          }
        }

        if (currentArray) currentArray.push(obj);
      } else {
        if (currentArray) currentArray.push(parseYamlValue(itemContent));
      }
      continue;
    }

    const colonIdx = trimmed.indexOf(": ");
    const endsWithColon = trimmed.endsWith(":") && colonIdx === -1;

    if (endsWithColon) {
      const key = trimmed.slice(0, -1);

      if (currentArray && lineIndent <= currentArrayIndent) {
        currentArray = null;
        currentArrayIndent = -1;
      }

      while (stack.length > 1 && stack[stack.length - 1]!.indent >= lineIndent) {
        stack.pop();
      }

      const parent = stack[stack.length - 1]!.obj;

      let nextIdx = i + 1;
      while (nextIdx < lines.length && lines[nextIdx]!.trim() === "") nextIdx++;

      if (nextIdx < lines.length && lines[nextIdx]!.trimStart().startsWith("- ")) {
        const arr: unknown[] = [];
        parent[key] = arr;
        currentArray = arr;
        currentArrayIndent = lineIndent;
      } else {
        const nested: Record<string, unknown> = {};
        parent[key] = nested;
        stack.push({ obj: nested, indent: lineIndent });
      }
      continue;
    }

    if (colonIdx !== -1) {
      if (currentArray && lineIndent <= currentArrayIndent) {
        currentArray = null;
        currentArrayIndent = -1;
      }

      while (stack.length > 1 && stack[stack.length - 1]!.indent >= lineIndent) {
        stack.pop();
      }

      const key = trimmed.slice(0, colonIdx);
      const val = trimmed.slice(colonIdx + 2);
      const parent = stack[stack.length - 1]!.obj;
      parent[key] = parseYamlValue(val);
    }
  }

  return root as unknown as MotebitIdentityFile;
}

// ===========================================================================
// Encoding helpers
// ===========================================================================

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    bytes[i / 2] = parseInt(hex.slice(i, i + 2), 16);
  }
  return bytes;
}

function fromBase64Url(str: string): Uint8Array {
  // Replace URL-safe chars and re-pad (atob requires padding in some environments)
  let base64 = str.replace(/-/g, "+").replace(/_/g, "/");
  const pad = base64.length % 4;
  if (pad === 2) base64 += "==";
  else if (pad === 3) base64 += "=";
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

// ===========================================================================
// Canonical JSON (JCS/RFC 8785) — must match @motebit/crypto exactly
// ===========================================================================

function canonicalJson(obj: unknown): string {
  if (obj === null || obj === undefined) return JSON.stringify(obj);
  if (typeof obj !== "object") return JSON.stringify(obj);
  if (Array.isArray(obj)) {
    return "[" + obj.map((item) => canonicalJson(item)).join(",") + "]";
  }
  const sorted = Object.keys(obj).sort();
  const entries: string[] = [];
  for (const key of sorted) {
    const val = (obj as Record<string, unknown>)[key];
    if (val === undefined) continue;
    entries.push(JSON.stringify(key) + ":" + canonicalJson(val));
  }
  return "{" + entries.join(",") + "}";
}

// ===========================================================================
// Base58btc encoding/decoding (for did:key and VC proof values)
// ===========================================================================

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function base58btcEncode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  let value = 0n;
  for (let i = 0; i < bytes.length; i++) {
    value = value * 256n + BigInt(bytes[i]!);
  }
  let result = "";
  while (value > 0n) {
    const remainder = Number(value % 58n);
    value = value / 58n;
    result = BASE58_ALPHABET[remainder]! + result;
  }
  return BASE58_ALPHABET[0]!.repeat(zeros) + result;
}

function base58btcDecode(str: string): Uint8Array {
  let zeros = 0;
  while (zeros < str.length && str[zeros] === BASE58_ALPHABET[0]) zeros++;
  let value = 0n;
  for (let i = 0; i < str.length; i++) {
    const idx = BASE58_ALPHABET.indexOf(str[i]!);
    if (idx === -1) throw new Error(`Invalid base58 character: ${str[i]}`);
    value = value * 58n + BigInt(idx);
  }
  const hex: string[] = [];
  while (value > 0n) {
    const byte = Number(value & 0xffn);
    hex.unshift(byte.toString(16).padStart(2, "0"));
    value >>= 8n;
  }
  const dataBytes =
    hex.length > 0 ? new Uint8Array(hex.map((h) => parseInt(h, 16))) : new Uint8Array(0);
  const result = new Uint8Array(zeros + dataBytes.length);
  result.set(dataBytes, zeros);
  return result;
}

// ===========================================================================
// did:key derivation and parsing
// ===========================================================================

/**
 * Encode an Ed25519 public key as a W3C `did:key` (multicodec `ed25519-pub`
 * `0xed01`, base58btc / `z`-multibase). The id IS the key — a tautological,
 * by-construction commitment. Inverse of {@link didKeyToPublicKey}.
 */
function publicKeyToDidKey(publicKey: Uint8Array): string {
  const prefixed = new Uint8Array(34);
  prefixed[0] = 0xed;
  prefixed[1] = 0x01;
  prefixed.set(publicKey, 2);
  return `did:key:z${base58btcEncode(prefixed)}`;
}

/**
 * Decode a W3C `did:key` (`ed25519-pub` / base58btc) back to its 32-byte Ed25519
 * public key. Throws on a non-`z` multibase, wrong length, or a non-`ed25519-pub`
 * multicodec prefix (fail-closed). Inverse of {@link publicKeyToDidKey};
 * `verifySovereignBinding` uses it to read a did:key id as the sovereign rung.
 */
function didKeyToPublicKey(did: string): Uint8Array {
  if (!did.startsWith("did:key:z")) {
    throw new Error("Invalid did:key URI: must start with did:key:z");
  }
  const encoded = did.slice("did:key:z".length);
  const decoded = base58btcDecode(encoded);
  if (decoded.length !== 34) {
    throw new Error(
      `Invalid did:key: expected 34 bytes (2 prefix + 32 key), got ${decoded.length}`,
    );
  }
  if (decoded[0] !== 0xed || decoded[1] !== 0x01) {
    throw new Error("Invalid did:key: multicodec prefix is not ed25519-pub (0xed01)");
  }
  return decoded.slice(2);
}

// ===========================================================================
// SHA-256 (Web Crypto — available in Node 18+ and all browsers)
// ===========================================================================

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  const buf = await crypto.subtle.digest("SHA-256", data as BufferSource);
  return new Uint8Array(buf);
}

/** Lowercase hex encoder used internally by `verifySkillBundle` and the credential paths. */
function bytesToLowerHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

// ===========================================================================
// Constants
// ===========================================================================

// Identity-file signature comment format (cryptosuite-agility):
//   <!-- motebit:sig:{suite_id}:{hex_signature} -->
// The suite value MUST be `motebit-jcs-ed25519-hex-v1` — the sole suite
// identity files sign under today. Verifiers reject any other suite
// value and the legacy `Ed25519:` prefix fail-closed (no legacy path).
const IDENTITY_FILE_SUITE = "motebit-jcs-ed25519-hex-v1" as const;
const SIG_PREFIX = `<!-- motebit:sig:${IDENTITY_FILE_SUITE}:`;
const SIG_SUFFIX = " -->";

// ===========================================================================
// Artifact detection
// ===========================================================================

// Detection yields a concrete artifact type or `null` (unrecognized). It never
// yields "unknown" — that is a verify *result* the dispatcher synthesizes from
// the `null` case, not a detectable input shape. Excluding it keeps `verify()`'s
// dispatch switch exhaustive over exactly the detectable types.
function detectArtifactType(artifact: unknown): Exclude<ArtifactType, "unknown"> | null {
  // String → JSON artifact OR YAML-frontmatter identity file. The
  // identity-file format is YAML frontmatter wrapped in `---` delimiters
  // and is structurally never JSON-parseable, so JSON-parse first; only
  // fall back to identity-file detection if the parse fails. Earlier
  // logic checked `artifact.includes("---")` before parsing, which
  // misclassified ~0.03% of JSON-stringified receipts as identity files
  // because base64url-encoded ed25519 signatures contain `---` at that
  // rate (alphabet `A-Za-z0-9-_`). Statistical CI flake; the fix is
  // structural — JSON shape is the unambiguous signal.
  if (typeof artifact === "string") {
    try {
      const parsed = JSON.parse(artifact) as unknown;
      return detectArtifactType(parsed);
    } catch {
      // Not JSON — could still be a YAML-frontmatter identity file.
      if (artifact.includes("---")) {
        return "identity";
      }
      return null;
    }
  }

  if (typeof artifact !== "object" || artifact === null) return null;

  const obj = artifact as Record<string, unknown>;

  // Verifiable Presentation: has "holder" + "verifiableCredential" + "proof"
  if ("holder" in obj && "verifiableCredential" in obj && "proof" in obj) {
    return "presentation";
  }

  // Verifiable Credential: has "credentialSubject" + "issuer" + "proof"
  if ("credentialSubject" in obj && "issuer" in obj && "proof" in obj) {
    return "credential";
  }

  // Tool-Invocation Receipt: has "invocation_id" + "tool_name" + "motebit_id"
  // + "signature". Checked BEFORE the execution-receipt branch on its UNIQUE
  // marker `invocation_id` (an ExecutionReceipt never carries one; conversely a
  // ToolInvocationReceipt never carries `prompt_hash`), so the two are disjoint
  // and neither can be classified as the other. Without this branch a genuine
  // tool-invocation receipt fell through to `null` and `verify()` reported it as
  // a failed identity artifact — a true receipt reading as forged.
  if ("invocation_id" in obj && "tool_name" in obj && "motebit_id" in obj && "signature" in obj) {
    return "tool-invocation";
  }

  // Execution Receipt: has "task_id" + "motebit_id" + "signature" + "prompt_hash"
  if ("task_id" in obj && "motebit_id" in obj && "signature" in obj && "prompt_hash" in obj) {
    return "receipt";
  }

  // Skill envelope: has "spec_version" + "skill" + "manifest" + "body_hash" + "signature".
  // Distinct from credentials (no "credentialSubject"/"issuer"/"proof") and
  // receipts (no "task_id"). The pinned `spec_version: "1.0"` plus the
  // structural shape of `skill: { name, version, content_hash }` is the
  // canonical fingerprint per `spec/skills-v1.md` §5.
  if (
    "spec_version" in obj &&
    "skill" in obj &&
    "manifest" in obj &&
    "body_hash" in obj &&
    "signature" in obj
  ) {
    return "skill";
  }

  return null;
}

// ===========================================================================
// Identity file parsing and verification
// ===========================================================================

/**
 * Parse a motebit.md file into its components.
 * Does not verify the signature — use `verify()` for that.
 */
export function parse(content: string): {
  frontmatter: MotebitIdentityFile;
  signature: string;
  rawFrontmatter: string;
} {
  const firstDash = content.indexOf("---\n");
  if (firstDash === -1) throw new Error("Missing frontmatter opening ---");

  const bodyStart = firstDash + 4;
  const secondDash = content.indexOf("\n---", bodyStart);
  if (secondDash === -1) throw new Error("Missing frontmatter closing ---");

  const rawFrontmatter = content.slice(bodyStart, secondDash);
  const frontmatter = parseYaml(rawFrontmatter);

  const sigStart = content.indexOf(SIG_PREFIX);
  if (sigStart === -1) {
    // Legacy detection — fail-closed with a clear upgrade path.
    if (content.includes("<!-- motebit:sig:Ed25519:")) {
      throw new Error(
        `Legacy identity-file signature format detected (motebit:sig:Ed25519:). ` +
          `Re-sign under ${IDENTITY_FILE_SUITE} — no legacy fallback.`,
      );
    }
    throw new Error(
      `Missing signature comment (expected <!-- motebit:sig:${IDENTITY_FILE_SUITE}:… -->)`,
    );
  }

  const sigValueStart = sigStart + SIG_PREFIX.length;
  const sigEnd = content.indexOf(SIG_SUFFIX, sigValueStart);
  if (sigEnd === -1) throw new Error("Malformed signature");

  const signature = content.slice(sigValueStart, sigEnd);

  return { frontmatter, signature, rawFrontmatter };
}

function identityError(msg: string): IdentityVerifyResult {
  return { type: "identity", valid: false, identity: null, error: msg, errors: [{ message: msg }] };
}

async function verifyIdentity(content: string): Promise<IdentityVerifyResult> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(content);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return identityError(msg);
  }

  const pubKeyHex = parsed.frontmatter.identity?.public_key;
  if (!pubKeyHex) {
    return identityError("No public key in frontmatter");
  }

  let pubKey: Uint8Array;
  try {
    pubKey = hexToBytes(pubKeyHex);
  } catch {
    return identityError("Invalid public key hex");
  }
  if (pubKey.length !== 32) {
    return identityError("Public key must be 32 bytes");
  }

  // The identity-file suite (motebit-jcs-ed25519-hex-v1) encodes the
  // signature as hex per its `signatureEncoding` contract. The sig
  // comment format is `<!-- motebit:sig:motebit-jcs-ed25519-hex-v1:{hex} -->`.
  let sigBytes: Uint8Array;
  try {
    sigBytes = hexToBytes(parsed.signature);
  } catch {
    return identityError("Invalid signature encoding");
  }
  if (sigBytes.length !== 64) {
    return identityError("Signature must be 64 bytes");
  }

  const frontmatterBytes = new TextEncoder().encode(parsed.rawFrontmatter);

  // Identity files are signed under motebit-jcs-ed25519-hex-v1 (JCS
  // canonicalization, hex signature encoding, hex public key). The
  // dispatcher handles primitive verification; this function owns the
  // hex-decoding of the sig marker (see the `<!-- motebit:sig:...:hex -->`
  // format in spec/identity-v1.md §2).
  const valid = await verifyBySuite(
    "motebit-jcs-ed25519-hex-v1",
    frontmatterBytes,
    sigBytes,
    pubKey,
  );

  if (!valid) {
    return identityError("Signature verification failed");
  }

  // Verify guardian attestation if present — proves the guardian governs this agent (§3.3).
  // The attestation is an Ed25519 signature by the guardian's private key over the canonical
  // JSON of {action:"guardian_attestation", guardian_public_key, motebit_id}.
  const guardian = parsed.frontmatter.guardian;
  if (guardian?.attestation && guardian.public_key) {
    const motebitId = parsed.frontmatter.motebit_id;
    const attestPayload = canonicalJson({
      action: "guardian_attestation",
      guardian_public_key: guardian.public_key,
      motebit_id: motebitId,
    });
    const attestMessage = new TextEncoder().encode(attestPayload);
    let guardianPubKey: Uint8Array;
    try {
      guardianPubKey = hexToBytes(guardian.public_key);
    } catch {
      return identityError("Invalid guardian public key hex");
    }
    if (guardianPubKey.length !== 32) {
      return identityError("Guardian public key must be 32 bytes");
    }
    let attestSig: Uint8Array;
    try {
      attestSig = hexToBytes(guardian.attestation);
    } catch {
      return identityError("Invalid guardian attestation encoding");
    }
    // Guardian attestations share the identity-file suite: JCS + hex.
    const attestValid = await verifyBySuite(
      "motebit-jcs-ed25519-hex-v1",
      attestMessage,
      attestSig,
      guardianPubKey,
    );
    if (!attestValid) {
      return identityError("Guardian attestation signature verification failed");
    }
  }

  const chain = parsed.frontmatter.succession;
  let successionResult: IdentityVerifyResult["succession"];

  if (chain && chain.length > 0) {
    // INTEGRITY ONLY. A recovery link is checked against the guardian this same
    // file names, so `succession.valid` says the file is internally consistent —
    // never that its guardian had authority to recover the identity. Binding a
    // key to the identity goes through verifyKeyBindingAtTime, which refuses a
    // file-named guardian (see its doc comment).
    const guardianPubKeyHex = parsed.frontmatter.guardian?.public_key;
    successionResult = await verifySuccessionChain(chain, pubKeyHex, guardianPubKeyHex);
  }

  return {
    type: "identity",
    valid: true,
    identity: parsed.frontmatter,
    did: publicKeyToDidKey(pubKey),
    ...(successionResult ? { succession: successionResult } : {}),
  };
}

// ===========================================================================
// Succession chain verification
// ===========================================================================

async function verifySuccessionChain(
  chain: SuccessionRecord[],
  currentPublicKeyHex: string,
  guardianPublicKeyHex?: string,
): Promise<NonNullable<IdentityVerifyResult["succession"]>> {
  try {
    for (let i = 0; i < chain.length; i++) {
      const record = chain[i]!;

      // Succession records MUST declare the hex suite. Reject fail-closed
      // on missing or unknown values — no legacy path.
      if ((record as unknown as { suite?: string }).suite !== "motebit-jcs-ed25519-hex-v1") {
        return {
          valid: false,
          rotations: chain.length,
          error: `Succession record ${i}: missing or invalid suite (expected motebit-jcs-ed25519-hex-v1)`,
        };
      }

      const payloadObj: Record<string, unknown> = {
        old_public_key: record.old_public_key,
        new_public_key: record.new_public_key,
        timestamp: record.timestamp,
        suite: "motebit-jcs-ed25519-hex-v1",
      };
      if (record.reason !== undefined) {
        payloadObj.reason = record.reason;
      }
      if (record.recovery) {
        payloadObj.recovery = true;
      }
      const payload = canonicalJson(payloadObj);
      const message = new TextEncoder().encode(payload);

      // Succession records are signed under motebit-jcs-ed25519-hex-v1
      // (same suite as the identity frontmatter — see spec/identity-v1.md §3.8).
      const newPubKey = hexToBytes(record.new_public_key);
      const newSig = hexToBytes(record.new_key_signature);
      const newValid = await verifyBySuite(
        "motebit-jcs-ed25519-hex-v1",
        message,
        newSig,
        newPubKey,
      );
      if (!newValid) {
        return {
          valid: false,
          rotations: chain.length,
          error: `Succession record ${i}: new_key_signature verification failed`,
        };
      }

      if (record.recovery) {
        // Guardian recovery: verify guardian_signature against guardian.public_key
        if (!guardianPublicKeyHex) {
          return {
            valid: false,
            rotations: chain.length,
            error: `Succession record ${i}: guardian recovery but no guardian public key in identity`,
          };
        }
        if (!record.guardian_signature) {
          return {
            valid: false,
            rotations: chain.length,
            error: `Succession record ${i}: guardian recovery but no guardian_signature`,
          };
        }
        const guardianPubKey = hexToBytes(guardianPublicKeyHex);
        const guardianSig = hexToBytes(record.guardian_signature);
        const guardianValid = await verifyBySuite(
          "motebit-jcs-ed25519-hex-v1",
          message,
          guardianSig,
          guardianPubKey,
        );
        if (!guardianValid) {
          return {
            valid: false,
            rotations: chain.length,
            error: `Succession record ${i}: guardian_signature verification failed`,
          };
        }
      } else {
        // Normal rotation: verify old_key_signature
        if (!record.old_key_signature) {
          return {
            valid: false,
            rotations: chain.length,
            error: `Succession record ${i}: normal rotation but no old_key_signature`,
          };
        }
        const oldPubKey = hexToBytes(record.old_public_key);
        const oldSig = hexToBytes(record.old_key_signature);
        const oldValid = await verifyBySuite(
          "motebit-jcs-ed25519-hex-v1",
          message,
          oldSig,
          oldPubKey,
        );
        if (!oldValid) {
          return {
            valid: false,
            rotations: chain.length,
            error: `Succession record ${i}: old_key_signature verification failed`,
          };
        }
      }

      if (i < chain.length - 1) {
        const next = chain[i + 1]!;
        if (record.new_public_key !== next.old_public_key) {
          return {
            valid: false,
            rotations: chain.length,
            error: `Succession chain broken at record ${i}: new_public_key does not match next record's old_public_key`,
          };
        }
      }

      if (i < chain.length - 1) {
        const next = chain[i + 1]!;
        if (record.timestamp >= next.timestamp) {
          return {
            valid: false,
            rotations: chain.length,
            error: `Succession chain temporal ordering violated at record ${i}`,
          };
        }
      }
    }

    const lastRecord = chain[chain.length - 1]!;
    if (lastRecord.new_public_key !== currentPublicKeyHex) {
      return {
        valid: false,
        rotations: chain.length,
        error: "Succession chain terminal: last new_public_key does not match identity public_key",
      };
    }

    return {
      valid: true,
      genesis_public_key: chain[0]!.old_public_key,
      rotations: chain.length,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      valid: false,
      rotations: 0,
      error: `Succession verification error: ${msg}`,
    };
  }
}

/**
 * Result of binding a signing key to a motebit identity at a point in time.
 * `bound: true` means the key was this identity's legitimate key *at* the given
 * timestamp — sovereign-root binding (rooted in the motebit's own genesis +
 * rotation signatures), with time-windowing. See
 * `docs/doctrine/identity-binding-verification.md`.
 *
 * Four properties, kept apart (only `bound` / `sovereign` are verdicts):
 *
 *  1. **Genesis commitment** (`genesisCommitment`) — the `motebit_id` is the
 *     sovereign commitment to the chain's genesis key. A fact about the file,
 *     derivable from public data alone; on its own it authorizes nothing.
 *  2. **Succession integrity** (`successionIntegrity`) — every link's
 *     signatures verify and the chain is continuous and ordered.
 *  3. **Guardian authority** (`guardianAuthority`) — whether the guardian a
 *     recovery link is checked against was supplied by the CALLER. A guardian
 *     named only by the presented identity file is checked for integrity but
 *     never establishes authority: such a chain is `bound: false`.
 *  4. **Current authority** — whether the key is the identity's key NOW. Not
 *     established by any offline verifier: it sees only the chain it was
 *     handed, never a later rotation, recovery, or fork. No field claims it.
 */
export interface KeyBindingResult {
  bound: boolean;
  /** Genesis (root) public key of the identity's succession chain. */
  genesisPublicKey?: string;
  /** Start of the matched key's active window (ms epoch); absent ⇒ unbounded below. */
  activeFrom?: number;
  /** End of the matched key's active window (ms epoch); absent ⇒ still current. */
  activeUntil?: number;
  /**
   * True when `motebit_id` is the sovereign commitment to the genesis key
   * (`deriveSovereignMotebitId(genesisPublicKey) === motebit_id`). The id↔genesis
   * link is then verifiable offline from the identity file alone — no operator,
   * no anchor. This is the strongest binding root (the doctrine's `sovereign`
   * rung); independent of `bound`, which is about the *signing* key's window.
   */
  sovereign?: boolean;
  /**
   * Property 1: `motebit_id` is the sovereign commitment to
   * `genesisPublicKey`. Reported whether or not the key binds, because it is a
   * fact about the file — never read it as authority: anyone who knows a
   * motebit's genesis PUBLIC key can build a file for which this is true.
   */
  genesisCommitment?: boolean;
  /**
   * Property 2: every succession link's signatures verify and the chain is
   * continuous and ordered. Absent when the identity has no succession chain.
   * When `guardianAuthority` is `"not_established"`, a recovery link was checked
   * against the guardian the presented file names — integrity only.
   */
  successionIntegrity?: boolean;
  /**
   * Property 3: where the guardian key a recovery link is verified against
   * came from. `"not_required"` — no recovery link in the chain;
   * `"caller_trusted"` — the caller passed it (the caller's trust decision;
   * it says where the guardian came from, not that the link verified — read
   * it together with `successionIntegrity`);
   * `"not_established"` — a recovery link is present and the only guardian is
   * the one the presented file names, so the chain does not bind.
   */
  guardianAuthority?: "not_required" | "caller_trusted" | "not_established";
  /** Why binding failed, when `bound` is false. */
  reason?: string;
}

/**
 * The sovereign commitment of a genesis key: a UUIDv8 (RFC 9562) deterministically
 * derived from `sha256(genesisPublicKey)`. When a motebit is minted sovereignly,
 * its `motebit_id` IS this value — so the id↔key binding is self-certifying and
 * needs no operator: a verifier recomputes it and checks equality.
 *
 * Second-preimage resistance is ~2^122 (an attacker cannot grind a different
 * genesis key whose commitment matches a target id), which is the security bar
 * for "you cannot impersonate a sovereign motebit." Existing random UUIDv7 ids
 * carry version nibble 7 and can never equal a v8 commitment, so non-sovereign
 * motebits read as such cleanly. The genesis key derives deterministically from a
 * 32-byte seed (an Ed25519 key *is* its seed), so the id is recoverable from the
 * seed — self-certification AND recovery, the `sovereign` rung's whole point.
 *
 * See `docs/doctrine/identity-binding-verification.md`.
 */
export async function deriveSovereignMotebitId(genesisPublicKeyHex: string): Promise<string> {
  const h = await sha256(hexToBytes(genesisPublicKeyHex));
  const b = h.slice(0, 16);
  b[6] = 0x80 | (b[6]! & 0x0f); // version 8 (vendor-specific, RFC 9562)
  b[8] = 0x80 | (b[8]! & 0x3f); // variant 10b (RFC 4122/9562)
  const hex = Array.from(b)
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * True iff `motebitId` is the sovereign commitment to `genesisPublicKeyHex` — the
 * offline, operator-free check that an id is bound to a key. Case-insensitive on
 * the id. Returns false (never throws) on malformed input — fail-closed.
 */
export async function verifySovereignBinding(
  motebitId: string,
  genesisPublicKeyHex: string,
): Promise<boolean> {
  try {
    // A W3C `did:key` IS the multicodec-encoded public key — a tautological,
    // by-construction commitment (the case-1 self-certification in
    // docs/doctrine/identity-binding-verification.md § "The sovereign rung is
    // id-scheme-agnostic"). Decode and compare to the artifact's key; equal ⇒
    // sovereign, the same math-rooted / operator-free property as the motebit_id
    // derivation below, different id scheme (agency.computer + the broader W3C
    // ecosystem). A non-`z` / malformed did:key throws → caught → false
    // (fail-closed). The id IS the key, so there is no forgery surface.
    if (motebitId.startsWith("did:key:")) {
      const decoded = didKeyToPublicKey(motebitId); // throws on non-`z`/malformed → caught → false
      const expected = hexToBytes(genesisPublicKeyHex);
      return decoded.length === expected.length && decoded.every((b, i) => b === expected[i]);
    }
    const expected = await deriveSovereignMotebitId(genesisPublicKeyHex);
    return motebitId.toLowerCase() === expected;
  } catch {
    return false;
  }
}

/**
 * Sovereign-root identity binding with time-windowing: was `signingKeyHex` this
 * motebit's legitimate key *at* `atTimestampMs`?
 *
 * Verifies the identity's succession chain (link signatures + continuity +
 * temporal order, via {@link verifySuccessionChain}), then checks the key's
 * active window contains the timestamp. A since-rotated key therefore does NOT
 * bind a newer receipt, and a future key does not bind an older one — the
 * time-windowing failure mode named in the doctrine.
 *
 * This roots in the motebit's own keys; no operator trust. Tying the genesis key
 * to the `motebit_id` (the non-equivocable anchor) is the caller's responsibility
 * — this primitive proves the key/identity-file relationship, not file/id.
 *
 * **A guardian named only by the presented file is never a trust root.** A
 * guardian-recovery link (spec/identity-v1.md §3.8.3) is signed by the guardian,
 * not by the key it departs from, so whoever names the guardian decides who may
 * recover. The presented file's `guardian.public_key` is signed only by the
 * file's CURRENT key — the very key a recovery link would install — so it is
 * circular evidence: an attacker who knows only a motebit's genesis PUBLIC key
 * can name their own guardian and "recover" to their own key. A recovery link
 * therefore counts toward `bound` only when `trustedGuardianPublicKeyHex` is
 * passed. Without it the chain is still checked for integrity against the
 * file's guardian (`successionIntegrity`), but the result is `bound: false`
 * with `guardianAuthority: "not_established"`.
 *
 * Only a well-formed 32-byte hex key counts as supplied: `null`, `""` or any
 * malformed value is treated as no guardian (`"not_established"`, never
 * `"caller_trusted"`).
 *
 * The rule applies to every key of such a chain, not only those after the
 * recovery link: with no caller guardian, the genesis key and a key reached by
 * ordinary rotation before the recovery do not bind through this file either.
 *
 * `trustedGuardianPublicKeyHex` is the CALLER's trust decision — a guardian it
 * pinned independently (registered with it under the identity's key, held on its
 * own device, configured by its operator). A value copied out of the same
 * presented file is no better than no value at all.
 */
export async function verifyKeyBindingAtTime(
  identity: MotebitIdentityFile,
  signingKeyHex: string,
  atTimestampMs: number,
  trustedGuardianPublicKeyHex?: string,
): Promise<KeyBindingResult> {
  // Shape first, fail-closed, never a throw: every wrapper (verifyMigratingKeyBinding,
  // verifyIdentityBindingAnchored, state-export-client's verifyReceiptDocument)
  // documents "never throws on bad input". A `succession` that is present but not an
  // array of record objects is unreadable history, so it binds NOTHING — not even the
  // genesis key: reading it as "no rotations" would bind a key the file's real chain
  // may have retired. Absent / null is the legitimate "never rotated".
  const rawChain: unknown = (identity as { succession?: unknown } | null | undefined)?.succession;
  const currentKey: unknown = (
    identity as { identity?: { public_key?: unknown } } | null | undefined
  )?.identity?.public_key;
  if (
    (rawChain != null &&
      (!Array.isArray(rawChain) ||
        rawChain.some((r) => typeof r !== "object" || r === null || Array.isArray(r)))) ||
    typeof currentKey !== "string"
  ) {
    return {
      bound: false,
      reason:
        typeof currentKey !== "string"
          ? "identity file has no identity.public_key string; nothing binds"
          : "succession must be an array of succession records; a malformed chain binds nothing",
    };
  }
  const chain = (rawChain ?? []) as SuccessionRecord[];
  const genesisKey = chain.length > 0 ? chain[0]!.old_public_key : currentKey;
  const genesisCommitment = await verifySovereignBinding(identity.motebit_id, genesisKey);
  // Only a well-formed 32-byte hex key counts as SUPPLIED. `null`, `""` or any
  // other value (a JS caller can pass anything) is treated as no guardian, so it
  // can never be reported as `caller_trusted`.
  const trustedGuardian =
    typeof trustedGuardianPublicKeyHex === "string" &&
    /^[0-9a-fA-F]{64}$/.test(trustedGuardianPublicKeyHex)
      ? trustedGuardianPublicKeyHex
      : undefined;

  let guardianAuthority: NonNullable<KeyBindingResult["guardianAuthority"]> = "not_required";
  let successionIntegrity: boolean | undefined;
  if (chain.length > 0) {
    // Same predicate verifySuccessionChain uses to take the guardian path.
    const hasRecoveryLink = chain.some((record) => Boolean(record.recovery));
    if (hasRecoveryLink && trustedGuardian === undefined) {
      // Integrity only: check the links against the guardian the file names,
      // then refuse to bind — that guardian is the presented artifact's own word.
      const integrity = await verifySuccessionChain(
        chain,
        currentKey,
        identity.guardian?.public_key,
      );
      return {
        bound: false,
        genesisPublicKey: genesisKey,
        genesisCommitment,
        successionIntegrity: integrity.valid,
        guardianAuthority: "not_established",
        reason: integrity.valid
          ? "succession chain contains a guardian-recovery link, and no caller-trusted guardian key was supplied; a guardian named only by the presented identity file cannot establish authority"
          : (integrity.error ?? "succession chain invalid"),
      };
    }
    if (hasRecoveryLink) guardianAuthority = "caller_trusted";
    // Only a caller-supplied guardian ever reaches the authority check.
    const chk = await verifySuccessionChain(
      chain,
      currentKey,
      hasRecoveryLink ? trustedGuardian : undefined,
    );
    successionIntegrity = chk.valid;
    if (!chk.valid) {
      return {
        bound: false,
        genesisPublicKey: genesisKey,
        genesisCommitment,
        successionIntegrity,
        guardianAuthority,
        reason: chk.error ?? "succession chain invalid",
      };
    }
  }

  // A malformed `created_at` parses to NaN; comparisons against NaN are always
  // false, so the genesis key simply won't match — fail-closed, no special case
  // (an identity without a valid creation time is malformed and shouldn't bind).
  const createdAtMs = Date.parse(identity.created_at);

  // Contiguous active windows in chain order: genesis first, then each rotation's
  // new key. The chain is already verified temporally ordered, so windows don't
  // overlap and `[from, until)` is well-formed.
  const windows: Array<{ key: string; from: number; until: number }> = [
    { key: genesisKey, from: createdAtMs, until: chain[0]?.timestamp ?? Number.POSITIVE_INFINITY },
  ];
  for (let i = 0; i < chain.length; i++) {
    windows.push({
      key: chain[i]!.new_public_key,
      from: chain[i]!.timestamp,
      until: chain[i + 1]?.timestamp ?? Number.POSITIVE_INFINITY,
    });
  }

  const match = windows.find(
    (w) => w.key === signingKeyHex && atTimestampMs >= w.from && atTimestampMs < w.until,
  );
  if (!match) {
    const inChain = windows.some((w) => w.key === signingKeyHex);
    return {
      bound: false,
      genesisPublicKey: genesisKey,
      genesisCommitment,
      ...(successionIntegrity !== undefined ? { successionIntegrity } : {}),
      guardianAuthority,
      reason: inChain
        ? "signing key is in the succession chain but was not active at the given timestamp"
        : "signing key is not in this identity's succession chain",
    };
  }
  return {
    bound: true,
    genesisPublicKey: genesisKey,
    sovereign: genesisCommitment,
    genesisCommitment,
    ...(successionIntegrity !== undefined ? { successionIntegrity } : {}),
    guardianAuthority,
    activeFrom: match.from,
    ...(match.until !== Number.POSITIVE_INFINITY ? { activeUntil: match.until } : {}),
  };
}

/**
 * Is `presentedKeyHex` a key the identity's own lineage binds to `motebitId`?
 * The offline, operator-free binding check a destination relay runs before
 * onboarding a migrating agent (spec/migration-v1.md §8.2 step 6). Two tiers;
 * returns false, never throws, on malformed input.
 *
 * **Binding, not current authority.** Tier 1 runs first and ignores any
 * rotation, so a retired genesis key still returns true; the function never
 * proves possession of the private key. Before an authorization decision,
 * verify the identity's current key state from an authenticated, sufficiently
 * fresh source (succession and revocation included) and require proof of
 * possession; if current authority cannot be established, refuse.
 *
 *  1. **Sovereign genesis** — `motebitId` is the sovereign commitment to
 *     `presentedKeyHex` itself, whether or not the identity has since rotated.
 *     No identity file needed; this is {@link verifySovereignBinding}.
 *  2. **Sovereign-rooted succession** — with an `identityFile`, `presentedKeyHex`
 *     is the key active *now* in a verified succession chain
 *     ({@link verifyKeyBindingAtTime}) whose genesis is the sovereign commitment
 *     to the file's `motebit_id`, and that file is *for this* `motebitId`. This
 *     binds a ROTATED key to the id — a sovereign agent that has rotated its key
 *     keeps `motebit_id = sha256(genesis key)`, so tier 1 alone would lock it
 *     out of migration; the chain re-establishes the binding without operator
 *     trust.
 *
 * A non-sovereign (legacy random) id satisfies neither tier and cannot migrate —
 * by design, only sovereign-rooted identities migrate without trusting an operator.
 *
 * A chain that runs through a guardian-recovery link satisfies tier 2 only when
 * the caller passes `trustedGuardianPublicKeyHex` — a guardian it pinned itself
 * (for a relay: one it already holds for this identity, set under the
 * identity's key per spec/identity-v1.md §7.5 obligation 4; a migrating arrival
 * usually has none, so a recovery-chained identity does not migrate on its file
 * alone). The guardian the presented `identityFile` names is never consulted
 * for authority; see {@link verifyKeyBindingAtTime}.
 */
export async function verifyMigratingKeyBinding(
  motebitId: string,
  presentedKeyHex: string,
  identityFile?: MotebitIdentityFile,
  trustedGuardianPublicKeyHex?: string,
): Promise<boolean> {
  if (await verifySovereignBinding(motebitId, presentedKeyHex)) return true;
  if (!identityFile || identityFile.motebit_id !== motebitId) return false;
  try {
    const r = await verifyKeyBindingAtTime(
      identityFile,
      presentedKeyHex,
      Date.now(),
      trustedGuardianPublicKeyHex,
    );
    return r.bound === true && r.sovereign === true;
  } catch {
    return false;
  }
}

/**
 * Is this identity file intact? Folds an identity {@link verify} result into the
 * one answer every surface shows: intact only when the signature AND the
 * succession chain verify. `valid` on the raw result covers the signature
 * alone — a file re-signed by a key its chain never legitimately reaches still
 * has a valid signature, so a surface reading `valid` alone reports a broken
 * identity as intact. Pure; never throws.
 */
export function identityVerifyOutcome(result: VerifyResult): { valid: boolean; error?: string } {
  if (result.type !== "identity") {
    return { valid: false, error: result.errors?.[0]?.message ?? "not an identity file" };
  }
  if (!result.valid) {
    const error = result.errors?.[0]?.message;
    return error !== undefined ? { valid: false, error } : { valid: false };
  }
  if (result.succession !== undefined && !result.succession.valid) {
    return {
      valid: false,
      error: `succession chain invalid: ${result.succession.error ?? "verification failed"}`,
    };
  }
  return { valid: true };
}

/** Why {@link verifyPairingIdentityBinding} refused. */
export type PairingIdentityRefusalCode =
  /** Not a canonical motebit_id: a lowercase UUIDv7, UUIDv8 or UUIDv4, or a `did:key`. */
  | "malformed_id"
  /** The transferred key is not a 32-byte hex public key. */
  | "malformed_key"
  /** A self-certifying id no verified lineage connects to the transferred key. */
  | "no_verified_lineage"
  /**
   * The only lineage to the transferred key runs through a guardian-recovery
   * link, and no guardian key is pinned on the pairing device to check it.
   */
  | "guardian_recovery_unverifiable"
  /**
   * The relay's served chain, verified, proves the transferred key is not the
   * identity's current key: a verified record rotates it away (superseded), or
   * a key on its lineage has two verified successors (equivocation).
   */
  | "identity_fork";

/**
 * Whether the relay's served chain was checked for a fork of the transferred
 * key's lineage. `no_conflict` — fetched, and no verified record in it
 * conflicts (it equals, or is a prefix of, the lineage; records that do not
 * verify prove nothing and are ignored); `unreachable` — the fetch failed, so
 * a fork a superseded-key holder signed cannot have been seen;
 * `not_checked` — no relay was given, or the id commits to no key.
 */
export type PairingRelayCheck = "no_conflict" | "unreachable" | "not_checked";

/** Outcome of {@link verifyPairingIdentityBinding}. */
export interface PairingIdentityBindingResult {
  /** False ⇒ the device MUST NOT persist the id (nor the transferred key under it). */
  accepted: boolean;
  /** `sovereign` — the id commits to the key; `unverified` — the id commits to no key; `invalid` — refused. */
  identityBinding: Extract<IdentityBindingVerdict, "sovereign" | "unverified" | "invalid">;
  /** Set when accepted: whether the relay's chain was checked for a fork. */
  relayCheck?: PairingRelayCheck;
  /**
   * Set when accepted at `sovereign`: the VERIFIED succession links that
   * connect the genesis key the id commits to to the transferred key, oldest
   * first — empty when the id commits to that key itself. Only these records
   * (never the unverified input) are what a pairing device may persist, so it
   * can carry the lineage when it later approves another device.
   */
  lineage?: KeySuccessionRecord[];
  /** Set when refused. */
  code?: PairingIdentityRefusalCode;
  /** Set when refused: a sentence a surface can show. */
  reason?: string;
}

/**
 * Succession records from one source: the records themselves, or a loader
 * consulted only when every earlier source failed to bind the key. Untrusted —
 * every record is verified; a loader that throws contributes nothing.
 */
export type PairingSuccessionSource = readonly unknown[] | (() => Promise<readonly unknown[]>);

// The canonical motebit_id spellings — exactly what the minting code paths
// emit (spec/identity-v1.md §3.1.1). Anything else (case-folded, braced,
// `urn:uuid:`-prefixed, hyphenless, padded) is refused, never normalized: the
// device would persist a spelling no relay or peer names it by. UUIDv4 is what
// desktop/mobile seed-only restore minted (`crypto.randomUUID()`) from
// 2026-05-15 until 2026-05-22; the relay admits those ids, so they are legacy
// ids exactly like v7 — committing to no key.
const CANONICAL_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CANONICAL_UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CANONICAL_UUID_V8 = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CANONICAL_DID_KEY = /^did:key:z[1-9A-HJ-NP-Za-km-z]+$/;

// Records taken from any one succession source at pairing.
const MAX_PAIRING_RECORDS = 256;

// Does a verified lineage connect the genesis key `motebitId` commits to to
// `held`, using only `records`? `rooted` — yes (with its links, genesis →
// held); `guardian` — only through a guardian-recovery link this device cannot
// check; `none` — no.
async function pairingLineage(
  motebitId: string,
  held: string,
  records: readonly unknown[],
  guardianKey: string | undefined,
): Promise<
  { kind: "rooted"; links: KeySuccessionRecord[] } | { kind: "guardian" } | { kind: "none" }
> {
  try {
    const walk = await resolveRosterKeyChain({
      motebitId,
      held,
      records,
      ...(guardianKey !== undefined ? { guardianKey } : {}),
    });
    if (!walk.ok) return { kind: "none" };
    if (walk.ancestry.kind === "recovery_limited") return { kind: "guardian" };
    if (walk.ancestry.kind !== "rooted" || walk.links.length === 0) return { kind: "none" };
    // The walk proves each link; the succession law also wants the chain
    // continuous and strictly ordered in time (spec/identity-v1.md §3.8).
    const chk = await verifySuccessionChain([...walk.links], held, guardianKey);
    if (!chk.valid) return { kind: "none" };
    return (await verifySovereignBinding(motebitId, walk.chain[0]!))
      ? { kind: "rooted", links: [...walk.links] }
      : { kind: "none" };
  } catch {
    return { kind: "none" };
  }
}

// Does any VERIFIED record among `records` contradict `held` being the current
// key of the lineage `lineageRecords` roots? The roster walk over their union
// answers it: a verified successor of `held` (superseded), two verified
// predecessors of it, a verified branch off a key on the lineage, or a walk
// that no longer roots — each needs a signature by a key on the lineage, so a
// source can prove a fork but never manufacture one.
async function pairingForkEvidence(
  motebitId: string,
  held: string,
  lineageRecords: readonly unknown[],
  relayRecords: readonly unknown[],
  guardianKey: string | undefined,
): Promise<string | null> {
  try {
    const walk = await resolveRosterKeyChain({
      motebitId,
      held,
      records: [...lineageRecords, ...relayRecords],
      ...(guardianKey !== undefined ? { guardianKey } : {}),
    });
    if (!walk.ok) {
      if (walk.reason === "held_key_superseded") {
        return `the transferred key ${held} was rotated away (superseded) by a verified succession record`;
      }
      if (walk.reason === "fork_at_held") {
        return `the transferred key ${held} has two verified predecessors`;
      }
      return `the relay's verified succession records contradict the transferred key's lineage (${walk.reason})`;
    }
    const branch = walk.branches[0];
    if (branch !== undefined) {
      return `key ${branch.at} has two verified successors (${branch.to} is not on the transferred key's lineage)`;
    }
    if (walk.ancestry.kind !== "rooted") {
      return `the relay's verified succession records contradict the transferred key's lineage (${walk.ancestry.kind} at ${walk.ancestry.key})`;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * May a pairing device adopt `motebitId` together with the identity key the
 * pairing transferred (`transferredPublicKeyHex`)? The relay supplies the id;
 * the key arrives in the key transfer. The binding ladder decides, offline,
 * with no operator trust:
 *
 *  - `motebitId` is not a canonical spelling (lowercase UUIDv7 / UUIDv8 /
 *    UUIDv4, or a `did:key`) → refused (`malformed_id`);
 *  - the id is the self-certifying commitment to the key → accepted (`sovereign`);
 *  - the id is a UUIDv8 / `did:key` and the key is its CURRENT key after
 *    rotation → accepted (`sovereign`) only when the succession records
 *    connect them: every link verified (signed by the key it departs, or by
 *    `options.guardianKey` for a recovery link), the chain continuous and
 *    strictly ordered in time, its genesis the key the id commits to and its
 *    head the transferred key. `options.successionSources` are tried in order
 *    — typically the chain Device A carried inside the key transfer, then the
 *    relay's public `GET /api/v1/agents/:motebitId/succession` — and each later
 *    source is consulted only when the records so far do not bind. Records are
 *    self-verifying, so no source is trusted: a withheld, failed or forged
 *    chain only refuses, never accepts.
 *  - a guardian-recovery link with no `guardianKey` pinned on this device →
 *    refused (`guardian_recovery_unverifiable`). The guardian key must come
 *    from the device itself, never from the pairing: a source-supplied one
 *    would let that source forge the lineage.
 *  - any other self-certifying id → refused (`no_verified_lineage`);
 *  - once a self-certifying id binds, `options.relaySuccession` (the relay's
 *    served chain) is ALWAYS fetched — it is also the last fallback source —
 *    and checked against the lineage: a verified record in it that rotates the
 *    transferred key away, or gives a key on the lineage a second successor,
 *    → refused (`identity_fork`, "identity fork detected"). A relay chain that
 *    equals or is a prefix of the lineage (a rotation not yet uploaded) is no
 *    conflict. Unreachable → accepted, reported `relayCheck: "unreachable"`:
 *    a superseded-key holder's fork is undetectable while the relay is.
 *  - a legacy UUIDv7 or UUIDv4 commits to no key → accepted at `unverified`,
 *    the rung it reads at everywhere else; no source is consulted.
 *
 * Never throws.
 */
export async function verifyPairingIdentityBinding(
  motebitId: string,
  transferredPublicKeyHex: string,
  options?: {
    successionSources?: readonly PairingSuccessionSource[];
    /**
     * The relay's served chain. Fetched once: the last fallback source, and
     * always the fork check once the id binds (see above).
     */
    relaySuccession?: () => Promise<readonly unknown[]>;
    /** A guardian public key pinned on THIS device (never one the pairing supplied). */
    guardianKey?: string;
  },
): Promise<PairingIdentityBindingResult> {
  const refuse = (
    code: PairingIdentityRefusalCode,
    reason: string,
  ): PairingIdentityBindingResult => ({
    accepted: false,
    identityBinding: "invalid",
    code,
    reason,
  });
  const id = typeof motebitId === "string" ? motebitId : "";
  const legacy = CANONICAL_UUID_V7.test(id) || CANONICAL_UUID_V4.test(id);
  if (!legacy && !CANONICAL_UUID_V8.test(id) && !CANONICAL_DID_KEY.test(id)) {
    return refuse(
      "malformed_id",
      `motebit_id ${JSON.stringify(id)} is not a canonical motebit_id (a lowercase UUIDv7, UUIDv8 or UUIDv4, or a did:key)`,
    );
  }
  if (
    typeof transferredPublicKeyHex !== "string" ||
    !/^[0-9a-fA-F]{64}$/.test(transferredPublicKeyHex)
  ) {
    return refuse("malformed_key", "the transferred identity key is not a 32-byte public key");
  }
  const held = transferredPublicKeyHex.toLowerCase();
  if (legacy) return { accepted: true, identityBinding: "unverified", relayCheck: "not_checked" };

  const guardianKey = options?.guardianKey?.toLowerCase();
  // The relay's chain, fetched at most once. Bounded like every source: it is
  // untrusted, and a legitimate chain is a handful of links.
  const relayLoader = options?.relaySuccession;
  let relayFetch: Promise<unknown[] | null> | undefined;
  const relayRecords = (): Promise<unknown[] | null> =>
    (relayFetch ??= (async () => {
      try {
        const got = await relayLoader!();
        return Array.isArray(got) ? (got as unknown[]).slice(0, MAX_PAIRING_RECORDS) : null;
      } catch {
        return null;
      }
    })());

  // Bind: the id commits to the key itself, or a verified lineage connects them.
  const records: unknown[] = [];
  let bound = await verifySovereignBinding(id, held);
  let guardianOnly = false;
  // The verified links genesis → held (none when the id commits to `held` itself).
  let links: KeySuccessionRecord[] = [];
  if (!bound) {
    const sources: PairingSuccessionSource[] = [...(options?.successionSources ?? [])];
    if (relayLoader) sources.push(async () => (await relayRecords()) ?? []);
    for (const source of sources) {
      try {
        const got = typeof source === "function" ? await source() : source;
        // Bounded: a source is untrusted, and a legitimate chain is a handful
        // of links — never let one make this device verify without limit.
        if (Array.isArray(got)) records.push(...(got as unknown[]).slice(0, MAX_PAIRING_RECORDS));
      } catch {
        continue; // a source that fails contributes nothing
      }
      const lineage = await pairingLineage(id, held, records, guardianKey);
      if (lineage.kind === "rooted") {
        bound = true;
        links = lineage.links;
        break;
      }
      if (lineage.kind === "guardian") guardianOnly = true;
    }
  }
  if (bound) {
    // The fork check: the relay's served chain is ALWAYS fetched when a relay
    // is given; the lineage's own records are checked even when it is not.
    const served = relayLoader ? await relayRecords() : null;
    const fork = await pairingForkEvidence(id, held, records, served ?? [], guardianKey);
    if (fork !== null) {
      return refuse(
        "identity_fork",
        `identity fork detected for motebit_id ${id}: ${fork}. This key is not the identity's current key — pair from a device that holds the current key`,
      );
    }
    const relayCheck: PairingRelayCheck = !relayLoader
      ? "not_checked"
      : served === null
        ? "unreachable"
        : "no_conflict";
    return { accepted: true, identityBinding: "sovereign", relayCheck, lineage: links };
  }
  if (guardianOnly) {
    return refuse(
      "guardian_recovery_unverifiable",
      `motebit_id ${id} was recovered through its guardian, and a guardian-recovery link cannot be checked while pairing (no guardian key is pinned on this device). Restore this device from the identity's motebit.md and its current recovery seed instead`,
    );
  }
  return refuse(
    "no_verified_lineage",
    `motebit_id ${id} does not bind to the transferred identity key (no verified succession chain connects them)`,
  );
}

/**
 * Canonical leaf of the identity-transparency log: the operator's
 * non-equivocable commitment that motebit `motebitId`'s current identity key is
 * `currentKeyHex`. Hex SHA-256 of the JCS-canonical commitment. The relay that
 * produces the log and the verifier that checks inclusion MUST agree on this
 * convention. See `docs/doctrine/identity-binding-verification.md`.
 */
export async function identityLogLeaf(
  motebitId: string,
  currentKeyHex: string,
  treeHashVersion: MerkleTreeVersion = "merkle-sha256-plain-v1",
): Promise<string> {
  // Routes through the canonical leaf primitive so the RFC 6962 §2.1 leaf tag
  // (under v2) is applied in exactly one place. v1 (default) is byte-identical
  // to the previous `sha256(canonicalJson(...))`.
  return canonicalLeaf(
    {
      type: "motebit-identity-binding",
      motebit_id: motebitId,
      public_key: currentKeyHex,
    },
    treeHashVersion,
  );
}

/** Merkle inclusion proof of an identity-log leaf under an anchored root. */
export interface IdentityLogInclusionProof {
  /** Leaf position in the bottom layer (0-based). */
  readonly index: number;
  /** Sibling hashes, leaf-to-root order (hex). */
  readonly siblings: string[];
  /** Bottom-up layer cardinalities. */
  readonly layerSizes: number[];
  /**
   * The anchored Merkle root the proof must reconstruct (hex). Confirming this
   * root is actually posted on-chain by the operator is a SEPARATE check, the
   * verifier-caller's responsibility — it is what makes anchored binding
   * non-zero-network and defeats split-view equivocation.
   */
  readonly anchoredRoot: string;
  /**
   * Tree-hash recipe for the leaf + Merkle path. **Absent ⇒
   * `merkle-sha256-plain-v1`** — proofs minted before this axis existed verify
   * unchanged. Resolved fail-closed: an unknown value rejects the binding
   * (never silently downgrades). A v2 identity-log producer emits it.
   */
  readonly tree_hash_version?: MerkleTreeVersion;
}

/**
 * Anchored identity binding: sovereign-root binding (via
 * {@link verifyKeyBindingAtTime}) AND the motebit's current identity key is
 * committed in the identity-transparency log under `proof.anchoredRoot`. The
 * Merkle inclusion is the operator's non-equivocation — it cannot serve a forked
 * chain whose head differs from the anchored leaf. Returns the sovereign
 * `KeyBindingResult` when both hold; `bound: false` if either fails.
 *
 * NOTE: this proves inclusion under a *given* root; verifying that root is the
 * one the operator anchored on-chain is the caller's cross-check. The caller must
 * also confirm `identity.motebit_id` is the receipt's claimed motebit — this
 * primitive binds a key to the supplied identity file, not to a receipt.
 *
 * `trustedGuardianPublicKeyHex` has the same meaning as in
 * {@link verifyKeyBindingAtTime}: the caller's own trust decision, never the
 * guardian the presented identity file names.
 */
export async function verifyIdentityBindingAnchored(
  identity: MotebitIdentityFile,
  signingKeyHex: string,
  atTimestampMs: number,
  proof: IdentityLogInclusionProof,
  trustedGuardianPublicKeyHex?: string,
): Promise<KeyBindingResult> {
  const sovereign = await verifyKeyBindingAtTime(
    identity,
    signingKeyHex,
    atTimestampMs,
    trustedGuardianPublicKeyHex,
  );
  if (!sovereign.bound) return sovereign;

  // Resolve the tree-hash version at the boundary: absent ⇒ v1, unknown ⇒
  // reject fail-closed (never silently downgrade). Both the leaf builder and the
  // inclusion check then receive a narrow, supported version.
  const treeHashVersion = resolveTreeHashVersion(proof.tree_hash_version);
  if (treeHashVersion === null) {
    return {
      bound: false,
      ...(sovereign.genesisPublicKey ? { genesisPublicKey: sovereign.genesisPublicKey } : {}),
      reason: `unknown tree_hash_version "${String(proof.tree_hash_version)}" on identity-log proof`,
    };
  }

  const leaf = await identityLogLeaf(
    identity.motebit_id,
    identity.identity.public_key,
    treeHashVersion,
  );
  const included = await verifyMerkleInclusion(
    leaf,
    proof.index,
    proof.siblings,
    proof.layerSizes,
    proof.anchoredRoot,
    treeHashVersion,
  );
  if (!included) {
    return {
      bound: false,
      ...(sovereign.genesisPublicKey ? { genesisPublicKey: sovereign.genesisPublicKey } : {}),
      reason: "identity key is not included in the anchored transparency log",
    };
  }
  return sovereign;
}

// ===========================================================================
// Receipt verification
// ===========================================================================

async function verifyReceiptSignature(
  receipt: ExecutionReceipt,
  publicKey: Uint8Array,
): Promise<{ valid: boolean; error?: string }> {
  const { signature, ...body } = receipt;

  // Failure messages cite spec/execution-ledger-v1.md §11.2 (the signature
  // section), phrased to match the Python reference verifier byte-for-byte —
  // the cross-language conformance story depends on both verifiers reporting
  // the same spec violation for the same artifact.
  if (!signature || signature.trim() === "") {
    return { valid: false, error: "§11.2 violation: receipt signature is empty" };
  }

  let sig: Uint8Array;
  try {
    sig = fromBase64Url(signature);
  } catch {
    return { valid: false, error: "§11.2 violation: receipt signature is not valid base64url" };
  }

  if (sig.length !== 64) {
    return {
      valid: false,
      error: `§11.2 violation: receipt signature must be 64 bytes, got ${sig.length}`,
    };
  }

  const canonical = canonicalJson(body);
  const message = new TextEncoder().encode(canonical);
  // ExecutionReceipts are signed under motebit-jcs-ed25519-b64-v1 (JCS
  // canonicalization, base64url signature encoding). Older receipts
  // that don't yet carry a `suite` field still verify here — the
  // cryptosuite-agility pass flips this to read the artifact's own
  // `suite` field once every receipt constructor includes it.
  const valid = await verifyBySuite("motebit-jcs-ed25519-b64-v1", message, sig, publicKey);
  return { valid };
}

/**
 * Verify a single `ExecutionReceipt` by:
 *
 *   1. Resolving the signer key — `receipt.public_key` (embedded hex) is
 *      the canonical source. A receipt without an embedded key cannot
 *      be verified offline; verification fails with a typed error.
 *   2. Verifying the Ed25519 signature over the receipt's content hash
 *      (per `spec/execution-ledger-v1.md` §6).
 *   3. Recursively verifying each entry in `delegation_receipts` (§11.5)
 *      so multi-hop chains are fully audited.
 *
 * Returns a `ReceiptVerifyResult` with the signer's `did:key`, the
 * outer signature validity, and an array of nested delegation results.
 * Fail-closed on every error path — missing key, wrong key length,
 * malformed hex, signature mismatch.
 *
 * Consumed by `@motebit/state-export-client::verifyInnerSignedReceipts`
 * to recursively check each `signed_receipts` entry inside a v1.1
 * relay-assembled execution-ledger reconstruction
 * (`spec/execution-ledger-v1.md` §4.3) and by `motebit-verify
 * content-artifact --verify-inner` for the same purpose at the CLI.
 *
 * Closes the operator-trust gap at the consumer side: a verifier with
 * v1.1 inner receipts in hand can prove "motebit X did this work"
 * directly against motebit X's own public key, without trusting the
 * relay's word.
 */
export async function verifyReceipt(
  receipt: ExecutionReceipt,
  options?: VerifyOptions,
): Promise<ReceiptVerifyResult> {
  // Two modes, two code paths. The default (signature-only) path is the
  // merge-base's verifyReceipt verbatim — its lenient key decode, its keyless
  // early return, its child handling (a non-object `delegation_receipts` entry
  // throws, as it always has). Its verdicts may not change by a byte before a
  // major release (docs/design/payment-receipt-wellformed-stop-condition.md §3;
  // locked by apps/cli/src/__tests__/default-verdict-differential.test.ts).
  // Every tightening — the 64-hex key rule, the full nested walk, the §11.4
  // and §11.5 strictness — lives behind `strictHashBinding` only.
  if (options?.strictHashBinding) return verifyReceiptStrictAtDepth(receipt, options, 0);
  return verifyReceiptDefault(receipt);
}

/**
 * The default (signature-only) `verifyReceipt`: byte-for-byte the merge-base
 * behaviour. Do not tighten it here; tighten the strict path.
 */
async function verifyReceiptDefault(receipt: ExecutionReceipt): Promise<ReceiptVerifyResult> {
  // Resolve public key: embedded in receipt, or fail
  let publicKey: Uint8Array | null = null;
  let signerDid: string | undefined;

  if (receipt.public_key) {
    try {
      publicKey = hexToBytes(receipt.public_key);
      if (publicKey.length === 32) {
        signerDid = publicKeyToDidKey(publicKey);
      } else {
        publicKey = null;
      }
    } catch {
      publicKey = null;
    }
  }

  if (!publicKey) {
    // Recursively verify delegations even if root can't be verified
    const delegations = await verifyReceiptDelegationsDefault(receipt);
    return {
      type: "receipt",
      valid: false,
      receipt,
      errors: [
        {
          message: "§11.3 violation: No embedded public_key — cannot verify without known keys",
        },
      ],
      ...(delegations.length > 0 ? { delegations } : {}),
    };
  }

  const sigResult = await verifyReceiptSignature(receipt, publicKey);
  const errors: VerificationError[] = [];

  if (!sigResult.valid) {
    errors.push({
      message: sigResult.error ?? "§11.2 violation: Ed25519 signature did not verify",
    });
  }

  // Recursively verify delegation receipts
  const delegations = await verifyReceiptDelegationsDefault(receipt);
  const delegationErrors = delegations.filter((d) => !d.valid);
  for (const d of delegationErrors) {
    errors.push({
      message: `§11.5 violation: delegation ${d.receipt?.task_id ?? "unknown"} verification failed`,
      path: `delegation_receipts`,
    });
  }

  return {
    type: "receipt",
    valid: sigResult.valid && delegationErrors.length === 0,
    receipt,
    signer: signerDid,
    keySource: "embedded",
    ...(delegations.length > 0 ? { delegations } : {}),
    ...(errors.length > 0 ? { errors } : {}),
  };
}

/** The default path's children: each verified in default mode, as the merge-base did. */
async function verifyReceiptDelegationsDefault(
  receipt: ExecutionReceipt,
): Promise<ReceiptVerifyResult[]> {
  if (!receipt.delegation_receipts || receipt.delegation_receipts.length === 0) {
    return [];
  }
  return Promise.all(receipt.delegation_receipts.map((dr) => verifyReceiptDefault(dr)));
}

/**
 * Strict `verifyReceipt` (`strictHashBinding`) at a known nesting depth (0 =
 * the outer receipt). Strict hash binding is carried into every
 * `delegation_receipts` entry at every depth, and its failures name the depth
 * and `task_id` of the offending child. Only a 64-hex-character `public_key`
 * is a usable key; every node is walked whether or not its parent's key was
 * usable; a non-object child is a §11.5 shape failure, never a TypeError.
 */
async function verifyReceiptStrictAtDepth(
  receipt: ExecutionReceipt,
  options: VerifyOptions,
  depth: number,
): Promise<ReceiptVerifyResult> {
  // Resolve public key: embedded in receipt, or fail. Only 64 hex characters
  // (32 bytes) is a usable key; anything else is treated as absent.
  let publicKey: Uint8Array | null = null;
  let signerDid: string | undefined;

  if (typeof receipt.public_key === "string" && /^[0-9a-fA-F]{64}$/.test(receipt.public_key)) {
    publicKey = hexToBytes(receipt.public_key);
    signerDid = publicKeyToDidKey(publicKey);
  }

  const errors: VerificationError[] = [];
  let sigValid = false;
  if (!publicKey) {
    errors.push({
      message: "§11.3 violation: No embedded public_key — cannot verify without known keys",
    });
  } else {
    const sigResult = await verifyReceiptSignature(receipt, publicKey);
    sigValid = sigResult.valid;
    if (!sigResult.valid) {
      errors.push({
        message: sigResult.error ?? "§11.2 violation: Ed25519 signature did not verify",
      });
    }
  }

  // Recursively verify delegation receipts — whether or not this node's key
  // was usable, so every depth is walked.
  const delegations = await verifyReceiptDelegationsStrict(receipt, options, depth);
  const delegationErrors = delegations.filter((d) => !d.valid);
  for (const d of delegationErrors) {
    const base = `§11.5 violation: delegation ${d.receipt?.task_id ?? "unknown"} verification failed`;
    // Strict mode surfaces the child's own reasons so a nested result_hash
    // mismatch is named (depth + task_id) at the top level.
    const detail =
      d.errors && d.errors.length > 0 ? `: ${d.errors.map((e) => e.message).join("; ")}` : "";
    errors.push({
      message: `${base}${detail}`,
      path: `delegation_receipts`,
    });
  }

  // service_result_hash is optional; when present it must be a SHA-256 hex
  // digest like every other hash field (spec/settlement-v1.md §7). Strict
  // only: the signature-only default stays the merge-base's verdict (a default
  // tightening waits for the next major — see
  // docs/design/payment-receipt-wellformed-stop-condition.md §3).
  let serviceHashOk = true;
  if (receipt.service_result_hash !== undefined) {
    serviceHashOk =
      typeof receipt.service_result_hash === "string" &&
      /^[0-9a-f]{64}$/.test(receipt.service_result_hash);
    if (!serviceHashOk) {
      errors.push({
        message: "service_result_hash must be 64 lowercase hex characters (SHA-256)",
        path: "service_result_hash",
      });
    }
  }

  // Strict mode: the signature proves authenticity, NOT that result_hash binds
  // the result field. Recompute it per spec and reject a self-inconsistent
  // receipt (one whose result_hash a third party can't reproduce from result).
  // Independent of the key: a node whose signature cannot be checked still
  // has its binding checked.
  //
  // A string with an unpaired UTF-16 surrogate has no UTF-8 form (§11.4), so
  // strict mode rejects the node outright (one reason, no hash comparison).
  // Signature-only verification keeps main's behaviour: receipts signed before
  // producers stopped emitting one verify over their JCS-escaped bytes, which
  // the runtime and relay signature checks (`verifyExecutionReceipt`) accept.
  let resultHashOk = true;
  const { signature: _signature, ...unsignedBody } = receipt;
  const unicodeOk = !hasUnpairedSurrogate(unsignedBody);
  // A binding failure, not a signature one: the signature over the escaped
  // JCS bytes may well verify; what fails is that result_hash can bind them.
  if (!unicodeOk) {
    const where =
      depth === 0 ? "" : ` (delegation depth ${depth}, task_id ${receipt.task_id ?? "unknown"})`;
    errors.push({ message: `${UNPAIRED_SURROGATE_ERROR}${where}`, path: "result_hash" });
  }
  if (unicodeOk) {
    const result: unknown = receipt.result;
    resultHashOk =
      typeof result === "string" &&
      (await hash(new TextEncoder().encode(result))) === receipt.result_hash;
    if (!resultHashOk) {
      const where =
        depth === 0 ? "" : ` (delegation depth ${depth}, task_id ${receipt.task_id ?? "unknown"})`;
      errors.push({
        message: `result_hash does not equal hex(SHA-256(result))${where} — receipt is not self-consistent (strict mode)`,
        path: "result_hash",
      });
    }
  }

  return {
    type: "receipt",
    valid: sigValid && delegationErrors.length === 0 && resultHashOk && serviceHashOk && unicodeOk,
    receipt,
    ...(signerDid !== undefined ? { signer: signerDid, keySource: "embedded" as const } : {}),
    ...(delegations.length > 0 ? { delegations } : {}),
    ...(errors.length > 0 ? { errors } : {}),
  };
}

/** The §11.4 reason for a receipt carrying an unpaired UTF-16 surrogate. */
const UNPAIRED_SURROGATE_ERROR =
  "§11.4 violation: receipt contains a string with an unpaired UTF-16 surrogate — it has no UTF-8 encoding";

/** One failure at one node of a `verifyReceipt` tree. */
export interface ReceiptTreeError {
  /** 0 = the outer receipt; n = a `delegation_receipts` entry n levels down. */
  depth: number;
  /** The failing node's `task_id`, as carried by the receipt. */
  task_id: string | undefined;
  /**
   * The failing field: `"result_hash"` for a strict binding failure (a
   * mismatch, or a string with no UTF-8 form — §11.4),
   * `"service_result_hash"` for a malformed service hash; absent for a
   * signature / key failure (the node could not be authenticated).
   */
  path?: string;
  /** The verifier's reason, as `verifyReceipt` reported it on that node. */
  message: string;
}

/**
 * Flatten a `verifyReceipt` result into every node's OWN failures, at every
 * depth. The parent's aggregated `§11.5` entry (path `delegation_receipts`) is
 * skipped: the child it summarises is walked directly. Empty iff the tree is
 * valid. The one nested walk both CLIs (`motebit verify receipt`,
 * `motebit-verify`) read, so they cannot diverge on a nested receipt.
 */
export function collectReceiptTreeErrors(result: ReceiptVerifyResult): ReceiptTreeError[] {
  const out: ReceiptTreeError[] = [];
  const walk = (node: ReceiptVerifyResult, depth: number): void => {
    for (const e of node.errors ?? []) {
      if (e.path === "delegation_receipts") continue;
      out.push({
        depth,
        task_id: node.receipt?.task_id,
        ...(e.path !== undefined ? { path: e.path } : {}),
        message: e.message,
      });
    }
    for (const d of node.delegations ?? []) walk(d, depth + 1);
  };
  walk(result, 0);
  return out;
}

// ===========================================================================
// Structured verification verdicts (the VerificationVerdict arc) — producers
//
// Phase A.2.1: the receipt-path verdict. Composes the existing primitives
// (`verifyExecutionReceipt` + `verifySovereignBinding`) into the structured
// verdict whose axes cannot silently collapse to `true`. The
// token/grant/revocation verdict path (authority + a real revocation basis)
// ships in the next increment; here authority is `unknown` and revocation is
// `unchecked`, reported honestly rather than manufactured into a pass.
// Doctrine: docs/doctrine/verify-family-fail-closed.md § "The VerificationVerdict arc".
// ===========================================================================

/**
 * Structured verdict for a signed `ExecutionReceipt`. Unlike `verifyReceipt`
 * (which returns a bare `valid` boolean), every axis here states what was
 * ESTABLISHED and what remains UNKNOWN — so an `unverified` binding or an
 * `unchecked` revocation cannot read as a pass. A bare receipt carries no
 * authority/revocation context and is not a temporal claim; those axes report
 * "not established," never a manufactured pass.
 *
 * `identityBinding` is `sovereign` when the `motebit_id` commits to the embedded
 * key (offline-derivable) and `unverified` otherwise — `pinned`/`anchored`
 * require an external anchor (known-keys map / identity file / transparency
 * proof) not present on the bare offline path; that input lands with the next
 * increment.
 */
export async function verifyReceiptVerdict(receipt: SignableReceipt): Promise<VerificationVerdict> {
  const evidenceBasis: EvidenceRef[] = [];

  // Resolve the embedded key (same rule as `verifyReceipt`).
  let publicKey: Uint8Array | null = null;
  if (receipt.public_key) {
    try {
      const b = hexToBytes(receipt.public_key);
      if (b.length === 32) publicKey = b;
    } catch {
      publicKey = null;
    }
    evidenceBasis.push({ kind: "public_key", ref: receipt.public_key });
  }
  evidenceBasis.push({ kind: "receipt", ref: receipt.result_hash });

  // integrity — Ed25519 signature AND STRICT hash binding. A valid signature is
  // NOT sufficient: a receipt whose `result_hash` does not recompute to
  // hex(SHA-256(result)) is a valid signature over a self-inconsistent body —
  // the digest claims to address `result` but commits to different bytes. That
  // is exactly the silent-true this reshape exists to kill (the
  // sovereign-check-was-theater failure mode). `verified` IFF the signature
  // verifies AND `result_hash` binds `result`. The three invalid sub-causes
  // carry distinct repair codes.
  let integrity: IntegrityVerdict;
  let integrityRepair: RepairInstruction | undefined;
  if (!publicKey) {
    integrity = "invalid";
    integrityRepair = {
      code: "integrity.no_key",
      axis: "integrity",
      summary: "Receipt has no usable embedded public_key to verify against.",
      canonical: "docs/doctrine/verify-family-fail-closed.md",
      fix: "Obtain the receipt with its embedded `public_key` (hex), or supply the signer's key out of band.",
    };
  } else if (!(await verifyExecutionReceipt(receipt, publicKey))) {
    integrity = "invalid";
    integrityRepair = {
      code: "integrity.signature_invalid",
      axis: "integrity",
      summary: "Ed25519 signature did not verify over the receipt's canonical bytes.",
      canonical: "docs/doctrine/verify-family-fail-closed.md",
      fix: "The receipt was tampered or signed by a different key — re-fetch the authentic receipt; do not trust this copy.",
    };
  } else if ((await hash(new TextEncoder().encode(receipt.result))) !== receipt.result_hash) {
    integrity = "invalid";
    integrityRepair = {
      code: "integrity.hash_inconsistent",
      axis: "integrity",
      summary:
        "Signature verifies, but result_hash != hex(SHA-256(result)) — a valid signature over a self-inconsistent receipt; the digest does not bind the result.",
      canonical: "the receipt's result_hash field (recompute hex(SHA-256(result)))",
      fix: "result_hash MUST equal hex(SHA-256(result)). The signer committed an inconsistent digest — reject the receipt; never trust result_hash as a content address for the result.",
    };
  } else {
    integrity = "verified";
  }

  // identityBinding — sovereign is offline-derivable; pinned/anchored need an
  // external anchor not present here, so the rung is sovereign-or-unverified.
  let identityBinding: IdentityBindingVerdict = "unverified";
  if (publicKey && receipt.public_key && receipt.motebit_id) {
    identityBinding = (await verifySovereignBinding(receipt.motebit_id, receipt.public_key))
      ? "sovereign"
      : "unverified";
  }

  // A bare receipt has no authority/revocation context and makes no temporal
  // claim — report "not established," never a manufactured pass.
  const authority: AuthorityVerdict = "unknown";
  const revocation: RevocationVerdict = { status: "unchecked" };
  const temporalBasis: TemporalBasis = "clockless";

  // repair — integrity is the more fundamental; then identity.
  let repair: RepairInstruction | undefined = integrityRepair;
  if (!repair && identityBinding === "unverified") {
    repair = {
      code: "identity.binding_unverified",
      axis: "identityBinding",
      summary:
        "Signature verifies, but the key-to-motebit_id binding is NOT established (integrity only).",
      canonical: "docs/doctrine/identity-binding-verification.md",
      fix: "The motebit_id does not commit to this key (not sovereign). Establish a higher rung — supply an identity file / known-keys map (pinned) or a transparency-log inclusion proof (anchored) — before treating this as identity-verified.",
    };
  }

  return {
    type: "receipt",
    integrity,
    identityBinding,
    authority,
    revocation,
    temporalBasis,
    evidenceBasis,
    ...(repair ? { repair } : {}),
  };
}

/**
 * Fail-closed collapse of a verdict to a single boolean — the back-compat
 * adapter shape (consumer #2's constraint). Returns `true` ONLY when every
 * load-bearing axis is in its passing state: integrity verified, identity bound
 * (sovereign/anchored/pinned), authority valid, revocation fresh. `unchecked` /
 * `stale` / `unknown` / `unverified` / `revoked` all derive `false`, never a
 * silent `true`.
 *
 * STRICTER than the legacy per-function booleans by design — a bare receipt
 * with no authority/revocation context returns `false` here. If you only need
 * "a real signed receipt from someone," branch on `integrity` + `identityBinding`
 * directly rather than this collapse.
 */
export function isFullyVerified(verdict: VerificationVerdict): boolean {
  return (
    verdict.integrity === "verified" &&
    (verdict.identityBinding === "sovereign" ||
      verdict.identityBinding === "anchored" ||
      verdict.identityBinding === "pinned") &&
    verdict.authority === "valid" &&
    verdict.revocation.status === "fresh"
  );
}

/**
 * Authority for a per-tick token against its grant — WITHOUT the revocation
 * check (that is its own axis). Structural fit first (a tick of THIS grant,
 * scope narrowed, TTL bounded, grant signed), then the temporal window per the
 * mode. In `ordering` mode the wall-clock window is NOT consulted: validity
 * rests on the signature + grant structure at the token's own slot, so a
 * rolled-back verifier clock is irrelevant. In `wall_clock` mode the token's
 * `not_before`/`expires_at` are judged against `now` — a rolled-back clock can
 * read a valid token as `not_yet_valid`.
 */
async function computeTokenAuthority(
  token: DelegationToken,
  grant: StandingDelegation,
  now: number,
  mode: "wall_clock" | "ordering",
): Promise<AuthorityVerdict> {
  if (token.grant_id !== grant.grant_id) return "insufficient";
  if (
    token.delegator_id !== grant.delegator_id ||
    token.delegator_public_key !== grant.delegator_public_key ||
    token.delegate_id !== grant.delegate_id ||
    token.delegate_public_key !== grant.delegate_public_key
  ) {
    return "insufficient";
  }
  if (!isScopeNarrowed(grant.scope, token.scope)) return "insufficient";
  if (token.expires_at - token.issued_at > grant.max_token_ttl_ms) return "insufficient";

  // The grant's own validity (signature + lifetime), at the temporal reference —
  // the verifier's `now` (wall_clock) or the token's own slot (ordering). NOT the
  // revocation check: that is the orthogonal `revocation` axis.
  const ref = mode === "ordering" ? (token.not_before ?? token.issued_at) : now;
  if (!(await verifyStandingDelegation(grant, { checkExpiry: true, now: ref }))) {
    return "insufficient";
  }

  if (mode === "ordering") return "valid"; // ordering decides; wall-clock window not consulted

  if (token.not_before !== undefined && now < token.not_before) return "not_yet_valid";
  if (token.expires_at < now) return "expired";
  return "valid";
}

function buildVerdictRepair(
  integrity: IntegrityVerdict,
  identityBinding: IdentityBindingVerdict,
  authority: AuthorityVerdict,
  revocation: RevocationVerdict,
): RepairInstruction | undefined {
  if (integrity === "invalid") {
    return {
      code: "integrity.signature_invalid",
      axis: "integrity",
      summary: "Ed25519 signature did not verify over the artifact's canonical bytes.",
      canonical: "docs/doctrine/verify-family-fail-closed.md",
      fix: "Re-fetch the authentic artifact; do not trust this copy.",
    };
  }
  if (identityBinding === "unverified" || identityBinding === "invalid") {
    return {
      code: "identity.binding_unverified",
      axis: "identityBinding",
      summary: "Signature verifies, but the key-to-motebit_id binding is NOT established.",
      canonical: "docs/doctrine/identity-binding-verification.md",
      fix: "Establish a higher rung — supply an identity file / known-keys map (pinned) or a transparency-log inclusion proof (anchored) — before treating this as identity-verified.",
    };
  }
  if (authority !== "valid") {
    return {
      code: `authority.${authority}`,
      axis: "authority",
      summary: `Authority is "${authority}", not "valid" — the token does not currently confer the authority it claims.`,
      canonical: "spec/standing-delegation-v1.md",
      fix:
        authority === "not_yet_valid"
          ? "The token's activation window has not started under this temporal basis — do not act until its slot; if you judge validity by ordering, set temporalMode: 'ordering'."
          : authority === "expired"
            ? "The token's validity window has passed — mint a fresh tick under the grant."
            : "The token is not a valid tick of this grant (scope/parties/TTL/grant). Re-mint within the grant's ceiling.",
    };
  }
  if (revocation.status !== "fresh") {
    return {
      code: `revocation.${revocation.status}`,
      axis: "revocation",
      summary:
        revocation.status === "revoked"
          ? "The standing grant behind this token is REVOKED — every tick minted under it is dead authority."
          : revocation.status === "unchecked"
            ? "Revocation was not checked — no revocation set was supplied."
            : "The revocation set is stale beyond the accepted tolerance.",
      canonical: "docs/doctrine/verify-family-fail-closed.md",
      fix:
        revocation.status === "revoked"
          ? "Reject this token and every token minted under the grant; the only safe action is to stop."
          : revocation.status === "unchecked"
            ? "Supply the revocation set (build the isRevoked seam via findGrantRevocation) and re-verify."
            : "Obtain a fresher revocation set (a newer ledger root or stapled freshness proof) and re-verify.",
    };
  }
  return undefined;
}

/**
 * Structured verdict for a per-tick `DelegationToken` evaluated against its
 * `StandingDelegation` (Phase A.2.2). The token/grant/revocation path — where
 * the axes most need to stay orthogonal: a token can be perfectly in-TTL and
 * well-formed (`authority: "valid"`) while the grant behind it is revoked
 * (`revocation: "revoked"`), and a bare boolean would read a pass. The verdict
 * keeps them separate so no consumer composes a pass over a dead grant.
 *
 * `temporalMode` selects how the token's validity window is judged, reported as
 * `temporalBasis`:
 *   - `"wall_clock"` (default): `not_before`/`expires_at` checked against `now`
 *     — `temporalBasis: "local_clock"`. A rolled-back clock can flip a valid
 *     token to `authority: "not_yet_valid"` (the live behavior of a wall-clock
 *     monitor today).
 *   - `"ordering"`: the wall-clock window is NOT consulted; validity rests on
 *     the signature + grant structure at the token's slot — `temporalBasis:
 *     "clockless"`, so a wall-clock rollback is irrelevant.
 *
 * Revocation is ORTHOGONAL to authority, checked over the caller's `revocations`
 * set: `revoked` when a binding revocation is found, `fresh` when the set was
 * consulted and the grant is absent, `unchecked` when no set was supplied.
 * `revocationFreshness` (basis + asOf) describes the set the caller holds — for
 * a self-hosted offline set, `{ basis: "asserted", … }`, which the consumer
 * down-weights.
 */
export async function verifyDelegationTokenVerdict(
  token: DelegationToken,
  grant: StandingDelegation,
  options?: {
    revocations?: readonly DelegationRevocation[];
    revocationFreshness?: RevocationFreshness;
    now?: number;
    temporalMode?: "wall_clock" | "ordering";
  },
): Promise<VerificationVerdict> {
  const now = options?.now ?? Date.now();
  const temporalMode = options?.temporalMode ?? "wall_clock";
  const evidenceBasis: EvidenceRef[] = [
    { kind: "delegation_token", ref: token.signature },
    { kind: "grant", ref: grant.grant_id },
    { kind: "public_key", ref: token.delegator_public_key },
  ];

  // integrity — the token's signature, clockless (the window is the authority axis).
  const integrity: IntegrityVerdict = (await verifyDelegation(token, { checkExpiry: false }))
    ? "verified"
    : "invalid";

  // identityBinding — sovereign binding of the token's signer (the delegator).
  const identityBinding: IdentityBindingVerdict = (await verifySovereignBinding(
    token.delegator_id,
    token.delegator_public_key,
  ))
    ? "sovereign"
    : "unverified";

  const authority = await computeTokenAuthority(token, grant, now, temporalMode);

  // revocation — orthogonal to authority; consulted over the caller's set.
  let revocation: RevocationVerdict;
  if (!options?.revocations) {
    revocation = { status: "unchecked" };
  } else {
    const rev = await findGrantRevocation(grant, options.revocations);
    const freshness: RevocationFreshness = options.revocationFreshness ?? {
      basis: "asserted",
      asOf: {},
    };
    if (rev) {
      revocation = { status: "revoked", freshness };
      evidenceBasis.push({ kind: "revocation", ref: rev.signature });
    } else {
      revocation = { status: "fresh", freshness };
    }
  }

  const temporalBasis: TemporalBasis = temporalMode === "ordering" ? "clockless" : "local_clock";
  const repair = buildVerdictRepair(integrity, identityBinding, authority, revocation);

  return {
    type: "delegation_token",
    integrity,
    identityBinding,
    authority,
    revocation,
    temporalBasis,
    evidenceBasis,
    ...(repair ? { repair } : {}),
  };
}

/**
 * Result of {@link verifyEvidenceProvenance}. Structured (not a bare boolean) so
 * a non-present result names WHY — same legibility discipline as the verdict.
 */
export type EvidenceProvenanceResult =
  | { present: true }
  | { present: false; reason: "digest_mismatch" | "projection_unresolved" | "span_absent" };

/**
 * Verify an {@link EvidenceProvenance} against the raw bytes it content-addresses
 * — the evidence-axis analog of signature integrity (verifiable-locality
 * extended from signatures to EVIDENCE; agency.computer co-design). The law: the
 * named `span` is an exact substring of `projection(bytes)`, where the bytes hash
 * to `provenance.digest`. It re-verifies PRESENCE ("is this claim backed by a
 * primary record?"), NEVER truth, with no oracle — the bytes either contain the
 * span or they don't.
 *
 * Domain-blind by construction: `projection` is an OPAQUE, app-owned recipe id,
 * so the projection is an INJECTED SEAM (same shape as `verifyStandingDelegation`'s
 * `isRevoked` — motebit never owns a projection catalog, which would be
 * document-format authority):
 *   - projection ABSENT  → the span is checked against the raw bytes directly
 *     (re-verifiable by construction, no shared code).
 *   - projection PRESENT + `resolveProjection` injected → apply, then check.
 *   - projection PRESENT + no resolver → FAIL CLOSED (`projection_unresolved`).
 *
 * `provenance.binding` (issuer authority) is NOT verified here — app-layer.
 * `locator` is advisory: the law is exact-substring presence, never a second
 * thing a re-verifier must reproduce.
 */
export async function verifyEvidenceProvenance(
  bytes: Uint8Array,
  provenance: EvidenceProvenance,
  opts?: {
    /**
     * Apply an opaque, app-owned projection recipe to the raw bytes and return
     * the projected text. Injected so motebit stays domain-blind; a present
     * `projection` with no resolver fails closed (`projection_unresolved`).
     *
     * Assumed TOTAL for any recipe it accepts: if the resolver THROWS, the
     * exception PROPAGATES — a resolver fault is a caller bug, not an evidence
     * verdict, and is never swallowed into a false `present:false` (that would let
     * a broken recipe masquerade as "evidence absent" and hide the bug). To signal
     * "I cannot resolve this recipe," OMIT the resolver and let the no-resolver
     * path fail closed (`projection_unresolved`) — never inject a throwing resolver
     * as a not-supported signal. (Contract clarified from agency.computer adoption,
     * 2026-06 — their wrapper injects a resolver only for the recipes it owns and
     * lets every other recipe fall through to `projection_unresolved`.)
     */
    resolveProjection?: (recipeId: string, bytes: Uint8Array) => string | Promise<string>;
  },
): Promise<EvidenceProvenanceResult> {
  // 1. Content-address the RAW, independently-obtainable bytes. `DigestAlgorithm`
  //    is `"sha-256"` today (the only member), so we hash directly; a second
  //    algorithm adds a dispatch here (the field carries the role so that is a
  //    registry append, not a wire break). An unknown algorithm fails closed —
  //    its value cannot match the sha-256 digest.
  const computed = await hash(bytes);
  if (computed.toLowerCase() !== provenance.digest.value.toLowerCase()) {
    return { present: false, reason: "digest_mismatch" };
  }

  // 2. Projection — the injected seam. motebit owns the law, never the recipe.
  let text: string;
  if (provenance.projection != null) {
    if (opts?.resolveProjection == null) {
      return { present: false, reason: "projection_unresolved" };
    }
    // The resolver is assumed total for recipes it accepts — a throw PROPAGATES
    // (a caller bug, not an evidence verdict; see the resolveProjection contract).
    // "Cannot resolve this recipe" is signaled by OMITTING the resolver above, not
    // by throwing here.
    text = await opts.resolveProjection(provenance.projection, bytes);
  } else {
    text = new TextDecoder().decode(bytes);
  }

  // 3. Exact-substring presence (locator is advisory, not load-bearing).
  return text.includes(provenance.span)
    ? { present: true }
    : { present: false, reason: "span_absent" };
}

/**
 * Verify a `ToolInvocationReceipt` resolved from auto-detection. Mirrors
 * `verifyReceipt`: resolves the signer key from the receipt's own `public_key`
 * (integrity, not identity binding — the rung is computed by `@motebit/verifier`)
 * and dispatches to `verifyToolInvocationReceipt`. Returns a structured result
 * with the same shape contract as the other arms, so a genuine tool-invocation
 * receipt gets a real verdict from `verify()` instead of falling through to a
 * misleading "invalid identity artifact."
 */
async function verifyToolInvocation(
  receipt: SignableToolInvocationReceipt,
): Promise<ToolInvocationVerifyResult> {
  let publicKey: Uint8Array | null = null;
  let signerDid: string | undefined;

  if (receipt.public_key) {
    try {
      publicKey = hexToBytes(receipt.public_key);
      if (publicKey.length === 32) {
        signerDid = publicKeyToDidKey(publicKey);
      } else {
        publicKey = null;
      }
    } catch {
      publicKey = null;
    }
  }

  if (!publicKey) {
    return {
      type: "tool-invocation",
      valid: false,
      toolInvocation: receipt,
      errors: [{ message: "No embedded public_key — cannot verify without known keys" }],
    };
  }

  const valid = await verifyToolInvocationReceipt(receipt, publicKey);
  return {
    type: "tool-invocation",
    valid,
    toolInvocation: receipt,
    signer: signerDid,
    keySource: "embedded",
    ...(valid ? {} : { errors: [{ message: "Ed25519 signature did not verify" }] }),
  };
}

async function verifyReceiptDelegationsStrict(
  receipt: ExecutionReceipt,
  options: VerifyOptions,
  depth: number,
): Promise<ReceiptVerifyResult[]> {
  if (!Array.isArray(receipt.delegation_receipts) || receipt.delegation_receipts.length === 0) {
    return [];
  }
  return Promise.all(
    receipt.delegation_receipts.map((dr) =>
      // A JSON tree can hold anything here; an entry that is not a receipt
      // object is a §11.5 shape failure, never a TypeError out of the verifier.
      dr !== null && typeof dr === "object" && !Array.isArray(dr)
        ? verifyReceiptStrictAtDepth(dr, options, depth + 1)
        : Promise.resolve<ReceiptVerifyResult>({
            type: "receipt",
            valid: false,
            receipt: null,
            // No `path`: the node could not be authenticated at all (the
            // `delegation_receipts` path marks a parent's aggregate entry,
            // which collectReceiptTreeErrors skips).
            errors: [{ message: "§11.5 violation: delegation_receipts entry is not an object" }],
          }),
    ),
  );
}

// ===========================================================================
// Verifiable Credential verification (eddsa-jcs-2022)
// ===========================================================================

async function verifyDataIntegrity(
  document: Record<string, unknown>,
  proof: DataIntegrityProof,
): Promise<boolean> {
  if (proof.type !== "DataIntegrityProof" || proof.cryptosuite !== "eddsa-jcs-2022") {
    return false;
  }

  // Extract public key from verificationMethod (did:key URI)
  const did = proof.verificationMethod.split("#")[0]!;
  let publicKey: Uint8Array;
  try {
    publicKey = didKeyToPublicKey(did);
  } catch {
    return false;
  }

  // Reconstruct proof options (without proofValue)
  const { proofValue, ...proofOptions } = proof;

  const encoder = new TextEncoder();

  // Hash proof options and document separately
  const proofHash = await sha256(encoder.encode(canonicalJson(proofOptions)));
  const { proof: _proof, ...docWithoutProof } = document;
  const docHash = await sha256(encoder.encode(canonicalJson(docWithoutProof)));

  // Concatenate hashes and verify
  const combined = new Uint8Array(proofHash.length + docHash.length);
  combined.set(proofHash);
  combined.set(docHash, proofHash.length);

  // Decode signature (strip "z" prefix — base58btc multibase)
  if (!proofValue.startsWith("z")) return false;
  let signature: Uint8Array;
  try {
    signature = base58btcDecode(proofValue.slice(1));
  } catch {
    return false;
  }

  // W3C Verifiable Credentials use the eddsa-jcs-2022 cryptosuite:
  // JCS canonicalization over proof-options-hash || document-hash,
  // Ed25519 signature, multibase(base58btc) encoding. The `proof.cryptosuite`
  // field already declares this on-wire; the dispatcher routes the
  // primitive call.
  return verifyBySuite("eddsa-jcs-2022", combined, signature, publicKey);
}

/**
 * Bundle-shape input for `verifySkillBundle`. The full-verify
 * primitive — envelope signature + body hash + per-file hashes — runs
 * pure on these bytes, no I/O, no environment-specific shape.
 *
 * Body bytes are LF-normalized SKILL.md content (the exact bytes the
 * envelope's `body_hash` was computed over at sign time). Files map
 * each path declared in `envelope.files[]` to its raw bytes. Callers
 * with base64-encoded inputs (relay-served `SkillRegistryBundle`,
 * tarball decoders) decode to `Uint8Array` before calling.
 *
 * Single canonical primitive across surfaces:
 *   - `motebit-verify` CLI / `@motebit/verifier::verifySkillDirectory`
 *     reads from disk → builds this shape → calls `verifySkillBundle`.
 *   - Browser consumers (`motebit.com/skills`, third-party registries,
 *     CI pipelines) decode from base64 → builds this shape → calls
 *     `verifySkillBundle`.
 *
 * Both paths produce the same `SkillVerifyResult` with the same step
 * semantics. Same primitive, swap the I/O.
 */
export interface SkillBundleInput {
  readonly envelope: SkillEnvelope;
  /** LF-normalized SKILL.md body bytes — the exact bytes signed at envelope-sign time. */
  readonly body: Uint8Array;
  /** Per-path raw bytes for every entry in `envelope.files[]`. Omit a path to mark it missing. */
  readonly files?: Readonly<Record<string, Uint8Array>>;
}

/**
 * Verify a skill bundle end-to-end. Pure function — no I/O. Performs
 * the three independent verification axes:
 *
 *   1. Envelope signature — Ed25519 over the canonical envelope bytes.
 *   2. Body hash — `sha256(body)` cross-checked against `envelope.body_hash`.
 *   3. Per-file hashes — for each entry in `envelope.files[]`,
 *      `sha256(files[path])` cross-checked against `entry.hash`. A
 *      missing path (envelope declared it; bundle didn't ship bytes)
 *      surfaces as `valid: false` with `reason: "missing"`.
 *
 * `valid: true` iff every axis passed AND every declared file was
 * provided. The detailed step shape lets callers render per-axis
 * outcomes — the canonical doctrine is "every routing-input claim
 * MUST be visible to the user", and the same applies to verification:
 * a one-bit valid/invalid throws away which axis failed.
 *
 * Faithful to `services/relay/CLAUDE.md` rule 6 ("relay is a
 * convenience layer, not a trust root"): any consumer with a bundle
 * — from any source, motebit-served or not — answers "is this signed
 * AND do the bytes match what the publisher signed?" using only this
 * primitive, no relay or runtime contact required.
 */
export async function verifySkillBundle(input: SkillBundleInput): Promise<SkillVerifyResult> {
  const { envelope, body, files = {} } = input;

  // Step 1 — envelope signature.
  let publicKey: Uint8Array;
  try {
    publicKey = decodeSkillSignaturePublicKey(envelope.signature);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      type: "skill",
      valid: false,
      envelope,
      skill: `${envelope.skill.name}@${envelope.skill.version}`,
      steps: {
        envelope: { valid: false, reason: "bad_public_key" },
        body_hash: null,
        files: [],
      },
      errors: [{ message: `public key decode failed: ${msg}`, path: "signature.public_key" }],
    };
  }
  const sigDetail = await verifySkillEnvelopeDetailed(envelope, publicKey);
  const envelopeStep = { valid: sigDetail.valid, reason: sigDetail.reason };

  // Step 2 — body hash.
  const bodyHashActual = bytesToLowerHex(await sha256(body));
  const bodyHashStep = {
    valid: bodyHashActual === envelope.body_hash.toLowerCase(),
    expected: envelope.body_hash,
    actual: bodyHashActual,
  };

  // Step 3 — per-file hashes.
  const fileSteps: SkillFileVerifyResult[] = [];
  for (const entry of envelope.files) {
    const fileBytes = files[entry.path];
    if (fileBytes === undefined) {
      fileSteps.push({
        path: entry.path,
        valid: false,
        expected: entry.hash,
        actual: null,
        reason: "missing",
      });
      continue;
    }
    const actual = bytesToLowerHex(await sha256(fileBytes));
    fileSteps.push({
      path: entry.path,
      valid: actual === entry.hash.toLowerCase(),
      expected: entry.hash,
      actual,
      reason: actual === entry.hash.toLowerCase() ? "ok" : "hash_mismatch",
    });
  }

  // Aggregate verdict.
  const filesAllOk = fileSteps.every((f) => f.valid);
  const valid = envelopeStep.valid && bodyHashStep.valid && filesAllOk;

  const errors: VerificationError[] = [];
  if (!envelopeStep.valid) {
    errors.push({
      message: `envelope signature verification failed (${envelopeStep.reason})`,
      path: "signature",
    });
  }
  if (!bodyHashStep.valid) {
    errors.push({
      message: `body_hash mismatch — expected ${bodyHashStep.expected}, got ${bodyHashStep.actual}`,
      path: "body_hash",
    });
  }
  for (const f of fileSteps) {
    if (!f.valid) {
      errors.push({
        message:
          f.reason === "missing"
            ? `file declared in envelope.files[] but not provided in bundle: ${f.path}`
            : `file hash mismatch for ${f.path} — expected ${f.expected}, got ${f.actual ?? "<missing>"}`,
        path: `files[${f.path}]`,
      });
    }
  }

  return {
    type: "skill",
    valid,
    envelope,
    skill: `${envelope.skill.name}@${envelope.skill.version}`,
    signer: envelope.signature.public_key,
    steps: { envelope: envelopeStep, body_hash: bodyHashStep, files: fileSteps },
    ...(errors.length > 0 ? { errors } : {}),
  };
}

/**
 * Verify a `SkillEnvelope` at the signature layer only. Body-hash and
 * per-file cross-checks require on-disk bytes (the
 * `@motebit/verifier::verifySkillDirectory` walker populates them); this
 * layer leaves those steps unattempted so the result honestly reports
 * "envelope sig OK, full-verify pending" rather than false-positive a
 * tampered body that happens to ship a valid envelope sig.
 *
 * Result discipline: `valid: true` iff envelope sig verifies AND body +
 * file cross-checks were both attempted-and-passed. Bare envelope input
 * here returns `valid: false` with `errors[]` naming the unattempted
 * checks — the caller gets a clean signal that they need the on-disk
 * walker to complete the verification.
 */
async function verifySkillEnvelopeArtifact(envelope: SkillEnvelope): Promise<SkillVerifyResult> {
  let publicKey: Uint8Array;
  try {
    publicKey = decodeSkillSignaturePublicKey(envelope.signature);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      type: "skill",
      valid: false,
      envelope,
      skill: `${envelope.skill.name}@${envelope.skill.version}`,
      steps: {
        envelope: { valid: false, reason: "bad_public_key" },
        body_hash: null,
        files: [],
      },
      errors: [{ message: `public key decode failed: ${msg}`, path: "signature.public_key" }],
    };
  }
  const detail = await verifySkillEnvelopeDetailed(envelope, publicKey);
  const errors: VerificationError[] = [];
  if (!detail.valid) {
    errors.push({
      message: `envelope signature verification failed (${detail.reason})`,
      path: "signature",
    });
  }
  // Always emit the body/files-pending signal. A caller that has the
  // on-disk bytes (the verifier package's directory walker) augments
  // these axes; a caller that doesn't — the bare-envelope path used
  // by motebit-verify on a single skill-envelope.json — sees them as
  // skipped, which is structurally honest about what was checked.
  errors.push({
    message:
      "body_hash and files[] cross-check were not attempted — verifying a bare envelope JSON only checks the envelope signature. Use `verifySkillDirectory` from @motebit/verifier (or `motebit-verify <skill-directory>`) for full verification.",
    path: "body_hash",
  });
  return {
    type: "skill",
    valid: false,
    envelope,
    skill: `${envelope.skill.name}@${envelope.skill.version}`,
    signer: envelope.signature.public_key,
    steps: {
      envelope: { valid: detail.valid, reason: detail.reason },
      body_hash: null,
      files: [],
    },
    errors,
  };
}

const DEFAULT_CLOCK_SKEW_SECONDS = 60;

async function verifyCredential(
  vc: VerifiableCredential,
  clockSkewSeconds = DEFAULT_CLOCK_SKEW_SECONDS,
  hardwareAttestationVerifiers?: HardwareAttestationVerifiers,
): Promise<CredentialVerifyResult> {
  const errors: VerificationError[] = [];

  const skewMs = clockSkewSeconds * 1000;

  // Check expiry (with clock skew tolerance for distributed systems)
  let expired = false;
  if (vc.validUntil) {
    const expiresAt = new Date(vc.validUntil).getTime();
    if (Date.now() > expiresAt + skewMs) {
      expired = true;
      errors.push({ message: "Credential has expired", path: "validUntil" });
    }
  }

  // Check activation — `validFrom` is REQUIRED (credential-v1 §2.1: "when the
  // credential becomes valid"). A credential dated to activate in the future is
  // not yet valid, fail-closed — the temporal sibling of the expiry check.
  let notYetValid = false;
  if (vc.validFrom) {
    const activeAt = new Date(vc.validFrom).getTime();
    if (Date.now() + skewMs < activeAt) {
      notYetValid = true;
      errors.push({ message: "Credential is not yet valid", path: "validFrom" });
    }
  }

  // Revocation is a relay/federation concern (§6); the offline aggregator cannot
  // consult it. Surface that honestly rather than implying "not revoked".
  const revocationUnchecked = vc.credentialStatus !== undefined;

  // Verify proof
  const proofValid = await verifyDataIntegrity(vc as unknown as Record<string, unknown>, vc.proof);
  if (!proofValid) {
    errors.push({ message: "Credential proof verification failed", path: "proof" });
  }

  // Bind the signer to the issuer. The proof verifies under the key its own
  // `verificationMethod` names, so a valid signature alone says nothing about
  // WHO issued the credential: the signer must be the issuer (did:key only;
  // any other issuer DID method fails closed).
  const issuerDid = namedDidOf(vc.issuer);
  const issuerBound = proofSignerIs(vc.proof, issuerDid);
  if (!issuerBound) {
    errors.push({ message: "Credential issuer is not the proof signer", path: "issuer" });
  }
  const subjectId = vc.credentialSubject?.id;

  // Hardware-attestation verification (additive — absent claim = no
  // field; present claim = one more verification channel, reported
  // separately from the credential's own signature validity).
  const subject = vc.credentialSubject as
    | (Record<string, unknown> & {
        readonly hardware_attestation?: unknown;
        readonly identity_public_key?: unknown;
        readonly motebit_id?: unknown;
        readonly device_id?: unknown;
        readonly attested_at?: unknown;
      })
    | undefined;
  let hardwareAttestation: HardwareAttestationVerifyResult | undefined;
  if (
    subject !== undefined &&
    subject.hardware_attestation !== undefined &&
    subject.hardware_attestation !== null &&
    typeof subject.hardware_attestation === "object" &&
    typeof subject.identity_public_key === "string"
  ) {
    // Lift the subject fields that participate in the Swift-composed
    // JCS body for App Attest. `attested_at` is always on the subject;
    // `motebit_id` / `device_id` may appear on future credential
    // variants. The injected deviceCheck verifier uses them to
    // re-derive the body and byte-compare against the transmitted
    // clientDataHash. Every field is optional at this layer —
    // fail-closed behavior for a missing field lives inside the
    // verifier itself so the outer dispatcher stays uniform across
    // platforms.
    const deviceCheckContext = {
      ...(typeof subject.motebit_id === "string" ? { expectedMotebitId: subject.motebit_id } : {}),
      ...(typeof subject.device_id === "string" ? { expectedDeviceId: subject.device_id } : {}),
      ...(typeof subject.attested_at === "number"
        ? { expectedAttestedAt: subject.attested_at }
        : {}),
    };
    // The dispatcher may return a Promise when an injected adapter
    // (e.g. @motebit/crypto-appattest for device_check) is wired in.
    // Always `await` so the resulting shape is the canonical
    // `HardwareAttestationVerifyResult`.
    hardwareAttestation = await verifyHardwareAttestationClaim(
      subject.hardware_attestation as Parameters<typeof verifyHardwareAttestationClaim>[0],
      subject.identity_public_key,
      hardwareAttestationVerifiers,
      deviceCheckContext,
    );
  }

  return {
    type: "credential",
    valid: proofValid && issuerBound && !expired && !notYetValid,
    credential: vc,
    issuer: issuerDid,
    subject: subjectId,
    expired,
    ...(notYetValid ? { not_yet_valid: true } : {}),
    ...(revocationUnchecked ? { revocation_unchecked: true } : {}),
    ...(hardwareAttestation && { hardware_attestation: hardwareAttestation }),
    ...(errors.length > 0 ? { errors } : {}),
  };
}

// ===========================================================================
// Verifiable Presentation verification
// ===========================================================================

async function verifyPresentation(
  vp: VerifiablePresentation,
  clockSkewSeconds = DEFAULT_CLOCK_SKEW_SECONDS,
  hardwareAttestationVerifiers?: HardwareAttestationVerifiers,
): Promise<PresentationVerifyResult> {
  const errors: VerificationError[] = [];

  // Verify VP envelope proof
  const envelopeValid = await verifyDataIntegrity(
    vp as unknown as Record<string, unknown>,
    vp.proof,
  );
  if (!envelopeValid) {
    errors.push({ message: "Presentation proof verification failed", path: "proof" });
  }
  // The envelope's signer must be the holder it names (the same binding as a
  // credential's issuer).
  const holderBound = proofSignerIs(vp.proof, namedDidOf(vp.holder));
  if (!holderBound) {
    errors.push({ message: "Presentation holder is not the presentation signer", path: "holder" });
  }

  // Verify each contained credential
  const credentialResults: CredentialVerifyResult[] = [];
  for (let i = 0; i < vp.verifiableCredential.length; i++) {
    const vc = vp.verifiableCredential[i]!;
    const vcResult = await verifyCredential(vc, clockSkewSeconds, hardwareAttestationVerifiers);
    credentialResults.push(vcResult);
    if (!vcResult.valid) {
      errors.push({
        message: `Credential ${i} verification failed`,
        path: `verifiableCredential[${i}]`,
      });
    }
  }

  const allValid = envelopeValid && holderBound && credentialResults.every((c) => c.valid);

  return {
    type: "presentation",
    valid: allValid,
    presentation: vp,
    holder: vp.holder,
    credentials: credentialResults,
    ...(errors.length > 0 ? { errors } : {}),
  };
}

// ===========================================================================
// Public API
// ===========================================================================

/**
 * Verify any Motebit artifact: identity file, execution receipt,
 * verifiable credential, or verifiable presentation.
 *
 * Accepts strings (identity files, JSON) or parsed objects (receipts,
 * credentials, presentations). Detects the artifact type automatically.
 *
 * Use `options.expectedType` to fail fast if the artifact doesn't match
 * the expected type.
 *
 * @example
 * ```ts
 * import { verify } from "@motebit/crypto";
 *
 * // Identity file (string)
 * const r1 = await verify(identityFileContent);
 * if (r1.type === "identity" && r1.valid) console.log(r1.did);
 *
 * // Execution receipt (object or JSON string)
 * const r2 = await verify(receipt, { expectedType: "receipt" });
 * if (r2.type === "receipt" && r2.valid) console.log(r2.signer);
 *
 * // Verifiable credential
 * const r3 = await verify(credential);
 * if (r3.type === "credential" && r3.valid) console.log(r3.issuer);
 * ```
 */
export async function verify(artifact: unknown, options?: VerifyOptions): Promise<VerifyResult> {
  const detected = detectArtifactType(artifact);

  if (detected === null) {
    // Unrecognized artifact type — distinct from "valid:false on a known type."
    // Previously this returned a degenerate `type:"identity", valid:false`
    // ("backward compat"), which made an unrecognized blob indistinguishable
    // from a forged identity file. An honest verifier reports "I don't know
    // what this is" as its own result so a consumer never reads unrecognized as
    // forged. `valid` stays false (nothing was verified).
    const expected = options?.expectedType;
    return {
      type: "unknown",
      valid: false,
      reason: "unrecognized_artifact_type",
      errors: [
        {
          message: expected
            ? `Unrecognized artifact format (expected "${expected}")`
            : "Unrecognized artifact format",
        },
      ],
    };
  }

  if (options?.expectedType && options.expectedType !== detected) {
    return {
      type: detected,
      valid: false,
      ...(detected === "identity" ? { identity: null } : {}),
      ...(detected === "receipt" ? { receipt: null } : {}),
      ...(detected === "tool-invocation" ? { toolInvocation: null } : {}),
      ...(detected === "credential" ? { credential: null } : {}),
      ...(detected === "presentation" ? { presentation: null } : {}),
      ...(detected === "skill"
        ? {
            envelope: null,
            steps: {
              envelope: { valid: false, reason: "wrong_suite" },
              body_hash: null,
              files: [],
            },
          }
        : {}),
      errors: [{ message: `Expected type "${options.expectedType}" but detected "${detected}"` }],
    } as VerifyResult;
  }

  // Parse JSON strings into objects for non-identity types
  let resolved = artifact;
  if (typeof artifact === "string" && detected !== "identity") {
    try {
      resolved = JSON.parse(artifact) as unknown;
    } catch {
      return {
        type: detected,
        valid: false,
        ...(detected === "receipt" ? { receipt: null } : {}),
        ...(detected === "tool-invocation" ? { toolInvocation: null } : {}),
        ...(detected === "credential" ? { credential: null } : {}),
        ...(detected === "presentation" ? { presentation: null } : {}),
        ...(detected === "skill"
          ? {
              envelope: null,
              steps: {
                envelope: { valid: false, reason: "wrong_suite" },
                body_hash: null,
                files: [],
              },
            }
          : {}),
        errors: [{ message: "Failed to parse JSON" }],
      } as VerifyResult;
    }
  }

  switch (detected) {
    case "identity":
      return verifyIdentity(resolved as string);
    case "receipt":
      return verifyReceipt(resolved as ExecutionReceipt, options);
    case "tool-invocation":
      return verifyToolInvocation(resolved as SignableToolInvocationReceipt);
    case "credential":
      return verifyCredential(
        resolved as VerifiableCredential,
        options?.clockSkewSeconds,
        options?.hardwareAttestation,
      );
    case "presentation":
      return verifyPresentation(
        resolved as VerifiablePresentation,
        options?.clockSkewSeconds,
        options?.hardwareAttestation,
      );
    case "skill":
      return verifySkillEnvelopeArtifact(resolved as SkillEnvelope);
  }
}

// ===========================================================================
// Protocol signing primitives — sign and produce valid Motebit artifacts.
// Re-exported from sibling modules (bundled by tsup into a single file).
// ===========================================================================

export * from "./signing.js";
export * from "./artifacts.js";
export * from "./host-roster.js";
export * from "./roster-key-chain.js";
export {
  signVerifiableCredential,
  verifyVerifiableCredential,
  signVerifiablePresentation,
  verifyVerifiablePresentation,
  issueGradientCredential,
  issueReputationCredential,
  issueTrustCredential,
  createPresentation,
  type GradientCredentialSubject,
  type ReputationCredentialSubject,
  type TrustCredentialSubject,
} from "./credentials.js";
export {
  signContentArtifact,
  verifyContentArtifact,
  CONTENT_ARTIFACT_SUITE,
} from "./content-artifact.js";
export type {
  ContentArtifactManifest,
  SignContentArtifactOptions,
  VerifyContentArtifactResult,
} from "./content-artifact.js";
export {
  signEvalAttestation,
  verifyEvalAttestation,
  EVAL_ATTESTATION_SUITE,
  EVAL_KINDS_MIRROR,
} from "./eval-attestation.js";
export type { VerifyEvalAttestationResult } from "./eval-attestation.js";
export {
  signRoutingTranscript,
  verifyRoutingTranscript,
  ROUTING_TRANSCRIPT_SUITE,
  ROUTING_TRANSCRIPT_SPEC_MIRROR,
} from "./routing-transcript.js";
export type { VerifyRoutingTranscriptResult } from "./routing-transcript.js";
export {
  signSyncHoldReceipt,
  verifySyncHoldReceipt,
  computeSyncEventDigest,
  computeSyncEventDigestSync,
  SYNC_HOLD_RECEIPT_SUITE,
  SYNC_HOLD_RECEIPT_SPEC_MIRROR,
} from "./sync-hold-receipt.js";
export type {
  VerifySyncHoldReceiptResult,
  VerifySyncHoldReceiptExpectations,
  SyncDigestHash,
} from "./sync-hold-receipt.js";
export {
  signRevocationSetAttestation,
  verifyRevocationSetAttestation,
  signRevocationInclusionReceipt,
  verifyRevocationInclusionReceipt,
  computeRevocationRecordsDigest,
  verifyRevocationOmissionProof,
  verifyRevocationEquivocationProof,
  DELEGATION_REVOCATION_EVIDENCE_SUITE,
  DELEGATION_REVOCATION_SET_ATTESTATION_SPEC_MIRROR,
  DELEGATION_REVOCATION_INCLUSION_RECEIPT_SPEC_MIRROR,
  REFERENCE_REVOCATION_SET_ATTESTATION_MAX_AGE_MS,
  REFERENCE_REVOCATION_SET_ATTESTATION_CLOCK_SKEW_MS,
  REVOCATION_SET_ATTESTATION_CHALLENGE_MIN_LENGTH,
  REVOCATION_SET_ATTESTATION_CHALLENGE_MAX_LENGTH,
} from "./delegation-revocation-set-attestation.js";
export type {
  RevocationSetAttestationRefusal,
  RevocationSetAttestationFailureReason,
  VerifyRevocationSetAttestationResult,
  VerifyRevocationSetAttestationExpectations,
  RevocationOmissionProofFailureReason,
  VerifyRevocationOmissionProofResult,
  RevocationEquivocationProofFailureReason,
  VerifyRevocationEquivocationProofResult,
  RevocationInclusionReceiptFailureReason,
  VerifyRevocationInclusionReceiptResult,
  VerifyRevocationInclusionReceiptExpectations,
} from "./delegation-revocation-set-attestation.js";
export {
  computeCredentialLeaf,
  verifyCredentialAnchor,
  verifyRevocationAnchor,
  type CredentialAnchorVerifyResult,
  type CredentialAnchorProofFields,
  type ChainAnchorVerifier,
  type RevocationAnchorVerifyResult,
  type RevocationAnchorProof,
} from "./credential-anchor.js";
export {
  AGENT_SETTLEMENT_ANCHOR_SUITE,
  computeAgentSettlementLeaf,
  verifyAgentSettlementAnchor,
  type AgentSettlementAnchorVerifyResult,
  type AgentSettlementAnchorProofFields,
} from "./agent-settlement-anchor.js";
export {
  FEDERATION_SETTLEMENT_ANCHOR_SUITE,
  computeFederationSettlementLeaf,
  verifyFederationSettlementAnchor,
  type FederationSettlementAnchorVerifyResult,
  type FederationSettlementAnchorProofFields,
} from "./federation-settlement-anchor.js";
export {
  SKILL_SIGNATURE_SUITE,
  canonicalizeSkillManifestBytes,
  canonicalizeSkillEnvelopeBytes,
  signSkillManifest,
  signSkillEnvelope,
  verifySkillManifest,
  verifySkillManifestDetailed,
  verifySkillEnvelope,
  verifySkillEnvelopeDetailed,
  decodeSkillSignaturePublicKey,
  type SkillVerifyReason,
  type SkillVerifyDetail,
} from "./skills.js";
export {
  DELETION_CERTIFICATE_SUITE,
  WITNESS_OMISSION_DISPUTE_WINDOW_MS,
  canonicalizeMultiSignatureCert,
  canonicalizeHorizonCert,
  canonicalizeHorizonCertForWitness,
  signCertAsSubject,
  signCertAsOperator,
  signCertAsDelegate,
  signCertAsGuardian,
  signHorizonCertAsIssuer,
  signHorizonWitness,
  canonicalizeHorizonWitnessRequestBody,
  signHorizonWitnessRequestBody,
  verifyHorizonWitnessRequestSignature,
  verifyDeletionCertificate,
  verifyRetentionManifest,
  type DeletionCertificateVerifyResult,
  type DeletionCertificateVerifyContext,
  type RetentionManifestVerifyResult,
} from "./deletion-certificate.js";
export {
  canonicalizeWitnessOmissionDispute,
  signWitnessOmissionDispute,
  verifyWitnessOmissionDispute,
  type WitnessOmissionDisputeVerifyResult,
  type WitnessOmissionDisputeVerifyContext,
} from "./witness-omission-dispute.js";
export {
  verifyMerkleInclusion,
  hashLeaf,
  canonicalLeaf,
  resolveTreeHashVersion,
} from "./merkle.js";

// Agent-command envelope convention — the first consumer binding of
// signed-request-envelope@1.0: remote `command_request` ingress is
// signed by the agent's own identity, audience-bound to the target
// (`agent-command/{motebit_id}`), digest-bound to `{command, args}`.
// Relay verifies at ingress as defense in depth; every consuming
// surface re-verifies fail-closed. See
// `docs/doctrine/daemon-desktop-unification.md` increment 4.
//
// Sealed agent commands (signed-request-envelope-v1 §11): a distinct audience
// `agent-command-sealed/{motebit_id}`, payload `{command, sealed_args}`,
// the AAD builders both ends share, and the closed set of plaintext
// refusals a runtime may send.
export {
  agentCommandAudience,
  agentCommandPayload,
  agentCommandSealedAudience,
  agentCommandSealedPayload,
  agentCommandRequestAad,
  agentCommandResponseAad,
  agentCommandRefusal,
  readAgentCommandRefusal,
  AGENT_COMMAND_SEALED_CAPABILITY,
  AGENT_COMMAND_RUNTIME_VERBS,
  AGENT_COMMAND_REFUSALS,
  signAgentCommandEnvelope,
  verifyAgentCommandEnvelope,
  type AgentCommandRefusal,
  type AgentCommandRefusalResult,
  type AgentCommandVerdict,
} from "./agent-command.js";

// Federation signed messages v2 (spec/relay-federation-v1.md §3.5) — the one
// producer and one verifier of role-, signer-, recipient- and freshness-bound
// relay-to-relay signatures (heartbeat, heartbeat-ack, peer-remove today).
export {
  FEDERATION_MESSAGE_DOMAIN,
  FEDERATION_MESSAGE_KINDS,
  FEDERATION_MESSAGE_SUITE,
  federationBodyDigest,
  federationMessageBytes,
  parseFederationMessage,
  signFederationMessage,
  verifyFederationMessage,
  type FederationMessageEnvelope,
  type FederationMessageKind,
  type FederationMessageRefusal,
  type FederationMessageVerdict,
  type SignedFederationMessage,
} from "./federation-message.js";
