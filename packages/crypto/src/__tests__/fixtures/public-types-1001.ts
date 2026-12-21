/**
 * Type-level pins for #1001: published @motebit/crypto types must describe
 * what the code does. This file is never executed. `public-types-1001.test.ts`
 * compiles it with the TypeScript compiler (the package's own tsconfig) and
 * fails on any diagnostic, per region, so each pin goes red when its type
 * fix is reverted. (The package `typecheck` excludes `src/__tests__`, so a
 * bare `expectTypeOf` here would be decorative.)
 *
 * Regions are delimited by `// #region pin:<name>` / `// #endregion`.
 */

import type {
  ExecutionReceipt as ProtocolExecutionReceipt,
  ApprovalDecision,
  SignableComputerSessionReceipt,
} from "@motebit/protocol";
import {
  createPresentation,
  issueGradientCredential,
  issueReputationCredential,
  issueTrustCredential,
  signApprovalDecision,
  signComputerSessionReceipt,
  signExecutionReceipt,
  signToolInvocationReceipt,
  type ExecutionReceipt,
  type SignableReceipt,
  type SignableToolInvocationReceipt,
  type VerifiableCredential,
  type VerifiablePresentation,
} from "../../index.js";

declare const key: Uint8Array;

// #region pin:execution-receipt-suite
declare const receiptBody: Omit<SignableReceipt, "signature" | "suite">;

/** A receipt as signExecutionReceipt produces it carries `suite`. */
export const receiptWithSuite: ExecutionReceipt = {
  ...receiptBody,
  suite: "motebit-jcs-ed25519-b64-v1",
  signature: "",
};

/** Absent `suite` still type-checks: verifyReceipt has always accepted it. */
export const receiptWithoutSuite: ExecutionReceipt = { ...receiptBody, signature: "" };

export const badSuite: ExecutionReceipt = {
  ...receiptBody,
  // @ts-expect-error -- a suite other than the one ExecutionReceipt suite is rejected
  suite: "motebit-jcs-ed25519-hex-v1",
  signature: "",
};
// #endregion

// #region pin:execution-receipt-fields
/** Every field of the protocol's ExecutionReceipt is a field of crypto's. */
type MissingFromCrypto = Exclude<keyof ProtocolExecutionReceipt, keyof ExecutionReceipt>;
export const noFieldMissing: [MissingFromCrypto] extends [never] ? true : MissingFromCrypto = true;

/** So a protocol receipt literal passes to a crypto verifier field-for-field. */
declare const protocolReceipt: ProtocolExecutionReceipt;
export const fromProtocol: ExecutionReceipt = {
  ...protocolReceipt,
  relay_task_id: protocolReceipt.relay_task_id,
  source_digest: protocolReceipt.source_digest,
  source_projection: protocolReceipt.source_projection,
  source_projection_class: protocolReceipt.source_projection_class,
  invocation_origin: protocolReceipt.invocation_origin,
  suite: protocolReceipt.suite,
};
// #endregion

// #region pin:create-presentation
declare const reputationVc: Awaited<ReturnType<typeof issueReputationCredential>>;
declare const trustVc: Awaited<ReturnType<typeof issueTrustCredential>>;
declare const gradientVc: Awaited<ReturnType<typeof issueGradientCredential>>;
declare const untypedVc: VerifiableCredential;

export const fromReputation: Promise<VerifiablePresentation> = createPresentation(
  [reputationVc],
  key,
  key,
);
export const fromTrust: Promise<VerifiablePresentation> = createPresentation([trustVc], key, key);
export const fromGradient: Promise<VerifiablePresentation> = createPresentation(
  [gradientVc],
  key,
  key,
);
export const fromUntyped: Promise<VerifiablePresentation> = createPresentation(
  [untypedVc],
  key,
  key,
);

/** An array mixing subjects compiles, as it did before #1001. */
declare const vcA: VerifiableCredential<{ id: string; a: number }>;
declare const vcB: VerifiableCredential<{ id: string; b: number }>;
export const fromMixed: Promise<VerifiablePresentation> = createPresentation([vcA, vcB], key, key);
export const fromMixedTyped: Promise<VerifiablePresentation> = createPresentation(
  [reputationVc, trustVc, untypedVc],
  key,
  key,
);

declare const readonlyVcs: readonly VerifiableCredential[];
export const fromReadonly: Promise<VerifiablePresentation> = createPresentation(
  readonlyVcs,
  key,
  key,
);
// #endregion

// #region pin:sign-execution-receipt-public-key
// The body omits `public_key`, so only the signer's return type can supply it.
declare const keylessReceiptBody: Omit<SignableReceipt, "signature" | "suite" | "public_key">;
export async function executionReceiptKey(): Promise<string | undefined> {
  const signed = await signExecutionReceipt(keylessReceiptBody, key, key);
  return signed.public_key;
}
// #endregion

// #region pin:sign-tool-invocation-receipt-public-key
declare const toolBody: Omit<SignableToolInvocationReceipt, "signature" | "suite" | "public_key">;
export async function toolInvocationReceiptKey(): Promise<string | undefined> {
  const signed = await signToolInvocationReceipt(toolBody, key, key);
  return signed.public_key;
}
// #endregion

// #region pin:sign-computer-session-receipt-public-key
declare const sessionBody: Omit<SignableComputerSessionReceipt, "public_key">;
export async function computerSessionReceiptKey(): Promise<string | undefined> {
  const signed = await signComputerSessionReceipt(sessionBody, key, key);
  return signed.public_key;
}
// #endregion

// #region pin:sign-approval-decision-public-key
declare const decisionBody: Omit<ApprovalDecision, "signature" | "suite" | "public_key">;
export async function approvalDecisionKey(): Promise<string | undefined> {
  const signed = await signApprovalDecision(decisionBody, key, key);
  return signed.public_key;
}
// #endregion
