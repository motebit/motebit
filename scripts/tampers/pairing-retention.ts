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
};

const EXPIRED_THROW = `    if (isExpired(session, Date.now())) {
      throw new HTTPException(410, { message: "Pairing session expired" });
    }
`;

const SWEEP_WHERE =
  "WHERE key_transfer_payload IS NOT NULL AND (expires_at < ? OR status = 'denied')`,\n    )\n    .run(now).changes;";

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
    "SET status = 'denied', key_transfer_payload = NULL WHERE pairing_id = ?",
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
