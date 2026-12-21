#!/usr/bin/env node
// Tamper check for #1001: each entry reverts one published-type fix in
// @motebit/crypto and names the type-pin test expected to go red. The shared
// runner (scripts/lib/tamper-runner.ts) applies each tamper in an isolated copy.
//
//   node packages/crypto/src/__tests__/public-types-1001.tampers.mjs [--concurrency=N]

import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { runTampers } from "../../../../scripts/lib/tamper-runner.ts";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = join(here, "..", "..");
const index = join(pkg, "src", "index.ts");
const credentials = join(pkg, "src", "credentials.ts");
const artifacts = join(pkg, "src", "artifacts.ts");
const test = join(here, "public-types-1001.test.ts");
const D = "public types match runtime (#1001)";

const signerReturn = (suite) => ({
  file: artifacts,
  // The declared return type (prettier wraps some of them, so match the
  // intersection itself, which appears once per signer).
  from: `T & { public_key?: string; suite: typeof ${suite}; signature: string }`,
  to: `T & { suite: typeof ${suite}; signature: string }`,
});

const TAMPERS = [
  {
    name: "ExecutionReceipt loses suite",
    edits: [
      {
        file: index,
        from: `  suite?: "motebit-jcs-ed25519-b64-v1";\n  signature: string;\n}`,
        to: `  signature: string;\n}`,
      },
    ],
    red: `${D} ExecutionReceipt accepts the suite signExecutionReceipt stamps`,
  },
  {
    name: "ExecutionReceipt loses the protocol's signed optional fields",
    edits: [
      {
        file: index,
        from: `  relay_task_id?: string;\n  /**\n   * Content digest`,
        to: `  /**\n   * Content digest`,
      },
      { file: index, from: `  invocation_origin?: IntentOrigin;\n`, to: `` },
    ],
    red: `${D} ExecutionReceipt carries every field of the protocol ExecutionReceipt`,
  },
  {
    name: "createPresentation takes only Record-subject credentials",
    edits: [
      {
        file: credentials,
        from: `  credentials: readonly VerifiableCredential<object>[],`,
        to: `  credentials: VerifiableCredential[],`,
      },
      {
        file: credentials,
        from: `    verifiableCredential: credentials as VerifiableCredential[],`,
        to: `    verifiableCredential: credentials,`,
      },
    ],
    red: `${D} createPresentation accepts this package's typed credentials`,
  },
  {
    // The rejected design: one inferred subject breaks a mixed-subject array
    // (packages/encryption's credentials test is such a caller).
    name: "createPresentation infers a single subject type parameter",
    edits: [
      {
        file: credentials,
        from: `export async function createPresentation(\n  credentials: readonly VerifiableCredential<object>[],`,
        to: `export async function createPresentation<T extends object = Record<string, unknown>>(\n  credentials: VerifiableCredential<T>[],`,
      },
      {
        file: credentials,
        from: `    verifiableCredential: credentials as VerifiableCredential[],`,
        to: `    verifiableCredential: credentials as unknown as VerifiableCredential[],`,
      },
    ],
    red: `${D} createPresentation accepts this package's typed credentials`,
  },
  {
    name: "signExecutionReceipt return type omits public_key",
    edits: [signerReturn("EXECUTION_RECEIPT_SUITE")],
    red: `${D} signExecutionReceipt's return type carries the public_key it embeds`,
  },
  {
    name: "signToolInvocationReceipt return type omits public_key",
    edits: [signerReturn("TOOL_INVOCATION_RECEIPT_SUITE")],
    red: `${D} signToolInvocationReceipt's return type carries the public_key it embeds`,
  },
  {
    name: "signComputerSessionReceipt return type omits public_key",
    edits: [signerReturn("COMPUTER_SESSION_RECEIPT_SUITE")],
    red: `${D} signComputerSessionReceipt's return type carries the public_key it embeds`,
  },
  {
    name: "signApprovalDecision return type omits public_key",
    edits: [signerReturn("APPROVAL_DECISION_SUITE")],
    red: `${D} signApprovalDecision's return type carries the public_key it embeds`,
  },
];

await runTampers(
  TAMPERS.map((t) => ({
    name: t.name,
    pkg: "@motebit/crypto",
    test: relative(pkg, test),
    red: t.red,
    edits: t.edits,
  })),
  { root: here },
);
