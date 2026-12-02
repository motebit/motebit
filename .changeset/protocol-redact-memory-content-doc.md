---
"@motebit/protocol": patch
---

Documentation only: `EventStoreAdapter.redactMemoryContent` now states that it
redacts both `memory_formed.content` and the `memory_consolidated.reason` of
events naming the deleted node, and that the local signed delete redacts before
it issues its deletion certificate. No type or runtime change.
