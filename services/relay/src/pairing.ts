/**
 * Pairing protocol — device-to-device pairing via 6-char alphanumeric codes.
 *
 * Extracted from index.ts for modularity. Zero behavior change.
 */

import type { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { secretEquals } from "./secret-compare.js";
import { createLogger } from "./logger.js";
import { admitKey, isCanonicalKey } from "./identity-keys.js";
import { refuseInvalidIds } from "./id-bounds.js";
import type { IdentityManager } from "@motebit/core-identity";
import type { DatabaseDriver } from "@motebit/persistence";
import type { ReconcileKeyConnections } from "./connection-ports.js";
import { PairingSuspendedError } from "./errors.js";
import type { AuthEvent } from "./auth-events.js";
import { identityClassError, isIdentityClassRefusal, type KeyClass } from "./key-class.js";

/**
 * STOPGAP (2026-11-30, until authenticated pairing ships): approving a pairing
 * sends the identity seed encrypted to a claiming key this relay supplies, with
 * no out-of-band check. The client (`@motebit/sync-engine` `PairingClient`)
 * refuses — that is the boundary; this is the operational half. Suspended
 * unless the config says exactly `false` (only test fixtures that enrol a
 * device through pairing do). Called first in `/pairing/initiate` and
 * `/pairing/:id/approve`; every other route, and devices already enrolled,
 * are unaffected; no pairing data is touched.
 */
function refuseIfPairingSuspended(deps: Pick<PairingDeps, "pairingSuspended">): void {
  if (deps.pairingSuspended !== false) throw new PairingSuspendedError();
}

// --- Pairing Code Generator ---

const PAIRING_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // 30 chars, no ambiguous 0/O/1/I/L
const PAIRING_CODE_LENGTH = 6;
const logger = createLogger({ service: "relay", module: "pairing" });

const PAIRING_TTL_MS = 5 * 60 * 1000; // 5 minutes

// --- Key-transfer retention ---
//
// `key_transfer_payload` holds the identity SEED encrypted to the claiming
// device's X25519 key. It is kept only for the session's window: every route
// that reads a session refuses once `expires_at` has passed (approval restarts
// the window, so the payload is fetchable for at most PAIRING_TTL_MS after
// approval and a session lives at most twice that from initiation), `/deny`
// clears it, and the task-cleanup loop clears it for every expired or denied
// session (`sweepExpiredKeyTransfers`). Nothing proves that the claimant
// decrypted the seed — `update-key` is reached with a public key alone — so
// deletion is never keyed on it. Copies already taken (backups, replicas)
// are not recalled by any of this.
//
// "Cleared" keeps one field by ALLOWLIST: the public `identity_pubkey_check`
// (the identity key the transfer carried), which the identity-authority
// census reads to recognise a paired device's key and a succession matches
// to retire a session. Every other field — the encrypted seed, its nonce and
// tag, the sealed succession, and any field added later — is dropped. A
// cleared payload is NOT a transfer: `/status` serves, and `update-key`
// completes, only a payload that still carries `encrypted_seed`.

/**
 * SQL for a payload's cleared form: only `identity_pubkey_check`, by
 * allowlist, or NULL when the payload has none (or is not valid JSON).
 */
const CLEARED_KEY_TRANSFER = `CASE WHEN json_valid(key_transfer_payload) AND json_type(key_transfer_payload, '$.identity_pubkey_check') = 'text'
    THEN json_object('identity_pubkey_check', json_extract(key_transfer_payload, '$.identity_pubkey_check'))
    ELSE NULL END`;

/** A stored payload is a transfer only while it still carries the encrypted seed. */
function isLiveTransfer(kt: Record<string, unknown>): boolean {
  return typeof kt.encrypted_seed === "string";
}

/** A session is expired once `expires_at` lies before `now` (claim's rule). */
function isExpired(session: Record<string, unknown>, now: number): boolean {
  return (session.expires_at as number) < now;
}

/**
 * Clear (to the allowlisted public check) the payload of every session that
 * is expired or denied. Run by the relay's task-cleanup loop; returns the
 * number of rows cleared. A row already in its cleared form is not rewritten.
 */
export function sweepExpiredKeyTransfers(db: DatabaseDriver, now: number): number {
  return db
    .prepare(
      `UPDATE pairing_sessions SET key_transfer_payload = ${CLEARED_KEY_TRANSFER}
       WHERE key_transfer_payload IS NOT NULL AND (expires_at < ? OR status = 'denied')
         AND key_transfer_payload IS NOT (${CLEARED_KEY_TRANSFER})`,
    )
    .run(now).changes;
}

function generatePairingCode(): string {
  const bytes = new Uint8Array(PAIRING_CODE_LENGTH);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => PAIRING_ALPHABET[b % PAIRING_ALPHABET.length])
    .join("");
}

