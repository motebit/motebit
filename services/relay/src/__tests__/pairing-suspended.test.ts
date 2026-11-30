/**
 * STOPGAP (2026-11-30, until authenticated pairing ships): seed-transfer
 * pairing is SUSPENDED on this relay (`pairing.ts` `refuseIfPairingSuspended`,
 * config `pairingSuspended`, absent ⇒ suspended).
 *
 * Approving a pairing sends the identity seed encrypted to a claiming X25519
 * key this relay supplies, with no out-of-band check, so a compromised relay
 * can substitute its own key. The client refusal (`@motebit/sync-engine`
 * `PairingClient`) is the boundary; this relay refusal is the operational
 * half: `/pairing/initiate` and `/pairing/:id/approve` answer 503
 * PAIRING_SUSPENDED, write nothing, and every other route — the session read,
 * deny, status, an enrolled device's own authenticated sync — is unaffected.
 *
 * Tampers: `scripts/tampers/suspend-seed-transfer.ts`.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { SyncRelay } from "../index.js";
// eslint-disable-next-line no-restricted-imports -- tests need direct keypair generation
import { generateKeypair, createSignedToken, bytesToHex } from "@motebit/encryption";
import {
  AUTH_HEADER,
  TEST_RELAY_NETWORK,
  X402_TEST_CONFIG,
  createTestRelay,
} from "./test-helpers.js";
import { createSyncRelay } from "../index.js";
import { buildRelayConfigFromEnv, MINIMAL_VALID_RELAY_ENV } from "../relay-config.js";

interface Enrolled {
  motebitId: string;
  deviceId: string;
  token: (aud: "device:auth" | "sync") => Promise<string>;
}

async function enrol(
  relay: SyncRelay,
  operator: Record<string, string> = AUTH_HEADER,
): Promise<Enrolled> {
  const identityRes = await relay.app.request("/identity", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...operator },
    body: JSON.stringify({ owner_id: "test-owner" }),
  });
  expect(identityRes.status).toBeLessThan(300);
  const { motebit_id } = (await identityRes.json()) as { motebit_id: string };
  const kp = await generateKeypair();
  const deviceRes = await relay.app.request("/device/register", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...operator },
    body: JSON.stringify({
      motebit_id,
      device_name: "Desktop",
      public_key: bytesToHex(kp.publicKey),
    }),
  });
  expect(deviceRes.status).toBeLessThan(300);
  const { device_id } = (await deviceRes.json()) as { device_id: string };
  return {
    motebitId: motebit_id,
    deviceId: device_id,
    token: (aud) =>
      createSignedToken(
        {
          mid: motebit_id,
          did: device_id,
          iat: Date.now(),
          exp: Date.now() + 5 * 60 * 1000,
          jti: crypto.randomUUID(),
          aud,
        },
        kp.privateKey,
      ),
  };
}

/**
 * A session already claimed — as one initiated before the suspension would be
 * — carrying a valid-looking claiming X25519 key the relay supplies.
 */
function seedClaimedSession(relay: SyncRelay, e: Enrolled, pairingId: string, code: string): void {
  const now = Date.now();
  relay.moteDb.db
    .prepare(
      `INSERT INTO pairing_sessions (pairing_id, motebit_id, initiator_device_id, pairing_code, status,
         claiming_device_name, claiming_public_key, claiming_x25519_pubkey, created_at, expires_at)
       VALUES (?, ?, ?, ?, 'claimed', 'Mobile', ?, ?, ?, ?)`,
    )
    .run(
      pairingId,
      e.motebitId,
      e.deviceId,
      code,
      "b".repeat(64),
      "c".repeat(64),
      now,
      now + 300_000,
    );
}

const sessionRow = (relay: SyncRelay, pairingId: string) =>
  relay.moteDb.db
    .prepare(
      "SELECT status, approved_device_id, key_transfer_payload FROM pairing_sessions WHERE pairing_id = ?",
    )
    .get(pairingId) as Record<string, unknown> | undefined;

const deviceCount = (relay: SyncRelay, motebitId: string): number =>
  (
    relay.moteDb.db
      .prepare("SELECT COUNT(*) AS n FROM devices WHERE motebit_id = ?")
      .get(motebitId) as { n: number }
  ).n;

