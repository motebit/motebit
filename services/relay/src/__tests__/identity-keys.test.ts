/**
 * identity-keys — the holder is written by EVIDENCE, never by doors (#703;
 * proposal identity-key-state-v1 §5e, the DA/DB amendments, and §5f's
 * founder decision: the holder is the ONLY authority).
 *
 * Two builds were withdrawn (#747, #750) and three design reviews narrowed
 * the third to one question (G1). This file pins the result as laws and as
 * regressions — one test per finding, named for it — so a future edit that
 * re-opens any of them goes red here first:
 *
 *   #750 R1–R4 and W1–W3, design F1–F7 and F-A…F-E, G1, and the build-time
 *   E-op finding.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { DatabaseDriver } from "@motebit/persistence";
import {
  generateKeypair,
  bytesToHex,
  signDeviceRegistration,
  mintAudienceToken,
  signKeySuccession,
  signGuardianRecoverySuccession,
  canonicalJson,
  ed25519Sign,
  deriveSovereignMotebitId,
} from "@motebit/crypto";
import type { KeyPair } from "@motebit/crypto";

import type { SyncRelay } from "../index.js";
import {
  IDENTITY_KEYS_BACKFILL_SQL,
  admitKey,
  guardianProvenance,
  identityGuardianFor,
  identityKey,
  keysHeldBy,
  proveSovereignFirstKey,
  recordFirstIdentityKey,
  recordIdentityKey,
  recordOperatorServiceKey,
  verificationKeyFor,
} from "../identity-keys.js";
import { departureFrom } from "../succession-apply.js";
import { readIdentityBindings } from "../identity-transparency.js";
import { createTestRelay, JSON_AUTH } from "./test-helpers.js";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const D = "d".repeat(64);
const JSON_HEADERS = { "Content-Type": "application/json" };
const hex = (kp: KeyPair) => bytesToHex(kp.publicKey);

function plantRegistry(
  db: DatabaseDriver,
  mid: string,
  key: string,
  guardian: string | null = null,
) {
  db.prepare(
    "INSERT INTO agent_registry (motebit_id, public_key, endpoint_url, registered_at, last_heartbeat, expires_at, guardian_public_key) VALUES (?, ?, '', ?, ?, ?, ?)",
  ).run(mid, key, 1_000, 1_000, 9_999_999_999_999, guardian);
}
function plantChain(db: DatabaseDriver, mid: string, from: string, to: string) {
  db.prepare(
    "INSERT INTO relay_key_successions (motebit_id, old_public_key, new_public_key, timestamp, new_key_signature) VALUES (?, ?, ?, ?, 'sig')",
  ).run(mid, from, to, 2_000);
}
function plantDevice(db: DatabaseDriver, mid: string, id: string, key: string) {
  db.prepare(
    "INSERT INTO devices (device_id, motebit_id, device_token, public_key, registered_at) VALUES (?, ?, ?, ?, ?)",
  ).run(id, mid, `tok-${id}`, key, 3_000);
}
function holderRow(db: DatabaseDriver, mid: string) {
  return db.prepare("SELECT * FROM identity_keys WHERE motebit_id = ?").get(mid) as
    { public_key: string; guardian_public_key: string | null; source: string } | undefined;
}
function registryKey(db: DatabaseDriver, mid: string): string | undefined {
  return (
    db.prepare("SELECT public_key FROM agent_registry WHERE motebit_id = ?").get(mid) as
      { public_key: string } | undefined
  )?.public_key;
}

/** A sovereign identity: its motebit_id IS the commitment to its genesis key. */
async function sovereign(): Promise<{ mid: string; kp: KeyPair }> {
  const kp = await generateKeypair();
  return { mid: await deriveSovereignMotebitId(hex(kp)), kp };
}

