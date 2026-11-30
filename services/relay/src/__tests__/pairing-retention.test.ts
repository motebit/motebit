/**
 * Pairing key-transfer retention (containment, 2026-11-30).
 *
 * `pairing_sessions.key_transfer_payload` is the identity SEED encrypted to
 * the claiming device's X25519 key. On main the bearer-less status route
 * served it for any pairing id with no expiry check, and nothing cleared it
 * but a succession — every past transfer stayed fetchable indefinitely.
 *
 * Contained here (pairing.ts "Key-transfer retention"):
 *   - every route that reads a session refuses after `expires_at`
 *     (`/status`, `/approve`, `/update-key`; `/claim` already did);
 *   - `/approve` restarts the window, so the payload is served for at most
 *     PAIRING_TTL_MS after approval;
 *   - `/deny` clears the payload; the authenticated `GET /pairing/:id` never
 *     returns it;
 *   - the task-cleanup loop clears every expired or denied payload
 *     (`sweepExpiredKeyTransfers`), and migration v62 clears the history.
 *
 * NOT contained here (named residuals): `/status` still needs no proof from
 * the claimant inside the window, and `/update-key` takes no bearer.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { SyncRelay } from "../index.js";
import {
  // eslint-disable-next-line no-restricted-imports -- tests need direct keypair generation
  generateKeypair,
  createSignedToken,
  bytesToHex,
  hexToBytes,
  generateX25519Keypair,
  buildKeyTransferPayload,
  decryptKeyTransfer,
} from "@motebit/encryption";
import type { KeyTransferPayload } from "@motebit/protocol";
import { AUTH_HEADER, createTestRelay } from "./test-helpers.js";
import { sweepExpiredKeyTransfers } from "../pairing.js";
import { relayMigrations } from "../migrations.js";

const MIN = 60 * 1000;
const JSON_HEADERS = { "Content-Type": "application/json" };

interface DeviceA {
  motebitId: string;
  publicKeyHex: string;
  privateKey: Uint8Array;
  auth: Record<string, string>;
}

async function deviceA(relay: SyncRelay): Promise<DeviceA> {
  const identityRes = await relay.app.request("/identity", {
    method: "POST",
    headers: { ...JSON_HEADERS, ...AUTH_HEADER },
    body: JSON.stringify({ owner_id: "retention-owner" }),
  });
  const { motebit_id } = (await identityRes.json()) as { motebit_id: string };
  const keypair = await generateKeypair();
  const publicKeyHex = bytesToHex(keypair.publicKey);
  const deviceRes = await relay.app.request("/device/register", {
    method: "POST",
    headers: { ...JSON_HEADERS, ...AUTH_HEADER },
    body: JSON.stringify({ motebit_id, device_name: "Laptop", public_key: publicKeyHex }),
  });
  const { device_id } = (await deviceRes.json()) as { device_id: string };
  // Long-lived so it still verifies after the tests move the clock.
  const token = await createSignedToken(
    {
      mid: motebit_id,
      did: device_id,
      iat: Date.now(),
      exp: Date.now() + 60 * MIN,
      jti: crypto.randomUUID(),
      aud: "device:auth",
    },
    keypair.privateKey,
  );
  return {
    motebitId: motebit_id,
    publicKeyHex,
    privateKey: keypair.privateKey,
    auth: { Authorization: `Bearer ${token}` },
  };
}

async function initiateAndClaim(
  relay: SyncRelay,
  a: DeviceA,
  x25519Hex = "b".repeat(64),
): Promise<{ pairingId: string; pairingCode: string }> {
  const init = await relay.app.request("/pairing/initiate", { method: "POST", headers: a.auth });
  expect(init.status).toBe(201);
  const { pairing_id, pairing_code } = (await init.json()) as {
    pairing_id: string;
    pairing_code: string;
  };
  const claimKey = await generateKeypair();
  const claim = await relay.app.request("/pairing/claim", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({
      pairing_code,
      device_name: "Phone",
      public_key: bytesToHex(claimKey.publicKey),
      x25519_pubkey: x25519Hex,
    }),
  });
  expect(claim.status).toBe(200);
  return { pairingId: pairing_id, pairingCode: pairing_code };
}

function opaqueTransfer(a: DeviceA): Record<string, string> {
  return {
    x25519_pubkey: "a".repeat(64),
    encrypted_seed: "c".repeat(96),
    nonce: "d".repeat(24),
    tag: "e".repeat(32),
    identity_pubkey_check: a.publicKeyHex,
  };
}

function approve(
  relay: SyncRelay,
  a: DeviceA,
  pairingId: string,
  keyTransfer: unknown,
): Promise<Response> {
  return Promise.resolve(
    relay.app.request(`/pairing/${pairingId}/approve`, {
      method: "POST",
      headers: { ...a.auth, ...JSON_HEADERS },
      body: JSON.stringify({ key_transfer: keyTransfer }),
    }),
  );
}

async function approvedSession(
  relay: SyncRelay,
  a: DeviceA,
): Promise<{ pairingId: string; pairingCode: string }> {
  const s = await initiateAndClaim(relay, a);
  expect((await approve(relay, a, s.pairingId, opaqueTransfer(a))).status).toBe(200);
  return s;
}

function storedPayload(relay: SyncRelay, pairingId: string): unknown {
  const row = relay.moteDb.db
    .prepare("SELECT key_transfer_payload FROM pairing_sessions WHERE pairing_id = ?")
    .get(pairingId) as { key_transfer_payload: string | null } | undefined;
  return row?.key_transfer_payload;
}

function updateKey(relay: SyncRelay, pairingId: string, publicKey: string): Promise<Response> {
  return Promise.resolve(
    relay.app.request(`/pairing/${pairingId}/update-key`, {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ public_key: publicKey }),
    }),
  );
}

/** Move the relay's clock `ms` ahead of real time. */
function advance(ms: number): void {
  const realNow = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + ms);
}

