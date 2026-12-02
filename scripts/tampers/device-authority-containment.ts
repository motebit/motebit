/**
 * Tamper checks for device-authority containment, increment 1 (design
 * device-authority-containment-2026-11-30 rev 4.2, §6: 19 tampers; #20 for federated discovery,
 * a sibling reader found while building; #21–26 for the rules the first cold
 * review's tampers left green; #27–28 for the delta review; #29–30 for the final review).
 *
 * Sites:
 *   - the verifier's key class (services/relay/src/auth.ts) and the route
 *     table it is given (services/relay/src/key-class.ts), forwarded by the
 *     index.ts wrapper;
 *   - priced `task:submit` (tasks.ts): the identity key, before x402 settle;
 *   - the P2P payer (p2p-payer.ts): derive(holder) only;
 *   - the register door's A-fields and their class (agents.ts);
 *   - the three settlement-destination readers (sweep.ts, tasks.ts P2P
 *     admission, agents.ts payer binding);
 *   - bootstrap E-sov (agents.ts), the pairing-provenance relaxation and the
 *     E-op allowance (identity-keys.ts).
 *
 *   node scripts/tampers/device-authority-containment.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const AUTH = "services/relay/src/auth.ts";
const KEY_CLASS = "services/relay/src/key-class.ts";
const INDEX = "services/relay/src/index.ts";
const TASKS = "services/relay/src/tasks.ts";
const PAYER = "services/relay/src/p2p-payer.ts";
const AGENTS = "services/relay/src/agents.ts";
const SWEEP = "services/relay/src/sweep.ts";
const KEYS = "services/relay/src/identity-keys.ts";
const DISCOVERY = "services/relay/src/discovery.ts";
const FED_CALLBACKS = "services/relay/src/federation-callbacks.ts";
const CENSUS = "services/relay/src/identity-authority-census.ts";
const VERIFIER = "services/relay/src/p2p-verifier.ts";
const TASK_ROUTING = "services/relay/src/task-routing.ts";
const R2_TEST = "src/__tests__/device-authority-containment-r2.test.ts";
const R2 = "device-authority containment r2:";

const TEST = "src/__tests__/device-authority-containment.test.ts";
const X402_TEST = "src/__tests__/device-authority-x402.test.ts";

const TABLE = "device-authority containment: the route table";
const HOLDER = "device-authority containment: the holder comparison";
const PRICED = "device-authority containment: priced submission";
const REGISTER = "device-authority containment: register A-fields";
const DEST = "device-authority containment: destinations";
const ESTABLISH = "device-authority containment: establishing a holder";

const RED = {
  idRoutes: `${TABLE} a device-row token is refused on every ID route`,
  table: `${TABLE} classes exactly the §1 routes as ID, SIG and DEV`,
  noHolder: `${TABLE} no holder: every ID route answers no_identity_key_on_file`,
  unresolved: `${TABLE} an unresolved (method, path) demands the identity key`,
  x402: "device-authority containment: the x402 carve-out a device-row token's x402-paid submission makes zero settles and no allocation row",
  payer: `${PRICED} the P2P payer is derive(holder) only — never the device key a token verified under`,
  operatorPayer: `${PRICED} the operator's payer is the submitter's holder, not every key the relay holds for it`,
  register: `${REGISTER} a device-class register writes NULL to every A-field, and settlement_modes survives a re-register`,
  registerEsov: `${REGISTER} a register that runs E-sov writes its first guardian (class = bearerKeyAtRequest vs the holder after the write)`,
  sweep: `${DEST} the sweep skips an unprovenanced, non-derived address`,
  admission: `${DEST} local P2P admission refuses a proof paid to a device-written settlement_address`,
  binding: `${DEST} the payer binding serves {} for an unbound address and the address for a bound one`,
  discovery: `${DEST} federated discovery serves a peer no device-written settlement_address`,
  executor: `${R2} the executor relay's admission a device-written settlement_address is not admitted as the worker's; the honest proof to derive(holder) is`,
  unsetPriced: `${R2} an unset key class without the operator mark is refused a priced submission on a relay with no master token configured is refused before any task`,
  unsetHandler: `${R2} an unset key class without the operator mark is refused the ID handlers' check refuses an unset class with no operator mark, and passes only the operator or the identity class`,
  exactKey: `${R2} the E-op allowance and pairing provenance the E-op allowance records only the exact listed key — a registration naming another key M is refused`,
  pairKey: `${R2} the E-op allowance and pairing provenance pairing provenance requires the row's key to be the key the pairing carried — a rewritten paired row blocks E-sov`,
  q7Unset: `${R2} census Q7 an unset first-party list fails the gate — it never passes vacuously`,
  verifier: `${R2} the p2p verifier's registry fallback a payment to a device-written registry address is never marked as paying the worker`,
  transferKey: `${R2} pairing provenance by the transferred key a paired row holding the key the transfer named (not the claiming key) has provenance — E-sov records K`,
  transferOther: `${R2} pairing provenance refuses a transfer naming another key a paired row whose key is neither the claiming key nor the key the transfer named has no provenance — E-sov does not record K`,
  registryDiscover: `${R2} registry discovery serves only an honoured settlement address GET /api/v1/agents/discover serves a device-written settlement_address as null, and a holder-written one as is`,
  chain: `${ESTABLISH} E-sov does not record K when a chain exists`,
  unpaired: `${ESTABLISH} E-sov does not record K when any D≠K row is unpaired`,
  eopEquals: `${ESTABLISH} the E-op allowance records only for a listed, non-sovereign id whose device keys all equal the listed key`,
  eopSovereign: `${ESTABLISH} the E-op allowance refuses a sovereign-shaped id even when listed`,
  bootstrap: `${ESTABLISH} a valid signed bootstrap fills the holder; a stale, bad or missing signature writes none and is not refused`,
  caseFold: `${HOLDER} an uppercase-spelled holder still matches its own lowercased token key`,
};

const CLASS_REFUSAL = '  if (keyClass === "identity" && achieved !== "identity") {';

const relay = (
  name: string,
  red: string,
  edits: TamperEntry["edits"],
  test: string = TEST,
): TamperEntry => ({ name, pkg: "@motebit/relay", test, red, only: true, edits });

const TAMPERS: TamperEntry[] = [
  // 1–19 in the design's numbering (§6).
  relay("1. ID falls back to the device row", RED.idRoutes, [
    { file: AUTH, from: CLASS_REFUSAL, to: "  if (false) {" },
  ]),
  relay("2. withdraw is classed DEV", RED.table, [
    { file: KEY_CLASS, from: '  "account:withdraw": "ID",', to: '  "account:withdraw": "DEV",' },
  ]),
  relay("3. a null holder passes", RED.noHolder, [
    {
      file: AUTH,
      from: CLASS_REFUSAL,
      to: '  if (keyClass === "identity" && holder !== null && achieved !== "identity") {',
    },
  ]),
  relay("4. unresolved routes are classed DEV", RED.unresolved, [
    {
      file: KEY_CLASS,
      from: '  if (row === undefined) return "identity";',
      to: '  if (row === undefined) return "device";',
    },
  ]),
  relay(
    "5. the priced check is moved after settle()",
    RED.x402,
    [
      {
        file: TASKS,
        from: "    if (grossMicro > 0) {\n      const keyClass",
        to: "    if (grossMicro < 0) {\n      const keyClass",
      },
      {
        file: TASKS,
        from: "          const settlement: X402Settlement = await x402Payment.settle(taskId);\n",
        to: '          const settlement: X402Settlement = await x402Payment.settle(taskId);\n          if (c.get(CALLER_KEY_CLASS) !== "identity") throw identityClassError(IDENTITY_KEY_REQUIRED);\n',
      },
    ],
    X402_TEST,
  ),
  relay("6. the payer check is unclassified", RED.payer, [
    {
      file: PAYER,
      from: "    if (caller.verifiedKey.toLowerCase() === holder.toLowerCase()) add(holder);",
      to: "    add(caller.verifiedKey);",
    },
  ]),
  relay("7. the operator payer uses keysHeldBy", RED.operatorPayer, [
    {
      file: PAYER,
      from: "  if (caller.operator) add(holder);",
      to: "  if (caller.operator) for (const k of keysHeldBy(db, caller.submitter!)) add(k);",
    },
    {
      file: PAYER,
      from: 'import { holderKeyOf } from "./identity-keys.js";',
      to: 'import { holderKeyOf, keysHeldBy } from "./identity-keys.js";',
    },
  ]),
  relay("8. register lets a DEV class write the A-fields", RED.register, [
    {
      file: AGENTS,
      from: "    const writesAFields = operatorRegister || registerIdentityClass;",
      to: "    const writesAFields = true || operatorRegister || registerIdentityClass;",
    },
  ]),
  relay("9. the sweep drops the provenance check", RED.sweep, [
    {
      file: SWEEP,
      from: "          if (\n            !settlementAddressHonoured(",
      to: "          if (\n            false &&\n            !settlementAddressHonoured(",
    },
  ]),
  relay("10. P2P admission drops the provenance check", RED.admission, [
    {
      file: TASKS,
      from: "          ? workerReg.settlement_address\n          : null;\n        const derivedOk",
      to: "          ? workerReg.settlement_address\n          : workerReg.settlement_address;\n        const derivedOk",
    },
  ]),
  relay("11. the payer binding drops the provenance check", RED.binding, [
    {
      file: AGENTS,
      from: "    const honoured = honouredSettlementAddress(moteDb.db, workerId);",
      to: '    const honoured = (moteDb.db.prepare("SELECT settlement_address FROM agent_registry WHERE motebit_id = ?").get(workerId) as { settlement_address: string | null } | undefined)?.settlement_address ?? null;',
    },
  ]),
  relay('12. the index.ts wrapper passes a literal "device"', RED.idRoutes, [
    {
      file: INDEX,
      from: "      keyClass,\n      blacklistCheck,",
      to: '      "device",\n      blacklistCheck,',
    },
  ]),
  relay("13. the relaxation drops the chain check", RED.chain, [
    {
      file: KEYS,
      from: "    if (chainHeadOf(db, id) !== null) return false;\n    const rows = db",
      to: "    const rows = db",
    },
  ]),
  relay('14. the E-op allowance drops the "every device key equals" check', RED.eopEquals, [
    {
      file: KEYS,
      from: "        if (k.toLowerCase() !== want) return false;\n",
      to: "",
    },
  ]),
  relay("15. the E-op allowance applies to a sovereign id", RED.eopSovereign, [
    {
      file: KEYS,
      from: "      if (listed === undefined || SOVEREIGN_ID_SHAPE(id)) return false;",
      to: "      if (listed === undefined) return false;",
    },
  ]),
  relay("16. bootstrap E-sov runs on a bad or stale signature", RED.bootstrap, [
    {
      file: AGENTS,
      from: "        verdict.valid &&\n",
      to: '        (verdict.valid || verdict.reason === "stale" || verdict.reason === "bad_signature") &&\n',
    },
  ]),
  relay("17. the register class is computed before E-sov", RED.registerEsov, [
    {
      file: AGENTS,
      from: '      achievedKeyClass(registerBearerKey, holderKeyOf(moteDb.db, motebitId)) === "identity";',
      to: '      achievedKeyClass(registerBearerKey, holderAtRequest) === "identity";',
    },
  ]),
  relay("18. unpaired row admitted: the pairing-provenance check is dropped", RED.unpaired, [
    {
      file: KEYS,
      from: "      if (!hasPairingProvenance(db, id, row.device_id, row.public_key)) return false;\n",
      to: "",
    },
  ]),
  relay("19. the holder comparison loses its case-folding", RED.caseFold, [
    {
      file: KEY_CLASS,
      from: "verifiedKey.toLowerCase() === holder.toLowerCase()",
      to: "verifiedKey.toLowerCase() === holder",
    },
  ]),

  // Found beyond the design's 19 (same class as 9–11): federated discovery is
  // a fourth reader that hands a settlement address to a payer.
  relay("20. federated discovery serves the raw settlement_address", RED.discovery, [
    {
      file: DISCOVERY,
      from: "      const servedAddress = honouredSettlementAddress(db, motebitId);",
      to: "      const servedAddress = localAgent.settlement_address;",
    },
  ]),

  // The first cold review's GREEN tampers, each now pinned by a test.
  relay(
    "21. the executor relay admits the raw settlement_address",
    RED.executor,
    [
      {
        file: FED_CALLBACKS,
        from: "    const honoured = honouredSettlementAddress(moteDb.db, workerId);",
        to: '    const honoured = (moteDb.db.prepare("SELECT settlement_address FROM agent_registry WHERE motebit_id = ?").get(workerId) as { settlement_address: string | null } | undefined)?.settlement_address ?? null;',
      },
    ],
    R2_TEST,
  ),
  relay(
    "22. priced submission: an unset class passes without the operator mark",
    RED.unsetPriced,
    [
      {
        file: TASKS,
        from: '      if (!(keyClass === "identity" || (keyClass == null && operator))) {',
        to: '      if (!(keyClass === "identity" || keyClass == null || operator)) {',
      },
    ],
    R2_TEST,
  ),
  relay(
    "23. ID handlers: an unset class passes without the operator mark",
    RED.unsetHandler,
    [
      {
        file: KEY_CLASS,
        from: "  if (c.get(CALLER_KEY_CLASS) == null && c.get(OPERATOR_PRESENTED) === true) return;",
        to: "  if (c.get(CALLER_KEY_CLASS) == null) return;",
      },
    ],
    R2_TEST,
  ),
  relay(
    "24. the E-op allowance records a key other than the listed one",
    RED.exactKey,
    [{ file: KEYS, from: "      if (input.publicKey !== listed) return false;\n", to: "" }],
    R2_TEST,
  ),
  relay(
    "25. pairing provenance drops the key equality",
    RED.pairKey,
    [
      {
        file: KEYS,
        from: "  const want = publicKey.toLowerCase();\n  for (const r of rows) {",
        to: "  if (rows.length > 0) return true;\n  const want = publicKey.toLowerCase();\n  for (const r of rows) {",
      },
    ],
    R2_TEST,
  ),
  relay(
    "26. census Q7 passes on an unset first-party list",
    RED.q7Unset,
    [
      {
        file: CENSUS,
        from: "      pass: firstParty.size > 0 && firstPartyHolderless.length === 0,",
        to: "      pass: firstPartyHolderless.length === 0,",
      },
    ],
    R2_TEST,
  ),
  // The delta review's findings.
  relay(
    "27. the p2p verifier's registry fallback reads a device-written address",
    RED.verifier,
    [
      {
        file: VERIFIER,
        from: "      ? row.settlement_address\n      : null,\n  };",
        to: "      ? row.settlement_address\n      : row.settlement_address,\n  };",
      },
    ],
    R2_TEST,
  ),
  relay(
    "28. pairing provenance drops the transferred-key equality",
    RED.transferKey,
    [
      {
        file: KEYS,
        from: '    if (typeof r.transferred === "string" && r.transferred.toLowerCase() === want) return true;\n',
        to: "",
      },
    ],
    R2_TEST,
  ),
  // The final review's findings.
  relay(
    "29. pairing provenance accepts any transferred string",
    RED.transferOther,
    [
      {
        file: KEYS,
        from: '    if (typeof r.transferred === "string" && r.transferred.toLowerCase() === want) return true;',
        to: '    if (typeof r.transferred === "string") return true;',
      },
    ],
    R2_TEST,
  ),
  relay(
    "30. registry discovery serves the raw settlement_address",
    RED.registryDiscover,
    [
      {
        file: TASK_ROUTING,
        from: "          ? (r.settlement_address as string)\n          : null,",
        to: "          ? (r.settlement_address as string)\n          : ((r.settlement_address as string | null) ?? null),",
      },
    ],
    R2_TEST,
  ),
];

await runTampers(TAMPERS, { root: ROOT });