describe("identity-keys", () => {
  let relay: SyncRelay;
  let db: DatabaseDriver;
  beforeEach(async () => {
    relay = await createTestRelay();
    db = relay.moteDb.db;
  });
  afterEach(async () => {
    await relay.close();
  });

  async function registerSelf(mid: string, deviceId: string, kp: KeyPair, key = hex(kp)) {
    const body = await signDeviceRegistration(
      {
        motebit_id: mid,
        device_id: deviceId,
        public_key: key,
        device_name: "t",
        timestamp: Date.now(),
      },
      kp.privateKey,
    );
    const res = await relay.app.request("/api/v1/devices/register-self", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify(body),
    });
    return res.status;
  }
  async function bootstrap(mid: string, deviceId: string, publicKey: string) {
    const res = await relay.app.request("/api/v1/agents/bootstrap", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ motebit_id: mid, device_id: deviceId, public_key: publicKey }),
    });
    return res.status;
  }
  async function guardianFields(mid: string, guardian: KeyPair) {
    return {
      guardian_public_key: hex(guardian),
      guardian_attestation: bytesToHex(
        await ed25519Sign(
          new TextEncoder().encode(
            canonicalJson({
              action: "guardian_attestation",
              guardian_public_key: hex(guardian),
              motebit_id: mid,
            }),
          ),
          guardian.privateKey,
        ),
      ),
    };
  }
  /** Operator-bearer registration. */
  async function registerAsOperator(mid: string, extra: Record<string, unknown>) {
    return relay.app.request("/api/v1/agents/register", {
      method: "POST",
      headers: JSON_AUTH,
      body: JSON.stringify({
        motebit_id: mid,
        endpoint_url: "http://localhost:9999/mcp",
        capabilities: [],
        ...extra,
      }),
    });
  }
  /** A device's own bearer — the token is verified by the device row `did` names. */
  async function registerAsDevice(
    mid: string,
    did: string,
    kp: KeyPair,
    extra: Record<string, unknown>,
  ) {
    const { token } = await mintAudienceToken({ mid, did, aud: "admin:query" }, kp.privateKey);
    return relay.app.request("/api/v1/agents/register", {
      method: "POST",
      headers: { ...JSON_HEADERS, Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        endpoint_url: "http://localhost:9999/mcp",
        capabilities: [],
        ...extra,
      }),
    });
  }
  /** Present a recovery record to /rotate-key under a fresh sponsor identity's token. */
  async function presentRotation(target: string, record: unknown): Promise<number> {
    const s = await sovereign();
    expect(await registerSelf(s.mid, `${s.mid}-laptop`, s.kp)).toBe(201);
    const { token } = await mintAudienceToken(
      { mid: s.mid, did: `${s.mid}-laptop`, aud: "rotate-key" },
      s.kp.privateKey,
    );
    const res = await relay.app.request(`/api/v1/agents/${target}/rotate-key`, {
      method: "POST",
      headers: { ...JSON_HEADERS, Authorization: `Bearer ${token}` },
      body: JSON.stringify(record),
    });
    return res.status;
  }
  /** A record presented under the operator's master token (no caller identity). */
  async function presentAsOperator(target: string, record: unknown): Promise<number> {
    const res = await relay.app.request(`/api/v1/agents/${target}/rotate-key`, {
      method: "POST",
      headers: JSON_AUTH,
      body: JSON.stringify(record),
    });
    return res.status;
  }
  /** The owner's own rotation, under its own device's token. */
  async function rotateOwn(mid: string, did: string, from: KeyPair, to: KeyPair) {
    const record = await signKeySuccession(
      from.privateKey,
      to.privateKey,
      to.publicKey,
      from.publicKey,
    );
    const { token } = await mintAudienceToken({ mid, did, aud: "rotate-key" }, from.privateKey);
    const res = await relay.app.request(`/api/v1/agents/${mid}/rotate-key`, {
      method: "POST",
      headers: { ...JSON_HEADERS, Authorization: `Bearer ${token}` },
      body: JSON.stringify(record),
    });
    return res.status;
  }
  async function bundleKey(mid: string): Promise<{ status: number; key?: string }> {
    const res = await relay.app.request(`/api/v1/identity/${mid}`);
    if (res.status !== 200) return { status: res.status };
    return {
      status: 200,
      key: ((await res.json()) as { current_public_key: string }).current_public_key,
    };
  }

  describe("the questions (§5f)", () => {
    it("identityKey is the holder and nothing else — never the registry, the chain head or a device row (G1's root)", () => {
      plantRegistry(db, "m-reg", A);
      plantChain(db, "m-chain", B, C);
      plantDevice(db, "m-dev", "d1", D);
      for (const mid of ["m-reg", "m-chain", "m-dev"]) {
        expect(identityKey(db, mid), mid).toBeNull();
      }
      recordIdentityKey(db, { motebitId: "m-reg", publicKey: B, source: "succession", now: 1 });
      expect(identityKey(db, "m-reg")).toMatchObject({ publicKey: B, source: "succession" });
    });

    it("verificationKeyFor: the holder, else exactly the reader's main read ('' is none)", () => {
      expect(verificationKeyFor(db, "m-v", A)).toBe(A);
      expect(verificationKeyFor(db, "m-v", "")).toBeNull();
      expect(verificationKeyFor(db, "m-v", undefined)).toBeNull();
      recordIdentityKey(db, { motebitId: "m-v", publicKey: B, source: "succession", now: 1 });
      expect(verificationKeyFor(db, "m-v", A)).toBe(B);
    });

    it("keysHeldBy: holder ∪ registry ∪ keyed device rows, EXACT, and no raw chain head (DA1, DB4)", () => {
      plantRegistry(db, "m-h", A);
      plantDevice(db, "m-h", "d1", B.toUpperCase());
      plantChain(db, "m-h", C, D);
      recordIdentityKey(db, { motebitId: "m-h", publicKey: C, source: "succession", now: 1 });
      expect([...keysHeldBy(db, "m-h")].sort()).toEqual([A, B.toUpperCase(), C].sort());
      expect(keysHeldBy(db, "m-h").has(B)).toBe(false);
      expect(keysHeldBy(db, "m-h").has(D)).toBe(false);
    });

    it("identityGuardianFor: the holder's guardian, else the registry's", () => {
      plantRegistry(db, "m-g", A, B);
      expect(identityGuardianFor(db, "m-g")).toBe(B);
      recordIdentityKey(db, {
        motebitId: "m-g",
        publicKey: A,
        guardianPublicKey: C,
        source: "succession",
        now: 1,
      });
      expect(identityGuardianFor(db, "m-g")).toBe(C);
    });
  });

  describe("evidence", () => {
    it("admitKey: canonical lowercase, or EXACTLY a key already on file — never an alternate spelling (F1, DB4)", () => {
      expect(admitKey(db, "m-a", A)).toBe(true);
      expect(admitKey(db, "m-a", A.toUpperCase())).toBe(false);
      // hexToBytes is lenient: "a!…" reads like "0a…". Refused, never normalized.
      expect(admitKey(db, "m-a", "a!" + A.slice(2))).toBe(false);
      expect(admitKey(db, "m-a", "")).toBe(false);
      // Continuity: a legacy identity's stored spelling is admitted as-is.
      plantDevice(db, "m-a", "d1", B.toUpperCase());
      expect(admitKey(db, "m-a", B.toUpperCase())).toBe(true);
      expect(admitKey(db, "m-b", B.toUpperCase())).toBe(false);
    });

    it("proveSovereignFirstKey: the id must be EXACTLY the commitment to the key (DA3), canonical key only", async () => {
      const { mid, kp } = await sovereign();
      expect(await proveSovereignFirstKey(mid, hex(kp))).not.toBeNull();
      expect(await proveSovereignFirstKey(mid.toUpperCase(), hex(kp))).toBeNull();
      expect(await proveSovereignFirstKey(mid, hex(kp).toUpperCase())).toBeNull();
      expect(await proveSovereignFirstKey(mid, A)).toBeNull();
      expect(await proveSovereignFirstKey("legacy-random-id", hex(kp))).toBeNull();
    });

    it("recordFirstIdentityKey writes only when no holder, no chain, and every keyed device row IS this key or pairing-provenanced (DA2, F3; device-authority containment §4)", async () => {
      const cases: Array<[string, (mid: string, k: string) => void, boolean]> = [
        ["nothing on file", () => {}, true],
        ["its own device row only", (mid, k) => plantDevice(db, mid, `${mid}-own`, k), true],
        // The pairing-provenance relaxation (founder-approved, §4): a registry
        // key a device can write is no evidence, so a DIFFERENT one no longer
        // blocks the proven sovereign first key.
        ["a DIFFERENT registry key", (mid) => plantRegistry(db, mid, B), true],
        [
          "a registry key equal to it (discovery's copy)",
          (mid, k) => plantRegistry(db, mid, k),
          true,
        ],
        ["a '' registry row", (mid) => plantRegistry(db, mid, ""), true],
        ["a recorded chain", (mid) => plantChain(db, mid, B, C), false],
        [
          "a paired device's own key beside it (F3)",
          (mid, k) => {
            plantDevice(db, mid, `${mid}-own`, k);
            plantDevice(db, mid, `${mid}-p`, B);
          },
          false,
        ],
      ];
      for (const [name, plant, writes] of cases) {
        const { mid, kp } = await sovereign();
        const k = hex(kp);
        plant(mid, k);
        const proof = (await proveSovereignFirstKey(mid, k))!;
        expect(recordFirstIdentityKey(db, proof, { source: "register-self", now: 1 }), name).toBe(
          writes,
        );
        expect(identityKey(db, mid)?.publicKey ?? null, name).toBe(writes ? k : null);
      }
    });

    it("F4 — a rotation that lands while the door hashed makes the first-key write a no-op (one transaction, re-read)", async () => {
      const { mid, kp } = await sovereign();
      const proof = (await proveSovereignFirstKey(mid, hex(kp)))!;
      // …the door awaited the hash; meanwhile the identity rotated:
      plantChain(db, mid, hex(kp), B);
      expect(recordFirstIdentityKey(db, proof, { source: "register-self", now: 1 })).toBe(false);
      expect(holderRow(db, mid)).toBeUndefined();
    });

    it("E-op writes only for a bare service identity: no holder, no device row, no chain", () => {
      expect(recordOperatorServiceKey(db, { motebitId: "svc", publicKey: A, now: 1 })).toBe(true);
      expect(identityKey(db, "svc")).toMatchObject({ publicKey: A, source: "operator" });
      plantDevice(db, "svc-dev", "d1", B);
      expect(recordOperatorServiceKey(db, { motebitId: "svc-dev", publicKey: A, now: 1 })).toBe(
        false,
      );
      plantChain(db, "svc-ch", B, C);
      expect(recordOperatorServiceKey(db, { motebitId: "svc-ch", publicKey: A, now: 1 })).toBe(
        false,
      );
    });

    it("the v42 backfill (E-main) transplants the registry key only — never a device row (R4) nor the chain head, spelling as-is (DA10)", () => {
      plantRegistry(db, "bf-reg", A.toUpperCase(), C);
      plantChain(db, "bf-chain", A, B);
      plantDevice(db, "bf-dev", "d1", D);
      plantRegistry(db, "bf-blank", "");
      db.prepare(IDENTITY_KEYS_BACKFILL_SQL).run(7, 7);
      expect(holderRow(db, "bf-reg")).toMatchObject({
        public_key: A.toUpperCase(),
        guardian_public_key: C,
        source: "backfill:registry",
      });
      // Never the chain head (#753 review item 1): it can be a paired device's own rotated key.
      expect(holderRow(db, "bf-chain")).toBeUndefined();
      expect(holderRow(db, "bf-dev")).toBeUndefined();
      expect(holderRow(db, "bf-blank")).toBeUndefined();
      // HEAL-F (#758 review): a registry key a paired device may have captured —
      // device rows name a DIFFERENT key — is not transplanted.
      plantRegistry(db, "bf-captured", B);
      plantDevice(db, "bf-captured", "cap-owner", A);
      plantDevice(db, "bf-captured", "cap-paired", B);
      plantRegistry(db, "bf-agree", C);
      plantDevice(db, "bf-agree", "agree-1", C.toUpperCase());
      db.prepare(IDENTITY_KEYS_BACKFILL_SQL).run(8, 8);
      expect(holderRow(db, "bf-captured")).toBeUndefined();
      expect(holderRow(db, "bf-agree")).toMatchObject({
        public_key: C,
        source: "backfill:registry",
      });
    });
  });

  describe("the doors", () => {
    it("W1 — unsigned bootstrap writes NOTHING to the holder, for any id", async () => {
      const { mid, kp } = await sovereign();
      expect(await bootstrap(mid, "boot-1", hex(kp))).toBe(201);
      expect(holderRow(db, mid)).toBeUndefined();
      expect((await bundleKey(mid)).status).toBe(404);
      expect(await bootstrap("legacy-x", "boot-2", A)).toBe(201);
      expect(holderRow(db, "legacy-x")).toBeUndefined();
    });

    it("W2 — a non-canonical spelling of a key is refused at the public doors, so it cannot lock the owner out", async () => {
      const { mid, kp } = await sovereign();
      expect(await bootstrap(mid, "up-1", hex(kp).toUpperCase())).toBe(400);
      expect(await registerSelf(mid, "up-2", kp, hex(kp).toUpperCase())).toBe(400);
      expect(holderRow(db, mid)).toBeUndefined();
      // The owner then fills normally and can rotate.
      expect(await registerSelf(mid, "own", kp)).toBe(201);
      expect(identityKey(db, mid)?.publicKey).toBe(hex(kp));
      const next = await generateKeypair();
      expect(await rotateOwn(mid, "own", kp, next)).toBe(200);
      expect(identityKey(db, mid)?.publicKey).toBe(hex(next));
    });

    it("register-self: E-sov fills a sovereign identity; a legacy id and a paired device's own key never fill", async () => {
      const { mid, kp } = await sovereign();
      expect(await registerSelf(mid, "rs-1", kp)).toBe(201);
      expect(identityKey(db, mid)).toMatchObject({ publicKey: hex(kp), source: "register-self" });
      const legacy = await generateKeypair();
      expect(await registerSelf("legacy-rs", "rs-2", legacy)).toBe(201);
      expect(holderRow(db, "legacy-rs")).toBeUndefined();
      // A device paired to a sovereign identity holds its own key — not sovereign-bound to the id.
      const s2 = await sovereign();
      plantDevice(db, s2.mid, "genesis", hex(s2.kp));
      const paired = await generateKeypair();
      plantDevice(db, s2.mid, "paired", hex(paired));
      expect(await registerSelf(s2.mid, "paired", paired)).toBeLessThan(500);
      expect(holderRow(db, s2.mid)).toBeUndefined();
    });

    it("DB1 — /agents/register fills E-sov only when the bearer's OWN device key is the body key", async () => {
      const { mid, kp } = await sovereign();
      expect(await bootstrap(mid, "dev", hex(kp))).toBe(201);
      expect(holderRow(db, mid)).toBeUndefined();
      expect((await registerAsDevice(mid, "dev", kp, { public_key: hex(kp) })).status).toBe(200);
      expect(identityKey(db, mid)).toMatchObject({ publicKey: hex(kp), source: "register" });
      // The operator naming a sovereign key proves no possession: not E-sov, and
      // not E-op either (the identity has a device row).
      const s2 = await sovereign();
      expect(await bootstrap(s2.mid, "dev2", hex(s2.kp))).toBe(201);
      expect((await registerAsOperator(s2.mid, { public_key: hex(s2.kp) })).status).toBe(200);
      expect(holderRow(db, s2.mid)).toBeUndefined();
    });

    it("the CLI daemon's shape — unsigned bootstrap, then a KEYLESS register under its own device token — fills a sovereign identity (§5f build-time)", async () => {
      const { mid, kp } = await sovereign();
      expect(await bootstrap(mid, "daemon", hex(kp))).toBe(201);
      expect((await registerAsDevice(mid, "daemon", kp, {})).status).toBe(200);
      expect(identityKey(db, mid)).toMatchObject({ publicKey: hex(kp), source: "register" });
      expect(await bundleKey(mid)).toEqual({ status: 200, key: hex(kp) });
      // …but a paired device's keyless register fills nothing: its key is not sovereign-bound.
      const s2 = await sovereign();
      const paired = await generateKeypair();
      plantDevice(db, s2.mid, "p-only", hex(paired));
      expect((await registerAsDevice(s2.mid, "p-only", paired, {})).status).toBe(200);
      expect(holderRow(db, s2.mid)).toBeUndefined();
    });

    it("W3 — a body key nothing proves never reaches the holder; the registry takes it (discovery), served stays ''", async () => {
      const { mid, kp } = await sovereign();
      const paired = await generateKeypair();
      plantDevice(db, mid, "genesis", hex(kp));
      plantDevice(db, mid, "paired", hex(paired));
      const x = await generateKeypair();
      expect((await registerAsDevice(mid, "paired", paired, { public_key: hex(x) })).status).toBe(
        200,
      );
      expect(holderRow(db, mid)).toBeUndefined();
      expect(registryKey(db, mid)).toBe(hex(x));
      expect(await bundleKey(mid)).toEqual({ status: 200, key: "" });
      // Departure for an identity with no holder is main's rule (§5i, build 4):
      // the registry now names X, so — exactly as on main — the owner's
      // rotation from genesis is refused. Stated cost; X is never SERVED.
      const next = await generateKeypair();
      expect(await rotateOwn(mid, "genesis", kp, next)).toBe(400);
    });

    it("keyless /agents/register writes main's exact registry value (first-listed keyed device) and no holder (build 4, §5i)", async () => {
      plantDevice(db, "kl-agree", "d1", A);
      expect((await registerAsOperator("kl-agree", {})).status).toBe(200);
      expect(registryKey(db, "kl-agree")).toBe(A);
      expect(holderRow(db, "kl-agree")).toBeUndefined();
      plantDevice(db, "kl-dis", "kd1", A);
      plantDevice(db, "kl-dis", "kd2", B);
      expect((await registerAsOperator("kl-dis", {})).status).toBe(200);
      // Main's first-listed row (not DA5's ''): the registry is discovery and
      // departure input, never served, so it must equal main's exactly.
      expect(registryKey(db, "kl-dis")).toBe(A);
      expect(holderRow(db, "kl-dis")).toBeUndefined();
      // "" is absent, not malformed (DB4); a malformed non-empty key is refused.
      expect((await registerAsOperator("kl-dis", { public_key: "" })).status).toBe(200);
      expect((await registerAsOperator("kl-dis", { public_key: "zz" })).status).toBe(400);
    });

    // P0 containment (guardian-recovery-containment.ts): every guardian
    // recovery is refused 503 before any guardian read, so the recoveries in
    // these cases assert 503, an unchanged holder, and the provenance verdict
    // the route would apply once re-enabled (`guardianProvenance`). Restore
    // the route-level assertions with the gate (git show this commit).
    it("[recovery suspended] E-op — the operator registering a bare service identity fills it; its guardian is proven only once the identity key re-sets it (recovery 503 throughout)", async () => {
      const k1 = await generateKeypair();
      const g = await generateKeypair();
      expect(
        (
          await registerAsOperator("svc-1", {
            public_key: hex(k1),
            ...(await guardianFields("svc-1", g)),
          })
        ).status,
      ).toBe(200);
      expect(identityKey(db, "svc-1")).toMatchObject({
        publicKey: hex(k1),
        source: "operator",
        guardianPublicKey: hex(g),
      });
      const k2 = await generateKeypair();
      const recovery = await signGuardianRecoverySuccession(
        g.privateKey,
        k2.privateKey,
        k1.publicKey,
        k2.publicKey,
      );
      // The master token proves no key of the identity's (D3): the guardian it
      // set is unproven, and authorizes no recovery.
      expect(await presentRotation("svc-1", recovery)).toBe(503);
      expect(guardianProvenance(db, "svc-1")).toEqual({ guardian: hex(g), proven: false });
      expect(identityKey(db, "svc-1")?.publicKey).toBe(hex(k1));
      // The identity key re-sets it (a device on the held key signs as the identity).
      expect(await registerSelf("svc-1", "svc-1-dev", k1)).toBe(201);
      expect(
        (
          await registerAsDevice("svc-1", "svc-1-dev", k1, {
            public_key: hex(k1),
            ...(await guardianFields("svc-1", g)),
          })
        ).status,
      ).toBe(200);
      expect(guardianProvenance(db, "svc-1")).toEqual({ guardian: hex(g), proven: true });
      expect(await presentRotation("svc-1", recovery)).toBe(503);
      expect(identityKey(db, "svc-1")?.publicKey).toBe(hex(k1));
    });

    it("[recovery suspended] R1/DA6 — every verified attestation reaches the holder, with or without a key; the replaced guardian is never the proven one (recovery 503 throughout)", async () => {
      const k1 = await generateKeypair();
      const g1 = await generateKeypair();
      const g2 = await generateKeypair();
      expect(
        (
          await registerAsOperator("svc-g", {
            public_key: hex(k1),
            ...(await guardianFields("svc-g", g1)),
          })
        ).status,
      ).toBe(200);
      expect((await registerAsOperator("svc-g", await guardianFields("svc-g", g2))).status).toBe(
        200,
      );
      expect(identityGuardianFor(db, "svc-g")).toBe(hex(g2));
      const k2 = await generateKeypair();
      const stale = await signGuardianRecoverySuccession(
        g1.privateKey,
        k2.privateKey,
        k1.publicKey,
        k2.publicKey,
      );
      const fresh = await signGuardianRecoverySuccession(
        g2.privateKey,
        k2.privateKey,
        k1.publicKey,
        k2.publicKey,
      );
      // Operator-set guardians are unproven (D3): neither recovers.
      expect(await presentRotation("svc-g", stale)).toBe(503);
      expect(await presentRotation("svc-g", fresh)).toBe(503);
      expect(guardianProvenance(db, "svc-g")).toEqual({ guardian: hex(g2), proven: false });
      // Proven by the identity key, the replaced guardian still cannot recover.
      expect(await registerSelf("svc-g", "svc-g-dev", k1)).toBe(201);
      expect(
        (
          await registerAsDevice("svc-g", "svc-g-dev", k1, {
            public_key: hex(k1),
            ...(await guardianFields("svc-g", g2)),
          })
        ).status,
      ).toBe(200);
      // Would be: stale 400 (signed by a guardian not on file), fresh 200.
      expect(guardianProvenance(db, "svc-g")).toEqual({ guardian: hex(g2), proven: true });
      expect(await presentRotation("svc-g", stale)).toBe(503);
      expect(await presentRotation("svc-g", fresh)).toBe(503);
      expect(identityKey(db, "svc-g")?.publicKey).toBe(hex(k1));
    });

    it("DB4 — a non-canonical guardian is refused before any write", async () => {
      const g = await generateKeypair();
      const fields = await guardianFields("svc-ng", g);
      const res = await registerAsOperator("svc-ng", {
        public_key: A,
        ...fields,
        guardian_public_key: fields.guardian_public_key.toUpperCase(),
      });
      expect(res.status).toBe(400);
      expect(registryKey(db, "svc-ng")).toBeUndefined();
    });

    it("continuity — a legacy identity stored UPPER(K) keeps bootstrapping with UPPER(K), and lowercase K joins as on main (guard case-folds, #758 review)", async () => {
      const k = await generateKeypair();
      const upper = hex(k).toUpperCase();
      plantDevice(db, "legacy-up", "d1", upper);
      expect(await bootstrap("legacy-up", "d1", upper)).toBeLessThan(300);
      expect(await bootstrap("legacy-up", "d2", hex(k))).toBeLessThan(300);
    });
  });

  describe("G1 — 'no key on file' is not ownerless", () => {
    it("(a) exactly main's outcome, and nothing unproven is SERVED: the owner's key (first-listed) blocks X; the owner rotates", async () => {
      const owner = await generateKeypair();
      const paired = await generateKeypair();
      plantDevice(db, "g1a", "owner", hex(owner));
      plantDevice(db, "g1a", "paired", hex(paired));
      // Keyless: main's first-listed keyed row — here the owner's (build 4, §5i).
      expect((await registerAsOperator("g1a", {})).status).toBe(200);
      expect(registryKey(db, "g1a")).toBe(hex(owner));
      const x = await generateKeypair();
      expect((await registerAsDevice("g1a", "paired", paired, { public_key: hex(x) })).status).toBe(
        400,
      );
      // The registry is not authority for SERVING: nothing unproven is served or logged.
      expect((await bundleKey("g1a")).key).toBe("");
      expect(readIdentityBindings(db).find((b) => b.motebit_id === "g1a")?.public_key).toBe("");
      const next = await generateKeypair();
      expect(await rotateOwn("g1a", "owner", owner, next)).toBe(200);
    });

    it("(b) a paired device's own rotation moves its row only — never the holder or the served key; the owner's departure is main's (stated cost)", async () => {
      const owner = await generateKeypair();
      const paired = await generateKeypair();
      plantDevice(db, "g1b", "owner", hex(owner));
      plantDevice(db, "g1b", "paired", hex(paired));
      const k3 = await generateKeypair();
      expect(await rotateOwn("g1b", "paired", paired, k3)).toBe(200);
      expect(holderRow(db, "g1b")).toBeUndefined();
      expect((await bundleKey("g1b")).status).toBe(404);
      // Main's rule: the chain head (K3) is on file, so the owner's departure
      // from its own key is refused — main's pre-existing lockout, the cost
      // build 4 states (§5i). Closing it by evidence is the named follow-up.
      expect(departureFrom(db, "g1b", hex(owner))).toMatchObject({
        admissible: false,
        reason: "not_from_chain_head",
      });
      const next = await generateKeypair();
      expect(await rotateOwn("g1b", "owner", owner, next)).toBe(400);
    });
  });

  describe("#753 review round 1", () => {
    it("item 1 — a paired device's device-rung rotation, then v42: the chain head is NOT transplanted, nothing is served (main: 404)", async () => {
      const owner = await generateKeypair();
      const paired = await generateKeypair();
      plantDevice(db, "r1-chain", "owner", hex(owner));
      plantDevice(db, "r1-chain", "paired", hex(paired));
      const k3 = await generateKeypair();
      expect(await rotateOwn("r1-chain", "paired", paired, k3)).toBe(200);
      db.prepare(IDENTITY_KEYS_BACKFILL_SQL).run(9, 9);
      expect(holderRow(db, "r1-chain")).toBeUndefined();
      expect((await bundleKey("r1-chain")).status).toBe(404);
      expect(readIdentityBindings(db).some((b) => b.motebit_id === "r1-chain")).toBe(false);
    });

    it("item 2 — a keyless register never blanks a registry key, so a paired device cannot then install X without a succession (main: 400)", async () => {
      const owner = await generateKeypair();
      const paired = await generateKeypair();
      plantDevice(db, "r1-blank", "owner", hex(owner));
      plantDevice(db, "r1-blank", "paired", hex(paired));
      expect(
        (await registerAsDevice("r1-blank", "owner", owner, { public_key: hex(owner) })).status,
      ).toBe(200);
      expect(registryKey(db, "r1-blank")).toBe(hex(owner));
      expect((await registerAsDevice("r1-blank", "paired", paired, {})).status).toBe(200);
      expect(registryKey(db, "r1-blank")).toBe(hex(owner));
      const x = await generateKeypair();
      expect(
        (await registerAsDevice("r1-blank", "paired", paired, { public_key: hex(x) })).status,
      ).toBe(400);
      expect(registryKey(db, "r1-blank")).toBe(hex(owner));
    });
  });

  describe("#753 decisive round — build 4's departure is main's rule when unfilled", () => {
    it("[recovery suspended] C1 — a chain-only identity (registry '' or absent) still departs from its chain head; its backfilled guardian is unproven (D2)", async () => {
      const k = await generateKeypair();
      const k1 = await generateKeypair();
      const g = await generateKeypair();
      plantRegistry(db, "c1", "", hex(g));
      plantChain(db, "c1", hex(k), hex(k1));
      db.prepare(IDENTITY_KEYS_BACKFILL_SQL).run(9, 9);
      expect(holderRow(db, "c1")).toBeUndefined();
      expect(departureFrom(db, "c1", hex(k1))).toMatchObject({ admissible: true, rung: "chain" });
      const n = await generateKeypair();
      const rec = await signGuardianRecoverySuccession(
        g.privateKey,
        n.privateKey,
        k1.publicKey,
        n.publicKey,
      );
      // No held key, so no request ever proved the identity's current key
      // when the guardian was set: the recovery would be refused
      // (GUARDIAN_NOT_PROVEN). Suspended, it is 503 before that read.
      expect(guardianProvenance(db, "c1")).toEqual({ guardian: hex(g), proven: false });
      expect(await presentRotation("c1", rec)).toBe(503);
      // An ordinary rotation still departs from the chain head, as on main.
      expect(
        await presentAsOperator(
          "c1",
          await signKeySuccession(k1.privateKey, n.privateKey, n.publicKey, k1.publicKey),
        ),
      ).toBe(200);
    });

    it("[recovery suspended] C2 — an operator identity WITH a device row departs from its registry key; its operator-set guardian is unproven (D3)", async () => {
      const k = await generateKeypair();
      const g = await generateKeypair();
      plantDevice(db, "c2", "c2-dev", "");
      // No key of c2's can ever be proven (legacy id, a device row blocks
      // E-op), so the register door refuses its guardian outright.
      expect(
        (await registerAsOperator("c2", { public_key: hex(k), ...(await guardianFields("c2", g)) }))
          .status,
      ).toBe(400);
      expect((await registerAsOperator("c2", { public_key: hex(k) })).status).toBe(200);
      // A guardian from before that refusal (main's registry write) is unproven.
      db.prepare("UPDATE agent_registry SET guardian_public_key = ? WHERE motebit_id = ?").run(
        hex(g),
        "c2",
      );
      expect(holderRow(db, "c2")).toBeUndefined();
      expect(departureFrom(db, "c2", hex(k))).toMatchObject({ admissible: true, rung: "registry" });
      const n = await generateKeypair();
      const rec = await signGuardianRecoverySuccession(
        g.privateKey,
        n.privateKey,
        k.publicKey,
        n.publicKey,
      );
      expect(guardianProvenance(db, "c2")).toEqual({ guardian: hex(g), proven: false });
      expect(await presentRotation("c2", rec)).toBe(503);
      expect(
        await presentAsOperator(
          "c2",
          await signKeySuccession(k.privateKey, n.privateKey, n.publicKey, k.publicKey),
        ),
      ).toBe(200);
    });

    it("C3 — a paired device cannot rotate where main refuses (registry names the owner)", async () => {
      const { mid, kp } = await sovereign();
      const paired = await generateKeypair();
      plantDevice(db, mid, "owner", hex(kp));
      plantDevice(db, mid, "paired", hex(paired));
      expect((await registerAsDevice(mid, "owner", kp, { public_key: hex(kp) })).status).toBe(200);
      expect(holderRow(db, mid)).toBeUndefined(); // the paired row blocks E-sov (DA2)
      const k3 = await generateKeypair();
      expect(await rotateOwn(mid, "paired", paired, k3)).toBe(400);
    });
  });

  describe("DB1 / F-A — a genesis key is never installed from public keys alone", () => {
    it("bootstrapping a known genesis key of an id this relay has not seen serves nothing (main: 404)", async () => {
      const { mid, kp } = await sovereign();
      expect(await bootstrap(mid, "planted", hex(kp))).toBe(201);
      expect((await bundleKey(mid)).status).toBe(404);
      const res = await relay.app.request(`/api/v1/agents/${mid}/succession`);
      expect(
        ((await res.json()) as { current_public_key: string | null }).current_public_key,
      ).toBeNull();
    });
  });

  describe("the laws", () => {
    it("L1 — every key a verification reader can answer is in the guard's set", () => {
      const states: Record<string, (mid: string) => void> = {
        holder: (mid) =>
          recordIdentityKey(db, { motebitId: mid, publicKey: A, source: "succession", now: 1 }),
        registry: (mid) => plantRegistry(db, mid, A),
        "registry '' + holder": (mid) => {
          plantRegistry(db, mid, "");
          recordIdentityKey(db, { motebitId: mid, publicKey: A, source: "operator", now: 1 });
        },
        "chain + registry": (mid) => {
          plantChain(db, mid, B, A);
          plantRegistry(db, mid, A);
        },
        devices: (mid) => plantDevice(db, mid, `${mid}-d`, A),
      };
      for (const [name, plant] of Object.entries(states)) {
        const mid = `l1-${name}`;
        plant(mid);
        const v = verificationKeyFor(db, mid, registryKey(db, mid));
        if (v !== null) expect(keysHeldBy(db, mid).has(v), name).toBe(true);
      }
    });

    it("E-link — the holder moves only through a link from the key it HOLDS; a stale re-presentation moves nothing", async () => {
      const { mid, kp } = await sovereign();
      expect(await registerSelf(mid, "own", kp)).toBe(201);
      const k2 = await generateKeypair();
      expect(await rotateOwn(mid, "own", kp, k2)).toBe(200);
      expect(identityKey(db, mid)).toMatchObject({ publicKey: hex(k2), source: "succession" });
      const k3 = await generateKeypair();
      const stale = await signKeySuccession(
        kp.privateKey,
        k3.privateKey,
        k3.publicKey,
        kp.publicKey,
      );
      expect(await presentRotation(mid, stale)).toBeGreaterThanOrEqual(400);
      expect(identityKey(db, mid)?.publicKey).toBe(hex(k2));
    });
  });
});