// --- Dependencies ---

export interface PairingDeps {
  /** Durable auth-event record for an identity-class refusal at approve (key-class.ts). */
  recordAuthEvent?: (event: AuthEvent) => void;
  db: DatabaseDriver;

  app: Hono;
  apiToken: string | undefined;
  identityManager: IdentityManager;
  parseTokenPayloadUnsafe: (token: string) => import("./auth.js").TokenPayload | null;
  verifySignedTokenForDevice: typeof import("./auth.js").verifySignedTokenForDevice;
  isTokenBlacklisted: (jti: string, motebitId: string) => boolean;
  isAgentRevoked: (motebitId: string) => boolean;
  /**
   * Closes the connections a moved key no longer admits. `update-key`
   * replaces the paired device's own claiming key with the transferred
   * identity key, so the claiming key stops admitting new sockets FOR THAT
   * DEVICE — and must stop holding the ones it already admitted (#767). The
   * close is per (device, key), never per key (#776 B4): claim accepts any
   * canonical key, so another device row may hold the same claiming key, and
   * that device's sockets are still admitted. Required, like
   * `applySuccession`'s port.
   */
  reconcileKeyConnections: ReconcileKeyConnections;
  /** Seed-transfer pairing suspension (stopgap); absent ⇒ suspended. See `refuseIfPairingSuspended`. */
  pairingSuspended?: boolean;
}

// --- Table creation ---

export function createPairingTables(db: { exec(sql: string): void }): void {
  db.exec(`
      CREATE TABLE IF NOT EXISTS pairing_sessions (
        pairing_id TEXT PRIMARY KEY,
        motebit_id TEXT NOT NULL,
        initiator_device_id TEXT NOT NULL,
        pairing_code TEXT NOT NULL UNIQUE,
        status TEXT NOT NULL DEFAULT 'pending',
        claiming_device_name TEXT,
        claiming_public_key TEXT,
        claiming_x25519_pubkey TEXT,
        approved_device_id TEXT,
        approved_device_token TEXT,
        key_transfer_payload TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pairing_code ON pairing_sessions (pairing_code);
  `);
}

// --- Route registration ---

