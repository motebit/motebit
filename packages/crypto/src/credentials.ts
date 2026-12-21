/**
 * Verifiable Credentials (W3C VC Data Model 2.0) with eddsa-jcs-2022 cryptosuite.
 *
 * Signing and verification of W3C Verifiable Credentials and Presentations
 * using the protocol's canonical Ed25519 + JCS pipeline.
 *
 * Moved from BSL @motebit/encryption to the permissive floor in @motebit/crypto (Apache-2.0).
 */

import {
  canonicalJson,
  canonicalJsonForSigning,
  ed25519Sign,
  ed25519Verify,
  base58btcEncode,
  base58btcDecode,
  publicKeyToDidKey,
  didKeyToPublicKey,
  sha256,
} from "./signing.js";

// === Types ===

export interface DataIntegrityProof {
  type: "DataIntegrityProof";
  cryptosuite: "eddsa-jcs-2022";
  created: string;
  verificationMethod: string;
  proofPurpose: "assertionMethod" | "authentication";
  proofValue: string;
}

export interface VerifiableCredential<T = Record<string, unknown>> {
  "@context": string[];
  type: string[];
  issuer: string;
  credentialSubject: T & { id: string };
  validFrom: string;
  validUntil?: string;
  credentialStatus?: { id: string; type: string };
  proof: DataIntegrityProof;
}

export interface VerifiablePresentation {
  "@context": string[];
  type: string[];
  holder: string;
  verifiableCredential: VerifiableCredential[];
  proof: DataIntegrityProof;
}

// === Credential Subject Types ===
// Inlined here to avoid importing from @motebit/protocol (verify has zero monorepo deps).

export interface GradientCredentialSubject {
  id: string;
  gradient: number;
  knowledge_density: number;
  knowledge_quality: number;
  graph_connectivity: number;
  temporal_stability: number;
  retrieval_quality: number;
  interaction_efficiency: number;
  tool_efficiency: number;
  curiosity_pressure: number;
  measured_at: number;
}

export interface ReputationCredentialSubject {
  id: string;
  success_rate: number;
  avg_latency_ms: number;
  task_count: number;
  trust_score: number;
  availability: number;
  sample_size: number;
  measured_at: number;
}

export interface TrustCredentialSubject {
  id: string;
  trust_level: string;
  interaction_count: number;
  successful_tasks: number;
  failed_tasks: number;
  first_seen_at: number;
  last_seen_at: number;
  /**
   * Optional hardware-attestation claim. Mirror of the same-named
   * field on `TrustCredentialSubject` in `@motebit/protocol`. Set when
   * a peer issuer has verified the subject's self-published
   * hardware-attestation credential and is folding the verified claim
   * into a peer credential about the subject. See
   * `spec/credential-v1.md` §3.4.
   */
  hardware_attestation?: HardwareAttestationClaim;
}

/** Mirror of `HardwareAttestationClaim` in `@motebit/protocol`. */
export interface HardwareAttestationClaim {
  platform:
    | "secure_enclave"
    | "tpm"
    | "play_integrity"
    | "android_keystore"
    | "device_check"
    | "webauthn"
    | "software";
  key_exported?: boolean;
  attestation_receipt?: string;
}

// === Internal helpers ===

function buildVerificationMethod(publicKey: Uint8Array): string {
  const did = publicKeyToDidKey(publicKey);
  const fragment = did.slice("did:key:".length);
  return `${did}#${fragment}`;
}

// === eddsa-jcs-2022 Signing ===

/**
 * Sign a document using eddsa-jcs-2022 (Data Integrity EdDSA Cryptosuites).
 *
 * 1. Separate proof options from document
 * 2. proofHash = SHA-256(canonicalJson(proofOptions))
 * 3. docHash = SHA-256(canonicalJson(documentWithoutProof))
 * 4. signature = Ed25519.sign(proofHash || docHash, privateKey)
 * 5. proofValue = "z" + base58btcEncode(signature)
 */
async function signDataIntegrity(
  document: Record<string, unknown>,
  privateKey: Uint8Array,
  publicKey: Uint8Array,
  proofPurpose: "assertionMethod" | "authentication",
): Promise<DataIntegrityProof> {
  const verificationMethod = buildVerificationMethod(publicKey);
  const created = new Date().toISOString();

  const proofOptions = {
    type: "DataIntegrityProof" as const,
    cryptosuite: "eddsa-jcs-2022" as const,
    created,
    verificationMethod,
    proofPurpose,
  };

  const encoder = new TextEncoder();
  const proofHash = await sha256(encoder.encode(canonicalJsonForSigning(proofOptions)));
  const { proof: _proof, ...docWithoutProof } = document;
  const docHash = await sha256(encoder.encode(canonicalJsonForSigning(docWithoutProof)));

  const combined = new Uint8Array(proofHash.length + docHash.length);
  combined.set(proofHash);
  combined.set(docHash, proofHash.length);

  const signature = await ed25519Sign(combined, privateKey);
  const proofValue = "z" + base58btcEncode(signature);

  return { ...proofOptions, proofValue };
}

