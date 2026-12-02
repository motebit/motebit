// Barrel for `@motebit/runtime`.
//
// Per root CLAUDE.md Conventions: "Export from `src/index.ts`". The class,
// config types, renderer, and tool registry each live in their own source
// file (one-class-per-file). This file re-exports them in the same order
// and shape the package has published since extraction began — any change
// visible through this barrel is a public-API event.

export { canonicalJson } from "./execution-ledger.js";
export {
  ATTACHED_READ_KINDS,
  ATTACHED_ACT_KINDS,
  resolveAttachedRead,
  resolveAttachedAct,
} from "./attached-surface.js";
export type { AttachedReadKind, AttachedActKind } from "./attached-surface.js";
export { getOrPinRelayKey, relayPinKey, verifyRelayMetadataForUrl } from "./relay-key-pin.js";
// The runtime's ONE delegation relay binding (`MotebitRuntime.bindRelay`).
export {
  sameRelay,
  sameRelayIdentity,
  isRelayChangedResult,
  RELAY_CHANGED_RESULT,
} from "./relay-binding.js";
export type { RelayBinding, RelayBindingSnapshot } from "./relay-binding.js";
// The runtime-owned plan-step adapter's inputs (design 4b §2): hooks, never a relay.
export type { PlanStepTransport, PollingPlanStepOptions } from "./plan-step-adapter.js";
export type { ApprovalRelayIdentity } from "@motebit/ai-core";
export type {
  RelayKeyPinStorage,
  RelayKeyPinDeps,
  RelayMetadataForUrlResult,
  RelayMetadataForUrlFailure,
  VerifyRelayMetadataForUrlOptions,
} from "./relay-key-pin.js";
export { performMigration } from "./migration-client.js";
export type { MigrationClientDeps, MigrationResult, MigrationStep } from "./migration-client.js";
export {
  executeCommand,
  executeRemoteCommand,
  cmdSelfTest,
  cmdWelcome,
  cmdResult,
  paidResultsNotice,
  COMMAND_DEFINITIONS,
  PlanExecutionVM,
  type CommandResult,
  type RelayConfig,
  type SelfTestConfig,
  type MintToken,
  type PlanSnapshot,
  type PlanEvent,
} from "./commands/index.js";
// The one answer to a relay-forwarded command_request, for every
// responder: verify, refuse the plaintext shape, open `sealed_args`,
// execute, seal the answer (spec/signed-request-envelope-v1.md §11).
export {
  answerAgentCommandFrame,
  agentCommandReplayKey,
  type AgentCommandFrame,
  type AgentCommandFrameResult,
  type AnswerAgentCommandDeps,
} from "./commands/remote-frame.js";
export {
  ProxySession,
  fetchProxyToken,
  DEFAULT_PROXY_BASE_URL,
  type ProxySessionAdapter,
  type ProxyTokenData,
  type ProxyProviderConfig,
} from "./proxy-session.js";
export type { GradientSnapshot, GradientStoreAdapter } from "./gradient.js";

// Re-export key types for consumers
export type {
  TurnResult,
  AgenticChunk,
  ReflectionResult,
  MotebitLoopDependencies,
} from "@motebit/ai-core";
export type { StreamingProvider } from "@motebit/ai-core";
export type { TaskRouterConfig, TaskType, ResolvedTaskConfig } from "@motebit/ai-core";

export { PLANNING_TASK_ROUTER } from "./runtime-config.js";

