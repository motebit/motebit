// === MotebitRuntime ===
//
// The runtime hub. Every capability the interior owns (memory, identity,
// policy, delegation, sovereign payments, presence, planning, consolidation)
// lands on this class. It is deliberately large: consolidating the
// interior behind a single object is the whole point — surfaces hold a
// reference to one motebit and reach capabilities through it, not through
// a loose bag of singletons. Sibling managers (ConversationManager,
// CredentialManager, InvokeCapabilityManager, etc.) own their own state
// and receive runtime callbacks when they need them.

import type {
  MotebitState,
  BehaviorCues,
  ConversationMessage,
  ConversationStoreAdapter,
  ToolRegistry,
  ToolDefinition,
  ToolHandler,
  ToolResult,
  AgentTask,
  ExecutionReceipt,
  AgentTrustRecord,
  GoalExecutionManifest,
  AgentServiceListing,
  PrecisionWeights,
  KeyringAdapter,
  IntentOrigin,
  MotebitId,
  DeletionCertificate,
} from "@motebit/sdk";
import type { TokenAudience } from "@motebit/protocol";
import {
  signToolInvocationReceipt,
  hashToolPayload,
  signComputerSessionReceipt,
  hashComputerSessionActions,
} from "@motebit/crypto";
import type {
  ComputerSessionReceipt,
  SignableComputerSessionReceipt,
  ComputerSessionActionRecord,
} from "@motebit/sdk";
import {
  EventType,
  AgentTrustLevel,
  SensitivityLevel,
  rankSensitivity,
  maxSensitivity,
  isSensitivityLevel,
  RiskLevel,
  modelCapabilityTier,
} from "@motebit/sdk";
import type { SensitivityCleared } from "@motebit/sdk";
import type {
  ProviderMode,
  DropPayload,
  DropPayloadKind,
  SensitivityGateEntry,
  SensitivityGateFiredPayload,
  SecretRedactedFromEgressPayload,
  UserActionAttestation,
} from "@motebit/sdk";
import { resolveDropTarget } from "@motebit/sdk";
import { EMBODIMENT_MODE_CONTRACTS } from "@motebit/render-engine/spec";

/**
 * Thrown by the runtime's sensitivity gate when an AI call would
 * cross the `external AI` boundary while the session is tagged at
 * `medical | financial | secret`. CLAUDE.md privacy doctrine:
 * "Medical/financial/secret never reach external AI." The error fires
 * BEFORE any provider call, so no bytes leak — surfaces catch and
 * surface a "this turn requires on-device" UI affordance.
 *
 * The `code` field is the stable contract surfaces match against; the
 * `message` carries the human-readable form. `sessionSensitivity`
 * and `providerMode` are populated for telemetry / structured-error
 * displays. `providerMode === "unset"` means the surface didn't
 * declare via `setProviderMode` — fail-closed.
 */
export class SovereignTierRequiredError extends Error {
  readonly code = "SOVEREIGN_TIER_REQUIRED" as const;
  /**
   * Effective sensitivity tier the gate decided on. Composes
   * `sessionSensitivity` (set explicitly via `setSessionSensitivity`)
   * with the max sensitivity of slab items in `tier-bounded-by-source`
   * modes. When `effectiveSensitivity > sessionSensitivity`, the
   * elevation came from a user-fed perception (a dropped sensitive
   * snippet, an OCR-classified shared_gaze observation) — the user
   * dismisses the offending slab item OR switches to a sovereign
   * provider to clear the gate.
   */
  readonly effectiveSensitivity: SensitivityLevel;
  constructor(
    readonly sessionSensitivity: SensitivityLevel,
    readonly providerMode: ProviderMode | "unset",
    effectiveSensitivity?: SensitivityLevel,
    /**
     * The elevation came from the content being sent — a paused approval
     * or a plan produced at a higher tier (`raiseContentFloor`) — not
     * from a slab item.
     */
    elevatedByContent = false,
  ) {
    const effective = effectiveSensitivity ?? sessionSensitivity;
    const elevatedBySlab = effective !== sessionSensitivity;
    super(
      elevatedBySlab && elevatedByContent
        ? `Effective sensitivity "${effective}" (elevated from session "${sessionSensitivity}" by the content being sent — a paused approval or plan produced at that tier) requires sovereign (on-device) provider; current provider is "${providerMode}". Switch to an on-device provider to continue.`
        : elevatedBySlab
          ? `Effective sensitivity "${effective}" (elevated from session "${sessionSensitivity}" by a tier-bounded-by-source slab item) requires sovereign (on-device) provider; current provider is "${providerMode}". Dismiss the offending slab item or switch to an on-device provider to continue.`
          : `Session sensitivity "${sessionSensitivity}" requires sovereign (on-device) provider; current provider is "${providerMode}". Switch to an on-device provider or de-escalate session sensitivity to continue.`,
    );
    this.name = "SovereignTierRequiredError";
    this.effectiveSensitivity = effective;
  }
}

/**
 * The one refusal another principal ever sees (#943, #970) — from the privacy
 * gate and from the policy gate alike. `SovereignTierRequiredError` names the
 * owner's session tier and whether a sensitive slab item is open; a policy
 * denial names the owner's governance configuration (operator mode, the
 * allowed-domains list, the denylist). A stranger's `motebit_query` /
 * `motebit_task` must learn neither, so a foreign refusal gets THIS: one
 * fixed, content-free message, identical for every gate and every reason.
 * Defined in `@motebit/policy` so the MCP server's served doors speak the
 * same string; re-exported here, where it has always been exported.
 */
export { FOREIGN_REFUSAL_MESSAGE };

export class ForeignTurnRefusedError extends Error {
  readonly code = "FOREIGN_TURN_REFUSED" as const;
  constructor() {
    super(FOREIGN_REFUSAL_MESSAGE);
    this.name = "ForeignTurnRefusedError";
  }
}

/**
 * Thrown by `MotebitRuntime.feedPerception` when a `DropPayload` sets
 * `target` to `creature` or `ambient` before the per-target
 * governance UX has shipped.
 *
 * Doctrine — `motebit-computer.md` §"Three drop targets, three
 * governance scopes": each target carries different persistence and
 * governance, and shipping the gesture without the governance is the
 * silent-persistent-mutation failure mode the substrate exists to
 * prevent. Dimensionality is not the gate (a 2D scene can detect
 * the gesture via raycast pick); per-target governance UX is.
 *
 *   - `creature` needs a confirmation modal and a chosen mutation
 *     semantic (likely "stage as memory candidate awaiting next
 *     consolidation cycle"). Implementing creature-drop with
 *     slab-drop's governance posture is forbidden.
 *
 *   - `ambient` needs the workspace-scoped consultable-context store
 *     plus a retrieval-shaped API the motebit reaches into when a
 *     turn calls for it. Genuinely new infrastructure, not just UX.
 *     Ambient invariant: consultable, not automatic prompt context.
 *
 * The `code` field is the stable contract surfaces match against;
 * the `message` carries the human-readable form. Same fail-closed
 * pattern as `SovereignTierRequiredError`.
 */

export class DropTargetGovernanceRequiredError extends Error {
  readonly code = "DROP_TARGET_GOVERNANCE_REQUIRED" as const;
  constructor(readonly target: "creature" | "ambient") {
    super(
      target === "creature"
        ? `Drop target "creature" requires per-target governance UX (confirmation modal + chosen mutation semantic such as "stage as memory candidate") which has not yet shipped. Use "slab" (the v1 default) or omit the target field. See docs/doctrine/motebit-computer.md §"Three drop targets, three governance scopes."`
        : `Drop target "ambient" requires the workspace-scoped consultable-context store + retrieval-shaped API which has not yet shipped. Use "slab" (the v1 default) or omit the target field. Ambient invariant: consultable context, not automatic prompt context. See docs/doctrine/motebit-computer.md §"Three drop targets, three governance scopes."`,
    );
    this.name = "DropTargetGovernanceRequiredError";
  }
}

/**
 * Slab turn id formula — single source of truth for the wire shape
 * `slab-turn-${runId}`. Used both by `projectSlabForTurn`'s
 * `slab.openItem` call site and by adapters (goal fires today, peer
 * delegation receipts tomorrow) that need to navigate to a resting
 * slab item after the turn ends. Centralizing the template stops a
 * future rename from silently breaking surface-side navigation.
 *
 * Doctrine: `docs/doctrine/goal-results.md` §"The three categories"
 * — the resting `stream`/`mind` slab item is the today-render of a
 * goal artifact; the card's "View result" affordance resolves via
 * this id.
 */
export function slabTurnIdForRun(runId: string): string {
  return `slab-turn-${runId}`;
}

import { EventStore } from "@motebit/event-log";
import type { EventStoreAdapter } from "@motebit/event-log";
import {
  MemoryGraph,
  buildConsolidationPrompt,
  parseConsolidationResponse,
  embedText,
} from "@motebit/memory-graph";
import type {
  ConsolidationProvider,
  CuriosityTarget,
  MemoryAuditResult,
} from "@motebit/memory-graph";
import { auditMemoryGraph } from "@motebit/memory-graph";
import { StateVectorEngine } from "@motebit/state-vector";
import { BehaviorEngine } from "@motebit/behavior-engine";
import { IdentityManager } from "@motebit/core-identity";
import { PrivacyLayer } from "@motebit/privacy-layer";
import type { AuditLogAdapter } from "@motebit/privacy-layer";
import { assertSpeciesIntegrity } from "@motebit/policy-invariants";
import { SyncEngine, pushCompactionFloor, recordSyncIntent } from "@motebit/sync-engine";
import type { RenderAdapter } from "@motebit/render-engine/spec";
import { normalizeEmbodimentMode } from "@motebit/render-engine/spec";
import {
  runTurn,
  runTurnStreaming,
  TaskRouter,
  withTaskConfig,
  withStageTimeout,
  STAGE_TIMEOUTS_MS,
  StageTimeoutError,
  projectProviderClearance,
  derivedSensitivity,
  interiorEgressSensitivities,
  interiorEventsPermittedAt,
} from "@motebit/ai-core";
import type {
  StreamingProvider,
  MotebitLoopDependencies,
  TurnResult,
  TurnOptions,
  ReflectionResult,
  TaskType,
  ApprovalRelayIdentity,
} from "@motebit/ai-core";
import { OWNER_ACT, TurnDelegationReceipts } from "./turn-delegation-receipts.js";
import {
  TurnPrincipal,
  foreignLocalOnlyRefusal,
  OWNER_CALL,
  FOREIGN_SERVED_CALL,
} from "./turn-principal.js";
import type { ToolCall } from "./turn-principal.js";
import {
  OUTBOUND_REFUSED_REASON,
  isOutboundSensitivityRefusal,
  outboundRefusedAt,
  outboundSensitivityRefusal,
  ownerOutboundRefusalMessage,
} from "./outbound-sensitivity.js";
import type { TurnReceiptScope } from "./turn-delegation-receipts.js";
import { connectMcpServers } from "@motebit/mcp-client";
// `McpClientAdapter` is the structural shape we depend on. It's inlined here
// rather than imported from `@motebit/mcp-client` so the runtime's public
// type surface stays independent of mcp-client's class shape — consumers can
// pass any object that satisfies this interface, including test doubles.
/**
 * The loop's money prepare (`meterForLoop`): the meter's verdict shape, plus
 * a refusal's complete caller-facing text and ledger reason when the runtime
 * composes them (the early A0 refusal — principal-correct).
 */
type LoopMoneyMeter = (
  verifiedGrant: Parameters<MoneyMeter>[0],
  toolName: string,
  args: Record<string, unknown>,
) => Promise<{ allowed: boolean; denial?: string; refusal?: string; ledgerReason?: string }>;

/** What `loopDepsForTurn` rebinds per turn. */
type LoopDepsRebindableForEachTurn = {
  policyGate?: unknown;
  tools?: unknown;
  meterMoneyAction?: unknown;
};

type McpClientAdapter = {
  disconnect(): Promise<void>;
  isMotebit?: boolean;
  motebitType?: "personal" | "service" | "collaborative";
  serverName?: string;
  getTools?(): import("@motebit/sdk").ToolDefinition[];
};
import { PlanEngine, InMemoryPlanStore } from "@motebit/planner";
import type {
  PlanChunk,
  StepDelegationAdapter,
  CollaborativeDelegationAdapter,
  HeldPlanStep,
} from "@motebit/planner";
import type { PlanStoreAdapter } from "@motebit/planner";
import type { DeviceCapability } from "@motebit/sdk";
import {
  PolicyGate,
  MemoryGovernor,
  MemoryClass,
  DEFAULT_MEMORY_GOVERNANCE,
  ChainedAuditSink,
  classifyTool,
  InMemoryGrantSpendStore,
  FOREIGN_REFUSAL_MESSAGE,
} from "@motebit/policy";
import type { GrantSpendStore } from "@motebit/policy";
import {
  createMoneyMeter,
  createMoneyPrepare,
  wrapP2pPaymentWithMeter,
  type MoneyMeter,
  type MoneyPrepare,
} from "./money-meter.js";
import {
  InMemoryPaidIntentStore,
  PaidIntentLedger,
  isPaymentWithoutTaskId,
  type UnretrievedPayment,
} from "./paid-intent-ledger.js";
import {
  acknowledgementOf,
  relayChangedRefusal,
  relayIdentityOf,
  sameRelay,
  sameRelayIdentity,
  startsNewGeneration,
  RELAY_CHANGED_RESULT,
  type RelayBinding,
  type RelayBindingSnapshot,
} from "./relay-binding.js";
import { verifyGrantForTurn, grantDelegateIs, isProducedGrant } from "./grant-verifier.js";
import { PlanStepAdapterOwner, type PollingPlanStepOptions } from "./plan-step-adapter.js";
import {
  createMoneyCapabilityAuthority,
  isMoneyAdmissionRefusal,
  moneyAdmissionLedgerReason,
  moneyAdmissionRefusal,
  MoneyDecisionLedger,
} from "./money-capability.js";
import type { MoneyCapability, MoneyCapabilityAuthority } from "./money-capability.js";
import type { GrantPresenterIdentity } from "./grant-verifier.js";
import {
  SOVEREIGN_PAY_FORWARD_ENABLED,
  SovereignPayForwardDisabledError,
} from "./sovereign-pay-forward-gate.js";
import {
  p2pPaymentConfirmerOf,
  fetchSignedRelayFeeRate,
  railSpendRefusedOf,
  resolveAndSubmitP2pDelegation,
  resolveP2pPaymentRequest,
  retrieveDelegationResult,
  type GrantedDelegationResult,
  type TaskRetrieval,
  type WorkerSelector,
} from "./relay-delegation.js";
import type { PolicyConfig, MemoryGovernanceConfig, AuditLogSink } from "@motebit/policy";
import { base58Encode, toMicro, fromMicro } from "@motebit/protocol";
import type {
  SovereignWalletRail,
  SovereignSendResult,
  MerkleTreeVersion,
} from "@motebit/protocol";
import {
  verifyExecutionReceipt,
  signSovereignPaymentReceipt,
  hexToBytes,
} from "@motebit/encryption";
import { InMemoryGradientStore } from "./gradient.js";
import { InMemoryAgentTrustStore } from "./in-memory-agent-trust-store.js";
import { AgentGraphManager } from "./agent-graph.js";
import { SecretRedactingProvider } from "./secret-redacting-provider.js";
import { CredentialManager } from "./credential-manager.js";
import { readLatestHardwareAttestationClaim } from "./hardware-attestation-projection.js";
import { readLatencyStats } from "./latency-stats-projection.js";
import { scoreAttestation, rankWorkersWithBasis, topScoreTie } from "@motebit/semiring";
import type { RoutingDecisionBasis } from "@motebit/semiring";
import { PlanExecutionManager } from "./plan-execution.js";
import { createGoalRun } from "./goal-run.js";
import type { GoalRunScope, GoalRunGoal } from "./goal-run.js";
import { createGoalsEmitter, type GoalsEmitter, type GoalLifecycleStatus } from "./goals.js";
import { createMemoryFormationQueue, type MemoryFormationQueue } from "./memory-formation-queue.js";
import { createIdleTickController, type IdleTickController } from "./idle-tick.js";
import { formMemoriesFromCandidates } from "@motebit/memory-graph";
import { setOperatorMode, setupOperatorPin, resetOperatorPin } from "./operator.js";
import {
  bumpTrustFromReceipt as _bumpTrustFromReceipt,
  recordAgentInteraction as _recordAgentInteraction,
} from "./agent-trust.js";
import { resolveAttachedRead, resolveAttachedAct } from "./attached-surface.js";
import { ConversationManager } from "./conversation.js";
import { GradientManager } from "./gradient-manager.js";
import { InteractiveDelegationManager } from "./interactive-delegation.js";
import { InvokeCapabilityManager, type InvokeCapabilityOptions } from "./invoke-capability.js";
import { StreamingManager } from "./streaming.js";
import type { InteractiveDelegationConfig } from "./interactive-delegation.js";

import { performReflection, runReflectionSafe } from "@motebit/reflection";
import type { ReflectionDeps } from "@motebit/reflection";
import { PresenceController } from "./presence.js";
import { ScopedToolRegistry } from "./scoped-tool-registry.js";
import {
  createSlabController,
  type SlabController,
  type SlabItemOutcome,
  type ToolSlabItemPayload,
} from "./slab-controller.js";
import { DropDispatcher, type DropHandler, classifyToolResult } from "./perception.js";
import { toolPolicy } from "./tool-policy.js";
import { describeToolStep } from "./tool-narration.js";
import {
  runConsolidationCycle,
  type ConsolidationCycleConfig,
  type ConsolidationCycleResult,
} from "./consolidation-cycle.js";
import {
  signConsolidationReceipt,
  signConsolidationMutationManifest,
  consolidationReceiptDigest,
  consolidationContentDigest,
  signContentArtifact,
  signRoutingTranscript,
  bytesToHex as cryptoBytesToHex,
  type ContentArtifactManifest,
} from "@motebit/crypto";
import type { RoutingDecisionTranscript } from "@motebit/protocol";
import type { ConsolidationMutationCommitment } from "@motebit/sdk";
// `GOAL_RESULT_ARTIFACT` is re-exported via `@motebit/sdk` per the sdk
// CLAUDE.md re-export rule — every protocol type accessible through sdk.
import { GOAL_RESULT_ARTIFACT } from "@motebit/sdk";
import { buildMerkleTree, canonicalLeaf } from "@motebit/encryption";
import type { ConsolidationAnchor, ConsolidationReceipt, ChainAnchorSubmitter } from "@motebit/sdk";
import type { AgentTrustDeps } from "./agent-trust.js";
import {
  handleAgentTask as handleAgentTaskFn,
  absorbDelegationReceipts,
} from "./agent-task-handler.js";
import type { AgentTaskHandlerDeps } from "./agent-task-handler.js";
import type {
  GradientSnapshot,
  GradientStoreAdapter,
  BehavioralStats,
  SelfModelSummary,
} from "./gradient.js";
import type {
  StateSnapshotAdapter,
  AgentTrustStoreAdapter,
  ServiceListingStoreAdapter,
  LatencyStatsStoreAdapter,
} from "@motebit/sdk";
import type {
  McpServerConfig,
  PlatformAdapters,
  RuntimeConfig,
  StreamChunk,
} from "./runtime-config.js";
import { SimpleToolRegistry } from "./simple-tool-registry.js";

/** The tree-hash version the consolidation-anchor producer emits — RFC 6962
 *  §2.1 leaf/node domain separation (`0x00` leaf tag, `0x01` node tag). Per
 *  `docs/doctrine/merkle-tree-hash-versioning.md` (PR5), the consolidation
 *  anchor is the fourth v2 producer. The version rides the emitted
 *  `ConsolidationAnchor` object itself (the self-describing event-log record),
 *  so backward-compat is automatic: anchors emitted before this flip carry no
 *  field ⇒ absent ⇒ `merkle-sha256-plain-v1`, and `verifyConsolidationAnchor`
 *  resolves each anchor's own version standalone. */
const CONSOLIDATION_TREE_HASH_VERSION: MerkleTreeVersion = "merkle-sha256-rfc6962-v2";

/** Tools the runtime allows during a tending cycle, regardless of user
 *  config. The proactive scope intersects user opt-in WITH this set, so a
 *  user who allowlists a side-effecting tool by mistake still cannot have
 *  it fire proactively. Memory mutations are always safe (atomic writes,
 *  reversible via tombstone). Surface-output tools are deliberately
 *  excluded. The list is small and known. */
const TENDING_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "form_memory",
  "rewrite_memory",
  "prune_memory",
  "search_conversations",
]);

/** Default catch-up window for `catchUpConsolidationIfOverdue` — one hour.
 *  See `RuntimeConfig.proactiveCatchUpMaxAgeMs`. */
const DEFAULT_PROACTIVE_CATCH_UP_MAX_AGE_MS = 60 * 60 * 1000;

// Slab-projection policy for tool calls (kind × mode × endState per
// tool name) lives in `./tool-policy.ts`. See that file for the
// doctrine mapping; this module is a consumer.

/** Below this per-hop cost (USD), explore at full strength — a bad pick is nearly free. */
const EXPLORE_STAKES_FLOOR_USD = 0.1;
/** At/above this per-hop cost (USD), pure exploit — a dollar hop is worth getting right. */
const EXPLORE_STAKES_CEIL_USD = 1.0;

/**
 * Map a delegation hop's monetary stakes to exploration strength ∈ [0,1]:
 * full exploration below ~$0.10 (micro-priced capabilities), ramping linearly
 * to pure exploit by ~$1.00. "Explore where mistakes are cheap" — you buy
 * information about a newcomer where a bad pick barely costs anything, and never
 * gamble a high-value hop on an unproven worker. See
 * docs/doctrine/exploration-as-market-vitality.md § "Explore where mistakes are cheap".
 */
export function explorationStrengthForStakes(costUsd: number): number {
  if (!(costUsd > EXPLORE_STAKES_FLOOR_USD)) return 1; // ≤ floor (or NaN/negative) → full explore
  if (costUsd >= EXPLORE_STAKES_CEIL_USD) return 0;
  return (
    1 - (costUsd - EXPLORE_STAKES_FLOOR_USD) / (EXPLORE_STAKES_CEIL_USD - EXPLORE_STAKES_FLOOR_USD)
  );
}

/** Options accepted by {@link MotebitRuntime.recallMemoriesForTool} — the
 *  `recall_memories` tool's search backend. Mirrors `@motebit/tools`'
 *  `RecallMemoriesOptions` structurally (the runtime does not depend on tools). */
export interface ToolRecallOptions {
  limit: number;
  asOf?: number;
  includeExpired?: boolean;
}

/** One recalled memory as the `recall_memories` tool consumes it. `supersededAt`
 *  (a node's `valid_until`) is present iff the belief has been invalidated. */
export interface ToolRecallResult {
  content: string;
  confidence: number;
  supersededAt?: number;
}

/** One event as the `list_events` tool consumes it ({@link MotebitRuntime.queryEventsForTool}). */
export interface ToolEventResult {
  event_type: string;
  timestamp: number;
  payload: Record<string, unknown>;
}

/**
 * A short random suffix that never throws.
 *
 * `crypto.randomUUID` is secure-context-only in browsers and arrives
 * late in some React Native bundles. This runs in a class-field
 * initializer on every surface, halt wired or not, so an unguarded call
 * would turn a missing API into a runtime that cannot be constructed at
 * all. Same guard `invokeLocalTool` already uses for its invocation id.
 */
function randomSuffix(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
}

/**
 * How long one halt stopper may take before the acknowledgement records
 * that it did not finish. Generous — a stopper aborts in-flight work, it
 * does not wait for it — but bounded, because honoring is serialized.
 */
const HALT_STOPPER_TIMEOUT_MS = 10_000;

/**
 * How long compaction waits for a `syncConfigured` provider's answer (#962
 * P3). Past it the answer is "configured" (fail closed): compaction deletes
 * nothing this time rather than hanging on a provider that never settles.
 */
const SYNC_CONFIGURED_TIMEOUT_MS = 3_000;

export class MotebitRuntime {
  readonly motebitId: string;
  readonly state: StateVectorEngine;
  readonly behavior: BehaviorEngine;
  readonly events: EventStore;
  readonly memory: MemoryGraph;
  readonly identity: IdentityManager;
  readonly privacy: PrivacyLayer;
  readonly auditLog: AuditLogAdapter;
  readonly sync: SyncEngine;
  /**
   * Goal-lifecycle emitter — the single authorship site for every
   * `goal_*` event shape pinned by `spec/goal-lifecycle-v1.md`. Surfaces
   * (CLI, desktop, mobile, web) call `runtime.goals.*` instead of
   * constructing payloads inline. See `packages/runtime/src/goals.ts`.
   */
  readonly goals: GoalsEmitter;
  private _goalStatusResolver: ((goalId: string) => GoalLifecycleStatus) | null = null;
  /**
   * Background memory-formation queue. Populated only when
   * `RuntimeConfig.deferMemoryFormation === true`; otherwise inert.
   * Single-lane (graph-state ordering required). See
   * `memory-formation-queue.ts` for the design rationale.
   */
  readonly memoryFormation: MemoryFormationQueue;
  private _deferMemoryFormation: boolean;
  private _skillSelector: import("@motebit/sdk").SkillSelectorHook | null = null;
  /**
   * Proactive idle-tick scheduler. Non-null only when
   * `RuntimeConfig.proactiveTickMs` was set at construction time.
   * Starts on `runtime.start()`, stops on `runtime.stop()`. See
   * `idle-tick.ts`.
   */
  private _idleTick: IdleTickController | null = null;
  /** Unix ms timestamp of the last user-sent message, or null. */
  private _lastUserMessageAt: number | null = null;
  /**
   * Unix ms marking the start of the current conversation window.
   * Stamped at construction, re-stamped from the injected clock in
   * `init()` (boot) and `resetConversation()` (new conversation), so
   * it tracks the boundary the user perceives, not runtime uptime.
   * Feeds the `[Now]` block's `Memory:` line — memories created
   * at/after this mark are "formed this session," the typed
   * contradiction to "yes, I'm forming memories" when nothing has.
   */
  private _sessionStartedAt: number = Date.now();
  /**
   * Unix ms `finished_at` of the last consolidation cycle that ran, or null.
   * Governance bound on default-on consolidation: the cycle's unconditional
   * reflection LLM call is skipped when no new user message has landed since
   * this timestamp — otherwise an idle motebit would fire a reflection every
   * idle interval indefinitely (wasteful even on a user's own BYOK key). New
   * turns re-arm it. Prune/flush (retention, no LLM) and cluster consolidation
   * (work-gated by candidate count) still run every cycle regardless. */
  private _lastConsolidationCycleAt: number | null = null;
  /** True when `proactiveAction: "consolidate"` was configured — gates the
   *  one-shot startup catch-up. */
  private _proactiveConsolidationEnabled = false;
  /** Catch-up window in ms (see `proactiveCatchUpMaxAgeMs`). */
  private _proactiveCatchUpMaxAgeMs = DEFAULT_PROACTIVE_CATCH_UP_MAX_AGE_MS;
  /**
   * The user-typed-intent attestation accompanying the in-flight
   * `sendMessageStreaming` turn, if any. Set when the surface
   * passes `options.userActionAttestation` (typed-and-sent chat
   * messages on web/desktop/mobile), cleared in the turn's
   * `finally` block. Read by tools that need to distinguish
   * user-driven turns from proactive idle work — `request_control`
   * uses it to auto-grant control handoffs that originate inside
   * the same gesture as the user's message, since re-confirming
   * what the user just typed violates the doctrine "do not confirm
   * what the user can already see" (`CLAUDE.md` § UI). Proactive
   * paths (`generateActivation`, idle-tick consolidation) never
   * set this, so they fail closed to the explicit prompt band.
   */
  private _currentTypedIntent: UserActionAttestation | null = null;
  policy: PolicyGate;
  /** R4 money meter (AND-composition enforcer half) — see money-meter.ts. */
  private moneyMeter: MoneyMeter;
  /**
   * Paid-intent interlock (#435/#436): while a paid delegation's payment
   * has settled onchain without delivering a result, a duplicate hire
   * refuses BEFORE broadcast — mechanically, on the loop path, the
   * deterministic `invokeCapability` path and the granted path. Backed by
   * the surface's `paidIntentStore` when it has one, so the refusal and
   * the "result waiting" notice survive a restart (#874); in-memory
   * otherwise. Assigned in the constructor (needs `motebitId`).
   */
  private readonly _paidIntentLedger: PaidIntentLedger;
  /**
   * The ONE delegation relay binding (`relay-binding.ts`; design
   * runtime-relay-binding rev 6). Every delegation call — a relay tool
   * execution, a tap, a granted spend, a result retrieval, a credential
   * submission — reads one snapshot of it when it starts and sends every
   * tokened request to that snapshot's relay. Nothing else in the runtime
   * holds a relay URL, token source or relay key for delegation
   * (`check-runtime-single-relay-binding`). Null while unbound.
   */
  private _relayBinding: RelayBindingSnapshot | null = null;
  /**
   * Bumped when the binding changes what an approval was decided under (the
   * relay, its key, a bound path) and on every unbind. A paused call records
   * it; the approved call runs only under the same generation.
   */
  private _relayGeneration = 0;
  /**
   * The current turn's verified standing authority (null between turns
   * and on grantless turns). Set only from `verifyGrantForTurn`'s output
   * (or the loop-threaded verifiedGrant option), read by the rail seam
   * for late-bound metering, cleared unconditionally in the turn finally.
   */
  private _activeTurnGrant: NonNullable<
    import("@motebit/protocol").TurnContext["verifiedGrant"]
  > | null = null;
  memoryGovernor: MemoryGovernor;
  /**
   * The FIXED peer floor (#956 D1): the governor every peer memory write
   * (`storePeerMemory`) is evaluated under. Built from the defaults with
   * secret rejection on, never from the owner's governance config, and
   * never swapped by `updateMemoryGovernance` — a stranger's write must not
   * inherit the owner's relaxations of their own memory.
   */
  private readonly peerMemoryGovernor = new MemoryGovernor({
    ...DEFAULT_MEMORY_GOVERNANCE,
    rejectSecrets: true,
  });

  private renderer: RenderAdapter;
  private provider: StreamingProvider | null;
  private loopDeps: MotebitLoopDependencies | null = null;
  private conversation: ConversationManager;
  private conversationStore: ConversationStoreAdapter | null;
  /**
   * #943: delegation receipts are attributed AT CAPTURE to the context that
   * made the call (see `turn-delegation-receipts.ts`). The single-writer
   * hold (`_isProcessing`) is what makes a turn a turn, so raising it opens
   * that turn's collector and lowering it closes it. A turn's loop deps
   * pass the turn's key into every tool execute (`loopDepsForTurn`); every
   * other caller is an owner door and defaults to the owner's record. A
   * task's receipt embeds only the hires its OWN turn made; the owner's
   * hires — including a concurrent out-of-turn call made while a task holds
   * the turn — never cross into another principal's signed receipt.
   */
  private readonly turnReceipts = new TurnDelegationReceipts((entries) => {
    // The owner record's consumer: credit the owner's hires (trust, chain
    // trust, graph edges, latency), attributed to the owner — never
    // through a customer's task.
    void absorbDelegationReceipts(this.agentTaskDeps, entries, {
      requireVerifiable: true,
    }).catch((err: unknown) => {
      this._logger.warn("owner delegation receipt intake failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  });
  private _turnReceiptKey: symbol | null = null;
  private _turnReceiptScope: TurnReceiptScope | null = null;
  private _processing = false;
  private get _isProcessing(): boolean {
    return this._processing;
  }
  private set _isProcessing(value: boolean) {
    if (value && !this._processing) {
      const { key, scope } = this.turnReceipts.open();
      this._turnReceiptKey = key;
      this._turnReceiptScope = scope;
    } else if (!value && this._processing && this._turnReceiptKey != null) {
      const key = this._turnReceiptKey;
      this._turnReceiptKey = null;
      this._turnReceiptScope = null;
      this.turnReceipts.close(key);
      // Turn end: every decided money entry is discarded — an entry decided
      // in this turn and never executed (an abort at the `calling` yield, an
      // unregister, a refused dispatch) never becomes authority in a later
      // turn. Not a refund: nothing was committed (the guard commits).
      this.#moneyDecisions.discardDecided();
    }
    this._processing = value;
  }
  private _isFirstConversation = false;
  private latestCues: BehaviorCues = {
    hover_distance: 0.4,
    drift_amplitude: 0.02,
    glow_intensity: 0.3,
    eye_dilation: 0.3,
    smile_curvature: 0,
    speaking_activity: 0,
  };
  private stateSnapshot?: StateSnapshotAdapter;
  private compactionThreshold: number;
  /** The local event store adapter the sync engines push from — keys the #962 compaction floor. */
  private readonly localEventStore: EventStoreAdapter;
  /** The host's word on whether a relay is configured (#962; `RuntimeConfig.syncConfigured`). */
  private readonly syncConfigured: RuntimeConfig["syncConfigured"];
  /** This process's sync-intent write (#962 round 5; never rejects). */
  private readonly syncIntentWrite: Promise<void>;
  private running = false;
  private toolRegistry: SimpleToolRegistry;
  /**
   * Mints the single-use money capability the registry demands for an
   * R4_MONEY tool. ECMAScript-private: no code outside this class can reach
   * it (not by bracket access, not by subclassing), and every caller below
   * mints only after a decision for THAT call. See `money-capability.ts`.
   */
  readonly #mintMoney: Pick<
    MoneyCapabilityAuthority,
    "mintMetered" | "mintLate" | "mintHumanApproved" | "isLive" | "guard"
  >;
  /**
   * The grant-spend store, shared by the committing meter (`moneyMeter`, the
   * late seam) and the registry-path admission (`moneyPrepare` + the money
   * guard's `tryConsumeSync`): one store, one ceiling.
   */
  readonly #grantSpendStore: GrantSpendStore;
  /** Phase 1 of registry-path money admission (consumes nothing). */
  private moneyPrepare: MoneyPrepare;
  /**
   * This runtime's identity public key (hex), captured from the configured
   * signing keys and dropped by `clearSigningKeys`. A grant verifies here only
   * when its delegator IS this identity — id and key — so without it no grant
   * confers authority (fail closed).
   */
  #identityPublicKeyHex: string | null = null;
  /** The loop's gate decisions on money calls, keyed by exact call. */
  readonly #moneyDecisions = new MoneyDecisionLedger();
  /** Presence-scoped view onto `toolRegistry`. Filters tool visibility +
   *  execution when presence ≠ responsive. The AI loop reads this; the
   *  underlying registry is mutated through `toolRegistry` directly. */
  private scopedToolRegistry: ScopedToolRegistry;
  /** Operational mode state machine. Public so surfaces can subscribe. */
  readonly presence: PresenceController;
  /**
   * Slab controller — the "Motebit Computer" lifecycle orchestrator.
   * Projects the runtime's stream / tool-call / plan-step events into
   * typed `SlabItem*` lifecycle events the surface layer can diff and
   * render. Public so the surface startup path can bind it to its
   * render adapter via `bindSlabControllerToRenderer(...)`. See
   * `docs/doctrine/motebit-computer.md`.
   */
  readonly slab: SlabController;
  /**
   * Drop dispatcher — routes typed `DropPayload` events from direct
   * gestures (drag-drop on web/desktop, pinch-throw on spatial) to
   * per-kind handlers. v1 default handlers create slab items the user
   * sees on drop. Surfaces / extensions can replace handlers via
   * `registerDropHandler`. See `docs/doctrine/motebit-computer.md`
   * §"Perception input — drop kinds and handlers."
   */
  private readonly dropDispatcher: DropDispatcher;
  /** Allowed proactive capability names. Empty by default — fail-closed
   *  sovereign default. User opts in explicitly via runtime config. */
  private _proactiveCapabilities: ReadonlySet<string>;
  /** #501 — config override: offer R4_MONEY tools to minimal-tier models. */
  private _offerMoneyToolsToMinimalModels: boolean;
  /** Auto-anchor policy; null when disabled. Stored by reference so the
   *  submitter can be rotated by the surface without re-constructing the
   *  runtime. */
  private _proactiveAnchor: RuntimeConfig["proactiveAnchor"] | null = null;
  private mcpAdapters: McpClientAdapter[] = [];
  private mcpConfigs: McpServerConfig[];
  /** Maps tool names to motebit server names (only for motebit MCP adapters). */
  private motebitToolServers = new Map<string, string>();
  private interactiveDelegation!: InteractiveDelegationManager;
  /**
   * Deterministic `invokeCapability` primitive — the surface-determinism
   * path. Constructed once; a tap runs only while the binding has
   * `invokeCapability: true`. Surfaces (chip tap, slash command, scene
   * click, voice opt-in) consume this via `MotebitRuntime.invokeCapability`.
   * See `docs/doctrine/surface-determinism.md`.
   */
  private invokeCapabilityManager!: InvokeCapabilityManager;
  private keyring: KeyringAdapter | null;
  private toolAuditSink?: AuditLogSink;
  private externalToolSources = new Map<string, string[]>();
  private planStore: PlanStoreAdapter;
  private planEngine: PlanEngine;
  /**
   * The runtime-owned plan-step adapter, built from the binding by
   * `bindRelay` and aborted by `unbindRelay` / a new generation (design 4b
   * §2; `plan-step-adapter.ts`). Holds an accessor to the binding, never a
   * relay of its own.
   */
  private _planStepAdapter!: PlanStepAdapterOwner;
  private _localCapabilities: DeviceCapability[] = [];
  private taskRouter: TaskRouter | null;
  private streaming!: StreamingManager;
  private gradientStore: GradientStoreAdapter;
  private gradientManager!: GradientManager;
  private agentTrustStore: AgentTrustStoreAdapter | null;
  private serviceListingStore: ServiceListingStoreAdapter | null;
  private latencyStatsStore: LatencyStatsStoreAdapter | null;
  private agentGraph: AgentGraphManager;
  private _signingKeys: { privateKey: Uint8Array; publicKey: Uint8Array } | null;
  /**
   * Bounded buffer of recently minted routing-decision transcripts
   * (docs/doctrine/routing-decision-transcript.md — minted always, retained
   * locally, egressed on dispute or owner choice, never broadcast). The
   * `getRecentApprovalDecisions()` buffer-and-getter shape.
   */
  private _recentRoutingTranscripts: RoutingDecisionTranscript[] = [];
  /**
   * Sovereign Solana wallet rail. Null when the runtime has no signing keys
   * or the caller did not configure a Solana rail. When present, exposes
   * the motebit's onchain address, balance, and USDC send capability via
   * `getSolanaAddress`, `getSolanaBalance`, and `sendUsdc`.
   */
  private _solanaWallet: SovereignWalletRail | null = null;
  /**
   * Sovereign receipt exchange transport. Null when no transport is
   * configured — in that state, the runtime can still send USDC via
   * the Solana rail, but cannot get a trust-bearing receipt back from
   * the counterparty. Receipts produced via this transport flow into
   * the trust loop the same way relay-mediated receipts do.
   */
  private _receiptExchange:
    import("./sovereign-receipt-exchange.js").SovereignReceiptExchangeAdapter | null = null;
  private credentialManager!: CredentialManager;
  private credentialStore: import("@motebit/sdk").CredentialStoreAdapter | null = null;
  private planExecution!: PlanExecutionManager;
  private approvalStore: import("@motebit/sdk").ApprovalStoreAdapter | null = null;
  private haltStore: import("@motebit/sdk").HaltStoreAdapter | null = null;
  /** Held so a policy-config swap cannot drop it. See `updatePolicyConfig`. */
  private runEvidenceSink: import("@motebit/sdk").RunEvidenceSink | null = null;

  /**
   * Record an evidence pointer without letting its failure reach the
   * work it describes.
   *
   * The store raises rather than swallowing a bad write, because a
   * silently missing pointer is precisely what this record must never
   * have. That choice is only safe if every caller absorbs the throw:
   * unguarded, a locked database while writing a POINTER would abort the
   * turn whose tool had already run, leaving the execution ledger open
   * and the goal held behind a human. A loud log is not silence, and it
   * costs nothing that matters.
   */
  private recordEvidenceSafely(
    ctx: { turnId: string; runId?: string },
    decision: import("@motebit/sdk").PolicyDecision,
    tool: string,
    result: import("@motebit/sdk").ToolResult,
  ): void {
    try {
      this.policy.recordEvidence(ctx, decision, tool, result);
    } catch (err: unknown) {
      this._logger.warn(
        `[runtime] evidence not recorded for ${tool}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  /**
   * What the executor does when a halt must be honored. Each listener
   * stops what it owns and returns a description of what it stopped —
   * those descriptions become the halt's acknowledgement, so the record
   * says what stopping actually entailed rather than merely that it
   * happened. A process with no listeners still acknowledges: the halt
   * is recorded and nothing of this runtime's was running.
   */
  private haltListeners = new Set<
    (halt: import("@motebit/sdk").HaltRequest) => string | Promise<string>
  >();
  /**
   * Serializes `honorHalts`. Two callers are ordinary now that the
   * daemon honors halts on its own interval (outside its tick guard, so
   * a stop can interrupt work in progress) while a remote `halt`
   * command honors inline. Without this, both read the same
   * un-acknowledged halt, both run the stoppers, and both emit
   * `HaltAcknowledged` — two "it stopped" events for one stop, in the
   * log that exists to be the honest record of exactly that. Callers
   * queue rather than share a result: a halt written after another pass
   * began still gets a pass of its own.
   */
  private honorQueue: Promise<void> = Promise.resolve();
  /**
   * Identifies THIS EXECUTOR, not this device. A machine can run
   * `motebit run` and `motebit serve` at once — same device id, same
   * database, different unattended work — and each must honor a halt
   * for itself. Keying acknowledgement by device would let whichever
   * process got there first mark the halt honored for both, after which
   * the other skipped it and kept working.
   *
   * An executor is a ROLE, not a process lifetime. A long-lived surface
   * passes a stable id (`setHaltExecutorId`) so a daemon that restarts
   * three times overnight is still one executor — otherwise every
   * restart re-honors the same active halt, appends another
   * acknowledgement row, and `halt-status` reports "3 processes
   * stopped" on a machine that only ever ran one. That is the same
   * over-reporting the per-halt acknowledgement column was removed for.
   *
   * The default is per-process, which is the honest id for a surface
   * that really is one of many short-lived ones (a REPL session).
   */
  private executorId = `${typeof process !== "undefined" && process.pid != null ? process.pid : "x"}-${randomSuffix()}`;
  private _signingKeysErased = false;
  private _logger: { warn(message: string, context?: Record<string, unknown>): void };
  /**
   * Device ID used on any artifact this runtime signs — ExecutionReceipt,
   * ToolInvocationReceipt, sovereign payment receipt. Defaults to
   * `"runtime-default"` when unset, matching the legacy behavior of the
   * explicit `opts.deviceId` fallback on the agent-task handler.
   */
  private _deviceId: string;
  /**
   * Clock source for receipt timestamps; threaded into
   * `AgentTaskHandlerDeps.clock`. Undefined means default `Date.now`.
   * Sourced from `RuntimeConfig.clock` at construction.
   */
  private _clock?: () => number;
  /**
   * Optional sink for signed per-tool-call receipts. When set, the
   * streaming manager fires this once per matched calling→done pair
   * after composing + signing the receipt. Wired through from
   * `RuntimeConfig.onToolInvocation` at construction time; the
   * slab projection + panels + telemetry subscribe here to populate
   * the per-call audit trail the user sees while the motebit works.
   */
  private _onToolInvocation:
    ((receipt: import("@motebit/crypto").SignableToolInvocationReceipt) => void) | null;
  /** Durable, fail-closed receipt record (`RuntimeConfig.toolReceiptSink`); null when not wired. */
  private _toolReceiptSink: import("./tool-receipt-sink.js").ToolReceiptSink | null;
  /**
   * Live activity sink for slab items in virtual_browser mode and
   * any other surface that needs the raw args/result alongside the
   * signed audit trail. Ephemeral by contract — consumers must not
   * persist the payload beyond the call.
   */
  private _onToolActivity: ((event: import("./streaming.js").ToolActivityEvent) => void) | null;
  /** Surface sink for signed human-consent decisions (the "approve" band artifact). */
  private _onApprovalDecision:
    ((decision: import("@motebit/crypto").ApprovalDecision) => void) | null;
  /**
   * receipts-1 — in-memory buffer of recent signed
   * `ToolInvocationReceipt`s, capped at `RECEIPTS_BUFFER_CAP`.
   * Populated by every receipt-emit path (invokeCapability +
   * StreamingManager) BEFORE the surface's callback fans out.
   * Surfaces with a `/receipts`-shaped affordance read via
   * `getRecentReceipts()`.
   *
   * The thesis line — "agents see, act, remember, and collaborate
   * through signed receipts instead of blind tool calls" — is
   * load-bearing for motebit's identity. Receipts ARE produced
   * (every tool call signs one); they were just invisible to the
   * user. This buffer is the cheapest first cut at making them
   * visible — same shape audit trail, surfaceable on demand via
   * the slash command.
   *
   * Subsequent slices (receipts-2: in-chrome shimmer per act;
   * receipts-3: panel surface) can subscribe to the same bus
   * (`subscribeToolInvocations`) for live streams. The buffer is
   * for "what just happened" recall — the bus is for live UI.
   */
  private _recentReceipts: import("@motebit/crypto").SignableToolInvocationReceipt[] = [];
  private static readonly RECEIPTS_BUFFER_CAP = 50;
  /** In-session buffer of signed human-consent decisions (newest last), same cap + contract as `_recentReceipts`. */
  private _recentApprovalDecisions: import("@motebit/crypto").ApprovalDecision[] = [];

  constructor(config: RuntimeConfig, adapters: PlatformAdapters) {
    // Defense-in-depth: trip the species-constraint tamper detection as
    // early as possible, before any runtime state is constructed. Throws
    // loudly if @motebit/sdk's SPECIES_CONSTRAINTS have been tampered
    // with (runtime mutation, dependency substitution, accidental
    // regression). Companion to the four CI-time tamper tests in
    // @motebit/policy-invariants. See docs/doctrine/security-boundaries.md
    // for the broader tamper-detection pattern.
    assertSpeciesIntegrity();

    this.motebitId = config.motebitId;
    this._deviceId = config.deviceId ?? "runtime-default";
    this._clock = config.clock;
    // receipts-1 — wrap the surface's onToolInvocation callback so
    // every signed receipt lands in the runtime's buffer BEFORE the
    // surface fans out. This is what makes `getRecentReceipts()`
    // see all receipts regardless of which emission path produced
    // them (`invokeCapability` direct-tap, StreamingManager AI-loop,
    // future paths). The buffer is the "what just happened" view;
    // the surface callback remains the live-bus fan-out for
    // panels/telemetry/UI.
    const surfaceReceiptSink = config.onToolInvocation ?? null;
    this._onToolInvocation = (receipt: import("@motebit/crypto").SignableToolInvocationReceipt) => {
      // Push first — buffer correctness shouldn't depend on whether
      // a surface listener throws or runs slowly. Cap at the class
      // constant; oldest entries fall off the head.
      this._recentReceipts.push(receipt);
      if (this._recentReceipts.length > MotebitRuntime.RECEIPTS_BUFFER_CAP) {
        this._recentReceipts.shift();
      }
      if (surfaceReceiptSink) {
        try {
          surfaceReceiptSink(receipt);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this._logger.warn(`[runtime] surface onToolInvocation threw: ${msg}`);
        }
      }
    };
    this._toolReceiptSink = config.toolReceiptSink ?? null;
    this._onToolActivity = config.onToolActivity ?? null;
    this._onApprovalDecision = config.onApprovalDecision ?? null;
    this.compactionThreshold = config.compactionThreshold ?? 1000;
    this.syncConfigured = config.syncConfigured;
    this.mcpConfigs = config.mcpServers ?? [];
    this.taskRouter = config.taskRouter ? new TaskRouter(config.taskRouter) : null;
    // Take OWNERSHIP of signingKeys by copying the bytes. The caller lends
    // us their keypair; on `runtime.stop()` we zero our copy without
    // affecting the caller's reference. Sibling of the
    // McpClientAdapter.disconnect() bug fixed on 2026-04-15, where the
    // same lent-buffer-erasure anti-pattern silently broke signature
    // chains in callers that shared the key reference across lifecycles.
    this._signingKeys = config.signingKeys
      ? {
          privateKey: new Uint8Array(config.signingKeys.privateKey),
          publicKey: new Uint8Array(config.signingKeys.publicKey),
        }
      : null;
    {
      const fromKeys =
        config.signingKeys != null ? cryptoBytesToHex(config.signingKeys.publicKey) : null;
      const declared =
        config.identityPublicKeyHex != null && config.identityPublicKeyHex !== ""
          ? config.identityPublicKeyHex.toLowerCase()
          : null;
      if (fromKeys != null && declared != null && fromKeys.toLowerCase() !== declared) {
        throw new Error("identityPublicKeyHex does not match signingKeys.publicKey");
      }
      this.#identityPublicKeyHex = fromKeys ?? declared;
    }
    // Sovereign Solana wallet rail. The runtime owns at most one instance but
    // never CONSTRUCTS it — the interior consumes the injected `SovereignWalletRail`
    // port and stays free of any settlement-rail provider dependency (the adapter
    // principle: the interior defines the port, the caller/SDK supplies the rail).
    // Surfaces build the concrete rail (`createSolanaWalletRail` in @motebit/wallet-solana)
    // and inject it as `config.solanaWallet`.
    this._solanaWallet = config.solanaWallet ?? null;
    // Sovereign receipt exchange transport. Register an incoming-request
    // handler so this runtime automatically signs receipts when other
    // motebits request them via the same transport. Handler registration
    // happens BEFORE any outbound request can be made, so the payee side
    // is ready the moment the hub has two parties connected.
    if (config.sovereignReceiptExchange) {
      this._receiptExchange = config.sovereignReceiptExchange;
      this._receiptExchange.onIncomingRequest((req) => this.handleSovereignReceiptRequest(req));
    }
    this._logger = config.logger ?? {
      // eslint-disable-next-line no-console -- default logger fallback when no logger is injected
      warn: (msg, ctx) => console.warn(`[motebit] ${msg}`, ctx ? JSON.stringify(ctx) : ""),
    };
    this.renderer = adapters.renderer;
    this.provider = adapters.ai != null ? this.wrapProvider(adapters.ai) : null;
    this.stateSnapshot = adapters.storage.stateSnapshot;
    this.keyring = adapters.keyring ?? null;

    // Tool registry: merge platform-provided tools if any
    this.toolRegistry = new SimpleToolRegistry();
    // The outbound-sensitivity guard (increment A0), installed BEFORE the
    // money guard and evaluated before it on every execute: an outbound (or
    // undeclared) tool is refused while the effective tier is ≥ Medical,
    // whatever the provider, on every path that reaches the registry.
    this.toolRegistry.installSensitivityGuard((def, call) => this.outboundToolRefusal(def, call));
    // The money guard: the registry refuses an R4_MONEY tool (as the policy
    // gate classifies it — the same classification step 8b/8c decides on)
    // unless the call carries a capability `#mintMoney` minted for it.
    // It ADMITS a registry-path money call: kind, binding (tool, args, turn,
    // grant), the definition match against the decided snapshot (risk read
    // uncached), and for a metered call the commit (`tryConsumeSync`).
    this.#grantSpendStore = config.grantSpendStore ?? new InMemoryGrantSpendStore();
    // Bound straight to the private field, never to a local: the factory
    // result is reachable only as `this.#mintMoney` (check-money-authority).
    this.#mintMoney = createMoneyCapabilityAuthority({
      isMoney: (def) => this.policy.classify(def).risk >= RiskLevel.R4_MONEY,
      freshRisk: (def) => this.policy.classifyFresh(def).risk,
      moneyRisk: RiskLevel.R4_MONEY,
      currentScope: () => ({
        turn: this._turnReceiptKey,
        grant:
          this._activeTurnGrant != null
            ? {
                grant_id: this._activeTurnGrant.grant_id,
                nonce: this._activeTurnGrant.token_issued_at,
              }
            : null,
      }),
      store: this.#grantSpendStore,
    });
    this.toolRegistry.installMoneyGuard(this.#mintMoney.guard);
    // #943: the one place a hire's carried receipt is recorded — for the
    // destination the caller named (a turn's key), default the owner.
    this.toolRegistry.setDelegationReceiptRouter((destination, receipt, trustCredited) =>
      this.turnReceipts.recordFor(destination, receipt, trustCredited),
    );
    if (adapters.tools) {
      this.toolRegistry.merge(adapters.tools);
    }

    // Presence: operational state machine. Constructed early so the scoped
    // tool registry can reference it.
    this.presence = new PresenceController({
      onWatchdogFired: (cycleId, phase) => {
        this._logger.warn("presence watchdog fired — forced back to idle", {
          cycle_id: cycleId,
          phase,
        });
      },
    });

    // Proactive scope: intersect user config with runtime-internal allowlist.
    // Memory-mutation tools only — no surface side effects during tending.
    this._proactiveCapabilities = new Set(config.proactiveCapabilities ?? []);
    this._proactiveAnchor = config.proactiveAnchor ?? null;
    this._offerMoneyToolsToMinimalModels = config.offerMoneyToolsToMinimalModels ?? false;
    this.scopedToolRegistry = new ScopedToolRegistry(this.toolRegistry, {
      allows: (toolName) => {
        // The foreign-principal scope (#880) is NOT here: this registry is
        // shared by every caller, so it cannot know whose call it is. A
        // foreign turn's own registry is the turn-scoped wrapper
        // (`toolsForTurn`), which omits and refuses every `localOnly` tool
        // for that turn only (#943 round 9).
        // Capability tier (#501): a minimal-tier model is never OFFERED an
        // R4_MONEY tool — omitted from list(), fail-closed on execute().
        // Composes by AND with the presence scope below; reads the CURRENT
        // model by reference, so a mid-session /model switch adjusts
        // exposure with no re-wire. invokeCapability (user-tap) does not
        // route through this registry — a tap is its own authorizer.
        if (!this.tierAllowsTool(toolName)) return false;
        const presence = this.presence.get();
        if (presence.mode === "responsive" || presence.mode === "idle") return true;
        // tending: only the user-allowed proactive tools, intersected with
        // the runtime-internal memory-mutation allowlist.
        if (presence.mode === "tending") {
          if (!this._proactiveCapabilities.has(toolName)) return false;
          return TENDING_ALLOWED_TOOLS.has(toolName);
        }
        return false;
      },
    });

    // Core engines
    this.state = new StateVectorEngine({ tick_rate_hz: config.tickRateHz ?? 2 });
    this.behavior = new BehaviorEngine();

    // Data stores
    this.events = new EventStore(adapters.storage.eventStore);
    this.goals = createGoalsEmitter({
      motebitId: this.motebitId,
      events: this.events,
      getGoalStatus: (goalId) => this._goalStatusResolver?.(goalId) ?? null,
      logger: this._logger,
    });
    this._deferMemoryFormation = config.deferMemoryFormation ?? false;
    this._skillSelector = config.skillSelector ?? null;
    this.memoryFormation = createMemoryFormationQueue({ logger: this._logger });
    // Slab ("Motebit Computer") lifecycle controller — see
    // docs/doctrine/motebit-computer.md. Surfaces bind this to their
    // render adapter via `bindSlabControllerToRenderer` at startup; the
    // runtime's streaming/tool-call paths (Phase 5b, subsequent commit)
    // project events onto it. Initialized here with the runtime's
    // logger; no additional config today.
    this.slab = createSlabController({ logger: this._logger });
    this.dropDispatcher = new DropDispatcher({ slab: this.slab, logger: this._logger });
    this.setupIdleTick(config);
    this.memory = new MemoryGraph(adapters.storage.memoryStorage, this.events, this.motebitId);
    this.identity = new IdentityManager(adapters.storage.identityStorage, this.events);
    this.auditLog = adapters.storage.auditLog;
    // Privacy layer needs a signer for `mutable_pruning` deletion certs
    // (docs/doctrine/retention-policy.md §"Decision 5"). When the runtime
    // has signing keys, deletion certs are signed by the motebit's
    // identity key. When signing keys aren't configured (rare — primarily
    // ephemeral test fixtures), we generate a transient zero-key — the
    // certs verify but are bound to a key the runtime won't reuse, which
    // makes the failure mode loud during integration testing.
    const deletionSigner = {
      motebitId: this.motebitId as MotebitId,
      privateKey: this._signingKeys?.privateKey ?? new Uint8Array(32),
    };
    // Read the conversation-store adapter before constructing the
    // privacy layer — `deleteConversation` is the choke point for
    // user-driven conversation erasure (signed flush certs per
    // message + audit + DeleteRequested event), and it needs the
    // store handle. The conversation manager (constructed below)
    // reads the same handle for in-memory state management; the
    // privacy layer owns durability.
    this.conversationStore = adapters.storage.conversationStore ?? null;
    this.privacy = new PrivacyLayer(
      adapters.storage.memoryStorage,
      this.memory,
      this.events,
      adapters.storage.auditLog,
      this.motebitId,
      deletionSigner,
      this.conversationStore,
    );
    this.localEventStore = adapters.storage.eventStore;
    this.sync = new SyncEngine(adapters.storage.eventStore, this.motebitId);
    // #962 round 5: a process configured for a relay records the identity's
    // sync intent in the DATABASE now — before its first append or
    // compaction (a synchronous store lands the write inside this call) —
    // so every later process on this database, configured or not, floors
    // compaction on it.
    this.syncIntentWrite = this.recordSyncIntentIfConfigured();

    // State -> cue computation
    this.state.subscribe((state: MotebitState) => {
      this.latestCues = this.behavior.compute(state);
    });

    // Policy & memory governance
    //
    // audit-chain-1 wire-up — when the surface supplies BOTH a
    // tool-audit sink AND a chain store, wrap the sink in a
    // `ChainedAuditSink` so every appended entry lands in the
    // tamper-evident hash chain. The inner sink keeps doing what
    // it does (persistence, queries, retention); the chain layer
    // runs in parallel for tamper-evidence.
    //
    // When the chain store is absent (in-tree tests, surfaces that
    // haven't migrated yet), the sink stays unchained — same
    // behavior as before this slice.
    //
    // Doctrine: `audit_chain_signing_endgame` memory + the
    // ChainedAuditSink doctrine block in @motebit/policy/audit.ts.
    const innerSink = adapters.storage.toolAuditSink;
    const chainStore = adapters.storage.auditChainStore;
    if (innerSink && chainStore) {
      this.toolAuditSink = new ChainedAuditSink({
        inner: innerSink,
        chainStore,
        motebitId: this.motebitId,
      });
    } else {
      this.toolAuditSink = innerSink;
    }
    this.policy = new PolicyGate(config.policy, this.toolAuditSink);
    this.memoryGovernor = new MemoryGovernor(config.memoryGovernance);
    // Money meter — the enforcer half of the R4 AND-composition
    // (money-meter.ts). Built unconditionally so a grant-cleared R4 call
    // is ALWAYS metered; the in-memory default resets on restart (see
    // RuntimeConfig.grantSpendStore — live-money deployments inject the
    // persistent SqliteGrantSpendStore).
    this.moneyPrepare = createMoneyPrepare(this.#grantSpendStore, { logger: this._logger });
    this.moneyMeter = createMoneyMeter(this.#grantSpendStore, {
      // #436 finding 6: an omitted grantSpendStore silently re-arms the
      // lifetime ceiling on restart. The meter warns at the first REAL
      // metered spend (not at construction — most runtimes never move money).
      logger: this._logger,
    });

    // Restore saved state
    if (this.stateSnapshot) {
      const saved = this.stateSnapshot.loadState(this.motebitId);
      if (saved != null && saved !== "") {
        this.state.deserialize(saved);
      }
    }

    // Conversation lifecycle. `this.conversationStore` was already
    // read above so the privacy layer could take ownership of the
    // delete-conversation choke point; the manager reads the same
    // handle for in-memory history management.
    this.conversation = new ConversationManager(this.buildConversationDeps(config));
    this.conversation.resumeActiveConversation();
    // First conversation: no prior history was loaded from persistence
    this._isFirstConversation = this.conversation.getHistory().length === 0;

    // Plan-execute engine
    this.planStore = adapters.storage.planStore ?? new InMemoryPlanStore();
    this.planEngine = new PlanEngine(this.planStore);
    this.planEngine.setLocalMotebitId(this.motebitId);
    this._planStepAdapter = new PlanStepAdapterOwner({
      motebitId: this.motebitId,
      getBinding: () => this._relayBinding,
      install: (adapter) => this.planEngine.setDelegationAdapter(adapter),
    });

    // Intelligence gradient
    this.gradientStore = adapters.storage.gradientStore ?? new InMemoryGradientStore();

    // Agent trust
    this.agentTrustStore = adapters.storage.agentTrustStore ?? new InMemoryAgentTrustStore();

    // Market stores
    this.serviceListingStore = adapters.storage.serviceListingStore ?? null;
    this.latencyStatsStore = adapters.storage.latencyStatsStore ?? null;

    // Credential manager — issuance, persistence, relay submission
    const credentialStore = adapters.storage.credentialStore ?? null;
    this.credentialStore = credentialStore;
    this.credentialManager = new CredentialManager({
      motebitId: this.motebitId,
      credentialStore,
      gradientStore: this.gradientStore,
      logger: this._logger,
    });

    // Gradient manager — computation, precision, self-awareness, behavioral stats
    this.gradientManager = new GradientManager({
      motebitId: this.motebitId,
      gradientStore: this.gradientStore,
      memory: this.memory,
      events: this.events,
      state: this.state,
      toolAuditSink: this.toolAuditSink,
      logger: this._logger,
      issueGradientCredential: (priv, pub) =>
        this.credentialManager.issueGradientCredential(priv, pub),
      persistCredential: (vc) =>
        this.credentialManager.persistCredential(
          vc as import("@motebit/encryption").VerifiableCredential<unknown>,
        ),
      getSigningKeys: () => this._signingKeys,
    });
    this.gradientManager.applyStartupBaseline();

    // Approval store — persistence-backed quorum state (source of truth for multi-party approval)
    this.approvalStore = adapters.storage.approvalStore ?? null;
    this.haltStore = adapters.storage.haltStore ?? null;
    this._paidIntentLedger = new PaidIntentLedger(
      adapters.storage.paidIntentStore ?? new InMemoryPaidIntentStore(),
      this.motebitId,
    );
    // Handed to the gate rather than held here: the gate is where a tool
    // result's content-addressed bytes are still in hand, and where the
    // completion row it sits beside is written.
    this.runEvidenceSink = adapters.storage.runEvidenceSink ?? null;
    this.policy.setEvidenceSink(this.runEvidenceSink);
    this.policy.setEvidenceLogger(this._logger);

    // Agent graph — algebraic routing substrate
    this.agentGraph = new AgentGraphManager(
      this.motebitId,
      this.agentTrustStore,
      this.serviceListingStore,
      this.latencyStatsStore,
      this.buildGraphCredentialStore(),
    );

    // Plan execution manager — wires `_logPlanChunkEvent` with the
    // step-state guard that enforces spec/plan-lifecycle-v1 §3.4.
    this.planExecution = new PlanExecutionManager({
      motebitId: this.motebitId,
      planEngine: this.planEngine,
      planStore: this.planStore,
      toolRegistry: this.toolRegistry,
      events: this.events,
      toolAuditSink: this.toolAuditSink,
      logger: this._logger,
      assertSensitivityPermitsAiCall: (entry, toolName) =>
        this.assertSensitivityPermitsAiCall(entry, toolName),
      getEffectiveSensitivity: () => this.getEffectiveSessionSensitivity(),
      raiseContentFloor: (tier) => this.raiseContentFloor(tier),
      getLocalCapabilities: () => this._localCapabilities,
      getTaskRouter: () => this.taskRouter,
      // #885: lazy — interactiveDelegation is constructed just below.
      drainPaymentNotices: () => this.interactiveDelegation.drainPaymentNotices(),
    });

    // Interactive delegation — delegate_to_agent tool + receipt stash
    this.interactiveDelegation = new InteractiveDelegationManager({
      motebitId: this.motebitId,
      logger: this._logger,
      toolRegistry: this.toolRegistry,
      motebitToolServers: this.motebitToolServers,
      setCredentialSubmitter: (submitter) => {
        this.credentialManager.credentialSubmitter = submitter;
      },
      bumpTrustFromReceipt: (receipt, relayUrl) =>
        this.bumpTrustFromReceiptOn(relayUrl, receipt, true),
      getBinding: () => this._relayBinding,
      wireLoopDeps: () => this.wireLoopDeps(),
      turnReceipts: this.turnReceipts,
    });

    // The tap path — constructed once over the same binding. The sovereign
    // rail's atomic-payment builder is bound when a wallet is configured:
    // with it (and the binding's pinned key) a paid cross-agent capability
    // settles peer-to-peer; without it every tap is relay-mediated.
    const tapBuildP2pPayment = this._solanaWallet?.buildP2pPayment?.bind(this._solanaWallet);
    const tapConfirmP2pPayment = p2pPaymentConfirmerOf(this._solanaWallet);
    this.invokeCapabilityManager = new InvokeCapabilityManager(
      {
        motebitId: this.motebitId,
        logger: this._logger,
        bumpTrustFromReceipt: (receipt, relayUrl) =>
          this.bumpTrustFromReceiptOn(relayUrl, receipt, true),
        // A tap is the owner acting, never part of any turn: its receipt goes
        // to the owner's record only — never into a concurrent turn's
        // collector, which may be another principal's task (#943).
        stashReceipt: (receipt) => this.interactiveDelegation.pushReceipt(receipt),
        ...(tapBuildP2pPayment ? { buildP2pPayment: tapBuildP2pPayment } : {}),
        // #885: the rail's read-only "did it land anyway?" lookup.
        ...(tapBuildP2pPayment && tapConfirmP2pPayment != null
          ? { confirmP2pPayment: tapConfirmP2pPayment }
          : {}),
        // The user-tap path is a paid path too: without the ledger, a tap
        // could re-buy work whose result is still outstanding (#874 sibling).
        paidIntentLedger: this._paidIntentLedger,
        // D1: an unpinned tap is chosen by the owner's own selector (no
        // signed seed on a tap: pure first-person exploit); a pinned tap
        // still honours the owner's block.
        workerSelectionFor: (capability: string) => this.workerSelection({ capability }),
        isWorkerBlocked: (workerId: string) => this.isWorkerBlockedInLedger(workerId),
      },
      () => this._relayBinding,
    );

    // Streaming & Approval — stream processing, tool approval lifecycle, timeouts
    this.streaming = new StreamingManager(this.buildStreamingDeps(config));

    this.wireLoopDeps();
  }

  // === Construction helpers ===
  //
  // These build the bulky dependency objects the constructor injects into
  // managers. They RETURN the deps (or, for setupIdleTick, perform a
  // self-contained sub-wiring); the `this.X = new Y(...)` assignment and the
  // overall init order stay in the constructor, so `strictPropertyInitialization`
  // and the single-composition-root reading are both preserved. Pure mechanical
  // extraction from the constructor body — no behavior change.

  /** Idle-tick controller + proactive flags. No-op unless `proactiveTickMs > 0`. */
  private setupIdleTick(config: RuntimeConfig): void {
    if (config.proactiveTickMs != null && config.proactiveTickMs > 0) {
      const tickMs = config.proactiveTickMs;
      const quietMs = config.proactiveQuietWindowMs ?? 60_000;
      const action = config.proactiveAction ?? "none";
      // Catch-up only when consolidation is the configured idle action.
      this._proactiveConsolidationEnabled = action === "consolidate";
      this._proactiveCatchUpMaxAgeMs =
        config.proactiveCatchUpMaxAgeMs ?? DEFAULT_PROACTIVE_CATCH_UP_MAX_AGE_MS;
      this._idleTick = createIdleTickController({
        intervalMs: tickMs,
        quietWindowMs: quietMs,
        isProcessing: () => this._isProcessing,
        lastUserMessageAt: () => this._lastUserMessageAt,
        onTick: async (timestamp) => {
          try {
            await this.events.appendWithClock({
              event_id: crypto.randomUUID(),
              motebit_id: this.motebitId,
              timestamp,
              event_type: EventType.IdleTickFired,
              payload: {
                interval_ms: tickMs,
                quiet_window_ms: quietMs,
                action,
              },
              tombstoned: false,
            });
          } catch {
            // Event-log append is best-effort — a missed tick record
            // does not corrupt state.
          }
          // Perform the configured action AFTER the heartbeat event
          // is logged — so a reflection failure cannot prevent the
          // cadence signal from being recorded. Each action path is
          // best-effort; a throw here is caught by the idle-tick
          // controller's logger.
          if (action === "reflect") {
            // Calls the public `reflect()` directly (not the private
            // reflectAndStore) so a thrown error reaches the
            // idle-tick controller's logger. The `reflect()` method
            // updates gradient state on success; the controller's
            // catch wrapper handles failure as best-effort.
            await this.reflect();
          } else if (action === "consolidate") {
            // Full proactive interior: 4-phase consolidation cycle. The
            // cycle owns presence transitions and tool scoping; idle-tick
            // just kicks it off. Errors caught by the idle-tick controller.
            await this.consolidationCycle();
          }
        },
        logger: this._logger,
      });
    }
  }

  /**
   * Agent-graph credential store: reputation credentials for a subject, preferring
   * the persistent store (survives restart) and falling back to in-memory issuance.
   */
  private buildGraphCredentialStore(): ConstructorParameters<typeof AgentGraphManager>[4] {
    const credentialStore = this.credentialStore;
    const credentialMgr = this.credentialManager;
    return {
      getCredentialsForSubject: (subjectMotebitId: string) => {
        // Prefer persistent store (has historical credentials across sessions)
        if (credentialStore) {
          const stored = credentialStore.listBySubject(subjectMotebitId);
          return stored
            .filter((sc) => sc.credential_type === "AgentReputationCredential")
            .flatMap((sc) => {
              try {
                const vc = JSON.parse(sc.credential_json) as Record<string, unknown>;
                return [
                  {
                    type: vc.type as string[],
                    issuer: vc.issuer as string,
                    validFrom: vc.validFrom as string | undefined,
                    credentialSubject:
                      vc.credentialSubject as import("@motebit/sdk").ReputationCredentialSubject & {
                        id: string;
                      },
                  },
                ];
              } catch {
                // Malformed credential_json — skip rather than break the entire array
                return [];
              }
            });
        }
        // Fallback: in-memory credentials only
        return credentialMgr
          .getIssuedCredentials()
          .filter(
            (vc) =>
              vc.credentialSubject?.id?.includes(subjectMotebitId) &&
              vc.type.includes("AgentReputationCredential"),
          )
          .map((vc) => ({
            type: vc.type,
            issuer: vc.issuer,
            validFrom: (vc as unknown as Record<string, unknown>).validFrom as string | undefined,
            credentialSubject:
              vc.credentialSubject as import("@motebit/sdk").ReputationCredentialSubject & {
                id: string;
              },
          }));
      },
    };
  }

  /** Conversation-manager dependencies (provider projection, sensitivity floors). */
  private buildConversationDeps(
    config: RuntimeConfig,
  ): ConstructorParameters<typeof ConversationManager>[0] {
    return {
      motebitId: this.motebitId,
      // 100 messages: room for the 64k-token history budget on ordinary chat,
      // and headroom under Motebit Cloud's 200-message request limit
      // (services/proxy/src/validation.ts) for the current message and every
      // tool round of the turn.
      maxHistory: config.maxConversationHistory ?? 100,
      summarizeAfterMessages: config.summarizeAfterMessages ?? 20,
      store: this.conversationStore,
      getProvider: () => this.provider,
      getTaskRouter: () => this.taskRouter,
      generateCompletion: (prompt, taskType) => this.generateCompletion(prompt, taskType),
      // Single authorized brand producer for the summarization
      // path. ConversationManager projects the cleared provider
      // and passes it to ai-core's summarizeConversation; the
      // brand makes any path that bypasses the gate a compile
      // error.
      assertSensitivityPermitsAiCall: (entry, toolName) =>
        this.assertSensitivityPermitsAiCall(entry, toolName),
      // Default sensitivity baseline for persisted messages. Set to
      // `None` to match the read-side filter's default in
      // `trimmed()` (which falls back to `None` when
      // `getEffectiveSensitivity` is absent). The two MUST share a
      // baseline or the runtime falls into the "remember nothing"
      // failure mode: write-side floors at one tier, read-side
      // filters at a lower tier, and on a calm None-tier turn every
      // message the runtime wrote becomes unreadable to its own
      // next turn. Witnessed 2026-05-11: the AI told the user
      // "I don't have a previous message in this session" mid-chat
      // because `?? SensitivityLevel.Personal` was stamping every
      // message Personal while `?? SensitivityLevel.None` was the
      // read-side default — asymmetric defaults on the same axis.
      //
      // Real cross-device leak protection (the original motivation
      // for the floor) is unchanged: when a tool result classifies
      // at a higher tier (`classifyToolResult`), or a slab item
      // arrives in a `tier-bounded-by-source` mode, or the user
      // explicitly elevates via `/sensitivity`, `effective` rises
      // above `None` and `max(None, effective)` stamps the
      // appropriately-elevated tier on those messages. The floor is
      // load-bearing for ELEVATION-derived stamping, not for the
      // calm-session baseline.
      defaultSensitivity: SensitivityLevel.None,
      // Conversation-message sensitivity floor — closes the cross-
      // device leak shape: a Secret-effective turn persisting messages
      // at the static default tier, syncing to the relay, retrieved on
      // another device's None-tier session, included in trimmed
      // history → BYOK egress. Same shape as the memory-write floor
      // shipped earlier this arc; ConversationManager floors persisted
      // tier at max(default, effective) at write time.
      getEffectiveSensitivity: () => this.getEffectiveSessionSensitivity(),
      // #904: a foreign principal's turn never reads or writes the owner's
      // conversation — every turn path reaches it through
      // `conversation.forTurn(principal)` (#943 round 9), never ambiently.
    };
  }

  /** Streaming-manager dependencies (state/behavior taps, sanitize/redact, signing). */
  private buildStreamingDeps(
    config: RuntimeConfig,
  ): ConstructorParameters<typeof StreamingManager>[0] {
    return {
      // A paused call records the binding generation; the approved call runs
      // only while it is unchanged (`relay_changed` otherwise).
      getRelayGeneration: () => this._relayGeneration,
      pushStateUpdate: (u) => this.state.pushUpdate(u),
      setSpeaking: (a) => this.behavior.setSpeaking(a),
      setDelegating: (a) => this.behavior.setDelegating(a),
      getMotebitToolServers: () => this.motebitToolServers,
      accumulateTurnStats: (r, principal) => this.accumulateTurnStats(r, principal),
      conversationFor: (principal) => this.conversation.forTurn(principal),
      logToolUsed: (n, r) => void this.logToolUsed(n, r),
      getToolRegistry: () => this.toolRegistry,
      // #943: the approval resume runs AS its turn — its direct execute
      // names that turn as the receipt destination.
      turnReceiptDestination: () => this._turnReceiptKey ?? undefined,
      // The approved call's money capability: minted only for a call the
      // policy gate itself paused (recorded by `policyForLoop`), once.
      approvedCallCapability: (name, args) => {
        // HUMAN-APPROVED: only under the consumed owner approval for this
        // exact operation; no ticket and no commit (a human, not a grant,
        // authorizes it). Bound to the resume's turn.
        const approval = this.#moneyDecisions.takePaused(name, args);
        return approval != null
          ? this.#mintMoney.mintHumanApproved(name, args, this._turnReceiptKey, approval)
          : undefined;
      },
      discardPausedMoneyCalls: () => this.#moneyDecisions.discardPaused(),
      loopDepsForTurn: (deps, principal) => this.loopDepsForTurn(deps, principal),
      sanitizeToolResult: (result, toolName) => {
        if (typeof this.policy.sanitizeAndCheck === "function") {
          const check = this.policy.sanitizeAndCheck(result, toolName);
          return {
            result: check.result,
            injectionDetected: check.injectionDetected,
            injectionPatterns: check.injectionPatterns,
          };
        }
        if (typeof this.policy.sanitizeResult === "function") {
          return { result: this.policy.sanitizeResult(result, toolName) };
        }
        return { result };
      },
      assertSensitivityPermitsAiCall: (entry, toolName) =>
        this.assertSensitivityPermitsAiCall(entry, toolName),
      getEffectiveSensitivity: () => this.getEffectiveSessionSensitivity(),
      raiseContentFloor: (tier) => this.raiseContentFloor(tier),
      getLatestCues: () => this.latestCues,
      getApprovalStore: () => this.approvalStore,
      recordApprovalSatisfied: (p) =>
        this.policy.recordApprovalSatisfied(
          { turnId: p.turnId ?? p.runId ?? "resume", runId: p.runId },
          { allowed: true, requiresApproval: true, callId: p.auditCallId },
          p.toolName,
          p.args,
          "human-approved",
        ),
      recordApprovedToolResult: (p) => {
        const ctx = { turnId: p.turnId ?? p.runId ?? "resume", runId: p.runId };
        const decision = {
          allowed: true,
          requiresApproval: true,
          reason: "approved",
          callId: p.auditCallId,
        };
        // Ledger row FIRST, evidence second, and the evidence write
        // guarded.
        //
        // The store raises on a bad write by design — a silently missing
        // pointer is the failure this whole record exists to avoid. But
        // raising it here, ahead of the completion row and unguarded,
        // meant a locked database while writing EVIDENCE left the
        // execution ledger open, which the next daemon start reads as
        // "interrupted with side effects" and holds the goal behind a
        // human. A secondary record must never be able to do that to the
        // primary one. So: close the ledger, then try to record the
        // pointer, and if that fails say so loudly rather than take the
        // turn down with it.
        const closed = this.policy.recordResult(
          { turnId: p.turnId ?? p.runId ?? "resume", runId: p.runId },
          // The decision that paused was approval-gated; the human's
          // signed consent (signAndEmitApprovalDecision) is the authority
          // record — this row is only the execution completion.
          decision,
          p.toolName,
          p.args,
          p.ok,
          p.durationMs,
          p.deniedReason,
        );
        if (p.result != null) {
          this.recordEvidenceSafely(ctx, decision, p.toolName, p.result);
        }
        return closed;
      },
      // #493: non-draining stash view for the delegate_to_agent receipt
      // beat. Lazy closures — interactiveDelegation is constructed before
      // the StreamingManager, but the indirection keeps that ordering a
      // non-constraint.
      delegationReceiptStash: {
        count: () => this.interactiveDelegation.stashedReceiptCount,
        peekSince: (n) => this.interactiveDelegation.peekReceiptsSince(n),
      },
      drainPaymentNotices: () => this.interactiveDelegation.drainPaymentNotices(),
      redactText: (text) => {
        if (typeof this.policy.redact === "function") {
          return this.policy.redact(text);
        }
        return text;
      },
      approvalTimeoutMs: config.approvalTimeoutMs ?? 600_000,
      motebitId: this.motebitId,
      getDeviceId: () => this._deviceId,
      getSigningPrivateKey: () => this._signingKeys?.privateKey ?? null,
      getSigningPublicKey: () => this._signingKeys?.publicKey ?? null,
      onToolInvocation:
        this._onToolInvocation != null ? (receipt) => this._onToolInvocation?.(receipt) : undefined,
      appendToolReceipt:
        this._toolReceiptSink != null
          ? (receipt) => this._toolReceiptSink!.append(receipt)
          : undefined,
      onToolActivity: this._onToolActivity ? (event) => this._onToolActivity?.(event) : undefined,
      onApprovalDecision: (decision) => this.recordApprovalDecision(decision),
    };
  }

  /**
   * Buffer a signed human-consent decision and forward it to the surface sink —
   * the exact shape as `_onToolInvocation`: push to the in-session buffer FIRST
   * (so `getRecentApprovalDecisions()` is correct regardless of whether a
   * surface listener throws), then fan out. Deliberately does NOT append an
   * event-log entry: the daemon/goal path already records its own
   * `ApprovalApproved`/`ApprovalDenied` goal-audit event (`apps/cli` scheduler),
   * so a runtime append would double-emit; and durable cross-restart archival of
   * the signed artifact is a separate, consumer-shaped concern (a dedicated
   * retrieval surface), deferred until a consumer forces its shape — the same
   * sequencing the delegation refusal path used for receipt retrieval.
   */
  private recordApprovalDecision(decision: import("@motebit/crypto").ApprovalDecision): void {
    this._recentApprovalDecisions.push(decision);
    if (this._recentApprovalDecisions.length > MotebitRuntime.RECEIPTS_BUFFER_CAP) {
      this._recentApprovalDecisions.shift();
    }
    if (this._onApprovalDecision) {
      try {
        this._onApprovalDecision(decision);
      } catch (err: unknown) {
        this._logger.warn(
          `[runtime] surface onApprovalDecision threw: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // === Lifecycle ===

  async init(target?: unknown): Promise<void> {
    // Mark the start of this runtime session (when it woke up) so the
    // `[Now]` block can report memories-formed-this-session honestly.
    this._sessionStartedAt = this._clock?.() ?? Date.now();
    // #962 round 5: the database's sync intent lands before this runtime
    // appends anything of its own.
    await this.syncIntentWrite;
    await this.renderer.init(target);

    // Connect to MCP servers and discover their tools.
    if (this.mcpConfigs.length > 0) {
      // Discover into a plain collector, then register each tool as an
      // owner-connected (`localOnly`) tool (#943). The collector does no
      // receipt handling: a hire's receipt rides on the result up to the
      // runtime registry, which attributes it to the caller's destination.
      const discovered = new Map<string, { def: ToolDefinition; handler: ToolHandler }>();
      // `has` answers for THIS discovery only: a same-named tool a surface
      // already put into the runtime registry (merged without `localOnly`)
      // is re-registered below as owner-connected, never left as it was.
      const collector = {
        has: (name: string) => discovered.has(name),
        register: (def: ToolDefinition, handler: ToolHandler) => {
          discovered.set(def.name, { def, handler });
        },
      };
      this.mcpAdapters = await connectMcpServers(this.mcpConfigs, collector as never);
      for (const { def, handler } of discovered.values()) {
        this.registerOwnerConnectedTool(def, handler);
      }

      // Build motebit tool-to-server mapping for delegation visibility
      for (const adapter of this.mcpAdapters) {
        if (adapter.isMotebit && adapter.serverName && adapter.getTools) {
          const serverName = adapter.serverName;
          for (const tool of adapter.getTools()) {
            this.motebitToolServers.set(tool.name, serverName);
          }
        }
      }

      this.wireLoopDeps(); // re-wire with updated registry
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.state.start();
    // Proactive idle-tick starts alongside the state engine when
    // configured. See `RuntimeConfig.proactiveTickMs`.
    this._idleTick?.start();
    // One-shot catch-up for sessions that close before the idle-tick's
    // first fire (short sessions / never-idle). Fire-and-forget — the
    // cycle it may run is fully abortable (a user message yields it), and
    // it no-ops unless consolidation is enabled and none ran recently.
    void this.catchUpConsolidationIfOverdue().catch(() => {});
  }

  stop(): void {
    if (!this.running) return;
    this._idleTick?.stop();
    this.sync.stop();
    this.state.stop();
    // Snapshot synchronously so state survives an immediate exit; compact in
    // background. The synchronous stamp uses clock 0 — `stop()` cannot await
    // `getLatestClock()`, restore (`loadState`) does not read the snapshot
    // clock, and the `autoCompact()` below re-saves with the authoritative
    // clock anyway. (Was a never-assigned `lastKnownClock` field that implied
    // a tracked clock; removed.)
    if (this.stateSnapshot) {
      this.stateSnapshot.saveState(this.motebitId, this.state.serialize(), 0);
    }
    void this.autoCompact();
    // Disconnect MCP servers in background
    void Promise.allSettled(this.mcpAdapters.map((a) => a.disconnect()));
    this.slab.dispose();
    this.renderer.dispose();
    this.clearSigningKeys();
    this.running = false;
  }

  /**
   * Securely erase signing key material from memory.
   * Called automatically on stop(). Safe to call multiple times.
   *
   * Overwrites key bytes with random data then zeros (same as secureErase
   * from @motebit/crypto) before nulling the reference.
   */
  clearSigningKeys(): void {
    if (this._signingKeys && !this._signingKeysErased) {
      // Overwrite with random data then zeros (matches secureErase from @motebit/crypto)
      crypto.getRandomValues(this._signingKeys.privateKey);
      this._signingKeys.privateKey.fill(0);
      crypto.getRandomValues(this._signingKeys.publicKey);
      this._signingKeys.publicKey.fill(0);
      this._signingKeysErased = true;
    }
    this._signingKeys = null;
    this.#identityPublicKeyHex = null;
  }

  get isRunning(): boolean {
    return this.running;
  }

  // === AI ===

  get isAIReady(): boolean {
    return this.loopDeps !== null;
  }

  get isProcessing(): boolean {
    return this._isProcessing;
  }

  get currentModel(): string | null {
    return this.provider?.model ?? null;
  }

  /**
   * Capability-tiered tool admission (#501): may the CURRENT model be
   * offered `toolName`? True unless the model is `minimal`-tier AND the
   * tool classifies at `R4_MONEY` AND the config override is off. Keys on
   * the SAME `classifyTool` vocabulary the approval gate uses, so any
   * future money tool inherits the policy at birth — and a rail-less
   * `delegate_to_agent` (R2 without a payment builder) stays offered:
   * the tool crosses the withholding line exactly when it can move money.
   */
  /**
   * The loop dependencies for the turn about to start — the ONE place a
   * turn's deps learn whose words it runs. Every turn entry
   * (`sendMessage`, `sendMessageStreaming`, and the approval resume in
   * `StreamingManager`) builds its deps here, passing the `TurnPrincipal`
   * it decided (#943 round 9 — whose words a turn runs travels on its call
   * path; there is no runtime-wide "foreign turn in flight" state to read).
   *
   * - `foreignPrincipal` carries the per-turn mark onto the deps, where
   *   memory formation reads it: a foreign principal's turn forms
   *   `peer_agent`, never `user_stated` (#893).
   * - A foreign principal's turn gets the policy gate's no-approval-channel
   *   view (#880): a call that would pause for the owner's approval is
   *   refused instead, so no approval can outlive the task and later resume
   *   that principal's prompt inside the owner's conversation.
   */
  /**
   * Run the privacy gate for a turn door. For a FOREIGN principal's turn, a
   * refusal is rethrown as `ForeignTurnRefusedError` — one fixed message, no
   * tier, no slab, no cause attached — so the owner's session state never
   * reaches the caller's MCP error or the signed task receipt (#943).
   */
  private busyRefusal(principal: TurnPrincipal): Error {
    return principal.foreign
      ? new ForeignTurnRefusedError()
      : new Error("Already processing a message");
  }

  private contentFreeIfForeign<T>(foreign: boolean, gate: () => T): T {
    if (!foreign) return gate();
    try {
      return gate();
    } catch {
      throw new ForeignTurnRefusedError();
    }
  }

  private loopDepsForTurn<D extends LoopDepsRebindableForEachTurn>(
    deps: D,
    principal: TurnPrincipal,
  ): D {
    const foreignPrincipal = principal.foreign;
    // #943: this turn's tool calls carry this turn's key and principal, so a
    // hire's receipt is attributed to THIS turn at capture and every handler
    // knows whose call it is — never by draining, never ambiently.
    const tools = this.toolsForTurn(deps.tools, principal);
    const turnTools = tools !== undefined ? { tools } : {};
    // The money prepare, rebound to THIS turn's principal: its early A0
    // refusal carries the principal-correct text (content-free for foreign).
    const turnMeter =
      deps.meterMoneyAction != null ? { meterMoneyAction: this.meterForLoop(principal) } : {};
    if (!foreignPrincipal) return { ...deps, foreignPrincipal, ...turnTools, ...turnMeter };
    const policyGate = this.policyForLoop(this.policy.withoutApprovalChannel());
    // #970: a policy denial's reason names the owner's governance config;
    // the foreign turn's model (whose reply the other principal reads) gets
    // the fixed refusal instead. The denied chunk — the owner's event log
    // and tool receipt — keeps the reason; the gate's audit row is unchanged.
    const foreignRefusal = FOREIGN_REFUSAL_MESSAGE;
    return { ...deps, foreignPrincipal, foreignRefusal, policyGate, ...turnTools, ...turnMeter };
  }

  /**
   * The turn-scoped tool registry (#943): every `execute` carries this
   * turn's `ToolCall` — the in-flight turn's key as the receipt destination
   * and the turn's principal — through every registry layer to the handler.
   *
   * A FOREIGN principal's registry also omits every `localOnly` tool from
   * `list()` and refuses it on `execute()` (#880): a customer's
   * `motebit_task` prompt or a caller's `motebit_query` must not steer the
   * loop into the owner's interior (read_file into the receipt,
   * recall_memories, rewrite_memory, the transcripts, owner-connected MCP
   * servers). The scope belongs to THIS registry, handed only to this turn,
   * so the owner's own concurrent calls never see it (#943 round 9).
   */
  private toolsForTurn(
    tools: unknown,
    principal: TurnPrincipal,
  ): import("@motebit/sdk").ToolRegistry | undefined {
    if (tools == null) return undefined;
    const inner = tools as import("@motebit/sdk").ToolRegistry & {
      execute(name: string, args: Record<string, unknown>, call?: ToolCall): Promise<ToolResult>;
    };
    const call: ToolCall = { destination: this._turnReceiptKey ?? OWNER_ACT, principal };
    const turnRegistry: import("@motebit/sdk").ToolRegistry = {
      list: () => inner.list(),
      register: (tool, handler) => inner.register(tool, handler),
      replace: inner.replace?.bind(inner),
      unregister: inner.unregister?.bind(inner),
      execute: (name, args) => inner.execute(name, args, call),
    };
    if (!principal.foreign) return turnRegistry;
    return new ScopedToolRegistry(turnRegistry, {
      allows: (toolName) => !this.isLocalOnlyTool(toolName),
      refusal: (toolName) => foreignLocalOnlyRefusal(toolName),
    });
  }

  /** True when `toolName` is registered with `localOnly: true`. */
  private isLocalOnlyTool(toolName: string): boolean {
    return this.toolRegistry.list().some((t) => t.name === toolName && t.localOnly === true);
  }

  private tierAllowsTool(toolName: string): boolean {
    if (this._offerMoneyToolsToMinimalModels) return true;
    const model = this.provider?.model ?? null;
    if (model == null || modelCapabilityTier(model) !== "minimal") return true;
    const def = this.toolRegistry.list().find((t) => t.name === toolName);
    if (def == null) return true;
    return classifyTool(def).risk < RiskLevel.R4_MONEY;
  }

  /**
   * Surface-honesty readout (#501): true when the current model's tier is
   * withholding at least one registered money tool. Surfaces render ONE
   * calm line from this (launch / model switch) — never a toast.
   */
  get moneyToolsWithheld(): boolean {
    if (this._offerMoneyToolsToMinimalModels) return false;
    const model = this.provider?.model ?? null;
    if (model == null || modelCapabilityTier(model) !== "minimal") return false;
    return this.toolRegistry.list().some((t) => classifyTool(t).risk >= RiskLevel.R4_MONEY);
  }

  setModel(model: string): void {
    if (!this.provider) throw new Error("No AI provider configured");
    this.provider.setModel(model);
  }

  setProvider(provider: StreamingProvider): void {
    this.provider = this.wrapProvider(provider);
    this.wireLoopDeps();

    // Restore last reflection from event log — creature wakes with behavioral learning intact
    void this.gradientManager.restoreLastReflection();

    // On session resume with a provider now available, reflect on the previous
    // session in background. The creature digests what happened while it slept.
    // The result is available to buildSelfAwareness() on subsequent turns.
    if (
      this.conversation.forTurn(TurnPrincipal.OWNER).getSessionInfo()?.continued &&
      this.conversation.getHistory().length > 0
    ) {
      void this.reflectAndStore();
    }
  }

  /**
   * Wrap a provider so credential-class secrets a user typed into an UNMARKED
   * cloud session are masked before they reach the model (the additive outbound
   * floor behind `assertSensitivityPermitsAiCall`, which blocks whole calls when
   * the SESSION tier is medical/financial/secret). No-op on a sovereign provider.
   * The callbacks are resolved lazily at generate-time, so this is safe to call
   * from the constructor before `this.policy` is assigned. See
   * `secret-redacting-provider.ts`.
   */
  private wrapProvider(provider: StreamingProvider): StreamingProvider {
    return new SecretRedactingProvider(provider, {
      isSovereign: () => this.providerIsSovereign(),
      redact: (text) => this.policy.redactForCloudEgress(text),
      onRedacted: (info) => this.emitSecretRedactedEvent(info),
    });
  }

  /**
   * Record a `SecretRedactedFromEgress` audit event when the secret-redacting
   * provider masked credential-class secrets from an outbound payload — the
   * privacy-egress sibling of the `SensitivityGateFired` emission, turning the
   * otherwise-silent redaction into an inspectable trail. STRICTLY metadata
   * (count + credential-class label names + provider mode), never the secret.
   * Fire-and-forget, like the gate's audit write.
   */
  private emitSecretRedactedEvent(info: { count: number; labels: string[] }): void {
    const payload: SecretRedactedFromEgressPayload = {
      redacted_count: info.count,
      labels: info.labels,
      provider_mode: this._providerMode ?? "unset",
    };
    void this.events.appendWithClock({
      event_id: crypto.randomUUID(),
      motebit_id: this.motebitId,
      timestamp: Date.now(),
      event_type: EventType.SecretRedactedFromEgress,
      payload: payload as unknown as Record<string, unknown>,
      tombstoned: false,
    });
  }

  /** Access the tool registry to register additional tools at runtime. */
  getToolRegistry(): SimpleToolRegistry {
    return this.toolRegistry;
  }

  /**
   * v1.5 — sign a `ComputerSessionReceipt` body with the runtime's
   * identity key. Apps construct the body via
   * `sessionManager.summarize(...)` and pass it here; the runtime
   * stamps `suite` + `signature` and embeds the public key (hex) so
   * the receipt is independently verifiable. Returns `null` when the
   * runtime has no signing key (test / non-Tauri / pre-bootstrap),
   * matching the fail-closed contract used by the tool-invocation
   * receipt path: no key → no receipt.
   *
   * Why this lives on the runtime: signing is the runtime's
   * responsibility (it holds `_signingKeys`); apps construct the
   * body but never see private keys. Same separation as
   * `signToolInvocationReceipt` — the runtime is the one signing
   * site for every artifact bound to the motebit's identity.
   */
  async signComputerSessionReceiptBody(
    body: Omit<SignableComputerSessionReceipt, "public_key">,
  ): Promise<ComputerSessionReceipt | null> {
    if (!this._signingKeys || this._signingKeysErased) return null;
    return signComputerSessionReceipt(
      body,
      this._signingKeys.privateKey,
      this._signingKeys.publicKey,
    );
  }

  /**
   * Hash a per-action structural roll-up (forwards to
   * `@motebit/crypto`'s `hashComputerSessionActions`). Re-exported on
   * the runtime so apps don't need to add a direct `@motebit/crypto`
   * dependency just for the digest helper — the runtime is already a
   * crypto consumer for the signing path.
   */
  async hashComputerSessionActions(
    actions: ReadonlyArray<ComputerSessionActionRecord>,
  ): Promise<string> {
    return hashComputerSessionActions(actions);
  }

  /**
   * Execute a local tool directly — the deterministic, LLM-free path
   * for surface affordances that must invoke a specific tool (e.g. a
   * slash command firing `read_url` with a user-supplied URL, a user
   * tap re-running a rested fetch). Mirrors the same activity +
   * signed-receipt hooks the AI loop fires, but with
   * `invocation_origin` defaulting to `"user-tap"` so the audit
   * trail discriminates user-driven invocations from model-mediated
   * ones.
   *
   * Per the surface-determinism doctrine, explicit UI affordances
   * MUST route through a typed capability path, never through a
   * constructed prompt. This method is that path for *local* tools;
   * `invokeCapability` remains the path for relay-delegated capabilities.
   *
   * Returns the tool's `ToolResult` so the caller can react inline
   * (e.g. show a toast on failure). The signed receipt + activity
   * events fire as side effects through the configured sinks.
   */
  async invokeLocalTool(
    name: string,
    args: Record<string, unknown>,
    options: {
      invocationOrigin?: IntentOrigin;
      /**
       * A human already approved THIS exact action out of band (the
       * daemon's persisted approval queue, resolved after a restart when
       * the paused turn can no longer resume). Satisfies the approval
       * band the same way a user tap does — and, like a tap, never a
       * hard deny and never R4_MONEY. The receipt's `invocation_origin`
       * stays whatever the caller passes (e.g. "scheduled"); the consent
       * itself is a separate signed artifact.
       */
      humanApproved?: boolean;
      /**
       * The goal run this invocation belongs to, stamped on the audit row
       * (`run_id`) so a restart can classify the call by run: a decision row
       * with no completion row under this run means "prepared; effect
       * unknown" and holds the goal instead of repeating the call.
       */
      runId?: string;
      /**
       * The relay the carried approval (`humanApproved`) was decided under,
       * as recorded with it. Required for a relay-bound tool: a
       * `humanApproved` call to one without it, or with a relay that is not
       * the bound one, is refused `relay_changed` before the tool runs.
       * The runtime converts it into the binding generation itself — a
       * caller never supplies a `ToolCall` (it would carry the caller's
       * own principal and money capability).
       */
      approvedUnderRelay?: ApprovalRelayIdentity;
    } = {},
  ): Promise<ToolResult> {
    const invocationId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `inv-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const startedAt = Date.now();
    const origin: IntentOrigin = options.invocationOrigin ?? "user-tap";

    // One authority, no exceptions. The local-tool affordance routes through
    // the SAME policy gate as the AI loop — a local frontend is not an
    // exception (docs/doctrine/surface-authority-model.md § keystone). A
    // genuine user tap IS the human-in-the-loop approval
    // (docs/doctrine/surface-determinism.md), so it satisfies the approval
    // band for reversible/irreversible local tools without a second modal —
    // but it never overrides a hard deny, and never clears R4_MONEY. Only a
    // verified standing grant clears R4 (docs/doctrine/memory-never-confers-authority.md),
    // and a fresh per-invocation TurnContext carries none, so R4 always blocks
    // here. `validate()` writes the audit entry internally, so every decision —
    // allow or deny — is recorded. Enforced by `check-local-tool-gated`.
    // Every refusal below is a call that did not run: it gets a signed
    // `denied` receipt, the same as an AI-loop refusal does.
    const refuseLocalCall = async (error: string): Promise<ToolResult> => {
      await this.signLocalToolReceipt({
        invocationId,
        name,
        args,
        startedAt,
        completedAt: Date.now(),
        status: "denied",
        visibleResult: error,
        origin,
      });
      return { ok: false, error };
    };
    const toolDef = this.toolRegistry.list().find((t) => t.name === name);
    if (!toolDef) {
      // Unknown, or scoped out of the current presence mode: unclassifiable,
      // so the gate cannot risk-assess it. Fail closed — it must not run.
      return refuseLocalCall(`Tool "${name}" is not available`);
    }
    // A carried approval for a relay-bound tool runs only under the relay it
    // was approved under. The comparison and the generation it converts to
    // are read in ONE synchronous step, and nothing below awaits before
    // `execute`; the handler compares the generation with its own snapshot,
    // so a rebind that lands inside `execute` is refused there.
    let approvedCall: ToolCall | undefined;
    if (options.humanApproved === true && this.toolRegistry.isRelayBound(name)) {
      if (!sameRelayIdentity(options.approvedUnderRelay, relayIdentityOf(this._relayBinding))) {
        // The receipt is signed `denied`; the caller gets the runtime's own
        // marked refusal (`isRelayChangedResult`), which no handler can forge.
        await refuseLocalCall(RELAY_CHANGED_RESULT.error);
        return relayChangedRefusal();
      }
      approvedCall = { ...OWNER_CALL, approvedRelayGeneration: this._relayGeneration };
    }
    const turnCtx = this.policy.createTurnContext(options.runId);
    const decision = this.policy.validate(toolDef, args, turnCtx);
    if (!decision.allowed) {
      return refuseLocalCall(decision.reason ?? `Tool "${name}" blocked by policy`);
    }
    if (decision.requiresApproval) {
      const tapSatisfiesApproval =
        (origin === "user-tap" || options.humanApproved === true) &&
        classifyTool(toolDef).risk < RiskLevel.R4_MONEY;
      if (!tapSatisfiesApproval) {
        return refuseLocalCall(
          decision.reason ?? `Tool "${name}" requires approval a ${origin} invocation cannot grant`,
        );
      }
      // Ledger: the paused decision is proceeding on a human's say-so.
      // Written BEFORE the call so a death after it holds as unknown.
      this.policy.recordApprovalSatisfied(
        turnCtx,
        decision,
        name,
        args,
        options.humanApproved === true ? "human-approved" : "user-tap",
      );
    }

    let result: ToolResult;
    try {
      // OWNER_CALL is the registry's own default for a call that names none.
      result = await this.toolRegistry.execute(name, args, approvedCall ?? OWNER_CALL);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      result = { ok: false, error: msg };
    }

    const completedAt = Date.now();
    // The registry's outbound-sensitivity hook refused the call (A0): it
    // did not run, so it is recorded DENIED — the ledger row and the signed
    // receipt — never `failed`. The mark is the runtime's own, unforgeable.
    // So is the money guard's marked refusal (a money call not admitted).
    if (isOutboundSensitivityRefusal(result) || isMoneyAdmissionRefusal(result)) {
      this.policy.recordResult(
        turnCtx,
        decision,
        name,
        args,
        "denied",
        completedAt - startedAt,
        moneyAdmissionLedgerReason(result),
      );
      await refuseLocalCall(result.error ?? OUTBOUND_REFUSED_REASON);
      return result;
    }
    // Completion row for the decision the gate wrote above — closes the
    // durable-execution ledger for this call before any sink can throw.
    this.policy.recordResult(turnCtx, decision, name, args, result.ok, completedAt - startedAt);
    // The deterministic-affordance path closes the ledger, so it records
    // its evidence too — after the ledger row, and guarded. A `read_url`
    // fired from a chip tap content-addresses the same bytes as one the
    // model asked for, and discarding that pointer would make what a run
    // can prove depend on who started it.
    this.recordEvidenceSafely(turnCtx, decision, name, result);
    const visibleResult = result.ok ? (result.data ?? null) : (result.error ?? null);

    // Fire the live activity channel first — the slab renders
    // immediately; receipt lands right after.
    if (this._onToolActivity) {
      try {
        this._onToolActivity({
          invocation_id: invocationId,
          task_id: invocationId,
          tool_name: name,
          args,
          result: visibleResult,
          started_at: startedAt,
          completed_at: completedAt,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this._logger.warn(`[runtime] onToolActivity sink threw: ${msg}`);
      }
    }

    // Sign + fire the receipt with the handler's verdict as status
    // (consistent with the StreamingManager path).
    await this.signLocalToolReceipt({
      invocationId,
      name,
      args,
      startedAt,
      completedAt,
      status: result.ok ? "completed" : "failed",
      visibleResult,
      origin,
    });

    return result;
  }

  /**
   * Sign one `invokeLocalTool` receipt and deliver it: the durable sink first
   * (awaited, fail-closed — a missing key, a signing fault or a rejection
   * throws to the caller), then the buffer + surface bus. Without a durable
   * sink, a missing key means no receipt and a signing fault is logged, as
   * on the StreamingManager path.
   */
  private async signLocalToolReceipt(p: {
    invocationId: string;
    name: string;
    args: Record<string, unknown>;
    startedAt: number;
    completedAt: number;
    status: "completed" | "failed" | "denied";
    visibleResult: unknown;
    origin: IntentOrigin;
  }): Promise<void> {
    const durable = this._toolReceiptSink;
    if (!this._signingKeys || this._signingKeysErased) {
      if (durable) {
        throw new Error(
          `tool receipt for ${p.name} cannot be signed (no signing identity); the durable receipt sink requires one`,
        );
      }
      return;
    }
    let signed: import("@motebit/crypto").SignableToolInvocationReceipt;
    try {
      const argsHash = await hashToolPayload(p.args);
      const resultHash = await hashToolPayload(p.visibleResult ?? null);
      signed = await signToolInvocationReceipt(
        {
          invocation_id: p.invocationId,
          // Standalone invocation — no enclosing task_id. Use the
          // invocation_id as the task_id so the receipt is still a
          // valid signed artifact.
          task_id: p.invocationId,
          motebit_id: this.motebitId,
          device_id: this._deviceId,
          tool_name: p.name,
          started_at: p.startedAt,
          completed_at: p.completedAt,
          status: p.status,
          args_hash: argsHash,
          result_hash: resultHash,
          invocation_origin: p.origin,
        },
        this._signingKeys.privateKey,
        this._signingKeys.publicKey,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (durable) {
        throw new Error(`tool receipt for ${p.name} could not be signed: ${msg}`, { cause: err });
      }
      this._logger.warn(`[runtime] tool-invocation-receipt sign failed: ${msg}`);
      return;
    }
    if (durable) await durable.append(signed);
    if (this._onToolInvocation) {
      try {
        this._onToolInvocation(signed);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this._logger.warn(`[runtime] onToolInvocation sink threw: ${msg}`);
      }
    }
  }

  /**
   * Access the loop dependencies for direct use by `PlanEngine`. The
   * deps are returned **already branded** as `SensitivityCleared<...>` —
   * this method fires `assertSensitivityPermitsAiCall` internally so
   * the runTurn family receives compile-time proof the gate ran.
   *
   * Returns `null` when AI is not yet wired (no provider). Throws
   * `SovereignTierRequiredError` when effective sensitivity blocks
   * the configured provider — schedulers should let that propagate
   * (sensitivity violations are NOT a fall-back-to-single-turn
   * condition; they're a fail-closed signal to the user).
   */
  getLoopDeps(): SensitivityCleared<MotebitLoopDependencies> | null {
    if (!this.loopDeps) return null;
    return this.assertSensitivityPermitsAiCall("sendMessageStreaming");
  }

  setLocalCapabilities(caps: DeviceCapability[]): void {
    this._localCapabilities = caps;
    this.planEngine.setLocalCapabilities(caps);
  }

  /**
   * Set (or, with `undefined`, clear) the PlanEngine's step-delegation
   * adapter — a NON-relay adapter only (a test double, collaborative,
   * sovereign): one that reports a `relayIdentity` is refused, because a
   * relay plan-step adapter is built by `bindRelay` from the binding (design
   * 4b §2; `check-runtime-single-relay-binding`). A runtime-owned adapter
   * installed now is aborted and forgotten first.
   */
  setDelegationAdapter(adapter: StepDelegationAdapter | undefined): void {
    if (adapter != null && adapter.relayIdentity != null) {
      throw new Error(
        "setDelegationAdapter takes a non-relay adapter only: a relay plan-step adapter is built by bindRelay({ planSteps }) or createPollingDelegationAdapter()",
      );
    }
    this._planStepAdapter.release();
    this.planEngine.setDelegationAdapter(adapter);
  }

  /**
   * `delegate --plan`'s HTTP-polling plan-step adapter, built from the
   * binding (design 4b §3.4): it reads the relay URL and token from the
   * current snapshot per request, mints its submit token per submission,
   * reports the binding's relay identity, sends every request through an
   * abortable fetch, and is installed as the runtime-owned adapter — so
   * `unbindRelay` or a new generation aborts it. Null (nothing installed)
   * while unbound or when the relay URL cannot be pinned.
   */
  createPollingDelegationAdapter(opts: PollingPlanStepOptions = {}): StepDelegationAdapter | null {
    return this._planStepAdapter.installPolling(opts);
  }

  /**
   * The owner's read-only view of held delegated plan steps (design 4b
   * §3.3, A1): each held step's plan, reason, relay pin key and since-when
   * (`PlanEngine.listHeldSteps`; render with `describeHeldPlanStep`).
   * Writes nothing, and nothing here ends a held step.
   */
  listHeldPlanSteps(): HeldPlanStep[] {
    return this.planEngine.listHeldSteps(this.motebitId);
  }

  /**
   * Create a sovereign delegation adapter for relay-free multi-hop delegation (settlement spec §9.1).
   * Returns null if signing keys or wallet rail are not configured.
   *
   * DISABLED (#887): throws `SovereignPayForwardDisabledError` before any
   * discovery or payment while `SOVEREIGN_PAY_FORWARD_ENABLED` is false —
   * see `sovereign-pay-forward-gate.ts`.
   *
   * Takes no URL (design 4b §3.6): it discovers through the BOUND relay,
   * with the binding's token source, so it cannot point elsewhere. Null
   * while unbound.
   */
  createSovereignDelegationAdapter(opts?: {
    deviceId?: string;
    routingStrategy?: "cost" | "quality" | "balanced";
    maxRetries?: number;
    onDelegationFailure?: (
      step: import("@motebit/sdk").PlanStep,
      attempt: number,
      error: string,
      failedAgentId?: string,
    ) => void;
  }): StepDelegationAdapter | null {
    if (!SOVEREIGN_PAY_FORWARD_ENABLED) throw new SovereignPayForwardDisabledError();
    if (!this._signingKeys || !this._solanaWallet) return null;
    const binding = this._relayBinding;
    if (binding == null) return null;
    const discoveryUrl = binding.syncUrl;
    const bindingToken = binding.authToken;

    const signingKeys = this._signingKeys;
    const solanaWallet = this._solanaWallet;
    const deviceId = opts?.deviceId ?? "runtime-default";

    const config = {
      discoveryUrl,
      // First-person routing: the SAME selector the relay-mediated P2P hire
      // uses (own agent_trust ledger + bond), so the relay's candidate order
      // is never the choice. No signed tick token exists on this path, so no
      // exploration seed: the ranking is pure first-person exploit.
      selectWorker: (
        candidates: ReadonlyArray<{ motebit_id: string; unitCost?: number; bonded?: boolean }>,
        context: { capability: string },
      ) => this.firstPersonWorkerSelector({ capability: context.capability })(candidates),
      motebitId: this.motebitId,
      deviceId,
      signingKeys,
      // The rail object itself: `SolanaWalletRail.confirmSend` is the
      // read-only "did my failed send land?" lookup the adapter consults
      // before a send error may count as "not paid" (#887). A rail without
      // it makes every send error "payment status unknown" (fail-closed).
      walletRail: solanaWallet,
      // The same durable per-identity ledger the relay-mediated paths write
      // (#884): each pay-forward payment is recorded before the task is
      // presented, and a worker holding a paid, unretrieved result is
      // refused before any money moves.
      // Its records name the relay this adapter discovers and pays through
      // (the ledger's writers require one).
      paidLedger: {
        check: (worker: string, capability: string) =>
          this._paidIntentLedger.check(worker, capability),
        recordInFlight: (entry: UnretrievedPayment) =>
          this._paidIntentLedger.recordInFlight(entry, discoveryUrl),
        recordSettledUnretrieved: (entry: UnretrievedPayment) =>
          this._paidIntentLedger.recordSettledUnretrieved(entry, discoveryUrl),
        resolve: (taskId: string) => this._paidIntentLedger.resolve(taskId),
      },
      logger: this._logger,
      // The relay fee leg, bound to the discovery relay's SIGNED (and
      // capped) rate under its pinned key; the treasury derives from that
      // key, never a fetched value. No pinned key ⇒ every paid hire refuses.
      relayFee: async (): Promise<{ treasuryAddress: string; feeRate: number }> => {
        const pinned = binding.relayPublicKey;
        if (pinned == null) throw new Error("no pinned relay key for the fee leg");
        const rate = await fetchSignedRelayFeeRate({
          relayUrl: discoveryUrl,
          expectedKeyHex: pinned,
        });
        if (!rate.ok) throw new Error(rate.error.message);
        return { treasuryAddress: base58Encode(hexToBytes(pinned)), feeRate: rate.feeRate };
      },
      authToken: (audience?: TokenAudience) => bindingToken(audience ?? "market:query"),
      routingStrategy: opts?.routingStrategy,
      maxRetries: opts?.maxRetries,
      onDelegationFailure: opts?.onDelegationFailure,
      mintAudienceToken: async (
        input: { mid: string; did: string; aud: string; sub?: string; ttlMs?: number },
        privateKey: Uint8Array,
      ): Promise<{ token: string }> => {
        // The minter owns iat/exp/jti/suite assembly — the planner's inline
        // structural type carries no cryptosuite or freshness coupling.
        const { mintAudienceToken: mint } = await import("@motebit/encryption");
        return mint(input, privateKey);
      },
      verifyReceipt: async (
        receipt: import("@motebit/sdk").ExecutionReceipt,
        publicKey: Uint8Array,
      ): Promise<boolean> => {
        return verifyExecutionReceipt(receipt, publicKey);
      },
      hexToBytes,
      hash: async (data: Uint8Array): Promise<string> => {
        const { hash: h } = await import("@motebit/encryption");
        return h(data);
      },
    };

    let adapter: StepDelegationAdapter | undefined;
    return {
      // Not a relay adapter: it pays before it submits, so it settles no
      // held step (design 4b §2).
      relayIdentity: null,
      async delegateStep(...args) {
        if (!adapter) {
          const mod = await import("@motebit/planner");
          adapter = new mod.SovereignDelegationAdapter(config);
        }
        return adapter.delegateStep(...args);
      },
    };
  }

  /**
   * The first-person worker selector (docs/doctrine/first-person-worker-routing.md):
   * ranks capability-admissible candidates by THIS motebit's own `agent_trust`
   * ledger (pairwise trust + capability-scoped reliability) plus any
   * relay-verified bond, and FREEZES the routing-decision basis for the
   * choice (`onBasis`). It never signs: the transcript is minted only when the
   * payment is committed (`workerSelection`). Shared by the relay-mediated P2P
   * hire and the sovereign pay-forward adapter, so neither path ever takes a
   * relay's ranking as the choice.
   *
   * Exploration (exploration-as-market-vitality.md) runs only with an
   * `exploreSeed` — the signed tick token's signature — because the draw must
   * be reproducible from a signed artifact, never a hidden `Math.random`.
   * Without a seed the ranking is pure first-person exploit.
   *
   * An exact paid tie hires nobody: when two or more candidates share EXACTLY
   * the top score and one of them has a price above 0, the `motebit_id`
   * tie-break would decide who is paid, so the selector returns null
   * (`worker_selection_required`) — before any freeze or log. Prices are
   * quantised to whole micro-units here, so the frozen `unit_cost` is the one
   * the tie check and the transcript both read.
   */
  private firstPersonWorkerSelector(opts: {
    capability: string;
    exploreSeed?: string;
    onBasis?: (basis: RoutingDecisionBasis) => void;
  }): WorkerSelector {
    return async (candidates) => {
      const rankable = await Promise.all(
        candidates.map(async (c) => ({
          motebit_id: c.motebit_id,
          trustRecord: await this.getAgentTrust(c.motebit_id),
          // Quantised to the micro-unit the payment can actually carry.
          ...(c.unitCost != null ? { unitCost: fromMicro(toMicro(c.unitCost)) } : {}),
          // Relay-verified commitment bond → exploration PRIORITY
          // (a faster shot, never a quality score — the sybil-swarm
          // bound of docs/doctrine/exploration-as-market-vitality.md
          // Inc 2, live on real hops now that discovery surfaces it).
          ...(c.bonded === true ? { bonded: true } : {}),
        })),
      );
      // Representative stakes = the cheapest admissible option (what a
      // cost-aware pick leans toward). Explore where a bad pick is cheap.
      // No signed seed ⇒ no exploration (strength 0, pure exploit).
      const repCostUsd = Math.min(...rankable.map((r) => r.unitCost ?? 0));
      const strength = opts.exploreSeed != null ? explorationStrengthForStakes(repCostUsd) : 0;
      // Scope the reliability posterior to the capability being hired:
      // competence is a skill, so a worker's `web_search` history does not
      // inflate its `read_url` estimate. The pairwise trust level (the
      // relationship) still speaks through the prior.
      const capability = opts.capability;
      // The produced-basis emitter runs the REAL ranking and freezes
      // exactly what it consumed — winner, explored flag, and the
      // transcript basis in one pass
      // (docs/doctrine/routing-decision-transcript.md Inc 3).
      const { winner, basis, ranking } = rankWorkersWithBasis(this.motebitId, rankable, {
        capability,
        ...(opts.exploreSeed != null ? { explore: { seed: opts.exploreSeed, strength } } : {}),
      });
      // An exact tie at the top, with money on it, is not a decision: the
      // id tie-break would choose who is paid. Hire nobody.
      const tied = topScoreTie(ranking);
      if (
        tied.length >= 2 &&
        tied.some((t) => (rankable.find((r) => r.motebit_id === t.motebit_id)?.unitCost ?? 0) > 0)
      ) {
        return null;
      }
      if (winner != null && basis != null) {
        // Surface the "why" — the sub-hop routing decision, including
        // whether exploration overrode the exploit-favorite (the honest
        // "why the newcomer got tried" signal).
        this._logger.warn("routing.worker_selected", {
          selected: winner.motebit_id,
          capability,
          candidates: rankable.length,
          strength: Number(strength.toFixed(3)),
          explored: basis.explored,
          quality: Number(winner.route.trust.toFixed(3)),
          bonded: rankable.find((r) => r.motebit_id === winner.motebit_id)?.bonded === true,
        });
        // Freeze the basis at selection (produced-basis: the code path that
        // made the decision, never reconstructed). It is signed later, and
        // only if the payment is committed.
        opts.onBasis?.(basis);
      }
      return winner?.motebit_id ?? null;
    };
  }

  /**
   * One hire's selection: the first-person selector, and the
   * payment-committed hook that mints the hire's routing-decision transcript
   * from the basis frozen at selection. The payer calls the hook only when
   * the builder returned, or threw and the chain could not rule out that the
   * payment landed; at most one transcript is minted per hire.
   */
  private workerSelection(opts: { capability: string; exploreSeed?: string }): {
    selectWorker: WorkerSelector;
    onPaymentCommitted: () => Promise<RoutingDecisionTranscript | null>;
  } {
    const state: { frozen: RoutingDecisionBasis | null; minted: boolean } = {
      frozen: null,
      minted: false,
    };
    return {
      selectWorker: this.firstPersonWorkerSelector({
        ...opts,
        onBasis: (basis) => {
          state.frozen = basis;
        },
      }),
      onPaymentCommitted: async () => {
        if (state.frozen == null || state.minted) return null;
        state.minted = true;
        return this.mintRoutingTranscript(state.frozen);
      },
    };
  }

  /**
   * Sign a frozen routing-decision basis. Reveals, never authorizes — a
   * failure is logged (`routing.transcript_mint_failed`) and returns null;
   * it never fails the hire.
   */
  private async mintRoutingTranscript(
    basis: RoutingDecisionBasis,
  ): Promise<RoutingDecisionTranscript | null> {
    if (this._signingKeys == null) return null;
    try {
      const transcript = await signRoutingTranscript(
        {
          spec: "motebit/routing-transcript@1.0",
          delegator_motebit_id: this.motebitId,
          delegator_public_key: cryptoBytesToHex(this._signingKeys.publicKey),
          issued_at: Date.now(),
          ...basis,
        },
        this._signingKeys.privateKey,
      );
      this._recentRoutingTranscripts.push(transcript);
      if (this._recentRoutingTranscripts.length > 50) {
        this._recentRoutingTranscripts.shift();
      }
      this._logger.warn("routing.transcript_minted", {
        winner: transcript.winner_motebit_id,
        capability: transcript.capability,
        candidates: transcript.candidates.length,
        explored: transcript.explored,
        // The signature is the transcript's collision-resistant handle (it
        // covers the JCS-canonical bytes) — the binding key a consumer
        // joins on.
        transcript_sig: transcript.signature.slice(0, 16),
      });
      return transcript;
    } catch (err) {
      this._logger.warn("routing.transcript_mint_failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    }
  }

  setCollaborativeAdapter(adapter: CollaborativeDelegationAdapter | undefined): void {
    this.planEngine.setCollaborativeAdapter(adapter);
  }

  /** Create and execute a plan for a goal prompt. */
  async *executePlan(
    goalId: string,
    goalPrompt: string,
    runId?: string,
    privateKey?: Uint8Array,
  ): AsyncGenerator<PlanChunk> {
    yield* this.planExecution.executePlan(goalId, goalPrompt, runId, privateKey);
  }

  /**
   * Enter a scheduled goal run (`goal-run.ts`): raises the run's content
   * floor to the goal's stamp — a goal written at Secret runs only
   * on-device; an external provider refuses with
   * `SovereignTierRequiredError` — and returns the run, through which the
   * scheduler admits every earlier outcome and related goal into the
   * prompt. The caller MUST `end()` it (finally).
   */
  beginGoalRun(goal: GoalRunGoal, opts: { inherit?: SensitivityLevel } = {}): GoalRunScope {
    return createGoalRun({
      goal,
      ...(opts.inherit != null ? { inherit: opts.inherit } : {}),
      effective: () => this.getEffectiveSessionSensitivity(),
      raise: (tier) => this.raiseContentFloor(tier),
      assert: () => {
        if (this.loopDeps) this.assertSensitivityPermitsAiCall("executePlanStep");
      },
    });
  }

  /**
   * The stamp for goal text written now — a goal the owner creates, or a
   * sub-goal the model writes outside a run (`goal-run.ts`).
   */
  goalCreationSensitivity(): SensitivityLevel {
    return this.interiorWriteSensitivity();
  }

  /**
   * The stamp for interior content written NOW outside a goal run — a
   * memory a surface or a remote caller stores directly, a goal the owner
   * creates: the effective tier (session × slab × content floor) at the
   * context-safe ceiling. Writers pass it; there is no default to `none`.
   */
  interiorWriteSensitivity(): SensitivityLevel {
    return derivedSensitivity(this.getEffectiveSessionSensitivity());
  }

  /**
   * The ONE governed write a remote or peer caller's memory takes (#956):
   * `motebit_remember` on every door — the in-process daemon, the attached
   * frame (`peer_memory_store`) and `wireServerDeps` — calls this and holds
   * no raw graph write of its own (`check-peer-memory-write-chokepoint`).
   *
   * In one body, in order:
   *  1. a declared sensitivity that is not a sensitivity level (including
   *     `""`) is refused as `input` — never silently floored (D4);
   *  2. the stamp is the session's write tier, or the declared tier when
   *     higher — never below `interiorWriteSensitivity()`;
   *  3. the candidate is evaluated under the FIXED peer floor
   *     (`peerMemoryGovernor`, D1), never the owner's governance config;
   *  4. only a `PERSISTENT` decision is written (D2/D3): `EPHEMERAL`
   *     (injection-capped, below threshold), `REJECTED`, a missing decision
   *     or a throwing evaluation are all refused as `governance` — before
   *     anything is embedded;
   *  5. provenance is hard-coded `peer_agent`, never caller-derived.
   *
   * A refusal is a VALUE, and carries no reason: the governor's reason can
   * name the owner's session tier, so it never leaves the runtime. Errors
   * from `embed` or the graph write propagate (infrastructure, not policy).
   */
  async storePeerMemory(
    content: string,
    declaredSensitivity: unknown,
    embed: (text: string, sensitivity: SensitivityLevel) => Promise<number[]>,
  ): Promise<{ ok: true; node_id: string } | { ok: false; refusal: "governance" | "input" }> {
    if (
      declaredSensitivity !== undefined &&
      (typeof declaredSensitivity !== "string" || !isSensitivityLevel(declaredSensitivity))
    ) {
      return { ok: false, refusal: "input" };
    }
    const writeTier = this.interiorWriteSensitivity();
    const candidate = {
      content,
      confidence: 0.7,
      sensitivity:
        declaredSensitivity === undefined
          ? writeTier
          : maxSensitivity(writeTier, declaredSensitivity),
    };
    let decision: import("@motebit/policy").MemoryDecision | undefined;
    try {
      decision = this.peerMemoryGovernor.evaluate([candidate])[0];
    } catch {
      return { ok: false, refusal: "governance" };
    }
    if (decision === undefined || decision.memoryClass !== MemoryClass.PERSISTENT) {
      return { ok: false, refusal: "governance" };
    }
    const governed = decision.candidate;
    const embedding = await embed(governed.content, governed.sensitivity);
    // Field by field, never a spread: only what the governor decided crosses
    // into the graph, and the provenance is this line's, never the candidate's.
    const node = await this.memory.formMemory(
      {
        content: governed.content,
        confidence: governed.confidence,
        sensitivity: governed.sensitivity,
        ...(governed.memory_type !== undefined ? { memory_type: governed.memory_type } : {}),
        source: "peer_agent",
      },
      embedding,
    );
    return { ok: true, node_id: node.node_id };
  }

  /** Return the execution manifest produced by the last `executePlan()` call. */
  getLastExecutionManifest(): GoalExecutionManifest | null {
    return this.planExecution.getLastExecutionManifest();
  }

  /** Resume an existing plan that was paused (e.g. waiting for approval). */
  async *resumePlan(planId: string, runId?: string): AsyncGenerator<PlanChunk> {
    yield* this.planExecution.resumePlan(planId, runId);
  }

  /** Recover delegated steps that were orphaned (e.g. tab closed during delegation). */
  async *recoverDelegatedSteps(): AsyncGenerator<PlanChunk> {
    if (!this.loopDeps) return;
    // Recovery resumes the active plans — a send at their stamp.
    const restore = this.raiseContentFloor(this.planExecution.activePlansSensitivity());
    try {
      // Recovery IS a bytes-leave moment — gate fires before passing
      // branded deps into the plan-execution manager.
      const clearedLoopDeps = this.assertSensitivityPermitsAiCall("sendMessageStreaming");
      yield* this.planExecution.recoverDelegatedSteps(clearedLoopDeps);
    } finally {
      restore();
    }
  }

  /** Reconstruct a complete execution manifest for a goal from the event log. */
  async replayGoal(goalId: string, privateKey?: Uint8Array): Promise<GoalExecutionManifest | null> {
    return this.planExecution.replayGoal(goalId, privateKey);
  }

  /** Resolves a short goal-id prefix to a full id. See `setGoalIdResolver`. */
  private goalIdResolver: ((prefix: string) => string | null) | null = null;
  /** Answers the return view. See `setRunLedgerReader`. */
  private runLedgerReader: import("@motebit/sdk").RunLedgerReader | null = null;

  /**
   * Register a goal-status resolver so the goals primitive can enforce
   * the §3.4 terminal-state convention. Surface apps call this once
   * after wiring their goal store — e.g. the CLI scheduler passes a
   * closure over its `SqliteGoalStore`. Absent a resolver, the goals
   * primitive trusts the caller and emits every event.
   */
  setGoalStatusResolver(resolver: (goalId: string) => GoalLifecycleStatus): void {
    this._goalStatusResolver = resolver;
  }

  get isOperatorMode(): boolean {
    return this.policy.operatorMode;
  }

  private get operatorDeps(): import("./operator.js").OperatorDeps {
    return {
      keyring: this.keyring,
      policy: this.policy,
      onPolicyChanged: () => this.wireLoopDeps(),
    };
  }

  async setOperatorMode(
    enabled: boolean,
    pin?: string,
  ): Promise<import("./operator.js").OperatorModeResult> {
    return setOperatorMode(this.operatorDeps, enabled, pin);
  }

  async setupOperatorPin(pin: string): Promise<void> {
    return setupOperatorPin(this.keyring, pin);
  }

  async resetOperatorPin(): Promise<void> {
    return resetOperatorPin(this.operatorDeps);
  }

  /**
   * Replace the PolicyGate with a new instance built from the given config.
   * Immutable swap — no mutation of the existing PolicyGate.
   */
  updatePolicyConfig(config: Partial<PolicyConfig>): void {
    // The evidence sink travels with the swap. It did not, and the
    // result was a runtime that stopped recording evidence the moment a
    // user changed any policy setting — silently, and reported
    // afterwards as "none recorded".
    this.policy = new PolicyGate(config, this.toolAuditSink, this.runEvidenceSink);
    this.policy.setEvidenceLogger(this._logger);
    this.wireLoopDeps();
  }

  /**
   * Replace the MemoryGovernor with a new instance built from the given config.
   * Immutable swap — no mutation of the existing MemoryGovernor.
   */
  updateMemoryGovernance(config: Partial<MemoryGovernanceConfig>): void {
    this.memoryGovernor = new MemoryGovernor(config);
    this.wireLoopDeps();
  }

  /**
   * Register external tools under a source ID (e.g. "mcp:filesystem").
   * Merges tools from the given registry, tracking names for bulk unregister.
   */
  registerExternalTools(sourceId: string, registry: ToolRegistry): void {
    const names: string[] = [];
    for (const def of registry.list()) {
      if (!this.toolRegistry.has(def.name)) {
        this.registerOwnerConnectedTool(def, (args) => registry.execute(def.name, args));
        names.push(def.name);
      } else {
        // #943: a same-named tool is already registered (a builtin, or one a
        // surface merged in earlier). The existing entry keeps its handler
        // but is MARKED `localOnly` — the owner-connected floor must not
        // depend on registration order.
        this.toolRegistry.markLocalOnly(def.name);
      }
    }
    this.externalToolSources.set(sourceId, names);
    this.wireLoopDeps();
  }

  /**
   * Register a tool from a server the OWNER connected (an MCP server added
   * in settings / `/mcp add`, or one in the runtime's `mcpServers` config).
   * It acts for the owner against the owner's own accounts and data — the
   * owner's filesystem, mail, Notion — so it is `localOnly` (#943, fail
   * closed): a foreign principal's turn (`motebit_query`, `motebit_task`)
   * is never offered it and a call naming it is refused (#880), and the MCP
   * server never re-serves it (#874). There is no per-server "serve to
   * others" opt-in today; if one is added it must be explicit, never a
   * default.
   */
  private registerOwnerConnectedTool(def: ToolDefinition, handler: ToolHandler): void {
    // `replace`: a same-named tool that reached the registry by another
    // path (a surface merge) is overwritten as owner-connected — the
    // `localOnly` floor wins whatever order things were wired in.
    // ALWAYS outbound (A0): an owner-connected / external tool executes
    // against another process or server (stdio included), so its args leave
    // this runtime. A surface rebuild that dropped the flag, or a source that
    // declares `false`, is overridden — the registry's sensitivity hook then
    // refuses it while the session is elevated.
    this.toolRegistry.replace({ ...def, localOnly: true, outbound: true }, handler);
  }

  /**
   * The `ToolCall` a served request executes under: the owner's own call for
   * the owner principal (the stdio host on the owner's machine), and a
   * FOREIGN call for everything else — fail closed, so an absent or unknown
   * principal is never the owner. Threaded by every serve shape (mcp-server
   * `wireServerDeps`, the CLI daemon's serve, the attached surface), so a
   * foreign caller's refusal is content-free (#943).
   */
  servedToolCall(principal: "owner" | "other" | undefined): ToolCall {
    return principal === "owner" ? OWNER_CALL : FOREIGN_SERVED_CALL;
  }

  /**
   * Record that `toolNames` belong to the motebit MCP server `serverName`,
   * so a call to one renders as a delegation (`delegation_start` /
   * `delegation_complete`, the delegating body state, the settled-hire
   * ledger). For a motebit adapter connected OUTSIDE the runtime's own
   * `mcpServers` path — the CLI REPL owns its config connections (#943).
   */
  registerMotebitToolServer(serverName: string, toolNames: string[]): void {
    for (const name of toolNames) this.motebitToolServers.set(name, serverName);
  }

  /** Forget every tool→server mapping for `serverName` (its `/mcp remove`). */
  unregisterMotebitToolServer(serverName: string): void {
    for (const [tool, server] of [...this.motebitToolServers]) {
      if (server === serverName) this.motebitToolServers.delete(tool);
    }
  }

  /**
   * Remove all tools registered under a source ID.
   */
  unregisterExternalTools(sourceId: string): void {
    const names = this.externalToolSources.get(sourceId);
    if (names) {
      for (const name of names) {
        this.toolRegistry.unregister(name);
      }
      this.externalToolSources.delete(sourceId);
      this.wireLoopDeps();
    }
  }

  /**
   * Resolve one read from an attached rendering frontend — the records
   * half of attach-mode parity
   * (`docs/doctrine/daemon-desktop-unification.md` increment 6). Closed
   * kind registry with strict param validation in `attached-surface.ts`;
   * unknown kinds refuse fail-closed.
   */
  resolveAttachedRead(kind: string, params?: Record<string, unknown>): Promise<unknown> {
    return resolveAttachedRead(this, kind, params);
  }

  /**
   * Resolve one typed panel act from an attached rendering frontend —
   * the acts half. The act registry is deliberately narrow and routes
   * through the same interior choke points the local UI uses;
   * money-shaped acts are structurally absent.
   */
  resolveAttachedAct(kind: string, params?: Record<string, unknown>): Promise<unknown> {
    return resolveAttachedAct(this, kind, params);
  }

  /**
   * The owner-interior options a turn is built with — the owner's trust
   * graph (`buildAgentContext`), the self-model (`gradientManager.buildSelfAwareness`),
   * curiosity hints (fading owner memories), the first-conversation flag,
   * the selected skills — plus the `[Now]` snapshot.
   *
   * #943: a FOREIGN principal's turn gets none of it. Nothing is read or
   * resolved (no trust-graph read, no skill selection, so no `SkillLoaded`
   * event claiming a skill served another principal's turn); only the
   * `[Now]` snapshot is passed, and the loop projects it to its
   * foreign-safe facets (`floorForeignTurnOptions` in `@motebit/ai-core`,
   * the one chokepoint every door — including the approval resume —
   * reaches). Both `sendMessage*` doors build their owner blocks here and
   * nowhere else; `check-memory-source-canonical` scan (e) holds that.
   */
  private async ownerInteriorForTurn(
    text: string,
    runId: string | undefined,
    principal: TurnPrincipal,
  ): Promise<
    Pick<
      TurnOptions,
      | "curiosityHints"
      | "knownAgents"
      | "agentCapabilities"
      | "precisionContext"
      | "firstConversation"
      | "selectedSkills"
      | "sessionState"
    >
  > {
    if (principal.foreign) return { sessionState: await this.getSessionStateSnapshot() };
    const { knownAgents, agentCapabilities } = await withStageTimeout(
      "build_agent_context",
      STAGE_TIMEOUTS_MS.build_agent_context,
      this.buildAgentContext(),
    );
    const selfAwareness = this.gradientManager.buildSelfAwareness(
      this.getEffectiveSessionSensitivity(),
    );
    // When background formation is enabled, ensure any prior turn's
    // queued formation has drained before we rebuild the retrieval
    // context — otherwise `recallRelevant` (inside runTurnStreaming)
    // could miss memories that are mid-formation. Cheap: typical
    // human-conversation cadence leaves the queue drained by the
    // time the next message arrives.
    if (this._deferMemoryFormation) {
      await this.memoryFormation.idle();
    }
    const selectedSkills = await this.resolveSkillsForTurn(text);
    await this.emitSkillLoadEvents(selectedSkills, runId);
    return {
      curiosityHints: this.gradientManager.buildCuriosityHints(
        this.getEffectiveSessionSensitivity(),
      ),
      knownAgents,
      agentCapabilities,
      precisionContext: selfAwareness || undefined,
      firstConversation: this._isFirstConversation || undefined,
      selectedSkills,
      // Prompt-1 — runtime session-state snapshot threaded into the AI's
      // prompt every turn. Closes the runtime-state-confabulation
      // hallucination class (witnessed 2026-05-08: AI claimed
      // browser was open after a refresh closed the session).
      sessionState: await this.getSessionStateSnapshot(),
    };
  }

  private async buildAgentContext(): Promise<{
    knownAgents?: AgentTrustRecord[];
    agentCapabilities?: Record<string, string[]>;
  }> {
    const knownAgents = await this.listTrustedAgents();
    if (knownAgents.length === 0) return {};

    let agentCapabilities: Record<string, string[]> | undefined;
    if (this.serviceListingStore) {
      const listings = await this.serviceListingStore.list();
      const capMap: Record<string, string[]> = {};
      for (const listing of listings) {
        if (listing.capabilities.length > 0) {
          capMap[listing.motebit_id] = listing.capabilities;
        }
      }
      if (Object.keys(capMap).length > 0) agentCapabilities = capMap;
    }

    return { knownAgents, agentCapabilities };
  }

  /**
   * Resolve relevant skills for the current turn via the configured
   * `SkillSelectorHook` (spec/skills-v1.md §7). Returns an empty array
   * when no hook is wired or when the hook throws — selector failures
   * MUST NOT block the AI loop.
   */
  private async resolveSkillsForTurn(
    turn: string,
  ): Promise<import("@motebit/sdk").SkillInjection[] | undefined> {
    if (!this._skillSelector) return undefined;
    try {
      const skills = await this._skillSelector.selectForTurn(turn);
      return skills.length > 0 ? skills : undefined;
    } catch (err: unknown) {
      this._logger.warn("skill_selector_failed", {
        message: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  /**
   * Emit one `EventType.SkillLoaded` event per selected skill into the
   * execution ledger (spec/skills-v1.md §7.4). Best-effort: a failed
   * append is logged but never blocks the AI loop. Audit absence (a
   * skill loaded without a matching event) is preferable to a turn
   * blocked on a transient storage error.
   */
  private async emitSkillLoadEvents(
    skills: import("@motebit/sdk").SkillInjection[] | undefined,
    runId: string | undefined,
  ): Promise<void> {
    if (!skills || skills.length === 0) return;
    for (const skill of skills) {
      try {
        await this.events.appendWithClock({
          event_id: crypto.randomUUID(),
          motebit_id: this.motebitId,
          timestamp: Date.now(),
          event_type: EventType.SkillLoaded,
          payload: {
            skill_id: `${skill.name}@${skill.version}`,
            skill_name: skill.name,
            skill_version: skill.version,
            skill_signature: skill.signature,
            provenance: skill.provenance,
            score: skill.score,
            ...(runId != null ? { run_id: runId } : {}),
            // Sensitivity tier the runtime resolved against at load
            // time. Reads the live session-tier register so audit
            // entries reflect what was actually in force when the
            // skill body crossed into the system context — a stale
            // `"none"` here would mask elevation events from the
            // audit trail. The wire schema is the closed enum
            // `SkillSensitivity`, identical to `SensitivityLevel`.
            session_sensitivity: this._sessionSensitivity,
          },
          tombstoned: false,
        });
      } catch (err: unknown) {
        this._logger.warn("skill_load_event_append_failed", {
          skill_id: `${skill.name}@${skill.version}`,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  async sendMessage(
    text: string,
    runId?: string,
    options?: {
      /**
       * The text is ANOTHER principal's (serve's `motebit_query`), not the
       * owner's: the turn is offered no `localOnly` tool (#880). Narrowing
       * only — it can never widen what a turn may do.
       */
      foreignPrincipal?: boolean;
    },
  ): Promise<TurnResult> {
    // Privacy doctrine gate (CLAUDE.md): "Medical/financial/secret never
    // reach external AI." Fires BEFORE the loopDeps check so a runtime
    // with elevated session sensitivity + non-sovereign provider
    // fail-closes regardless of init state. Default session_sensitivity
    // is `none` — this is a no-op for the common path.
    // See `check-sensitivity-routing` drift gate.
    // TURN ENTRY (#943 round 9): whose words this turn runs is decided
    // here, once, and threaded — never stored where a shared backend reads it.
    const principal = TurnPrincipal.of(options?.foreignPrincipal === true);
    const clearedLoopDeps = this.contentFreeIfForeign(principal.foreign, () =>
      this.assertSensitivityPermitsAiCall("sendMessage"),
    );

    // A foreign caller's busy refusal is content-free: "already processing"
    // would reveal the owner's activity, signed into a task receipt.
    if (this._isProcessing) throw this.busyRefusal(principal);

    this._isProcessing = true;
    const convo = this.conversation.forTurn(principal);
    // Preempt any in-flight consolidation cycle; transition presence to
    // responsive so surfaces stop showing the tending indicator. The cycle
    // sees the abort on its next phase checkpoint and yields.
    this.preemptCycleForUserMessage();
    this.state.pushUpdate({ processing: 0.9, attention: 0.8 });

    try {
      const trimmed = convo.trimmed();
      // #943: none of the owner's interior for a foreign turn.
      const interior = await this.ownerInteriorForTurn(text, runId, principal);
      const result = await runTurn(this.loopDepsForTurn(clearedLoopDeps, principal), text, {
        conversationHistory: trimmed,
        previousCues: this.latestCues,
        runId,
        sessionInfo: convo.getSessionInfo() ?? undefined,
        ...interior,
      });
      convo.pushExchange(text, result.response);
      // First-conversation guidance fades after a few OWNER exchanges
      if (
        !principal.foreign &&
        this._isFirstConversation &&
        this.conversation.getHistory().length >= 5
      ) {
        this._isFirstConversation = false;
      }
      // Accumulate behavioral stats for the intelligence gradient
      this.accumulateTurnStats(result, principal);
      // Session info applies only to the first message after resume
      convo.clearSessionInfo();
      return result;
    } finally {
      // #885: the non-streaming turn has no chunk stream to carry a money
      // warning (a hire's wallet sent another payment, or a payment could
      // not be recorded) — log each one loudly instead of leaving it stashed
      // for some later streaming turn.
      for (const n of this.interactiveDelegation.drainPaymentNotices()) {
        this._logger.warn("delegation.payment_notice", {
          notice: n.notice,
          ...(n.extra_payments != null ? { extra_payments: n.extra_payments } : {}),
          ...(n.ledger_write_failed === true ? { ledger_write_failed: true } : {}),
        });
      }
      this.state.pushUpdate({ processing: 0.1, attention: 0.3 });
      this._isProcessing = false;
      // Return presence to idle so the next idle-tick can fire. enterIdle
      // is unconditional here — if a cycle is still unwinding, its
      // finally's exitTending will see mode!=tending and no-op.
      this.presence.enterIdle();
    }
  }

  /**
   * Project a turn's chunk stream onto the slab's lifecycle events.
   *
   * Wraps an async chunk stream and yields every chunk unchanged,
   * while side-effecting `this.slab` calls so surfaces see the
   * motebit's work materialize on the liquescent plane. See
   * `docs/doctrine/motebit-computer.md` for the item kinds and end
   * states.
   *
   * Slab turn id formula is `slab-turn-${runId}` — adapters that
   * want to navigate to the resting slab item AFTER the turn ends
   * (goal cards' "View result" affordance, history replay, peer
   * delegation receipts referencing a prior turn) compute the same
   * id via the exported `slabTurnIdForRun` helper so the wire shape
   * stays single-sourced. The method is architected as a projection
   * wrapper rather than inline emission in `sendMessageStreaming` /
   * `generateActivation` because:
   *
   *   - The two callers (user turn, activation turn) have identical
   *     slab semantics — one implementation, two call sites.
   *   - Yielding chunks to the caller is a separate concern from
   *     emitting lifecycle events to the slab. Inlining them coupled
   *     both into a 200-line method at the tagged exploration state;
   *     this wrapper is ~120 lines and lives outside `sendMessageStreaming`
   *     so the streaming method stays readable.
   *   - try/catch/finally around the loop handles all exit paths —
   *     normal completion (`restItem` with final text / default outcome),
   *     failure (`endItem` with failed outcome, rethrows), and any
   *     interrupt surfaces through the same cleanup.
   *
   * Kinds emitted here:
   *
   *   - `stream` — one per turn, opened at entry, updated on every
   *     `text` chunk with accumulated text, ended on exit (rests on
   *     success, dissolves on failure).
   *   - `delegation` — one per `delegation_start` chunk; ended on
   *     the matching `delegation_complete` chunk, with the signed
   *     receipt (if returned) triggering a `detach` to an artifact so
   *     the receipt persists in the scene after the slab item clears.
   *   - `tool_call` — one per `tool_status: "calling"` chunk (unless
   *     the tool is a delegation, in which case the delegation item
   *     owns the lifecycle). Kind + mode + endState come from
   *     `toolPolicy(name)` in `./tool-policy.ts`; a tool with
   *     `endState: "rest"` settles on the slab as an open tab, a tool
   *     with `endState: "dissolve"` ripples away.
   */
  private async *projectSlabForTurn(
    stream: AsyncGenerator<StreamChunk>,
    options: {
      turnId: string;
      runId?: string;
      activationOnly?: boolean;
      /**
       * Goal-context annotation, threaded from
       * `sendMessageStreaming`'s `goalContext` option. When present,
       * the slab item's payload carries `goalContext` so the
       * renderer can mark the item as the goal's artifact and the
       * goal card can resolve `last_turn_id` → this item. Doctrine:
       * `docs/doctrine/goal-results.md` §"The three categories".
       */
      goalContext?: { goal_id: string; goal_prompt: string };
    },
  ): AsyncGenerator<StreamChunk> {
    const { turnId, runId, activationOnly, goalContext } = options;
    const basePayload = activationOnly
      ? { text: "", runId, activationOnly: true as const, ...(goalContext ? { goalContext } : {}) }
      : { text: "", runId, ...(goalContext ? { goalContext } : {}) };
    this.slab.openItem({ id: turnId, kind: "stream", payload: basePayload });

    let accumulatedText = "";
    let outcome: SlabItemOutcome = { kind: "completed" };
    const toolItemIds = new Map<string, string>();
    // slab item id → tool_call_id (the receipt's invocation_id).
    const toolItemInvocationIds = new Map<string, string>();
    const delegationToolNames = new Set<string>();

    try {
      for await (const chunk of stream) {
        // What we re-emit downstream. Band-projected tool acts are
        // re-emitted with the produced narration attached; everything
        // else passes through unchanged.
        let forward: StreamChunk = chunk;
        if (chunk.type === "text") {
          accumulatedText += chunk.text;
          const updatePayload = activationOnly
            ? {
                text: accumulatedText,
                runId,
                activationOnly: true as const,
                ...(goalContext ? { goalContext } : {}),
              }
            : { text: accumulatedText, runId, ...(goalContext ? { goalContext } : {}) };
          this.slab.updateItem(turnId, updatePayload);
        } else if (chunk.type === "delegation_start") {
          // Delegation to a peer motebit — doctrine (motebit-computer.md
          // §Hand): "a packet leaves the slab toward a peer, returns as
          // a bead with a signed receipt." Open the delegation-kind
          // item; the matching tool_status: "calling" is skipped so
          // we don't dual-render.
          delegationToolNames.add(chunk.tool);
          const delegationItemId = `slab-delegation-${turnId}-${chunk.tool}-${Date.now()}`;
          toolItemIds.set(chunk.tool, delegationItemId);
          this.slab.openItem({
            id: delegationItemId,
            kind: "delegation",
            // Stamp `peer_viewport` explicitly — `defaultEmbodimentMode`
            // also resolves "delegation" to "peer_viewport", but every
            // other mode-bearing kind sets mode at the construction
            // site (fetch+virtual_browser, memory+mind). Implicit
            // resolution leaves the contract dependent on a fallback
            // helper rather than the source of truth at open time.
            // Doctrine: motebit-computer.md §"peer_viewport" — driver
            // is the peer agent, observer is motebit (and the user
            // transitively), source is the peer-receipt itself,
            // consent is the signed delegation (the receipt IS the
            // proof — no live re-fire).
            mode: "peer_viewport",
            payload: {
              server: chunk.server,
              tool: chunk.tool,
              motebit_id: chunk.motebit_id,
              status: "outbound",
            },
          });
        } else if (chunk.type === "delegation_complete") {
          const delegationItemId = toolItemIds.get(chunk.tool);
          if (delegationItemId != null) {
            toolItemIds.delete(chunk.tool);
            delegationToolNames.delete(chunk.tool);
            // A signed receipt is durable — pinch to a receipt artifact
            // in the scene so the proof persists after the slab item
            // clears. Unsigned summaries dissolve; the turn's prose
            // already references the outcome.
            const endOutcome: SlabItemOutcome = chunk.full_receipt
              ? {
                  kind: "completed",
                  result: {
                    server: chunk.server,
                    tool: chunk.tool,
                    receipt: chunk.receipt,
                    full_receipt: chunk.full_receipt,
                  },
                  detachAs: "receipt",
                }
              : {
                  kind: "completed",
                  result: { server: chunk.server, tool: chunk.tool, receipt: chunk.receipt },
                };
            this.slab.endItem(delegationItemId, endOutcome);
          }
        } else if (chunk.type === "tool_status") {
          // Delegations own their own slab item (opened on
          // delegation_start, ended on delegation_complete). Skip the
          // generic tool_call path for them to avoid dual-render.
          if (delegationToolNames.has(chunk.name)) {
            // no-op — delegation slab item handles lifecycle
          } else if (chunk.slabProjection === "none") {
            // Slice 2f — state-chrome tools (e.g. `request_control`)
            // declare `slabProjection: "none"` on their
            // ToolDefinition. Their visible representation is a
            // different surface — for `request_control` it's the
            // slab control band (Slice 2b doorbell). Opening a
            // tool_call slab item here would render a duplicate,
            // empty-looking card that competes with the band for
            // attention. Suppress the projection AND the
            // toolItemIds.set so the matching `done` chunk has
            // nothing to dissolve. Doctrine: motebit-computer.md —
            // slab content is body acts; state chrome is overlays.
          } else if (
            chunk.status === "calling" &&
            (chunk.slabProjection === "band" || toolPolicy(chunk.name).projection === "band")
          ) {
            // Band projection — no body item. The act is narrated in the
            // slab's chrome band from a runtime-PRODUCED line (never the
            // model's, never the raw tool name), same register as
            // `task_step_narration`. Nothing is tracked in toolItemIds,
            // so the matching `done` has nothing to settle. Doctrine:
            // motebit-computer.md §"Not on the slab" — a third-person
            // label around raw tool output is a log line, not the eye.
            forward = {
              ...chunk,
              slabProjection: "band",
              narration: describeToolStep(chunk.name, chunk.context),
            };
          } else if (chunk.status === "calling") {
            const toolItemId = `slab-tool-${turnId}-${chunk.name}-${Date.now()}`;
            toolItemIds.set(chunk.name, toolItemId);
            // Two-source mode resolution: chunk.mode (from
            // ToolDefinition.embodimentMode at registration time) wins
            // when present; tool-policy.ts is the safe-floor when the
            // registered tool didn't declare an embodiment.
            //
            // The dispatcher-aware path: apps/web's
            // `registerWebComputerTool` registers `computer` with
            // `embodimentMode: "virtual_browser"`; apps/desktop's
            // `registerComputerTool` registers with `"desktop_drive"`.
            // Same tool name, different surfaces, correct embodiment
            // per dispatcher — without forcing surface-aware code into
            // tool-policy.ts (which is name-keyed and surface-blind).
            // Doctrine: motebit-computer.md §"v1 implementation status
            // — Deferred to v1.5+: per-dispatcher mode stamping" —
            // landed as v1.1 of the virtual_browser arc.
            const policy = toolPolicy(chunk.name);
            // chunk.mode is loose `string | undefined` (the protocol
            // can't statically type it as EmbodimentMode without a
            // protocol→render-engine layer break). Validate at the
            // boundary: a typo or a future loose caller (federation
            // peer's MCP-imported `computer` tool with a freeform mode
            // field) gets the safe-floor instead of a malformed slab
            // item. The drift gate `check-computer-dispatcher-modes`
            // catches static cases; this validator covers runtime
            // ones. Doctrine: motebit-computer.md §"Mode contract" —
            // under-claiming is correct, mis-claiming is the failure
            // mode the gate-and-validator pair closes.
            const stampedMode = normalizeEmbodimentMode(chunk.mode, policy.mode);
            // `invocation_id` links the rendered act to its signed
            // `ToolInvocationReceipt` (keyed by the same tool_call_id).
            if (chunk.tool_call_id !== undefined) {
              toolItemInvocationIds.set(toolItemId, chunk.tool_call_id);
            }
            const payload: ToolSlabItemPayload = {
              name: chunk.name,
              context: chunk.context,
              status: "calling",
              ...(chunk.tool_call_id !== undefined ? { invocation_id: chunk.tool_call_id } : {}),
            };
            this.slab.openItem({
              id: toolItemId,
              kind: policy.kind,
              mode: stampedMode,
              payload,
            });
          } else if (chunk.status === "done") {
            const toolItemId = toolItemIds.get(chunk.name);
            if (toolItemId != null) {
              toolItemIds.delete(chunk.name);
              const openedInvocationId = toolItemInvocationIds.get(toolItemId);
              toolItemInvocationIds.delete(toolItemId);
              // Classify the tool result before settling the slab
              // item. Per `motebit-computer.md` §"Mode contract":
              // tool_result mode carries `tier-bounded-by-tool`
              // posture; the runtime's `getEffectiveSessionSensitivity`
              // composes tagged items in tier-bounded-by-tool modes
              // into the gate's effective ceiling. Without this
              // classification, a tool returning a secret/financial/
              // medical payload would land on the slab unscanned and
              // the next AI call would cross the provider boundary
              // without composing the tool-result tier into the
              // gate. `classifyToolResult` returns `undefined` for
              // both unscanned (binary/empty/unserializable) AND
              // scanned-and-clean — both produce the same call-site
              // behavior (don't tag), without misleading the audit
              // trail by tagging `None` on content we never inspected.
              const sensitivity = classifyToolResult(chunk.result);
              if (sensitivity !== undefined) {
                this.slab.setItemSensitivity(toolItemId, sensitivity);
              }
              // End-state policy: rest = working material the user may
              // consult (tabs open on the slab); dissolve = ephemeral
              // plumbing. Policy comes from the canonical registry.
              // Doctrine: motebit-computer.md §"Three end states."
              const policy = toolPolicy(chunk.name);
              // Slice 2g — narrow override: control-state failures
              // dissolve regardless of the tool's policy.endState.
              // A `not_in_control` failure isn't an *act outcome* —
              // motebit didn't fail at acting; it was *forbidden*
              // from acting by the co-browse control state. The
              // doorbell band is the visible surface for that
              // resolution; a resting card on the slab body is
              // duplicate noise (witnessed in the post-Slice-2f
              // smoke as a "READING" card lingering through a
              // handoff_pending window). This narrow check
              // preserves the rest-on-success path for content
              // outcomes (read_url 404, web_search empty results,
              // shell_exec non-zero exit — those ARE useful
              // records) while suppressing only the control-layer
              // residue.
              //
              // Detection: structured `chunk.reason` from
              // `ToolResult.reason`. The `not_in_control` denial
              // bubbles from `executeAction`'s gate (Slice 1) →
              // apps/web's computer-tool dispatcher (throws
              // `ComputerDispatcherError(reason, msg)`) → the
              // tools-package handler's catch (lifts `.reason`
              // onto the result envelope) → ai-core's `done` chunk
              // (`{...,reason}`) → here. Earlier prefix-match-on-
              // message fired correctly until the handler started
              // wrapping the error as `"computer: ${msg}"`, at
              // which point the prefix shifted and the
              // suppression silently broke (witnessed 2026-05-08:
              // a wall of denial text on the slab body next to an
              // already-shown Grant/Deny band). The structured
              // field is graduation-grade — additive new reasons
              // (e.g. a future `handoff_in_progress`) just add a
              // case here, no string-pattern fragility.
              // Doctrine: motebit-computer.md — slab acts vs
              // chrome state vs receipts records.
              const isControlStateFailure = chunk.reason === "not_in_control";
              if (isControlStateFailure) {
                this.slab.dismissItem(toolItemId);
              } else if (policy.endState === "rest" && chunk.result != null) {
                const invocationId = chunk.tool_call_id ?? openedInvocationId;
                const restPayload: ToolSlabItemPayload = {
                  name: chunk.name,
                  context: chunk.context,
                  status: "done",
                  result: chunk.result,
                  ...(invocationId !== undefined ? { invocation_id: invocationId } : {}),
                };
                this.slab.restItem(toolItemId, restPayload);
              } else {
                this.slab.endItem(toolItemId, { kind: "completed", result: chunk.result });
              }
            }
          }
        }
        yield forward;
      }
    } catch (err: unknown) {
      outcome = { kind: "failed", error: err instanceof Error ? err.message : String(err) };
      throw err;
    } finally {
      // Any tool / delegation items still tracked here are leftovers —
      // the happy path deletes from `toolItemIds` on `tool_status:
      // "done"` (line ~1587) and `delegation_complete` (line ~1543).
      // Reaching `finally` with entries still present means the turn
      // ended (errored, interrupted, or returned without resolution)
      // before the tool's `done` chunk arrived. Without explicit
      // dissolve, those items sit in their `calling` payload forever —
      // witnessed in the 2026-05-07 model-id 404 session, where the
      // slab kept a phantom in-flight item across the page lifetime.
      // Doctrine (motebit-computer.md §"Three end states"): failures
      // and interruptions dissolve — nothing to hold. The turn's
      // outcome is the most honest description of why the tool didn't
      // resolve, so propagate it. On `completed` (defensive — the AI
      // loop today resolves every tool call before the turn ends, but
      // a future preempt path could leave one open), demote to
      // `interrupted`: the turn finished but the tool didn't, so
      // claiming `completed` on the tool would be a lie.
      const toolOutcome: SlabItemOutcome =
        outcome.kind === "completed" ? { kind: "interrupted" } : outcome;
      for (const toolItemId of toolItemIds.values()) {
        this.slab.endItem(toolItemId, toolOutcome);
      }
      toolItemIds.clear();
      delegationToolNames.clear();

      // End the slab stream item. On successful completion, the turn's
      // response is durable working material — the user may still be
      // reading it, may want to refer back to it, may want to compare
      // it against the next answer. Doctrine (§"Three end states") puts
      // this in `rest`: it stays on the slab until the user dismisses
      // it or a fresh turn replaces it. Failures and interruptions
      // still dissolve — there's nothing to hold.
      if (outcome.kind === "completed") {
        const restPayload = activationOnly
          ? {
              text: accumulatedText,
              runId,
              activationOnly: true as const,
              ...(goalContext ? { goalContext } : {}),
            }
          : { text: accumulatedText, runId, ...(goalContext ? { goalContext } : {}) };
        this.slab.restItem(turnId, restPayload);
      } else {
        this.slab.endItem(turnId, outcome);
      }
    }
  }

  async *sendMessageStreaming(
    text: string,
    runId?: string,
    options?: {
      delegationScope?: string;
      suppressHistory?: boolean;
      /**
       * The text is ANOTHER principal's — a relay- or MCP-dispatched task
       * (`handleAgentTask` sets it) — not the owner's: the turn is offered
       * no `localOnly` tool, and a call naming one is refused (#880).
       * Narrowing only — it can never widen what a turn may do.
       */
      foreignPrincipal?: boolean;
      /**
       * Attestation that the user typed-and-sent this message
       * themselves. Surfaces stamp this on every chat-input submit
       * (kind: "user-typed-intent"); the runtime threads it through
       * the turn so tools that need consent (e.g. `request_control`)
       * can distinguish a user-driven turn from proactive idle work.
       * Cleared in this method's `finally` block — proactive paths
       * (`generateActivation`, idle-tick consolidation) never set it,
       * so they fail closed to the explicit prompt band.
       */
      userActionAttestation?: UserActionAttestation;
      /**
       * Annotation that this turn IS a goal fire. Threaded onto the
       * slab item the runtime opens at `projectSlabForTurn`'s
       * `slab.openItem` call so the resting `stream`/`mind` slab item
       * carries goal-context — the renderer can render a "from goal:
       * …" chrome row, and the goal-card UI can resolve
       * `last_turn_id` → slab-item navigation.
       *
       * Doctrine: `docs/doctrine/goal-results.md` §"The three
       * categories" — every goal fire produces a commitment (the
       * card), a receipt (signed audit row), and an artifact (the
       * content motebit made). The artifact ALREADY lands on the
       * slab as `restItem(turnId, { text, runId })`; this option
       * is what makes that slab item *legible* as the goal's
       * artifact rather than an anonymous turn. No new slab kind /
       * mode is introduced — `stream`/`mind` stays the canonical
       * shape per the doctrine's "Doesn't extend SlabItemKind or
       * EmbodimentMode" non-negotiable.
       */
      goalContext?: { goal_id: string; goal_prompt: string };
      /**
       * Receives THIS turn's delegation receipts when the turn ends (#943) —
       * the hires this turn made, and nothing else. `handleAgentTask` sets it
       * to build its signed receipt's `delegation_receipts`.
       */
      onDelegationReceipts?: (
        receipts: Array<{ receipt: ExecutionReceipt; trustCredited: boolean }>,
      ) => void;
      /**
       * Cryptographically verified standing-delegation grant covering
       * this turn. Produced ONLY by `verifyGrantForTurn` (signed
       * artifacts: grant + token + revocation feed) — never from model
       * output, memory, or trust level. Cleared by the policy gate's
       * standing-authority invariant when absent: R4_MONEY tools then
       * always require live approval. Doctrine:
       * `docs/doctrine/memory-never-confers-authority.md`.
       */
      verifiedGrant?: import("./grant-verifier.js").VerifiedGrant;
      /**
       * Standing-delegation PRESENTATION — the ingress callers actually
       * use: present the signed ARTIFACTS (per-tick token + grant +
       * held revocations), never authority. The runtime derives
       * `verifiedGrant` in-process via `verifyGrantForTurn` (the sole
       * producer, `check-money-authority`); a failed verification
       * degrades to a grantless turn (R4 requires live approval), it
       * never throws. Takes precedence over a directly-passed
       * `verifiedGrant`. Note the wire boundary: `runtime-host`
       * safe-options forwards NEITHER field, so remote frontends can
       * present nothing — standing authority enters only through
       * in-process callers holding real artifacts.
       */
      delegation?: {
        token: import("@motebit/protocol").DelegationToken;
        grant: import("@motebit/protocol").StandingDelegation;
        revocations?: readonly import("@motebit/protocol").DelegationRevocation[];
        /**
         * A FOREIGN turn's presenter: the caller identity its transport
         * verified (id + key). An owner turn always presents as this
         * motebit and ignores this; a foreign turn without it is grantless.
         */
        presenter?: GrantPresenterIdentity;
      };
    },
  ): AsyncGenerator<StreamChunk> {
    // Privacy doctrine gate. See `assertSensitivityPermitsAiCall` /
    // `SovereignTierRequiredError` for the contract. Fires before the
    // loopDeps check so the gate is independent of init state.
    // TURN ENTRY (#943 round 9) — see `sendMessage`.
    const principal = TurnPrincipal.of(options?.foreignPrincipal === true);
    const clearedLoopDeps = this.contentFreeIfForeign(principal.foreign, () =>
      this.assertSensitivityPermitsAiCall("sendMessageStreaming"),
    );

    if (this._isProcessing) throw this.busyRefusal(principal);

    this._isProcessing = true;
    const convo = this.conversation.forTurn(principal);
    // #943: this turn's hires go to this turn's sink, and only there.
    if (this._turnReceiptScope != null && options?.onDelegationReceipts != null) {
      this._turnReceiptScope.sink = options.onDelegationReceipts;
    }
    // Preempt any in-flight consolidation cycle; transition presence to
    // responsive so surfaces stop showing the tending indicator. The cycle
    // sees the abort on its next phase checkpoint and yields.
    this.preemptCycleForUserMessage();
    // Record the user-message timestamp for the proactive idle-tick
    // scheduler's quiet-window check (idle-tick.ts). Only set on
    // user-initiated turns — not on `generateActivation`, which is
    // system-triggered and should not reset the quiet window.
    // A foreign principal's turn is not user activity (#904): it does not
    // reset the idle-tick quiet window nor count as new activity for
    // reflection.
    if (!principal.foreign) this._lastUserMessageAt = Date.now();
    this._currentTypedIntent = options?.userActionAttestation ?? null;
    // A genuine user message releases the exchange-scoped denial brake
    // (#470): the human can re-open a line they closed — and only the human.
    // This sits ONLY on the user-initiated path; proactive/system turns
    // (generateActivation, consolidation) must not launder a "no".
    //
    // A foreign principal's turn is NOT the human (#904): it never releases
    // the owner's brake, and never sets aside the owner's pending approval
    // (#462 — only a user-initiated turn may void it; the non-streaming door
    // never voided either). Inside the foreign turn the brake is moot: its
    // gate view has no approval channel (#880), so a call that would need
    // approval is refused outright rather than re-prompting anyone.
    if (!principal.foreign) this.streaming.beginExchange();
    // A new user turn sets aside any pending approval — but never silently
    // (#462): the void renders on THIS stream via the typed chunk below, and
    // the owning surface hears it through the onApprovalVoided callback. A
    // void is not a refusal — nothing executes, nothing enters the refusal
    // brake, and re-proposal re-prompts the human. (The voided call does get
    // its signed `denied` receipt, reason VOIDED_BY_NEW_MESSAGE: a record that
    // it never ran, not a "no".)
    this.state.pushUpdate({ processing: 0.9, attention: 0.8 });
    this.behavior.setSpeaking(true);

    // Bounded-time telemetry for every turn. On any throw — stage timeout
    // from the ai-core pipeline, provider error, tool-loop failure — we
    // emit `chat.turn.failed` with stage/duration so a hang in any adapter
    // (persistence, memory graph, embed) becomes a visible, specific error
    // within seconds instead of an untyped "…" forever. See
    // `packages/ai-core/src/core.ts#withStageTimeout`.
    const turnStartedAt = Date.now();

    try {
      // Inside the try: the void signs a receipt, and a durable sink that
      // rejects it must fail THIS turn, never wedge the runtime — the
      // finally below releases the processing hold either way.
      const voidedApproval = principal.foreign ? null : await this.streaming.voidPendingApproval();
      // Render the void FIRST — before any model output — so the surface
      // that started this turn sees what its message displaced (#462).
      if (voidedApproval != null) {
        yield { type: "approval_voided" as const, tool_name: voidedApproval.toolName };
      }

      const trimmed = convo.trimmed();
      // #943: none of the owner's interior for a foreign turn.
      const interior = await this.ownerInteriorForTurn(text, runId, principal);

      // Standing-delegation presentation → verification. Artifacts in,
      // authority derived — only the sole producer mints verifiedGrant.
      // Fail-open to NO grant (never to authority): a failed verification
      // just means R4 stays behind live approval this turn.
      const presentedGrant =
        options?.delegation != null
          ? await this.verifyPresentedForTurn(options.delegation, principal)
          : null;
      // The active turn's standing authority, readable by the rail seam
      // (wrapP2pPaymentWithMeter reads it at broadcast time — late-bound
      // metering). Single-turn by construction (_isProcessing guard);
      // cleared in this method's finally so authority never outlives the
      // turn that verified it.
      this._activeTurnGrant = presentedGrant ?? options?.verifiedGrant ?? null;

      const stream = runTurnStreaming(this.loopDepsForTurn(clearedLoopDeps, principal), text, {
        conversationHistory: trimmed,
        previousCues: this.latestCues,
        runId,
        sessionInfo: convo.getSessionInfo() ?? undefined,
        ...interior,
        // A grant-presented turn is scope-bounded by the SIGNED capability
        // ceiling: tools outside `grant.scope` are denied by the policy
        // gate's delegation-scope machinery. An explicit delegationScope
        // option still narrows further; it never widens past the grant.
        delegationScope:
          options?.delegationScope ??
          (presentedGrant != null ? options?.delegation?.grant.scope : undefined),
        verifiedGrant: presentedGrant ?? options?.verifiedGrant,
        deferMemoryFormation: this._deferMemoryFormation,
      });
      // Session info applies only to the first message after resume
      convo.clearSessionInfo();
      const slabTurnId = slabTurnIdForRun(runId ?? crypto.randomUUID());
      const processed = this.streaming.processStream(
        this._catchDeferredFormationChunks(stream),
        text,
        runId,
        { principal, suppressHistory: options?.suppressHistory === true },
      );
      yield* this.projectSlabForTurn(processed, {
        turnId: slabTurnId,
        runId,
        ...(options?.goalContext ? { goalContext: options.goalContext } : {}),
      });
      // First-conversation guidance fades after a few OWNER exchanges
      if (
        !principal.foreign &&
        this._isFirstConversation &&
        this.conversation.getHistory().length >= 5
      ) {
        this._isFirstConversation = false;
      }
    } catch (err: unknown) {
      // Telemetry only — rethrow preserves the UI error path (chat.ts
      // maps labeled errors to user-visible system messages).
      const stage = err instanceof StageTimeoutError ? err.stage : "unknown";
      const errorName = err instanceof Error ? err.name : "Error";
      const errorMessage = err instanceof Error ? err.message : String(err);
      this._logger.warn("chat.turn.failed", {
        stage,
        duration_ms: Date.now() - turnStartedAt,
        motebit_id: this.motebitId,
        error_name: errorName,
        error_message: errorMessage,
        run_id: runId,
      });
      throw err;
    } finally {
      this.behavior.setSpeaking(false);
      this.state.pushUpdate({ processing: 0.1, attention: 0.3 });
      this._isProcessing = false;
      // Typed-intent consent dies with the turn. Carrying it past the
      // turn boundary would let proactive idle work (which fires
      // through `generateActivation`, never `sendMessageStreaming`)
      // catch a stale grant — so we clear here unconditionally,
      // including on the catch-block rethrow.
      this._currentTypedIntent = null;
      // Standing authority dies with the turn too — the rail seam
      // (wrapP2pPaymentWithMeter) must never see a grant from a turn
      // that already ended.
      this._activeTurnGrant = null;
      // Return presence to idle so the next idle-tick can fire. enterIdle
      // is unconditional here — if a cycle is still unwinding, its
      // finally's exitTending will see mode!=tending and no-op.
      this.presence.enterIdle();
    }
  }

  /**
   * The user-typed-intent attestation for the in-flight turn, or
   * null when no `sendMessageStreaming` is running OR the surface
   * didn't supply one. Tools that need to distinguish a user-driven
   * turn from proactive idle work read this — `request_control`
   * uses it to auto-grant control handoffs that originate inside
   * the same gesture as the user's typed message. Proactive paths
   * (`generateActivation`, idle-tick consolidation) never run
   * through `sendMessageStreaming`, so the value is always null
   * during their tool calls — which is the fail-closed default.
   */
  currentTypedIntent(): UserActionAttestation | null {
    return this._currentTypedIntent;
  }

  /**
   * System-triggered generation with no user message. Used for first-contact
   * activation — the creature speaks first without polluting conversation
   * history with a synthetic user message.
   *
   * The activation prompt is injected as system context, not as user input.
   * Only the assistant's response is recorded in history.
   */
  async *generateActivation(activationPrompt: string, runId?: string): AsyncGenerator<StreamChunk> {
    // Privacy doctrine gate. See `assertSensitivityPermitsAiCall` /
    // `SovereignTierRequiredError` for the contract. Activation prompts
    // are system-generated, but they're injected into the same provider
    // call path as user messages — same gate applies. Fires before
    // loopDeps check so the gate is independent of init state.
    const clearedLoopDeps = this.assertSensitivityPermitsAiCall("generateActivation");

    if (this._isProcessing) throw new Error("Already processing a message");
    // A system-triggered turn must NEVER void a human's pending approval —
    // the pending decision is authority-in-flight, and only a user-initiated
    // turn may set it aside (and then only visibly). Refuse instead; callers
    // (idle-tick, goals) treat this as a failed activation and retry later
    // (#462).
    if (this.streaming.hasPendingApproval) {
      throw new Error(
        "A pending approval is awaiting the user's decision — proactive turns do not void it",
      );
    }

    this._isProcessing = true;
    this.state.pushUpdate({ processing: 0.9, attention: 0.8 });
    this.behavior.setSpeaking(true);

    try {
      const stream = runTurnStreaming(clearedLoopDeps, "", {
        conversationHistory: [],
        previousCues: this.latestCues,
        runId,
        firstConversation: true,
        activationPrompt,
        // Prompt-1 — activation turns also get the session-state
        // snapshot so the AI's first system-triggered response
        // doesn't confabulate runtime state from training memory
        // either.
        sessionState: await this.getSessionStateSnapshot(),
      });
      const slabTurnId = `slab-activation-${runId ?? crypto.randomUUID()}`;
      const processed = this.streaming.processStream(stream, "", runId, {
        principal: TurnPrincipal.OWNER,
        activationOnly: true,
      });
      yield* this.projectSlabForTurn(processed, {
        turnId: slabTurnId,
        runId,
        activationOnly: true,
      });
    } finally {
      this.behavior.setSpeaking(false);
      this.state.pushUpdate({ processing: 0.1, attention: 0.3 });
      this._isProcessing = false;
    }
  }

  /**
   * Handle an externally submitted agent task. Runs in an isolated conversation
   * context, signs the result as an ExecutionReceipt, and yields the receipt.
   */
  async *handleAgentTask(
    task: AgentTask,
    privateKey: Uint8Array,
    deviceId: string,
    publicKey?: Uint8Array,
    options?: { delegatedScope?: string },
  ): AsyncGenerator<StreamChunk> {
    // THE chokepoint for dispatched work. Ahead of the provider check
    // deliberately: being stopped is a refusal that does not depend on
    // having an AI configured, and a halted runtime that answered "AI
    // not initialized" would name the wrong reason. Three callers reach it — the
    // daemon's relay socket, serve's relay socket, and serve's MCP
    // `motebit_task` tool — and guarding each of them separately is how
    // five review rounds each found one more that had been missed. A
    // halt is enforced where the work begins, once, so a path added
    // later inherits it instead of having to remember.
    const halted = this.haltInForce();
    if (halted != null) {
      yield {
        type: "text" as const,
        text: `Refused: this motebit has been stopped by its owner (halt ${halted.halt_id.slice(0, 8)}).`,
      };
      return;
    }
    if (!this.loopDeps) throw new Error("AI not initialized — call setProvider() first");
    // The task's turn is foreign: `handleAgentTaskFn` starts it with
    // `foreignPrincipal: true`, so that turn's own call path is foreign —
    // its tool registry offers no `localOnly` tool (#880), its tool calls
    // carry a foreign `ToolCall` (owner-only reads refuse, #874), and it sees
    // the conversation only through `forTurn(FOREIGN)`. Nothing is marked
    // on the runtime, and the owner's conversation is never swapped out, so
    // the owner's own concurrent calls are untouched (#943 rounds 9-10).
    yield* handleAgentTaskFn(this.agentTaskDeps, task, privateKey, deviceId, publicKey, options);
  }

  /**
   * Resolve a goal-id prefix the way every goal-facing command does.
   * Registered by whichever process owns the goal store (the daemon's
   * scheduler). `cmdHalt` needs it because a remote halt names a goal on
   * THIS runtime's machine, which the calling machine cannot resolve.
   */
  setGoalIdResolver(resolver: (prefix: string) => string | null): void {
    this.goalIdResolver = resolver;
  }

  /**
   * Register the reader that answers "what happened while I was away".
   *
   * The surface that owns the run ledger supplies it — today the
   * daemon, which is the only one that has it. Same shape as the
   * goal-id resolver above and for the same reason: the runtime holds
   * the port, and the process that did the work supplies the answer.
   */
  setRunLedgerReader(reader: import("@motebit/sdk").RunLedgerReader | null): void {
    this.runLedgerReader = reader;
  }

  /** The return view's source, or `null` on a surface that did not do the work. */
  get runLedger(): import("@motebit/sdk").RunLedgerReader | null {
    return this.runLedgerReader;
  }

  /** The full goal id for a prefix, or null when nothing matches. */
  resolveGoalId(prefix: string): string | null {
    return this.goalIdResolver?.(prefix) ?? null;
  }

  /** Identifies this EXECUTOR — see `executorId`. Readers use it to ask "have I stopped". */
  get haltExecutorId(): string {
    return this.executorId;
  }

  /**
   * Name this executor by its ROLE, so it survives a restart.
   *
   * Call it once at startup, before anything honors a halt, with an id
   * that is stable for this role on this machine — the CLI daemon uses
   * `run@<device>` and `serve@<device>`. Two roles on one machine must
   * not share an id (that was the original defect); one role across
   * restarts must not have two (that is this one).
   */
  setHaltExecutorId(id: string): void {
    this.executorId = id;
  }

  async *resumeAfterApproval(approved: boolean): AsyncGenerator<StreamChunk> {
    // Single-writer arbitration (#462): the resume IS a turn. Without this
    // hold, a concurrent `sendMessageStreaming` could start mid-resume and
    // run a second provider stream interleaved with the continuation.
    if (this._isProcessing) throw new Error("Already processing a message");
    this._isProcessing = true;
    try {
      yield* this.streaming.resumeAfterApproval(approved);
    } finally {
      this._isProcessing = false;
    }
  }

  // ── Halt: withdrawing the standing permission to act unattended ──
  //
  // Three verbs, deliberately not one. `requestHalt` records that
  // someone asked; `honorHalts` is the executor stopping and saying so;
  // `liftHalt` is a human giving the permission back. Any process can
  // ask. Only the process that actually runs unattended work can honor,
  // which is why the request and the acknowledgement are separate rows
  // and separate events — a daemon that is offline has been asked and
  // has not stopped, and no surface may render the first as the second.

  /**
   * Register a stopper. Returns an unsubscribe. The daemon's scheduler
   * registers one that aborts the in-flight run and blocks new fires.
   */
  onHalt(
    listener: (halt: import("@motebit/sdk").HaltRequest) => string | Promise<string>,
  ): () => void {
    this.haltListeners.add(listener);
    return () => this.haltListeners.delete(listener);
  }

  /**
   * The approval queue, or `null` on a surface that wired no store.
   * The command layer reads and decides through this port so a remote
   * consent surface and the local terminal write to the same queue.
   */
  get approvals(): import("@motebit/sdk").ApprovalStoreAdapter | null {
    return this.approvalStore;
  }

  /**
   * Mask credential-class values in text a person must READ TO DECIDE.
   *
   * The command layer uses it on approval arguments before they cross
   * the relay to a remote consent surface. The narrow set is the point:
   * a person approving a payment needs the destination and the amount,
   * and does not need — and the relay must not see — an API key that
   * happened to be an argument.
   *
   * Widening this to the full set once, to protect the return view,
   * broke exactly that. A base58 Solana address is forty-four
   * characters and matches the bare-base64 pattern; a micro-unit amount
   * of $250 is `250000000` and matches the SSN pattern; roughly one
   * epoch-millisecond timestamp in ten passes the Luhn check. So the
   * phone rendered a payment approval as `{"to":"[REDACTED:…]",
   * "amount_micro":[REDACTED:…]}` and asked someone to consent to it.
   * A membrane that erases the decision is not protecting the decision.
   *
   * Reports go through {@link redactReportForRemoteDisclosure} instead.
   */
  redactForRemoteDisclosure(text: string): string {
    return this.policy.redactForCloudEgress(text).text;
  }

  /**
   * Mask sensitive values in text a person READS AS A REPORT.
   *
   * The return view's result previews, error reasons and run notes:
   * whole goal output, retrieved from somewhere else, crossing to a
   * relay operator the sovereign did not choose. The FULL set here, not
   * the cloud-egress subset, because that subset deliberately leaves
   * SSNs, card numbers and bare base64 alone for a reason that belongs
   * to a different boundary — a user's OWN typed message to a model
   * they chose, carrying detail they often mean the model to use.
   * Nothing of that survives the move here, where fail-closed privacy
   * says financial and medical never cross.
   *
   * The asymmetry with the method above is the whole design: losing a
   * field from a report costs legibility, losing one from a decision
   * costs the decision.
   */
  redactReportForRemoteDisclosure(text: string): string {
    return this.policy.redact(text);
  }

  /**
   * Mask a RETRIEVED SOURCE — a URL the owner is told to re-fetch.
   *
   * The third kind of text at this boundary, and it needed its own
   * membrane because the other two are each wrong for it in opposite
   * directions. The credential-class set is keyword-keyed, so it
   * erased ordinary documentation paths and left the owner a digest
   * beside a source they cannot see; the report set leaves a URL
   * unreadable for the same reason it is right for prose. See
   * `RedactionEngine.redactRetrievedSource` for the split.
   */
  redactSourceForRemoteDisclosure(ref: string): string {
    return this.policy.redactRetrievedSource(ref);
  }

  /** Durable halt state, or `null` on a surface that supplied no store. */
  get halts(): import("@motebit/sdk").HaltStoreAdapter | null {
    return this.haltStore;
  }

  /**
   * The halt in force for this goal (or for unattended execution in
   * general when `goalId` is omitted), or `null`. A runtime with no halt
   * store is never halted — it also has no way to be halted, which is
   * the honest reading of a surface that did not wire the port.
   */
  haltInForce(goalId?: string): import("@motebit/sdk").HaltRequest | null {
    return this.haltStore?.activeFor(this.motebitId, goalId) ?? null;
  }

  /**
   * Ask this motebit to stop acting unattended. Records the request and
   * nothing more — the caller may be a one-shot CLI process that is not
   * the thing doing the work. `honorHalts()` is what stops.
   *
   * Returns the recorded request. It says who asked and what for, and
   * nothing about whether anything stopped — that is
   * `acknowledgements(halt_id)`, one row per process.
   */
  async requestHalt(opts: {
    /** Omit to halt every goal. */
    goalId?: string;
    origin: import("@motebit/sdk").HaltOrigin;
    reason?: string;
  }): Promise<import("@motebit/sdk").HaltRequest | null> {
    if (!this.haltStore) return null;
    const halt: import("@motebit/sdk").HaltRequest = {
      halt_id: crypto.randomUUID(),
      motebit_id: this.motebitId,
      goal_id: opts.goalId ?? null,
      requested_at: Date.now(),
      origin: opts.origin,
      reason: opts.reason ?? null,
      lifted_at: null,
    };
    this.haltStore.request(halt);
    await this.emitHaltEvent(EventType.HaltRequested, halt);
    return halt;
  }

  /**
   * Honor every halt this runtime has not yet acknowledged: run the
   * stoppers, then record what stopping entailed. Idempotent — an
   * already-acknowledged halt is skipped, so calling this every tick
   * costs nothing once the work is stopped.
   *
   * Returns the halts acknowledged by THIS call (empty when there was
   * nothing new to honor).
   */
  async honorHalts(): Promise<import("@motebit/sdk").HaltRequest[]> {
    if (!this.haltStore) return [];
    const prior = this.honorQueue;
    let release!: () => void;
    this.honorQueue = new Promise<void>((r) => (release = r));
    await prior;
    try {
      return await this.honorHaltsSerialized();
    } finally {
      release();
    }
  }

  private async honorHaltsSerialized(): Promise<import("@motebit/sdk").HaltRequest[]> {
    if (!this.haltStore) return [];
    // A process with no stoppers is not an executor of unattended work,
    // and must not sign the register as one.
    //
    // Acknowledging means "I stopped my work". A surface that wired the
    // halt store but registered nothing to stop — the interactive REPL
    // does exactly this — was writing "nothing was running" for a halt
    // it had no part in, which then answered for the daemon: `/halt` in
    // the REPL reported "This runtime has stopped all unattended
    // execution" while the goal daemon kept firing, and `halt-status`
    // counted that row as a process that had stopped. One
    // acknowledgement standing in for the executor that actually
    // matters is the failure migration #46 exists to prevent, arriving
    // through a different door.
    //
    // Silence here is the honest reading and the safe one: the halt is
    // still in force from the instant it was written (enforcement is at
    // the chokepoints, not at the acknowledgement), and every surface
    // reports it as not yet acknowledged, which is true.
    if (this.haltListeners.size === 0) return [];
    // Per-executor, not per-halt: another process acknowledging says
    // nothing about whether THIS process has stopped its own work.
    const pending = this.haltStore
      .listActive(this.motebitId)
      .filter((h) => !this.haltStore!.hasAcknowledged(h.halt_id, this.executorId));
    const honored: import("@motebit/sdk").HaltRequest[] = [];
    for (const halt of pending) {
      const stopped: string[] = [];
      for (const listener of this.haltListeners) {
        try {
          // Bounded: honoring is serialized, so a stopper that never
          // settles would wedge every later halt behind it — turning a
          // stuck abort into a motebit that can no longer be stopped at
          // all. The timeout records the truth instead of hanging.
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            stopped.push(
              await Promise.race([
                Promise.resolve(listener(halt)),
                new Promise<string>((resolve) => {
                  timer = setTimeout(
                    () => resolve("a stopper did not finish in time — it may still be running"),
                    HALT_STOPPER_TIMEOUT_MS,
                  );
                }),
              ]),
            );
          } finally {
            // Left pending, this timer keeps the event loop alive for
            // its full duration — fine in a daemon, a ten-second hang
            // on exit for any short-lived process that honors inline.
            if (timer !== undefined) clearTimeout(timer);
          }
        } catch (err) {
          // A stopper that throws must not leave the halt unacknowledged
          // — that would read as "still running" forever. Record the
          // failure IN the acknowledgement instead of swallowing it.
          const msg = err instanceof Error ? err.message : String(err);
          stopped.push(`a stopper failed: ${msg}`);
        }
      }
      const acknowledgement =
        stopped.filter((s) => s.length > 0).join("; ") || "nothing was running";
      this.haltStore.acknowledge(halt.halt_id, this.executorId, acknowledgement);
      // This process's own row, never the halt's. Reading the halt back
      // would attribute whichever executor acknowledged first — so the
      // log that exists to be the honest record of who stopped would
      // carry another process's words under this one's stop.
      const mine = this.haltStore
        .acknowledgements(halt.halt_id)
        .find((a) => a.executor_id === this.executorId);
      await this.emitHaltEvent(EventType.HaltAcknowledged, halt, mine);
      honored.push(halt);
    }
    return honored;
  }

  /** Give the permission back. Returns false when no such halt is in force. */
  async liftHalt(haltId: string): Promise<boolean> {
    if (!this.haltStore) return false;
    const lifted = this.haltStore.lift(haltId);
    if (!lifted) return false;
    const halt = this.haltStore.get(haltId);
    if (halt) await this.emitHaltEvent(EventType.HaltLifted, halt);
    return true;
  }

  private async emitHaltEvent(
    eventType: EventType,
    halt: import("@motebit/sdk").HaltRequest,
    acknowledgement?: import("@motebit/sdk").HaltAcknowledgement,
  ): Promise<void> {
    try {
      await this.events.appendWithClock({
        event_id: crypto.randomUUID(),
        motebit_id: this.motebitId,
        timestamp: Date.now(),
        event_type: eventType,
        payload: {
          halt_id: halt.halt_id,
          scope: halt.goal_id ?? "all",
          origin: halt.origin,
          requested_at: halt.requested_at,
          ...(halt.reason != null ? { reason: halt.reason } : {}),
          ...(acknowledgement != null
            ? {
                executor_id: acknowledgement.executor_id,
                acknowledged_at: acknowledgement.acknowledged_at,
                acknowledgement: acknowledgement.acknowledgement,
              }
            : {}),
          ...(halt.lifted_at != null ? { lifted_at: halt.lifted_at } : {}),
        },
        tombstoned: false,
      });
    } catch (err) {
      // The halt itself is already durable in `halt_state`; the event log
      // is the audit trail, not the enforcement. Never let its failure
      // make a stop look like it did not happen.
      this._logger.warn(
        `[runtime] halt event append failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  get hasPendingApproval(): boolean {
    return this.streaming.hasPendingApproval;
  }

  get pendingApprovalInfo(): {
    toolName: string;
    args: Record<string, unknown>;
    quorum?: { required: number; approvers: string[]; collected: string[] };
    /** Gate's tool_call_id — lets an external arbiter (goals scheduler) verify
     *  the pending approval is the one it OWNS before resolving it (#462). */
    toolCallId: string;
  } | null {
    return this.streaming.pendingApprovalInfo;
  }

  async *resolveApprovalVote(approved: boolean, approverId: string): AsyncGenerator<StreamChunk> {
    // Same single-writer hold as resumeAfterApproval (#462).
    if (this._isProcessing) throw new Error("Already processing a message");
    this._isProcessing = true;
    try {
      yield* this.streaming.resolveApprovalVote(approved, approverId);
    } finally {
      this._isProcessing = false;
    }
  }

  onApprovalExpired(cb: () => void): void {
    this.streaming.onApprovalExpired(cb);
  }

  /** Register a callback fired when a new turn voids a pending approval (#462) —
   *  the surface owning the voided prompt renders the void the moment it happens. */
  onApprovalVoided(cb: (toolName: string) => void): void {
    this.streaming.onApprovalVoided(cb);
  }

  resetConversation(): void {
    // Trigger reflection on previous conversation before clearing (background)
    if (this.provider && this.conversation.getHistory().length > 0) {
      void this.reflectAndStore();
    }
    this.conversation.reset();
    // Per-conversation trackers — clear so a fresh conversation
    // doesn't carry the prior conversation's state into its [Now]
    // block. The omission shadow is one; the session-start mark is
    // the other — re-stamping it makes the Memory line's "formed this
    // session" mean "since we started talking" (what the user
    // perceives when asking "are you remembering this?"), not "since
    // the runtime last booted" (which on a 24/7 companion would
    // report a stale-high count and blunt the `0` signal).
    this._lastPixelOmissionReason = null;
    this._sessionStartedAt = this._clock?.() ?? Date.now();
  }

  /**
   * Trigger a reflection on the current conversation.
   * The agent reviews its performance, learns insights, and stores them as memories.
   * Returns the reflection result for display (e.g. in the CLI).
   *
   * Fires the privacy gate for `"runReflection"` and projects the
   * cleared provider before reaching `performReflection`. Throws
   * `SovereignTierRequiredError` (the gate's audit event emits
   * before the throw) when session sensitivity is medical+/
   * non-sovereign — surface the typed error so the surface can
   * render a "this reflection requires on-device" affordance.
   */
  async reflect(goals?: Array<{ description: string; status: string }>): Promise<ReflectionResult> {
    const clearedProvider = projectProviderClearance(
      this.assertSensitivityPermitsAiCall("runReflection"),
    );
    // A reflection is derived from the interior sent at this tier.
    const stamp = derivedSensitivity(this.getEffectiveSessionSensitivity());
    const result = await performReflection(this.reflectionDeps, clearedProvider, goals);
    this.gradientManager.setLastReflection(result, stamp);
    return result;
  }

  /**
   * Fire reflection in background and capture the result.
   * The result is stored in gradientManager and available to buildSelfAwareness()
   * on subsequent turns — the creature carries forward its behavioral learning.
   *
   * Gate firing is inside the try/catch — a sovereign-tier-required
   * throw silently skips background reflection (the audit event
   * still emits before the throw so the blocked egress is
   * observable).
   */
  private async reflectAndStore(): Promise<void> {
    try {
      const clearedProvider = projectProviderClearance(
        this.assertSensitivityPermitsAiCall("runReflection"),
      );
      const stamp = derivedSensitivity(this.getEffectiveSessionSensitivity());
      const result = await performReflection(this.reflectionDeps, clearedProvider);
      this.gradientManager.setLastReflection(result, stamp);
    } catch {
      // Reflection is best-effort — don't crash the runtime
    }
  }

  private get reflectionDeps(): ReflectionDeps {
    return {
      motebitId: this.motebitId,
      memory: this.memory,
      events: this.events,
      state: this.state,
      memoryGovernor: this.memoryGovernor,
      getTaskRouter: () => this.taskRouter,
      // Derived from the conversation — the stamp-filtered view.
      getConversationSummary: () => this.conversation.egressSummary()?.text ?? null,
      // Reflection sends this to a provider — the tier-filtered view.
      getConversationHistory: () => this.conversation.egressHistory(),
      // The tier reflection sends at — filters its memories and past
      // reflections, and stamps the reflection it records.
      getEffectiveSensitivity: () => this.getEffectiveSessionSensitivity(),
    };
  }

  /**
   * Generate a completion from the AI provider without affecting conversation
   * history or state. Useful for housekeeping tasks (title generation,
   * classification, summarization) that should not appear in the chat.
   */
  async generateCompletion(prompt: string, taskType?: TaskType): Promise<string> {
    // Privacy doctrine gate. Housekeeping completions (title generation,
    // summarization, classification) feed user-authored text directly
    // through the AI provider — same egress shape as a turn, no
    // memory-retrieval pre-filter to lean on. The carve-out the
    // consolidation provider enjoys (memories already filtered through
    // CONTEXT_SAFE_SENSITIVITY at retrieval) does NOT apply here.
    // Fail-closed before any bytes leave the device. See
    // `assertSensitivityPermitsAiCall` and the
    // `check-sensitivity-routing` drift gate.
    this.assertSensitivityPermitsAiCall("generateCompletion");

    if (!this.provider) throw new Error("No AI provider configured");

    const contextPack = {
      recent_events: [],
      relevant_memories: [],
      current_state: this.state.getState(),
      user_message: prompt,
    };

    const doGenerate = async (p: import("@motebit/sdk").IntelligenceProvider) =>
      (await p.generate(contextPack)).text;

    let result: string;
    if (taskType && this.taskRouter) {
      result = await withTaskConfig(this.provider, this.taskRouter.resolve(taskType), doGenerate);
    } else {
      result = await doGenerate(this.provider);
    }

    // Audit: log housekeeping run without affecting user-facing state
    void this.logHousekeepingRun(prompt, result);

    return result;
  }

  private async logHousekeepingRun(prompt: string, result: string): Promise<void> {
    try {
      await this.events.appendWithClock({
        event_id: crypto.randomUUID(),
        motebit_id: this.motebitId,
        timestamp: Date.now(),
        event_type: EventType.HousekeepingRun,
        payload: {
          prompt_preview: prompt.slice(0, 100),
          result_preview: result.slice(0, 100),
          // Read back by `interiorEventsPermittedAt`.
          sensitivity: this.getEffectiveSessionSensitivity(),
        },
        tombstoned: false,
      });
    } catch {
      // Audit logging is best-effort
    }
  }

  getConversationHistory(): ConversationMessage[] {
    return this.conversation.getHistory();
  }

  getConversationId(): string | null {
    return this.conversation.getId();
  }

  /** Load a specific past conversation by ID, replacing current history. */
  loadConversation(conversationId: string): void {
    this.conversation.load(conversationId);
  }

  /**
   * Delete a conversation and its messages. Routes through the privacy
   * layer's choke point: each message receives a signed
   * `consolidation_flush` certificate, the conversation row is erased,
   * and a `DeleteRequested` event lands on the append-only log.
   *
   * Returns the per-message certificates so the caller can render the
   * "deleted (N receipts)" affordance and surface them in the audit
   * panel. Conversation manager's in-memory history is reset only
   * after the privacy-layer call resolves — failed deletion leaves
   * the user looking at the same conversation, which is the honest UX.
   */
  async deleteConversation(conversationId: string): Promise<DeletionCertificate[]> {
    const certs = await this.privacy.deleteConversation(conversationId, "user_request");
    this.conversation.delete(conversationId);
    return certs;
  }

  /**
   * Heuristic-title every stored conversation whose title is null or
   * empty. Idempotent. Surfaces call this once at startup after their
   * storage preload completes. Returns the count of conversations
   * updated.
   */
  backfillMissingConversationTitles(): number {
    return this.conversation.backfillMissingTitles();
  }

  /**
   * Layer-3 conversation search — lexical BM25 over every persisted
   * user+assistant message for this motebit. Surfaces the raw
   * transcript alongside the Layer-1 memory index and Layer-2
   * embedding recall. See `conversation-search.ts` for the ranking
   * logic.
   */
  searchConversations(query: string, limit = 5) {
    // The `search_conversations` tool's backend: its hits enter the next
    // request, so they are held to the tool send tier
    // (`interiorToolSendTier`) at the whole-message grain — the same rule as
    // `recallMemoriesForTool` and `queryEventsForTool`. Past transcripts may
    // hold medical/financial/secret content typed on a sovereign session; an
    // unstamped (legacy) message is never returned (`searchHistory`).
    const sensitivityFilter = interiorEgressSensitivities(this.interiorToolSendTier());
    return this.conversation.searchHistory(query, limit, sensitivityFilter);
  }

  /**
   * The `list_events` tool's backend — the ONE sanctioned path for the agent's
   * explicit event-log read (surfaces wire it as `eventQueryFn`; a raw
   * `events.query` closure returned every payload, Secret ones included, into
   * a BYOK request). Same window as before (`limit` events of the query),
   * minus every event the interior-egress rule withholds at the tool send tier
   * (`interiorEventsPermittedAt`: metadata-only types always; content-bearing
   * types only with a permitted stamp) — so it may return fewer than `limit`.
   */
  async queryEventsForTool(limit: number, eventType?: string): Promise<ToolEventResult[]> {
    const events = await this.events.query({
      motebit_id: this.motebitId,
      limit,
      event_types: eventType != null && eventType !== "" ? [eventType as EventType] : undefined,
    });
    return interiorEventsPermittedAt(events, this.interiorToolSendTier()).map((e) => ({
      event_type: e.event_type,
      timestamp: e.timestamp,
      payload: e.payload,
    }));
  }

  /**
   * Resolve when no background memory-formation jobs are pending.
   * Callers outside the runtime (tests, admin tools, shutdown paths)
   * use this to wait for the autoDream-shape queue to drain. The
   * runtime itself awaits this at the top of each new turn when
   * `deferMemoryFormation` is set.
   */
  awaitPendingMemoryFormation(): Promise<void> {
    return this.memoryFormation.idle();
  }

  /**
   * The deferred formation pass — the runtime's ONLY call into
   * `formMemoriesFromCandidates`. Takes the mode the TURN decided
   * (`TurnFormationMode`, produced only by ai-core's `turnFormationMode`),
   * so a foreign turn's formation stays `isolated_add` however late the
   * queue runs it (#943).
   */
  private async formDeferredMemories(
    mode: import("@motebit/ai-core").TurnFormationMode,
    candidates: import("@motebit/sdk").AttributedMemoryCandidate[],
    relevantMemories: import("@motebit/sdk").MemoryNode[],
  ): Promise<void> {
    // Same classify-neighbor egress floor as the inline path: cap
    // neighbors at the context-safe tier on a non-sovereign provider.
    const sensitivityCeiling = this.providerIsSovereign() ? undefined : SensitivityLevel.Personal;
    await formMemoriesFromCandidates(
      {
        memoryGraph: this.memory,
        mode,
        consolidationProvider: this.loopDeps?.consolidationProvider,
        sensitivityCeiling,
      },
      candidates,
      relevantMemories,
    );
  }

  /**
   * Stream filter: catches `memory_formation_deferred` chunks
   * emitted by `runTurnStreaming` when `deferMemoryFormation` is
   * set, enqueues the formation job onto the single-lane queue, and
   * passes every other chunk through to the downstream consumer. The
   * user sees the final `result` chunk and the turn completes on the
   * UI side; formation runs after the generator returns.
   */
  private async *_catchDeferredFormationChunks(
    source: AsyncIterable<import("@motebit/ai-core").AgenticChunk>,
  ): AsyncGenerator<
    Exclude<import("@motebit/ai-core").AgenticChunk, { type: "memory_formation_deferred" }>
  > {
    for await (const chunk of source) {
      if (chunk.type === "memory_formation_deferred") {
        // #943: the TURN decided how formation may touch the owner's
        // graph; the queue only carries its decision (`chunk.formation`,
        // a `TurnFormationMode` — a hard-coded mode is a type error).
        const candidates = chunk.candidates;
        const relevantMemories = chunk.relevantMemories;
        const turnMode = chunk.formation;
        this.memoryFormation.enqueue(() =>
          this.formDeferredMemories(turnMode, candidates, relevantMemories),
        );
        // Deferred chunks are internal protocol — never forwarded
        // to the UI / streaming wrapper. Continue consuming.
        continue;
      }
      yield chunk;
    }
  }

  /** List recent conversations (for UI/CLI). */
  listConversations(limit?: number): Array<{
    conversationId: string;
    startedAt: number;
    lastActiveAt: number;
    title: string | null;
    messageCount: number;
  }> {
    return this.conversation.list(limit);
  }

  /** Generate a title for the current conversation via AI, with heuristic fallback. */
  async autoTitle(): Promise<string | null> {
    return this.conversation.autoTitle();
  }

  /** Manually trigger summarization of the current conversation. */
  async summarizeCurrentConversation(): Promise<string | null> {
    return this.conversation.summarize();
  }

  // === Rendering ===

  renderFrame(deltaTime: number, time: number): void {
    // Presence modulation — subtle visual cue when the motebit is tending
    // to its own interior. "Calm software" doctrine: the user should be
    // able to notice the creature is occupied without being interrupted.
    // Half-closed eye + slightly dimmer glow; no toasts, no bubbles.
    // Responsive + idle: passthrough. See docs/doctrine/proactive-interior.md.
    let cues = this.latestCues;
    if (this.presence.get().mode === "tending") {
      cues = {
        ...cues,
        eye_dilation: Math.min(cues.eye_dilation, 0.5),
        glow_intensity: cues.glow_intensity * 0.85,
      };
    }
    this.renderer.render({
      cues,
      delta_time: deltaTime,
      time,
    });
  }

  resize(width: number, height: number): void {
    this.renderer.resize(width, height);
  }

  // === Observability ===

  getState(): MotebitState {
    return this.state.getState();
  }

  getCues(): BehaviorCues {
    return { ...this.latestCues };
  }

  subscribe(fn: (state: MotebitState) => void): () => void {
    return this.state.subscribe(fn);
  }

  /**
   * Push a partial state update into the state vector.
   * Values are EMA-smoothed by the tick loop — not applied instantly.
   * Use for external signals (presence state, sensor input) that should
   * blend with AI-driven state updates.
   */
  pushStateUpdate(partial: Partial<MotebitState>): void {
    this.state.pushUpdate(partial);
  }

  // === Sync ===

  connectSync(remoteStore: EventStoreAdapter): void {
    this.sync.connectRemote(remoteStore);
  }

  startSync(): void {
    this.sync.start();
  }

  // === Compaction ===

  /**
   * Manually compact the event log, deleting events older than the last snapshot.
   * Returns the number of events deleted.
   */
  async compact(): Promise<number> {
    if (this.compactionThreshold === 0) return 0;

    const eventCount = await this.events.countEvents(this.motebitId);
    if (eventCount < 0 || eventCount < this.compactionThreshold) return 0;

    // Ensure we have a snapshot before compacting
    const clock = await this.events.getLatestClock(this.motebitId);
    if (clock === 0) return 0;

    // Save state snapshot at current clock
    if (this.stateSnapshot) {
      this.stateSnapshot.saveState(this.motebitId, this.state.serialize(), clock);
    }

    // Delete events up to (but not including) the latest clock
    // Keep the most recent event so replay can continue from it
    return this.compactUpTo(clock - 1);
  }

  // === Internal ===

  /**
   * The ONE place compaction decides what to delete (#962): up to
   * `requested`, but never past what every relay stream has acknowledged
   * (`pushCompactionFloor`) — an event not yet pushed is never compacted
   * away before it reaches the owner's other devices. Unreadable cursor ⇒
   * nothing is deleted. A relay configured (`syncConfigured`) but no stream
   * cursor yet ⇒ nothing is deleted. No relay configured ⇒ `requested`.
   */
  private async compactUpTo(requested: number): Promise<number> {
    await this.syncIntentWrite;
    const { answer, decided } = await this.askSyncConfigured();
    const configured = decided ? answer : true;
    // Configured now (a provider may answer true only later — web's relay
    // set after start): the database's intent is recorded before anything
    // is deleted. A failed write still holds: `syncConfigured` below.
    if (decided && answer === true) await this.recordSyncIntentNow();
    const floor = await pushCompactionFloor(this.localEventStore, requested, {
      syncConfigured: configured,
      // Only this identity's relay streams: another identity's cursors in
      // the same store say nothing about what a relay holds of this one.
      motebitId: this.motebitId,
    });
    if (floor <= 0) return 0;
    return this.events.compact(this.motebitId, floor);
  }

  /**
   * Record this identity's sync intent in the database when this process is
   * configured for a relay (#962 round 5). `true` writes at once (inside the
   * constructor on a synchronous store); a provider is asked (bounded). Only
   * an actual "configured" answer is recorded — a non-answer holds this
   * process's compaction, never the database's for good.
   */
  private async recordSyncIntentIfConfigured(): Promise<void> {
    const c = this.syncConfigured;
    if (c === undefined || c === false) return;
    if (c === true) return this.recordSyncIntentNow();
    const { answer, decided } = await this.askSyncConfigured();
    if (decided && answer === true) await this.recordSyncIntentNow();
  }

  private async recordSyncIntentNow(): Promise<void> {
    try {
      await recordSyncIntent(this.localEventStore, this.motebitId);
    } catch (err: unknown) {
      // This process still holds compaction (its own `syncConfigured`); the
      // next compaction retries the write.
      this._logger.warn("sync intent not recorded", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Resolves once this process's sync intent (#962 round 5) is recorded in
   * the database, when it is configured for a relay. `init()` awaits it.
   */
  whenSyncIntentRecorded(): Promise<void> {
    return this.syncIntentWrite;
  }

  /**
   * `RuntimeConfig.syncConfigured` as compaction reads it (#962): the host's
   * answer NOW; a provider that cannot tell ⇒ true (fail closed); absent ⇒
   * undefined. Public so each surface's wiring is observable at the real
   * construction seam.
   */
  async isSyncConfigured(): Promise<boolean | undefined> {
    const { answer, decided } = await this.askSyncConfigured();
    return decided ? answer : true;
  }

  /**
   * The host's answer, and whether it actually gave one (#962 round 5): a
   * provider that throws or never settles is UNDECIDED — compaction holds
   * (`isSyncConfigured` ⇒ true), but no durable sync intent is recorded on
   * a non-answer.
   */
  private async askSyncConfigured(): Promise<{ answer: boolean | undefined; decided: boolean }> {
    const c = this.syncConfigured;
    if (typeof c !== "function") return { answer: c, decided: true };
    // A provider that never settles counts as configured too (#962 P3):
    // compaction then deletes nothing, instead of hanging on the answer.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const undecided = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), SYNC_CONFIGURED_TIMEOUT_MS);
    });
    try {
      const answer = await Promise.race([Promise.resolve().then(c), undecided]);
      return answer === null
        ? { answer: true, decided: false }
        : { answer: answer !== false, decided: true };
    } catch {
      return { answer: true, decided: false };
    } finally {
      clearTimeout(timer);
    }
  }

  private async autoCompact(): Promise<void> {
    if (this.compactionThreshold <= 0) return;
    try {
      const count = await this.events.countEvents(this.motebitId);
      if (count >= this.compactionThreshold) {
        const clock = await this.events.getLatestClock(this.motebitId);
        if (clock > 0) {
          await this.compactUpTo(clock - 1);
        }
      }
    } catch (err: unknown) {
      this._logger.warn("compaction failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Run the four-phase consolidation cycle (orient → gather → consolidate
   * → prune). Wraps the cycle in `PresenceController.enterTending` /
   * `exitTending` so surfaces can render the in-flight state and the
   * watchdog catches any phase that ignores its abort signal. Re-entry
   * guarded: returns an empty result when presence is not idle.
   *
   * The runtime owns the cycle's `AbortController`. When a user message
   * arrives mid-cycle, `sendMessage` / `sendMessageStreaming` aborts it
   * so the in-flight phase yields on its next checkpoint and the user's
   * response streams without waiting on consolidation. A caller-provided
   * `config.signal` is honored alongside (cycle aborts on either).
   */
  async consolidationCycle(
    config: ConsolidationCycleConfig = {},
  ): Promise<ConsolidationCycleResult> {
    // THE chokepoint for idle work. Four callers reach it — the
    // scheduler's periodic tick and its shutdown path, the runtime's own
    // idle tick, and the startup catch-up — and the halt's
    // acknowledgement promises none of them will start. Guarding the
    // callers one at a time is what left the runtime's two ungated after
    // the scheduler's two were fixed.
    // Guarded: `haltInForce` reads SQLite, which throws on a busy
    // database, and this sits outside the try below. Both scheduler
    // call sites are `void`-ed with no handler and the CLI registers no
    // unhandledRejection handler, so a locked read here would take the
    // daemon down — the one process whose staying up is the whole
    // point. Failing toward halted matches the store's fail-closed
    // posture: an idle cycle skipped is nothing lost.
    let halted: boolean;
    try {
      halted = this.haltInForce() != null;
    } catch (err) {
      this._logger.warn(
        `[runtime] halt check failed before consolidation, skipping the cycle: ${err instanceof Error ? err.message : String(err)}`,
      );
      halted = true;
    }
    if (halted || !this.presence.canStartCycle()) {
      const now = Date.now();
      return {
        cycleId: "",
        formedMutations: [],
        phasesRun: [],
        phasesYielded: [],
        phasesErrored: [],
        startedAt: now,
        finishedAt: now,
        summary: {},
      };
    }
    const cycleId = config.cycleId ?? crypto.randomUUID();
    let entered = false;
    const internalCtrl = new AbortController();
    this._currentCycleAbortController = internalCtrl;
    // Combine caller signal with our internal one — abort on either.
    let combinedSignal: AbortSignal = internalCtrl.signal;
    let callerOnAbort: (() => void) | null = null;
    if (config.signal) {
      if (config.signal.aborted) {
        internalCtrl.abort(config.signal.reason);
      } else {
        callerOnAbort = () => internalCtrl.abort(config.signal!.reason);
        config.signal.addEventListener("abort", callerOnAbort);
      }
      combinedSignal = internalCtrl.signal;
    }
    try {
      const result = await runConsolidationCycle(
        {
          motebitId: this.motebitId,
          memory: this.memory,
          events: this.events,
          state: this.state,
          memoryGovernor: this.memoryGovernor,
          privacy: this.privacy,
          getProvider: () => this.provider,
          // The same classify-provider the interactive turn path uses —
          // routes idle-cycle cluster summaries through the
          // ADD/UPDATE/REINFORCE/NOOP taxonomy (conflict resolution +
          // supersession) instead of plain formation.
          getConsolidationProvider: () => this.loopDeps?.consolidationProvider ?? null,
          // Fail-closed privacy floor for the `consolidate` phase's direct
          // `provider.generate(...)`: on a non-sovereign provider, ≥Medical
          // episodics are filtered out of LLM summarization in `gather`
          // (CLAUDE.md "medical/financial/secret never reach external AI").
          providerIsSovereign: () => this.providerIsSovereign(),
          // Consolidation-cycle reflection — fires the gate at
          // each cycle (sensitivity may elevate between cycles via
          // a slab item or tier-bounded tool result). Gate failure
          // resolves silently because the callback returns
          // Promise<void> and the consolidation cycle treats the
          // entire reflection step as best-effort; the audit event
          // still emits before the throw so the blocked egress
          // shows in the SensitivityGateFired log.
          performReflection: () => {
            // Governance bound on default-on consolidation: skip the
            // reflection LLM call when no new user message has landed since
            // the last cycle (`_lastConsolidationCycleAt`). Prune/flush
            // (retention, no LLM) and cluster consolidation (work-gated) in
            // this same cycle still run — only the unconditional reflection
            // call is bounded, so an idle motebit stops firing reflections
            // against the user's provider every interval.
            const lastMsg = this._lastUserMessageAt;
            const hasNewActivity =
              lastMsg != null && lastMsg > (this._lastConsolidationCycleAt ?? -Infinity);
            if (!hasNewActivity) return Promise.resolve();
            try {
              const clearedProvider = projectProviderClearance(
                this.assertSensitivityPermitsAiCall("runReflection"),
              );
              return runReflectionSafe(this.reflectionDeps, clearedProvider);
            } catch {
              return Promise.resolve();
            }
          },
          setCuriosityTargets: (targets) => this.gradientManager.setCuriosityTargets(targets),
          computeAndStoreGradient: (nodes) =>
            this.gradientManager.computeAndStoreGradient(nodes).then(() => {}),
          // Phase 5-ship — register conversations + tool-audit under the
          // consolidation_flush retention shape per
          // docs/doctrine/retention-policy.md. Both wires are optional;
          // surfaces that haven't pre-loaded their flush candidates (e.g.,
          // the desktop renderer's IPC-async cache) silently no-op.
          conversationStore: this.conversationStore,
          toolAuditSink: this.toolAuditSink,
          runEvidenceSink: this.runEvidenceSink,
          logger: this._logger,
        },
        {
          ...config,
          cycleId,
          signal: combinedSignal,
          onPhaseStart: (phase, id) => {
            if (!entered) {
              entered = true;
              this.presence.enterTending(id, phase);
            } else {
              this.presence.advancePhase(phase);
            }
            config.onPhaseStart?.(phase, id);
          },
        },
      );
      // Sign + emit a ConsolidationReceipt when signing keys are present
      // and the cycle did meaningful work (at least one phase ran). The
      // receipt is structural-only (counts + ids + timestamps); the
      // privacy boundary is the protocol type. See
      // `docs/doctrine/proactive-interior.md`. Best-effort — a signing
      // or emission failure never throws past the cycle boundary.
      if (this._signingKeys && result.phasesRun.length > 0) {
        await this.signAndEmitConsolidationReceipt(result);
      }
      // Record cycle completion so the next idle tick can skip the reflection
      // LLM call when no new user message has landed since (see
      // `_lastConsolidationCycleAt` + the `performReflection` novelty guard).
      this._lastConsolidationCycleAt = result.finishedAt;
      return result;
    } finally {
      if (config.signal && callerOnAbort) {
        config.signal.removeEventListener("abort", callerOnAbort);
      }
      this._currentCycleAbortController = null;
      if (entered) this.presence.exitTending();
    }
  }

  /**
   * One-shot catch-up: run a consolidation cycle now if proactive
   * consolidation is enabled and none has run within the catch-up window.
   * Bridges the gap the idle-tick leaves for short sessions — a user who
   * never idles past the quiet window, or closes the app before the first
   * tick fires, would otherwise never consolidate.
   *
   * Reads the last cycle time from the persistent `ConsolidationCycleRun`
   * event log (the in-memory `_lastConsolidationCycleAt` resets each process
   * start), so "recently" survives restarts. Not a parallel loop —
   * `consolidationCycle` stays the only proactive loop
   * (`docs/doctrine/proactive-interior.md`); this is a single invocation that
   * `start()` fires once. The cycle it runs is fully abortable: a user
   * message flips presence to responsive and yields it. Returns whether a
   * cycle was run. No-ops when consolidation isn't the proactive action,
   * when a turn is in flight, or when a cycle ran within the window.
   */
  async catchUpConsolidationIfOverdue(): Promise<boolean> {
    if (!this._proactiveConsolidationEnabled) return false;
    if (this._isProcessing) return false;
    const lastRunAt = await this.lastConsolidationRunAtFromLog();
    if (lastRunAt != null && Date.now() - lastRunAt < this._proactiveCatchUpMaxAgeMs) {
      return false;
    }
    await this.consolidationCycle();
    return true;
  }

  /** Most recent `ConsolidationCycleRun` event timestamp across this
   *  motebit's log, or null if none has ever run. The persistent source of
   *  "when did consolidation last happen" — survives process restarts where
   *  the in-memory `_lastConsolidationCycleAt` does not. */
  private async lastConsolidationRunAtFromLog(): Promise<number | null> {
    const events = await this.events.query({
      motebit_id: this.motebitId,
      event_types: [EventType.ConsolidationCycleRun],
    });
    // Write-ahead started markers (payload.status === "started") do NOT
    // count as a completed run — a cycle that crashed after its marker
    // must not suppress catch-up for the whole window (the exact bug
    // class the marker exists to surface). Absent status ⇒ completed
    // (every pre-WAL historical row).
    let max = 0;
    let any = false;
    for (const e of events) {
      const status = (e.payload as { status?: string } | undefined)?.status;
      if (status === "started") continue;
      any = true;
      if (e.timestamp > max) max = e.timestamp;
    }
    return any ? max : null;
  }

  /** AbortController for the in-flight cycle, or null when idle. The
   *  runtime aborts this from `sendMessage` / `sendMessageStreaming` so
   *  user messages preempt proactive work. */
  private _currentCycleAbortController: AbortController | null = null;

  /**
   * Build a Merkle root over all `ConsolidationReceipt`s that have been
   * signed since the last anchor (or all signed receipts on first call),
   * optionally submit it to a chain via the supplied submitter, and emit
   * a `ConsolidationReceiptsAnchored` event with the resulting
   * `ConsolidationAnchor`.
   *
   * The motebit owns its own anchor cadence — there is no daemon. Call
   * this directly (e.g., from a scheduled job, an idle-tick hook, or a
   * surface affordance like a "publish my work" button). Pending receipt
   * IDs are derived from the event log: every
   * `ConsolidationReceiptSigned` event whose receipt_id has not appeared
   * in a prior `ConsolidationReceiptsAnchored` event is pending.
   *
   * Local-only mode (no submitter): builds the Merkle tree, emits the
   * event with `tx_hash`/`network` undefined. Useful for tests, offline
   * use, and operators who want the commitment without paying for a
   * Solana transaction. The Merkle root is still verifiable by
   * recomputation; it just isn't timestamp-attested onchain.
   *
   * Returns `null` when there are no pending receipts.
   */
  /**
   * Shared "pending = signed − anchored" computation for the consolidation
   * anchor pair. Returns the signed consolidation receipts not yet covered by
   * any `ConsolidationReceiptsAnchored` batch, plus the most recent anchor
   * timestamp. Single source of truth so the auto-anchor TRIGGER
   * (`maybeAutoAnchor`) and the actual anchor BATCH
   * (`anchorPendingConsolidationReceipts`) can never disagree on what counts as
   * "pending" — the divergence hazard if the predicate were duplicated.
   */
  private async computePendingConsolidationReceipts(): Promise<{
    pending: ConsolidationReceipt[];
    lastAnchorAt: number;
  }> {
    const [signedEvents, anchoredEvents] = await Promise.all([
      this.events.query({
        motebit_id: this.motebitId,
        event_types: [EventType.ConsolidationReceiptSigned],
      }),
      this.events.query({
        motebit_id: this.motebitId,
        event_types: [EventType.ConsolidationReceiptsAnchored],
      }),
    ]);
    const alreadyAnchored = new Set<string>();
    let lastAnchorAt = 0;
    for (const ev of anchoredEvents) {
      if (ev.timestamp > lastAnchorAt) lastAnchorAt = ev.timestamp;
      const anchor = (ev.payload as { anchor?: ConsolidationAnchor }).anchor;
      if (anchor) for (const id of anchor.receipt_ids) alreadyAnchored.add(id);
    }
    const pending: ConsolidationReceipt[] = [];
    for (const ev of signedEvents) {
      const receipt = (ev.payload as { receipt?: ConsolidationReceipt }).receipt;
      if (receipt && !alreadyAnchored.has(receipt.receipt_id)) pending.push(receipt);
    }
    return { pending, lastAnchorAt };
  }

  async anchorPendingConsolidationReceipts(
    submitter?: ChainAnchorSubmitter,
  ): Promise<ConsolidationAnchor | null> {
    const { pending } = await this.computePendingConsolidationReceipts();
    if (pending.length === 0) return null;

    // Stable leaf order: the receipt's signed `finished_at` (cycle clock),
    // then `receipt_id` lexicographic as tiebreaker. Lets a verifier
    // reproduce the same Merkle root from the same set of receipts.
    pending.sort((a, b) => {
      if (a.finished_at !== b.finished_at) return a.finished_at - b.finished_at;
      return a.receipt_id.localeCompare(b.receipt_id);
    });

    const leaves: string[] = [];
    for (const r of pending) {
      // Hash the canonical body of the SIGNED receipt — the signature is
      // part of the leaf so the anchor commits to "this exact signed
      // artifact existed," not just "a receipt with these fields could
      // be reconstructed." `canonicalLeaf` applies the RFC 6962 §2.1 leaf
      // tag under v2; the node tag is applied by `buildMerkleTree` below —
      // both halves dispatch on the same version.
      leaves.push(await canonicalLeaf(r, CONSOLIDATION_TREE_HASH_VERSION));
    }
    const tree = await buildMerkleTree(leaves, CONSOLIDATION_TREE_HASH_VERSION);

    let txHash: string | undefined;
    let network: string | undefined;
    if (submitter) {
      try {
        const result = await submitter.submitMerkleRoot(tree.root, this.motebitId, leaves.length);
        txHash = result.txHash;
        network = submitter.network;
      } catch (err: unknown) {
        // Submitter failure is non-fatal — emit the local anchor anyway.
        // The Merkle root is still useful for offline verification.
        this._logger.warn("consolidation anchor submitter failed — emitting local-only anchor", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const anchor: ConsolidationAnchor = {
      batch_id: crypto.randomUUID(),
      motebit_id: this.motebitId,
      merkle_root: tree.root,
      receipt_ids: pending.map((r) => r.receipt_id),
      leaf_count: pending.length,
      anchored_at: Date.now(),
      tree_hash_version: CONSOLIDATION_TREE_HASH_VERSION,
      ...(txHash !== undefined ? { tx_hash: txHash } : {}),
      ...(network !== undefined ? { network } : {}),
    };

    try {
      await this.events.appendWithClock({
        event_id: crypto.randomUUID(),
        motebit_id: this.motebitId,
        timestamp: anchor.anchored_at,
        event_type: EventType.ConsolidationReceiptsAnchored,
        payload: { anchor },
        tombstoned: false,
      });
    } catch {
      // Audit emission is best-effort.
    }

    return anchor;
  }

  /**
   * Sign a `ConsolidationReceipt` over the cycle result and emit it as
   * a `ConsolidationReceiptSigned` event. Best-effort — never throws
   * past the cycle boundary. The receipt commits to structural counts
   * only (privacy boundary is the type, not policy: see
   * `@motebit/protocol`'s `ConsolidationReceipt` shape).
   */
  private async signAndEmitConsolidationReceipt(
    cycleResult: ConsolidationCycleResult,
  ): Promise<void> {
    const keys = this._signingKeys;
    if (!keys) return;
    try {
      const unsigned: Omit<ConsolidationReceipt, "signature" | "suite" | "public_key"> = {
        receipt_id: crypto.randomUUID(),
        motebit_id: this.motebitId,
        cycle_id: cycleResult.cycleId,
        started_at: cycleResult.startedAt,
        finished_at: cycleResult.finishedAt,
        phases_run: cycleResult.phasesRun,
        phases_yielded: cycleResult.phasesYielded,
        summary: {
          orient_nodes: cycleResult.summary.orientNodes,
          gather_clusters: cycleResult.summary.gatherClusters,
          gather_notable: cycleResult.summary.gatherNotable,
          consolidate_merged: cycleResult.summary.consolidateMerged,
          pruned_decay: cycleResult.summary.prunedDecay,
          pruned_notability: cycleResult.summary.prunedNotability,
          pruned_retention: cycleResult.summary.prunedRetention,
          flushed_conversations: cycleResult.summary.flushedConversations,
          flushed_tool_audits: cycleResult.summary.flushedToolAudits,
        },
      };
      const signed = await signConsolidationReceipt(unsigned, keys.privateKey, keys.publicKey);

      // Sibling artifact: the signed mutation manifest commits to the EXACT
      // formed/refined mutations of this cycle, joined to the counts-only
      // receipt by id + digest (docs/doctrine/felt-interior.md). Local-only,
      // stored beside the receipt. Built only when the cycle formed something
      // — a pure-prune cycle has no detail to cover.
      let mutationManifest:
        Awaited<ReturnType<typeof signConsolidationMutationManifest>> | undefined;
      if (cycleResult.formedMutations.length > 0) {
        const commitments: ConsolidationMutationCommitment[] = await Promise.all(
          cycleResult.formedMutations.map(async (m) => ({
            node_id: m.node_id,
            kind: m.kind,
            content_sha256: await consolidationContentDigest(m.content),
            provenance: m.provenance,
            sensitivity: m.sensitivity,
          })),
        );
        // Deterministic canonical order — verifiers reproduce the same body.
        commitments.sort((a, b) => (a.node_id < b.node_id ? -1 : a.node_id > b.node_id ? 1 : 0));
        mutationManifest = await signConsolidationMutationManifest(
          {
            manifest_type: "consolidation_mutation_manifest",
            schema_version: "1",
            manifest_id: crypto.randomUUID(),
            motebit_id: this.motebitId,
            cycle_id: signed.cycle_id,
            receipt_id: signed.receipt_id,
            receipt_digest: await consolidationReceiptDigest(signed),
            mutations: commitments,
            created_at: signed.finished_at,
          },
          keys.privateKey,
          keys.publicKey,
        );
      }

      await this.events.appendWithClock({
        event_id: crypto.randomUUID(),
        motebit_id: this.motebitId,
        timestamp: signed.finished_at,
        event_type: EventType.ConsolidationReceiptSigned,
        payload: mutationManifest
          ? { receipt: signed, mutation_manifest: mutationManifest }
          : { receipt: signed },
        tombstoned: false,
      });
    } catch (err: unknown) {
      this._logger.warn("consolidation receipt sign/emit failed", {
        cycle_id: cycleResult.cycleId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // Auto-anchor hook — runs independently of the sign-emit success
    // path. A sign failure above should NOT block a policy that would
    // otherwise fire on a prior cycle's receipts.
    await this.maybeAutoAnchor();
  }

  /**
   * If `proactiveAnchor` policy is configured and a trigger is reached,
   * invoke `anchorPendingConsolidationReceipts`. Best-effort — a failure
   * is logged and never thrown. Triggers (OR):
   *   - pending-receipt count ≥ `batchThreshold` (default 8)
   *   - time since last anchor ≥ `minAnchorIntervalMs` (default 0 = off)
   */
  private async maybeAutoAnchor(): Promise<void> {
    const policy = this._proactiveAnchor;
    if (policy == null) return;
    const threshold = policy.batchThreshold ?? 8;
    const intervalMs = policy.minAnchorIntervalMs ?? 0;
    try {
      const { pending, lastAnchorAt } = await this.computePendingConsolidationReceipts();
      const pendingCount = pending.length;
      if (pendingCount === 0) return;
      const thresholdReached = threshold > 0 && pendingCount >= threshold;
      const timeReached = intervalMs > 0 && Date.now() - lastAnchorAt >= intervalMs;
      if (!thresholdReached && !timeReached) return;
      await this.anchorPendingConsolidationReceipts(policy.submitter);
    } catch (err: unknown) {
      this._logger.warn("auto-anchor failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Called from user-message entry points to preempt an in-flight cycle.
   *  Idempotent — no-op when no cycle is running. */
  private preemptCycleForUserMessage(): void {
    const ctrl = this._currentCycleAbortController;
    if (ctrl != null && !ctrl.signal.aborted) {
      ctrl.abort(new Error("user message arrived"));
    }
    this.presence.enterResponsive();
  }

  // === Curiosity Targets ===

  /** Get curiosity targets computed during the most recent consolidation
   *  cycle's gather phase. The cycle pushes them via the
   *  `setCuriosityTargets` dep callback into the gradient manager. */
  getCuriosityTargets(): CuriosityTarget[] {
    return this.gradientManager.getCuriosityTargets();
  }

  /** Audit the memory graph for integrity issues — phantom certainties, conflicts, near-death nodes. */
  async auditMemory(): Promise<MemoryAuditResult> {
    const { nodes, edges } = await this.memory.exportAll();
    return auditMemoryGraph(nodes, edges);
  }

  // === Intelligence Gradient ===

  /** Get the latest gradient snapshot, or null if none computed yet. */
  getGradient(): GradientSnapshot | null {
    return this.gradientManager.getGradient();
  }

  /** Get current active inference precision weights. */
  getPrecision(): PrecisionWeights {
    return this.gradientManager.getPrecision();
  }

  /** Get gradient history (most recent first). */
  getGradientHistory(limit?: number): GradientSnapshot[] {
    return this.gradientManager.getGradientHistory(limit);
  }

  /** Get gradient-informed market config for delegation routing. Returns undefined if no gradient computed yet. */
  getMarketConfig(): Partial<import("@motebit/sdk").MarketConfig> | undefined {
    return this.gradientManager.getMarketConfig();
  }

  /** Self-model: the agent narrates its own trajectory from gradient history. */
  getGradientSummary(limit = 20): SelfModelSummary {
    return this.gradientManager.getGradientSummary(limit);
  }

  /** Return accumulated behavioral stats and reset the accumulator. */
  getAndResetBehavioralStats(): BehavioralStats {
    return this.gradientManager.getAndResetBehavioralStats();
  }

  /** Return the cached reflection from the last session (or null if none). */
  getLastReflection(): ReflectionResult | null {
    return this.gradientManager.getLastReflection();
  }

  /** Force a gradient computation right now (useful for CLI/debug). */
  async computeGradientNow(): Promise<GradientSnapshot> {
    return this.gradientManager.computeGradientNow();
  }

  /**
   * Accumulate behavioral stats from a turn result and trigger gradient-related
   * side effects (precision refresh, cold-start bootstrap, periodic reflection).
   */
  private accumulateTurnStats(result: TurnResult, principal: TurnPrincipal): void {
    // #943: another principal's turn is not the owner's behaviour — it
    // neither shapes the owner's self-model (behavioural stats, precision)
    // nor triggers a gradient bootstrap or a reflection over the owner's
    // interior. The turn's own principal decides (round 9), never ambient state.
    if (principal.foreign) return;
    const stats = this.gradientManager.behavioralStats;
    stats.turnCount++;
    stats.totalIterations += result.iterations;
    stats.toolCallsSucceeded += result.toolCallsSucceeded;
    stats.toolCallsBlocked += result.toolCallsBlocked;
    stats.toolCallsFailed += result.toolCallsFailed;
    // Refresh precision weights from latest behavioral stats
    this.gradientManager.recomputePrecisionFromStats();
    // Cold start: bootstrap gradient after first turn if none exists
    if (stats.turnCount === 1 && !this.gradientStore.latest(this.motebitId)) {
      void this.gradientManager.computeGradientNow().catch(() => {});
    }
    // Periodic reflection — every 5th turn, digest in background
    if (stats.turnCount % 5 === 0) {
      void this.reflectAndStore();
    }
  }

  /**
   * Sign a goal-fire artifact as a `ContentArtifactManifest`, returning
   * the manifest for the surface to persist alongside the artifact
   * bytes. Producer = this motebit's identity; not the relay.
   *
   * The first non-relay-state-export consumer of the closed
   * `ContentArtifactType` registry. Doctrine:
   * `docs/doctrine/goal-results.md` §"The three categories" — the
   * artifact category's cryptographic provenance envelope.
   *
   * `content` is the untruncated artifact text the runtime
   * accumulated at fire-time (mirror of what `last_response_full`
   * stores on the goal record; the slab item already shows this text
   * in its `mind`-mode embodiment via `projectSlabForTurn`'s
   * `restItem` call). `goalId` and `runId` populate the manifest's
   * `invocation` cross-reference so a verifier can correlate the
   * artifact back to the goal record + the execution-ledger receipt
   * for the fire.
   *
   * Returns `null` when identity isn't loaded — pre-bootstrap or
   * transient null-key states fail safe to no-signing rather than
   * sign with a placeholder. The surface should treat null as a
   * `signing: "pending"` marker and re-attempt on the next identity
   * load if desired (Phase-3-future arc).
   *
   * Pinned suite: `motebit-jcs-ed25519-hex-v1` (CONTENT_ARTIFACT_SUITE
   * in `@motebit/crypto`). PQ migration is a SuiteId addition, not a
   * wire-format break.
   */
  async signGoalArtifact(
    content: string,
    options: { goalId: string; runId?: string },
  ): Promise<ContentArtifactManifest | null> {
    const keys = this._signingKeys;
    if (!keys) return null;
    const bytes = new TextEncoder().encode(content);
    return signContentArtifact(bytes, {
      artifactType: GOAL_RESULT_ARTIFACT,
      producer: `did:key:motebit:${this.motebitId}`,
      producerPublicKey: keys.publicKey,
      producerPrivateKey: keys.privateKey,
      claimGenerator: "motebit-runtime/0.0.0",
      invocation: {
        ...(options.runId ? { task_id: options.runId } : {}),
        receipt_id: options.goalId,
      },
    });
  }

  /** Issue a W3C Verifiable Credential containing this agent's current gradient. */
  async issueGradientCredential(privateKey: Uint8Array, publicKey: Uint8Array) {
    return this.credentialManager.issueGradientCredential(privateKey, publicKey);
  }

  /** Return all verifiable credentials issued by this runtime (gradient + trust). */
  getIssuedCredentials() {
    return this.credentialManager.getIssuedCredentials();
  }

  /** Clear the in-memory credential cache (e.g. after persisting or presenting them). */
  clearIssuedCredentials(): void {
    this.credentialManager.clearIssuedCredentials();
  }

  /**
   * Subscribe to credential-set changes. Fires after each credential is
   * persisted (locally issued + forwarded through persistCredential).
   * Returns an unsubscribe function. Used by surfaces rendering credentials
   * as scene objects (satellites) so they don't poll.
   */
  onCredentialsChanged(fn: () => void): () => void {
    return this.credentialManager.onChange(fn);
  }

  private wireLoopDeps(): void {
    if (this.provider) {
      const provider = this.provider;
      const stateEngine = this.state;

      const consolidationProvider: ConsolidationProvider = {
        async classify(newContent, existing) {
          const prompt = buildConsolidationPrompt(newContent, existing);
          const result = await provider.generate({
            recent_events: [],
            relevant_memories: [],
            current_state: stateEngine.getState(),
            user_message: prompt,
          });
          return parseConsolidationResponse(
            result.text,
            existing.map((e) => e.node_id),
          );
        },
      };

      this.loopDeps = {
        motebitId: this.motebitId,
        eventStore: this.events,
        memoryGraph: this.memory,
        stateEngine: this.state,
        behaviorEngine: this.behavior,
        provider: this.provider,
        // Wrap the scoped registry in the loop's money proxy (mints the
        // capability for a call the loop's gate decided). The outbound-
        // sensitivity refusal is NOT here: it is the registry's own hook
        // (`installSensitivityGuard`, constructor), so it holds on every
        // path, not only the loop's. The scoped registry's presence-aware
        // predicate continues to apply through the wrapper.
        //
        // ALWAYS wrap — never gate on `size > 0`. The wrapper forwards
        // `list()`/`execute()` LIVE against the scoped registry, and ai-core
        // tolerates an empty `list()`. Gating on the wire-time size froze
        // `tools` to `undefined` for any runtime built with an empty registry
        // (mobile/desktop construct provider-only, then populate via the raw
        // `getToolRegistry().register(...)` with no re-wire hook) → a toolless
        // AI loop. See toolless-loop-regression.test.ts.
        tools: this.wrapToolRegistryForLoop(this.scopedToolRegistry),
        policyGate: this.policyForLoop(this.policy),
        // R4 AND-composition: the loop invokes this before executing any
        // grant-cleared R4_MONEY tool. Fail-closed in the loop when
        // absent — wiring it here is what makes metered auto-money
        // possible at all. The loop's view records the meter's allow so
        // the registry wrapper may mint for exactly that call.
        // Rebound per turn in `loopDepsForTurn` with the turn's principal.
        // This default names no principal, which the outbound refusal treats
        // as foreign (content-free) — fail closed.
        meterMoneyAction: this.meterForLoop(undefined),
        memoryGovernor: this.memoryGovernor,
        consolidationProvider,
        // Memory-candidate sensitivity floor. The loop reads this at
        // candidate-processing time and floors each candidate to at
        // least the runtime's effective tier before the governor
        // evaluates. Closes the fourth-egress shape: sensitive turns
        // forming benign-tagged memories that leak into low-tier
        // sessions later. See `getEffectiveSessionSensitivity` and
        // `MotebitLoopDependencies.getEffectiveSensitivity` JSDoc.
        getEffectiveSensitivity: () => this.getEffectiveSessionSensitivity(),
        getProviderMode: () => this._providerMode,
        getPixelConsent: () => this._pixelConsent,
        // Typed-truth on stale pixel omission. The loop's
        // `projectForAi` invokes this whenever it strips bytes —
        // the runtime stores the reason so the next turn's [Now]
        // block can mark the omission as stale if the gate has
        // since flipped. Doctrine: motebit-computer.md §"Typed
        // truth on results."
        onPixelOmissionEmitted: (reason) => {
          this._lastPixelOmissionReason = reason;
        },
        // The relay stamp on every `approval_request` (turns and plan
        // steps): which relay the approval is decided under, and whether
        // the paused tool is relay-bound by the registry's own flag.
        relayIdentity: () => this.getRelayIdentity(),
        isRelayBoundTool: (name) => this.toolRegistry.isRelayBound(name),
        // A0: the loop records the registry hook's refusal as DENIED (ledger
        // + chunk outcome → receipt), decided by the runtime's own mark.
        isRuntimeRefusal: (result) =>
          isOutboundSensitivityRefusal(result) || isMoneyAdmissionRefusal(result),
        runtimeRefusalLedgerReason: (result) => moneyAdmissionLedgerReason(result),
      };
    }
  }

  /**
   * The AI loop's view of a policy gate: every method is the gate's; only
   * `validate` additionally RECORDS its decision on a money call, so the
   * loop's registry wrapper can mint the money capability for exactly the
   * call the gate decided — the loop itself (ai-core) never holds a minter.
   *
   *   - allowed, no approval, AND the turn's `verifiedGrant` is a value
   *     `verifyGrantForTurn` produced (`isProducedGrant` — a runtime check, so
   *     an object merely shaped like a grant records nothing) ⇒ `decided`
   *     (a late-binding tool enters metered: its rail seam meters);
   *   - allowed but paused for approval ⇒ `paused` (the approval resume
   *     mints for it after a human approves).
   */
  private policyForLoop(gate: PolicyGate): PolicyGate {
    const view = Object.create(gate) as PolicyGate;
    const ledger = this.#moneyDecisions;
    view.validate = (tool, args, ctx, opts) => {
      const decision = gate.validate(tool, args, ctx, opts);
      if (decision.allowed && gate.classify(tool).risk >= RiskLevel.R4_MONEY) {
        if (decision.requiresApproval) {
          ledger.recordPaused(tool.name, args);
        } else if (isProducedGrant(ctx.verifiedGrant)) {
          // Keyed by (turn, grant id + nonce, tool, args), with the DECIDED
          // definition's snapshot: the guard matches the current definition
          // against it, never current against current.
          ledger.recordDecided(
            this._turnReceiptKey,
            { grant_id: ctx.verifiedGrant.grant_id, nonce: ctx.verifiedGrant.token_issued_at },
            tool.name,
            args,
            this.decidedDefinition(tool),
          );
        }
      }
      return decision;
    };
    return view;
  }

  /**
   * The loop's money PREPARE (phase 1), bound to THIS turn's principal
   * (rebound per turn in `loopDepsForTurn`). Consumes nothing: it refuses a
   * grant `verifyGrantForTurn` did not produce, refuses (with the A0 reason)
   * a call the registry's outbound hook would refuse now, dry-runs the
   * ceiling, and attaches the ticket to this turn's decided entry. The
   * commit happens in the registry's money guard, after the loop's `calling`
   * yield. Every refusal leaves nothing takeable (the decided entry is
   * dropped) — never an allow without a ticket.
   */
  private meterForLoop(principal: TurnPrincipal | undefined): LoopMoneyMeter {
    return async (grant, toolName, args) => {
      const turn = this._turnReceiptKey;
      if (!isProducedGrant(grant)) {
        this.#moneyDecisions.discardCall(turn, toolName, args);
        return { allowed: false, denial: "grant_unverified" };
      }
      // The early A0 refusal: a real, principal-correct refusal — the
      // outbound hook's own text (content-free for a foreign principal),
      // never the meter's denial wording, which would tell a foreign caller
      // the owner is elevated. Recorded DENIED by the loop.
      const def = this.toolRegistry.get(toolName);
      if (def != null) {
        const refused = this.outboundToolRefusal(
          def,
          principal != null ? { destination: turn ?? OWNER_ACT, principal } : undefined,
        );
        if (refused != null) {
          this.#moneyDecisions.discardCall(turn, toolName, args);
          return {
            allowed: false,
            denial: OUTBOUND_REFUSED_REASON,
            refusal: refused.error ?? FOREIGN_REFUSAL_MESSAGE,
            ledgerReason: OUTBOUND_REFUSED_REASON,
          };
        }
      }
      const prepared = await this.moneyPrepare(grant, toolName, args);
      if (!prepared.allowed) {
        this.#moneyDecisions.discardCall(turn, toolName, args);
        return { allowed: false, denial: prepared.denial };
      }
      this.#moneyDecisions.recordMetered(
        turn,
        { grant_id: grant.grant_id, nonce: grant.token_issued_at },
        toolName,
        args,
        prepared.ticket,
      );
      return { allowed: true };
    };
  }

  /**
   * Inspection: how many decided money entries the loop's ledger holds.
   * Zero between turns — every decided entry is discarded at turn end, so an
   * unexecuted decision never becomes authority in a later turn.
   */
  heldMoneyDecisions(): number {
    return this.#moneyDecisions.decidedCount;
  }

  /**
   * The decided definition's payment semantics, recorded at mint: its
   * `moneyBinding` and its risk read UNCACHED (`classifyFresh`). A throw
   * records no risk, which never matches (fail closed).
   */
  private decidedDefinition(def: ToolDefinition): { late: boolean; risk: number | null } {
    let risk: number | null;
    try {
      risk = this.policy.classifyFresh(def).risk;
    } catch {
      risk = null;
    }
    return { late: def.moneyBinding === "late", risk };
  }

  /**
   * Wrap the loop's tool registry so `execute(name, args)` carries the money
   * capability for a call the loop's gate decided. Pure forwarding for every
   * other method. The outbound-sensitivity refusal is not here: it is the
   * registry's installed hook (`outboundToolRefusal`), which holds on every
   * path that reaches the registry, the loop included.
   */
  private wrapToolRegistryForLoop(
    inner: import("@motebit/sdk").ToolRegistry,
  ): import("@motebit/sdk").ToolRegistry {
    // A capability for THIS turn's decided entry: metered (eager, with the
    // ticket phase 1 attached) or late (bound to late + risk). Minted from
    // the decided snapshot, never from the current definition.
    const mintForDecided = (
      name: string,
      args: Record<string, unknown>,
    ): MoneyCapability | undefined => {
      const turn = this._turnReceiptKey;
      const entry = this.#moneyDecisions.takeDecided(turn, name, args);
      if (entry == null) return undefined;
      const scope = { turn, grant: entry.grant };
      return entry.late
        ? this.#mintMoney.mintLate(name, args, scope, entry.decided)
        : entry.ticket != null
          ? this.#mintMoney.mintMetered(name, args, scope, entry.decided, entry.ticket)
          : undefined;
    };
    // `execute` is an arrow so `this` stays the runtime: the minter is read
    // only as `this.#mintMoney.<method>(…)`, never aliased (the
    // check-money-authority access rule).
    return {
      list: () => inner.list(),
      register: (tool, handler) => inner.register(tool, handler),
      replace: inner.replace?.bind(inner),
      unregister: inner.unregister?.bind(inner),
      execute: async (name: string, args: Record<string, unknown>, call?: ToolCall) => {
        // #943: the call context is forwarded — with the money capability
        // for a money call the loop's gate allowed under a produced grant
        // and phase 1 prepared (never otherwise: no record, no capability).
        const capability = mintForDecided(name, args);
        const result = await (
          inner as {
            execute(n: string, a: Record<string, unknown>, c?: ToolCall): Promise<ToolResult>;
          }
        ).execute(
          name,
          args,
          capability != null ? { ...(call ?? OWNER_CALL), moneyCapability: capability } : call,
        );
        // A capability the guard never saw: the call was refused BEFORE the
        // admission boundary (the model/presence scope, …) — nothing was
        // committed, and the refusal is recorded DENIED, with its own text.
        if (
          capability != null &&
          this.#mintMoney.isLive(capability) &&
          !isOutboundSensitivityRefusal(result) &&
          !isMoneyAdmissionRefusal(result)
        ) {
          return moneyAdmissionRefusal("not_dispatched", name, result.error);
        }
        return result;
      },
    };
  }

  /**
   * The outbound-sensitivity tool refusal (increment A0) — the hook the
   * registry runs on every `execute`, before the money guard, and the check
   * `executeToolGated` runs before its meter. Returns the runtime-marked
   * refusal (`isOutboundSensitivityRefusal`), never throws:
   *
   *   effective ≥ Medical && def.outbound !== false  ⇒  refuse
   *
   * whatever the provider — the model's location and the tool's destination
   * are independent boundaries, so on-device inference does not make a
   * network tool private. It deliberately does NOT call
   * `assertSensitivityPermitsAiCall`: that gate's tail throws when no AI is
   * wired, and runtimes without one (molecule-runner, web-search, read-url)
   * must still run tools at None.
   *
   * A call whose principal is not the owner's gets the content-free refusal
   * (#943): the tier is the owner's interior. Fail closed — anything but
   * `TurnPrincipal.OWNER` is treated as foreign. Every refusal emits a
   * `SensitivityGateFired` (`entry: "outbound_tool"`, metadata only).
   * Verified by `check-sensitivity-routing` (installed before the money
   * guard; no provider term in the predicate).
   */
  private outboundToolRefusal(def: ToolDefinition, call: ToolCall | undefined): ToolResult | null {
    const context = this.computeEffectiveSensitivityContext();
    if (!outboundRefusedAt(context.effective, def)) return null;
    this.emitSensitivityGateFired("outbound_tool", context, def.name);
    const foreign = (call as Partial<ToolCall> | undefined)?.principal !== TurnPrincipal.OWNER;
    return outboundSensitivityRefusal(
      foreign ? FOREIGN_REFUSAL_MESSAGE : ownerOutboundRefusalMessage(def.name, context.effective),
    );
  }

  private async logToolUsed(toolName: string, result: unknown): Promise<void> {
    try {
      await this.events.appendWithClock({
        event_id: crypto.randomUUID(),
        motebit_id: this.motebitId,
        timestamp: Date.now(),
        event_type: EventType.ToolUsed,
        payload: {
          tool: toolName,
          result_summary: String(result).slice(0, 500),
          // The tier the result was produced at — read back by
          // `interiorEventsPermittedAt` before it enters [Recent Events].
          sensitivity: this.getEffectiveSessionSensitivity(),
        },
        tombstoned: false,
      });
    } catch {
      // Tool event logging is best-effort
    }
  }

  // === Agent Trust ===

  /**
   * Bump trust level for a remote motebit based on a verified execution receipt.
   * Trust progression: Unknown → FirstContact (on first interaction) → Verified (after 5+ verified)
   * → Trusted (20 successes at ≥0.9, `evaluateTrustTransition` in agent-trust.ts). Trusted IS
   * auto-earned from this motebit's outbound hires — which is why it must not be read as inbound
   * authority: the policy gate caps a Trusted caller at the owner's band (#880 E).
   */
  private get agentTaskDeps(): AgentTaskHandlerDeps {
    return {
      motebitId: this.motebitId,
      events: this.events,
      agentTrustStore: this.agentTrustStore,
      agentGraph: this.agentGraph,
      latencyStatsStore: this.latencyStatsStore,
      logger: this._logger,
      clock: this._clock,
      sendMessageStreaming: (text, runId, options) =>
        this.sendMessageStreaming(text, runId, options),
      bumpTrustFromReceipt: (receipt, verified) => this.bumpTrustFromReceipt(receipt, verified),
    };
  }

  private _hardwareAttestationFetcher: AgentTrustDeps["getRemoteHardwareAttestations"];

  /**
   * Inject a fetcher for peer-published hardware-attestation credentials.
   * When set, the runtime's `bumpTrustFromReceipt` hook (which fires
   * after every successful delegation interaction) pulls the worker's
   * self-published claim, verifies it, and issues a peer
   * `AgentTrustCredential` carrying the verified claim — Phase 1 of the
   * hardware-attestation peer flow. Surfaces (or tests) inject the
   * fetcher after construction; the production wiring is an HTTP call
   * to `GET /agent/:motebitId/capabilities` on the relay. Best-effort:
   * any failure leaves the existing reputation-credential issuance
   * unchanged.
   */
  setHardwareAttestationFetcher(fetcher: AgentTrustDeps["getRemoteHardwareAttestations"]): void {
    this._hardwareAttestationFetcher = fetcher;
  }

  private _hardwareAttestationVerifiers: AgentTrustDeps["hardwareAttestationVerifiers"];

  /**
   * Inject the platform-specific hardware-attestation verifiers (Phase 2).
   *
   * Without this, only `secure_enclave` (verified in-package via P-256)
   * and the `software` sentinel produce valid outcomes from
   * `verifyHardwareAttestationClaim`. The four "external" platforms —
   * `device_check`, `tpm`, `play_integrity`, `webauthn` — fall through
   * to "verifier not wired" and are dropped before peer-credential
   * issuance.
   *
   * Production wiring: surfaces call
   * `runtime.setHardwareAttestationVerifiers(buildHardwareVerifiers())`
   * from `@motebit/verify` at boot. Tests inject custom verifiers or
   * leave unset to test the in-package paths.
   *
   * `@motebit/verify` is NOT a runtime dep — surfaces own that choice.
   * This setter takes the canonical `HardwareAttestationVerifiers` map
   * from `@motebit/crypto` so any consumer (full bundle, single leaf,
   * custom verifier) can supply it.
   */
  setHardwareAttestationVerifiers(verifiers: AgentTrustDeps["hardwareAttestationVerifiers"]): void {
    this._hardwareAttestationVerifiers = verifiers;
  }

  /**
   * The local motebit's own hardware-attestation claim. Distinct from
   * the per-peer claims that flow through `_hardwareAttestationFetcher`
   * (those are about OTHER motebits) — this is the runtime's
   * self-knowledge of its own attestation surface, threaded into
   * decisions that gate on the local platform's binding strength.
   *
   * Today the only consumer is the SkillSelector's `minimum_score`
   * gate (skills declaring `hardware_attestation: { required: true,
   * minimum_score: X }` won't load if the local score is below X).
   * Future consumers may include sensitivity-aware delegation
   * decisions, governance presets, or per-tier capability gating.
   *
   * Default `null` means "no claim" — the SkillSelector treats this
   * as score 0, so any skill with `required: true` skips. Surfaces
   * with a real attestation channel (desktop sidecar verifying
   * Secure Enclave, mobile via App Attest, server-side TPM) inject
   * the verified claim at boot. Surfaces without (Node CLI, web
   * browser) inject `{ platform: "software" }` as the truthful
   * sentinel — score 0.1, distinguishing "honest no-hardware" from
   * "no claim made".
   */
  private _localHardwareAttestationClaim: import("@motebit/sdk").HardwareAttestationClaim | null =
    null;

  /**
   * Set the local motebit's own hardware-attestation claim. Surfaces
   * call this once at boot after their attestation primitives have
   * minted (or read from disk) the truthful claim about the platform
   * the runtime is running on. Pass `null` to clear.
   *
   * Sibling to `setHardwareAttestationFetcher` (peer claims) and
   * `setHardwareAttestationVerifiers` (peer-claim verifiers); the
   * three together cover the runtime's full HA-aware decision
   * surface.
   */
  setLocalHardwareAttestationClaim(
    claim: import("@motebit/sdk").HardwareAttestationClaim | null,
  ): void {
    this._localHardwareAttestationClaim = claim;
  }

  /**
   * The local motebit's hardware-attestation score in [0, 1] under
   * `HardwareAttestationSemiring`. Returns `0` (semiring zero) when no
   * claim has been set, `0.1` for the truthful `software` sentinel,
   * `0.5` for hardware-but-key-exported, and `1.0` for hardware with
   * a non-exported key — the canonical mapping in
   * `packages/semiring/src/hardware-attestation.ts::scoreAttestation`.
   *
   * Consumers (SkillSelector today, sensitivity-aware delegation
   * tomorrow) call this per-decision rather than caching, so the
   * score reflects the current claim — including the absence case
   * (`null` claim → 0) without surfacing a separate "no claim" branch
   * in the consumer.
   */
  getLocalHardwareAttestationScore(): number {
    return scoreAttestation(this._localHardwareAttestationClaim ?? undefined);
  }

  // ── Sensitivity-aware AI routing ─────────────────────────────────────
  //
  // CLAUDE.md privacy doctrine: "Medical/financial/secret never reach
  // external AI." The runtime's session-sensitivity tier + provider-mode
  // tier are the two inputs to that gate; failing-closed before any
  // network call is what makes the doctrine load-bearing rather than
  // theoretical. See `docs/doctrine/security-boundaries.md` for the
  // policy-gate framing and the audit that exposed the prior gap (CLI
  // hardcoded session_sensitivity = "none", provider-resolver had zero
  // sensitivity references — same shape as the HA score gap that landed
  // 2026-04-30 in commit d7dd9111).

  /**
   * Current session sensitivity tier. Default `none`; surfaces escalate
   * via `setSessionSensitivity` when the user toggles a "medical mode"
   * UI affordance, types `/sensitivity medical`, or otherwise marks the
   * session as carrying high-sensitivity content. Auto-classification
   * (LLM-driven detection of medical/financial/secret signals in user
   * text) is intentionally NOT v1 — explicit elevation is honest about
   * what the runtime knows; auto-classification is a UX decision that
   * deserves its own deliberation pass.
   */
  private _sessionSensitivity: SensitivityLevel = SensitivityLevel.None;

  /**
   * The stamp of a DERIVED artifact being sent right now — a paused
   * approval resumed, a plan executed or resumed (`interior-egress.ts`).
   * Sending such an artifact IS a send at its tier: while it is in flight
   * the effective tier is at least its stamp, so the gate refuses an
   * external provider for medical+ content, and everything the call
   * writes (messages, events, memories) is stamped at that tier rather
   * than laundered down to the session's. Held only through
   * `raiseContentFloor`.
   *
   * A SET of raises, not a stack: runs overlap (two goal runs, a goal run
   * and a plan resume) and finish in any order. The floor is the max over
   * the raises still held, and a release drops only its own raise — a run
   * that finishes first never lowers the floor under one still in flight.
   */
  private readonly _contentRaises = new Set<{ readonly tier: SensitivityLevel }>();

  private get _contentFloor(): SensitivityLevel | null {
    let floor: SensitivityLevel | null = null;
    for (const r of this._contentRaises)
      floor = floor == null ? r.tier : maxSensitivity(floor, r.tier);
    return floor;
  }

  /**
   * Raise the effective tier to at least `tier` until the returned release
   * is called. The release drops this raise only, and is idempotent.
   */
  private raiseContentFloor(tier: SensitivityLevel): () => void {
    const raise = { tier };
    this._contentRaises.add(raise);
    return () => {
      this._contentRaises.delete(raise);
    };
  }

  /**
   * Provider mode the surface used when constructing this runtime's
   * provider. Mapped to a tier (`sovereign` for `on-device`,
   * `external` for `motebit-cloud` / `byok`) at gate time. Default is
   * the unset sentinel `null` which the gate treats as `external` —
   * fail-closed so a surface that forgets to declare its provider mode
   * cannot silently leak high-sensitivity content. Surfaces declare
   * via `setProviderMode` immediately after constructing the provider.
   */
  private _providerMode: ProviderMode | null = null;

  /**
   * Update the session's sensitivity tier. Called by surfaces when the
   * user elevates (e.g., chat slash-command, settings toggle, explicit
   * medical-mode button). The change takes effect on the NEXT AI call
   * — in-flight calls already past the gate continue. Pass a lower
   * tier to de-escalate.
   */
  setSessionSensitivity(level: SensitivityLevel): void {
    this._sessionSensitivity = level;
  }

  getSessionSensitivity(): SensitivityLevel {
    return this._sessionSensitivity;
  }

  /**
   * Declare the runtime's provider mode. Called by the surface after
   * constructing the provider (the surface is the layer that knows
   * what mode it built). Maps `on-device` to the `sovereign` tier
   * (no external network for AI calls) and `motebit-cloud` / `byok`
   * to `external`. Re-call when the surface swaps providers mid-
   * session.
   */
  setProviderMode(mode: ProviderMode | null): void {
    this._providerMode = mode;
  }

  /**
   * receipts-1 — recent signed `ToolInvocationReceipt`s, newest
   * last. Capped at `RECEIPTS_BUFFER_CAP`; older entries fall off
   * the head. Surfaces wire `/receipts`-shaped affordances to read
   * this and render the trail to the user.
   *
   * Returns a readonly snapshot — internal mutations (push/shift)
   * do not affect prior reads. Empty when no receipts have been
   * produced this session yet, OR when no signing key was wired
   * (the runtime fails-closed on unsigned receipts; consumers
   * receive nothing rather than something unsigned).
   *
   * Doctrine: thesis-load-bearing — "agents see, act, remember,
   * and collaborate through signed receipts instead of blind tool
   * calls" (CONSTITUTION § motebit-as-protocol). Receipts have
   * always been produced; this getter is the first surface that
   * makes them visible to the user without external tooling.
   */
  getRecentReceipts(): ReadonlyArray<import("@motebit/crypto").SignableToolInvocationReceipt> {
    return this._recentReceipts;
  }

  /**
   * Recent signed human-consent decisions (`ApprovalDecision`), newest last,
   * capped at `RECEIPTS_BUFFER_CAP`. The "approve" governance band's
   * counterpart to `getRecentReceipts()`: each entry is the approver's signed,
   * offline-verifiable verdict over a gated tool call. Empty when no decisions
   * were rendered this session, or when no signing key was wired (fail-closed —
   * the runtime emits nothing rather than an unsigned decision). Durable
   * cross-restart archival is a deferred, consumer-shaped concern.
   */
  getRecentApprovalDecisions(): ReadonlyArray<import("@motebit/crypto").ApprovalDecision> {
    return this._recentApprovalDecisions;
  }

  /**
   * Recently minted routing-decision transcripts, newest last — the signed
   * record of why each ranked paid hire won
   * (docs/doctrine/routing-decision-transcript.md). Session-scoped and
   * bounded, like `getRecentApprovalDecisions()`: disclosure is
   * dispute-scoped or owner-initiated, never broadcast, and the buffer
   * REVEALS, never authorizes. Durable cross-restart archival is a deferred,
   * consumer-shaped concern.
   */
  getRecentRoutingTranscripts(): ReadonlyArray<RoutingDecisionTranscript> {
    return this._recentRoutingTranscripts;
  }

  /**
   * Per-session pixel-passthrough consent. Composed into the loop's
   * `projectForAi` pixel gate alongside provider mode and effective
   * sensitivity. Default is `denied` — fail-closed for fresh sessions.
   * Surfaces grant via `/vision grant` (web slash command) or the
   * future VisionConsentBand on the slab; revoke via `/vision revoke`.
   *
   * Doctrine: `pixel-consent.ts` § "Pixel governance composes three
   * gates" + `surface-determinism.md` (#90 — consent is a typed
   * affordance, not an AI prompt).
   */
  private _pixelConsent: import("@motebit/sdk").PixelConsentState = "denied";

  /**
   * Most-recent pixel-omission reason emitted by `projectForAi` this
   * conversation. Set via the `onPixelOmissionEmitted` callback the
   * runtime hands to `@motebit/ai-core`'s loop deps. Cleared on
   * conversation reset / new.
   *
   * Used by `getSessionStateSnapshot` to compute the
   * `staleBytesOmissionReason` field — when this is set AND the
   * current gate would no longer fire the same reason (e.g., consent
   * flipped denied → session, or sensitivity dropped from elevated to
   * none), the snapshot carries the prior reason and the
   * PERCEPTION_DOCTRINE clause teaches the AI to re-take rather than
   * re-recommend the affordance for the stale reason.
   *
   * Doctrine: motebit-computer.md §"Typed truth on results." Closes
   * the failure mode where the AI tells the user "type /vision grant"
   * after the user has already granted — witnessed 2026-05-11 in the
   * Google CAPTCHA flow.
   */
  private _lastPixelOmissionReason: import("@motebit/sdk").PixelOmittedReason | null = null;

  setPixelConsent(state: import("@motebit/sdk").PixelConsentState): void {
    this._pixelConsent = state;
  }

  getPixelConsent(): import("@motebit/sdk").PixelConsentState {
    return this._pixelConsent;
  }

  /**
   * Prompt-1 — surface-supplied browser-session info provider. The
   * runtime composes this with its own sensitivity + consent fields
   * to build the `[Session]` block in the system prompt's dynamic
   * suffix. Web's `registerWebComputerTool` calls
   * `setBrowserSessionProvider` after registering the dispatcher;
   * surfaces without a virtual_browser embodiment leave it null and
   * the snapshot reports `browser: { status: "closed" }` (the
   * default — surfaces without computer-use don't reason about
   * browser sessions).
   *
   * The provider is a CALLBACK rather than a state field because
   * browser status changes asynchronously (session opens lazily on
   * first computer call; closes on dispose) and the runtime
   * composes the snapshot at AI-call time, not at registration.
   *
   * Doctrine: `packages/sdk/src/session-state.ts`. Closes the
   * runtime-state-confabulation hallucination class (witnessed
   * 2026-05-08 — AI claimed "browser is already open on Hacker
   * News" after page refresh when the actual session was closed).
   */
  private _browserSessionProvider: (() => import("@motebit/sdk").BrowserSessionInfo) | null = null;

  setBrowserSessionProvider(
    provider: (() => import("@motebit/sdk").BrowserSessionInfo) | null,
  ): void {
    this._browserSessionProvider = provider;
  }

  /**
   * Compose the runtime session-state snapshot. Reads the surface-
   * supplied browser provider (or returns the closed default when
   * unset) and stamps the runtime's own sensitivity + consent. Pure
   * function over current state; no side effects. Called once per
   * AI turn from `sendMessageStreaming` and friends; threaded into
   * `runTurnStreaming` options so the prompt builder can emit
   * `[Session]`.
   */
  async getSessionStateSnapshot(): Promise<import("@motebit/sdk").SessionStateSnapshot> {
    const browser = this._browserSessionProvider?.() ?? { status: "closed" as const };
    const sensitivity = this.getEffectiveSessionSensitivity();
    // Memory self-state — read from the store (not a counter) so the
    // AI grounds claims about its own memory in what's actually held,
    // not in its architecture description. Reads are async; the scan
    // is negligible against the LLM turn this snapshot feeds.
    const memory = await this.memory.getSelfStateSummary(this._sessionStartedAt);
    // Compute staleness — if a prior projection emitted an omission
    // reason, check whether the same gate would still fire under
    // current state. If not, the prior omission is stale and the
    // AI should re-take. Mirrors the gate logic from
    // `@motebit/ai-core::decidePixelGate` (kept structurally
    // identical; if that gate changes shape, this must too — the
    // cross-package symmetry is the load-bearing invariant).
    let staleBytesOmissionReason: import("@motebit/sdk").PixelOmittedReason | undefined;
    if (this._lastPixelOmissionReason !== null) {
      const sovereign = this._providerMode === "on-device";
      const tierElevated = rankSensitivity(sensitivity) > rankSensitivity(SensitivityLevel.None);
      const consentGranted = this._pixelConsent === "session";
      // Reproduce the gate's decision under current state.
      let currentReason: import("@motebit/sdk").PixelOmittedReason | null;
      if (sovereign) {
        currentReason = null; // sovereignty bypass
      } else if (tierElevated) {
        currentReason = "sensitivity_blocked";
      } else if (!consentGranted) {
        currentReason = "consent_required";
      } else {
        currentReason = null;
      }
      // Stale iff the prior reason no longer applies. Specifically:
      // current gate permits, OR a different gate fires now.
      // (A different-gate scenario means the AI should still re-take
      // because the recovery affordance differs.)
      if (currentReason !== this._lastPixelOmissionReason) {
        staleBytesOmissionReason = this._lastPixelOmissionReason;
      }
    }
    // [Now] proprioception (#530): substrate read LIVE from the provider
    // (follows /model switches) and the streaming manager's settled-money
    // ledger — the runtime's mouth downstream of its own state, so "I
    // don't know what model I am" and "I didn't take any action" become
    // unwritable for facts the runtime holds.
    const substrateModel = this.provider?.model ?? null;
    const settled = this.streaming.settledDelegationsList();
    return {
      browser,
      sensitivity,
      pixelConsent: this._pixelConsent,
      memory,
      ...(staleBytesOmissionReason !== undefined ? { staleBytesOmissionReason } : {}),
      ...(substrateModel != null ? { substrate: { model: substrateModel } } : {}),
      ...(settled.length > 0 ? { settledDelegations: settled } : {}),
    };
  }

  /**
   * Feed a typed perception payload to the motebit. Drops created by
   * direct gestures (drag-drop on web/desktop, pinch-throw on spatial,
   * share-sheet on mobile) classify into a `DropPayload` and land here.
   * The runtime stages a slab item for the perception so the user sees
   * it arrive immediately; the per-kind handler decides how to render
   * and what (if anything) to forward to the next AI turn.
   *
   * Per surface-determinism doctrine, surface drag handlers MUST call
   * this method directly — never construct a prompt string and route
   * through `sendMessage` / `sendMessageStreaming`. Drop is a typed
   * input, not a capability invocation. Enforced by the
   * `check-drop-handlers` drift gate.
   *
   * The closed `DropPayloadKind` union is the protocol-layer
   * commitment (see `@motebit/protocol::perception.ts`); per-kind
   * handlers are runtime-extensible via `registerDropHandler`. v1
   * default handlers exist for `url`, `text`, `image`. `file` and
   * `artifact` are allowlisted-deferred — registering a handler is
   * opt-in until v1.1.
   *
   * **Non-slab targets fail closed.** A 2D surface CAN detect
   * `creature` and `ambient` targets via raycast pick at drop time,
   * but the per-target governance UX (creature confirmation modal +
   * chosen mutation semantic; ambient consultable-context store) has
   * not yet shipped. Until it does, payloads with `target: "creature"`
   * or `target: "ambient"` throw `DropTargetGovernanceRequiredError`
   * naming the missing consumer. Same pattern as
   * `SovereignTierRequiredError`: typed input, fail-closed default,
   * clear error pointing at the deferred infrastructure.
   */
  feedPerception(payload: DropPayload): Promise<void> {
    const target = resolveDropTarget(payload);
    if (target !== "slab") {
      // Synchronous throw is wrapped in a rejected Promise so the
      // call signature stays uniformly Promise<void> — surfaces don't
      // branch sync/async on the gate.
      return Promise.reject(new DropTargetGovernanceRequiredError(target));
    }
    return this.dropDispatcher.dispatch(payload);
  }

  /**
   * Replace the default handler for a drop kind. Surfaces or extension
   * packages call this to specialize behavior — for example, a
   * markdown-aware text handler that pre-renders structured tokens, or
   * a PDF handler for `file` drops once v1.1 lands. Replacing a
   * handler does not modify the closed `DropPayloadKind` union; that
   * remains a protocol-layer concern.
   */
  registerDropHandler<K extends DropPayloadKind>(kind: K, handler: DropHandler<K>): void {
    this.dropDispatcher.registerHandler(kind, handler);
  }

  /**
   * Returns true when the configured provider is one whose AI calls
   * never leave the device — currently `on-device` only. `null`
   * (provider mode unset) returns false, fail-closed: a surface that
   * forgets to declare its mode cannot silently bypass the sensitivity
   * gate.
   */
  private providerIsSovereign(): boolean {
    return this._providerMode === "on-device";
  }

  /**
   * The send tier an owner-interior TOOL result is held to — the tier of the
   * request the result enters next. Every interior-reading tool backend
   * (`recallMemoriesForTool`, `searchConversations`, `queryEventsForTool`)
   * filters through `interiorEgressPermits` at this tier, the same rule as the
   * context pack:
   *
   *   - SOVEREIGN (on-device): the session's effective tier. The request stays
   *     on the device, but its reply is stamped at that tier and can ride
   *     history into a later external request — so an on-device turn at
   *     Personal recalls only what Personal permits, and at Secret everything.
   *   - EXTERNAL (or unset — fail-closed): Personal. An external provider only
   *     ever sends at a context-safe tier (medical+ is refused by
   *     `assertSensitivityPermitsAiCall`), so a tier raised mid-turn never
   *     widens what its tools return.
   */
  private interiorToolSendTier(): SensitivityLevel {
    return this.providerIsSovereign()
      ? this.getEffectiveSessionSensitivity()
      : SensitivityLevel.Personal;
  }

  /**
   * The `recall_memories` tool's search backend — the ONE sanctioned path for
   * the agent's explicit memory recall, so the egress boundary lives here and
   * cannot be forgotten per-surface (it was, on all four; that leak is what this
   * method closes). Surfaces wire it as `memorySearchFn` instead of hand-rolling
   * a `memory.recallRelevant` closure.
   *
   * The load-bearing privacy invariant (root CLAUDE.md — "medical/financial/
   * secret never reach external AI") is enforced here by keying the sensitivity
   * ceiling on the provider: an EXTERNAL provider gets only `CONTEXT_SAFE_
   * SENSITIVITY` (< medical), so a stored medical/financial/secret memory is
   * never returned toward it; a SOVEREIGN (on-device) provider recalls every
   * tier, because that content never leaves the device. Fail-closed: an unset
   * provider mode is non-sovereign, so it also gets the filtered set.
   *
   * Embeds, recalls (threading the bi-temporal `asOf` / `includeExpired` modes),
   * and maps to the tool's result shape (`supersededAt` from `valid_until`).
   */
  async recallMemoriesForTool(
    query: string,
    opts: ToolRecallOptions,
    principal: TurnPrincipal,
  ): Promise<ToolRecallResult[]> {
    // #943: a foreign principal's call recalls none of the owner's
    // memories. Whose call it is is a REQUIRED argument (round 9), never
    // runtime-wide state: a call-aware handler passes its call's
    // `call.principal`; a surface's `recall_memories` wiring passes
    // `TurnPrincipal.OWNER`, which is true because that tool is `localOnly`
    // and a foreign turn's registry (`toolsForTurn`) never offers or runs it.
    // So the owner's own recall during a stranger's task is never blanked.
    if (principal.foreign) return [];
    const sendTier = this.interiorToolSendTier();
    // The query is text at the send tier: a remote embed backend receives it
    // only when that tier is context-safe (`embedText`).
    const queryEmbedding = await embedText(query, sendTier);
    const nodes = await this.memory.recallRelevant(queryEmbedding, {
      limit: opts.limit,
      ...(opts.asOf != null ? { asOf: opts.asOf } : {}),
      ...(opts.includeExpired ? { includeExpired: true } : {}),
      // Egress ceiling: only the tiers the interior-egress rule permits at the
      // tool send tier, before anything can enter the next request.
      sensitivityFilter: interiorEgressSensitivities(sendTier),
    });
    return nodes.map((n) => ({
      content: n.content,
      confidence: n.confidence,
      ...(n.valid_until != null ? { supersededAt: n.valid_until } : {}),
    }));
  }

  /**
   * Effective session sensitivity — the max of the explicit
   * `_sessionSensitivity` (set via `setSessionSensitivity`) and the
   * highest tier of any slab item whose `EmbodimentSensitivityRouting`
   * posture bounds the tier from a non-interior source. Two postures
   * contribute:
   *
   *   - `tier-bounded-by-source` — `shared_gaze`, `virtual_browser`,
   *     `peer_viewport`. The user (or a federated peer) supplied the
   *     content; the source's classification is the ceiling. Drops
   *     land here.
   *   - `tier-bounded-by-tool` — `tool_result`. The tool's output
   *     classification is the ceiling. Tool-result items tagged at
   *     the tool-execution boundary land here.
   *
   * `all-tiers` posture (`mind`, `desktop_drive`) is interior /
   * sovereign-by-definition and does NOT contribute — those modes
   * admit any tier without elevating egress.
   *
   * The composition makes the runtime's gate honor the mode
   * contract's posture without requiring callers to manually elevate
   * the session. The thesis claim "medical/financial/secret never
   * reach external AI" now structurally covers session-elevated
   * state, user-fed perception (drops), and tool-fed perception
   * (classified outputs).
   *
   * Doctrine: `motebit-computer.md` §"Mode contract — six declarations
   * per mode" + the closure of the `sensitivity` ALLOWLIST entry in
   * `check-mode-contract-readers` (#76). Both `tier-bounded-by-*`
   * postures are now real runtime readers.
   */
  private getEffectiveSessionSensitivity(): SensitivityLevel {
    return this.computeEffectiveSensitivityContext().effective;
  }

  /**
   * Compute effective sensitivity AND identify the source — the
   * audit-trail companion to `getEffectiveSessionSensitivity`. Used
   * inside `assertSensitivityPermitsAiCall` to populate the
   * `SensitivityGateFired` event's `elevated_by` field with the slab
   * item ID (when elevation came from an item) for forensic
   * correlation. Pure function over current state; no side effects.
   */
  private computeEffectiveSensitivityContext(): {
    effective: SensitivityLevel;
    /** Slab item that contributed the elevated tier; null when session itself is the highest. */
    elevatedByItem: { id: string } | null;
    /** The content floor (`raiseContentFloor`) set the effective tier. */
    elevatedByContent: boolean;
  } {
    let effective = this._sessionSensitivity;
    let elevatedByItem: { id: string } | null = null;
    let elevatedByContent = false;
    const slabState = this.slab.getState();
    for (const item of slabState.items.values()) {
      if (item.sensitivity === undefined) continue;
      const posture = EMBODIMENT_MODE_CONTRACTS[item.mode].sensitivity;
      if (posture !== "tier-bounded-by-source" && posture !== "tier-bounded-by-tool") continue;
      if (rankSensitivity(item.sensitivity) > rankSensitivity(effective)) {
        effective = item.sensitivity;
        elevatedByItem = { id: item.id };
      }
    }
    const contentFloor = this._contentFloor;
    if (contentFloor != null && rankSensitivity(contentFloor) > rankSensitivity(effective)) {
      effective = contentFloor;
      elevatedByItem = null;
      elevatedByContent = true;
    }
    return { effective, elevatedByItem, elevatedByContent };
  }

  /**
   * Sensitivity-aware AI routing gate. Throws
   * `SovereignTierRequiredError` when the **effective** session
   * sensitivity (session × slab items in tier-bounded-by-source
   * modes) is `medical`, `financial`, or `secret` AND the configured
   * provider is not sovereign. Called at every runtime AI-call entry
   * before any network bytes leave; enforced by the
   * `check-sensitivity-routing` drift gate. Default `none`
   * sensitivity makes this a no-op for the common path — only
   * callers that elevated sensitivity OR dropped sensitive content
   * onto the slab hit the gate.
   *
   * **Audit emission (2026-05-07)**: every block also emits a
   * `SensitivityGateFired` event to the EventStore BEFORE throwing,
   * so the four shipped egress closures leave inspectable evidence.
   * STRICTLY metadata — no raw drop / tool / slab content. The
   * payload names: which entry, session vs effective tier, provider
   * mode, elevation source (with slab item ID for forensic
   * correlation), and tool name (for `outbound_tool` entries). See
   * `SensitivityGateFiredPayload` JSDoc and the audit-trail pivot
   * commit for the don't-log-content discipline.
   */
  /**
   * Promoted from `private` to public on 2026-05-07 (the audit-trail
   * pivot). The gate predicate is motebit's named primitive for
   * sensitivity-tier-vs-provider routing — the mechanism every
   * commit in the four-egress-shape arc is built around. Surfaces,
   * tests, and audit tooling that need to invoke the gate without
   * making a full AI call now have a typed entry point. Internal
   * sites (sendMessage, sendMessageStreaming, generateActivation,
   * generateCompletion, the outbound-tool wrap) call this same
   * method — the public promotion adds no new code path, it just
   * names what was already the architectural seam.
   *
   * Returns `SensitivityCleared<MotebitLoopDependencies>` — the
   * branded form of `this.loopDeps` that `runTurn`/`runTurnStreaming`
   * (and the planner) structurally require. This is the only
   * authorized production site for the brand; all other paths to
   * `runTurn` are compile errors. Closes the indirect-call gap that
   * the static `check-sensitivity-routing` gate cannot scan
   * (cross-file: `runtime/streaming.ts`; cross-package:
   * `planner/plan-engine.ts`). The static gate stays for the
   * `provider.generate(...)` direct path; brand promotion for that
   * family is a separate arc.
   *
   * @param entry — which AI-call entry is being checked. Carried into
   *   the `SensitivityGateFired` event payload so audit consumers can
   *   group by entry without parsing free text.
   * @param toolName — present when `entry === "outbound_tool"`. Tool
   *   names are public capability identifiers, not user content; safe
   *   to log.
   * @throws SovereignTierRequiredError when effective sensitivity is
   *   medical/financial/secret AND the configured provider is not
   *   sovereign. Emits a `SensitivityGateFired` event before throwing.
   * @throws Error when `this.loopDeps` is null (runtime not yet wired
   *   to a provider via `setProvider()`).
   */
  assertSensitivityPermitsAiCall(
    entry: SensitivityGateEntry,
    toolName?: string,
  ): SensitivityCleared<MotebitLoopDependencies> {
    const context = this.computeEffectiveSensitivityContext();
    const { effective, elevatedByContent } = context;
    // The doctrine threshold: medical/financial/secret never reach
    // external AI. Expressed via the protocol's rank ordering rather
    // than enum equality so a future tier insertion remains a
    // single-file change at the protocol layer.
    const sensitive = rankSensitivity(effective) >= rankSensitivity(SensitivityLevel.Medical);
    if (sensitive && !this.providerIsSovereign()) {
      const providerMode = this._providerMode ?? "unset";
      // Emit BEFORE throw so the audit trail is durable even when the
      // caller's catch swallows the error or maps it to a different
      // shape downstream.
      this.emitSensitivityGateFired(entry, context, toolName);
      // #943: the gate is shared by every caller and reads no "foreign
      // turn in flight" state (round 9). A foreign CALL's refusal is made
      // content-free on its own path: the turn doors and the turn's
      // outbound-tool calls wrap it in `contentFreeIfForeign`.
      throw new SovereignTierRequiredError(
        this._sessionSensitivity,
        providerMode,
        effective,
        elevatedByContent,
      );
    }
    // Single authorized production site for `SensitivityCleared`. The
    // brand is type-level only — no runtime field added. Throws if the
    // runtime isn't yet wired to a provider; AI-call entries depend on
    // `setProvider()` having been called.
    if (!this.loopDeps) {
      throw new Error("AI not initialized — call setProvider() before AI-call entries");
    }
    return this.loopDeps as SensitivityCleared<MotebitLoopDependencies>;
  }

  /**
   * Append one `SensitivityGateFired` event — STRICTLY metadata (entry, tiers,
   * provider mode, elevation source, tool name), never content. EventStore's
   * appendWithClock is async; fire-and-forget: the audit event is best-effort
   * durable, the refusal fail-closed regardless of whether the write resolves.
   */
  private emitSensitivityGateFired(
    entry: SensitivityGateEntry,
    context: {
      effective: SensitivityLevel;
      elevatedByItem: { id: string } | null;
      elevatedByContent: boolean;
    },
    toolName?: string,
  ): void {
    const { effective, elevatedByItem, elevatedByContent } = context;
    const payload: SensitivityGateFiredPayload = {
      entry,
      session_sensitivity: this._sessionSensitivity,
      effective_sensitivity: effective,
      provider_mode: this._providerMode ?? "unset",
      ...(elevatedByItem !== null
        ? { elevated_by: { via: "slab_item" as const, slab_item_id: elevatedByItem.id } }
        : effective !== this._sessionSensitivity && !elevatedByContent
          ? { elevated_by: { via: "session" as const } }
          : {}),
      ...(toolName !== undefined ? { tool_name: toolName } : {}),
    };
    void this.events.appendWithClock({
      event_id: crypto.randomUUID(),
      motebit_id: this.motebitId,
      timestamp: Date.now(),
      event_type: EventType.SensitivityGateFired,
      // Cast: SensitivityGateFiredPayload is a typed interface; the event
      // log's payload field is `Record<string, unknown>` for wire flexibility.
      payload: payload as unknown as Record<string, unknown>,
      tombstoned: false,
    });
  }

  private get trustDeps(): AgentTrustDeps {
    return this.trustDepsOn(this._relayBinding?.syncUrl ?? null);
  }

  /**
   * Trust deps whose capabilities fetch goes to `relayUrl` — the relay of
   * the call that produced the receipt — or nowhere when null.
   */
  private trustDepsOn(relayUrl: string | null): AgentTrustDeps {
    return {
      capabilitiesRelayUrl: relayUrl,
      motebitId: this.motebitId,
      agentTrustStore: this.agentTrustStore,
      events: this.events,
      agentGraph: this.agentGraph,
      signingKeys: this._signingKeys,
      onCredentialIssued: (vc, subjectMotebitId) =>
        this.credentialManager.persistCredential(vc, subjectMotebitId),
      getRemoteHardwareAttestations: this._hardwareAttestationFetcher,
      hardwareAttestationVerifiers: this._hardwareAttestationVerifiers,
    };
  }

  async bumpTrustFromReceipt(
    receipt: ExecutionReceipt,
    verified: boolean,
    /**
     * The capability the delegated work fulfilled, when the caller knows it —
     * scopes per-capability competence in the first-person routing ledger
     * (docs/doctrine/first-person-worker-routing.md). Absent ⇒ derived from a
     * single-capability `delegated_scope`, else aggregate-only.
     */
    capability?: string,
    /** USD the caller paid for this work (settled); weighs a failure per `paidFailureWeight`. */
    paidUsd?: number,
  ): Promise<void> {
    // Outside any delegation call (a plan step's receipt, a served task's
    // nested receipts, a sovereign exchange): the capabilities fetch goes to
    // the relay bound NOW, and is skipped while none is bound.
    return _bumpTrustFromReceipt(this.trustDeps, receipt, verified, capability, paidUsd);
  }

  /**
   * `bumpTrustFromReceipt` for a receipt produced by a delegation call: the
   * capabilities fetch goes to THAT call's relay (its binding snapshot),
   * never to a relay bound since or one a surface cached.
   */
  private bumpTrustFromReceiptOn(
    relayUrl: string,
    receipt: ExecutionReceipt,
    verified: boolean,
    capability?: string,
    paidUsd?: number,
  ): Promise<void> {
    return _bumpTrustFromReceipt(
      this.trustDepsOn(relayUrl),
      receipt,
      verified,
      capability,
      paidUsd,
    );
  }

  async recordAgentInteraction(
    remoteMotebitId: string,
    publicKey?: string,
    motebitType?: string,
  ): Promise<AgentTrustRecord | null> {
    return _recordAgentInteraction(this.trustDeps, remoteMotebitId, publicKey, motebitType);
  }

  /** Get trust record for a specific remote motebit. */
  async getAgentTrust(remoteMotebitId: string): Promise<AgentTrustRecord | null> {
    if (this.agentTrustStore == null) return null;
    return this.agentTrustStore.getAgentTrust(this.motebitId, remoteMotebitId);
  }

  /**
   * Is this worker blocked in THIS motebit's own trust ledger? Asked for a
   * pinned paid hire: a pin overrides the ranking, never the owner's block.
   * A read failure throws (the payer refuses: `worker_selection_required`).
   */
  private async isWorkerBlockedInLedger(remoteMotebitId: string): Promise<boolean> {
    const record = await this.getAgentTrust(remoteMotebitId);
    return record?.trust_level === AgentTrustLevel.Blocked;
  }

  /**
   * List all known agent trust records for this motebit, projecting the
   * most-recent verified hardware-attestation claim onto each record.
   *
   * The `agent_trust` row carries no hardware-attestation column —
   * caching it would invite drift on revocation or re-attestation. The
   * authoritative source is the latest peer-issued
   * `AgentTrustCredential` carrying `credentialSubject.hardware_attestation`,
   * which `bumpTrustFromReceipt` issues after verifying the worker's
   * self-published claim. See `docs/doctrine/hardware-attestation.md` and
   * `docs/doctrine/self-attesting-system.md` — a routing-input claim
   * MUST be visible to the user, which is what the Agents-panel badge
   * surfaces.
   */
  async listTrustedAgents(): Promise<AgentTrustRecord[]> {
    if (this.agentTrustStore == null) return [];
    const records = await this.agentTrustStore.listAgentTrust(this.motebitId);
    if (records.length === 0) return records;
    const credStore = this.credentialStore;
    const latStore = this.latencyStatsStore;
    return Promise.all(
      records.map(async (record) => {
        let next: AgentTrustRecord = record;
        if (credStore != null) {
          const claim = readLatestHardwareAttestationClaim(credStore, record);
          if (claim != null) next = { ...next, hardware_attestation: claim };
        }
        if (latStore != null) {
          const latency = await readLatencyStats(latStore, this.motebitId, record);
          if (latency != null) next = { ...next, latency_stats: latency };
        }
        return next;
      }),
    );
  }

  /** Update trust level for a remote motebit. */
  async setAgentTrustLevel(remoteMotebitId: string, level: AgentTrustLevel): Promise<void> {
    if (this.agentTrustStore == null) return;
    await this.agentTrustStore.updateTrustLevel(this.motebitId, remoteMotebitId, level);
    this.agentGraph.invalidate();
  }

  /**
   * Set or clear the first-person local nickname (petname) for a known peer.
   * Display-only and local — never on the wire, and not a routing input, so the
   * agent graph is NOT invalidated. No-op when trust isn't tracked or the peer is
   * unknown: you petname agents you've actually met, not arbitrary ids. Pass
   * `undefined` to clear. Doctrine: `agents-as-first-person-trust-graph.md` §3.
   */
  async setAgentPetname(remoteMotebitId: string, petname: string | undefined): Promise<void> {
    if (this.agentTrustStore == null) return;
    const existing = await this.agentTrustStore.getAgentTrust(this.motebitId, remoteMotebitId);
    if (existing == null) return;
    await this.agentTrustStore.setAgentTrust({ ...existing, petname });
  }

  /** Get the agent network graph manager for routing queries. */
  getAgentGraph(): AgentGraphManager {
    return this.agentGraph;
  }

  // ── Sovereign Solana Wallet (motebit/settlement@1.0 §6 default reference impl) ──
  //
  // The runtime exposes the motebit's sovereign wallet as a first-class
  // primitive. The wallet exists by mathematical accident of the Ed25519/
  // Solana curve coincidence — the motebit's identity public key IS a
  // valid Solana address, with no second key, no binding ceremony, and
  // no vendor dependency. See `spec/settlement-v1.md` §3 (foundation
  // law), §6 (default reference implementation), and §7 (sovereign
  // payment receipt format) for the protocol-level semantics.
  //
  // These methods return null when the runtime has no Solana wallet
  // configured (either no signing keys, or no `solana` / `solanaWallet`
  // in RuntimeConfig). Callers can treat absence gracefully: a motebit
  // without a sovereign rail falls back to relay-mediated settlement.

  /**
   * The motebit's sovereign Solana wallet address (base58).
   *
   * The address is `base58(publicKey)` — a pure function of the Ed25519
   * identity public key. It's knowable whenever signing keys are loaded,
   * independent of whether the full Solana rail (RPC-backed balance and
   * send) has been instantiated. Callers that need the deposit
   * destination (Stripe onramp, "Fund sovereign" button, display on the
   * Sovereign panel) get the address even when `config.solana` is
   * unconfigured or RPC init failed — those paths don't need the rail,
   * only the address.
   *
   * Balance queries (`getSolanaBalance`) and transaction signing
   * (`sendUsdc`) still require the rail because they need network access
   * and keypair material.
   *
   * Returns null only when no signing keys are loaded (fresh install, no
   * identity yet, or keystore read failed).
   */
  getSolanaAddress(): string | null {
    if (this._solanaWallet) return this._solanaWallet.address;
    // No-rail fallback: the sovereign address is knowable from the identity key
    // alone (Solana address = base58 of the 32-byte Ed25519 pubkey). Uses the
    // shared chain-agnostic codec so the runtime needs no wallet-solana dep.
    if (this._signingKeys) return base58Encode(this._signingKeys.publicKey);
    return null;
  }

  /**
   * USDC balance in micro-units (6 decimals, matching motebit money).
   *
   * Returns null when no Solana wallet is configured. Queries the
   * configured RPC endpoint; best-effort and may throw RPC errors.
   * Missing associated token accounts return 0, not null.
   */
  async getSolanaBalance(): Promise<bigint | null> {
    if (!this._solanaWallet) return null;
    return this._solanaWallet.getBalance();
  }

  /**
   * Send USDC to a counterparty Solana address via the sovereign rail.
   *
   * Returns the transaction signature and confirmation state. Does NOT
   * produce a trust-bearing receipt by itself — sovereign payment
   * receipts are signed by the PAYEE, not the payer, and require a
   * separate receipt-exchange step. See §7 of the settlement spec.
   *
   * Returns null when no Solana wallet is configured. Throws on
   * insufficient balance, invalid counterparty address, or RPC errors
   * (see @motebit/wallet-solana error types).
   */
  async sendUsdc(toAddress: string, microAmount: bigint): Promise<SovereignSendResult | null> {
    if (!this._solanaWallet) return null;
    return this._solanaWallet.send(toAddress, microAmount);
  }

  /**
   * Whether the sovereign Solana rail is reachable right now (best-
   * effort RPC health probe). Returns null when no wallet is configured.
   */
  async isSolanaAvailable(): Promise<boolean | null> {
    if (!this._solanaWallet) return null;
    return this._solanaWallet.isAvailable();
  }

  // ── Sovereign Receipt Exchange (motebit/settlement@1.0 §7) ─────────
  //
  // The receipt exchange closes the last gap in the single-hop sovereign
  // loop. After the payer sends USDC via `sendUsdc`, it calls
  // `requestSovereignReceipt` to ask the payee for a signed
  // SovereignPaymentReceipt. The runtime verifies the signature, feeds
  // the receipt into `bumpTrustFromReceipt`, and returns the verified
  // receipt to the caller. Zero relay involvement at any step.
  //
  // The transport is pluggable — any adapter implementing
  // `SovereignReceiptExchangeAdapter` works. See
  // `sovereign-receipt-exchange.ts` for the protocol definition and
  // the `InMemoryReceiptExchangeHub` reference used by tests.

  /**
   * Request a signed SovereignPaymentReceipt from a counterparty after
   * paying them via the sovereign rail. The payer constructs the
   * request (including the `tx_hash` returned by `sendUsdc`), calls
   * this method, and receives a verified receipt once the payee signs.
   *
   * On success:
   *   - The response's signature is verified against the embedded
   *     public key via `verifyExecutionReceipt`.
   *   - The verified receipt is fed into `bumpTrustFromReceipt` so the
   *     payer's local trust store reflects the interaction.
   *   - The verified receipt is returned to the caller for further use
   *     (logging, UI display, audit).
   *
   * Throws when:
   *   - No receipt exchange transport is configured
   *   - The payee returns an error response
   *   - The returned receipt's signature fails verification
   *   - The `public_key` field is missing or malformed
   *
   * This method intentionally does NOT verify the underlying onchain
   * payment. An optional verifier adapter can add that check before
   * the trust update; see extension points in settlement-v1.md §11.
   */
  async requestSovereignReceipt(
    payeeMotebitId: string,
    request: Omit<
      import("./sovereign-receipt-exchange.js").SovereignReceiptRequest,
      "payer_motebit_id" | "payer_device_id"
    > & { payer_device_id?: string },
  ): Promise<ExecutionReceipt> {
    if (!this._receiptExchange) {
      throw new Error("Sovereign receipt exchange transport not configured on this runtime.");
    }

    const fullRequest: import("./sovereign-receipt-exchange.js").SovereignReceiptRequest = {
      ...request,
      payer_motebit_id: this.motebitId,
      payer_device_id: request.payer_device_id ?? "runtime-default",
    };

    const response = await this._receiptExchange.request(payeeMotebitId, fullRequest);

    if (response.error) {
      throw new Error(
        `Sovereign receipt exchange failed [${response.error.code}]: ${response.error.message}`,
      );
    }
    if (!response.receipt) {
      throw new Error("Sovereign receipt exchange returned neither a receipt nor an error.");
    }

    // Verify the signature using the embedded public key. No relay
    // lookup, no registry, no third-party trust — the receipt is
    // self-verifiable per settlement-v1.md §3.2.
    const receipt = response.receipt;
    if (!receipt.public_key) {
      throw new Error("Sovereign receipt is missing the payee's public_key field.");
    }
    const pubKeyBytes = hexToBytes(receipt.public_key);
    const valid = await verifyExecutionReceipt(receipt, pubKeyBytes);
    if (!valid) {
      throw new Error("Sovereign receipt signature verification failed — rejecting.");
    }

    // Feed into the trust loop. The payee's motebit_id is the subject
    // of the trust update; the payer (this runtime) is the observer.
    await this.bumpTrustFromReceipt(receipt, true);

    return receipt;
  }

  /**
   * Handle an incoming sovereign receipt request from another motebit.
   * Called by the receipt exchange transport when this runtime is the
   * payee. The runtime verifies the request is addressed to us,
   * constructs a SovereignPaymentReceipt from the request data, signs
   * it with the identity key, and returns it in the response.
   *
   * Returns an `error` response when:
   *   - The runtime has no signing keys (can't sign a receipt)
   *   - The request's `payee_motebit_id` doesn't match us
   *   - The request's `payee_address` doesn't match our Solana wallet
   *     address (when we have one)
   *
   * This method does NOT verify the underlying onchain payment. The
   * caller (transport / verifier adapter) is responsible for any
   * onchain cross-check before invoking this handler.
   */
  private async handleSovereignReceiptRequest(
    request: import("./sovereign-receipt-exchange.js").SovereignReceiptRequest,
  ): Promise<import("./sovereign-receipt-exchange.js").SovereignReceiptResponse> {
    if (!this._signingKeys) {
      return {
        error: {
          code: "unknown",
          message: "No signing keys configured on this runtime",
        },
      };
    }

    if (request.payee_motebit_id !== this.motebitId) {
      return {
        error: {
          code: "address_mismatch",
          message: `Request addressed to ${request.payee_motebit_id}, but this motebit is ${this.motebitId}`,
        },
      };
    }

    // When we have a Solana wallet, cross-check that the payee_address
    // in the request matches our own address. This prevents a confused
    // deputy where someone tricks us into signing for a payment that
    // landed somewhere else.
    const ownAddress = this.getSolanaAddress();
    if (ownAddress && request.payee_address !== ownAddress) {
      return {
        error: {
          code: "address_mismatch",
          message: `Request payee_address ${request.payee_address} does not match our wallet ${ownAddress}`,
        },
      };
    }

    try {
      const receipt = await signSovereignPaymentReceipt(
        {
          payee_motebit_id: this.motebitId,
          payee_device_id: "runtime-default",
          payer_motebit_id: request.payer_motebit_id,
          rail: request.rail,
          tx_hash: request.tx_hash,
          amount_micro: request.amount_micro,
          asset: request.asset,
          service_description: request.service_description,
          prompt_hash: request.prompt_hash,
          result_hash: request.result_hash,
          tools_used: request.tools_used,
          submitted_at: request.submitted_at,
          completed_at: request.completed_at,
        },
        this._signingKeys.privateKey,
        this._signingKeys.publicKey,
      );
      return { receipt };
    } catch (err: unknown) {
      return {
        error: {
          code: "unknown",
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  /** Register or update this agent's service listing. */
  async registerServiceListing(
    listing: Omit<AgentServiceListing, "listing_id" | "updated_at">,
  ): Promise<void> {
    if (this.serviceListingStore == null) return;
    const full: AgentServiceListing = {
      ...listing,
      listing_id: `ls-${crypto.randomUUID()}` as import("@motebit/sdk").ListingId,
      updated_at: Date.now(),
    };
    await this.serviceListingStore.set(full);
  }

  /** Get this agent's service listing. */
  async getServiceListing(): Promise<AgentServiceListing | null> {
    if (this.serviceListingStore == null) return null;
    return this.serviceListingStore.get(this.motebitId);
  }

  /**
   * Bind the runtime's ONE delegation relay (`relay-binding.ts`; design
   * runtime-relay-binding rev 6 §3.1). Replaces the whole binding — every
   * field — and is never refused.
   *
   * `tools: true` registers `delegate_to_agent`, `discover_agents` and
   * `retrieve_task_result` (and lets credentials be submitted);
   * `invokeCapability: true` binds the tap path; a pinned `relayPublicKey`
   * enables paid P2P and the granted-spend path. Every call takes one
   * snapshot of the binding when it starts: a call already running finishes
   * on its snapshot's relay, and every later call uses this one.
   *
   * The generation advances when the relay (by `sameRelay`), the key or a
   * bound path changes — a pending approval decided under the old binding
   * is then refused `relay_changed`. Rebinding the same values keeps the
   * generation (and the registered tools); the token source,
   * acknowledgement, routing and timeout still take the new values.
   */
  bindRelay(binding: RelayBinding): void {
    if (startsNewGeneration(this._relayBinding, binding)) this._relayGeneration++;
    const snapshot = Object.freeze({ ...binding, generation: this._relayGeneration });
    this._relayBinding = snapshot;
    if (binding.tools) {
      this.interactiveDelegation.registerDelegationTools(this.delegationToolConfig());
    } else {
      this.interactiveDelegation.unregister();
    }
    // The plan-step adapter follows the binding: kept (hooks swapped) within
    // a generation, removed and aborted on a new one or without planSteps.
    this._planStepAdapter.onBind(snapshot);
  }

  /**
   * Remove the binding: the relay tools are unregistered, no new call of any
   * delegation kind contacts any relay, and the generation advances (so a
   * pending approval is refused). A call already running finishes on its
   * snapshot. Idempotent.
   */
  unbindRelay(): void {
    if (this._relayBinding != null) {
      this._relayBinding = null;
      this._relayGeneration++;
    }
    this.interactiveDelegation.unregister();
    this._planStepAdapter.onUnbind();
  }

  /**
   * The relay identity an approval decided now is decided under
   * (`relayIdentityOf`): the bound relay's pin key and pinned public key,
   * or null while unbound or when its URL cannot be pinned. Read-only.
   */
  getRelayIdentity(): ApprovalRelayIdentity | null {
    return relayIdentityOf(this._relayBinding);
  }

  /**
   * How the tool registry classifies `name` for a carried approval:
   * `relay_bound` (registered with the registry's relay-bound flag),
   * `local` (registered without it) or `unregistered`. Read-only.
   */
  relayBoundToolStatus(name: string): "relay_bound" | "local" | "unregistered" {
    if (!this.toolRegistry.has(name)) return "unregistered";
    return this.toolRegistry.isRelayBound(name) ? "relay_bound" : "local";
  }

  /**
   * The bound delegation relay and whether a key is pinned for it, or null
   * while unbound. Read-only.
   */
  getDelegationRelay(): { url: string; pinned: boolean } | null {
    const binding = this._relayBinding;
    return binding == null
      ? null
      : { url: binding.syncUrl, pinned: binding.relayPublicKey != null };
  }

  /**
   * What the relay tools are registered with — nothing relay-shaped (that is
   * read per call from the binding).
   */
  private delegationToolConfig(): InteractiveDelegationConfig {
    // Bind the sovereign rail's atomic-payment builder (when a wallet is
    // configured) so a paid cross-agent `delegate_to_agent` call can settle
    // peer-to-peer — the binding's pinned `relayPublicKey` and this together
    // enable the P2P path.
    //
    // The raw wallet method NEVER passes through: it is bound only via the
    // metering wrapper, which enforces the standing grant's signed ceiling
    // at the last point before broadcast (late-bound metering; gate
    // `check-ceiling-from-grant`). Human-approved turns carry no grant and
    // pass unmetered — the human is that path's authorizer.
    const rawBuildP2pPayment = this._solanaWallet?.buildP2pPayment?.bind(this._solanaWallet);
    const buildP2pPayment = rawBuildP2pPayment
      ? wrapP2pPaymentWithMeter(
          rawBuildP2pPayment,
          () => this._activeTurnGrant,
          this.moneyMeter,
          // A rail that refuses every spend is refused BEFORE the meter
          // commits anything against the grant's ceiling.
          () => railSpendRefusedOf(this._solanaWallet),
        )
      : undefined;
    // The same rail's read-only recovery lookup (#885): a builder that
    // throws is not proof nothing moved. Read-only, so it needs no meter.
    const confirmP2pPayment = buildP2pPayment
      ? p2pPaymentConfirmerOf(this._solanaWallet)
      : undefined;
    return {
      ...(buildP2pPayment ? { buildP2pPayment } : {}),
      ...(confirmP2pPayment ? { confirmP2pPayment } : {}),
      getActiveGrantId: () => this._activeTurnGrant?.grant_id ?? null,
      paidIntentLedger: this._paidIntentLedger,
      // D1: the AI loop's hire is chosen by the owner's own selector (no
      // signed seed in a loop turn: pure first-person exploit).
      workerSelectionFor: (capability: string) => this.workerSelection({ capability }),
      retrieveTaskResult: (taskId, binding) => this.retrieveFrom(binding, taskId),
    };
  }

  /**
   * Execute ONE tool directly — no AI loop — behind the SAME policy gate the
   * loop composes. The deterministic worker path (`motebit serve --direct`,
   * and the relay task dispatch that reaches it) used to call the registry
   * raw, so an R4_MONEY tool reached through `motebit_task` moved money with
   * no gate while the same tool called over MCP said "owner approval
   * required" (M2). Here:
   *
   *   - the decision is `policy.validate` over a fresh turn context (audited);
   *   - standing authority enters ONLY as signed artifacts verified by the
   *     sole producer `verifyGrantForTurn`; a failed verification is a
   *     grantless call, never authority — so R4 stays behind approval;
   *   - there is no human on this path, so `requiresApproval` REFUSES (never
   *     waits) — a verified in-scope grant clears R4 at the gate's step 8c;
   *   - a granted call serializes under `_isProcessing` and binds the grant to
   *     the rail seam (`_activeTurnGrant`) only for its own execution, so the
   *     blast-radius meter bounds the spend exactly as on the loop path;
   *   - a FOREIGN call (another party's task) executes as a foreign principal
   *     and presents a grant only as its transport-verified caller: the grant
   *     clears R4 only when its delegate IS that caller (id + key), so the
   *     owner's grant never authorizes a stranger and a caller with no
   *     verified identity is authorized by no grant.
   *
   * Doctrine: docs/doctrine/memory-never-confers-authority.md. Gate:
   * check-money-authority (no raw registry execute outside the gated paths).
   */
  async executeToolGated(
    name: string,
    args: Record<string, unknown>,
    options: {
      /**
       * Whose call this is — decided by the TRANSPORT, never by task content.
       * A task from another party (serve --direct: MCP `motebit_task`, relay
       * dispatch) is `foreign`, carrying the caller identity the transport
       * verified, or `null` when it verified none (relay dispatch, a shared
       * bearer). Required: there is no default principal on this path.
       */
      caller:
        { principal: "owner" } | { principal: "foreign"; identity: GrantPresenterIdentity | null };
      delegation?: {
        token: import("@motebit/protocol").DelegationToken;
        grant: import("@motebit/protocol").StandingDelegation;
        revocations?: readonly import("@motebit/protocol").DelegationRevocation[];
      };
    },
  ): Promise<ToolResult> {
    const toolDef = this.toolRegistry.list().find((t) => t.name === name);
    if (!toolDef) return { ok: false, error: `Tool "${name}" is not available` };

    const foreign = options.caller.principal === "foreign";
    if (foreign && toolDef.localOnly === true) {
      return { ok: false, error: foreignLocalOnlyRefusal(name) };
    }

    // The presenter is WHO the transport says is calling. A foreign caller
    // presents only as itself, and only with a verified key — so the owner's
    // grant (delegate = this motebit) never authorizes another principal, and
    // a caller with no verified identity can be authorized by no grant.
    const presenter: GrantPresenterIdentity | null =
      options.caller.principal === "owner"
        ? this.selfGrantPresenter()
        : options.caller.identity?.publicKeyHex != null
          ? options.caller.identity
          : null;
    const presentedGrant =
      options.delegation != null && presenter != null
        ? await verifyGrantForTurn(
            options.delegation.token,
            options.delegation.grant,
            options.delegation.revocations ?? [],
            { presenter, delegator: this.selfGrantPresenter() },
          )
        : null;
    const turnCtx = this.policy.createTurnContext();
    const decision = this.policy.validate(
      toolDef,
      args,
      presentedGrant != null
        ? {
            ...turnCtx,
            verifiedGrant: presentedGrant,
            delegationScope: options.delegation?.grant.scope,
          }
        : turnCtx,
      // A foreign call has no approval channel (#880): what would pause is denied.
      foreign ? { noApprovalChannel: true } : undefined,
    );
    if (!decision.allowed || decision.requiresApproval) {
      // #970: a foreign caller's refusal is content-free — the reason names
      // the owner's governance configuration (operator mode, the allowed
      // domains, the denylist) and lands in the caller's signed receipt. The
      // gate's audit row keeps it. The binding note below is about the
      // caller's OWN presented grant, never the owner's config.
      const why = foreign
        ? FOREIGN_REFUSAL_MESSAGE
        : !decision.allowed
          ? `Policy denied: ${decision.reason ?? "denied by policy"}`
          : `Governance: tool "${name}" requires approval from the motebit owner — a direct (no-loop) execution carries no approval channel.`;
      const binding =
        foreign && options.delegation != null && presentedGrant == null
          ? presenter == null
            ? " This task's caller is a foreign principal with no verified identity on its transport, so no standing grant can authorize it."
            : !grantDelegateIs(options.delegation.grant, presenter)
              ? ` This task's caller (${presenter.motebitId}) is a foreign principal and the presented grant's delegate is not that caller — a grant authorizes only its delegate; the owner's grant never authorizes another principal's call.`
              : ""
          : "";
      return { ok: false, error: why + binding };
    }

    // CALL ENTRY: the principal is decided here, once, from the transport's
    // `caller` option — never from args — and threaded on the call.
    const principal = TurnPrincipal.of(options.caller.principal === "foreign");
    // The outbound-sensitivity refusal (A0), BEFORE the meter and the money
    // capability: a refused R4 outbound call spends no ceiling and no nonce.
    // The same hook the registry runs; recorded DENIED in the ledger. Nothing
    // is charged before the money guard (F3): phase 1 below only prepares,
    // and the registry's guard commits the ticket after every refuser has run
    // — so a tier that rises during the prepare's await is refused by the
    // registry hook with the authority still unspent (criterion 5).
    const refusedOutbound = this.outboundToolRefusal(toolDef, {
      destination: OWNER_ACT,
      principal,
    });
    if (refusedOutbound != null) {
      this.policy.recordResult(turnCtx, decision, name, args, "denied", 0);
      return refusedOutbound;
    }
    const money = this.policy.classify(toolDef).risk >= RiskLevel.R4_MONEY;
    // A money call cleared the gate only under the grant verified above
    // (step 8c); anything else is refused here, never executed unminted.
    // Defense in depth: the gate's R4 block already refuses a grantless money
    // call, and the registry would refuse it without a capability — this
    // line keeps the refusal on the gated path if the gate ever regresses
    // (m2-grant-provenance.test.ts simulates exactly that).
    if (money && presentedGrant == null) {
      return { ok: false, error: `Governance: tool "${name}" requires a verified standing grant.` };
    }
    let call: ToolCall = { destination: OWNER_ACT, principal };
    const startedAt = Date.now();
    let result: ToolResult;
    if (presentedGrant != null) {
      if (this._isProcessing) {
        return { ok: false, error: "Busy: a granted execution must not share a turn" };
      }
      this._isProcessing = true;
      this._activeTurnGrant = presentedGrant;
      try {
        if (money) {
          // The R4 AND, exactly as the loop composes it: verified grant +
          // gate (above) + the blast-radius meter for THIS call before it
          // runs (a late-binding tool is metered at its rail seam instead,
          // under `_activeTurnGrant`). Only then is the capability minted —
          // bound to this name and these args, consumed by the registry.
          //
          // Nothing is COMMITTED here: phase 1 (`moneyPrepare`) checks and
          // dry-runs, and the registry's money guard commits the ticket as
          // the last step before the handler — so a refuser that fires in
          // between (a tier rise during this await, an unregister, a
          // definition swap) refuses a call whose authority is unspent
          // (criterion 5). The capability is bound to the DECIDED snapshot
          // (`toolDef`, taken before every await here), this turn and grant.
          const scope = {
            turn: this._turnReceiptKey,
            grant: { grant_id: presentedGrant.grant_id, nonce: presentedGrant.token_issued_at },
          };
          const decided = this.decidedDefinition(toolDef);
          if (!decided.late) {
            const prepared = await this.moneyPrepare(presentedGrant, name, args);
            if (!prepared.allowed) {
              // A meter refusal: recorded DENIED (the call never ran).
              this.policy.recordResult(
                turnCtx,
                decision,
                name,
                args,
                "denied",
                0,
                `money_meter_denied:${prepared.denial}`,
              );
              return moneyAdmissionRefusal(
                prepared.denial,
                name,
                `Money action denied by grant blast-radius meter: ${prepared.denial}`,
              );
            }
            call = {
              ...call,
              moneyCapability: this.#mintMoney.mintMetered(
                name,
                args,
                scope,
                decided,
                prepared.ticket,
              ),
            };
          } else {
            call = {
              ...call,
              moneyCapability: this.#mintMoney.mintLate(name, args, scope, decided),
            };
          }
        }
        result = await this.toolRegistry.execute(name, args, call);
      } catch (err) {
        result = { ok: false, error: err instanceof Error ? err.message : String(err) };
      } finally {
        this._activeTurnGrant = null;
        this._isProcessing = false;
      }
    } else {
      try {
        result = await this.toolRegistry.execute(name, args, call);
      } catch (err) {
        result = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }
    this.policy.recordResult(
      turnCtx,
      decision,
      name,
      args,
      isOutboundSensitivityRefusal(result) || isMoneyAdmissionRefusal(result)
        ? "denied"
        : result.ok,
      Date.now() - startedAt,
      moneyAdmissionLedgerReason(result),
    );
    return result;
  }

  /**
   * Verify a turn's presented grant as its presenter: this motebit on an
   * owner turn, the transport-verified caller on a foreign one (none ⇒ null).
   */
  private async verifyPresentedForTurn(
    delegation: {
      token: import("@motebit/protocol").DelegationToken;
      grant: import("@motebit/protocol").StandingDelegation;
      revocations?: readonly import("@motebit/protocol").DelegationRevocation[];
      presenter?: GrantPresenterIdentity;
    },
    principal: TurnPrincipal,
  ): Promise<import("./grant-verifier.js").VerifiedGrant | null> {
    const presenter = !principal.foreign
      ? this.selfGrantPresenter()
      : delegation.presenter?.publicKeyHex != null
        ? delegation.presenter
        : null;
    if (presenter == null) return null;
    return verifyGrantForTurn(delegation.token, delegation.grant, delegation.revocations ?? [], {
      presenter,
      delegator: this.selfGrantPresenter(),
    });
  }

  /**
   * This runtime as the presenter of a grant on an OWNER path: its own
   * motebit_id and, while the signing keys are held, its public key. A grant
   * verifies here only when it was issued TO this motebit.
   */
  private selfGrantPresenter(): GrantPresenterIdentity {
    const publicKeyHex = this._signingKeysErased ? null : this.#identityPublicKeyHex;
    return {
      motebitId: this.motebitId,
      ...(publicKeyHex != null ? { publicKeyHex } : {}),
    };
  }

  /**
   * Execute a paid sub-delegation autonomously under a signed standing grant —
   * the DETERMINISTIC (human-absent) money path that a first-party spending
   * molecule (the Clerk archetype) drives. Unlike the AI loop (whose R4 spend
   * is authorized by a live human approval or a grant-carrying turn) and
   * `invokeCapability` (a user tap IS the human authorizer, so it uses the RAW
   * builder), this path has no human — so it re-composes the FULL R4 AND the
   * loop enforces, fail-CLOSED:
   *
   *   1. serialize under `_isProcessing` — the rail seam trusts `_activeTurnGrant`
   *      only because turns are single-by-construction;
   *   2. verify the grant via the SOLE producer `verifyGrantForTurn` — a null
   *      result (absent / expired / revoked / malformed) REFUSES, no broadcast
   *      (the exact inverse of the loop's fail-OPEN-to-no-grant, safe there only
   *      because a live human backstops that path);
   *   3. re-run the policy gate's scope check (`this.policy.validate` with the
   *      grant's SIGNED scope) — the meter enforces the ceiling but never scope;
   *   4. route the broadcast through the meter-wrapped builder
   *      (`wrapP2pPaymentWithMeter`), NEVER the raw wallet method.
   *
   * `dryRun` exercises 1–3 and the blast-radius meter (over-ceiling / replay
   * refuse with the `BlastRadiusDenial` code) against a THROWAWAY in-memory
   * store, then stops before any broadcast or submit — so a fake spend cannot
   * poison the live lifetime ceiling and no funds move (no wallet required).
   * Refusals carry only the denial CODE; the `spend_overage_micro` residual is
   * owner-facing and never relayed. Adds zero new authority surface; locked by
   * the `check-money-authority` deterministic-path assertion.
   */
  async executeGrantedDelegation(params: {
    capability: string;
    prompt: string;
    delegation: {
      token: import("@motebit/protocol").DelegationToken;
      grant: import("@motebit/protocol").StandingDelegation;
      revocations?: readonly import("@motebit/protocol").DelegationRevocation[];
    };
    dryRun?: boolean;
    /**
     * Pin the sub-worker instead of letting discovery pick by capability. A
     * delegating molecule that already knows its atom's `motebit_id` (e.g. the
     * Researcher's `MOTEBIT_WEB_SEARCH_TARGET_ID`) pins it here. Narrows
     * discovery only — the grant / scope / meter checks are unchanged, so this
     * adds no authority surface; an ineligible pinned worker fails closed
     * (`worker_not_payable`).
     */
    targetWorkerId?: string;
    /**
     * Hard per-call ceiling, integer micro-units, over the RESOLVED total
     * outflow (worker net + every fee leg). Enforced by the runtime after
     * pricing and BEFORE the payment is signed or broadcast — a resolution
     * above it refuses `budget_exceeded` with no money moved (fail-closed),
     * on the dry-run and the live path alike. Narrows only: it can refuse a
     * spend the grant would allow, never allow one the grant's meter refuses.
     * A non-integer or negative value refuses (never "no ceiling"). Absent ⇒
     * no per-call ceiling (the grant's lifetime meter still applies).
     */
    maxTotalMicro?: number;
  }): Promise<GrantedDelegationResult> {
    const maxTotalMicro = params.maxTotalMicro;
    if (maxTotalMicro != null && !(Number.isSafeInteger(maxTotalMicro) && maxTotalMicro >= 0)) {
      return { ok: false, code: "budget_exceeded" };
    }
    // The spend's ONE snapshot of the binding. A granted spend needs a pinned
    // key — the P2P treasury derives from it — so a binding without one (or
    // no binding) fails closed, and never falls back to an earlier relay's.
    const binding = this._relayBinding;
    if (binding == null || binding.relayPublicKey == null) {
      return { ok: false, code: "sync_not_enabled" };
    }
    const coords = {
      syncUrl: binding.syncUrl,
      authToken: binding.authToken,
      relayPublicKeyHex: binding.relayPublicKey,
    };
    const delegateToolDef = this.toolRegistry.get("delegate_to_agent");
    if (delegateToolDef == null) return { ok: false, code: "sync_not_enabled" };

    if (this._isProcessing) throw new Error("Already processing a message");
    this._isProcessing = true;
    try {
      // 2. Verify — the sole producer of a verified grant. Null ⇒ fail CLOSED.
      const presentedGrant = await verifyGrantForTurn(
        params.delegation.token,
        params.delegation.grant,
        params.delegation.revocations ?? [],
        { presenter: this.selfGrantPresenter(), delegator: this.selfGrantPresenter() },
      );
      if (presentedGrant == null) return { ok: false, code: "requires_verified_grant" };

      // 3. Scope — reuse the shipped gate's scope fence (step 2) against the
      //    grant's SIGNED scope; the meter never checks scope, only the ceiling.
      //    Gate on `allowed` only (denylist + scope + denyAbove hard ceiling):
      //    `requiresApproval` is the LOOP's human-in-the-loop signal, and this
      //    is the deterministic path where the grant replaces the human and the
      //    meter — not an approval — enforces the bound. A verified in-scope R4
      //    grant clears step 8c so `allowed` is true; out-of-scope trips step 2.
      const decision = this.policy.validate(
        delegateToolDef,
        { prompt: params.prompt, required_capabilities: [params.capability] },
        {
          ...this.policy.createTurnContext(),
          verifiedGrant: presentedGrant,
          delegationScope: params.delegation.grant.scope,
        },
      );
      if (!decision.allowed) return { ok: false, code: "missing_scope" };

      // Standing authority for the metered rail seam — set only AFTER scope
      // clears; cleared in finally so it never outlives this call.
      this._activeTurnGrant = presentedGrant;

      // Cold-start opt-in — resolved fresh (a function reflects a live toggle).
      // Threaded to BOTH the dry-run pre-flight and the live broadcast, else a
      // no-history worker fail-closes p2p_ineligible before anything settles.
      const ack = acknowledgementOf(binding);

      // First-person worker ranking (docs/doctrine/first-person-worker-routing.md
      // + exploration-as-market-vitality.md). For an UNPINNED delegation, rank the
      // capability-admissible candidates by THIS molecule's own trust ledger —
      // accumulated pairwise trust + completed-task reliability — and hire the
      // best, instead of the relay's arbitrary discovery order. A pinned
      // delegation keeps its deterministic override (selector left undefined).
      // Threaded to BOTH the dry-run and live paths so the metered pre-flight
      // prices the same worker the live broadcast pays.
      //
      // Exploration (the newcomer on-ramp): the ranking is a Thompson draw over
      // each worker's Beta posterior, so a newcomer occasionally earns a first
      // shot instead of being frozen out by an incumbent. The draw is seeded from
      // the tick token's Ed25519 SIGNATURE — unique per turn and a recorded,
      // signed artifact — so the choice is reproducible offline from the token,
      // never a hidden `Math.random`. Strength scales DOWN with the hop's stakes:
      // explore freely on micro-priced hops, pure-exploit on dollar-scale ones.
      const exploreSeed = params.delegation.token.signature;
      // The transcript minted for THIS call's ranked selection — threaded onto
      // the result so a molecule can self-attest it into its own receipt
      // (Inc 4 egress; the sub_settlements shape). The basis is frozen at
      // selection; the transcript is minted only when the payment is
      // committed (the builder returned, or the chain could not rule out that
      // it landed) — or, for the dry run, when the quote succeeds (D6).
      let mintedTranscript: RoutingDecisionTranscript | null = null;
      const selection =
        params.targetWorkerId != null
          ? undefined
          : this.workerSelection({ capability: params.capability, exploreSeed });
      const selectWorker: WorkerSelector | undefined = selection?.selectWorker;
      const mintCommitted = async (): Promise<void> => {
        const transcript = await selection?.onPaymentCommitted();
        // Thread the minted transcript onto THIS call's result (egress; the
        // recent-transcripts buffer alone is not egress).
        if (transcript != null) mintedTranscript = transcript;
      };
      // A pin overrides the ranking, never the owner's block.
      const isWorkerBlocked = (workerId: string): Promise<boolean> =>
        this.isWorkerBlockedInLedger(workerId);

      // 4a. DRY-RUN: resolve + meter against a THROWAWAY store, then stop
      //     before any broadcast/submit. No wallet needed — nothing broadcasts.
      //     The per-call ceiling is passed INTO the resolver: it is compared at
      //     every priced exit, before the price binds, exactly as on the live
      //     path (one placement, so the quote and the pay cannot drift).
      if (params.dryRun === true) {
        const resolved = await resolveP2pPaymentRequest({
          motebitId: this.motebitId,
          syncUrl: coords.syncUrl,
          authToken: coords.authToken,
          capability: params.capability,
          relayPublicKeyHex: coords.relayPublicKeyHex,
          ...(params.targetWorkerId != null ? { targetWorkerId: params.targetWorkerId } : {}),
          ...(selectWorker != null ? { selectWorker } : {}),
          isWorkerBlocked,
          ...(ack === true ? { acknowledgeNoHistoryRisk: true } : {}),
          ...(maxTotalMicro != null ? { maxTotalMicro } : {}),
          logger: this._logger,
        });
        if (!resolved.ok) return { ok: false, code: resolved.error.code };
        const req = resolved.paymentRequest;
        const totalOutflowMicro =
          req.amountMicro + req.feeAmountMicro + (req.executorFeeAmountMicro ?? 0);
        const dryMeter = createMoneyMeter(new InMemoryGrantSpendStore());
        const verdict = await dryMeter(presentedGrant, "p2p_payment", {
          amount_micro: totalOutflowMicro,
          counterparty: resolved.workerAddress,
        });
        if (!verdict.allowed) return { ok: false, code: verdict.denial ?? "money_meter_denied" };
        // The quote keeps its transcript (D6): the caller that pays after
        // quoting pins the live call, and this is that hire's decision.
        await mintCommitted();
        // Re-read through a holder: TS narrows the closure-assigned `let` to null.
        const quoteTranscript = mintedTranscript as RoutingDecisionTranscript | null;
        return {
          ok: true,
          dryRun: true,
          settlement: {
            mode: "p2p",
            paidMicro: req.amountMicro,
            feeMicro: req.feeAmountMicro + (req.executorFeeAmountMicro ?? 0),
          },
          workerMotebitId: resolved.workerMotebitId,
          ...(quoteTranscript != null ? { routingTranscript: quoteTranscript } : {}),
        };
      }

      // 4b. LIVE: broadcast through the meter-wrapped builder (never the raw
      //     wallet method — that would bypass the ceiling and trip
      //     check-ceiling-from-grant), then submit through the shared spine.
      //
      //     A rail that refuses every spend for its mint ends the live branch
      //     HERE — before discovery, before the meter (which commits spend to
      //     the grant store and never refunds) and before the paid-intent
      //     ledger. The dry run above is untouched: it never broadcasts.
      if (railSpendRefusedOf(this._solanaWallet)) {
        return { ok: false, code: "rail_spend_refused" };
      }
      const rawBuild = this._solanaWallet?.buildP2pPayment?.bind(this._solanaWallet);
      if (rawBuild == null) return { ok: false, code: "no_sovereign_rail" };
      const buildP2pPayment = wrapP2pPaymentWithMeter(
        rawBuild,
        () => this._activeTurnGrant,
        this.moneyMeter,
        () => railSpendRefusedOf(this._solanaWallet),
      );
      // #885: read-only "did it land anyway?" — needs no meter (never pays).
      const confirmP2pPayment = p2pPaymentConfirmerOf(this._solanaWallet);
      const result = await resolveAndSubmitP2pDelegation({
        motebitId: this.motebitId,
        syncUrl: coords.syncUrl,
        authToken: coords.authToken,
        relayPublicKeyHex: coords.relayPublicKeyHex,
        prompt: params.prompt,
        capability: params.capability,
        buildP2pPayment,
        ...(confirmP2pPayment != null ? { confirmP2pPayment } : {}),
        grantId: presentedGrant.grant_id,
        invocationOrigin: "agent-to-agent",
        ...(params.targetWorkerId != null ? { targetWorkerId: params.targetWorkerId } : {}),
        ...(selectWorker != null ? { selectWorker } : {}),
        isWorkerBlocked,
        // The hire's transcript is minted after the send, only when the
        // payment is committed; the result awaits it.
        onPaymentCommitted: mintCommitted,
        ...(ack === true ? { acknowledgeNoHistoryRisk: true } : {}),
        // Checked inside the resolver on the resolved total, BEFORE the price
        // binds and before the meter-wrapped builder signs.
        ...(maxTotalMicro != null ? { maxTotalMicro } : {}),
        paidIntentLedger: this._paidIntentLedger,
        logger: this._logger,
      });
      if (!result.ok) {
        // Refusal honesty: a meter denial surfaces its BlastRadius CODE only
        // (never the overage); any other failure surfaces its closed code.
        const code =
          result.error.code === "money_meter_denied"
            ? (result.error.denial ?? "money_meter_denied")
            : result.error.code;
        // Operator-side observability: the CALLER gets a bare code (refusal
        // honesty), but the operator needs the message to debug a failed hop.
        // A meter denial still redacts its message (overage never leaks).
        this._logger.warn("delegation.paid_failed", {
          code,
          capability: params.capability,
          ...(result.error.code !== "money_meter_denied" && "message" in result.error
            ? { message: result.error.message }
            : {}),
          // The money fact must survive into the log: a paid-but-undelivered
          // hire is categorically different from never-hired (#436 finding 1).
          ...(result.error.settledPayment != null
            ? {
                settled_tx: result.error.settledPayment.txHash,
                settled_task: result.error.settledPayment.taskId,
                settled_paid_micro: result.error.settledPayment.paidMicro,
              }
            : {}),
        });
        // ...and into the RESULT: without this, the human-absent caller reads
        // a bare failure code, concludes never-hired, and re-delegates — the
        // #433 double-pay, unprotected by any human prompt. The paid-intent
        // interlock refuses the re-broadcast; this field makes the refusal
        // legible and the money fact actionable (re-fetch, never re-hire).
        return {
          ok: false,
          code,
          ...(result.error.settledPayment != null
            ? { settledPayment: result.error.settledPayment }
            : {}),
          // #885: every money fact the failure carries reaches the
          // human-absent caller — an unconfirmed payment, another payment
          // the wallet sent, a record that could not be written.
          ...(result.error.unconfirmedPayment != null
            ? { unconfirmedPayment: result.error.unconfirmedPayment }
            : {}),
          ...(result.error.extraPayments != null
            ? { extraPayments: result.error.extraPayments }
            : {}),
          ...(result.error.ledgerWriteFailed === true ? { ledgerWriteFailed: true as const } : {}),
          ...(result.error.notice != null ? { notice: result.error.notice } : {}),
        };
      }
      // Accumulate first-person trust in the worker we just hired — the write
      // side of first-person routing, without which the selector above reads a
      // ledger nothing ever fills (every hire would see the cold-start floor).
      // The worker is our DIRECT counterparty (we chose, paid, and got its
      // receipt), so this is a legitimate first-person edge, never a laundered
      // sub-sub-worker (docs/doctrine/agents-as-first-person-trust-graph.md).
      // Scope the competence to `params.capability` so a worker's skill at one
      // capability doesn't inflate its estimate at another. Verify against the
      // receipt's OWN embedded public key first — the same self-verifiable
      // discipline as the sovereign-receipt path; an unverifiable receipt earns
      // no trust credit. Best-effort: a bump failure never fails the delegation.
      try {
        const workerReceipt = result.receipt;
        if (workerReceipt.public_key != null && workerReceipt.public_key !== "") {
          const valid = await verifyExecutionReceipt(
            workerReceipt,
            hexToBytes(workerReceipt.public_key),
          );
          // What THIS delegator paid (micro-units → USD) rides along so a failed
          // paid hire weighs more than a free one in its own ledger — the
          // trust-graph recourse of docs/doctrine/paid-failure-recourse.md.
          const paidMicro = result.settlement?.paidMicro;
          const paidUsd =
            typeof paidMicro === "number" && paidMicro > 0 ? paidMicro / 1_000_000 : undefined;
          if (valid) {
            await this.bumpTrustFromReceiptOn(
              coords.syncUrl,
              workerReceipt,
              true,
              params.capability,
              paidUsd,
            );
          }
        }
      } catch (err) {
        this._logger.warn("routing.trust_bump_skipped", {
          reason: err instanceof Error ? err.message : String(err),
        });
      }

      return {
        ok: true,
        dryRun: false,
        receipt: result.receipt,
        ...(result.settlement ? { settlement: result.settlement } : {}),
        ...(mintedTranscript != null ? { routingTranscript: mintedTranscript } : {}),
      };
    } finally {
      // Standing authority dies with the call — never leaks to a later turn.
      this._activeTurnGrant = null;
      this._isProcessing = false;
    }
  }

  /**
   * Drain the OWNER's record of delegation receipts — hires made outside any
   * task's turn (owner turns, user taps, owner MCP calls). Never read by
   * `handleAgentTask` (#943): a task's receipt gets only its own turn's hires.
   */
  getAndResetInteractiveDelegationReceipts(): ExecutionReceipt[] {
    return this.interactiveDelegation.getAndResetReceipts();
  }

  /**
   * Retrieve a delegated task's result by id (#874) — ONE authenticated
   * `task:query` read. Free and read-only: never submits, never pays,
   * never retries. The recovery path for a paid delegation whose result
   * did not arrive: before it existed, a restarted agent's only route to
   * "get my paid result" was hiring (and paying) again.
   *
   * On `delivered`, a matching paid-unretrieved entry is resolved — the
   * interlock stops refusing that worker+capability because the work is
   * no longer outstanding. `acknowledge: false` reads without resolving
   * (a remote caller that sees only a status, never the result text).
   * `taskOwnerId` names the motebit the relay filed the task under when
   * it is not this one (`motebit delegate`'s relay-mode path).
   */
  async retrieveDelegationResult(
    taskId: string,
    options?: { taskOwnerId?: string; acknowledge?: boolean; signal?: AbortSignal },
  ): Promise<TaskRetrieval> {
    // The retrieval's ONE snapshot of the binding.
    const binding = this._relayBinding;
    if (binding == null) return { status: "not_connected", taskId };
    return this.retrieveFrom(binding, taskId, options);
  }

  /**
   * One retrieval on `binding` (the caller's snapshot). Today's local
   * answers come first (a payment with no relay task is `not_admitted`).
   * Then a record this device holds that names ANOTHER relay is answered
   * `bound_elsewhere` with that relay — nothing is sent, since the bound
   * relay never held that task. A record with no relay (written before
   * records named one) and an id with no record are read from `binding`.
   */
  private async retrieveFrom(
    binding: RelayBindingSnapshot,
    taskId: string,
    options?: { taskOwnerId?: string; acknowledge?: boolean; signal?: AbortSignal },
  ): Promise<TaskRetrieval> {
    const id = taskId.trim();
    if (isPaymentWithoutTaskId(id)) return { status: "not_admitted", taskId: id };
    const owedBy = this._paidIntentLedger.find(id)?.relayUrl;
    if (owedBy != null && !sameRelay(owedBy, binding.syncUrl)) {
      return { status: "bound_elsewhere", taskId: id, relayUrl: owedBy };
    }
    const result = await retrieveDelegationResult({
      motebitId: this.motebitId,
      syncUrl: binding.syncUrl,
      authToken: binding.authToken,
      taskId,
      ...(options?.taskOwnerId != null ? { taskOwnerId: options.taskOwnerId } : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    if (result.status === "delivered" && options?.acknowledge !== false) {
      // The result is in hand; a failed ledger write costs the note, never
      // the result (#874 review).
      try {
        this._paidIntentLedger.resolve(result.taskId);
      } catch (err: unknown) {
        this._logger.warn("paid_intent_ledger.write_failed", {
          op: "resolve",
          taskId: result.taskId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return result;
  }

  /**
   * Paid delegations whose payment settled but whose result never arrived,
   * oldest first. Durable when the surface supplies a `paidIntentStore`.
   */
  outstandingPaidResults(): UnretrievedPayment[] {
    return this._paidIntentLedger.outstanding();
  }

  /**
   * The ledger's unresolved entry for `taskId` — owed or still in flight
   * in this session — or null when this device holds no record of paying
   * for it.
   */
  paidTask(taskId: string): UnretrievedPayment | null {
    return this._paidIntentLedger.find(taskId);
  }

  /**
   * The owner clears one outstanding entry knowingly — typically after
   * the relay reaped the task and the result cannot be recovered. An
   * explicit human act (a slash command), never automatic: nothing here
   * treats a 404 as proof the result is gone.
   */
  dismissPaidResult(taskId: string): boolean {
    return this._paidIntentLedger.dismiss(taskId);
  }

  /**
   * Invoke a named capability directly, bypassing the AI loop entirely. The
   * surface-determinism primitive: a chip, button, slash command, or scene
   * click MUST use this (never `sendMessageStreaming` with a constructed
   * prompt). See `docs/doctrine/surface-determinism.md`.
   *
   * With no binding for taps (`bindRelay` with `invokeCapability: true`), it
   * yields an `invoke_error` `sync_not_enabled` chunk and sends nothing.
   */
  async *invokeCapability(
    capability: string,
    prompt: string,
    options?: InvokeCapabilityOptions,
  ): AsyncGenerator<StreamChunk> {
    yield* this.invokeCapabilityManager.invokeCapability(capability, prompt, options);
  }
}