/**
 * Verify a Data Integrity proof using eddsa-jcs-2022.
 */
async function verifyDataIntegritySigning(
  document: Record<string, unknown>,
  proof: DataIntegrityProof,
): Promise<boolean> {
  if (proof.type !== "DataIntegrityProof" || proof.cryptosuite !== "eddsa-jcs-2022") {
    return false;
  }

  const did = proof.verificationMethod.split("#")[0]!;
  let publicKey: Uint8Array;
  try {
    publicKey = didKeyToPublicKey(did);
  } catch {
    return false;
  }

  const { proofValue, ...proofOptions } = proof;

  const encoder = new TextEncoder();
  const proofHash = await sha256(encoder.encode(canonicalJson(proofOptions)));
  const { proof: _proof, ...docWithoutProof } = document;
  const docHash = await sha256(encoder.encode(canonicalJson(docWithoutProof)));

  const combined = new Uint8Array(proofHash.length + docHash.length);
  combined.set(proofHash);
  combined.set(docHash, proofHash.length);

  if (!proofValue.startsWith("z")) return false;
  let signature: Uint8Array;
  try {
    signature = base58btcDecode(proofValue.slice(1));
  } catch {
    return false;
  }

  return ed25519Verify(signature, combined, publicKey);
}

// === Signer <-> issuer binding ===

/**
 * The DID a credential's `issuer` (or a presentation's `holder`) names: the
 * value itself when it is a string, or its `id` when it is an object (W3C VC
 * 2.0 permits both). `undefined` when neither is a non-empty string.
 * Internal: not re-exported from the package entry.
 */
export function namedDidOf(party: unknown): string | undefined {
  if (typeof party === "string") return party.length > 0 ? party : undefined;
  if (party !== null && typeof party === "object") {
    const id = (party as { id?: unknown }).id;
    if (typeof id === "string" && id.length > 0) return id;
  }
  return undefined;
}

/**
 * Is the key that produced `proof` the key of the party `did` names?
 *
 * A Data Integrity proof verifies under the key its own `verificationMethod`
 * names, so a valid signature proves only that SOME key signed the document,
 * not that the named issuer did. This binds the two: the DID part of
 * `verificationMethod` (before `#`) must be exactly `did`.
 *
 * Only `did:key` resolves here (the key is the DID), so any other DID method
 * fails closed: this verifier cannot learn which keys such a DID authorizes,
 * and does not guess. Internal: not re-exported from the package entry.
 */
export function proofSignerIs(proof: unknown, did: string | undefined): boolean {
  if (typeof did !== "string" || !did.startsWith("did:key:")) return false;
  if (proof === null || typeof proof !== "object") return false;
  const vm = (proof as { verificationMethod?: unknown }).verificationMethod;
  if (typeof vm !== "string") return false;
  return vm.split("#")[0] === did;
}

// === Verifiable Credential Sign/Verify ===

export async function signVerifiableCredential<T = Record<string, unknown>>(
  unsignedVC: Omit<VerifiableCredential<T>, "proof">,
  privateKey: Uint8Array,
  publicKey: Uint8Array,
): Promise<VerifiableCredential<T>> {
  const proof = await signDataIntegrity(unsignedVC, privateKey, publicKey, "assertionMethod");
  return { ...unsignedVC, proof };
}

/**
 * Verify a W3C Verifiable Credential's Data Integrity proof + temporal validity.
 *
 * Checks, fail-closed: the proof's signer IS the credential's `issuer` (the DID
 * part of `proof.verificationMethod` equals the issuer's DID, `issuer` or
 * `issuer.id`; `did:key` only, any other issuer DID method is refused), the
 * `eddsa-jcs-2022` signature, `validUntil` (expiry), and `validFrom`
 * (not-yet-valid). `now` defaults to the wall clock.
 *
 * REVOCATION IS NOT CHECKED unless you wire `isRevoked`. A credential carrying a
 * `credentialStatus` (credential-v1 §6) is revocable; this function is I/O-free
 * and cannot consult the relay's revocation list. A `true` return means "validly
 * signed and within its validity window", NOT "not revoked". Pass
 * `isRevoked(statusId) => boolean` to enforce revocation — mirroring the
 * standing-delegation `isRevoked` seam. Omitting it on a revocable credential is
 * an explicit choice to trust without a revocation check.
 */
