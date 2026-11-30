/**
 * Tamper checks for `absorbDelegationReceipts`
 * (packages/runtime/src/agent-task-handler.ts): a delegation receipt carried
 * back while serving a task earns trust only when it verifies under a key
 * this motebit already holds for the delegatee; the owner-record intake
 * (`requireVerifiable`) and the `trustCredited` skip are unchanged.
 *
 * Each entry removes one clause and must turn its test red:
 *
 *   - the served-path no-stored-key credit is restored (the defect) — red for
 *     a shape-checked receipt and for a validly self-signed one;
 *   - the stored-key branch stops crediting a valid signature;
 *   - the stored-key branch stops verifying (a forged receipt is credited);
 *   - the `trustCredited` skip is dropped (a pre-credited hire is credited twice);
 *   - `requireVerifiable` handling is flipped (the owner intake stops crediting);
 *   - the owner intake stops requiring its embedded-key verification.
 *
 *   node_modules/.bin/tsx scripts/tampers/served-task-receipt-trust.ts
 *   (plain `node` cannot resolve the runner's `.js` import specifier)
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SRC = "packages/runtime/src/agent-task-handler.ts";
const PKG = "@motebit/runtime";
const TEST = "src/__tests__/served-task-receipt-trust.test.ts";

const SERVED = "served task: a carried receipt with no stored key earns no trust";
const GUARDS = "served task: regression guards";
const OWNER = "owner-record intake (requireVerifiable) is unchanged";

function entry(name: string, from: string, to: string, red: string): TamperEntry {
  return { name, edits: [{ file: SRC, from, to }], pkg: PKG, test: TEST, red };
}

const RESTORE_FROM = "          // one admission boundary.\n        }\n";
const RESTORE_TO =
  "          // one admission boundary.\n          await deps.bumpTrustFromReceipt(dr, true);\n        }\n";

const TAMPERS: TamperEntry[] = [
  entry(
    "restore the unverified first-contact credit (shape-checked receipt)",
    RESTORE_FROM,
    RESTORE_TO,
    `${SERVED} a shape-checked receipt for an agent with no stored key credits nothing`,
  ),
  entry(
    "restore the unverified first-contact credit (self-signed receipt)",
    RESTORE_FROM,
    RESTORE_TO,
    `${SERVED} a validly self-signed receipt (embedded key) still credits nothing on the served path`,
  ),
  entry(
    "stored key: a valid signature is not credited",
    "          await deps.bumpTrustFromReceipt(dr, verified);\n",
    "          await deps.bumpTrustFromReceipt(dr, false);\n",
    `${GUARDS} stored key + valid signature is credited`,
  ),
  entry(
    "stored key: the signature is not verified",
    "          const verified = await verifyExecutionReceipt(dr, pubKey);\n",
    "          const verified = pubKey.length > 0;\n",
    `${GUARDS} stored key + bad signature is not credited`,
  ),
  entry(
    "the trustCredited skip is dropped",
    "        if (trustCredited) {\n",
    "        if (trustCredited === undefined) {\n",
    `${GUARDS} a receipt already credited where it was made (trustCredited) is skipped`,
  ),
  entry(
    "requireVerifiable handling is flipped",
    "        } else if (opts.requireVerifiable === true) {\n",
    "        } else if (opts.requireVerifiable !== true) {\n",
    `${OWNER} owner intake credits a receipt that verifies under its embedded key`,
  ),
  entry(
    "owner intake credits without its embedded-key verification",
    "          if (verified) await deps.bumpTrustFromReceipt(dr, true);\n",
    "          await deps.bumpTrustFromReceipt(dr, true);\n",
    `${OWNER} owner intake credits nothing for a shape-checked receipt`,
  ),
];

void runTampers(TAMPERS, { root: ROOT });
