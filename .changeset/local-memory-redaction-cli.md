---
"motebit": patch
---

`/forget` (and every signed memory delete) now logically redacts the deleted
memory's content from the local event log before the deletion certificate is
signed, and keeps a tombstone set so a later sync pull or replay is stored
redacted. Before, the `memory_formed` event kept the content until the
retention horizon advanced. A store that cannot redact refuses the delete with
no certificate. Physical erasure of the database file's old bytes is not
claimed. Bundled from `@motebit/privacy-layer`, `@motebit/event-log` and
`@motebit/persistence` (sibling changeset).
