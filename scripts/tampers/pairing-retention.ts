/**
 * Tamper checks for the pairing key-transfer retention containment
 * (services/relay/src/pairing.ts "Key-transfer retention").
 *
 * Sites:
 *   - `GET /pairing/:id/status`, `POST /pairing/:id/approve`,
 *     `POST /pairing/:id/update-key`: refuse after `expires_at`.
 *   - `/approve` restarts the window (`expires_at = now + PAIRING_TTL_MS`).
 *   - `/deny` clears the payload.
 *   - `sweepExpiredKeyTransfers` (expired OR denied), wired into the
 *     task-cleanup loop in index.ts.
 *   - migration v62 clears the history.
 *   - "cleared" keeps only the public `identity_pubkey_check`, by allowlist
 *     (the census reads it), and a cleared payload is no transfer to
 *     `/status` or `/update-key`.
 *   - the sweep runs first in the task-cleanup tick, in its own guard.
 * Regression guards (over-containment): the honest flow still completes, the
 * sweep keeps a live payload, `GET /pairing/:id` never returns the payload.
 *
 * Each entry removes or bends one of these and must turn the named test red.
 *
 *   node scripts/tampers/pairing-retention.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const PKG = "@motebit/relay";
const TEST = "src/__tests__/pairing-retention.test.ts";
const PAIRING = "services/relay/src/pairing.ts";
const INDEX = "services/relay/src/index.ts";
const MIGRATIONS = "services/relay/src/migrations.ts";

const D = "pairing key-transfer retention";
const LOOP_D = "pairing key-transfer retention through the task-cleanup loop";
const RED = {
  status: `${D} status of an expired approved session refuses and returns no key_transfer`,
  approve: `${D} approve after the session window refuses and registers no device`,
  restart: `${D} approval restarts the window: a transfer approved late in the claim window is still served for its own window`,
  updateKey: `${D} update-key after the session window refuses and writes nothing`,
  deny: `${D} deny clears the stored key-transfer payload`,
  getSession: `${D} GET /pairing/:id never returns the key-transfer payload`,
  sweep: `${D} the sweep clears expired and denied payloads and keeps a live one`,
  migration: `${D} migration v62 clears historical expired, denied and finished payloads and keeps a live one`,
  honest: `${D} the honest flow still completes: claim → approve → status → decrypt → update-key`,
  loop: `${LOOP_D} a payload is cleared by the loop once its window ends`,
  isolation: `${LOOP_D} the sweep still runs when another step of the tick throws`,
  noStarve: `${LOOP_D} a throwing sweep does not starve the later steps of the tick`,
  census: `${D} the identity-authority census still sees a paired device's transferred key as legitimate_legacy after the sweep`,
  allowlist: `${D} the cleared row holds no key other than identity_pubkey_check, whatever the payload carried`,
  clearedNoTransfer: `${D} a cleared row is no transfer: status serves no key_transfer and update-key writes nothing`,
};

const EXPIRED_THROW = `    if (isExpired(session, Date.now())) {
      throw new HTTPException(410, { message: "Pairing session expired" });
    }
`;

const SWEEP_WHERE =
  "WHERE key_transfer_payload IS NOT NULL AND (expires_at < ? OR status = 'denied')\n         AND key_transfer_payload IS NOT (${CLEARED_KEY_TRANSFER})`,";

const CLEARED_THEN =
  "THEN json_object('identity_pubkey_check', json_extract(key_transfer_payload, '$.identity_pubkey_check'))";

const SWEEP_BLOCK = `    // Pairing key transfers: the encrypted identity seed of an expired or
    // denied session is cleared (pairing.ts, "Key-transfer retention").
    // First, and in its own guard: a throw from any later step of this tick
    // must not stop it, and a failure here must not starve them.
    try {
      sweepExpiredKeyTransfers(moteDb.db, now);
    } catch (err: unknown) {
      logger.warn("pairing.key_transfer_sweep_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
`;

const entry = (name: string, red: string, file: string, from: string, to: string): TamperEntry => ({
  name,
  edits: [{ file, from, to }],
  pkg: PKG,
  test: TEST,
  red,
});

const TAMPERS: TamperEntry[] = [
  entry(
    "drop the /status expiry refusal",
    RED.status,
    PAIRING,
    `    // An expired session answers nothing — above all not the encrypted seed,
    // whatever the sweep has or has not cleared yet.
${EXPIRED_THROW}`,
    "",
  ),
  entry(
    "drop the /approve expiry refusal",
    RED.approve,
    PAIRING,
    `        message: \`Cannot approve — status is '\${String(session.status)}'\`,
      });
    }
${EXPIRED_THROW}`,
    `        message: \`Cannot approve — status is '\${String(session.status)}'\`,
      });
    }
`,
  ),
  entry(
    "/approve keeps the initiation window instead of restarting it",
    RED.restart,
    PAIRING,
    "Date.now() + PAIRING_TTL_MS, pairingId);",
    "session.expires_at, pairingId);",
  ),
  entry(
    "drop the /update-key expiry refusal",
    RED.updateKey,
    PAIRING,
    `      throw new HTTPException(404, { message: "Pairing session not found" });
    }
${EXPIRED_THROW}    if ((session.status as string) !== "approved") {`,
    `      throw new HTTPException(404, { message: "Pairing session not found" });
    }
    if ((session.status as string) !== "approved") {`,
  ),
  entry(
    "/deny leaves the payload",
    RED.deny,
    PAIRING,
    "SET status = 'denied', key_transfer_payload = ${CLEARED_KEY_TRANSFER} WHERE pairing_id = ?",
    "SET status = 'denied' WHERE pairing_id = ?",
  ),
  entry(
    "the sweep skips expired sessions",
    RED.sweep,
    PAIRING,
    SWEEP_WHERE,
    SWEEP_WHERE.replace("(expires_at < ? OR", "(? < 0 OR"),
  ),
  entry(
    "the sweep skips denied sessions",
    RED.sweep,
    PAIRING,
    SWEEP_WHERE,
    SWEEP_WHERE.replace("OR status = 'denied')", "OR 0)"),
  ),
  entry(
    "the task-cleanup loop never calls the sweep",
    RED.loop,
    INDEX,
    "      sweepExpiredKeyTransfers(moteDb.db, now);",
    "      void sweepExpiredKeyTransfers;",
  ),
  entry(
    "migration v62 clears nothing",
    RED.migration,
    MIGRATIONS,
    "         WHERE key_transfer_payload IS NOT NULL AND (expires_at < ? OR status = 'denied')`,\n      ).run(Date.now());",
    "         WHERE key_transfer_payload IS NOT NULL AND (expires_at < ? AND 0)`,\n      ).run(Date.now());",
  ),
  entry(
    "clearing nulls the whole payload (the census loses the public check)",
    RED.census,
    PAIRING,
    CLEARED_THEN,
    "THEN NULL",
  ),
  entry(
    "clearing keeps encrypted_seed",
    RED.allowlist,
    PAIRING,
    CLEARED_THEN,
    "THEN json_object('identity_pubkey_check', json_extract(key_transfer_payload, '$.identity_pubkey_check'), 'encrypted_seed', json_extract(key_transfer_payload, '$.encrypted_seed'))",
  ),
  entry(
    "/status serves a cleared payload as a transfer",
    RED.clearedNoTransfer,
    PAIRING,
    "if (isLiveTransfer(kt)) result.key_transfer = kt;",
    "result.key_transfer = kt;",
  ),
  entry(
    "/update-key completes a cleared payload",
    RED.clearedNoTransfer,
    PAIRING,
    'if (isLiveTransfer(kt) && typeof kt.identity_pubkey_check === "string") {',
    'if (typeof kt.identity_pubkey_check === "string") {',
  ),
  {
    name: "the sweep runs after the auth-event sweep, unguarded (a throw there stops it)",
    edits: [
      { file: INDEX, from: SWEEP_BLOCK, to: "" },
      {
        file: INDEX,
        from: "    authEvents.sweep(now);\n",
        to: "    authEvents.sweep(now);\n    sweepExpiredKeyTransfers(moteDb.db, now);\n",
      },
    ],
    pkg: PKG,
    test: TEST,
    red: RED.isolation,
  },
  {
    name: "the sweep runs after the task-lifecycle sweep, unguarded (a throw there stops it)",
    edits: [
      { file: INDEX, from: SWEEP_BLOCK, to: "" },
      {
        file: INDEX,
        from: "    sweepTaskLifecycle(now);\n    // Auth-event record",
        to: "    sweepTaskLifecycle(now);\n    sweepExpiredKeyTransfers(moteDb.db, now);\n    // Auth-event record",
      },
    ],
    pkg: PKG,
    test: TEST,
    red: RED.isolation,
  },
  entry(
    "the sweep's own try/catch removed (its throw stops the rest of the tick)",
    RED.noStarve,
    INDEX,
    SWEEP_BLOCK,
    "    sweepExpiredKeyTransfers(moteDb.db, now);\n",
  ),
  // --- regression guards: over-containment must be caught too ---
  entry(
    "over-reach: approval closes the window at once (honest flow breaks)",
    RED.honest,
    PAIRING,
    "Date.now() + PAIRING_TTL_MS, pairingId);",
    "Date.now() - 1, pairingId);",
  ),
  entry(
    "over-reach: the sweep clears every payload, live ones included",
    RED.sweep,
    PAIRING,
    SWEEP_WHERE,
    SWEEP_WHERE.replace("(expires_at < ? OR", "(? > 0 OR"),
  ),
  entry(
    "leak: GET /pairing/:id returns the payload",
    RED.getSession,
    PAIRING,
    `      result.claiming_x25519_pubkey = session.claiming_x25519_pubkey;
    }
    return c.json(result);`,
    `      result.claiming_x25519_pubkey = session.claiming_x25519_pubkey;
    }
    result.key_transfer_payload = session.key_transfer_payload;
    return c.json(result);`,
  ),
];

void runTampers(TAMPERS, { root: ROOT });