export function registerPairingRoutes(deps: PairingDeps): void {
  const {
    db,
    app,
    apiToken,
    identityManager,
    parseTokenPayloadUnsafe,
    verifySignedTokenForDevice,
    isTokenBlacklisted,
    isAgentRevoked,
  } = deps;

  // --- Pairing: helper to verify device auth and extract motebitId ---
  async function verifyPairingAuth(
    authHeader: string | undefined,
    // The class of key the route demands (key-class.ts): approving a new
    // device into the identity is an identity act — only the holder's key
    // may do it; the other pairing routes take a device token.
    keyClass: KeyClass,
    path: string,
  ): Promise<{ motebitId: string; deviceId: string } | null> {
    if (authHeader == null || !authHeader.startsWith("Bearer ")) return null;
    const token = authHeader.slice(7);

    // Master token bypass
    if (secretEquals(token, apiToken)) return null; // master token can't initiate pairing (no motebitId context)

    if (!token.includes(".")) return null; // must be a signed token

    const claims = parseTokenPayloadUnsafe(token);
    if (!claims || !claims.mid || !claims.did) return null;

    let refusal: string | undefined;
    const verified = await verifySignedTokenForDevice(
      token,
      claims.mid,
      identityManager,
      "device:auth",
      keyClass,
      isTokenBlacklisted,
      isAgentRevoked,
      undefined,
      (reason) => {
        refusal = reason;
      },
    );
    if (!verified) {
      if (refusal !== undefined && isIdentityClassRefusal(refusal)) {
        logger.warn("auth.pairing_token_rejected", { reason: refusal, mid: claims.mid, path });
        deps.recordAuthEvent?.({
          kind: "device_token_rejected",
          method: "POST",
          path,
          motebitId: claims.mid,
          audience: "device:auth",
          reason: refusal,
          correlationId: null,
        });
        throw identityClassError(refusal);
      }
      return null;
    }

    return { motebitId: claims.mid, deviceId: claims.did };
  }

  // --- Pairing: initiate (Device A, authenticated) ---
  /** @internal */
  app.post("/pairing/initiate", async (c) => {
    refuseIfPairingSuspended(deps);
    const device = await verifyPairingAuth(c.req.header("authorization"), "device", c.req.path);
    if (!device) {
      throw new HTTPException(401, { message: "Signed device token required for pairing" });
    }

    const pairingId = crypto.randomUUID();
    const pairingCode = generatePairingCode();
    const now = Date.now();
    const expiresAt = now + PAIRING_TTL_MS;

    db.prepare(
      `
      INSERT INTO pairing_sessions (pairing_id, motebit_id, initiator_device_id, pairing_code, status, created_at, expires_at)
      VALUES (?, ?, ?, ?, 'pending', ?, ?)
    `,
    ).run(pairingId, device.motebitId, device.deviceId, pairingCode, now, expiresAt);

    return c.json({ pairing_id: pairingId, pairing_code: pairingCode, expires_at: expiresAt }, 201);
  });

  // --- Pairing: claim (Device B, no auth) ---
  /** @internal */
  app.post("/pairing/claim", async (c) => {
    const body = await c.req.json<{
      pairing_code: string;
      device_name: string;
      public_key: string;
      x25519_pubkey?: string;
    }>();
    const { pairing_code, device_name, public_key, x25519_pubkey } = body;

    if (!pairing_code || typeof pairing_code !== "string" || !/^[A-Z2-9]{6}$/.test(pairing_code)) {
      throw new HTTPException(400, { message: "Invalid pairing code format" });
    }
    if (!device_name || typeof device_name !== "string") {
      throw new HTTPException(400, { message: "Missing device_name" });
    }
    if (!public_key || typeof public_key !== "string" || !isCanonicalKey(public_key)) {
      // A NEW device key: canonical only (DA1/DB4).
      throw new HTTPException(400, {
        message: "Invalid public_key — must be 64-char LOWERCASE hex string",
      });
    }
    if (
      x25519_pubkey != null &&
      (typeof x25519_pubkey !== "string" || !/^[0-9a-f]{64}$/i.test(x25519_pubkey))
    ) {
      throw new HTTPException(400, {
        message: "Invalid x25519_pubkey — must be 64-char hex string",
      });
    }

    const session = db
      .prepare(
        `
      SELECT * FROM pairing_sessions WHERE pairing_code = ?
    `,
      )
      .get(pairing_code) as Record<string, unknown> | undefined;

    if (!session) {
      throw new HTTPException(404, { message: "Invalid pairing code" });
    }
    if ((session.expires_at as number) < Date.now()) {
      throw new HTTPException(410, { message: "Pairing code expired" });
    }
    if ((session.status as string) !== "pending") {
      throw new HTTPException(409, { message: "Pairing code already used" });
    }

    db.prepare(
      `
      UPDATE pairing_sessions SET status = 'claimed', claiming_device_name = ?, claiming_public_key = ?, claiming_x25519_pubkey = ? WHERE pairing_id = ?
    `,
    ).run(device_name, public_key, x25519_pubkey ?? null, session.pairing_id);

    return c.json({ pairing_id: session.pairing_id, motebit_id: session.motebit_id });
  });

  // --- Pairing: get session (Device A, authenticated) ---
  /** @internal */
  app.get("/pairing/:pairingId", async (c) => {
    const device = await verifyPairingAuth(c.req.header("authorization"), "device", c.req.path);
    if (!device) {
      throw new HTTPException(401, { message: "Signed device token required" });
    }

    const pairingId = c.req.param("pairingId");
    const session = db
      .prepare(
        `
      SELECT * FROM pairing_sessions WHERE pairing_id = ?
    `,
      )
      .get(pairingId) as Record<string, unknown> | undefined;

    if (!session) {
      throw new HTTPException(404, { message: "Pairing session not found" });
    }
    if ((session.motebit_id as string) !== device.motebitId) {
      throw new HTTPException(403, { message: "Not authorized for this pairing session" });
    }

    const result: Record<string, unknown> = {
      pairing_id: session.pairing_id,
      motebit_id: session.motebit_id,
      status: session.status,
      pairing_code: session.pairing_code,
      claiming_device_name: session.claiming_device_name,
      claiming_public_key: session.claiming_public_key,
      created_at: session.created_at,
      expires_at: session.expires_at,
    };
    if (session.claiming_x25519_pubkey != null) {
      result.claiming_x25519_pubkey = session.claiming_x25519_pubkey;
    }
    return c.json(result);
  });

  // --- Pairing: approve (Device A, authenticated) ---
  /** @internal */
  app.post("/pairing/:pairingId/approve", async (c) => {
    refuseIfPairingSuspended(deps);
    const device = await verifyPairingAuth(c.req.header("authorization"), "identity", c.req.path);
    if (!device) {
      throw new HTTPException(401, { message: "Signed device token required" });
    }

    const pairingId = c.req.param("pairingId");
    const session = db
      .prepare(
        `
      SELECT * FROM pairing_sessions WHERE pairing_id = ?
    `,
      )
      .get(pairingId) as Record<string, unknown> | undefined;

    if (!session) {
      throw new HTTPException(404, { message: "Pairing session not found" });
    }
    if ((session.motebit_id as string) !== device.motebitId) {
      throw new HTTPException(403, { message: "Not authorized for this pairing session" });
    }
    if ((session.status as string) !== "claimed") {
      throw new HTTPException(409, {
        message: `Cannot approve — status is '${String(session.status)}'`,
      });
    }
    if (isExpired(session, Date.now())) {
      throw new HTTPException(410, { message: "Pairing session expired" });
    }
    // Approval writes a new device row under the session's identity
    // (#814): an id already held past the bound gains no new device. The
    // device id itself is minted here, never the caller's.
    const overlong = refuseInvalidIds({ motebitId: session.motebit_id });
    if (overlong) {
      throw new HTTPException(400, { message: overlong.error });
    }

    // Accept optional key_transfer payload from Device A (encrypted identity seed)
    let keyTransferJson: string | null = null;
    const contentType = c.req.header("content-type") ?? "";
    if (contentType.includes("application/json")) {
      try {
        const body = await c.req.json<{ key_transfer?: Record<string, string> }>();
        if (body.key_transfer) {
          const kt = body.key_transfer;
          // Validate structure — relay stores it opaque but checks shape
          if (
            typeof kt.x25519_pubkey === "string" &&
            typeof kt.encrypted_seed === "string" &&
            typeof kt.nonce === "string" &&
            typeof kt.tag === "string" &&
            typeof kt.identity_pubkey_check === "string" &&
            // The key update-key will later write onto the device row: canonical
            // or exactly a key already on file (DB4). Unvalidated, it was
            // written verbatim.
            admitKey(db, session.motebit_id as string, kt.identity_pubkey_check)
          ) {
            keyTransferJson = JSON.stringify(kt);
          }
        }
      } catch {
        // No JSON body or malformed — proceed without key transfer
      }
    }

    // Register the claiming device under the same motebit identity
    const registeredDevice = await identityManager.registerDevice(
      session.motebit_id as string,
      (session.claiming_device_name as string) || "Paired Device",
      session.claiming_public_key as string,
    );

    db.prepare(
      `
      UPDATE pairing_sessions SET status = 'approved', approved_device_id = ?, key_transfer_payload = ?, expires_at = ? WHERE pairing_id = ?
    `,
    ).run(registeredDevice.device_id, keyTransferJson, Date.now() + PAIRING_TTL_MS, pairingId);

    return c.json({
      device_id: registeredDevice.device_id,
      motebit_id: session.motebit_id,
    });
  });

  // --- Pairing: deny (Device A, authenticated) ---
  /** @internal */
  app.post("/pairing/:pairingId/deny", async (c) => {
    const device = await verifyPairingAuth(c.req.header("authorization"), "device", c.req.path);
    if (!device) {
      throw new HTTPException(401, { message: "Signed device token required" });
    }

    const pairingId = c.req.param("pairingId");
    const session = db
      .prepare(
        `
      SELECT * FROM pairing_sessions WHERE pairing_id = ?
    `,
      )
      .get(pairingId) as Record<string, unknown> | undefined;

    if (!session) {
      throw new HTTPException(404, { message: "Pairing session not found" });
    }
    if ((session.motebit_id as string) !== device.motebitId) {
      throw new HTTPException(403, { message: "Not authorized for this pairing session" });
    }

    db.prepare(
      `
      UPDATE pairing_sessions SET status = 'denied', key_transfer_payload = ${CLEARED_KEY_TRANSFER} WHERE pairing_id = ?
    `,
    ).run(pairingId);

    return c.json({ status: "denied" });
  });

  // --- Pairing: status (Device B polls, no auth) ---
  /** @internal */
  app.get("/pairing/:pairingId/status", (c) => {
    const pairingId = c.req.param("pairingId");
    const session = db
      .prepare(
        `
      SELECT status, motebit_id, approved_device_id, key_transfer_payload, expires_at FROM pairing_sessions WHERE pairing_id = ?
    `,
      )
      .get(pairingId) as Record<string, unknown> | undefined;

    if (!session) {
      throw new HTTPException(404, { message: "Pairing session not found" });
    }
    // An expired session answers nothing — above all not the encrypted seed,
    // whatever the sweep has or has not cleared yet.
    if (isExpired(session, Date.now())) {
      throw new HTTPException(410, { message: "Pairing session expired" });
    }

    const result: Record<string, unknown> = { status: session.status };
    if ((session.status as string) === "approved") {
      result.motebit_id = session.motebit_id;
      result.device_id = session.approved_device_id;
      // Include key_transfer payload if present (encrypted identity seed from Device A)
      if (session.key_transfer_payload != null) {
        try {
          const kt = JSON.parse(session.key_transfer_payload as string) as Record<string, unknown>;
          // A cleared payload keeps only the public check: no transfer.
          if (isLiveTransfer(kt)) result.key_transfer = kt;
        } catch {
          // Malformed — skip
        }
      }
    }

    return c.json(result);
  });

  // --- Pairing: update device key after identity key transfer (Device B, no auth) ---
  /** @internal */
  app.post("/pairing/:pairingId/update-key", async (c) => {
    const pairingId = c.req.param("pairingId");
    const body = await c.req.json<{ public_key: string }>();

    if (
      !body.public_key ||
      typeof body.public_key !== "string" ||
      !/^[0-9a-f]{64}$/i.test(body.public_key)
    ) {
      // Shape only here; the key must also equal the approval's
      // identity_pubkey_check EXACTLY (below), which approve admitted (DB4).
      throw new HTTPException(400, { message: "Invalid public_key — must be 64-char hex string" });
    }

    const session = db
      .prepare(
        `
      SELECT pairing_id, status, approved_device_id, motebit_id, key_transfer_payload, expires_at FROM pairing_sessions WHERE pairing_id = ?
    `,
      )
      .get(pairingId) as Record<string, unknown> | undefined;

    if (!session) {
      throw new HTTPException(404, { message: "Pairing session not found" });
    }
    if (isExpired(session, Date.now())) {
      throw new HTTPException(410, { message: "Pairing session expired" });
    }
    if ((session.status as string) !== "approved") {
      throw new HTTPException(409, { message: "Pairing session not approved" });
    }
    if (session.approved_device_id == null) {
      throw new HTTPException(409, { message: "No approved device" });
    }

    // Update the device's public key in the identity store
    const deviceId = session.approved_device_id as string;
    const device = await identityManager.getDevice(deviceId);
    if (!device) {
      throw new HTTPException(404, { message: "Approved device not found in identity store" });
    }

    // This route takes no bearer — it is reached by whoever completed the
    // pairing — so what it may WRITE is the whole of its safety. A device
    // row's `public_key` is what an owner token is verified against, so
    // writing an arbitrary key here mints that identity's tokens.
    //
    // The transfer's own meaning bounds it: device B receives the
    // identity's SEED, so the only key it can honestly present is one this
    // identity already holds. Checked against the rows in the same tick as
    // the write.
    // The key the approving device SAID it was transferring, captured at
    // approve time. That is the exact key device B must end up holding,
    // and — unlike the live rows — nothing that happens between approve
    // and here can invalidate it. Every client writes the transferred seed
    // to its keyring BEFORE calling this, so a refusal that depends on
    // rows the relay may have since dropped would strand the device
    // holding a seed whose key the relay no longer recognises.
    // This route COMPLETES an approved key transfer, so the only key it
    // may write is the one that transfer was approved to carry — captured
    // at approve time and matched exactly, because the spelling is what
    // every later comparison uses. Where no transfer was approved there is
    // nothing to complete, and the route writes nothing: falling back to
    // "any key this identity holds" would let whoever has the pairing id
    // put the APPROVING device's key onto the approved device's row, so
    // that device holds a private key the relay no longer recognises —
    // a bearer-less lockout of a just-paired device.
    //
    // Bounded to one predetermined key, the pairing id stops being a
    // standing credential without a single-use flag: re-presenting it
    // writes the same key again. That matters — a single-use flag would
    // have to live in `status`, whose published values the clients switch
    // on, and it would turn a retry after a lost response into a refusal.
    const motebitId = session.motebit_id as string;
    let transferred: string | null = null;
    if (session.key_transfer_payload != null) {
      try {
        const kt = JSON.parse(session.key_transfer_payload as string) as Record<string, unknown>;
        // A cleared payload (public check only) completes nothing.
        if (isLiveTransfer(kt) && typeof kt.identity_pubkey_check === "string") {
          transferred = kt.identity_pubkey_check;
        }
      } catch {
        /* a payload this relay cannot read approves nothing */
      }
    }
    if (transferred == null || transferred !== body.public_key) {
      logger.warn("pairing.update_key.refused", {
        pairingId,
        motebitId,
        reason: transferred == null ? "no_key_transfer_approved" : "not_the_approved_key",
      });
      throw new HTTPException(403, {
        message:
          transferred == null
            ? "update-key completes a key transfer, and this session approved none"
            : "update-key writes only the key this transfer was approved to carry",
      });
    }

    await identityManager.updateDevicePublicKey(deviceId, body.public_key);

    // The key the row held until now (the claiming key) no longer admits a
    // socket for THIS device; close the ones it already admitted here, so the
    // device reconnects under the key it now holds. Resolved per (device,
    // key): another device row holding the same claiming key still admits
    // its sockets and keeps them (#776 B4). A re-presentation writes the same
    // key again and closes nothing.
    deps.reconcileKeyConnections(motebitId);

    return c.json({ ok: true });
  });
}
