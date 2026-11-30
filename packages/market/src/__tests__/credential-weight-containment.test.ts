/**
 * Credential-weight CONTAINMENT (2026-11-30, "contain the credential weight";
 * not the end-game — the reputation redesign is arc A). A credential never
 * determines its own weight:
 *   1. at most one credential contributes per (issuer, subject) — the most recent;
 *   2. its task count is min(claimed, N_observed), where N_observed is the
 *      caller's OWN count of this issuer's hires of the subject; 0 ⇒ nothing.
 *
 * The cold-review probe this closes: one issuer with one real hire submitting
 * 20 credentials at task_count 50 moved the subject's routing weight
 * 0.002 → 2.002.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  aggregateCredentialReputation,
  aggregateHardwareAttestation,
} from "../credential-weight.js";
import type { ReputationVC, TrustVC } from "../credential-weight.js";
import type { HardwareAttestationClaim } from "@motebit/protocol";

const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const SUBJECT = "did:motebit:subject-y";
const ISSUER = "did:key:z6MkIssuerA";
const OTHER = "did:key:z6MkIssuerB";

/** The relay's answer for an issuer it does not know: trust 0.1 (above the 0.05 floor). */
const unknownIssuerTrust = (): number => 0.1;

function rep(
  issuer: string,
  taskCount: number,
  opts: { id?: string; ageMs?: number; successRate?: number; validUntil?: string } = {},
): ReputationVC {
  return {
    id: opts.id,
    type: ["VerifiableCredential", "AgentReputationCredential"],
    issuer,
    validFrom: new Date(NOW - (opts.ageMs ?? 0)).toISOString(),
    ...(opts.validUntil !== undefined ? { validUntil: opts.validUntil } : {}),
    credentialSubject: {
      id: SUBJECT,
      success_rate: opts.successRate ?? 1,
      avg_latency_ms: 100,
      task_count: taskCount,
      sample_size: taskCount,
      trust_score: 1,
      availability: 1,
      measured_at: NOW,
    },
    proof: { verificationMethod: `${issuer}#key-1` },
  };
}

