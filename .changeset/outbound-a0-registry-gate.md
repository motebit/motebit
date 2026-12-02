---
"motebit": minor
"@motebit/protocol": patch
"create-motebit": patch
---

Outbound tools are refused on every path while a session is medical, financial or secret, whatever the provider (outbound-sensitivity containment, increment A0).

The refusal used to be a wrapper on the AI loop's tool registry only, and it let an on-device provider through. `invokeLocalTool`, `executeToolGated`, the approval resume, the attached surface and every serve path called the raw registry, so an outbound tool's handler ran at Medical. It is now one hook installed on the runtime's tool registry, before the money guard: effective sensitivity ≥ Medical and `outbound !== false` ⇒ refuse. The model's location and the tool's destination are independent boundaries, so the provider-sovereign carve-out stays only on the AI-call boundary.

- **Behaviour change (motebit):** on-device users lose outbound tools while elevated (web search, read_url, delegation, MCP tools), in the loop and everywhere else. A tool that does not declare `outbound` counts as outbound and is refused while elevated. External and MCP tools are always outbound, even when their definition says `false`.
- **`motebit serve`:** a served tool executes under the request's served principal. Every HTTP caller, including a static or pluggable bearer whose caller identity is undefined, is a foreign caller and gets a content-free refusal that never reveals the owner's tier or provider mode.
- The refusal is returned, never thrown, and is recorded as denied, not failed: the AI loop's and `invokeLocalTool`'s receipts, the approval resume's receipt, a `serve --direct` task receipt, and the execution ledger. A refused money tool spends no ceiling and no nonce, and a foreign caller's refusal names neither the tier nor the money meter.
- **`@motebit/protocol`:** the `ToolDefinition.outbound` doc now states the enforced rule (absent counts as outbound; external tools are forced to `true`). The type is unchanged; making the field required is a deferred major.
- **`create-motebit`:** the scaffolded `fetch_url` example declares `outbound: true` and `echo` declares `outbound: false`.
