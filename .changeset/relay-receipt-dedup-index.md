---
"@motebit/relay": patch
---

Index the sync push doors' receipt-duplicate check (#984). Both push doors (HTTP `POST /sync/:motebitId/push` and the WebSocket `push` frame) used to read an identity's whole event log and `JSON.parse` every row for each receipt-bearing event, so a device re-pushing its log (#914) cost O(receipts × log). The check is now `hasStoredReceiptSignature` (`receipt-dedup.ts`), answered by two partial indexes built by migration v64 (`relay_receipt_signature_index`):

- `idx_events_receipt_sig` on `(motebit_id, RECEIPT_SIG_EXPR)`, where the expression is the stored `payload.receipt.signature` only when the row is valid JSON and that value is a JSON string. One exported constant is shared by the migration and the query.
- `idx_events_unparsed_payload` on `motebit_id` for the rows SQLite's JSON parser cannot judge: invalid to SQLite, or holding a raw NUL. Those rows are read first with the old JS check, so a malformed row still throws (500 on HTTP) exactly as before, and a valid row nested 1000 or more levels deep still matches.

The verdict and the throw/no-throw outcome equal the old scan's for every stored row: per identity, tombstoned rows count, only a JSON-string signature strictly equal to the incoming one matches, and a duplicate inside one batch is still caught. The migration returns early when `events` is absent. Not changed: the concurrent check-then-append race, and fan-out of skipped duplicates.