export async function verifyVerifiableCredential<T = Record<string, unknown>>(
  vc: VerifiableCredential<T>,
  options?: { now?: number; isRevoked?: (credentialStatusId: string) => boolean },
): Promise<boolean> {
  const now = options?.now ?? Date.now();
  if (vc.validUntil && now > new Date(vc.validUntil).getTime()) return false;
  if (vc.validFrom && now < new Date(vc.validFrom).getTime()) return false;
  if (vc.credentialStatus && options?.isRevoked?.(vc.credentialStatus.id) === true) return false;
  // Integrity is not authorization: the signature must be the ISSUER's.
  if (!proofSignerIs(vc.proof, namedDidOf(vc.issuer))) return false;
  return verifyDataIntegritySigning(vc as unknown as Record<string, unknown>, vc.proof);
}

// === Verifiable Presentation Sign/Verify ===

export async function signVerifiablePresentation(
  unsignedVP: Omit<VerifiablePresentation, "proof">,
  privateKey: Uint8Array,
  publicKey: Uint8Array,
): Promise<VerifiablePresentation> {
  const proof = await signDataIntegrity(unsignedVP, privateKey, publicKey, "authentication");
  return { ...unsignedVP, proof };
}

export async function verifyVerifiablePresentation(
  vp: VerifiablePresentation,
): Promise<{ valid: boolean; errors: string[] }> {
  const errors: string[] = [];

  const vpValid = await verifyDataIntegritySigning(
    vp as unknown as Record<string, unknown>,
    vp.proof,
  );
  if (!vpValid) {
    errors.push("Presentation proof is invalid");
  }
  if (!proofSignerIs(vp.proof, namedDidOf(vp.holder))) {
    errors.push("Presentation holder is not the presentation signer");
  }

  for (let i = 0; i < vp.verifiableCredential.length; i++) {
    const vc = vp.verifiableCredential[i]!;
    const vcValid = await verifyVerifiableCredential(vc);
    if (!vcValid) {
      errors.push(`Credential ${i} proof is invalid`);
    }
  }

  return { valid: errors.length === 0, errors };
}

// === Convenience Issuance Functions ===

const VC_TYPE_GRADIENT = "AgentGradientCredential";
const VC_TYPE_REPUTATION = "AgentReputationCredential";
const VC_TYPE_TRUST = "AgentTrustCredential";

const ONE_HOUR_MS = 60 * 60 * 1000;

export async function issueGradientCredential(
  snapshot: {
    gradient: number;
    knowledge_density: number;
    knowledge_quality: number;
    graph_connectivity: number;
    temporal_stability: number;
    retrieval_quality: number;
    interaction_efficiency: number;
    tool_efficiency: number;
    curiosity_pressure: number;
    timestamp: number;
  },
  privateKey: Uint8Array,
  publicKey: Uint8Array,
  subjectDid?: string,
  validForMs = ONE_HOUR_MS,
  statusEndpoint?: string,
): Promise<VerifiableCredential<GradientCredentialSubject>> {
  const issuerDid = publicKeyToDidKey(publicKey);
  const subject: GradientCredentialSubject = {
    id: subjectDid ?? issuerDid,
    gradient: snapshot.gradient,
    knowledge_density: snapshot.knowledge_density,
    knowledge_quality: snapshot.knowledge_quality,
    graph_connectivity: snapshot.graph_connectivity,
    temporal_stability: snapshot.temporal_stability,
    retrieval_quality: snapshot.retrieval_quality,
    interaction_efficiency: snapshot.interaction_efficiency,
    tool_efficiency: snapshot.tool_efficiency,
    curiosity_pressure: snapshot.curiosity_pressure,
    measured_at: snapshot.timestamp,
  };

  const now = new Date();
  const unsignedVC: Omit<VerifiableCredential<GradientCredentialSubject>, "proof"> = {
    "@context": ["https://www.w3.org/ns/credentials/v2"],
    type: ["VerifiableCredential", VC_TYPE_GRADIENT],
    issuer: issuerDid,
    credentialSubject: subject,
    validFrom: now.toISOString(),
    validUntil: new Date(now.getTime() + validForMs).toISOString(),
    ...(statusEndpoint
      ? { credentialStatus: { id: statusEndpoint, type: "RevocationList2024" } }
      : {}),
  };

  return signVerifiableCredential(unsignedVC, privateKey, publicKey);
}

