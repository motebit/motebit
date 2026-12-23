// Surface tension — the control plane of the agent.

export { classifyTool, isToolAllowed } from "./risk-model.js";
export { BudgetEnforcer, DEFAULT_BUDGET } from "./budget.js";
export type { BudgetConfig, BudgetCheckResult } from "./budget.js";
export {
  evaluateBlastRadius,
  freshGrantSpendState,
  canonicalizeCounterparty,
  spendCeilingFromGrant,
  InvalidSpendCeilingError,
  extractMoneyAction,
  InMemoryGrantSpendStore,
} from "./grant-blast-radius.js";
export type {
  GrantSpendCeiling,
  MoneyAction,
  GrantSpendState,
  BlastRadiusDenial,
  BlastRadiusDecision,
  BlastRadiusEvaluation,
  GrantSpendStore,
} from "./grant-blast-radius.js";
export { RedactionEngine } from "./redaction.js";
export {
  ContentSanitizer,
  INJECTION_DEFENSE_PROMPT,
  DIRECTIVE_DENSITY_THRESHOLD,
} from "./sanitizer.js";
export type { SanitizeResult } from "./sanitizer.js";
export {
  AuditLogger,
  InMemoryAuditSink,
  ChainedAuditSink,
  findUnresolvedActions,
  countCompletedActions,
} from "./audit.js";
export type { AuditLogSink, AuditStatsSince, ChainedAuditSinkOptions } from "./audit.js";
export { PolicyGate, DEFAULT_POLICY, OUTBOUND_REFUSED_LEDGER_REASON } from "./policy-gate.js";
export { FOREIGN_REFUSAL_MESSAGE } from "./foreign-refusal.js";
export type { PolicyConfig, ValidateOptions } from "./policy-gate.js";
export { MemoryGovernor, MemoryClass, DEFAULT_MEMORY_GOVERNANCE } from "./memory-governance.js";
export type { MemoryGovernanceConfig, MemoryDecision } from "./memory-governance.js";
export { computeReputationScore } from "./reputation.js";
export {
  dispatchRouting,
  applyBalanceFilter,
  formatRoutingChip,
  REFERENCE_ROUTING_POLICY,
} from "./auto-router.js";
export {
  BYOK_MODEL_CATALOG,
  buildByokCatalog,
  describeByokRoutingDecision,
  dispatchByokRouting,
  extractTaskShape,
  REFERENCE_BYOK_ROUTING_POLICY,
} from "./byok-router.js";
export {
  ON_DEVICE_MODEL_CATALOG,
  REFERENCE_LOCAL_SERVER_ROUTING_POLICY,
  buildOnDeviceCatalog,
  dispatchOnDeviceRouting,
} from "./on-device-router.js";
export {
  appendAuditEntry,
  verifyAuditChain,
  getChainHead,
  computeEntryHash,
  InMemoryAuditChainStore,
  GENESIS_HASH,
} from "./audit-chain.js";
export type { AuditEntry, AuditChainStore } from "./audit-chain.js";

// Re-export SDK types and enums used in the policy API
export { RiskLevel, DataClass, SideEffect } from "@motebit/protocol";
export {
  scopeDelta,
  postureDelta,
  grantRequiredDelta,
  spendOverageDelta,
  quorumShortfallDelta,
  terminalDelta,
} from "./authority-delta.js";
export type { AuthorityDelta } from "@motebit/protocol";
export type {
  ToolRiskProfile,
  PolicyDecision,
  TurnContext,
  ToolAuditEntry,
} from "@motebit/protocol";
