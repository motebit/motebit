/**
 * #984 tamper checks — the indexed receipt-duplicate check on the sync push
 * doors (`services/relay/src/receipt-dedup.ts`, migration v64). Each entry
 * removes one piece of the design and must turn its named test red:
 *
 *   - the indexes: either one dropped from the migration, or the query's
 *     expression drifted from the index's (the plan tests);
 *   - identity scope: `motebit_id` dropped from the fast path or the fallback;
 *   - the expression's guards: `json_valid` (the boot migration throws on a
 *     malformed row) and `json_type = 'text'` (an object/array signature
 *     matches its JSON text — v1's false positive);
 *   - the fallback: removed (a ≥1000-deep row stops matching — v1's false
 *     negative), run after the fast path (a match hides a malformed row's
 *     throw — v2 finding 1), parsed lazily (same), or without its NUL clause
 *     (a raw-NUL row stops throwing);
 *   - the doors: the helper answering false (duplicates accepted), and the
 *     old whole-log scan put back (the store is asked for the log).
 *
 *   node scripts/tampers/984-receipt-dedup-index.ts
 *
 * Every entry is (file, text to revert, test expected red); the shared runner
 * applies each in an isolated copy of the tree.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const PKG = "@motebit/relay";
const TEST = "src/__tests__/receipt-dedup-984.test.ts";

const HELPER = "services/relay/src/receipt-dedup.ts";
const MIGRATIONS = "services/relay/src/migrations.ts";
const HTTP_DOOR = "services/relay/src/sync-routes.ts";
const WS_DOOR = "services/relay/src/websocket.ts";

const PARITY = "#984 hasStoredReceiptSignature — parity with the old full scan";
const PLAN = "#984 query plan — the helper's SQL uses the v64 indexes";
const MIGRATION = "#984 migration v64 — relay_receipt_signature_index";
const DOORS = "#984 push doors — duplicate behaviour kept, the whole log never read";

function entry(name: string, edits: TamperEntry["edits"], red: string): TamperEntry {
  return { name, edits, pkg: PKG, test: TEST, red };
}

const FAST_SCOPE = {
  file: HELPER,
  from: "SELECT 1 FROM events WHERE motebit_id = ? AND ${RECEIPT_SIG_EXPR} = ? LIMIT 1",
  to: "SELECT 1 FROM events WHERE ? IS NOT NULL AND ${RECEIPT_SIG_EXPR} = ? LIMIT 1",
};
const FALLBACK_SCOPE = {
  file: HELPER,
  from: "SELECT payload FROM events WHERE motebit_id = ? AND ${UNPARSED_PAYLOAD_PREDICATE}",
  to: "SELECT payload FROM events WHERE ? IS NOT NULL AND ${UNPARSED_PAYLOAD_PREDICATE}",
};
const NO_TYPE_GUARD = {
  file: HELPER,
  from: "(CASE WHEN json_valid(payload) AND json_type(payload, '$.receipt.signature') = 'text' THEN",
  to: "(CASE WHEN json_valid(payload) THEN",
};
const NO_FALLBACK = {
  file: HELPER,
  from: "const unparsed = db.prepare(FALLBACK_SQL).all(motebitId) as Array<{ payload: string }>;",
  to: "const unparsed = [] as Array<{ payload: string }>;",
};
const NO_NUL_CLAUSE = {
  file: HELPER,
  from: '"(NOT json_valid(payload) OR instr(payload, char(0)) > 0)"',
  to: '"(NOT json_valid(payload))"',
};
const ALWAYS_FALSE = {
  file: HELPER,
  from: "): boolean {\n  // 1. Fallback first",
  to: "): boolean {\n  if (signature.length >= 0) return false;\n  // 1. Fallback first",
};

const TAMPERS: TamperEntry[] = [
  // ── the indexes ──
  entry(
    "the receipt-signature index is dropped from the migration",
    [
      {
        file: MIGRATIONS,
        from: "for (const ddl of RECEIPT_DEDUP_INDEX_DDL) db.exec(ddl);",
        to: "for (const ddl of RECEIPT_DEDUP_INDEX_DDL.slice(1)) db.exec(ddl);",
      },
    ],
    `${PLAN} the fast path is one seek on the covering receipt-signature index`,
  ),
  entry(
    "the unparsed-payload index is dropped from the migration",
    [
      {
        file: MIGRATIONS,
        from: "for (const ddl of RECEIPT_DEDUP_INDEX_DDL) db.exec(ddl);",
        to: "for (const ddl of RECEIPT_DEDUP_INDEX_DDL.slice(0, 1)) db.exec(ddl);",
      },
    ],
    `${PLAN} the fallback reads the unparsed-payload index`,
  ),
  entry(
    "the query's expression drifts from the index's (query only)",
    [
      {
        file: HELPER,
        from: "AND ${RECEIPT_SIG_EXPR} = ? LIMIT 1",
        to: "AND json_extract(payload, '$.receipt.signature') = ? LIMIT 1",
      },
    ],
    `${PLAN} the fast path is one seek on the covering receipt-signature index`,
  ),

  // ── identity scope ──
  entry(
    "the fast path drops motebit_id",
    [FAST_SCOPE],
    `${PARITY} another identity's row with the same signature does not match`,
  ),
  entry(
    "the fallback drops motebit_id (deep row of another identity)",
    [FALLBACK_SCOPE],
    `${PARITY} a deep row whose signature another identity holds does not match`,
  ),
  entry(
    "the fallback drops motebit_id (malformed row of another identity)",
    [FALLBACK_SCOPE],
    `${PARITY} a malformed row in another identity does not throw`,
  ),

  // ── the expression's guards ──
  entry(
    "the json_valid guard is removed from the expression",
    [
      {
        file: HELPER,
        from: "(CASE WHEN json_valid(payload) AND json_type(",
        to: "(CASE WHEN json_type(",
      },
    ],
    `${MIGRATION} builds over a malformed row, an 1100-deep row and a raw-NUL row without throwing`,
  ),
  entry(
    "the json_type = 'text' guard is removed (object signature)",
    [NO_TYPE_GUARD],
    `${PARITY} an object signature does not match its JSON text`,
  ),
  entry(
    "the json_type = 'text' guard is removed (array signature)",
    [NO_TYPE_GUARD],
    `${PARITY} an array signature does not match its JSON text`,
  ),

  // ── the fallback ──
  entry(
    "the fallback is removed (1000 deep)",
    [NO_FALLBACK],
    `${PARITY} a valid payload nested 1000 deep still matches`,
  ),
  entry(
    "the fallback is removed (1100 deep)",
    [NO_FALLBACK],
    `${PARITY} a valid payload nested 1100 deep still matches`,
  ),
  entry(
    "the fast path runs before the fallback",
    [
      {
        file: HELPER,
        from: "  // 1. Fallback first",
        to: "  if (db.prepare(FAST_PATH_SQL).get(motebitId, signature) !== undefined) return true;\n  // 1. Fallback first",
      },
    ],
    `${PARITY} a malformed row and a matching row in the same identity throw`,
  ),
  entry(
    "the fallback parses lazily (a fallback match hides a later malformed row)",
    [
      {
        file: HELPER,
        from: "  const payloads = unparsed.map((row) => JSON.parse(row.payload) as Record<string, unknown>);\n  const fallbackMatch = payloads.some((payload) => {\n",
        to: "  const fallbackMatch = unparsed.some((row) => {\n    const payload = JSON.parse(row.payload) as Record<string, unknown>;\n",
      },
    ],
    `${PARITY} a matching deep row and a malformed row in the same identity throw`,
  ),
  entry(
    "the NUL clause is dropped (no match)",
    [NO_NUL_CLAUSE],
    `${PARITY} a raw-NUL row with no match throws`,
  ),
  entry(
    "the NUL clause is dropped (match)",
    [NO_NUL_CLAUSE],
    `${PARITY} a raw-NUL row whose signature matches throws`,
  ),

  // ── the doors ──
  entry(
    "the helper always answers false (HTTP)",
    [ALWAYS_FALSE],
    `${DOORS} HTTP: a re-pushed receipt is skipped and counted; an all-duplicate push says so`,
  ),
  entry(
    "the helper always answers false (WS)",
    [ALWAYS_FALSE],
    `${DOORS} WS: a re-pushed receipt and an in-frame duplicate are skipped`,
  ),
  entry(
    "the HTTP door goes back to the whole-log scan",
    [
      {
        file: HTTP_DOOR,
        from: "if (hasStoredReceiptSignature(deps.moteDb.db, event.motebit_id, receipt.signature)) {",
        to: "if (hasStoredReceiptSignature(deps.moteDb.db, event.motebit_id, receipt.signature) && (await eventStore.query({ motebit_id: event.motebit_id })).length >= 0) {",
      },
    ],
    `${DOORS} neither door asks the event store for the whole log while deduplicating N receipts`,
  ),
  entry(
    "the WS door goes back to the whole-log scan",
    [
      {
        file: WS_DOOR,
        from: "if (hasStoredReceiptSignature(db, entry.motebit_id, receipt.signature)) continue;",
        to: "if ((await eventStore.query({ motebit_id: entry.motebit_id })).length >= 0 && hasStoredReceiptSignature(db, entry.motebit_id, receipt.signature)) continue;",
      },
    ],
    `${DOORS} neither door asks the event store for the whole log while deduplicating N receipts`,
  ),
];

void runTampers(TAMPERS, { root: ROOT });