export type {
  MotebitState,
  BehaviorCues,
  ToolRegistry,
  ConversationMessage,
  AgentTrustRecord,
} from "@motebit/sdk";
export { AgentTrustLevel } from "@motebit/sdk";
export type { EventStoreAdapter } from "@motebit/event-log";
export type {
  MemoryStorageAdapter,
  CuriosityTarget,
  MemoryAuditResult,
  PhantomCertainty,
  MemoryConflict,
} from "@motebit/memory-graph";
export type { IdentityStorage } from "@motebit/core-identity";
export type { AuditLogAdapter } from "@motebit/privacy-layer";
export type {
  RenderAdapter,
  RenderFrame,
  InteriorColor,
  AudioReactivity,
} from "@motebit/render-engine/spec";
export type { RenderSpec } from "@motebit/sdk";
export { PolicyGate } from "@motebit/policy";
export type { PolicyConfig, MemoryGovernanceConfig, AuditLogSink } from "@motebit/policy";
export type {
  GoalExecutionManifest,
  ExecutionTimelineEntry,
  ExecutionStepSummary,
  DelegationReceiptSummary,
} from "@motebit/sdk";
export type {
  PlanChunk,
  StepDelegationAdapter,
  CollaborativeDelegationAdapter,
  HeldPlanStep,
  HeldPlanStepReason,
  PlanStepRelayIdentity,
} from "@motebit/planner";
export { describeHeldPlanStep } from "@motebit/planner";
export type { PlanStoreAdapter } from "@motebit/planner";
export { RelayDelegationAdapter } from "@motebit/planner";
export type { RelayDelegationConfig } from "@motebit/planner";
export type { GradientConfig, BehavioralStats, SelfModelSummary } from "./gradient.js";
export {
  computeGradient,
  computePrecision,
  gradientToMarketConfig,
  narrateEconomicConsequences,
  NEUTRAL_PRECISION,
  InMemoryGradientStore,
  summarizeGradientHistory,
  buildPrecisionContext,
} from "./gradient.js";
export { AgentGraphManager } from "./agent-graph.js";
export { createGoalsEmitter, checkGoalBudget } from "./goals.js";
export {
  createGoalRun,
  goalTextSensitivity,
  goalOutcomeSensitivity,
  goalTextPermittedAt,
  goalOutcomesPermittedAt,
  goalOutcomeLines,
  goalPlanOutcomes,
  sessionlessGoalSensitivity,
} from "./goal-run.js";
export type { GoalRunScope, GoalRunGoal, GoalRunOutcome } from "./goal-run.js";
export type {
  GoalsEmitter,
  GoalsEmitterDeps,
  GoalLifecycleStatus,
  GoalBudgetAxis,
  AxisCheckResult,
  BudgetCheckResult,
} from "./goals.js";

export { createComputerSessionManager, ComputerDispatcherError } from "./computer-use.js";
export type {
  ComputerSessionManager,
  ComputerSessionManagerDeps,
  ComputerSessionHandle,
  ComputerActionOutcome,
  ComputerDisplayInfo,
  ComputerPlatformDispatcher,
  ComputerGovernanceClassifier,
  ComputerApprovalFlow,
  UserInputForwardResult,
} from "./computer-use.js";
export {
  classifyCharacter,
  classifyKeyRole,
  pasteAuditDetail,
  urlAuditDetail,
  buildUserInputAuditDetail,
} from "./co-browse-input.js";
export { CloudBrowserDispatcher } from "./cloud-browser-dispatcher.js";
export type {
  CloudBrowserDispatcherOptions,
  PersistentCookieWire,
} from "./cloud-browser-dispatcher.js";
export {
  createRelayBackedSandboxTokenSource,
  SANDBOX_TOKEN_REFRESH_MARGIN_MS,
} from "./relay-sandbox-token-source.js";
export type {
  SandboxTokenSource,
  RelayBackedSandboxTokenSourceOptions,
} from "./relay-sandbox-token-source.js";
export { createCoBrowseControlMachine } from "./co-browse-control.js";
export type {
  CoBrowseControlMachine,
  CoBrowseControlMachineDeps,
  CoBrowseTransitionError,
  CoBrowseTransitionResult,
} from "./co-browse-control.js";
export { createComputerApprovalFlow } from "./computer-approval-shared.js";
export type {
  ApprovalRenderHost,
  CreateComputerApprovalFlowOptions,
} from "./computer-approval-shared.js";

export { InMemoryAgentTrustStore } from "./in-memory-agent-trust-store.js";
export type { RouteWeight } from "./agent-graph.js";

