---
"@motebit/relay": patch
---

Contain the retention of pairing key transfers. `pairing_sessions.key_transfer_payload` holds the identity's private-key seed, encrypted to the claiming device's X25519 key. Before this change the bearer-less `GET /pairing/:id/status` served it for any pairing id with no expiry check, and only a key succession ever cleared it, so the ciphertext of every past transfer could be fetched by anyone holding the pairing id, indefinitely.

- Server-side expiry: `GET /pairing/:id/status`, `POST /pairing/:id/approve` and `POST /pairing/:id/update-key` answer 410 once `expires_at` has passed. `/claim` already did. An expired session never returns `key_transfer`.
- `/approve` restarts the window (`expires_at = approval time + 5 minutes`). The payload is served for at most 5 minutes after approval, and a session lives about 10 minutes at most from initiation.
- "Cleared" means an ALLOWLIST: only the public `identity_pubkey_check` (the identity's public key, which the identity-authority census reads to recognise a paired device's key) is kept; the encrypted seed and every other field, including any added later, are dropped. A cleared payload is no transfer: `/status` serves, and `/update-key` completes, only a payload that still carries `encrypted_seed`.
- `/deny` clears the payload. The authenticated `GET /pairing/:id` never returned it and still does not; a test now pins that.
- The supervised `task-cleanup` loop clears the payload of every expired or denied session each minute (`sweepExpiredKeyTransfers`), first in the tick and in its own guard, so a failing step elsewhere in the tick cannot stop it.
- Migration v62 clears every stored payload whose session is expired or denied. Every session approved before the deploy is past its window, so the finished ones are included.
- The operator transparency declaration (`transparency.ts`, regenerated `PRIVACY.md`) now declares the key-transfer payload and its real retention. It also corrects the device-label line: pairing session rows have no TTL and are not removed, so "until the pairing session expires" was false. `retention-manifest.ts` now agrees with it.

**Not recalled:** copies already taken are not removed by this change and cannot be. That includes Litestream S3 replicas, backups, and any logs that hold old ciphertext.

**Known residuals, left for the pairing authentication-fix design:**

- **`/status` takes no proof from the claimant.** Inside the window, anyone holding the pairing id can still fetch the ciphertext. A claimant-bound proof would need edits on all three surfaces, and the flow is being replaced, so it is not built here.
- **`/update-key` proves nothing about decryption.** It takes no bearer and accepts only the `identity_pubkey_check` captured at approval. That value is the identity's public key, which the relay serves publicly. So anyone holding the pairing id and the public key can write it onto the approved device's row, inside the window and as many times as they like. Only that one predetermined key can be written. But writing it early locks out a claiming device that never received the seed, because that device's claiming-key tokens stop verifying for its row, and its sockets are closed. For that reason, deletion is never keyed on `update-key`.
