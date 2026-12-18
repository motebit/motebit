---
"@motebit/sdk": minor
---

`ANTHROPIC_MODELS` re-synced to the live catalog: adds `claude-fable-5-2`, removes `claude-sonnet-4-5-20250929`.

The scheduled `check-model-catalog-drift` gate (run 49482694933, 2026-12-15, #1250) reported both. The removed row was in the shipped snapshot and the provider no longer serves it, so a surface offering it would 404 a real user. The added row is a live model the snapshot was missing; it is selectable by id and is not a picker row. `DEFAULT_ANTHROPIC_MODEL`, `ANTHROPIC_PICKER`, `PROXY_MODELS` and Motebit Cloud admission are unchanged.

Bump note: removing a tuple member narrows the exported `AnthropicModel` type. This is called minor, as the previous re-sync (`claude-opus-4-1-20250805`) was, because the removed literal names a model the provider no longer serves.