// Hardware-attestation peer flow — production fetcher for the runtime's
// `setHardwareAttestationFetcher` slot. Surfaces wire it once at runtime
// construction; without it, the peer-credential issuance hook is
// dormant. See `hardware-attestation-fetcher.ts` for the contract.
export {
  createRelayCapabilitiesFetcher,
  type RelayCapabilitiesFetcherConfig,
} from "./hardware-attestation-fetcher.js";
export type { HardwareAttestationFetcher } from "./agent-trust.js";

// Sovereign receipt exchange — protocol types, transport interface, and
// an in-memory reference implementation for tests and in-process demos.
// See sovereign-receipt-exchange.ts for the protocol definition.
export type {
  SovereignReceiptRequest,
  SovereignReceiptResponse,
  SovereignReceiptExchangeAdapter,
} from "./sovereign-receipt-exchange.js";
export { InMemoryReceiptExchangeHub } from "./sovereign-receipt-exchange.js";

// HTTP direct receipt exchange — pure peer-to-peer transport, no relay.
// Node-only (server side), fetch-based (client side). See
// http-receipt-exchange.ts for the wire format and usage.
export { createHttpReceiptExchange } from "./http-receipt-exchange.js";
export type { HttpReceiptExchange, HttpReceiptExchangeConfig } from "./http-receipt-exchange.js";

// Relay-mediated receipt exchange — the paved convenience tier,
// paralleling the HTTP direct transport as the sovereign floor.
// Best for NAT-bound, dynamic-IP, or intermittently-online motebits.
// Relay is a dumb pipe per CLAUDE.md "sync is the floor of legitimate
// centralization." See relay-receipt-exchange.ts for the protocol.
export { createRelayReceiptExchange } from "./relay-receipt-exchange.js";
export type { RelayReceiptExchange, RelayReceiptExchangeConfig } from "./relay-receipt-exchange.js";

// Composite receipt exchange — dual-transport routing with automatic
// fallback on transport-level errors, fail-fast on payee-level errors.
// The primitive that makes "HTTP direct first, relay-mediated fallback"
// trivial to configure. See composite-receipt-exchange.ts.
export { createCompositeReceiptExchange } from "./composite-receipt-exchange.js";
export type { CompositeReceiptExchange } from "./composite-receipt-exchange.js";

// === McpServerConfig (inlined to avoid importing Node-only @motebit/mcp-client) ===
// Credential/verifier interfaces imported from @motebit/sdk (canonical source).

export type {
  CredentialRequest,
  CredentialSource,
  VerifierConfigUpdates,
  VerificationResult,
  ServerVerifier,
} from "@motebit/sdk";

export type { McpServerConfig } from "./runtime-config.js";

// === Tool Registry ===
// `SimpleToolRegistry` lives in `./simple-tool-registry.js`. Re-exported so
// runtime consumers (desktop MCP manager, tests) keep a single import site.
export { SimpleToolRegistry } from "./simple-tool-registry.js";
export type { SensitivityToolGuard } from "./simple-tool-registry.js";
export { isOutboundSensitivityRefusal, outboundRefusedAt } from "./outbound-sensitivity.js";

// === Platform Adapter Interfaces ===
// Canonical definitions live in @motebit/sdk. Re-exported here for backward compatibility.

export type {
  ConversationStoreAdapter,
  StateSnapshotAdapter,
  KeyringAdapter,
  AgentTrustStoreAdapter,
  ServiceListingStoreAdapter,
  BudgetAllocationStoreAdapter,
  SettlementStoreAdapter,
  LatencyStatsStoreAdapter,
  StorageAdapters,
} from "@motebit/sdk";

export type { PlatformAdapters } from "./runtime-config.js";

// === Null Renderer (for CLI / headless) ===

export { NullRenderer } from "./null-renderer.js";

// === Runtime Configuration ===

export type { RuntimeConfig } from "./runtime-config.js";

// === Stream Chunk ===

export type { StreamChunk } from "./runtime-config.js";
export type { ToolActivityEvent } from "./streaming.js";

// === Operator Mode ===
// Canonical implementation in ./operator.ts. Re-exported here.

export type { OperatorModeResult } from "./operator.js";

