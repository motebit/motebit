---
"@motebit/sync-engine": minor
---

STOPGAP until an authenticated pairing design ships: seed-transfer pairing is suspended in `PairingClient`, the one client web, desktop and mobile pair through. Approving a pairing encrypted the identity seed to an X25519 key the relay supplies, with no out-of-band check, so a compromised relay could substitute its own key and obtain the seed.

- `initiate` and `approve` throw `PairingSuspendedError` (code `PAIRING_SUSPENDED`) before sending anything; the message tells the owner to bring up a new device by restoring from the recovery seed in the CLI, desktop or mobile app (not the web app), and that restoring the identity does not restore memories or responsibilities.
- `getSession` drops the relay-supplied `claiming_x25519_pubkey`, so a surface's approve flow never builds the key-transfer ciphertext.
- Device B's claim, poll, update-key and succession read, and Device A's deny, are unchanged.
- New exports: `PairingSuspendedError`, `PAIRING_SUSPENDED`, `PAIRING_SUSPENDED_MESSAGE`, `SEED_TRANSFER_PAIRING_ENABLED` (re-enable condition in its doc comment).
