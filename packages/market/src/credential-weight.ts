/**
 * Trust-weighted credential aggregation.
 *
 * One-pass EigenTrust: weight each peer-issued reputation credential by
 * the issuer's own trustworthiness (from the semiring trust closure),
 * apply freshness decay and sample-size confidence, then aggregate
 * into a single CredentialReputation that routing can consume.
 *
 * The pattern is the same used by PeerTrust and eBay-style reputation:
 * attestation_value × attester_authority × recency × confidence.
 */

import type {
  HardwareAttestationClaim,
  ReputationCredentialSubject,
  TrustCredentialSubject,
} from "@motebit/protocol";
import { VC_TYPE_REPUTATION, VC_TYPE_TRUST } from "@motebit/protocol";
import { scoreAttestation } from "@motebit/semiring";

/**
 * Minimal VerifiableCredential shape — avoids adding @motebit/crypto dependency.
 * Only the fields needed for aggregation: type, issuer, validFrom, credentialSubject.
 */
export interface ReputationVC {
  id?: string;
  type: string[];
  issuer: string;
  validFrom?: string;
  /** Expiry; a credential past it (or with an unparsable one) contributes nothing. */
  validUntil?: string;
  credentialSubject: ReputationCredentialSubject & { id: string };
  /** The Data Integrity proof; only `verificationMethod` is read here. */
  proof?: { verificationMethod?: unknown };
}

/**
 * Minimal `AgentTrustCredential` shape for aggregation. The full type lives
 * in `@motebit/protocol` as `TrustCredentialSubject`; this projection mirrors
 * `ReputationVC` so the aggregator can stay dep-thin.
 */
export interface TrustVC {
  id?: string;
  type: string[];
  issuer: string;
  validFrom?: string;
  /** Expiry; a credential past it (or with an unparsable one) contributes nothing. */
  validUntil?: string;
  credentialSubject: TrustCredentialSubject & { id: string };
  /** The Data Integrity proof; only `verificationMethod` is read here. */
  proof?: { verificationMethod?: unknown };
}

// ── Types ───────────────────────────────────────────────────────────

/** Aggregated reputation derived from multiple peer-issued credentials. */
export interface CredentialReputation {
  /** Weighted success rate [0,1]. */
  success_rate: number;
  /** Weighted average latency in ms. */
  avg_latency_ms: number;
  /** Total tasks across all credentials (deduplicated by weight). */
  effective_task_count: number;
  /** Weighted trust score [0,1]. */
  trust_score: number;
  /** Weighted availability [0,1]. */
  availability: number;
  /** Number of distinct issuers contributing. */
  issuer_count: number;
  /** Sum of all credential weights (0 = no usable credentials). */
  total_weight: number;
}

export interface CredentialWeightConfig {
  /** Freshness half-life in ms. Default: 24 hours. */
  freshnessHalfLifeMs?: number;
  /** Sample-size saturation constant. weight = min(task_count, k) / k. Default: 50. */
  sampleSaturationK?: number;
  /** Minimum issuer trust to consider a credential (skip unknown/untrusted issuers). Default: 0.05. */
  minIssuerTrust?: number;
  /** Optional revocation check — returns true if the credential ID has been revoked. */
  checkRevoked?: (credentialId: string) => boolean;
}

const DEFAULT_FRESHNESS_HALF_LIFE_MS = 24 * 60 * 60 * 1000; // 24h
const DEFAULT_SAMPLE_SATURATION_K = 50;
const DEFAULT_MIN_ISSUER_TRUST = 0.05;

// ── Core ────────────────────────────────────────────────────────────

/**
 * The issuer DID a credential names: `issuer` itself, or `issuer.id` (W3C VC
 * 2.0 permits both forms). `undefined` when neither is a non-empty string, and
 * such a credential contributes nothing.
 *
 * PRECONDITION for every aggregator here: the caller has VERIFIED each
 * credential with `verifyVerifiableCredential` (`@motebit/crypto`), which binds
 * the issuer to the proof's signer. This package carries no proofs and cannot
 * check that itself; it trusts the issuer only because verification did.
 */
