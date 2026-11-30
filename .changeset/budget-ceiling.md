---
"@motebit/protocol": minor
"motebit": patch
---

A malformed `--budget` on `motebit delegate --sovereign` now refuses instead of silently meaning "no ceiling".

- `@motebit/protocol`: new export `parseDollarsToMicro(dollars: string): number | null`. It parses an exact decimal-dollar string (digits, an optional `.` and one to six decimals; no sign, `$`, exponent, whitespace or trailing text) to integer micro-units with no float, accepting `0`. Anything else, including more than six decimals or an amount above `Number.MAX_SAFE_INTEGER` micro-units, returns `null`. Unlike `parsePositiveMicro`, it takes a string, converts exactly, and accepts `0`.
- `motebit`: `delegate --sovereign --budget <dollars>` is parsed with `parseDollarsToMicro` before the identity key is unlocked, a token is signed, or the relay key record is read. A value it refuses exits 1 with a message naming the value and saying nothing was unlocked or sent. Before, the flag went through `toMicro(parseFloat(...))`: `$5`, `abc` and an empty value became `NaN` and `Infinity` became `Infinity`, and both skipped the ceiling check, so the payment went ahead with no ceiling; `-1` became a negative ceiling.

Behaviour change: `5abc` and `1e3`, accepted before as $5 and $1000, now refuse, and more than six decimals refuses instead of rounding. Those old readings were already wrong. `--budget 0` is accepted and refuses any paid hire. An omitted `--budget` is still "no ceiling". Non-sovereign `--budget` (a discovery price hint) is unchanged.

The runtime side of the same fix is in `budget-ceiling-ignored.md`.
