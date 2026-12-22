#!/usr/bin/env node
// Tamper checks for the key-shaped test fixtures that are now assembled at
// runtime (no source literal matches a secret scanner's pattern). Each entry
// breaks one detector branch and requires the test that feeds it an
// assembled fixture to go RED, which shows the assembled value still has the
// shape the detector keys on. Sibling of run-evidence-vendor-key.tampers.mjs
// (the sk-proj fixture). The shared runner (scripts/lib/tamper-runner.ts)
// applies each edit in an isolated copy.
//
//   node packages/policy/src/__tests__/key-fixtures-runtime-built.tampers.mjs

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runTampers } from "../../../../scripts/lib/tamper-runner.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..", "..", "..");
const redaction = join(repo, "packages", "policy", "src", "redaction.ts");
const scanner = join(repo, "packages", "policy-invariants", "src", "computer-sensitivity.ts");

const POLICY = "@motebit/policy";
const INVARIANTS = "@motebit/policy-invariants";

// Edits name a fragment of each pattern, never a whole key-shaped string.
const AWS_REDACT = { file: redaction, from: "/\\bAKIA[", to: "/\\bAKIB[" };
const PEM_REDACT = { file: redaction, from: "/-----BEGIN\\s+(RSA", to: "/-----BEGINX\\s+(RSA" };
const API_KEY_SK = {
  file: redaction,
  from: "/\\b(sk|pk|api|key|token|secret)[_-]?",
  to: "/\\b(pk|api|key|token|secret)[_-]?",
};
const VENDOR_SK = { file: redaction, from: "/\\b(?:(?:sk|pk|rk)[-_]", to: "/\\b(?:(?:pk|rk)[-_]" };
// The memory fixture's 45-char run after `sk-` is also long enough for the
// bare base64 pattern, so that entry disables all three matching branches.
const BASE64_40 = {
  file: redaction,
  from: "/\\b[A-Za-z0-9+/]{40,}={0,2}",
  to: "/\\b[A-Za-z0-9+/]{400,}={0,2}",
};
const VENDOR_GH = { file: redaction, from: "|gh[pousr]_[A-Za-z0-9]{20,}|", to: "|" };
const VENDOR_XOX = { file: redaction, from: "|xox[baprs]-[A-Za-z0-9-]{10,})", to: ")" };

await runTampers(
  [
    {
      name: "redaction AWS_KEY pattern no longer matches AKIA (policy index)",
      pkg: POLICY,
      test: "src/__tests__/index.test.ts",
      red: "RedactionEngine redacts AWS keys",
      edits: [AWS_REDACT],
    },
    {
      name: "redaction AWS_KEY pattern no longer matches AKIA (containsSecrets)",
      pkg: POLICY,
      test: "src/__tests__/index.test.ts",
      red: "RedactionEngine containsSecrets returns true for text with AWS keys",
      edits: [AWS_REDACT],
    },
    {
      name: "redaction AWS_KEY pattern no longer matches AKIA (cloud egress)",
      pkg: POLICY,
      test: "src/__tests__/redaction.test.ts",
      red: "RedactionEngine.redactForCloudEgress — credential-class only redacts the high-precision credential-class secrets",
      edits: [AWS_REDACT],
    },
    {
      name: "redaction API_KEY pattern no longer matches sk (cloud egress)",
      pkg: POLICY,
      test: "src/__tests__/redaction.test.ts",
      red: "RedactionEngine.redactForCloudEgress — credential-class only redacts the high-precision credential-class secrets",
      edits: [API_KEY_SK],
    },
    {
      name: "memory secret rejection no longer sees the sk- key (API_KEY + VENDOR_KEY + BASE64)",
      pkg: POLICY,
      test: "src/__tests__/memory-governance.test.ts",
      red: "MemoryGovernor secret rejection (fail-closed) rejects memory containing API tokens",
      edits: [API_KEY_SK, VENDOR_SK, BASE64_40],
    },
    {
      name: "redaction PRIVATE_KEY pattern no longer matches the BEGIN line (policy index)",
      pkg: POLICY,
      test: "src/__tests__/index.test.ts",
      red: "RedactionEngine redacts PEM private keys",
      edits: [PEM_REDACT],
    },
    {
      name: "redaction PRIVATE_KEY pattern no longer matches the BEGIN line (run evidence)",
      pkg: POLICY,
      test: "src/__tests__/run-evidence.test.ts",
      red: "PolicyGate.recordEvidence — the sibling artifact recordResult names judges the WHOLE result, not the part it would have stored",
      edits: [PEM_REDACT],
    },
    {
      name: "run-evidence withholding no longer sees the AKIA key",
      pkg: POLICY,
      test: "src/__tests__/run-evidence.test.ts",
      red: "PolicyGate.recordEvidence — the sibling artifact recordResult names a withholding is RECORDED, and carries nothing that was retrieved",
      edits: [AWS_REDACT],
    },
    {
      name: "VENDOR_KEY pattern no longer matches the gh*_ branch",
      pkg: POLICY,
      test: "src/__tests__/run-evidence.test.ts",
      red: "PolicyGate.recordEvidence — the sibling artifact recordResult names catches vendor key formats the older pattern let through",
      edits: [VENDOR_GH],
    },
    {
      name: "VENDOR_KEY pattern no longer matches the xox*- branch",
      pkg: POLICY,
      test: "src/__tests__/run-evidence.test.ts",
      red: "PolicyGate.recordEvidence — the sibling artifact recordResult names catches vendor key formats the older pattern let through",
      edits: [VENDOR_XOX],
    },
    {
      name: "VENDOR_KEY pattern no longer matches sk_ in a URL path",
      pkg: POLICY,
      test: "src/__tests__/run-evidence.test.ts",
      red: "PolicyGate.recordEvidence — the sibling artifact recordResult names a credential hides in more places than a query parameter",
      edits: [API_KEY_SK, VENDOR_SK],
    },
    {
      name: "scanText aws_access_key rule no longer matches AKIA",
      pkg: INVARIANTS,
      test: "src/__tests__/computer-sensitivity.test.ts",
      red: "scanText — secrets flags AWS access keys",
      edits: [{ file: scanner, from: "/\\bAKIA[", to: "/\\bAKIB[" }],
    },
    {
      name: "scanText slack_bot_token rule no longer matches xox",
      pkg: INVARIANTS,
      test: "src/__tests__/computer-sensitivity.test.ts",
      red: "scanText — secrets flags Slack bot tokens",
      edits: [{ file: scanner, from: "/\\bxox[baprs]-", to: "/\\bxoq[baprs]-" }],
    },
    {
      name: "scanText private_key_block rule no longer matches the BEGIN line",
      pkg: INVARIANTS,
      test: "src/__tests__/computer-sensitivity.test.ts",
      red: "scanText — secrets flags PEM private key blocks (RSA / EC / generic)",
      edits: [{ file: scanner, from: "/-----BEGIN (?:", to: "/-----BEGINX (?:" }],
    },
  ],
  { root: here },
);