export async function issueReputationCredential(
  snapshot: {
    success_rate: number;
    avg_latency_ms: number;
    task_count: number;
    trust_score: number;
    availability: number;
    measured_at: number;
  },
  privateKey: Uint8Array,
  publicKey: Uint8Array,
  subjectDid: string,
  validForMs = ONE_HOUR_MS,
  statusEndpoint?: string,
): Promise<VerifiableCredential<ReputationCredentialSubject>> {
  const issuerDid = publicKeyToDidKey(publicKey);
  const subject: ReputationCredentialSubject = {
    id: subjectDid,
    success_rate: snapshot.success_rate,
    avg_latency_ms: snapshot.avg_latency_ms,
    task_count: snapshot.task_count,
    trust_score: snapshot.trust_score,
    availability: snapshot.availability,
    sample_size: snapshot.task_count,
    measured_at: snapshot.measured_at,
  };

  const now = new Date();
  const unsignedVC: Omit<VerifiableCredential<ReputationCredentialSubject>, "proof"> = {
    "@context": ["https://www.w3.org/ns/credentials/v2"],
    type: ["VerifiableCredential", VC_TYPE_REPUTATION],
    issuer: issuerDid,
    credentialSubject: subject,
    validFrom: now.toISOString(),
    validUntil: new Date(now.getTime() + validForMs).toISOString(),
    ...(statusEndpoint
      ? { credentialStatus: { id: statusEndpoint, type: "RevocationList2024" } }
      : {}),
  };

  return signVerifiableCredential(unsignedVC, privateKey, publicKey);
}

export async function issueTrustCredential(
  trustRecord: {
    trust_level: string;
    interaction_count: number;
    successful_tasks?: number;
    failed_tasks?: number;
    first_seen_at: number;
    last_seen_at: number;
    /**
     * Optional verified `HardwareAttestationClaim` to embed in the
     * subject. Phase 1 of the hardware-attestation peer flow: the
     * issuer (delegator that consumed the worker's receipt) verifies
     * the worker's self-published claim via
     * `verifyHardwareAttestationClaim` and includes the verified claim
     * here. Routing aggregation reads this via
     * `aggregateHardwareAttestation`. Spec credential-v1 §3.4.
     */
    hardware_attestation?: HardwareAttestationClaim;
  },
  privateKey: Uint8Array,
  publicKey: Uint8Array,
  subjectDid: string,
  validForMs = ONE_HOUR_MS,
  statusEndpoint?: string,
): Promise<VerifiableCredential<TrustCredentialSubject>> {
  const issuerDid = publicKeyToDidKey(publicKey);
  const subject: TrustCredentialSubject = {
    id: subjectDid,
    trust_level: trustRecord.trust_level,
    interaction_count: trustRecord.interaction_count,
    successful_tasks: trustRecord.successful_tasks ?? 0,
    failed_tasks: trustRecord.failed_tasks ?? 0,
    first_seen_at: trustRecord.first_seen_at,
    last_seen_at: trustRecord.last_seen_at,
    ...(trustRecord.hardware_attestation != null
      ? { hardware_attestation: trustRecord.hardware_attestation }
      : {}),
  };

  const now = new Date();
  const unsignedVC: Omit<VerifiableCredential<TrustCredentialSubject>, "proof"> = {
    "@context": ["https://www.w3.org/ns/credentials/v2"],
    type: ["VerifiableCredential", VC_TYPE_TRUST],
    issuer: issuerDid,
    credentialSubject: subject,
    validFrom: now.toISOString(),
    validUntil: new Date(now.getTime() + validForMs).toISOString(),
    ...(statusEndpoint
      ? { credentialStatus: { id: statusEndpoint, type: "RevocationList2024" } }
      : {}),
  };

  return signVerifiableCredential(unsignedVC, privateKey, publicKey);
}

/**
 * Wrap credentials in a holder-signed Verifiable Presentation.
 *
 * Accepts a credential of any subject type, so this package's own typed
 * credentials (`VerifiableCredential<ReputationCredentialSubject>`,
 * `…<TrustCredentialSubject>`, `…<GradientCredentialSubject>`) pass as their
 * issuers return them: an interface subject has no index signature, so it is
 * not assignable to the default `Record<string, unknown>` subject. The
 * parameter is a widening, not a type parameter: a single inferred subject
 * would reject an array mixing credentials of different subjects, which
 * compiles today. The presentation does not track the subject type: its
 * `verifiableCredential` stays the untyped `VerifiableCredential[]` every
 * verifier takes, which every credential object is at runtime.
 */
export async function createPresentation(
  credentials: readonly VerifiableCredential<object>[],
  privateKey: Uint8Array,
  publicKey: Uint8Array,
): Promise<VerifiablePresentation> {
  const holderDid = publicKeyToDidKey(publicKey);
  const unsignedVP: Omit<VerifiablePresentation, "proof"> = {
    "@context": ["https://www.w3.org/ns/credentials/v2"],
    type: ["VerifiablePresentation"],
    holder: holderDid,
    // Type-only erasure of the subject type; the array is passed through
    // unchanged, so the signed bytes are identical.
    verifiableCredential: credentials as VerifiableCredential[],
  };

  return signVerifiablePresentation(unsignedVP, privateKey, publicKey);
}