function issuerDidOf(issuer: unknown): string | undefined {
  if (typeof issuer === "string") return issuer.length > 0 ? issuer : undefined;
  if (issuer !== null && typeof issuer === "object") {
    const id = (issuer as { id?: unknown }).id;
    if (typeof id === "string" && id.length > 0) return id;
  }
  return undefined;
}

/**
 * The issuer DID, only when the proof's signer IS that issuer: the DID part of
 * `proof.verificationMethod` (before `#`) equals it exactly. Otherwise
 * `undefined`, and the credential contributes nothing.
 *
 * Verification at the door already enforces this, but a credential can reach
 * an aggregator without passing that door now: rows stored before the binding
 * existed (GHSA-7pgw-2976-r236) are read straight from the relay's table. The
 * check is synchronous and needs no key material, so every read applies it.
 * It complements signature verification and never replaces it.
 */
export function boundIssuerDid(vc: {
  issuer: unknown;
  proof?: { verificationMethod?: unknown };
}): string | undefined {
  const issuerDid = issuerDidOf(vc.issuer);
  if (issuerDid === undefined) return undefined;
  const vm = vc.proof?.verificationMethod;
  if (typeof vm !== "string") return undefined;
  const hash = vm.indexOf("#");
  const signerDid = hash === -1 ? vm : vm.slice(0, hash);
  return signerDid === issuerDid ? issuerDid : undefined;
}

/**
 * How many of the subject's tasks the CALLER itself observed this issuer hire
 * the subject for — `N_observed` in the containment rule below. The caller
 * answers from its own records, never from the credential. The relay's answer
 * (`observedHiresByIssuer`, services/relay/src/task-routing.ts): the distinct
 * depth-0 receipts signed by the subject whose task's settlement row (for that
 * same receipt) names a delegator other than the subject that the relay itself
 * authenticated (a relay-custody row, or a P2P row whose payment verified on
 * chain and whose submitter a signed token proved), counted only for a
 * delegator whose key is SOVEREIGN-bound (its id is the key's sovereign
 * commitment, recorded with proof of possession) and equals the issuer's key.
 * Every other delegator counts 0. `0` (or anything not a positive number)
 * means "not observed" and the issuer's credential contributes nothing.
 */
export type ObservedTaskCount = (issuerDid: string) => number;

/**
 * Aggregate multiple peer-issued reputation credentials into a single
 * weighted reputation, using issuer trust as the authority signal.
 *
 * Pure function — no graph access, no side effects.
 *
 * CONTAINMENT (2026-11-30, "contain the credential weight"; NOT the end-game —
 * the reputation redesign is arc A): a credential never determines its own
 * weight. Before this, every credential contributed, and its sample-size
 * confidence came from the `task_count` it CLAIMS, so one issuer with one real
 * hire posting 20 credentials at `task_count: 50` moved the subject's routing
 * weight from 0.002 to 2.002. Now:
 *   1. at most ONE credential contributes per (issuer, subject): the most
 *      recent (`validFrom`) one that passes every per-credential filter;
 *   2. its task count is `min(claimed, observedTaskCount(issuer))`, and an
 *      issuer the caller never observed hiring the subject (`N_observed` 0, or
 *      not establishable) contributes NOTHING.
 *
 * @param credentials Reputation VCs about a single subject agent, each already
 *                    VERIFIED (issuer bound to signer) — see `issuerDidOf`. The
 *                    per-pair rule keys on the issuer alone, because every
 *                    credential here is about the same subject.
 * @param getIssuerTrust Returns the issuer's trust score [0,1] from the trust closure.
 *                       Accepts a did:key URI (the VC issuer field).
 * @param observedTaskCount The caller's own count of this issuer's hires of the
 *                          subject (required: there is no default that trusts
 *                          the credential's claim).
 * @param config Optional tuning parameters.
 */
