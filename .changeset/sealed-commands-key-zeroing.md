---
"motebit": patch
---

Sealed remote commands: the command-frame key is now zeroed on every exit path. `halt --remote` zeroes the key it derived even when the request fails or signing throws, and `motebit run` / `motebit serve` zero the key they open a command with after every answer, a failed one included. The relay now reads `args: null` beside `sealed_args` as absent, the same way the runtime does.
