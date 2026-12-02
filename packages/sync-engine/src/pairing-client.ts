/**
 * PairingClient — HTTP client for the relay-mediated cross-device pairing protocol.
 *
 * Two roles:
 * - Device A (existing): initiate → show code → poll → approve/deny
 * - Device B (new): claim with code → poll status → complete pairing
 */
import { sanitizeRelayText } from "./relay-text.js";

/**
 * STOPGAP (2026-11-30, until authenticated pairing ships): seed-transfer
 * pairing is SUSPENDED in this client.
 *
 * Approving a pairing encrypts the identity SEED to an X25519 key the relay
 * supplies (`claiming_x25519_pubkey` on the session). Nothing checks that key
 * out of band, so a compromised relay can put its own key there and decrypt
 * the seed. A relay-side refusal is no boundary against that relay, so the
 * refusal lives here, in the one client every surface (web, desktop, mobile)
 * pairs through:
 *
 *  - `initiate` and `approve` throw {@link PairingSuspendedError} before any
 *    request is sent, so no key transfer leaves the device;
 *  - `getSession` drops `claiming_x25519_pubkey` from what the relay returns,
 *    so a surface's approve flow (which builds a key transfer only when that
 *    key is present) never builds the ciphertext at all.
 *
 * Device B's side (claim, poll, update-key, the succession read) and deny are
 * unchanged: none of them sends the seed.
 *
 * RE-ENABLE CONDITION: an authenticated pairing design (the claiming key bound
 * out of band, so the relay cannot substitute it) has merged and passed a cold
 * adversarial review. Flip this to `true` in that PR and revert this stopgap's
 * test edits (titles prefixed `[pairing suspended]`). Typed `boolean` so the
 * guarded code stays type-checked and lint sees no constant condition.
 */
export const SEED_TRANSFER_PAIRING_ENABLED: boolean = false;

/** The stable code a suspended-pairing refusal carries. */
export const PAIRING_SUSPENDED = "PAIRING_SUSPENDED";

/** What the owner is told, on every surface that shows the error. */
export const PAIRING_SUSPENDED_MESSAGE =
  "Device pairing is suspended: it sends this identity's key through the relay in a way a compromised relay could intercept. " +
  "To bring up a new device, restore your identity there from your recovery seed in the CLI, desktop, or mobile app (not the web app). " +
  "Restoring the identity does not restore memories or responsibilities.";

/** Thrown by `initiate` and `approve` while pairing is suspended; nothing was sent. */
export class PairingSuspendedError extends Error {
  readonly code = PAIRING_SUSPENDED;
  constructor() {
    super(PAIRING_SUSPENDED_MESSAGE);
    this.name = "PairingSuspendedError";
  }
}

export interface PairingClientConfig {
  relayUrl: string;
}

export interface PairingSession {
  pairing_id: string;
  motebit_id: string;
  status: "pending" | "claimed" | "approved" | "denied";
  pairing_code: string;
  claiming_device_name?: string;
  claiming_public_key?: string;
  /** Device B's ephemeral X25519 public key for key transfer (64-char hex). */
  claiming_x25519_pubkey?: string;
  created_at: number;
  expires_at: number;
}

export interface PairingStatus {
  status: "pending" | "claimed" | "approved" | "denied";
  motebit_id?: string;
  device_id?: string;
  /** Encrypted identity key transfer payload — present when approved + key transfer available. */
  key_transfer?: import("@motebit/protocol").KeyTransferPayload;
}

export class PairingClient {
  private relayUrl: string;

  constructor(config: PairingClientConfig) {
    this.relayUrl = config.relayUrl.replace(/\/$/, "");
  }

