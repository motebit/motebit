---
"@motebit/relay": minor
---

STOPGAP until an authenticated pairing design ships: seed-transfer pairing is suspended on the relay. `POST /pairing/initiate` and `POST /pairing/:id/approve` answer 503 `PAIRING_SUSPENDED` (`PairingSuspendedError`) before anything else and write nothing; the message points the owner to a recovery-seed restore on the CLI, desktop or mobile app (not the web app) and says memories and responsibilities are not restored. New config `pairingSuspended` (absent ⇒ suspended; production never sets it, only test fixtures pass `false`). Every other route, enrolled devices and stored pairing data are unaffected. This is the operational half; the client refusal in `@motebit/sync-engine` `PairingClient` is the boundary.
