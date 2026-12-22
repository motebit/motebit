---
"motebit": patch
---

`motebit serve`: when your policy refuses a tool for another agent, that agent no longer learns how your policy is set up (#970).

Before this fix, a refusal sent to a caller carried the policy's own reason. That reason could name your operator-mode setting ("Enable Operator Mode for higher-risk tools"), say that a domain is not on your allowed-domains list, say that a tool is on your deny list, or name your approval band and deny threshold. It reached the caller on every door: a served MCP tool call, `motebit_query` and `motebit_task` (the policy refusal sits in the tool result the model reads, and the model's answer goes to the caller), a `serve --direct` task's signed receipt, and an attached frontend's tool call.

Now every principal other than you gets one fixed refusal, "Refused: this motebit cannot serve this request right now." It is the same text a caller already gets when your session's sensitivity tier refuses its request (#943). The decision itself is unchanged: what was refused is still refused, and what was allowed still runs. Your own calls (the stdio MCP host, your own turns) still get the full reason, and the audit log and your event log keep it, so you can still see why a caller was refused.