  /**
   * Device A: initiate a pairing session. Returns a pairing code to display.
   * Suspended (`SEED_TRANSFER_PAIRING_ENABLED`): throws `PairingSuspendedError`
   * and sends nothing.
   */
  async initiate(
    authToken: string,
  ): Promise<{ pairingId: string; pairingCode: string; expiresAt: number }> {
    if (!SEED_TRANSFER_PAIRING_ENABLED) throw new PairingSuspendedError();
    const res = await fetch(`${this.relayUrl}/pairing/initiate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${authToken}`,
      },
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({ error: res.statusText }))) as { error?: string };
      throw new Error(sanitizeRelayText(err.error ?? `Pairing initiate failed: ${res.status}`));
    }
    const body = (await res.json()) as {
      pairing_id: string;
      pairing_code: string;
      expires_at: number;
    };
    return {
      pairingId: body.pairing_id,
      pairingCode: body.pairing_code,
      expiresAt: body.expires_at,
    };
  }

  /**
   * Device B: claim a pairing session using the code shown on Device A.
   * No auth required — Device B doesn't have credentials yet.
   */
  async claim(
    code: string,
    deviceName: string,
    publicKey: string,
    /** Ephemeral X25519 public key for identity key transfer (64-char hex). */
    x25519PublicKey?: string,
  ): Promise<{ pairingId: string; motebitId: string }> {
    const reqBody: Record<string, string> = {
      pairing_code: code,
      device_name: deviceName,
      public_key: publicKey,
    };
    if (x25519PublicKey) reqBody.x25519_pubkey = x25519PublicKey;
    const res = await fetch(`${this.relayUrl}/pairing/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reqBody),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({ error: res.statusText }))) as { error?: string };
      throw new Error(sanitizeRelayText(err.error ?? `Pairing claim failed: ${res.status}`));
    }
    const result = (await res.json()) as { pairing_id: string; motebit_id: string };
    return { pairingId: result.pairing_id, motebitId: result.motebit_id };
  }

  /**
   * Device A: get the current state of a pairing session.
   */
  async getSession(pairingId: string, authToken: string): Promise<PairingSession> {
    const res = await fetch(`${this.relayUrl}/pairing/${pairingId}`, {
      headers: { Authorization: `Bearer ${authToken}` },
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({ error: res.statusText }))) as { error?: string };
      throw new Error(
        sanitizeRelayText(err.error ?? `Failed to get pairing session: ${res.status}`),
      );
    }
    const data = (await res.json()) as Record<string, unknown>;
    // Suspended: the relay-supplied key a seed would be encrypted to is dropped.
    if (!SEED_TRANSFER_PAIRING_ENABLED) delete data.claiming_x25519_pubkey;
    return data as unknown as PairingSession;
  }

  /**
   * Device A: approve a claimed pairing session, registering Device B.
   * Suspended (`SEED_TRANSFER_PAIRING_ENABLED`): throws `PairingSuspendedError`
   * and sends nothing, with a key transfer or without one.
   */
  async approve(
    pairingId: string,
    authToken: string,
    /** Encrypted identity key transfer payload (Device A → Device B). */
    keyTransfer?: import("@motebit/protocol").KeyTransferPayload,
  ): Promise<{ deviceId: string; motebitId: string }> {
    if (!SEED_TRANSFER_PAIRING_ENABLED) throw new PairingSuspendedError();
    const headers: Record<string, string> = { Authorization: `Bearer ${authToken}` };
    let body: string | undefined;
    if (keyTransfer) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify({ key_transfer: keyTransfer });
    }
    const res = await fetch(`${this.relayUrl}/pairing/${pairingId}/approve`, {
      method: "POST",
      headers,
      body,
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({ error: res.statusText }))) as { error?: string };
      throw new Error(sanitizeRelayText(err.error ?? `Pairing approve failed: ${res.status}`));
    }
    const result = (await res.json()) as {
      device_id: string;
      motebit_id: string;
    };
    return { deviceId: result.device_id, motebitId: result.motebit_id };
  }

  /**
   * Device A: deny a claimed pairing session.
   */
  async deny(pairingId: string, authToken: string): Promise<void> {
    const res = await fetch(`${this.relayUrl}/pairing/${pairingId}/deny`, {
      method: "POST",
      headers: { Authorization: `Bearer ${authToken}` },
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({ error: res.statusText }))) as { error?: string };
      throw new Error(sanitizeRelayText(err.error ?? `Pairing deny failed: ${res.status}`));
    }
  }

  /**
   * Device B: poll for approval status. No auth required.
   */
  async pollStatus(pairingId: string): Promise<PairingStatus> {
    const res = await fetch(`${this.relayUrl}/pairing/${pairingId}/status`);
    if (!res.ok) {
      const err = (await res.json().catch(() => ({ error: res.statusText }))) as { error?: string };
      throw new Error(sanitizeRelayText(err.error ?? `Pairing status poll failed: ${res.status}`));
    }
    return res.json() as Promise<PairingStatus>;
  }

  /**
   * Device B: update device public key after identity key transfer.
   * Called after Device B decrypts the identity seed and derives the new Ed25519 public key.
   * The relay updates DeviceRegistration.public_key for the approved device.
   */
  async updateDeviceKey(pairingId: string, newPublicKey: string): Promise<void> {
    const res = await fetch(`${this.relayUrl}/pairing/${pairingId}/update-key`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ public_key: newPublicKey }),
    });
    if (!res.ok) {
      const err = (await res.json().catch(() => ({ error: res.statusText }))) as { error?: string };
      throw new Error(sanitizeRelayText(err.error ?? `Device key update failed: ${res.status}`));
    }
  }
  /**
   * Device B: fetch the identity's key-succession chain from the relay's public
   * succession route. The chain is self-verifying — the caller verifies it
   * (`verifyPairingIdentityBinding`); this method only transports it, so a
   * relay that withholds or forges it can only cause a refusal.
   */
  async getSuccessionChain(
    motebitId: string,
  ): Promise<import("@motebit/protocol").KeySuccessionRecord[]> {
    const res = await fetch(
      `${this.relayUrl}/api/v1/agents/${encodeURIComponent(motebitId)}/succession`,
    );
    if (!res.ok) {
      const err = (await res.json().catch(() => ({ error: res.statusText }))) as { error?: string };
      throw new Error(sanitizeRelayText(err.error ?? `Succession fetch failed: ${res.status}`));
    }
    const { chain } = (await res.json()) as { chain?: unknown };
    if (!Array.isArray(chain)) throw new Error("Succession response carries no chain");
    return chain as import("@motebit/protocol").KeySuccessionRecord[];
  }
}