export function aggregateCredentialReputation(
  credentials: ReadonlyArray<ReputationVC>,
  getIssuerTrust: (issuerDid: string) => number,
  observedTaskCount: ObservedTaskCount,
  config?: CredentialWeightConfig,
): CredentialReputation | null {
  const halfLife = config?.freshnessHalfLifeMs ?? DEFAULT_FRESHNESS_HALF_LIFE_MS;
  const satK = config?.sampleSaturationK ?? DEFAULT_SAMPLE_SATURATION_K;
  const minTrust = config?.minIssuerTrust ?? DEFAULT_MIN_ISSUER_TRUST;

  const now = Date.now();

  // Pass 1 — per-credential filters, then the per-(issuer, subject) rule:
  // keep only the most recent surviving credential of each issuer.
  const kept: Array<{ issuerDid: string; vc: ReputationVC; issuedAt: number }> = [];
  const slotOf = new Map<string, number>();
  for (const vc of credentials) {
    // Only process reputation credentials
    if (!vc.type.includes(VC_TYPE_REPUTATION)) continue;

    const subject = vc.credentialSubject;
    const issuerDid = boundIssuerDid(vc);
    if (issuerDid === undefined) continue;

    // 0. Self-attestation filter: ignore credentials where the issuer is the subject.
    // These carry no trust signal — an agent vouching for itself is tautological.
    if (issuerDid === subject.id) continue;

    // 0b. Revocation check: skip revoked credentials.
    if (config?.checkRevoked && vc.id && config.checkRevoked(vc.id)) continue;

    // 0c. Expiry: a credential past its `validUntil` contributes nothing.
    if (vc.validUntil !== undefined && !(Date.parse(vc.validUntil) > now)) continue;

    const issuedAt = vc.validFrom ? new Date(vc.validFrom).getTime() : 0;
    const issuedAtOrZero = Number.isFinite(issuedAt) ? issuedAt : 0;
    const entry = { issuerDid, vc, issuedAt: issuedAtOrZero };
    const slot = slotOf.get(issuerDid);
    if (slot === undefined) {
      slotOf.set(issuerDid, kept.length);
      kept.push(entry);
    } else if (entry.issuedAt > kept[slot]!.issuedAt) {
      kept[slot] = entry;
    }
  }

  // Weighted accumulators
  let wSum = 0;
  let wSuccessRate = 0;
  let wLatency = 0;
  let wTrustScore = 0;
  let wAvailability = 0;
  let wTaskCount = 0;
  const issuers = new Set<string>();

  // Pass 2 — weight the one credential each issuer may contribute.
  for (const { issuerDid, vc, issuedAt } of kept) {
    const subject = vc.credentialSubject;

    // 1. Issuer authority: how much do we trust the attester?
    const issuerTrust = getIssuerTrust(issuerDid);
    if (issuerTrust < minTrust) continue;

    // 2. Freshness: exponential decay from issuance time
    const age = Math.max(0, now - issuedAt);
    const freshness = Math.exp((-age * Math.LN2) / halfLife);

    // 3. Sample confidence: saturating function of the task count — the
    //    claim, capped by what the caller itself observed. Unobserved ⇒ none.
    const claimed = subject.task_count ?? subject.sample_size ?? 1;
    const observed = observedTaskCount(issuerDid);
    if (!(observed > 0)) continue;
    const taskCount = Math.min(claimed, observed);
    const confidence = Math.min(taskCount, satK) / satK;

    // Combined weight: authority × freshness × confidence
    const w = issuerTrust * freshness * confidence;
    if (!(w > 0)) continue;

    wSum += w;
    wSuccessRate += w * subject.success_rate;
    wLatency += w * subject.avg_latency_ms;
    wTrustScore += w * subject.trust_score;
    wAvailability += w * subject.availability;
    wTaskCount += w * taskCount;
    issuers.add(issuerDid);
  }

  if (wSum === 0) return null;

  return {
    success_rate: wSuccessRate / wSum,
    avg_latency_ms: wLatency / wSum,
    effective_task_count: wTaskCount / wSum,
    trust_score: wTrustScore / wSum,
    availability: wAvailability / wSum,
    issuer_count: issuers.size,
    total_weight: wSum,
  };
}

// ── Hardware-attestation aggregation ────────────────────────────────────