async function expectSuspended(res: Response): Promise<void> {
  expect(res.status).toBe(503);
  const body = (await res.json()) as { code?: string; error?: string };
  expect(body.code).toBe("PAIRING_SUSPENDED");
  expect(body.error).toMatch(/recovery seed/);
  expect(body.error).toMatch(/CLI, desktop, or mobile app \(not the web app\)/);
  expect(body.error).toMatch(/does not restore memories or responsibilities/);
}

const KEY_TRANSFER = {
  x25519_pubkey: "d".repeat(64),
  encrypted_seed: "e".repeat(96),
  nonce: "f".repeat(24),
  tag: "a".repeat(32),
  identity_pubkey_check: "b".repeat(64),
};

describe("[pairing suspended] the production default (no pairingSuspended in config)", () => {
  let relay: SyncRelay;

  beforeEach(async () => {
    relay = await createTestRelay();
  });
  afterEach(async () => {
    await relay.close();
  });

  it("POST /pairing/initiate answers 503 PAIRING_SUSPENDED and creates no session", async () => {
    const e = await enrol(relay);
    const res = await relay.app.request("/pairing/initiate", {
      method: "POST",
      headers: { Authorization: `Bearer ${await e.token("device:auth")}` },
    });
    await expectSuspended(res);
    const n = (
      relay.moteDb.db.prepare("SELECT COUNT(*) AS n FROM pairing_sessions").get() as { n: number }
    ).n;
    expect(n).toBe(0);
  });

  it("POST /pairing/:id/approve with a key transfer answers 503 PAIRING_SUSPENDED and writes nothing", async () => {
    const e = await enrol(relay);
    seedClaimedSession(relay, e, "pid-1", "ABC234");
    const before = deviceCount(relay, e.motebitId);

    const res = await relay.app.request("/pairing/pid-1/approve", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${await e.token("device:auth")}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ key_transfer: KEY_TRANSFER }),
    });

    await expectSuspended(res);
    expect(sessionRow(relay, "pid-1")).toEqual({
      status: "claimed",
      approved_device_id: null,
      key_transfer_payload: null,
    });
    expect(deviceCount(relay, e.motebitId)).toBe(before);
  });

  it("the session read, status and deny still answer, and an enrolled device still syncs under its own key", async () => {
    const e = await enrol(relay);
    seedClaimedSession(relay, e, "pid-2", "DEF345");

    const read = await relay.app.request("/pairing/pid-2", {
      headers: { Authorization: `Bearer ${await e.token("device:auth")}` },
    });
    expect(read.status).toBe(200);

    const status = await relay.app.request("/pairing/pid-2/status");
    expect(status.status).toBe(200);

    const pull = await relay.app.request(`/sync/${e.motebitId}/pull?after_clock=0`, {
      headers: { Authorization: `Bearer ${await e.token("sync")}` },
    });
    expect(pull.status).toBe(200);

    const deny = await relay.app.request("/pairing/pid-2/deny", {
      method: "POST",
      headers: { Authorization: `Bearer ${await e.token("device:auth")}` },
    });
    expect(deny.status).toBe(200);
    expect(sessionRow(relay, "pid-2")?.status).toBe("denied");
  });
});

describe("[pairing suspended] the explicit opt-out a pairing fixture uses", () => {
  it("pairingSuspended: false lets initiate through (the fixtures' door, never production's)", async () => {
    const relay = await createTestRelay({ pairingSuspended: false });
    try {
      const e = await enrol(relay);
      const res = await relay.app.request("/pairing/initiate", {
        method: "POST",
        headers: { Authorization: `Bearer ${await e.token("device:auth")}` },
      });
      expect(res.status).toBe(201);
    } finally {
      await relay.close();
    }
  });

  it("pairingSuspended: true refuses like the default", async () => {
    const relay = await createTestRelay({ pairingSuspended: true });
    try {
      const e = await enrol(relay);
      const res = await relay.app.request("/pairing/initiate", {
        method: "POST",
        headers: { Authorization: `Bearer ${await e.token("device:auth")}` },
      });
      await expectSuspended(res);
    } finally {
      await relay.close();
    }
  });
});