/** N_observed per issuer, as the relay would answer it. */
function observed(counts: Record<string, number>) {
  return (issuerDid: string): number => counts[issuerDid] ?? 0;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("credential-weight containment", () => {
  it("20 credentials from one issuer about one subject contribute no more than one", () => {
    const twenty = Array.from({ length: 20 }, (_, i) =>
      rep(ISSUER, 50, { id: `vc-${i}`, ageMs: i * 1000 }),
    );
    const many = aggregateCredentialReputation(
      twenty,
      unknownIssuerTrust,
      observed({ [ISSUER]: 50 }),
    );
    const one = aggregateCredentialReputation(
      [twenty[0]!],
      unknownIssuerTrust,
      observed({ [ISSUER]: 50 }),
    );
    expect(many).not.toBeNull();
    expect(one).not.toBeNull();
    expect(many!.issuer_count).toBe(1);
    // Exactly the newest credential's contribution, not twenty of them.
    expect(many!.total_weight).toBeCloseTo(one!.total_weight, 12);
    expect(many!.total_weight).toBeLessThanOrEqual(0.1);
  });

  it("the cold-review probe: 1 real hire + 20 credentials at task_count 50 stays at the one-hire weight (0.002)", () => {
    const honest = rep(ISSUER, 1, { id: "honest", ageMs: 60_000 });
    const inflated = Array.from({ length: 20 }, (_, i) => rep(ISSUER, 50, { id: `x${i}` }));
    const result = aggregateCredentialReputation(
      [honest, ...inflated],
      unknownIssuerTrust,
      observed({ [ISSUER]: 1 }),
    );
    expect(result).not.toBeNull();
    expect(result!.total_weight).toBeCloseTo(0.1 * (1 / 50), 12);
    expect(result!.effective_task_count).toBe(1);
  });

  it("the most recent credential of an issuer is the one that contributes", () => {
    const older = rep(ISSUER, 10, { id: "older", ageMs: 3_600_000, successRate: 0.2 });
    const newer = rep(ISSUER, 10, { id: "newer", ageMs: 0, successRate: 0.9 });
    const result = aggregateCredentialReputation(
      [older, newer],
      unknownIssuerTrust,
      observed({ [ISSUER]: 10 }),
    );
    expect(result!.success_rate).toBeCloseTo(0.9, 12);
  });

  it("a credential claiming task_count 50 with 1 observed hire contributes as task_count 1", () => {
    const result = aggregateCredentialReputation(
      [rep(ISSUER, 50)],
      unknownIssuerTrust,
      observed({ [ISSUER]: 1 }),
    );
    expect(result).not.toBeNull();
    expect(result!.effective_task_count).toBe(1);
    expect(result!.total_weight).toBeCloseTo(0.1 * (1 / 50), 12);
  });

  it("a credential from an issuer with zero observed hires of the subject contributes nothing", () => {
    expect(
      aggregateCredentialReputation(
        [rep(ISSUER, 50), rep(ISSUER, 50, { ageMs: 1000 })],
        unknownIssuerTrust,
        observed({}),
      ),
    ).toBeNull();
    // ...and leaves an observed issuer's contribution exactly as it was alone.
    const alone = aggregateCredentialReputation(
      [rep(OTHER, 5)],
      unknownIssuerTrust,
      observed({ [OTHER]: 5 }),
    );
    const mixed = aggregateCredentialReputation(
      [rep(ISSUER, 50), rep(OTHER, 5)],
      unknownIssuerTrust,
      observed({ [OTHER]: 5 }),
    );
    expect(mixed!.issuer_count).toBe(1);
    expect(mixed!.total_weight).toBeCloseTo(alone!.total_weight, 12);
  });

  it("an observation that is not a positive number contributes nothing", () => {
    for (const n of [0, -3, Number.NaN]) {
      expect(
        aggregateCredentialReputation([rep(ISSUER, 50)], unknownIssuerTrust, () => n),
      ).toBeNull();
    }
  });

  it("regression: an honest issuer with N real hires and a matching credential contributes min(N, claim), as before", () => {
    // The pre-containment weight of ONE credential: trust × freshness × min(claim, 50)/50.
    const before = (claim: number) => 0.9 * 1 * (Math.min(claim, 50) / 50);
    const trust = (): number => 0.9;
    for (const [n, claim] of [
      [7, 7],
      [12, 7],
      [80, 80],
    ] as const) {
      const result = aggregateCredentialReputation(
        [rep(ISSUER, claim)],
        trust,
        observed({ [ISSUER]: n }),
      );
      expect(result).not.toBeNull();
      expect(result!.effective_task_count).toBe(Math.min(n, claim));
      expect(result!.total_weight).toBeCloseTo(before(Math.min(n, claim)), 12);
    }
  });

  it("regression: no credentials, no reputation", () => {
    expect(aggregateCredentialReputation([], unknownIssuerTrust, observed({}))).toBeNull();
  });
});

describe("credential-weight containment: expiry", () => {
  it("an expired reputation credential contributes nothing", () => {
    const expired = rep(ISSUER, 5, { validUntil: new Date(NOW - 1).toISOString() });
    expect(
      aggregateCredentialReputation([expired], unknownIssuerTrust, observed({ [ISSUER]: 5 })),
    ).toBeNull();
  });

  it("an unparsable validUntil contributes nothing; an unexpired one still counts", () => {
    const garbled = rep(ISSUER, 5, { validUntil: "not-a-date" });
    expect(
      aggregateCredentialReputation([garbled], unknownIssuerTrust, observed({ [ISSUER]: 5 })),
    ).toBeNull();
    const live = rep(ISSUER, 5, { validUntil: new Date(NOW + 3_600_000).toISOString() });
    expect(
      aggregateCredentialReputation([live], unknownIssuerTrust, observed({ [ISSUER]: 5 })),
    ).not.toBeNull();
  });
});

// ── The sibling: hardware-attestation aggregation ───────────────────────

function hw(
  issuer: string,
  claim: HardwareAttestationClaim,
  ageMs = 0,
  validUntil?: string,
): TrustVC {
  return {
    type: ["VerifiableCredential", "AgentTrustCredential"],
    issuer,
    validFrom: new Date(NOW - ageMs).toISOString(),
    ...(validUntil !== undefined ? { validUntil } : {}),
    credentialSubject: {
      id: SUBJECT,
      trust_level: "verified",
      interaction_count: 1,
      successful_tasks: 1,
      failed_tasks: 0,
      first_seen_at: NOW,
      last_seen_at: NOW,
      hardware_attestation: claim,
    },
    proof: { verificationMethod: `${issuer}#key-1` },
  };
}

describe("hardware-attestation containment (per-issuer rule)", () => {
  it("one issuer re-posting its claim five times does not outvote another issuer's single claim", () => {
    const fromA = Array.from({ length: 5 }, (_, i) =>
      hw(ISSUER, { platform: "secure_enclave", key_exported: false }, i * 1000),
    );
    const fromB = hw(OTHER, { platform: "software", key_exported: false });
    const result = aggregateHardwareAttestation(
      [...fromA, fromB],
      () => 0.9,
      observed({ [ISSUER]: 1, [OTHER]: 1 }),
    );
    expect(result).not.toBeNull();
    // (1.0 + 0.1) / 2 — one claim per issuer — never (5 × 1.0 + 0.1) / 6.
    expect(result!.attestation_score).toBeCloseTo(0.55, 2);
    expect(result!.issuer_count).toBe(2);
  });
});

describe("hardware-attestation containment (observed-hire rule)", () => {
  const SE: HardwareAttestationClaim = { platform: "secure_enclave", key_exported: false };
  const SOFTWARE: HardwareAttestationClaim = { platform: "software", key_exported: false };

  it("a hardware claim from an issuer with zero observed hires of the subject contributes nothing", () => {
    expect(
      aggregateHardwareAttestation([hw(ISSUER, SE)], unknownIssuerTrust, observed({})),
    ).toBeNull();
  });

  it("the cold-review probe: 20 unhired issuers claiming secure_enclave set nothing", () => {
    const vcs = Array.from({ length: 20 }, (_, i) => hw(`did:key:z6MkUnhired${i}`, SE));
    expect(aggregateHardwareAttestation(vcs, unknownIssuerTrust, observed({}))).toBeNull();
  });

  it("an unhired issuer does not move a hired issuer's score", () => {
    const result = aggregateHardwareAttestation(
      [hw(ISSUER, SE), hw(OTHER, SOFTWARE)],
      unknownIssuerTrust,
      observed({ [OTHER]: 1 }),
    );
    expect(result).not.toBeNull();
    expect(result!.issuer_count).toBe(1);
    expect(result!.attestation_score).toBeCloseTo(0.1, 12);
  });

  it("an expired hardware credential contributes nothing", () => {
    const expired = hw(ISSUER, SE, 0, new Date(NOW - 1).toISOString());
    expect(
      aggregateHardwareAttestation([expired], unknownIssuerTrust, observed({ [ISSUER]: 1 })),
    ).toBeNull();
  });
});

describe("credential-weight containment: unparsable dates and keep-newest", () => {
  const SE: HardwareAttestationClaim = { platform: "secure_enclave", key_exported: false };
  const SOFTWARE: HardwareAttestationClaim = { platform: "software", key_exported: false };

  it("an unparsable validFrom reads as issuance time 0, so a dated credential of the same issuer replaces it", () => {
    const garbled = { ...rep(ISSUER, 5, { successRate: 0.9 }), validFrom: "not-a-date" };
    const dated = rep(ISSUER, 5, { ageMs: 3_600_000, successRate: 0.2 });
    const result = aggregateCredentialReputation(
      [garbled, dated],
      unknownIssuerTrust,
      observed({ [ISSUER]: 5 }),
    );
    expect(result).not.toBeNull();
    expect(result!.success_rate).toBeCloseTo(0.2, 12);
  });

  it("hardware: the most recent credential of an issuer is the one that contributes", () => {
    const older = hw(ISSUER, SE, 3_600_000);
    const newer = hw(ISSUER, SOFTWARE, 0);
    const result = aggregateHardwareAttestation(
      [older, newer],
      unknownIssuerTrust,
      observed({ [ISSUER]: 1 }),
    );
    expect(result).not.toBeNull();
    expect(result!.attestation_score).toBeCloseTo(0.1, 12);
  });

  it("hardware: an unparsable validUntil contributes nothing", () => {
    const garbled = hw(ISSUER, SE, 0, "not-a-date");
    expect(
      aggregateHardwareAttestation([garbled], unknownIssuerTrust, observed({ [ISSUER]: 1 })),
    ).toBeNull();
  });
});

describe("credential-weight containment: hardware unparsable validFrom", () => {
  it("hardware: an unparsable validFrom reads as issuance time 0, so a dated credential of the same issuer replaces it", () => {
    const garbled = {
      ...hw(ISSUER, { platform: "secure_enclave", key_exported: false }),
      validFrom: "not-a-date",
    };
    const dated = hw(ISSUER, { platform: "software", key_exported: false }, 3_600_000);
    const result = aggregateHardwareAttestation(
      [garbled, dated],
      unknownIssuerTrust,
      observed({ [ISSUER]: 1 }),
    );
    expect(result).not.toBeNull();
    expect(result!.attestation_score).toBeCloseTo(0.1, 12);
  });
});
