/**
 * Streaming & Approval flow — stream processing, tool approval lifecycle,
 * quorum voting, timeout management.
 *
 * Extracted from MotebitRuntime to keep the orchestrator focused on
 * wiring rather than stream processing bookkeeping.
 */

import type {
  MotebitState,
  ToolRegistry,
  ToolResult,
  ConversationMessage,
  ApprovalStoreAdapter,
} from "@motebit/sdk";
import type {
  BehaviorCues,
  SensitivityCleared,
  SensitivityGateEntry,
  SensitivityLevel,
} from "@motebit/sdk";
import type { AgenticChunk, TurnResult } from "@motebit/ai-core";
import { derivedSensitivity, extractStateTags, runTurnStreaming } from "@motebit/ai-core";
import type { MotebitLoopDependencies } from "@motebit/ai-core";
import type { SignableToolInvocationReceipt } from "@motebit/crypto";
import { signToolInvocationReceipt, hashToolPayload, signApprovalDecision } from "@motebit/crypto";
import type { ApprovalDecision } from "@motebit/crypto";
import type { StreamChunk } from "./runtime-config.js";
import { TurnPrincipal } from "./turn-principal.js";
import { OWNER_ACT } from "./turn-delegation-receipts.js";
import type { ToolCall } from "./turn-principal.js";
import { RELAY_CHANGED_RESULT } from "./relay-binding.js";
import { isOutboundSensitivityRefusal } from "./outbound-sensitivity.js";
import { isMoneyAdmissionRefusal, moneyAdmissionLedgerReason } from "./money-capability.js";
import type { TurnConversation } from "./conversation.js";

// Re-import the helper — it's file-local in index.ts, so we duplicate it here.
// Exact copy of the function from index.ts.
/**
 * Stable identity for "the human refused THIS action" (#433). Tool name plus
 * the exact arguments, key-sorted so object-key order can't mint a fresh
 * identity for a byte-identical intent.
 *
 * Deliberately EXACT, not fuzzy: this key gates a re-prompt suppression, so a
 * false match would silently swallow a genuinely different request. A model
 * that meaningfully reworks its arguments gets to ask once more; the prompt
 * text it just received tells it not to.
 */
function deniedIntentKey(toolName: string, args: Record<string, unknown>): string {
  const canonical = JSON.stringify(
    Object.fromEntries(Object.entries(args).sort(([a], [b]) => a.localeCompare(b))),
  );
  return `${toolName}:${canonical}`;
}

function stripDisplayTags(text: string): { clean: string; pending: string } {
  const clean = text
    .replace(/<memory\s+[^>]*>[\s\S]*?<\/memory>/g, "")
    .replace(/<thinking>[\s\S]*?<\/thinking>/g, "")
    // The narration contract (prompt.ts, task_step_narration) PROMISES the
    // tag never leaks into the chat register — the typed chunk is its only
    // carrier. Witnessed leaking verbatim 2026-07-29 on the first live
    // Opus round: promised in the prompt, missing from this list.
    .replace(/<narration>[\s\S]*?<\/narration>/g, "")
    .replace(/<state\s+[^>]*\/>/g, "")
    .replace(/<parameter\s+[^>]*>[\s\S]*?<\/parameter>/g, "")
    .replace(/<\/?(?:artifact|function_calls|invoke|antml)[^>]*>/g, "")
    .replace(/\[EXTERNAL_DATA[^\]]*\][\s\S]*?\[\/EXTERNAL_DATA\]/g, "")
    .replace(/\[MEMORY_DATA\][\s\S]*?\[\/MEMORY_DATA\]/g, "")
    .replace(/\[EXTERNAL_DATA[^\]]*\]/g, "")
    .replace(/\[\/EXTERNAL_DATA\]/g, "")
    .replace(/\[MEMORY_DATA\]/g, "")
    .replace(/\[\/MEMORY_DATA\]/g, "")
    .replace(/\*{1,3}/g, "")
    .replace(/ {2,}/g, " ");

  for (const tag of ["<memory", "<thinking", "<parameter", "<narration"]) {
    const lastOpen = clean.lastIndexOf(tag);
    if (lastOpen !== -1) {
      const closeTag = `</${tag.slice(1)}>`;
      const afterOpen = clean.slice(lastOpen);
      if (!afterOpen.includes(closeTag)) {
        return { clean: clean.slice(0, lastOpen), pending: clean.slice(lastOpen) };
      }
    }
  }

  const lastOpen = clean.lastIndexOf("<");
  if (lastOpen !== -1 && !clean.includes(">", lastOpen)) {
    return { clean: clean.slice(0, lastOpen), pending: clean.slice(lastOpen) };
  }
  return { clean, pending: "" };
}

