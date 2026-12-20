---
"@motebit/relay": patch
---

#923 PR 3a-0: a read-only straddle census ships in the relay image as `node dist/scripts/straddle-census.js`. It opens the database named by `MOTEBIT_DB_PATH` read-only (the file must exist), checks that `relay_task_queue` exists, parses every row with the queue's own deserializer, and prints `{ db_path, total_rows, blocking_count, blocking: [{ task_id, state }] }`: the unpinned, priced, non-P2P entries that are not `expired_unclaimed` and have no settlement row, which must drain before PR 3a deploys. A wrong path, a missing table or an unparseable row exits 1 and prints no count. No request handling changes.
