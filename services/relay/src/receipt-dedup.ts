/**
 * Receipt idempotency on the sync push doors (#984).
 *
 * Both push doors (HTTP `POST /sync/:motebitId/push`, the WS `push` frame)
 * skip an event whose `payload.receipt.signature` is already stored for the
 * same identity. They used to read the identity's WHOLE event log and
 * `JSON.parse` every row per receipt-bearing event — O(receipts × log), and
 * quadratic once a device re-pushes its full log (#914). This helper answers
 * the same question through two partial indexes (migration v64), with the
 * SAME verdict and the SAME throw/no-throw outcome as that scan for every
 * stored row:
 *
 *   S1 scoped to one `motebit_id`;
 *   S2 every row counts, tombstoned included (the scan never filtered);
 *   S3 a match needs a stored signature that is a JSON STRING strictly equal
 *      (`===`, BINARY collation) to the incoming one — numbers, booleans,
 *      null, objects and arrays never match;
 *   S4 writes are synchronous, so a duplicate inside one batch is caught.
 *
 * Rows SQLite's JSON parser cannot read the way V8's does — malformed text
 * (V8 throws), nesting ≥ 1000 deep (SQLite refuses, V8 parses), text with a
 * raw NUL (SQLite stops at it and accepts, V8 throws) — are read by the old
 * JS check, FIRST, so a malformed row throws exactly as `rowToEvent` did,
 * even when another row would match.
 *
 * Accepted divergence (rows no relay writer can produce): every writer to
 * `events`, current and historical, stores `JSON.stringify` output. Two
 * shapes outside that set would read differently — a payload with DUPLICATE
 * keys (`json_extract` reads the first, `JSON.parse` the last) and a payload
 * holding a RAW lone surrogate as WTF-8 bytes (SQLite compares the bytes, the
 * old JS read decoded them to U+FFFD). Neither is reachable through any door.
 */
import type { DatabaseDriver } from "@motebit/persistence";

/**
 * The stored receipt signature as an index key: the text value when the row
 * is valid JSON and `$.receipt.signature` is a JSON string, else NULL. The
 * migration's index and the query below use this exact text — SQLite matches
 * an expression index only on an identical expression.
 */
export const RECEIPT_SIG_EXPR =
  "(CASE WHEN json_valid(payload) AND json_type(payload, '$.receipt.signature') = 'text' THEN json_extract(payload, '$.receipt.signature') END)";

/** Rows the fast path cannot judge: not valid JSON to SQLite, or holding a raw NUL. */
export const UNPARSED_PAYLOAD_PREDICATE =
  "(NOT json_valid(payload) OR instr(payload, char(0)) > 0)";

export const RECEIPT_SIG_INDEX = "idx_events_receipt_sig";
export const UNPARSED_PAYLOAD_INDEX = "idx_events_unparsed_payload";

/** DDL for migration v64 (both partial indexes). */
export const RECEIPT_DEDUP_INDEX_DDL = [
  `CREATE INDEX IF NOT EXISTS ${RECEIPT_SIG_INDEX} ON events (motebit_id, ${RECEIPT_SIG_EXPR}) WHERE ${RECEIPT_SIG_EXPR} IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS ${UNPARSED_PAYLOAD_INDEX} ON events (motebit_id) WHERE ${UNPARSED_PAYLOAD_PREDICATE}`,
];

export const FALLBACK_SQL = `SELECT payload FROM events WHERE motebit_id = ? AND ${UNPARSED_PAYLOAD_PREDICATE}`;
export const FAST_PATH_SQL = `SELECT 1 FROM events WHERE motebit_id = ? AND ${RECEIPT_SIG_EXPR} = ? LIMIT 1`;

/**
 * True when `motebitId` already stores an event whose `payload.receipt.signature`
 * is the string `signature`. Throws (a `JSON.parse` SyntaxError) whenever the
 * old full scan threw: when any of the identity's rows is not JSON to V8.
 */
export function hasStoredReceiptSignature(
  db: DatabaseDriver,
  motebitId: string,
  signature: string,
): boolean {
  // 1. Fallback first: parse EVERY unparsed row before deciding, as the old
  //    scan parsed the whole log before `.some()` — a throw always wins.
  const unparsed = db.prepare(FALLBACK_SQL).all(motebitId) as Array<{ payload: string }>;
  const payloads = unparsed.map((row) => JSON.parse(row.payload) as Record<string, unknown>);
  const fallbackMatch = payloads.some((payload) => {
    const r = payload?.receipt as Record<string, unknown> | undefined;
    return Boolean(r && r.signature === signature);
  });
  if (fallbackMatch) return true;
  // 2. Fast path: one seek on idx_events_receipt_sig.
  return db.prepare(FAST_PATH_SQL).get(motebitId, signature) !== undefined;
}
