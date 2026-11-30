---
"motebit": patch
---

`/forget` (and every signed memory delete) now removes the deleted memory's
content from the local event log before the deletion certificate is signed.
Before, the `memory_formed` event kept the content until the retention horizon
advanced. A store that cannot redact refuses the delete with no certificate.
Bundled from `@motebit/privacy-layer`, `@motebit/event-log` and
`@motebit/persistence` (sibling changeset).
