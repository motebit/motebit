---
"motebit": patch
---

Remote-command replay guard: an envelope is now remembered by its canonical signature bytes and its signed nonce, not by the signature string that arrived. Base64url decoding accepts several spellings of one signature (trailing `==`, a final character whose unused bits differ, embedded whitespace), so a captured command re-spelled that way passed the guard as new and ran again. `motebit run` and `motebit serve` now refuse it as a replay.
