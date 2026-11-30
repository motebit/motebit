/**
 * Tamper checks for the seed-transfer pairing STOPGAP (2026-11-30, until an
 * authenticated pairing design ships): `PairingClient`
 * (packages/sync-engine/src/pairing-client.ts), the one client web, desktop
 * and mobile pair through, refuses to initiate or approve and drops the
 * relay-supplied claiming X25519 key, so no surface builds or sends a key
 * transfer to a key the relay chose.
 *
 * Each entry re-opens one door and must turn its test red:
 *
 *   - the `initiate` refusal removed;
 *   - the `approve` refusal removed;
 *   - the `getSession` key drop removed (the surface flow builds ciphertext);
 *   - the switch flipped back on (main's behaviour);
 *
 * and each regression guard is held by an entry that over-reaches the
 * refusal into a door that sends no seed (Device B's poll and update-key,
 * Device A's deny), which must also turn red.
 *
 *   node_modules/.bin/tsx scripts/tampers/suspend-seed-transfer.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CLIENT = "packages/sync-engine/src/pairing-client.ts";
const PKG = "@motebit/sync-engine";
const TEST = "src/__tests__/pairing-client.test.ts";

const GUARD = "    if (!SEED_TRANSFER_PAIRING_ENABLED) throw new PairingSuspendedError();\n";
const FLOW =
  "PairingClient [pairing suspended] the shared surface approve flow against a relay that supplies its own key builds no ciphertext, sends no approve, and tells the owner to restore from the recovery seed on a native surface";

function entry(name: string, from: string, to: string, red: string): TamperEntry {
  return { name, edits: [{ file: CLIENT, from, to }], pkg: PKG, test: TEST, red };
}

const TAMPERS: TamperEntry[] = [
  entry(
    "initiate refusal removed",
    "  ): Promise<{ pairingId: string; pairingCode: string; expiresAt: number }> {\n" + GUARD,
    "  ): Promise<{ pairingId: string; pairingCode: string; expiresAt: number }> {\n",
    "PairingClient initiate [pairing suspended] refuses with PAIRING_SUSPENDED and sends nothing, even when the relay would answer 201",
  ),
  entry(
    "approve refusal removed",
    "  ): Promise<{ deviceId: string; motebitId: string }> {\n" + GUARD,
    "  ): Promise<{ deviceId: string; motebitId: string }> {\n",
    "PairingClient approve [pairing suspended] refuses a fully built key transfer and sends nothing",
  ),
  entry(
    "getSession keeps the relay-supplied claiming key",
    "    if (!SEED_TRANSFER_PAIRING_ENABLED) delete data.claiming_x25519_pubkey;\n",
    "",
    FLOW,
  ),
  entry(
    "switch flipped back on (main's behaviour)",
    "export const SEED_TRANSFER_PAIRING_ENABLED: boolean = false;",
    "export const SEED_TRANSFER_PAIRING_ENABLED: boolean = true;",
    FLOW,
  ),
  // Regression guards: the refusal must not reach doors that send no seed.
  entry(
    "guard: refusal over-reaches into Device B's poll",
    "  async pollStatus(pairingId: string): Promise<PairingStatus> {\n",
    "  async pollStatus(pairingId: string): Promise<PairingStatus> {\n" + GUARD,
    "PairingClient pollStatus fetches status without auth",
  ),
  entry(
    "guard: refusal over-reaches into Device B's update-key",
    "  async updateDeviceKey(pairingId: string, newPublicKey: string): Promise<void> {\n",
    "  async updateDeviceKey(pairingId: string, newPublicKey: string): Promise<void> {\n" + GUARD,
    "PairingClient updateDeviceKey POSTs the new key to /pairing/:id/update-key",
  ),
  entry(
    "guard: refusal over-reaches into deny",
    "  async deny(pairingId: string, authToken: string): Promise<void> {\n",
    "  async deny(pairingId: string, authToken: string): Promise<void> {\n" + GUARD,
    "PairingClient deny sends POST to deny",
  ),
];

void runTampers(TAMPERS, { root: ROOT });
