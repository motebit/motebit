---
"@motebit/runtime": patch
---

A delegation receipt carried back while serving a task (`handleAgentTask` → `absorbDelegationReceipts`) no longer earns trust when this motebit holds no key for the delegatee. The branch that credited such a receipt as "unverified first contact", with no signature check, now credits nothing — so a served task can no longer raise `agent_trust` or issue reputation credentials for an agent it never verified. A receipt that verifies under a stored key is credited as before; the owner-record intake (`requireVerifiable`) and the `trustCredited` skip are unchanged. No published package changes.
