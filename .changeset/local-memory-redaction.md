---
"@motebit/privacy-layer": patch
"@motebit/event-log": patch
"@motebit/persistence": patch
"@motebit/browser-persistence": patch
"@motebit/desktop": patch
"@motebit/mobile": patch
---

A signed local memory delete now LOGICALLY redacts the node's content from
the local event log, not only from the memory store: no event the store
returns carries it. Physical erasure is not claimed — a SQLite file can keep
the old bytes in freed pages and `-wal` copies (`secure_delete` is off), and
an IndexedDB backing store can too; secure erasure is a separate, undecided
design. (Ignored-package half; the bundled `motebit` half is in the sibling
changeset.)

- `@motebit/privacy-layer`: `DeleteManager.deleteMemory` redacts the node's
  content from the event log BEFORE it signs the `mutable_pruning` certificate
  (redact → `DeleteRequested` → sign → remove node → audit). An event store
  that cannot redact fails the delete closed with the typed
  `MemoryRedactionUnavailableError` before anything is written: no intent, no
  certificate, no erase.
- `@motebit/event-log`: the shared deleted-memory rule (`deleted-memory.ts`):
  `memory_formed.content` → `"[REDACTED]"` + `redacted_reason: "deleted"`, and
  `memory_consolidated.reason` (decider free text that may quote the node) →
  `"[REDACTED]"` + `redacted: true` — the relay's shapes; the envelope, ids and
  `version_clock` are kept.
- Every event store — in-memory, `@motebit/persistence` (SQLite migration
  v56), `@motebit/browser-persistence` (IndexedDB v11), `@motebit/desktop`
  (Tauri migration v11), `@motebit/mobile` (expo-sqlite migration v32) — keeps
  a durable tombstone set of deleted node ids, `deleted_memory_nodes` keyed
  (motebit_id, node_id), written by `redactMemoryContent` and never removed by
  compaction or horizon truncation. Each event write looks a carried node up
  in it (an indexed lookup, decided inside the same INSERT statement or
  IndexedDB transaction) and stores the event redacted, so a sync pull, a
  replay, or a re-pull after compaction cannot put the content back. The
  relay's deletion propagation (SQLite adapter) now also redacts the matching
  `memory_consolidated` reasons and records the node in its tombstone set.

Not reached, stated as open: the text of a deleted memory in events that do
not name its node — `tool_used.result_summary` (e.g. a recall result),
`memory_audit.turn_message`, and `reflection_completed`. Deletes made before
this change were never redacted and have no tombstone row. At the relay the
tombstone ids are recorded but not applied to pushed events: the sync push
doors write through their own path (`appendBoundEvent`), so a re-push of a
deleted node's `memory_formed` is stored as pushed. A
`DeleteRequested` pulled from another device does not redact locally (only the
local delete writes the tombstone set).