/**
 * Aggregated hardware-attestation evidence about a single subject agent.
 *
 * Sibling to `CredentialReputation`. Where `CredentialReputation` weights
 * peer-reported task outcomes, this weights peer-verified hardware claims
 * (per spec/credential-v1.md §3.4 + the HardwareAttestationSemiring in
 * @motebit/semiring/hardware-attestation.ts).
 *
 * The score itself is the weighted average of `scoreAttestation(claim)`
 * over all peer-issued AgentTrustCredentials carrying a non-null
 * `hardware_attestation`. Issuer trust × freshness × confidence are the
 * same machinery as `aggregateCredentialReputation`; the value being
 * averaged is what differs (semiring score vs. reputation field).
 *
 * Phase 1 doctrine: only peer-issued credentials contribute. Self-issued
 * credentials (issuer === subject.id) are filtered out; they live on the
 * device record + capabilities endpoint as identity metadata, never in
 * the credential index. See docs/doctrine/promoting-private-to-public.md
 * companion + lesson_hardware_attestation_self_issued_dead_drop.md memory.
 */
export interface HardwareAttestationAggregate {
  /** Weighted average of `scoreAttestation(claim)` across contributing credentials. [0, 1] */
  attestation_score: number;
  /** Number of distinct issuers contributing a hardware claim. */
  issuer_count: number;
  /** Sum of all credential weights — same definition as `CredentialReputation.total_weight`. */
  total_weight: number;
  /**
   * Per-platform contribution count (e.g. `{ "secure_enclave": 2, "tpm": 1 }`).
   * Useful for routing-policy decisions like "require at least one tpm-attested issuer."
   */
  platform_breakdown: Readonly<Record<string, number>>;
}

/**
 * Aggregate peer-issued AgentTrustCredentials carrying `hardware_attestation`
 * into a single `HardwareAttestationAggregate`. Pure function — no I/O, no
 * graph access, no side effects.
 *
 * Filters and weighting follow `aggregateCredentialReputation` exactly:
 *   - self-attestation (issuer === subject.id) is filtered out
 *   - revoked credentials are filtered out (caller-supplied predicate)
 *   - issuer trust below `minIssuerTrust` is filtered out
 *   - freshness decays exponentially with `freshnessHalfLifeMs` half-life
 *   - expired credentials (`validUntil` past or unparsable) are filtered out
 *   - CONTAINMENT (2026-11-30; not the end-game — arc A): at most one
 *     credential per (issuer, subject) contributes, the most recent; and an
 *     issuer contributes only when `observedTaskCount(issuer) > 0` — the
 *     caller observed it hiring the subject. There is no task-count cap here
 *     (a hardware claim is not a sample). The claim a peer credential carries
 *     is the ISSUER's word: nothing re-verifies it against the platform
 *     verifiers at submission or here, which is why the issuer must be one
 *     the caller saw hire the subject
 *
 * Confidence is fixed at 1.0 per credential (a hardware-attestation claim
 * is not a sample-size measurement — it's a single binary "this device
 * has hardware backing" assertion). The shape stays compatible with
 * `aggregateCredentialReputation`'s weighting.
 *
 * Returns null when no credential contributes (no usable trust VCs, all
 * filtered out, or all weights collapse to zero). Callers MUST treat null
 * as "no signal" rather than "score 0" — the latter is the meaning of
 * `HW_ATTESTATION_NONE` *within* a single claim, not the absence of any
 * claim at all.
 */