// === In-Memory Storage Factory ===

export { createInMemoryStorage } from "./in-memory-storage.js";

// === MotebitRuntime ===

export {
  MotebitRuntime,
  SovereignTierRequiredError,
  ForeignTurnRefusedError,
  FOREIGN_REFUSAL_MESSAGE,
  DropTargetGovernanceRequiredError,
  slabTurnIdForRun,
} from "./motebit-runtime.js";
// #943 round 9: whose words a call runs, carried on the call path.
export { TurnPrincipal, OWNER_CALL } from "./turn-principal.js";
export type { ToolCall } from "./turn-principal.js";

// === Activity Tracking (Ring 1) ===
// Surface-agnostic derivation of what the agent is currently doing, as
// a short label. Every surface that shows "current activity" reads
// through these primitives. See ./activity.ts for the full module.

export { deriveStreamActivity, derivePlanActivity, ActivityTracker } from "./activity.js";
export type { ActivityLabel } from "./activity.js";
export { resolveProactiveAnchor } from "./proactive-anchor.js";
export type { ResolveProactiveAnchorArgs } from "./proactive-anchor.js";

// Slab ("Motebit Computer") — controller + bridge. See
// docs/doctrine/motebit-computer.md. Exposed so surfaces and tests
// consume the lifecycle controller and the cross-surface bridge as
// one public API. The render-side types (SlabItemSpec,
// SlabItemHandle, SlabItemPhase, SlabItemKind, EmbodimentMode) live
// in @motebit/render-engine; controller types here are runtime-layer.
export {
  createSlabController,
  defaultDetachPolicy,
  type SlabController,
  type SlabControllerDeps,
  type SlabItem,
  type SlabItemOutcome,
  type ToolSlabItemPayload,
  toolSlabItemInvocationId,
  type SlabState,
  type SlabAmbient,
  type SlabSubscriber,
  type ArtifactKindForDetach,
  type DetachDecision,
  type DetachPolicy,
  type TimeoutHandle,
} from "./slab-controller.js";
export {
  bindSlabControllerToRenderer,
  type SlabBridgeDeps,
  type SlabItemActions,
  type SlabRendererTarget,
} from "./slab-bridge.js";

