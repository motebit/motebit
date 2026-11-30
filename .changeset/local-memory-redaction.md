---
"@motebit/privacy-layer": patch
"@motebit/event-log": patch
"@motebit/persistence": patch
"@motebit/browser-persistence": patch
"@motebit/desktop": patch
"@motebit/mobile": patch
---

A signed local memory delete now removes the node's content from the local
event log, not only from the memory store (ignored-package half; the bundled
`motebit` half is in the sibling changeset).

- `@motebit/privacy-layer`: `DeleteManager.deleteMemory` redacts the node's
  content from the event log BEFORE it signs the `mutable_pruning` certificate
  (probe → `DeleteRequested` → redact again → sign → erase → audit). An event
  store that cannot redact fails the delete closed with the typed
  `MemoryRedactionUnavailableError` before anything is written: no intent, no
  certificate, no erase.
- `@motebit/event-log`: the shared deleted-memory rule (`deleted-memory.ts`):
  `memory_formed.content` → `"[REDACTED]"` + `redacted_reason: "deleted"`, and
  `memory_consolidated.reason` (decider free text that may quote the node) →
  `"[REDACTED]"` + `redacted: true` — the relay's shapes; the envelope, ids and
  `version_clock` are kept. The in-memory adapter applies it, and its write path
  stores redacted any event that carries the content of a node the log records
  as deleted (the tombstone check against the `DeleteRequested` record).
- `@motebit/persistence`, `@motebit/browser-persistence` (IndexedDB),
  `@motebit/desktop` (Tauri), `@motebit/mobile` (expo-sqlite): every event store
  implements `redactMemoryContent` over both event types and runs the same
  write-path tombstone check, so a sync pull or replay of a deleted node's
  `memory_formed` cannot put the content back. The relay's deletion propagation
  (SQLite adapter) now also redacts the matching `memory_consolidated` reasons.