/** Dependencies injected by the runtime. */
export interface StreamingDeps {
  /**
   * The runtime's current relay-binding generation (`relay-binding.ts`). A
   * paused call records it; the approved call runs only if it is unchanged
   * at the moment the handler would be invoked, else its result is
   * `relay_changed` and the handler is never called.
   */
  getRelayGeneration?: () => number;
  /** Push partial state updates into the state vector. */
  pushStateUpdate(update: Partial<MotebitState>): void;
  /** Set creature speaking activity. */
  setSpeaking(active: boolean): void;
  /** Set creature delegating state. */
  setDelegating(active: boolean): void;
  /** Map of tool names to motebit server names (delegation detection). */
  getMotebitToolServers(): Map<string, string>;
  /**
   * Accumulate behavioral stats from a turn result — for the turn's own
   * principal (a foreign turn is not the owner's behaviour, #943).
   */
  accumulateTurnStats(result: TurnResult, principal: TurnPrincipal): void;
  /**
   * The conversation as the named principal's turn sees and writes it
   * (#904, #943 round 9): every history read and write here names whose
   * turn it is — the processed stream's, the paused record's, or the
   * owner's for an owner-only door.
   */
  conversationFor(principal: TurnPrincipal): TurnConversation;
  /** Log a tool usage event. */
  logToolUsed(toolName: string, result: unknown): void;
  /** Tool registry for executing approved tools. */
  getToolRegistry(): ToolRegistry;
  /**
   * #943: the receipt destination for a direct execute made AS the in-flight
   * turn (the approved-call execution in the resume) — that turn's key.
   * Undefined ⇒ the registry's default (the owner).
   */
  turnReceiptDestination?(): symbol | undefined;
  /**
   * The money capability for the approved call — minted by the runtime only
   * when the policy gate itself paused exactly this call (name + args), and
   * only once. Undefined for any other call; the registry then refuses an
   * R4_MONEY tool. See `money-capability.ts`.
   */
  approvedCallCapability?(
    toolName: string,
    args: Record<string, unknown>,
  ): import("./money-capability.js").MoneyCapability | undefined;
  /** The pause resolved without executing (denied, voided, expired). */
  discardPausedMoneyCalls?(): void;
  /**
   * The loop dependencies for the turn about to run, for the named
   * principal (#880, #943 round 9): the runtime swaps in the policy gate's
   * no-approval-channel view and the turn-scoped tool registry for a
   * foreign turn. The resumed continuation passes through it too, so a
   * foreign continuation can never chain another pending approval.
   */
  loopDepsForTurn?<D extends { policyGate?: unknown }>(deps: D, principal: TurnPrincipal): D;
  /** Policy gate — sanitize tool results. */
  sanitizeToolResult(
    result: ToolResult,
    toolName: string,
  ): { result: ToolResult; injectionDetected?: boolean; injectionPatterns?: string[] };
  /**
   * Fire the runtime's sensitivity gate and return the resulting
   * branded loop deps. Single authorized path to `runTurnStreaming` —
   * the brand is unforgeable outside the runtime, so any continuation
   * turn (e.g. after tool approval) cannot bypass the gate. Resume
   * paths fire the gate AGAIN because the user may have elevated
   * sensitivity during the pause for approval; fail-closed semantics
   * require re-checking every bytes-leave moment, not just the
   * initial turn.
   */
  assertSensitivityPermitsAiCall(
    entry: SensitivityGateEntry,
    toolName?: string,
  ): SensitivityCleared<MotebitLoopDependencies>;
  /** The runtime's effective tier now — stamps a paused approval. */
  getEffectiveSensitivity(): SensitivityLevel;
  /**
   * Raise the effective tier to a derived artifact's stamp until the
   * returned restore is called — the resume of a paused approval is a send
   * at the tier the paused turn ran at (`interior-egress.ts`).
   */
  raiseContentFloor(tier: SensitivityLevel): () => void;
  /** Current latest cues (for continuation turns). */
  getLatestCues(): BehaviorCues;
  /** Approval store for quorum persistence. */
  getApprovalStore(): ApprovalStoreAdapter | null;
  /**
   * Record, BEFORE the resume path executes an approved call, that the
   * paused decision is proceeding on the human's verdict
   * (`PolicyGate.recordApprovalSatisfied`). Same correlation fields as
   * `recordApprovedToolResult`.
   */
  recordApprovalSatisfied?(params: {
    turnId: string | undefined;
    runId: string | undefined;
    auditCallId: string | undefined;
    toolName: string;
    args: Record<string, unknown>;
  }): void;
  /**
   * Close the gate's audit row for an approved call the resume path
   * executed outside the loop — the completion half of the durable
   * execution ledger (`PolicyGate.recordResult`). Optional: absent
   * means the row stays open, which reads as "prepared; effect
   * unknown" — honest, but the runtime always wires it.
   */
  recordApprovedToolResult?(params: {
    turnId: string | undefined;
    runId: string | undefined;
    auditCallId: string | undefined;
    toolName: string;
    args: Record<string, unknown>;
    /** The tool's verdict, or `"denied"` when the runtime refused the call (it did not run). */
    ok: boolean | "denied";
    durationMs: number;
    /** The ledger reason for a `"denied"` row (absent ⇒ the outbound-while-elevated reason). */
    deniedReason?: string;
    /**
     * The whole result, so the evidence pointer can be minted here too.
     * A tool that content-addressed its bytes did so whether the call
     * was approval-gated or not; without this, what a run can prove
     * depended on whether a human had to say yes first.
     */
    result?: import("@motebit/sdk").ToolResult;
  }): void;
  /** Approval timeout in ms. */
  approvalTimeoutMs: number;
  /** Redact secrets from arbitrary text (defense-in-depth at the streaming boundary). */
  redactText(text: string): string;
  /**
   * #493: non-draining view of the interactive-delegation receipt stash,
   * so the streaming layer can emit `delegation_complete` (+ the signed
   * `full_receipt`) when a `delegate_to_agent` tool completes — the
   * AI-loop hire path's receipt beat, absent on both routes until now
   * (the tool returns its result as plain output and stashes the receipt
   * only for parent-chain composition). PEEK, never drain: draining here
   * would sever the parent receipt's `delegation_receipts` chain
   * (composition-preserves-enforcement). Optional for source-compat;
   * absent deps simply don't emit the beat.
   */
  delegationReceiptStash?: {
    count(): number;
    peekSince(count: number): import("@motebit/sdk").ExecutionReceipt[];
  };
  /**
   * #885: money warnings a delegate_to_agent call produced (an extra
   * payment, an unwritten payment record). Drained and emitted as
   * `payment_notice` chunks right after that call, so the OWNER sees them.
   */
  drainPaymentNotices?: () => Array<Extract<StreamChunk, { type: "payment_notice" }>>;
  /** Motebit ID. */
  motebitId: string;
  /**
   * Device ID this runtime is signing with. Embedded on every
   * `ToolInvocationReceipt` the streaming manager emits so per-call
   * receipts are auditable per-device, not just per-motebit. Optional
   * on the type for source-compatibility with legacy deps; absent
   * deps skip receipt emission fail-closed (no unsigned artifact
   * leaves the runtime — downstream subscribers just get no stream
   * from this runtime, and that's the honest signal).
   */
  getDeviceId?: () => string | null;
  /**
   * Ed25519 private key bytes for the active signing identity. Returns
   * `null` when the runtime hasn't unlocked the key (pre-login, sealed).
   * The streaming manager calls this lazily on every receipt emission so
   * a late-arriving unlock starts producing receipts without a restart;
   * a sealed-again transition returns the motebit to fail-closed silence
   * on the same cycle.
   */
  getSigningPrivateKey?: () => Uint8Array | null;
  /**
   * Matching Ed25519 public key (32 bytes). When present, the signer
   * embeds its hex encoding on every emitted receipt so a third-party
   * verifier can validate without a relay lookup — the
   * relay-optional-settlement property extended from task receipts to
   * per-call receipts.
   */
  getSigningPublicKey?: () => Uint8Array | null;
  /**
   * Sink for signed `ToolInvocationReceipt`s. Called exactly once per
   * matched `tool_status.calling` + `tool_status.done` pair, after the
   * receipt has been composed + signed via `signToolInvocationReceipt`.
   *
   * The slab projection subscribes to this (via the runtime's
   * `projectSlabForTurn` wrapper); panels + telemetry subscribe
   * as peers. Subscribers MUST NOT mutate the receipt (frozen by
   * `signToolInvocationReceipt`) or block the generator — they get
   * fire-and-forget delivery and any exception is logged and dropped.
   */
  onToolInvocation?: (receipt: SignableToolInvocationReceipt) => void;
  /**
   * Durable receipt sink (`ToolReceiptSink.append`, `tool-receipt-sink.ts`).
   * Awaited for every receipt THIS manager signs (the streaming loop and the
   * approval paths — not every tool path of the runtime; see
   * `RuntimeConfig.toolReceiptSink`), in call order, BEFORE the turn moves
   * on and before `onToolInvocation` fans out. Fail-closed: when it is
   * wired, a rejection — or a receipt that cannot be signed (no key, a
   * signing fault) — throws out of the turn, so the run never continues
   * as though a receipt exists that was never durably recorded. Absent:
   * the fire-and-forget `onToolInvocation` contract above is unchanged.
   */
  appendToolReceipt?: (receipt: SignableToolInvocationReceipt) => Promise<void>;
  /**
   * Sink for a signed human-consent decision over a governance-gated tool call.
   * Fires once per FINAL approval verdict (single-approver, deny, or quorum-met)
   * at the resolution point in `resumeAfterApproval`, with the
   * `ApprovalDecision` already signed by the approver's device key via
   * `signApprovalDecision`. This is the "approve" governance band made
   * verifiable — the sibling of the `ToolInvocationReceipt` (auto band) and the
   * agent-signed denied `ExecutionReceipt` (deny band). The runtime wires this
   * to a durable audit record; subscribers MUST NOT mutate the decision (frozen
   * by the signer) or block the generator — fire-and-forget, exceptions logged.
   */
  onApprovalDecision?: (decision: ApprovalDecision) => void;
  /**
   * Sink for live tool-invocation activity — the raw args + result
   * bytes the receipt's `args_hash` / `result_hash` commit to. Fires
   * at the same point as `onToolInvocation`, with a payload shaped
   * for rendering (slab items in virtual_browser mode read
   * `args.url` and the fetched content from `result`).
   *
   * Separate channel from `onToolInvocation` on purpose: the receipt
   * is a signed audit artifact that commits to hashes only, so the
   * signed wire stays thin and sensitive content never sits in a
   * persisted receipt. Activity is ephemeral UX context — the slab
   * (via projectSlabForTurn) consumes it to render what the motebit
   * is currently doing, then the next activity event supersedes it.
   * Callers that only want audit use `onToolInvocation`; callers
   * that only want live UX use `onToolActivity`; the slab uses both.
   *
   * Subscribers MUST NOT retain the payload beyond the call — the
   * args and result are not part of the audit trail and may contain
   * sensitive content that is deliberately not signed.
   */
  onToolActivity?: (event: ToolActivityEvent) => void;
}

/**
 * Payload shape for the `onToolActivity` sink. Carries the raw bytes
 * the receipt's hashes commit to, so the slab (in virtual_browser
 * mode) can render live content (e.g. the fetched page of a `read_url` call)
 * without waiting for the signed receipt to be composed.
 *
 * The `invocation_id` matches `ToolInvocationReceipt.invocation_id`
 * for the same call, letting consumers correlate activity rows to
 * audit rows without a separate key.
 *
 * Fires before the receipt is signed and regardless of whether
 * signing succeeds — it says "attempted", never "signed".
 */
export interface ToolActivityEvent {
  invocation_id: string;
  task_id: string | undefined;
  tool_name: string;
  args: Record<string, unknown>;
  result: unknown;
  started_at: number;
  completed_at: number;
}