describe("pairing key-transfer retention", () => {
  let relay: SyncRelay;

  beforeEach(async () => {
    relay = await createTestRelay();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await relay.close();
  });

  it("status of an expired approved session refuses and returns no key_transfer", async () => {
    const a = await deviceA(relay);
    const { pairingId } = await approvedSession(relay, a);
    advance(6 * MIN);
    const res = await relay.app.request(`/pairing/${pairingId}/status`);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.key_transfer).toBeUndefined();
    expect(body.motebit_id).toBeUndefined();
    expect(res.status).toBe(410);
  });

  it("approve after the session window refuses and registers no device", async () => {
    const a = await deviceA(relay);
    const { pairingId } = await initiateAndClaim(relay, a);
    const before = (
      relay.moteDb.db
        .prepare("SELECT COUNT(*) AS n FROM devices WHERE motebit_id = ?")
        .get(a.motebitId) as { n: number }
    ).n;
    advance(6 * MIN);
    const res = await approve(relay, a, pairingId, opaqueTransfer(a));
    expect(res.status).toBe(410);
    const after = (
      relay.moteDb.db
        .prepare("SELECT COUNT(*) AS n FROM devices WHERE motebit_id = ?")
        .get(a.motebitId) as { n: number }
    ).n;
    expect(after).toBe(before);
    expect(storedPayload(relay, pairingId)).toBeNull();
  });

  it("approval restarts the window: a transfer approved late in the claim window is still served for its own window", async () => {
    const a = await deviceA(relay);
    const { pairingId } = await initiateAndClaim(relay, a);
    advance(4 * MIN);
    expect((await approve(relay, a, pairingId, opaqueTransfer(a))).status).toBe(200);
    vi.restoreAllMocks();
    // 8 minutes after initiation, 4 after approval: inside the approval's window.
    advance(8 * MIN);
    const res = await relay.app.request(`/pairing/${pairingId}/status`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; key_transfer?: unknown };
    expect(body.status).toBe("approved");
    expect(body.key_transfer).toBeDefined();
  });

  it("update-key after the session window refuses and writes nothing", async () => {
    const a = await deviceA(relay);
    const { pairingId } = await approvedSession(relay, a);
    const deviceId = (
      relay.moteDb.db
        .prepare("SELECT approved_device_id FROM pairing_sessions WHERE pairing_id = ?")
        .get(pairingId) as { approved_device_id: string }
    ).approved_device_id;
    const keyBefore = (
      relay.moteDb.db
        .prepare("SELECT public_key FROM devices WHERE device_id = ?")
        .get(deviceId) as { public_key: string }
    ).public_key;
    advance(6 * MIN);
    const res = await updateKey(relay, pairingId, a.publicKeyHex);
    expect(res.status).toBe(410);
    const keyAfter = (
      relay.moteDb.db
        .prepare("SELECT public_key FROM devices WHERE device_id = ?")
        .get(deviceId) as { public_key: string }
    ).public_key;
    expect(keyAfter).toBe(keyBefore);
  });

  it("deny clears the stored key-transfer payload", async () => {
    const a = await deviceA(relay);
    const { pairingId } = await approvedSession(relay, a);
    expect(storedPayload(relay, pairingId)).not.toBeNull();
    const res = await relay.app.request(`/pairing/${pairingId}/deny`, {
      method: "POST",
      headers: a.auth,
    });
    expect(res.status).toBe(200);
    expect(storedPayload(relay, pairingId)).toBeNull();
  });

  it("GET /pairing/:id never returns the key-transfer payload", async () => {
    const a = await deviceA(relay);
    const { pairingId } = await approvedSession(relay, a);
    const res = await relay.app.request(`/pairing/${pairingId}`, { headers: a.auth });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain("encrypted_seed");
    expect(text).not.toContain("key_transfer");
  });

  it("the sweep clears expired and denied payloads and keeps a live one", async () => {
    const a = await deviceA(relay);
    const live = await approvedSession(relay, a);
    const expired = await approvedSession(relay, a);
    const denied = await approvedSession(relay, a);
    const db = relay.moteDb.db;
    db.prepare("UPDATE pairing_sessions SET expires_at = ? WHERE pairing_id = ?").run(
      Date.now() - 1,
      expired.pairingId,
    );
    // Denied but inside its window: written directly, so the sweep (not the
    // deny route) is what must clear it.
    db.prepare("UPDATE pairing_sessions SET status = 'denied' WHERE pairing_id = ?").run(
      denied.pairingId,
    );
    expect(sweepExpiredKeyTransfers(db, Date.now())).toBe(2);
    expect(storedPayload(relay, expired.pairingId)).toBeNull();
    expect(storedPayload(relay, denied.pairingId)).toBeNull();
    expect(storedPayload(relay, live.pairingId)).not.toBeNull();
  });

  it("migration v62 clears historical expired, denied and finished payloads and keeps a live one", async () => {
    const db = relay.moteDb.db;
    const now = Date.now();
    const insert = db.prepare(
      `INSERT INTO pairing_sessions (pairing_id, motebit_id, initiator_device_id, pairing_code, status, key_transfer_payload, created_at, expires_at)
       VALUES (?, 'm', 'd', ?, ?, ?, ?, ?)`,
    );
    const payload = JSON.stringify({ encrypted_seed: "c".repeat(96), identity_pubkey_check: "f" });
    insert.run("h-finished", "HFIN22", "approved", payload, now - 60 * MIN, now - 55 * MIN);
    insert.run("h-expired", "HEXP22", "claimed", payload, now - 60 * MIN, now - 55 * MIN);
    insert.run("h-denied", "HDEN22", "denied", payload, now, now + 5 * MIN);
    insert.run("h-live", "HLIV22", "approved", payload, now, now + 5 * MIN);
    const v62 = relayMigrations.find((m) => m.version === 62);
    expect(v62?.name).toBe("pairing_key_transfer_retention");
    v62!.up(db);
    expect(storedPayload(relay, "h-finished")).toBeNull();
    expect(storedPayload(relay, "h-expired")).toBeNull();
    expect(storedPayload(relay, "h-denied")).toBeNull();
    expect(storedPayload(relay, "h-live")).toBe(payload);
  });

  it("the honest flow still completes: claim → approve → status → decrypt → update-key", async () => {
    const a = await deviceA(relay);
    const ephemeral = generateX25519Keypair();
    const { pairingId, pairingCode } = await initiateAndClaim(
      relay,
      a,
      bytesToHex(ephemeral.publicKey),
    );
    const transfer = await buildKeyTransferPayload(
      a.privateKey,
      a.publicKeyHex,
      ephemeral.publicKey,
      pairingCode,
    );
    expect((await approve(relay, a, pairingId, transfer)).status).toBe(200);

    const statusRes = await relay.app.request(`/pairing/${pairingId}/status`);
    expect(statusRes.status).toBe(200);
    const status = (await statusRes.json()) as {
      status: string;
      device_id: string;
      key_transfer: KeyTransferPayload;
    };
    expect(status.status).toBe("approved");
    const seed = await decryptKeyTransfer(status.key_transfer, ephemeral.privateKey, pairingCode);
    expect(bytesToHex(seed)).toBe(bytesToHex(a.privateKey));

    const res = await updateKey(relay, pairingId, status.key_transfer.identity_pubkey_check);
    expect(res.status).toBe(200);
    // A retry after a lost response writes the same key again.
    expect((await updateKey(relay, pairingId, a.publicKeyHex)).status).toBe(200);
    const row = relay.moteDb.db
      .prepare("SELECT public_key FROM devices WHERE device_id = ?")
      .get(status.device_id) as { public_key: string };
    expect(row.public_key).toBe(a.publicKeyHex);
    expect(hexToBytes(row.public_key)).toHaveLength(32);
  });
});

describe("pairing key-transfer retention through the task-cleanup loop", () => {
  let relay: SyncRelay;

  beforeEach(async () => {
    vi.useFakeTimers({
      toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "Date"],
    });
    relay = await createTestRelay();
  });

  afterEach(async () => {
    vi.useRealTimers();
    await relay.close();
  });

  it("a payload is cleared by the loop once its window ends", async () => {
    const a = await deviceA(relay);
    const { pairingId } = await approvedSession(relay, a);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(storedPayload(relay, pairingId)).not.toBeNull();
    vi.setSystemTime(Date.now() + 6 * MIN);
    await vi.advanceTimersByTimeAsync(61_000);
    expect(storedPayload(relay, pairingId)).toBeNull();
  });
});
