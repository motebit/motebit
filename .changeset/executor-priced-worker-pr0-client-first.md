---
"motebit": patch
---

Clients now name the worker a task is for, and report a relay's coded 402 in the relay's own words (#923, PR 0 "client first"). The relay code is unchanged, and every change works against the current relay and against the relay that ships the #923 money core. One price changes as a result. The relay prices a pinned task by its one named capability, so the self-test is now priced at that tool's listed price, or at the listing's highest price when the listing does not name that tool, instead of the sum of the whole listing. It is 0 only when that price is 0 or the listing is unpriced.

- `motebit serve --self-test` names this motebit as `target_agent` on its self-delegation. A `target_agent` equal to the path agent pins the task, so the probe runs on this motebit or on no one and is never handed to another worker. Relays already accept this body.
- When the self-test submission is refused with a 402 that carries a relay error code, the `[self-test]` line prints that code and the relay's message instead of "Fund the agent's budget on the relay." A deposit does not clear every 402 (a `TASK_P2P_PROOF_REQUIRED` settles P2P). A 402 with no code (the x402 challenge) still says to fund. The relay's text is sanitized before it is printed.
- The REPL's `/delegate <id>` names `<id>` as `target_agent`, as `motebit delegate` already does, so `/delegate <your own id>` stays on this motebit and `/delegate <other>` is pinned to that agent whatever token carries it.
- The runtime reads the relay code `TASK_NO_ELIGIBLE_WORKER` (a capability-routing request no worker can take) as `no_routing` ("no agents available") instead of an unknown error. No relay sends it yet.
- A plan step delegated over the relay socket that is refused with a 402 is no longer retried under a new key; the refusal is reported once, with the relay's code and message.
- `motebit delegate` and the REPL's `/delegate` sanitize the relay's text when they print a non-402 submission refusal.
