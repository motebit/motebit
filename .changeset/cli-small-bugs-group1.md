---
"motebit": patch
---

Fix small CLI bugs found in review.

- `motebit run` and `motebit serve` no longer send a served task's receipt with `Authorization: Bearer null` (#1300). Both receipt posts now go through one helper, `postTaskResult`. When there is no operator token and no `device_id` to mint a `task:result` token with, the post is skipped and the daemon logs why, because the relay refuses an unauthenticated receipt anyway.