export function aggregateHardwareAttestation(
  credentials: ReadonlyArray<TrustVC>,
  getIssuerTrust: (issuerDid: string) => number,
  observedTaskCount: ObservedTaskCount,
  config?: CredentialWeightConfig,
): HardwareAttestationAggregate | null {
  const halfLife = config?.freshnessHalfLifeMs ?? DEFAULT_FRESHNESS_HALF_LIFE_MS;
  const minTrust = config?.minIssuerTrust ?? DEFAULT_MIN_ISSUER_TRUST;

  const now = Date.now();

  // Per-(issuer, subject) rule, the sibling of the reputation containment
  // above: one issuer re-posting its claim N times must not outvote another
  // issuer's single claim in the weighted average. The most recent surviving
  // credential of each issuer is the only one that contributes.
  const kept: Array<{ issuerDid: string; claim: HardwareAttestationClaim; issuedAt: number }> = [];
  const slotOf = new Map<string, number>();
  for (const vc of credentials) {
    // Only AgentTrustCredentials contribute to hardware-attestation aggregation.
    if (!vc.type.includes(VC_TYPE_TRUST)) continue;

    const subject = vc.credentialSubject;
    const claim: HardwareAttestationClaim | undefined = subject.hardware_attestation;
    if (claim == null) continue;

    const issuerDid = boundIssuerDid(vc);
    if (issuerDid === undefined) continue;

    // Self-attestation filter: same rule as the reputation aggregator.
    // Self-issued hardware claims live on the device record / capabilities
    // endpoint as identity metadata, NEVER in routing aggregation.
    if (issuerDid === subject.id) continue;

    // Revocation filter.
    if (config?.checkRevoked && vc.id && config.checkRevoked(vc.id)) continue;

    // Expiry filter: a credential past its `validUntil` contributes nothing.
    if (vc.validUntil !== undefined && !(Date.parse(vc.validUntil) > now)) continue;

    const issuedAt = vc.validFrom ? new Date(vc.validFrom).getTime() : 0;
    const issuedAtOrZero = Number.isFinite(issuedAt) ? issuedAt : 0;
    const entry = { issuerDid, claim, issuedAt: issuedAtOrZero };
    const slot = slotOf.get(issuerDid);
    if (slot === undefined) {
      slotOf.set(issuerDid, kept.length);
      kept.push(entry);
    } else if (entry.issuedAt > kept[slot]!.issuedAt) {
      kept[slot] = entry;
    }
  }

  let wSum = 0;
  let wScore = 0;
  const issuers = new Set<string>();
  const platforms: Record<string, number> = {};

  for (const { issuerDid, claim, issuedAt } of kept) {
    // Issuer authority.
    const issuerTrust = getIssuerTrust(issuerDid);
    if (issuerTrust < minTrust) continue;

    // Containment: only an issuer the caller observed hiring the subject may
    // vouch for its hardware. An unhired key holder at unknown-issuer trust
    // otherwise set the whole weighted average with one credential.
    if (!(observedTaskCount(issuerDid) > 0)) continue;

    // Freshness decay.
    const age = Math.max(0, now - issuedAt);
    const freshness = Math.exp((-age * Math.LN2) / halfLife);

    // Combined weight: authority × freshness. (Confidence omitted — see
    // function-level doc; a single hardware claim is not a sample.)
    const w = issuerTrust * freshness;
    if (!(w > 0)) continue;

    const claimScore = scoreAttestation(claim);

    wSum += w;
    wScore += w * claimScore;
    issuers.add(issuerDid);
    platforms[claim.platform] = (platforms[claim.platform] ?? 0) + 1;
  }

  if (wSum === 0) return null;

  return {
    attestation_score: wScore / wSum,
    issuer_count: issuers.size,
    total_weight: wSum,
    platform_breakdown: platforms,
  };
}

/**
 * Blend credential-derived reputation into a trust edge weight.
 *
 * When credential reputation is available, it supplements the static
 * trust level score with empirical evidence from peer attestations.
 * The blend factor controls how much credential evidence influences
 * the final trust weight (0 = ignore credentials, 1 = credentials only).
 *
 * Uses a Bayesian-style blend: more issuer diversity and higher total
 * weight shift the blend toward credential evidence.
 *
 * @param staticTrust Trust score from TRUST_LEVEL_SCORES [0,1].
 * @param credRep Aggregated credential reputation (or null if none).
 * @param maxBlend Maximum influence of credentials on the final score. Default: 0.5.
 * @returns Blended trust score [0,1].
 */
export function blendCredentialTrust(
  staticTrust: number,
  credRep: CredentialReputation | null,
  maxBlend = 0.5,
): number {
  if (!credRep || credRep.total_weight === 0) return staticTrust;

  // Blend factor scales with evidence strength:
  // - More issuers → more diverse evidence → higher blend
  // - Higher total weight → more confident evidence → higher blend
  // Saturates at maxBlend.
  const diversityFactor = Math.min(credRep.issuer_count, 5) / 5;
  const weightFactor = Math.min(credRep.total_weight, 3) / 3;
  const blend = maxBlend * diversityFactor * weightFactor;

  // Credential trust signal: primarily success_rate (empirical),
  // secondarily the averaged trust_score from issuers
  const credTrust = credRep.success_rate * 0.7 + credRep.trust_score * 0.3;

  return staticTrust * (1 - blend) + credTrust * blend;
}