// L1 — the production boot composition, not the test harness: `server.ts`
// boots `createSyncRelay(buildRelayConfigFromEnv(env, deps))`. Only the
// network-touching fields are replaced (as money-env-strict-boot does);
// whatever the builder decides about pairing is kept.
describe("[pairing suspended] the production boot path (buildRelayConfigFromEnv → createSyncRelay)", () => {
  it("a production-shaped env boots a relay that refuses /pairing/initiate with 503 PAIRING_SUSPENDED", async () => {
    const cfg = buildRelayConfigFromEnv(
      { ...MINIMAL_VALID_RELAY_ENV },
      { getShuttingDown: () => false },
    );
    expect(cfg.pairingSuspended).not.toBe(false);
    const relay = await createSyncRelay({
      ...cfg,
      x402: X402_TEST_CONFIG,
      x402ChainReader: null,
      ...TEST_RELAY_NETWORK,
      drainGraceMs: 10,
    });
    try {
      const e = await enrol(relay, { Authorization: `Bearer ${cfg.apiToken!}` });
      const res = await relay.app.request("/pairing/initiate", {
        method: "POST",
        headers: { Authorization: `Bearer ${await e.token("device:auth")}` },
      });
      await expectSuspended(res);
    } finally {
      await relay.close();
    }
  });
});

// L2 — the refusal precedes auth: an unauthenticated or badly authenticated
// caller is told pairing is suspended, never 401.
describe("[pairing suspended] the refusal comes before auth", () => {
  let relay: SyncRelay;
  beforeEach(async () => {
    relay = await createTestRelay();
  });
  afterEach(async () => {
    await relay.close();
  });

  const cases: Array<[string, Record<string, string>]> = [
    ["no auth header", {}],
    ["a bad token", { Authorization: "Bearer not.a.valid-token" }],
  ];
  for (const [label, headers] of cases) {
    it(`POST /pairing/initiate with ${label} answers 503 PAIRING_SUSPENDED`, async () => {
      const res = await relay.app.request("/pairing/initiate", { method: "POST", headers });
      await expectSuspended(res);
    });

    it(`POST /pairing/:id/approve with ${label} answers 503 PAIRING_SUSPENDED`, async () => {
      const res = await relay.app.request("/pairing/pid-x/approve", { method: "POST", headers });
      await expectSuspended(res);
    });
  }
});

// L3 — on the default (suspended) relay, Device B's doors behave as on main.
describe("[pairing suspended] claim and update-key are untouched on the default relay", () => {
  let relay: SyncRelay;
  beforeEach(async () => {
    relay = await createTestRelay();
  });
  afterEach(async () => {
    await relay.close();
  });

  it("POST /pairing/claim claims a pending session (200, status claimed)", async () => {
    const e = await enrol(relay);
    const now = Date.now();
    relay.moteDb.db
      .prepare(
        `INSERT INTO pairing_sessions (pairing_id, motebit_id, initiator_device_id, pairing_code, status, created_at, expires_at)
         VALUES ('pid-c', ?, ?, 'GHJ456', 'pending', ?, ?)`,
      )
      .run(e.motebitId, e.deviceId, now, now + 300_000);

    const res = await relay.app.request("/pairing/claim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        pairing_code: "GHJ456",
        device_name: "Mobile",
        public_key: "b".repeat(64),
        x25519_pubkey: "c".repeat(64),
      }),
    });

    expect(res.status).toBe(200);
    expect(sessionRow(relay, "pid-c")?.status).toBe("claimed");
  });

  it("POST /pairing/:id/update-key completes a transfer approved before the suspension (200, key written)", async () => {
    const e = await enrol(relay);
    const approved = await enrol(relay);
    const identityKey = "d".repeat(64);
    const now = Date.now();
    relay.moteDb.db
      .prepare(
        `INSERT INTO pairing_sessions (pairing_id, motebit_id, initiator_device_id, pairing_code, status,
           approved_device_id, key_transfer_payload, created_at, expires_at)
         VALUES ('pid-u', ?, ?, 'KMN567', 'approved', ?, ?, ?, ?)`,
      )
      .run(
        e.motebitId,
        e.deviceId,
        approved.deviceId,
        JSON.stringify({ ...KEY_TRANSFER, identity_pubkey_check: identityKey }),
        now,
        now + 300_000,
      );

    const res = await relay.app.request("/pairing/pid-u/update-key", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ public_key: identityKey }),
    });

    expect(res.status).toBe(200);
    const row = relay.moteDb.db
      .prepare("SELECT public_key FROM devices WHERE device_id = ?")
      .get(approved.deviceId) as { public_key: string };
    expect(row.public_key).toBe(identityKey);
  });
});
