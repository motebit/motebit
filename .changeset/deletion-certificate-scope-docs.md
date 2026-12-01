---
"@motebit/protocol": patch
"@motebit/sdk": patch
---

Doc correction: the JSDoc on `truncateBeforeHorizon` (protocol) and `eraseNode` (sdk) no longer says a deletion certificate makes bytes unrecoverable. A certificate attests that the deletion operation ran; it does not claim physical erasure. No API or behaviour change.
