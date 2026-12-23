---
"motebit": patch
---

`motebit_remember` is governed on every serve path (#956).

A remote caller's memory write now goes through one governed write on all three paths (`motebit serve` in-process, `motebit serve` attached to a running daemon, and any service built on the MCP server's `wireServerDeps`):

- Secret-bearing content (API keys, tokens, passwords) is refused and nothing is written. The service path previously stored it.
- Content with prompt-injection patterns is refused. The daemon paths previously stored it at a capped confidence of 0.3.
- The write runs under a fixed governance floor. The owner's own memory-governance settings no longer apply to remote writes, and this includes the owner's own stdio `motebit_remember`.
- While the session is at the Secret tier, every remote write is refused.
- A `sensitivity` that is not a sensitivity level, including an empty string, is refused. The in-process and service paths previously replaced it with the session tier.
- A refusal carries no reason. A caller other than the owner gets `Refused: this motebit cannot serve this request right now.` for every cause. The owner's stdio session gets `Denied: memory rejected by governance`, `Denied: invalid sensitivity`, or `Memory write failed: <error>`. Previously the daemon returned the governor's reason, which could reveal the session's sensitivity tier.
- A refused write is logged without its arguments.

The attached-daemon frame is renamed from `memory_store` to `peer_memory_store`. If an attached `motebit serve` and the running daemon are on different versions, `motebit_remember` returns a refusal and nothing is written until both are upgraded. Every other tool keeps working.