// Delegator-client entry points. Surfaces consume these indirectly through the
// runtime (invokeCapability / delegate_to_agent → selectAndRunDelegation), but
// they are exported so a cross-package integration test can drive the real
// client submission against a live relay — the seam mocked-fetch unit tests
// cannot reach (see services/relay federation-e2e client↔relay integration).
export {
  selectAndRunDelegation,
  resolveAndSubmitP2pDelegation,
  resolveP2pPaymentRequest,
  exactPrice,
  submitP2pDelegation,
  retrieveDelegationResult,
  p2pPaymentConfirmerOf,
  paymentNoticeCopy,
  ignoreChunk,
} from "./relay-delegation.js";
export type {
  ConfirmP2pPayment,
  P2pPaymentConfirmation,
  SubmitRetryPolicy,
  BuildP2pPayment,
  P2pBroadcastHooks,
  SignedP2pTransaction,
  TaskRetrieval,
  RetrieveDelegationResultParams,
  SelectDelegationParams,
  ResolveAndSubmitP2pDelegationParams,
  ResolveP2pPaymentRequestParams,
  ResolveP2pPaymentRequestResult,
  SubmitP2pDelegationParams,
  DelegationResult,
  GrantedDelegationResult,
  DelegationError,
  DelegationErrorCode,
  RouteDegrade,
  ExactPrice,
  HireSelection,
  IsWorkerBlocked,
} from "./relay-delegation.js";
// The session paid-intent interlock (#435/#436) — enforced inside the shared
// submit chokepoint; exported for surfaces/tests that render or probe it.
// What a serving surface may offer another principal (#874): derived from
// `ToolDefinition.localOnly`, never from a per-surface name list.
export { isServedTool, servedToolNames } from "./serve-exposure.js";
export { TaskClaimCoordinator, TASK_CLAIM_GRANT_TIMEOUT_MS } from "./task-claim.js";
export type { TaskClaimCoordinatorOptions, TaskClaimEvent, TaskClaimFrame } from "./task-claim.js";
// Sovereign pay-forward (§9.1) is off until a worker's admission mode is
// discoverable (#887) — one gate, read by the runtime and the CLI.
export {
  SOVEREIGN_PAY_FORWARD_ENABLED,
  SOVEREIGN_PAY_FORWARD_DISABLED_MESSAGE,
  SovereignPayForwardDisabledError,
} from "./sovereign-pay-forward-gate.js";
export {
  PaidIntentLedger,
  InMemoryPaidIntentStore,
  SESSION_SUSPEND_THRESHOLD,
  isPaymentWithoutTaskId,
  type UnretrievedPayment,
  type PaidIntentVerdict,
} from "./paid-intent-ledger.js";
// #890: a goal whose last run left a paid outcome unknown does not re-fire.
export {
  paidResultsOwedByRun,
  paidResultsOwedByRuns,
  goalRunWindows,
  goalAwaitingResultMessage,
  type GoalRunWindow,
} from "./goal-run-hold.js";
// The deterministic surface-affordance entry point (chip tap / button →
// invokeCapability). Exported so an integration test can drive the REAL entry
// point against a live relay — the layer above selectAndRunDelegation, where
// the binding (relay, token source, pinned key) meets the rail's
// buildP2pPayment. Its relay comes from a binding accessor, never a config.
export { InvokeCapabilityManager } from "./invoke-capability.js";
export type {
  InvokeCapabilityDeps,
  InvokeCapabilityOptions,
  InvokeErrorChunk,
} from "./invoke-capability.js";
// The ONLY producer of `TurnContext.verifiedGrant` — the dispatch-layer
// verification chain (grant + token + revocation feed via
// @motebit/crypto's standing-delegation primitives) behind the policy
// gate's standing-authority invariant. Memory may point at a grant_id;
// only this verification IS authority. Gate: check-money-authority.
// Doctrine: docs/doctrine/memory-never-confers-authority.md.
export { verifyGrantForTurn, grantDelegateIs, grantDelegatorIs } from "./grant-verifier.js";
export type { VerifiedGrant, GrantPresenterIdentity } from "./grant-verifier.js";
// The R4 AND-composition's enforcer half — the only sanctioned
// composition of the blast-radius enforcer with live dispatch
// (gate check-ceiling-from-grant, #136).
export { createMoneyMeter } from "./money-meter.js";
export type { MoneyMeter, MeterVerdict } from "./money-meter.js";

// Remote command ingress verification — re-exported from
// @motebit/crypto for the surfaces (apps consume the product
// vocabulary, never Layer-0 crypto directly; check-app-primitives).
// Every command_request consumer verifies fail-closed before
// executeCommand. See docs/doctrine/daemon-desktop-unification.md
// increment 4.
export {
  verifyAgentCommandEnvelope,
  agentCommandAudience,
  AGENT_COMMAND_SEALED_CAPABILITY,
} from "@motebit/crypto";
export { deriveCommandFrameKey } from "@motebit/encryption";
export { CommandReplayGuard } from "./command-replay-guard.js";
export type { CommandReplayStore } from "./command-replay-guard.js";
export type { AgentCommandVerdict } from "@motebit/crypto";

// Slab projection policy + band narration (motebit-computer.md §"Not on the slab").
export { toolPolicy } from "./tool-policy.js";
export type { ToolPolicy, ToolProjection, ToolEndState } from "./tool-policy.js";
export { describeToolStep } from "./tool-narration.js";

// Durable tool-receipt sink (fail-closed record of every signed
// ToolInvocationReceipt; RuntimeConfig.toolReceiptSink).
export { InMemoryToolReceiptSink } from "./tool-receipt-sink.js";
export type { ToolReceiptSink } from "./tool-receipt-sink.js";

// Governed repo change — the ephemeral no-interior run and its frozen
// two-tool registry (docs/proposals/governed-repo-change-v1.md, step 2).
export * from "./repo-task/index.js";