interface PendingApproval {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  userMessage: string;
  runId?: string;
  quorum?: { required: number; approvers: string[]; collected: string[] };
  /** RiskLevel numeric that triggered the gate — bound into the signed consent decision. */
  riskLevel?: number;
  /** Unix ms when the gate fired (the approval was requested). */
  requestedAt: number;
  /** The gate's audit `callId` for the paused decision (ledger correlation). */
  auditCallId?: string;
  /** The loop turn the paused decision belongs to (ledger correlation). */
  turnId?: string;
  /**
   * The paused turn ran ANOTHER principal's words (#880). The resume —
   * the approved call and the continuation that re-runs the same prompt —
   * stays foreign: no `localOnly` tool, however long the owner took.
   * Defense in depth: a foreign turn is validated through the gate's
   * no-approval-channel view, so it refuses rather than pausing and no
   * new foreign approval is ever created.
   */
  foreignPrincipal?: boolean;
  /**
   * The tier the paused turn ran at (`derivedSensitivity`). The pending
   * call's arguments and the continuation's prompt are that turn's
   * content, so the resume sends at no lower tier.
   */
  sensitivity: SensitivityLevel;
  /**
   * The relay-binding generation when the gate paused (`getRelayGeneration`).
   * The approval was decided under that binding; under any other the call
   * is refused `relay_changed` and nothing is sent.
   */
  relayGeneration?: number;
}

