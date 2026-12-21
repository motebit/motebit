---
"@motebit/crypto": minor
---

Published types now describe what the code does (#1001). No runtime or wire-format change: the signed bytes, the verification results and the emitted JavaScript are unchanged.

- `ExecutionReceipt` gains the optional fields `@motebit/protocol`'s `ExecutionReceipt` carries and the signature covers: `suite` (always `"motebit-jcs-ed25519-b64-v1"`, stamped by `signExecutionReceipt`), `relay_task_id`, `source_digest`, `source_projection`, `source_projection_class` and `invocation_origin`. A receipt literal carrying them no longer fails an excess-property check when passed to `verifyReceipt`. `suite` stays optional on this verification input because `verifyReceipt` has always accepted a receipt without it.
- `createPresentation` accepts a credential of any subject type (`credentials: readonly VerifiableCredential<object>[]`), so it takes the typed credentials this package's own `issueReputationCredential`, `issueTrustCredential` and `issueGradientCredential` return, and readonly arrays. This is a parameter widening rather than a type parameter: a single inferred subject would reject an array that mixes credentials of different subjects, which compiles today (`packages/encryption`'s tests do it). The returned `VerifiablePresentation` is unchanged.
- `signExecutionReceipt`, `signToolInvocationReceipt`, `signComputerSessionReceipt` and `signApprovalDecision` declare the `public_key?: string` they embed when given a public key, so `signed.public_key` type-checks.

Bump note: `minor`. Every change adds an optional property or widens a parameter, so calls to these functions and values passed to them that compiled against 4.1 still compile, and calls that failed before (typed credentials, receipt literals with `suite`) now compile. Two theoretical narrowings remain, and no previously valid caller of either is named in the workspace or on the documented consumer surface:

- An object that is not a literal and holds one of the new `ExecutionReceipt` field names with a type that contradicts the protocol (for example `suite: string`) was assignable to `ExecutionReceipt` before and is not now. Such an object was never a well-formed receipt under the protocol type.
- An implementation typed as `typeof createPresentation` whose parameter is a mutable array, for example `const d: typeof createPresentation = async (creds: VerifiableCredential[]) => …`, no longer type-checks (TS2322), because the parameter is now `readonly VerifiableCredential<object>[]`.

Workspace evidence: `turbo run typecheck --filter=...@motebit/crypto` (151 build and typecheck tasks) passes unchanged. Most packages' test files are outside their typecheck.