export class StreamingManager {
  private _pendingApproval: PendingApproval | null = null;
  /** Tool name of the most recently EXPIRED approval — lets a late resume name it (#457). */
  private _lastExpiredToolName: string | null = null;
  private approvalTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * Intents the human has REFUSED this session, keyed by tool + exact args
   * (`deniedIntentKey`). A human "no" is the strongest halt signal in the
   * system and must behave like one (#433).
   *
   * Why this lives on the manager and not the turn context: a denial resumes
   * through a FRESH `runTurnStreaming` continuation, which mints a new turn
   * context — so `maxCallsPerTurn` resets to zero and the loop's
   * consecutive-same-tool brake resets too. Every per-turn counter is blind
   * across an approval boundary, which is exactly the boundary a denial
   * crosses. Session-scoped state is the only thing that survives it.
   *
   * Observed 2026-07-28 with real money: denying a paid delegation returned a
   * neutral "User denied this tool call.", the model re-planned, re-proposed
   * the identical hire, and re-prompted — indefinitely. Ctrl-C was the only
   * exit.
   */
  private readonly deniedIntents = new Map<string, number>();
  /**
   * Tools the human refused THIS exchange — since their last message (#470).
   *
   * The exact-args ledger above deliberately lets a reworked proposal ask
   * once more ("a model that meaningfully reworks its arguments gets to ask
   * once more; the prompt text it just received tells it not to"). That bet
   * lost, live, 2026-07-29: a weak model reworded the denied paid hire
   * trivially — folding one more sentence of the user's own words into the
   * prompt — and re-prompted seconds after the "no", with the terminal
   * REFUSED_BY_HUMAN instruction in its context. Model compliance cannot
   * carry a money boundary.
   *
   * So the exact ledger gets a complement, not a replacement: within one
   * exchange, a human denial is terminal for the TOOL, however the arguments
   * are reworded. The set clears on the next genuine user message
   * (`beginExchange`) — a human-initiated follow-up can always re-open the
   * line it closed, so no future request is silently swallowed. Fuzzy arg
   * matching was rejected for the same reason exact was chosen: a false
   * match breaks the approval gate; tool-until-next-message cannot
   * mis-classify.
   */
  private readonly deniedToolsThisExchange = new Set<string>();
  /**
   * #522 — paid delegations that SETTLED in this exchange (a
   * `delegation_complete` carrying a receipt passed through). Reset with
   * the denial brake at each genuine user turn; stamped onto any
   * subsequent `approval_request` so the band can say "a hire already
   * completed this turn" at the decision moment.
   */
  private settledDelegationsThisExchange: Array<{ capability: string }> = [];

  /**
   * Read-only view of the settled ledger for the [Now] proprioception
   * facet (#530) — the runtime's snapshot producer reads this so the
   * model's premises contain what this layer already did.
   */
  settledDelegationsList(): ReadonlyArray<{ capability: string }> {
    return this.settledDelegationsThisExchange;
  }
  private approvalExpiredCallback: (() => void) | null = null;
  /** Fired when a NEW turn voids a pending approval (#462) — the owning surface renders the void. */
  private approvalVoidedCallback: ((toolName: string) => void) | null = null;
  private _isProcessing = false;

  constructor(private readonly deps: StreamingDeps) {}

  get isProcessing(): boolean {
    return this._isProcessing;
  }

  set isProcessing(val: boolean) {
    this._isProcessing = val;
  }

  get hasPendingApproval(): boolean {
    return this._pendingApproval !== null;
  }

  get pendingApprovalInfo(): {
    toolName: string;
    args: Record<string, unknown>;
    quorum?: { required: number; approvers: string[]; collected: string[] };
    /** The gate's tool_call_id (= approval_request chunk's id). Lets an external
     *  arbiter (goals scheduler) prove the approval it resolves is the one it
     *  OWNS, instead of resuming whatever happens to be pending (#462). */
    toolCallId: string;
  } | null {
    if (!this._pendingApproval) return null;
    return {
      toolName: this._pendingApproval.toolName,
      args: this._pendingApproval.args,
      quorum: this._pendingApproval.quorum,
      toolCallId: this._pendingApproval.toolCallId,
    };
  }

  /**
   * Void pending approval state at the start of a NEW user turn.
   *
   * A pending approval is authority-in-flight — the human's undelivered
   * decision — and nothing may consume or discard it invisibly (#462; the
   * memory-never-confers-authority posture applied to consent). Voiding:
   * - never executes and never records a refusal (a void is not a "no" —
   *   the model may re-propose, and re-proposal re-prompts the human);
   * - clears the expiry timer (the void supersedes the expiry message);
   * - injects the outcome into conversation history so the model knows the
   *   proposal was neither run nor denied (mirror of the timeout handler);
   * - fires the voided callback so the OWNING surface renders the void
   *   (the new turn's surface gets the `approval_voided` chunk instead).
   *
   * The voided call was never executed, so it gets a signed `denied`
   * receipt whose result names the void (`VOIDED_BY_NEW_MESSAGE`). That is a
   * record of what happened to the call, not a refusal: nothing enters the
   * refusal brake (`deniedIntents` / `deniedToolsThisExchange`), so a "void is
   * not a no" still holds for trust and memory — re-proposal re-prompts the
   * human.
   *
   * Returns the voided approval so the caller can emit the typed chunk.
   */
  async voidPendingApproval(): Promise<{ toolName: string } | null> {
    const voided = this._pendingApproval;
    if (!voided) return null;
    this._pendingApproval = null;
    this.clearApprovalTimeout();
    this.deps.discardPausedMoneyCalls?.();
    // Only an owner turn voids (the caller is the owner's own message).
    this.deps.conversationFor(TurnPrincipal.OWNER).injectIntermediateMessages(
      {
        role: "assistant" as const,
        content: `[tool_use: ${voided.toolName}(${JSON.stringify(voided.args)})]`,
      },
      {
        role: "user" as const,
        content: `[tool_result: {"ok":false,"error":"A new message set this pending approval aside before the user answered. The tool was NEVER executed and the user did NOT refuse it — if it is still needed, propose it again."}]`,
      },
    );
    this.approvalVoidedCallback?.(voided.toolName);
    await this.emitToolInvocationReceipt({
      invocation_id: voided.toolCallId,
      task_id: voided.runId,
      tool_name: voided.toolName,
      args: voided.args,
      result: "VOIDED_BY_NEW_MESSAGE",
      started_at: voided.requestedAt,
      completed_at: Date.now(),
      status: "denied",
    });
    return { toolName: voided.toolName };
  }

  /** Register a callback invoked when a new turn voids a pending approval (#462). */
  onApprovalVoided(cb: (toolName: string) => void): void {
    this.approvalVoidedCallback = cb;
  }

  /**
   * Mark the start of a genuine user turn (#470). The exchange-scoped denial
   * brake stops re-asks BETWEEN user messages; the user's own next message
   * always releases it — the human can re-open any line they closed, and
   * only the human can. Callers: user-initiated turns only, never proactive
   * or system-triggered ones (a consolidation tick must not launder a "no").
   */
  beginExchange(): void {
    this.deniedToolsThisExchange.clear();
    this.settledDelegationsThisExchange = [];
  }

  /**
   * Shared stream processing — extracts state tags, handles tool/approval/injection chunks.
   * `principal` is the processed turn's own (#943 round 9): its history
   * writes, stats, pending-approval mark and state tags all follow it.
   */
  async *processStream(
    stream: AsyncGenerator<AgenticChunk>,
    userMessage: string,
    runId: string | undefined,
    options: { principal: TurnPrincipal; activationOnly?: boolean; suppressHistory?: boolean },
  ): AsyncGenerator<StreamChunk> {
    const principal = options.principal;
    const convo = this.deps.conversationFor(principal);
    let result: TurnResult | null = null;
    let accumulated = "";
    let yieldedCleanLength = 0;

    // State tags are collected during streaming but applied once at the end.
    // The creature's only visible change while speaking is the processing glow
    // and speaking activity. This is the physics of surface tension: perturbation
    // → oscillation → new equilibrium. Not snap-snap-snap.
    let pendingStateUpdates: Partial<MotebitState> = {};

    const motebitToolServers = this.deps.getMotebitToolServers();

    // Per-turn tool-invocation bookkeeping. Maps tool_call_id (from
    // ai-core's AgenticChunk.tool_status) to the "calling" snapshot so
    // the matching "done" can compose a ToolInvocationReceipt. Scoped
    // to this processStream invocation — cleared implicitly when the
    // generator returns. A tool call that never produces a "done" (e.g.
    // the turn aborts) leaves the entry in the map, which is harmless:
    // the map is discarded with the generator.
    const pendingToolCalls = new Map<
      string,
      { toolName: string; args: Record<string, unknown>; startedAt: number }
    >();

    // #493: stash watermark for the in-flight delegate_to_agent call.
    // Tool calls execute sequentially within a stream, so a single mark
    // (set on "calling", read+cleared on "done") is sufficient and does
    // not depend on tool_call_id being present.
    let delegateStashMark: number | null = null;

    for await (let chunk of stream) {
      // Deferred memory-formation chunks are an internal runtime
      // protocol handled by `MotebitRuntime._catchDeferredFormationChunks`
      // before reaching this streaming wrapper. Guard here as a
      // belt-and-suspenders: if the wrapper path ever shifts, we drop
      // the internal chunk cleanly instead of leaking it to the UI.
      if (chunk.type === "memory_formation_deferred") continue;
      if (chunk.type === "text") {
        accumulated += chunk.text;

        // Collect state updates — don't apply yet
        const stateUpdates = extractStateTags(accumulated);
        if (Object.keys(stateUpdates).length > 0) {
          pendingStateUpdates = { ...pendingStateUpdates, ...stateUpdates };
        }
      }

      // Creature reacts to tool activity
      if (chunk.type === "tool_status") {
        const motebitServer = motebitToolServers.get(chunk.name);
        if (chunk.status === "calling") {
          this.deps.pushStateUpdate({ processing: 0.95 });
          // Snapshot for the ToolInvocationReceipt signer (matched when
          // the corresponding "done" arrives). Skip silently if ai-core
          // omitted the fields — old emitters or hand-built streams.
          if (
            typeof chunk.tool_call_id === "string" &&
            chunk.args !== undefined &&
            typeof chunk.started_at === "number"
          ) {
            pendingToolCalls.set(chunk.tool_call_id, {
              toolName: chunk.name,
              args: chunk.args,
              startedAt: chunk.started_at,
            });
          }
          // Emit delegation_start for motebit MCP tools
          if (motebitServer) {
            this.deps.setDelegating(true);
            yield { type: "delegation_start", server: motebitServer, tool: chunk.name };
          }
          // #493: watermark the receipt stash before a delegate_to_agent
          // call so the matching "done" can peek exactly what it stashed.
          if (chunk.name === "delegate_to_agent") {
            delegateStashMark = this.deps.delegationReceiptStash?.count() ?? null;
          }
        } else if (chunk.status === "done") {
          // Defense-in-depth: redact secrets from tool results at the
          // streaming boundary BEFORE they reach the client. The redactor
          // operates on text — it scans for API-key / token / encoded-
          // secret patterns. Structured object results (e.g., the
          // screenshot dict `{ kind, bytes_base64, ... }`) are wire-
          // shapes whose tool author defined the schema; the slab and
          // per-kind renderers consume them by field. Stringifying an
          // object here to scan it lit up the screenshot's bytes_base64
          // as `[REDACTED:ENCODED_SECRET]` and broke slab rendering
          // entirely (witnessed 2026-05-07). Redaction now only fires
          // on string results — objects pass through unchanged.
          // Conversation-history-bound text (what the AI consumes next
          // turn) is sanitized upstream in ai-core's PolicyGate path
          // where it belongs.
          if (chunk.result != null && typeof chunk.result === "string") {
            const redacted = this.deps.redactText(chunk.result);
            if (redacted !== chunk.result) {
              chunk = { ...chunk, result: redacted };
            }
          }
          this.deps.pushStateUpdate({ processing: 0.6 });
          this.deps.logToolUsed(chunk.name, chunk.result);
          // Per-tool-call signed receipt with the call's REAL status
          // (`chunk.outcome`, set by ai-core on every done chunk):
          // completed / failed (threw or `ok:false`) / denied (refused
          // before execution — no "calling" chunk preceded it, so the
          // args and decision time ride the done chunk). A done chunk
          // with no outcome gets no receipt: the signer never guesses a
          // status. Fail-closed at every branch — no unsigned or
          // half-composed artifact leaves the runtime.
          if (typeof chunk.tool_call_id === "string") {
            const pending = pendingToolCalls.get(chunk.tool_call_id);
            if (pending) pendingToolCalls.delete(chunk.tool_call_id);
            const args = pending?.args ?? chunk.args;
            const startedAt = pending?.startedAt ?? chunk.started_at;
            const completedAt = Date.now();
            // Fire the ephemeral activity channel FIRST for a call that was
            // dispatched — slab items in virtual_browser mode respond to
            // this immediately; the signed receipt follows microseconds
            // later. Each sink is independent and fail-closed, so activity
            // is NOT evidence of signing: a surface that renders a "signed"
            // claim triggers on the receipt sink. A refused call was never
            // dispatched, so it has no activity, only its `denied` receipt.
            if (pending) {
              this.fireToolActivity({
                invocation_id: chunk.tool_call_id,
                task_id: runId,
                tool_name: chunk.name,
                args: pending.args,
                result: chunk.result,
                started_at: pending.startedAt,
                completed_at: completedAt,
              });
            }
            if (
              chunk.outcome !== undefined &&
              args !== undefined &&
              typeof startedAt === "number"
            ) {
              await this.emitToolInvocationReceipt({
                invocation_id: chunk.tool_call_id,
                task_id: runId,
                tool_name: chunk.name,
                args,
                result: chunk.result,
                started_at: startedAt,
                completed_at: completedAt,
                status: chunk.outcome,
              });
            }
          }
          // Emit delegation_complete for motebit MCP tools
          if (motebitServer) {
            // Extract receipt summary if this was a motebit_task call with a receipt result.
            // When the full signed receipt is present (motebit_task), also forward it so
            // callers (e.g. the web receipt artifact) can render and verify the chain.
            let receiptSummary:
              { task_id: string; status: string; tools_used: string[] } | undefined;
            let fullReceipt: import("@motebit/sdk").ExecutionReceipt | undefined;
            if (chunk.result != null && typeof chunk.result === "object") {
              const r = chunk.result as Record<string, unknown>;
              if (
                typeof r.task_id === "string" &&
                typeof r.status === "string" &&
                Array.isArray(r.tools_used)
              ) {
                receiptSummary = {
                  task_id: r.task_id,
                  status: r.status,
                  tools_used: r.tools_used as string[],
                };
                // Full receipt discriminator: a motebit signed receipt carries
                // `signature` + `motebit_id`. The summary above uses only the
                // subset that existed before — forwarding the full record is
                // additive.
                if (typeof r.signature === "string" && typeof r.motebit_id === "string") {
                  fullReceipt = r as unknown as import("@motebit/sdk").ExecutionReceipt;
                }
              }
            }
            this.deps.setDelegating(false);
            this.settledDelegationsThisExchange.push({ capability: chunk.name });
            yield {
              type: "delegation_complete",
              server: motebitServer,
              tool: chunk.name,
              receipt: receiptSummary,
              full_receipt: fullReceipt,
            };
          }
          // #493: the AI-loop hire path's receipt beat. delegate_to_agent
          // returns its result as plain tool output and stashes the
          // worker's signed receipt only for parent-chain composition —
          // no producer ever emitted delegation_complete here, so the one
          // path a human uses to HIRE never rendered the receipt (both
          // routes; witnessed on the 1.11.1 soak, #479). Peek (never
          // drain) the receipts stashed during THIS call and forward
          // them; this yields BEFORE the tool_status done chunk below,
          // the same ordering the MCP path produces, so consumers' guard
          // for the stray-done twin already composes.
          if (chunk.name === "delegate_to_agent") {
            for (const n of this.deps.drainPaymentNotices?.() ?? []) yield n;
          }
          if (chunk.name === "delegate_to_agent" && delegateStashMark != null) {
            const mark = delegateStashMark;
            delegateStashMark = null;
            const stashed = this.deps.delegationReceiptStash?.peekSince(mark) ?? [];
            for (const receipt of stashed) {
              this.settledDelegationsThisExchange.push({
                capability: receipt.tools_used?.[0] ?? "delegate_to_agent",
              });
              yield {
                type: "delegation_complete",
                server: "relay",
                tool: receipt.tools_used?.[0] ?? "delegate_to_agent",
                ...(typeof receipt.task_id === "string" && typeof receipt.status === "string"
                  ? {
                      receipt: {
                        task_id: receipt.task_id,
                        status: receipt.status,
                        tools_used: receipt.tools_used ?? [],
                      },
                    }
                  : {}),
                full_receipt: receipt,
              };
            }
          }
        }
      }

      // Approval request. A re-proposal of an intent the human already
      // refused NEVER reaches the human again (#433): re-asking after a "no"
      // is the loop, and with a money-blind prompt an exhausted user is one
      // keystroke from an unwanted irreversible spend. Suppress the request
      // (the chunk is not yielded, so no surface renders a prompt) and hand
      // the model a terminal refusal instead.
      if (
        chunk.type === "approval_request" &&
        this.deniedIntents.has(deniedIntentKey(chunk.name, chunk.args))
      ) {
        const times = this.deniedIntents.get(deniedIntentKey(chunk.name, chunk.args)) ?? 1;
        convo.injectIntermediateMessages(
          {
            role: "assistant" as const,
            content: `[tool_use: ${chunk.name}(${JSON.stringify(chunk.args)})]`,
          },
          {
            role: "user" as const,
            content: `[tool_result: ${JSON.stringify({
              ok: false,
              error: "REFUSED_BY_HUMAN_ALREADY",
              terminal: true,
              message:
                `You already proposed this exact ${chunk.name} call and the human refused it ` +
                `(${times}×). It was NOT shown to them again. Stop retrying this action ` +
                `entirely and answer the user directly instead.`,
            })}]`,
          },
        );
        // The suppressed re-proposal is a refusal: it gets its `denied`
        // receipt like every other refused call.
        await this.emitToolInvocationReceipt({
          invocation_id: chunk.tool_call_id,
          task_id: runId,
          tool_name: chunk.name,
          args: chunk.args,
          result: "REFUSED_BY_HUMAN_ALREADY",
          started_at: Date.now(),
          completed_at: Date.now(),
          status: "denied",
        });
        yield {
          type: "text" as const,
          text: `\n[refused already — not asking again: ${chunk.name}]\n`,
        };
        continue;
      }

      // Same-exchange re-proposal of a tool the human already refused —
      // however the arguments were reworded (#470). Within one exchange the
      // denial is terminal for the tool; the human's next message releases
      // the brake. See deniedToolsThisExchange for why exact-args alone
      // proved insufficient.
      if (chunk.type === "approval_request" && this.deniedToolsThisExchange.has(chunk.name)) {
        convo.injectIntermediateMessages(
          {
            role: "assistant" as const,
            content: `[tool_use: ${chunk.name}(${JSON.stringify(chunk.args)})]`,
          },
          {
            role: "user" as const,
            content: `[tool_result: ${JSON.stringify({
              ok: false,
              error: "REFUSED_BY_HUMAN_THIS_EXCHANGE",
              terminal: true,
              message:
                `The human refused a ${chunk.name} call moments ago in this same exchange. ` +
                `Rewording the arguments does not make it a new request — this proposal was ` +
                `NOT shown to them. Do not propose ${chunk.name} again until the human sends ` +
                `a new message. Tell the user plainly what you wanted to do and that they ` +
                `declined, then ask what they would like instead.`,
            })}]`,
          },
        );
        await this.emitToolInvocationReceipt({
          invocation_id: chunk.tool_call_id,
          task_id: runId,
          tool_name: chunk.name,
          args: chunk.args,
          result: "REFUSED_BY_HUMAN_THIS_EXCHANGE",
          started_at: Date.now(),
          completed_at: Date.now(),
          status: "denied",
        });
        yield {
          type: "text" as const,
          text: `\n[you already declined ${chunk.name} this turn — not asking again]\n`,
        };
        continue;
      }

      // Approval request: capture pending state and start timeout
      if (chunk.type === "approval_request") {
        // One pause at a time: a later approval request in the same response
        // supersedes an earlier one, which is then never executed — so it
        // gets its `denied` receipt here, naming why, instead of vanishing.
        const superseded = this._pendingApproval;
        if (superseded) {
          await this.emitToolInvocationReceipt({
            invocation_id: superseded.toolCallId,
            task_id: superseded.runId,
            tool_name: superseded.toolName,
            args: superseded.args,
            result: "SUPERSEDED_BY_A_LATER_APPROVAL_REQUEST",
            started_at: superseded.requestedAt,
            completed_at: Date.now(),
            status: "denied",
          });
        }
        this._pendingApproval = {
          toolCallId: chunk.tool_call_id,
          toolName: chunk.name,
          args: chunk.args,
          userMessage,
          runId,
          quorum: chunk.quorum,
          riskLevel: chunk.risk_level,
          requestedAt: Date.now(),
          auditCallId: chunk.audit_call_id,
          turnId: chunk.turn_id,
          ...(principal.foreign ? { foreignPrincipal: true } : {}),
          sensitivity: derivedSensitivity(this.deps.getEffectiveSensitivity()),
          ...(this.deps.getRelayGeneration != null
            ? { relayGeneration: this.deps.getRelayGeneration() }
            : {}),
        };

        // Persist quorum metadata to the approval store (source of truth)
        const approvalStore = this.deps.getApprovalStore();
        if (chunk.quorum && approvalStore) {
          approvalStore.setQuorum(
            chunk.tool_call_id,
            chunk.quorum.required,
            chunk.quorum.approvers,
          );
        }

        this.startApprovalTimeout();
        this.deps.pushStateUpdate({ processing: 0.5 });

        // #522 — stamp settled-spend history onto the band's chunk
        // (produced by this layer's own count, never model-authored). The
        // human deciding on a re-spend sees that money already moved this
        // exchange, in the same frame as the Allow?. Witnessed 2026-08-01:
        // a model that failed to digest a delivered result proposed the
        // same hire again with nothing on the band saying so.
        if (this.settledDelegationsThisExchange.length > 0) {
          (chunk as { prior_settled_this_turn?: number }).prior_settled_this_turn =
            this.settledDelegationsThisExchange.length;
        }
      }

      // Injection warning — processing dips, personality shifts deferred
      if (chunk.type === "injection_warning") {
        this.deps.pushStateUpdate({ processing: 0.3 });
      }

      // Strip state/memory/action tags from text before yielding to UI
      if (chunk.type === "text") {
        // trimStart: tags before text leave orphaned newlines
        const clean = stripDisplayTags(accumulated).clean.trimStart();
        let delta = clean.slice(yieldedCleanLength);
        if (delta) {
          // Defense-in-depth: redact secrets from AI text at the streaming
          // boundary. Pattern-based redaction works on partial text fragments.
          delta = this.deps.redactText(delta);
          yieldedCleanLength += clean.slice(yieldedCleanLength).length;
          yield { type: "text" as const, text: delta };
        }
      } else {
        yield chunk;
      }
      if (chunk.type === "result") {
        result = chunk.result;
        // Accumulate behavioral stats for the intelligence gradient
        this.deps.accumulateTurnStats(result, principal);
      }
    }

    if (result) {
      // Scheduled runs (suppressHistory) don't appear in the chat
      // conversation at all — they surface through the slab via
      // the projection wrapper and list in the Goals panel. Skipping
      // the chat push keeps recurring background tasks from polluting
      // the dialogue the user is having with the motebit.
      if (options.suppressHistory === true) {
        // no history push — scheduled/background run
      } else if (options.activationOnly === true) {
        convo.pushActivation(result.response);
      } else {
        convo.pushExchange(userMessage, result.response);
      }
    }

    // Apply collected state updates as the creature settles into new equilibrium.
    // A FOREIGN turn's state tags are discarded (#943): the owner's live
    // state vector is the owner's interior, never another principal's to set.
    if (!principal.foreign && Object.keys(pendingStateUpdates).length > 0) {
      this.deps.pushStateUpdate(pendingStateUpdates);
    }
  }

  async *resumeAfterApproval(approved: boolean): AsyncGenerator<StreamChunk> {
    // The resume sends the paused turn's content — at its tier at least.
    const floor = this._pendingApproval?.sensitivity;
    const restore = floor != null ? this.deps.raiseContentFloor(floor) : null;
    try {
      yield* this.resumePaused(approved);
    } finally {
      restore?.();
    }
  }

  private async *resumePaused(approved: boolean): AsyncGenerator<StreamChunk> {
    // Clear timeout FIRST to prevent the race where timeout fires between
    // our check and the state mutation (timeout sets _pendingApproval = null).
    this.clearApprovalTimeout();

    if (!this._pendingApproval) {
      // Timeout already fired — approval came too late. The timeout handler
      // already injected a denial into conversation history. This MUST NOT
      // be a silent no-op (#457, witnessed live 2026-07-29: a human approved
      // an R4 money action ~12 minutes after the prompt, the 10-minute timer
      // had voided it, and the resume returned zero chunks — an approved
      // irreversible-money action ended with NOTHING rendered). Emit the
      // typed expiry chunk (declared since the beginning; zero producers
      // until now) so every surface can say what happened.
      yield {
        type: "approval_expired" as const,
        tool_name: this._lastExpiredToolName ?? "unknown",
      };
      return;
    }
    // Resume after tool approval IS a bytes-leave moment — fire the
    // gate again. Sensitivity may have elevated during the pause for
    // approval (a slab item dropped, a tier-bounded tool result
    // observed); a dedicated entry attributes the blocked egress to
    // the actual continuation site rather than borrowing the
    // surface-facing `sendMessageStreaming` label.
    const loopDeps = this.deps.assertSensitivityPermitsAiCall("resumeAfterToolApproval");

    const pending = this._pendingApproval;
    this._pendingApproval = null;
    this._isProcessing = true;
    this.deps.pushStateUpdate({ processing: 0.9, attention: 0.8 });
    this.deps.setSpeaking(true);
    // A foreign principal's paused turn resumes foreign (#880): the task
    // that raised it has returned, but the continuation re-runs that
    // principal's prompt. The paused RECORD is the call path here — the
    // resume is a turn entry and decides its principal from it (#943 round 9).
    const principal = TurnPrincipal.of(pending.foreignPrincipal === true);
    const convo = this.deps.conversationFor(principal);

    try {
      // Record the human's consent as a signed, offline-verifiable decision
      // BEFORE acting on it — the "approve" governance band made provable, the
      // sibling of the agent-signed refusal receipt. Best-effort: a signing
      // failure must never block the actual resume.
      await this.signAndEmitApprovalDecision(pending, approved);

      let continuationPair: [ConversationMessage, ConversationMessage];
      if (approved) {
        // Execute the tool directly
        yield { type: "tool_status" as const, name: pending.toolName, status: "calling" as const };
        // #493: watermark the receipt stash — the post-approval path is the
        // highest-stakes render of the receipt beat (a human just approved
        // a spend; the signed receipt is the outcome #457 promised them).
        const approvedStashMark =
          pending.toolName === "delegate_to_agent"
            ? (this.deps.delegationReceiptStash?.count() ?? null)
            : null;
        const toolRegistry = this.deps.getToolRegistry();
        // The approved call is exactly the paused one; for a foreign turn it
        // can never be an owner-interior tool (defense in depth — a foreign
        // turn is never offered one, so it cannot have proposed one).
        if (
          principal.foreign &&
          toolRegistry.list().some((t) => t.name === pending.toolName && t.localOnly === true)
        ) {
          const refusal = `Tool "${pending.toolName}" acts for this motebit's owner and is not available to another principal's task`;
          await this.emitToolInvocationReceipt({
            invocation_id: pending.toolCallId,
            task_id: pending.runId,
            tool_name: pending.toolName,
            args: pending.args,
            result: refusal,
            started_at: pending.requestedAt,
            completed_at: Date.now(),
            status: "denied",
          });
          yield {
            type: "tool_status" as const,
            name: pending.toolName,
            status: "done" as const,
            outcome: "denied" as const,
            result: refusal,
          };
          this.deps.discardPausedMoneyCalls?.();
          return;
        }
        // Ledger: the paused decision is proceeding — written before the call.
        this.deps.recordApprovalSatisfied?.({
          turnId: pending.turnId,
          runId: pending.runId,
          auditCallId: pending.auditCallId,
          toolName: pending.toolName,
          args: pending.args,
        });
        const dispatchedAt = Date.now();
        let result: ToolResult;
        try {
          // The approval was decided under one relay binding. Compared HERE,
          // synchronously immediately before the handler is invoked — after
          // every await and yield above — so a switch or Disconnect landing
          // anywhere in the resume (the decision sink, a consumer holding the
          // `calling` chunk) is seen. The handler is never invoked.
          const relayGeneration = pending.relayGeneration;
          if (
            relayGeneration != null &&
            this.deps.getRelayGeneration != null &&
            relayGeneration !== this.deps.getRelayGeneration()
          ) {
            result = { ...RELAY_CHANGED_RESULT };
            // Nothing will ever be minted for the paused money call.
            this.deps.discardPausedMoneyCalls?.();
          } else {
            const moneyCapability = this.deps.approvedCallCapability?.(
              pending.toolName,
              pending.args,
            );
            const call: ToolCall = {
              destination: this.deps.turnReceiptDestination?.() ?? OWNER_ACT,
              principal,
              ...(moneyCapability != null ? { moneyCapability } : {}),
              ...(relayGeneration != null ? { approvedRelayGeneration: relayGeneration } : {}),
            };
            result = await (
              toolRegistry as ToolRegistry & {
                execute(n: string, a: Record<string, unknown>, c?: ToolCall): Promise<ToolResult>;
              }
            ).execute(pending.toolName, pending.args, call);
          }
        } catch (err) {
          // Close the ledger row before re-throwing: the handler threw, so
          // the tool reports failure — an open row would read as unknown.
          this.deps.recordApprovedToolResult?.({
            turnId: pending.turnId,
            runId: pending.runId,
            auditCallId: pending.auditCallId,
            toolName: pending.toolName,
            args: pending.args,
            ok: false,
            durationMs: Date.now() - dispatchedAt,
          });
          // The approved call ran and threw: its receipt says `failed`.
          await this.emitToolInvocationReceipt({
            invocation_id: pending.toolCallId,
            task_id: pending.runId,
            tool_name: pending.toolName,
            args: pending.args,
            result: err instanceof Error ? err.message : String(err),
            started_at: dispatchedAt,
            completed_at: Date.now(),
            status: "failed",
          });
          throw err;
        }
        // The registry's outbound-sensitivity hook refused the approved call
        // (A0): it did not run — recorded DENIED (ledger, receipt, chunk).
        // So is the money guard's marked refusal (a money call not admitted,
        // e.g. a paused non-money call whose tool became R4 before resume).
        const refusedOutbound =
          isOutboundSensitivityRefusal(result) || isMoneyAdmissionRefusal(result);
        // Completion row for the decision the gate paused on — recorded
        // the moment execution returns, before sanitization can throw.
        this.deps.recordApprovedToolResult?.({
          turnId: pending.turnId,
          runId: pending.runId,
          auditCallId: pending.auditCallId,
          toolName: pending.toolName,
          args: pending.args,
          ok: refusedOutbound ? "denied" : result.ok,
          deniedReason: moneyAdmissionLedgerReason(result),
          durationMs: Date.now() - dispatchedAt,
          result,
        });

        // Sanitize through policy if available
        const check = this.deps.sanitizeToolResult(result, pending.toolName);
        const sanitized = check.result;
        if (check.injectionDetected) {
          yield {
            type: "injection_warning" as const,
            tool_name: pending.toolName,
            patterns: check.injectionPatterns!,
          };
        }

        // #493: emit the receipt beat BEFORE the done chunk — the same
        // delegation_complete-then-stray-done ordering the MCP path
        // produces, which every consumer's twin guard already handles.
        // Peek, never drain (parent-chain composition owns the drain).
        if (pending.toolName === "delegate_to_agent") {
          for (const n of this.deps.drainPaymentNotices?.() ?? []) yield n;
        }
        if (approvedStashMark != null) {
          const stashed = this.deps.delegationReceiptStash?.peekSince(approvedStashMark) ?? [];
          for (const receipt of stashed) {
            // #522 — the post-approval hire is the exact settled spend the
            // witnessed re-proposal followed; count it.
            this.settledDelegationsThisExchange.push({
              capability: receipt.tools_used?.[0] ?? "delegate_to_agent",
            });
            yield {
              type: "delegation_complete" as const,
              server: "relay",
              tool: receipt.tools_used?.[0] ?? "delegate_to_agent",
              ...(typeof receipt.task_id === "string" && typeof receipt.status === "string"
                ? {
                    receipt: {
                      task_id: receipt.task_id,
                      status: receipt.status,
                      tools_used: receipt.tools_used ?? [],
                    },
                  }
                : {}),
              full_receipt: receipt,
            };
          }
        }

        // The approved call's own receipt — this path executes outside the
        // loop, so it signs here, with the handler's verdict as status.
        await this.emitToolInvocationReceipt({
          invocation_id: pending.toolCallId,
          task_id: pending.runId,
          tool_name: pending.toolName,
          args: pending.args,
          result: sanitized.data ?? sanitized.error,
          started_at: dispatchedAt,
          completed_at: Date.now(),
          status: refusedOutbound ? "denied" : result.ok ? "completed" : "failed",
        });
        yield {
          type: "tool_status" as const,
          name: pending.toolName,
          status: "done" as const,
          outcome: refusedOutbound
            ? ("denied" as const)
            : result.ok
              ? ("completed" as const)
              : ("failed" as const),
          result: sanitized.data ?? sanitized.error,
        };
        this.deps.logToolUsed(pending.toolName, sanitized.data ?? sanitized.error);

        // Tool call + result for the continuation
        continuationPair = [
          {
            role: "assistant" as const,
            content: `[tool_use: ${pending.toolName}(${JSON.stringify(pending.args)})]`,
          },
          { role: "user" as const, content: `[tool_result: ${JSON.stringify(sanitized)}]` },
        ];
      } else {
        // The human refused: the paused money call can never be minted for.
        this.deps.discardPausedMoneyCalls?.();
        // The refused call's `denied` receipt (the approver's signed
        // ApprovalDecision above is the consent artifact; this is the
        // agent's record of the call it did not make).
        await this.emitToolInvocationReceipt({
          invocation_id: pending.toolCallId,
          task_id: pending.runId,
          tool_name: pending.toolName,
          args: pending.args,
          result: "REFUSED_BY_HUMAN",
          started_at: pending.requestedAt,
          completed_at: Date.now(),
          status: "denied",
        });
        // Record the refusal BEFORE the continuation turn runs, so a
        // re-proposal of this exact intent is short-circuited rather than
        // re-prompting the human (#433).
        const key = deniedIntentKey(pending.toolName, pending.args);
        this.deniedIntents.set(key, (this.deniedIntents.get(key) ?? 0) + 1);
        // And the exchange-scoped tool brake (#470): until the human's next
        // message, no rewording of this tool's arguments re-prompts them.
        this.deniedToolsThisExchange.add(pending.toolName);

        // Push denial into conversation history. The wording is load-bearing:
        // a neutral "denied" reads to the model as a retryable failure — the
        // same shape as a network error — so it re-plans and re-proposes the
        // identical action. A refusal is a DECISION, not a fault; say so, and
        // name the only legitimate next move (ask the human).
        continuationPair = [
          {
            role: "assistant" as const,
            content: `[tool_use: ${pending.toolName}(${JSON.stringify(pending.args)})]`,
          },
          {
            role: "user" as const,
            content: `[tool_result: ${JSON.stringify({
              ok: false,
              error: "REFUSED_BY_HUMAN",
              terminal: true,
              message:
                `The human reviewed this exact ${pending.toolName} call and refused it. ` +
                `This is a decision, not a failure — do NOT retry it, do NOT re-propose it ` +
                `with reworded arguments, and do NOT route around it with a different tool. ` +
                `Stop this line of action and tell the user plainly what you were going to do ` +
                `and that they declined, then ask what they would like instead.`,
            })}]`,
          },
        ];
      }

      // #904: the continuation's history. An OWNER resume records the pair
      // in the owner's conversation and continues over it — through the
      // same `trimmed` a normal turn uses: filtered to the tier at send
      // time, then budgeted. A FOREIGN resume continues over the pair
      // alone — that principal's turn, never the owner's history (the
      // conversation manager refuses the write anyway).
      let continuationHistory: ConversationMessage[];
      if (principal.foreign) {
        continuationHistory = [...continuationPair];
      } else {
        convo.injectIntermediateMessages(continuationPair[0], continuationPair[1]);
        continuationHistory = convo.trimmed();
      }

      // Run continuation turn with updated history. `priorTurnActions`
      // threads what THIS layer just did (executed on approval / recorded
      // the human's refusal) into the fresh loop, so its closing floor
      // can never deny the action (#521 — witnessed live 2026-08-01:
      // "I didn't take any action" after a completed $0.25 hire).
      const stream = runTurnStreaming(
        this.deps.loopDepsForTurn?.(loopDeps, principal) ?? loopDeps,
        pending.userMessage,
        {
          conversationHistory: continuationHistory,
          previousCues: this.deps.getLatestCues(),
          runId: pending.runId,
          priorTurnActions: approved
            ? { completedToolName: pending.toolName }
            : { humanRefusedToolName: pending.toolName },
        },
      );
      yield* this.processStream(stream, pending.userMessage, pending.runId, { principal });
    } finally {
      this.deps.setSpeaking(false);
      this.deps.pushStateUpdate({ processing: 0.1, attention: 0.3 });
      this._isProcessing = false;
    }
  }

  /**
   * Build, sign, and emit the human-consent decision for a resolved approval.
   * Signed by the APPROVER's device key — consent is the approver's own
   * assertion, mirroring how the worker signs its own refusal. Commits to
   * `args_hash` (never raw args), the gated `approval_id` (= tool_call_id), the
   * verdict, and the requested/resolved timestamps, so a third party can verify
   * offline that this approver consented to THIS call at THIS time.
   *
   * Best-effort and fail-open on the AUDIT side only: if the signing material
   * is absent (no device key wired) or signing throws, the resume still
   * proceeds — the decision artifact is an audit record layered on top of the
   * already-enforced gate, not the gate itself. Mirrors `onToolInvocation`.
   */
  private async signAndEmitApprovalDecision(
    pending: PendingApproval,
    approved: boolean,
  ): Promise<void> {
    const sink = this.deps.onApprovalDecision;
    if (!sink) return;
    const deviceId = this.deps.getDeviceId?.() ?? null;
    const privateKey = this.deps.getSigningPrivateKey?.() ?? null;
    const publicKey = this.deps.getSigningPublicKey?.() ?? null;
    if (!deviceId || !privateKey || !this.deps.motebitId) return;

    try {
      const argsHash = await hashToolPayload(pending.args);
      const unsigned: Omit<ApprovalDecision, "signature" | "suite"> = {
        approval_id: pending.toolCallId,
        motebit_id: this.deps.motebitId,
        device_id: deviceId,
        tool_name: pending.toolName,
        args_hash: argsHash,
        risk_level: pending.riskLevel ?? 0,
        verdict: approved ? "approved" : "denied",
        requested_at: pending.requestedAt,
        resolved_at: Date.now(),
        ...(approved ? {} : { denied_reason: "User denied this tool call." }),
        ...(pending.runId != null ? { run_id: pending.runId } : {}),
      };
      const signed = await signApprovalDecision(unsigned, privateKey, publicKey ?? undefined);
      try {
        sink(signed);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // eslint-disable-next-line no-console -- diagnostic on consumer fault
        console.warn(`[streaming] onApprovalDecision sink threw: ${msg}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // eslint-disable-next-line no-console -- diagnostic on signing fault
      console.warn(`[streaming] failed to sign approval decision: ${msg}`);
    }
  }

  /**
   * Record a single approval vote for multi-party (quorum) approval.
   * - If no quorum is configured, delegates to resumeAfterApproval (backward compat).
   * - A deny vote immediately denies (fail-closed).
   * - Duplicate votes are ignored.
   * - Quorum state is persisted in the approval store (source of truth),
   *   not held in mutable runtime memory.
   */
  async *resolveApprovalVote(approved: boolean, approverId: string): AsyncGenerator<StreamChunk> {
    // Clear timeout before checking state — prevents race where timeout
    // fires between our check and the state mutation.
    this.clearApprovalTimeout();

    if (!this._pendingApproval) {
      // Timeout already fired — approval came too late. Same #457 contract
      // as resumeAfterApproval: never a silent zero-chunk return.
      yield {
        type: "approval_expired" as const,
        tool_name: this._lastExpiredToolName ?? "unknown",
      };
      return;
    }

    // No quorum — single-approval behavior
    if (!this._pendingApproval.quorum) {
      yield* this.resumeAfterApproval(approved);
      return;
    }

    // Deny vote = immediate deny (fail-closed)
    if (!approved) {
      yield* this.resumeAfterApproval(false);
      return;
    }

    // Delegate to persistence store — it is the source of truth for quorum state.
    // Runtime is a pure observer: read from store, never mutate local quorum state.
    const approvalStore = this.deps.getApprovalStore();
    if (approvalStore) {
      const result = approvalStore.collectApproval(this._pendingApproval.toolCallId, approverId);

      if (result.met) {
        yield* this.resumeAfterApproval(true);
      }
      // Otherwise: still waiting for more votes — runtime does not touch local state
    } else {
      // Fallback for environments without persistence (tests, in-memory).
      // Still correct: single-process, single-runtime — no drift risk.
      const quorum = this._pendingApproval.quorum;
      if (quorum.collected.includes(approverId)) return;
      quorum.collected.push(approverId);
      if (quorum.collected.length >= quorum.required) {
        yield* this.resumeAfterApproval(true);
      }
    }
  }

  /**
   * Register a callback invoked when a pending approval expires.
   * Apps should use this to auto-deny and update UI (e.g. dismiss dialog, show toast).
   */
  onApprovalExpired(cb: () => void): void {
    this.approvalExpiredCallback = cb;
  }

  startApprovalTimeout(): void {
    this.clearApprovalTimeout();
    if (this.deps.approvalTimeoutMs <= 0) return;
    this.approvalTimer = setTimeout(() => {
      if (!this._pendingApproval) return;
      const expired = this._pendingApproval;
      this._pendingApproval = null;
      this.deps.discardPausedMoneyCalls?.();
      // Remembered so a late resume can NAME the tool in its
      // approval_expired chunk (#457) — the pending record is gone by then.
      this._lastExpiredToolName = expired.toolName;
      // Push denial into conversation history so LLM sees it on next turn —
      // an OWNER's approval only. The timer fires outside any turn, so the
      // per-turn foreign mark is down: a foreign principal's expired call
      // is that principal's, never the owner's history (#904).
      if (expired.foreignPrincipal !== true) {
        this.deps.conversationFor(TurnPrincipal.OWNER).injectIntermediateMessages(
          {
            role: "assistant" as const,
            content: `[tool_use: ${expired.toolName}(${JSON.stringify(expired.args)})]`,
          },
          {
            role: "user" as const,
            content: `[tool_result: {"ok":false,"error":"Approval timed out after ${this.deps.approvalTimeoutMs}ms"}]`,
          },
        );
      }
      this.deps.pushStateUpdate({ processing: 0.1, attention: 0.3 });
      this._isProcessing = false;
      // The expired call is a refusal: its `denied` receipt. The timer fires
      // outside any turn, so there is no run to abort — a durable-sink
      // rejection here is logged, never swallowed silently.
      this.emitToolInvocationReceipt({
        invocation_id: expired.toolCallId,
        task_id: expired.runId,
        tool_name: expired.toolName,
        args: expired.args,
        result: `Approval timed out after ${this.deps.approvalTimeoutMs}ms`,
        started_at: expired.requestedAt,
        completed_at: Date.now(),
        status: "denied",
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        // eslint-disable-next-line no-console -- an expired call's receipt was not recorded
        console.warn(`[streaming] expired-approval receipt not recorded: ${msg}`);
      });
      this.approvalExpiredCallback?.();
    }, this.deps.approvalTimeoutMs);
  }

  clearApprovalTimeout(): void {
    if (this.approvalTimer) {
      clearTimeout(this.approvalTimer);
      this.approvalTimer = null;
    }
  }

  /**
   * Fire the raw activity event to the live UX channel (if wired).
   * No signing, no hashing — this is the ephemeral "what the motebit
   * is doing right now" stream the slab (in virtual_browser mode)
   * consumes. Subscribers that throw are isolated from each other
   * and from the signed-receipt path.
   */
  private fireToolActivity(event: ToolActivityEvent): void {
    const sink = this.deps.onToolActivity;
    if (!sink) return;
    try {
      sink(event);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // eslint-disable-next-line no-console -- diagnostic on consumer fault
      console.warn(`[streaming] onToolActivity sink threw: ${msg}`);
    }
  }

  /**
   * Compose and sign a `ToolInvocationReceipt` for one terminal tool call,
   * with its real `status`, then deliver it: the durable sink first
   * (awaited), then the fire-and-forget invocation sink.
   *
   * Without a durable sink (`appendToolReceipt`), fail-closed means
   * silence, as before:
   *   - no `onToolInvocation` sink → drop silently (consumer opted out)
   *   - no device_id, private key, or motebit_id → drop silently (key
   *     not yet unlocked, or this deps shape predates the hook)
   *   - signing throws → log a warning and drop (never leak partial)
   *   - sink throws → log and swallow (receipt is delivered; the
   *     consumer's handler fault is theirs)
   *
   * With a durable sink, fail-closed means the turn stops: a missing key,
   * a signing fault or a sink rejection throws, so nothing downstream runs
   * as though the receipt exists.
   *
   * Hashing is via `hashToolPayload` (JCS canonical + SHA-256) on the
   * args and on the result bytes that will actually ship to the UI —
   * i.e. post-redaction. A verifier holding the same bytes recomputes
   * and matches; a verifier holding the pre-redaction bytes will not
   * match, which is the honest signal that redaction happened.
   */
  private async emitToolInvocationReceipt(params: {
    invocation_id: string;
    task_id: string | undefined;
    tool_name: string;
    args: Record<string, unknown>;
    result: unknown;
    started_at: number;
    completed_at: number;
    status: SignableToolInvocationReceipt["status"];
  }): Promise<void> {
    const sink = this.deps.onToolInvocation;
    const durable = this.deps.appendToolReceipt;
    if (!sink && !durable) return;
    const deviceId = this.deps.getDeviceId?.() ?? null;
    const privateKey = this.deps.getSigningPrivateKey?.() ?? null;
    const publicKey = this.deps.getSigningPublicKey?.() ?? null;
    if (!deviceId || !privateKey || !this.deps.motebitId) {
      if (durable) {
        throw new Error(
          `tool receipt for ${params.tool_name} cannot be signed (no signing identity); the durable receipt sink requires one`,
        );
      }
      return;
    }

    let signed: SignableToolInvocationReceipt;
    try {
      const argsHash = await hashToolPayload(params.args);
      const resultHash = await hashToolPayload(params.result === undefined ? null : params.result);
      const unsigned: Omit<SignableToolInvocationReceipt, "signature" | "suite"> = {
        invocation_id: params.invocation_id,
        task_id: params.task_id ?? params.invocation_id,
        motebit_id: this.deps.motebitId,
        device_id: deviceId,
        tool_name: params.tool_name,
        started_at: params.started_at,
        completed_at: params.completed_at,
        status: params.status,
        args_hash: argsHash,
        result_hash: resultHash,
        invocation_origin: "ai-loop",
      };
      signed = await signToolInvocationReceipt(unsigned, privateKey, publicKey ?? undefined);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (durable) {
        throw new Error(`tool receipt for ${params.tool_name} could not be signed: ${msg}`, {
          cause: err,
        });
      }
      // Signing failure: no partial artifact leaks. Log and drop.
      // eslint-disable-next-line no-console -- diagnostic on sign fault
      console.warn(`[streaming] tool-invocation-receipt sign failed: ${msg}`);
      return;
    }
    // Durable first, awaited: a rejection propagates and stops the turn.
    if (durable) await durable(signed);
    if (sink) {
      try {
        sink(signed);
      } catch (err) {
        // The sink is a consumer's handler; its failure must not
        // poison the streaming generator. Log and move on.
        const msg = err instanceof Error ? err.message : String(err);
        // eslint-disable-next-line no-console -- diagnostic on consumer fault
        console.warn(`[streaming] onToolInvocation sink threw: ${msg}`);
      }
    }
  }
}
