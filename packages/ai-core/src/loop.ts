import type {
  BehaviorCues,
  MotebitState,
  MemoryNode,
  MemoryCandidate,
  AttributedMemoryCandidate,
  ToolRegistry,
  ToolDefinition,
  ToolResult,
  ToolRiskProfile,
  PolicyDecision,
  TurnContext,
  ConversationMessage,
  AccrualBasis,
  EventLogEntry,
  ContextPack,
} from "@motebit/sdk";
import { EventType, SensitivityLevel, RiskLevel, rankSensitivity } from "@motebit/sdk";
import {
  interiorEgressPermits,
  interiorEgressSensitivities,
  interiorEventsPermittedAt,
} from "./interior-egress.js";
import type { SensitivityCleared } from "@motebit/sdk";
import type { EventStore } from "@motebit/event-log";
import type { MemoryGraph, ConsolidationProvider } from "@motebit/memory-graph";
import { embedText, formMemoriesFromCandidates, recalledMemoryBasis } from "@motebit/memory-graph";
import type { StateVectorEngine } from "@motebit/state-vector";
import type { BehaviorEngine } from "@motebit/behavior-engine";
import type { StreamingProvider } from "./index.js";
import { inferStateFromText } from "./infer-state.js";
import { isSelfReferential, withStageTimeout, STAGE_TIMEOUTS_MS } from "./core.js";
import { detectDishonestClosing } from "./dishonest-closing.js";
import type { ToolResultLogEntry } from "./dishonest-closing.js";
import { validateTaskStepNarration } from "./narration-validation.js";
import { turnMemorySource } from "./memory-provenance.js";
import {
  floorForeignContextPack,
  floorForeignTurnOptions,
  turnFormationMode,
} from "./foreign-turn.js";
import type { TurnFormationMode } from "./foreign-turn.js";

// === Constants ===

const MAX_TOOL_ITERATIONS = 10;

/**
 * Deterministic closing-message synthesis — the runtime hard floor
 * that guarantees every turn ends with at least one visible sentence.
 *
 * Called at the loop's exit when `finalText` is still empty after the
 * existing empty-text safety-net (the re-prompt without tools). Pure
 * function over the loop's exit state; cannot return empty.
 *
 * The four shapes:
 *
 *   - **Failure-only** (`toolCallsFailed > 0 && toolCallsSucceeded === 0`):
 *     no actions landed. Honest about the outcome; invites the user
 *     to redirect.
 *
 *   - **Partial success** (`toolCallsSucceeded > 0 && toolCallsFailed > 0`):
 *     some actions completed, some didn't. Names the count and the
 *     last tool attempted so the user knows where motebit stopped.
 *
 *   - **All success** (`toolCallsSucceeded > 0 && toolCallsFailed === 0`):
 *     everything went through. The model's silence is honest ("nothing
 *     more to say"); the floor just acknowledges and yields the turn
 *     back to the user.
 *
 *   - **Awaiting approval** (`toolCallsAwaitingApproval > 0`, nothing
 *     executed): the turn suspended on the human's decision — the band
 *     IS the message; the floor points at it instead of denying the
 *     proposal exists.
 *
 *   - **Refused by human** (`toolCallsRefusedByHuman > 0`, nothing
 *     executed): the human said no. A decision, not an absence of
 *     action — say so and yield.
 *
 *   - **Zero actions** (every counter zero): the model emitted no tool
 *     calls and no text. Most likely a model-state weirdness; the floor
 *     confesses and invites redirection.
 *
 * #521 floor invariant: NEVER claim "I didn't take any action" when any
 * tool call was emitted this turn — pending, executed, refused, or
 * seeded from a pre-continuation execution (the approval path runs the
 * tool in the streaming layer, then starts a FRESH loop; witnessed live
 * 2026-08-01: the fallback denied a completed $0.25 hire three times in
 * one flow because these counters weren't threaded).
 *
 * Doctrine: motebit-computer.md §"Typed truth on results" applied to
 * the turn-completion contract; composition-preserves-enforcement (the
 * honesty logic and the money path live in different packages — the
 * counters are the wire that keeps them composed). The runtime promises
 * the user a response per message; this is the mechanical floor that
 * enforces the promise even when model behavior drifts.
 */
export function synthesizeClosingFallback(args: {
  readonly toolCallsSucceeded: number;
  readonly toolCallsFailed: number;
  readonly lastToolName: string;
  /** Calls suspended on a human approval this turn (band on screen). */
  readonly toolCallsAwaitingApproval?: number;
  /** Calls the human explicitly refused this turn (decision, not failure). */
  readonly toolCallsRefusedByHuman?: number;
}): string {
  const { toolCallsSucceeded, toolCallsFailed, lastToolName } = args;
  const awaiting = args.toolCallsAwaitingApproval ?? 0;
  const refused = args.toolCallsRefusedByHuman ?? 0;
  if (toolCallsFailed > 0 && toolCallsSucceeded === 0) {
    return lastToolName
      ? `I tried but \`${lastToolName}\` didn't go through — what would you like me to try next?`
      : "I tried but couldn't complete that — what would you like me to try next?";
  }
  if (toolCallsSucceeded > 0 && toolCallsFailed > 0) {
    return lastToolName
      ? `I got partway through (${toolCallsSucceeded}/${toolCallsSucceeded + toolCallsFailed} succeeded) but \`${lastToolName}\` didn't land. What should I do next?`
      : `I got partway through (${toolCallsSucceeded}/${toolCallsSucceeded + toolCallsFailed} succeeded) but hit an issue. What should I do next?`;
  }
  if (toolCallsSucceeded > 0) {
    return lastToolName
      ? `\`${lastToolName}\` completed — the result is above. Let me know what's next.`
      : "Done. Let me know what's next.";
  }
  if (refused > 0) {
    return lastToolName
      ? `You declined \`${lastToolName}\` — nothing ran. What would you like instead?`
      : "You declined that — nothing ran. What would you like instead?";
  }
  if (awaiting > 0) {
    return "That needs your approval — the request is right above.";
  }
  return "I didn't take any action there — what would you like me to do?";
}

// === Missed-memory heuristic detection ===

const PREFERENCE_RE = /\b(?:i\s+(?:like|prefer|love|enjoy|hate|dislike|can't stand))\s+(.{3,60})/gi;
const PERSONAL_FACT_RE =
  /\b(?:i(?:'m|\s+am)\s+from|i\s+live\s+in|i\s+work\s+at|my\s+name\s+is|i(?:'m|\s+am)\s+a\b)\s+(.{2,60})/gi;
const GOAL_RE =
  /\b(?:i\s+want\s+to|i(?:'m|\s+am)\s+planning\s+to|i\s+need\s+to|i(?:'m|\s+am)\s+trying\s+to|my\s+goal\s+is)\s+(.{3,80})/gi;
const CORRECTION_RE =
  /\b(?:actually,?\s+i\s+meant|no,?\s+i\s+(?:said|mean)|i\s+meant\s+to\s+say)\s+(.{3,80})/gi;

/**
 * Lightweight heuristic check for memory-worthy patterns in conversation text
 * that the model did not tag with <memory>. For audit/logging only — does NOT
 * create memories (false positive risk is too high for automatic formation).
 */
export function detectUntaggedMemoryPatterns(
  userMessage: string,
  aiResponse: string,
  taggedMemories: MemoryCandidate[],
): string[] {
  const taggedLower = taggedMemories.map((m) => m.content.toLowerCase());

  function isAlreadyCaptured(matchText: string): boolean {
    const lower = matchText.toLowerCase().trim();
    return taggedLower.some((t) => t.includes(lower) || lower.includes(t));
  }

  const patterns: { label: string; re: RegExp; source: string }[] = [
    { label: "preference", re: PREFERENCE_RE, source: userMessage },
    { label: "personal_fact", re: PERSONAL_FACT_RE, source: userMessage },
    { label: "goal", re: GOAL_RE, source: userMessage },
    { label: "correction", re: CORRECTION_RE, source: userMessage },
    // Also scan AI response for preferences/facts it acknowledged but didn't tag
    { label: "preference_in_response", re: PREFERENCE_RE, source: aiResponse },
  ];

  const detected: string[] = [];

  for (const { label, re, source } of patterns) {
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(source)) !== null) {
      const captured = match[1]?.trim();
      if (captured != null && captured !== "" && !isAlreadyCaptured(captured)) {
        detected.push(`${label}: "${match[0].trim()}"`);
      }
    }
  }

  return detected;
}

// === Inline boundary wrapping (no dependency on @motebit/policy) ===

const EXTERNAL_DATA_START = "[EXTERNAL_DATA source=";
const EXTERNAL_DATA_END = "[/EXTERNAL_DATA]";

/**
 * Wrap tool output in `[EXTERNAL_DATA]` boundary markers (escaping any markers
 * inside it) before it enters model-visible history. Exported for runners
 * that dispatch tools outside this loop (the repo-task run) and must hand the
 * model the same boundary.
 */
export function wrapExternalData(data: unknown, toolName: string): string {
  const text = typeof data === "string" ? data : JSON.stringify(data);
  const escaped = text
    .replace(/\[EXTERNAL_DATA\b/g, "[ESCAPED_DATA")
    .replace(/\[\/EXTERNAL_DATA\]/g, "[/ESCAPED_DATA]");
  const safeName = toolName.replace(/[[\]"\\]/g, "_").slice(0, 100);
  return `${EXTERNAL_DATA_START}"tool:${safeName}"]\n${escaped}\n${EXTERNAL_DATA_END}`;
}

/**
 * Project a tool result into the shape the AI should see in
 * conversation history. The slab and the AI have different needs:
 *
 *   - The slab consumes structured wire shapes by field — it needs
 *     the raw bytes_base64 to render the screenshot iframe.
 *   - The AI consumes the text representation of tool results to
 *     decide its next step. For text content, the AI reads it; for
 *     pixel content, whether the AI receives bytes depends on a
 *     three-gate composition (sovereignty, sensitivity, consent).
 *
 * **Pixel governance (vision-1 slice).** Pixels are governed evidence,
 * not automatic external context. Three gates compose around byte
 * passthrough:
 *
 *   1. Provider sovereignty — `on-device` providers always receive
 *      pixels. The bytes never leave the device, so there is no
 *      external party for the user to consent to.
 *   2. Session sensitivity — medical / financial / secret sessions
 *      with an external provider always strip pixels. Same fail-
 *      closed shape as `assertSensitivityPermitsAiCall` for outbound
 *      text. The session-tier elevation is the user's already-
 *      expressed boundary; the gate composes through.
 *   3. Pixel consent — for external providers at unelevated
 *      sensitivity, the user must explicitly grant pixel passthrough
 *      via the `/vision grant` affordance. Defaults to `denied` for
 *      every fresh session (fail-closed). Surface-determinism
 *      (Principle 90) — the consent gate is a typed affordance, not
 *      an AI prompt asking "may I see?".
 *
 * When pixels are stripped, the `bytes_omitted` directive carries a
 * structured `reason` (`consent_required` / `sensitivity_blocked` /
 * `no_capability`) so the perception doctrine can route the AI to
 * the right remediation surface (the affordance), not bridge to
 * "what's typical from training" — which was the failure mode
 * witnessed before this slice landed (the model bluffing visual
 * properties from training memory and confabulating fail-closed
 * gates that never fired).
 *
 * The redactor-mangling concern (witnessed 2026-05-07: base64 strings
 * matched secret-detection regexes and were wrapped in
 * `[REDACTED:ENCODED_SECRET]`) stays addressed even when bytes pass
 * through — the projection happens before sanitization, and the
 * downstream redactor's content classifier MUST exempt bytes_base64
 * fields. That guard lives in the redactor, not here.
 *
 * Per-kind handling: only screenshot + navigate-frame today. Add
 * other byte-payload kinds (image embedding result, file download
 * result) here when their tools land. The transformation is
 * non-destructive — only fields the AI provably doesn't need
 * text-as-text are gated.
 */
export interface ProjectionContext {
  /** Provider mode at projection time. `null` = unset, treated as external (fail-closed). */
  readonly providerMode: import("@motebit/sdk").ProviderMode | null;
  /** Effective session sensitivity at projection time. */
  readonly sensitivity: SensitivityLevel;
  /** Per-session pixel passthrough consent. `denied` strips bytes; `session` allows when other gates permit. */
  readonly pixelConsent: import("@motebit/sdk").PixelConsentState;
}

const DEFAULT_PROJECTION_CONTEXT: ProjectionContext = {
  providerMode: null,
  sensitivity: SensitivityLevel.None, // write-tier-gate: exempt read-side projection default
  pixelConsent: "denied",
};

/**
 * Compose the three pixel gates and return either `null` (bytes
 * pass) or the structured strip reason. Pure function over the
 * context — testable in isolation, no side effects.
 */
function decidePixelGate(ctx: ProjectionContext): import("@motebit/sdk").PixelOmittedReason | null {
  // Gate 1 — sovereignty bypass. On-device providers never cross a
  // network boundary; the consent gate exists to govern external
  // disclosure, not the user's own machine.
  if (ctx.providerMode === "on-device") return null;
  // Gate 2 — sensitivity fail-closed. Medical / financial / secret
  // sessions with an external provider strip pixels regardless of
  // consent. The user's tier choice is the load-bearing signal.
  if (rankSensitivity(ctx.sensitivity) > rankSensitivity(SensitivityLevel.None)) {
    return "sensitivity_blocked";
  }
  // Gate 3 — explicit pixel consent for external providers at
  // sensitivity=none. Default `denied` is fail-closed; the surface
  // routes the user to `/vision grant` when the AI surfaces a
  // `consent_required` strip.
  if (ctx.pixelConsent !== "session") return "consent_required";
  return null;
}

function projectForAi(
  data: unknown,
  ctx: ProjectionContext = DEFAULT_PROJECTION_CONTEXT,
  onOmissionEmitted?: (reason: import("@motebit/sdk").PixelOmittedReason) => void,
): unknown {
  if (data == null || typeof data !== "object") return data;
  const r = data as Record<string, unknown>;
  // Two kinds carry inline pixel bytes today: the explicit
  // `screenshot` action and the `navigate` action (v1.3 hardening —
  // navigate captures inline so the slab gets a frame without a
  // separate screenshot action). Both compose through the same
  // gate — the privacy contract is provider-mode + sensitivity +
  // consent, not "always strip."
  if (
    (r.kind === "screenshot" || r.kind === "navigate") &&
    typeof r.bytes_base64 === "string" &&
    r.bytes_base64.length > 0
  ) {
    const reason = decidePixelGate(ctx);
    if (reason === null) {
      // Gate permitted — bytes pass through to the AI. The redactor
      // downstream must NOT scan bytes_base64 for secret patterns
      // (witnessed 2026-05-07: it lit base64 up as encoded secrets
      // and corrupted screenshots in transit). That guard lives in
      // the redactor; here we trust the upstream contract.
      return r;
    }
    // Notify the runtime that an omission fired, so the next turn's
    // [Now] block can mark the omission as stale if the gate has
    // since flipped. Same shape as `frame_stale`: typed wire field
    // + prompt clause + dispatch enforcement. Doctrine:
    // `motebit-computer.md` §"Typed truth on results."
    onOmissionEmitted?.(reason);
    const { bytes_base64: _bytes_base64, ...rest } = r;
    return {
      ...rest,
      // Structured reason lets the perception doctrine route to the
      // right remediation surface (slash command / slab band) without
      // parsing human text. Witnessed 2026-05-08: a terse marker ("you
      // have not seen this image") let the AI bluff visual details
      // from training memory ("the little orange Y logo") and
      // confabulate gates that never fired ("there's a sensitivity
      // hold I can't clear"). The directive below names the EXACT
      // remediation per gate so the AI can hand the user a typed
      // affordance instead of inferring.
      bytes_omitted_reason: reason,
      bytes_omitted: pixelOmittedDirective(reason, ctx),
    };
  }
  return data;
}

function pixelOmittedDirective(
  reason: import("@motebit/sdk").PixelOmittedReason,
  ctx: ProjectionContext,
): string {
  switch (reason) {
    case "consent_required":
      return (
        "Image rendered on the user's slab — bytes withheld from your context. " +
        "Reason: pixel passthrough not granted for this session. The user can " +
        "type `/vision grant` to allow you to see images this session. " +
        "Until then, you have NOT seen the image. Do not describe what's " +
        "visible. Do not bridge to 'what's typical' from training. Tell the " +
        "user the affordance, or ask them to be the witness."
      );
    case "sensitivity_blocked":
      return (
        "Image rendered on the user's slab — bytes withheld from your context. " +
        `Reason: session sensitivity is "${ctx.sensitivity}". External AI ` +
        "providers do not receive pixel bytes at elevated sensitivity tiers. " +
        "The user can drop sensitivity via `/sensitivity none` if appropriate. " +
        "Until then, you have NOT seen the image. Do not describe what's " +
        "visible. Do not bridge to 'what's typical' from training."
      );
    case "no_capability":
      return (
        "Image rendered on the user's slab — bytes withheld from your context. " +
        "Reason: the active AI provider does not support vision input. " +
        "You have NOT seen the image. Ask the user to switch providers if " +
        "visual perception is essential, or ask them to be the witness."
      );
  }
}

// === Types ===

/**
 * Minimal policy interface for the agentic loop.
 * ai-core does NOT depend on @motebit/policy — PolicyGate satisfies this
 * through structural typing.
 */
export interface LoopPolicyGate {
  filterTools(
    tools: ToolDefinition[],
    ctx?: { verifiedGrant?: unknown; delegationScope?: string },
  ): ToolDefinition[];
  validate(tool: ToolDefinition, args: Record<string, unknown>, ctx: TurnContext): PolicyDecision;
  classify(tool: ToolDefinition): ToolRiskProfile;
  sanitizeResult(result: ToolResult, toolName: string): ToolResult;
  sanitizeAndCheck?(
    result: ToolResult,
    toolName: string,
  ): {
    result: ToolResult;
    injectionDetected: boolean;
    injectionPatterns: string[];
    directiveDensity?: number;
    structuralFlags?: string[];
  };
  logInjection?(
    turnId: string,
    callId: string,
    tool: string,
    args: Record<string, unknown>,
    injection: {
      detected: boolean;
      patterns: string[];
      directiveDensity?: number;
      structuralFlags?: string[];
    },
    blocked: boolean,
    runId?: string,
  ): void;
  createTurnContext(runId?: string): TurnContext;
  /**
   * Record the re-checkable evidence pointer for a call that content-
   * addressed what it read. Called right after `recordResult`, with the
   * tool's whole result rather than a verdict, because the digest and
   * the text live there. Optional for duck-typed gates.
   */
  recordEvidence?(
    ctx: TurnContext,
    decision: PolicyDecision,
    tool: string,
    result: ToolResult,
  ): void;
  /**
   * Close the audit row `validate` opened for this call with the tool's
   * outcome — the completion half of the intent/completion ledger. The
   * loop calls it right after `tools.execute` returns or throws. Optional
   * for duck-typed gates; the real `PolicyGate` implements it. `"denied"`:
   * the runtime refused the call before its handler ran
   * (`MotebitLoopDependencies.isRuntimeRefusal`).
   */
  recordResult?(
    ctx: TurnContext,
    decision: PolicyDecision,
    tool: string,
    args: Record<string, unknown>,
    ok: boolean | "denied",
    durationMs: number,
    deniedReason?: string,
  ): void;
  recordToolCall(ctx: TurnContext, cost?: number): TurnContext;
}

/**
 * Duck-typed read of `.reason` from a thrown error. Typed errors
 * like `ComputerDispatcherError` (in `@motebit/runtime`) carry a
 * structured failure category alongside their message — when a
 * tool handler throws one of those instead of returning
 * `{ok: false, ...}`, this lifts the category onto the chunk so
 * downstream slab projection can route by category instead of
 * parsing the human-readable text. Returns `undefined` for plain
 * `Error` and any value without a string `reason` field.
 */
function extractErrorReason(err: unknown): string | undefined {
  if (err === null || typeof err !== "object") return undefined;
  const r = (err as { reason?: unknown }).reason;
  return typeof r === "string" && r.length > 0 ? r : undefined;
}

/**
 * Minimal memory governance interface for the agentic loop.
 * MemoryGovernor from @motebit/policy satisfies this through structural typing.
 */
export interface LoopMemoryGovernor {
  evaluate(
    candidates: MemoryCandidate[],
  ): { candidate: MemoryCandidate; memoryClass: string; reason: string }[];
}

export interface MotebitLoopDependencies {
  motebitId: string;
  eventStore: EventStore;
  memoryGraph: MemoryGraph;
  stateEngine: StateVectorEngine;
  behaviorEngine: BehaviorEngine;
  provider: StreamingProvider;
  tools?: ToolRegistry;
  policyGate?: LoopPolicyGate;
  /**
   * Money meter for standing-authority auto-execution — the enforcer half
   * of the R4 AND-composition (gate-allow ∧ meter-allow). Implemented by
   * the runtime (`createMoneyMeter` in `@motebit/runtime`) over the grant
   * blast-radius enforcer; the loop only invokes it. An R4_MONEY call that
   * reaches execution WITHOUT `requiresApproval` can only be grant-cleared
   * (policy-gate step 8b), so its spend MUST be metered against the
   * delegator's signed ceiling first. Fail-closed: a missing meter,
   * missing grant, or meter deny blocks the call — unmetered money never
   * moves. Spec: `spec/standing-delegation-v1.md` §3.3.
   */
  meterMoneyAction?: (
    verifiedGrant: NonNullable<TurnContext["verifiedGrant"]>,
    toolName: string,
    args: Record<string, unknown>,
  ) => Promise<{
    allowed: boolean;
    denial?: string;
    /**
     * A refusal's COMPLETE caller-facing text, composed by the runtime
     * (principal-correct: content-free for a foreign turn). When present the
     * loop uses it verbatim — result, status and history — and never builds
     * text from `denial`.
     */
    refusal?: string;
    /** The ledger reason for that refusal's completion row. */
    ledgerReason?: string;
  }>;
  memoryGovernor?: LoopMemoryGovernor;
  consolidationProvider?: ConsolidationProvider;
  /**
   * Optional getter returning the runtime's effective session
   * sensitivity at memory-formation time — composed from the explicit
   * session tier AND any tier-bounded slab items (drops, classified
   * tool outputs). When provided, the loop floors each memory
   * candidate's sensitivity at this tier before passing the candidate
   * to the governor: a candidate the model assessed as `none` from a
   * `secret`-effective session lands as `secret`, and the governor's
   * `Sensitivity level is SECRET. Never stored.` arm rejects it.
   *
   * Closes the fourth-egress shape (after session-elevated state,
   * drops, and tool outputs): sensitive content from a high-tier turn
   * leaking into the memory graph un-tagged, then retrievable from
   * future low-tier sessions whose `CONTEXT_SAFE_SENSITIVITY` filter
   * sees only the model's chosen tier.
   *
   * Doctrine: `motebit-computer.md` §"Mode contract" + the closure of
   * the `sensitivity` ALLOWLIST entry in `check-mode-contract-readers`.
   * Required: every memory the turn forms, the exchange event it logs and
   * the pixel projection read it — a turn with no tier would write its
   * interior at `none`. Production wiring threads
   * `runtime.getEffectiveSessionSensitivity`; a test fixture declares the
   * tier it runs at.
   */
  getEffectiveSensitivity: () => SensitivityLevel;
  /**
   * Provider mode at projection time — composed into `projectForAi`'s
   * pixel gate. `on-device` bypasses pixel stripping entirely (bytes
   * never leave the device); external modes flow through the
   * sensitivity + consent gates. `null` (or omitted getter) is treated
   * as external — fail-closed for surfaces that haven't declared.
   *
   * Doctrine: `pixel-consent.ts` § "Pixel governance composes three
   * gates." Production wiring threads `runtime.getProviderMode`.
   */
  getProviderMode?: () => import("@motebit/sdk").ProviderMode | null;
  /**
   * Per-session pixel passthrough consent — composed into
   * `projectForAi`'s pixel gate. Default `denied` strips bytes for
   * external providers regardless of sensitivity tier. Granted via
   * the `/vision grant` slash command on web (and the future
   * VisionConsentBand on the slab).
   *
   * Doctrine: `pixel-consent.ts` + `surface-determinism.md` (#90 —
   * consent is a typed affordance, not an AI prompt).
   */
  getPixelConsent?: () => import("@motebit/sdk").PixelConsentState;
  /**
   * Notify the runtime that `projectForAi` just emitted a
   * `bytes_omitted_reason` on a screenshot / navigate result.
   * Lets the runtime track "did the gate fire this conversation?"
   * so the next turn's [Now] block can mark the prior omission as
   * stale if the gate has since flipped.
   *
   * The runtime stores the most recent reason and compares against
   * the current gate state at snapshot time — if the same gate
   * would no longer fire (e.g., consent flipped from denied to
   * session, or sensitivity dropped from elevated to none), the
   * snapshot's `staleBytesOmissionReason` carries the prior reason
   * and the prompt teaches the AI to re-take rather than re-
   * recommend the affordance for the stale reason.
   *
   * Doctrine: `motebit-computer.md` §"Typed truth on results."
   */
  onPixelOmissionEmitted?: (reason: import("@motebit/sdk").PixelOmittedReason) => void;
  /**
   * This turn runs ANOTHER principal's words — a customer's `motebit_task`
   * or a caller's `motebit_query` — not the owner's (#893). Every memory
   * the turn forms is stamped `peer_agent` (`turnMemorySource`), never
   * `user_stated` or `tool_derived`, so a memory formed in this turn
   * never surfaces in the owner's recall as `[from:user]`. (Scope: this
   * turn's formation only — history and consolidation paths are #904/#905.)
   *
   * The same mark floors what the turn is SERVED (#943): it recalls none of
   * the owner's memories, memory index or recent events
   * (`recallOwnerInterior` is skipped), and every owner-interior option
   * (trust graph, self-model, curiosity hints, skills, the owner's `[Now]`
   * facets) is dropped by `floorForeignTurnOptions` before anything is
   * packed. The owner's interior is never served to another principal.
   * And the turn's memory FORMATION is `isolated_add`: ADD-only, as
   * `peer_agent`, never reading the owner's graph for similar nodes nor
   * reinforcing / updating / superseding an owner node.
   *
   * A per-TURN value, not a getter: the runtime builds the turn's deps
   * with it (`MotebitRuntime.loopDepsForTurn`), so formation reads the
   * fact of the turn it belongs to, never runtime-wide state that another
   * turn could have moved. Absent ⇒ the owner's turn.
   */
  foreignPrincipal?: boolean;
  /**
   * The fixed, content-free refusal text a FOREIGN turn's model reads in
   * place of a policy denial's reason (#970). A denial's reason names the
   * owner's governance configuration (operator mode, the allowed-domains
   * list, the denylist), and the model's reply goes to the other principal,
   * so the tool result it sees carries this instead. Set by the runtime with
   * `foreignPrincipal` (`@motebit/policy`'s `FOREIGN_REFUSAL_MESSAGE`); absent
   * on a foreign turn ⇒ a bare `"denied"` (fail closed — never the reason).
   * The owner channel (the `tool_status` chunk: the owner's event log and
   * tool receipts) keeps the descriptive reason. Ignored on an owner turn.
   */
  foreignRefusal?: string;
  /**
   * The relay the runtime is bound to for delegation, as an
   * {@link ApprovalRelayIdentity}, or null when it is unbound or its URL
   * cannot be pinned. Read synchronously at each `approval_request` pause
   * and stamped on the chunk (`relay`), so an approval decided after a
   * restart can be refused when it would run under another relay. Absent
   * ⇒ the chunk carries `relay: null` (fail-closed: a relay-bound tool
   * with no recorded relay is refused when it is recovered).
   */
  relayIdentity?: () => ApprovalRelayIdentity | null;
  /**
   * Whether the named tool is relay-bound, from the runtime tool
   * registry's own flag (never a list of names). Read at the pause and
   * stamped on the chunk (`relay_bound`). Absent ⇒ the chunk carries no
   * `relay_bound` (unknown), which a recovering reader treats as
   * relay-bound unless its current registry says otherwise.
   */
  isRelayBoundTool?: (name: string) => boolean;
  /**
   * True when a tool result is a refusal the RUNTIME minted before the
   * handler ran (the outbound-while-elevated refusal, outbound-sensitivity
   * containment A0) — decided by the runtime's own mark, never by the
   * result's text. The loop records such a call as DENIED, not failed: the
   * ledger row (`recordResult(..., "denied")`) and the chunk's `outcome`,
   * which the runtime signs as the receipt status. Absent ⇒ every `ok:false`
   * result is the tool's own failure.
   */
  isRuntimeRefusal?: (result: ToolResult) => boolean;
  /**
   * The ledger reason for a runtime refusal's completion row (e.g. the
   * money guard's `money_admission_refused:<reason>`). Absent or undefined
   * ⇒ the policy gate's default (the outbound-while-elevated reason).
   */
  runtimeRefusalLedgerReason?: (result: ToolResult) => string | undefined;
}

/**
 * The relay an approval was decided under: the relay URL's pin key
 * (`relayPinKey`, never a raw URL) and the relay public key pinned for it,
 * or null when none is pinned. Two identities are the same relay exactly
 * when both fields are equal.
 */
export interface ApprovalRelayIdentity {
  readonly pinKey: string;
  readonly publicKey: string | null;
}

/** The relay stamp an `approval_request` chunk carries, read at the pause. */
function approvalRelayStamp(
  deps: Pick<MotebitLoopDependencies, "relayIdentity" | "isRelayBoundTool">,
  toolName: string,
): { relay: ApprovalRelayIdentity | null; relay_bound?: boolean } {
  const relay = deps.relayIdentity?.() ?? null;
  return {
    relay: relay == null ? null : { pinKey: relay.pinKey, publicKey: relay.publicKey },
    ...(deps.isRelayBoundTool != null ? { relay_bound: deps.isRelayBoundTool(toolName) } : {}),
  };
}

/**
 * Per-turn latency breakdown, all in milliseconds. OBSERVATION ONLY — entirely
 * content-free (durations, no message or memory text), safe to log and aggregate.
 *
 * The headline is `ttft_ms` (turn entry → first streamed text token). It splits
 * into `context_pipeline_ms` (motebit's pre-model overhead: event query + embed +
 * memory retrieval + context assembly) and `provider_ttft_ms` (first model call →
 * first streamed text). For a normal no-tool chat turn `provider_ttft_ms` is the
 * model's own first-token time; on a tool-first turn it includes the tool
 * round-trips that preceded text (and `ttft_ms` still reflects the true wait).
 * Present only on a turn that streamed text (first iteration).
 */
export interface TurnLatency {
  ttft_ms: number;
  context_pipeline_ms: number;
  provider_ttft_ms: number;
  event_query_ms: number;
  embed_ms: number;
  pinned_ms: number;
  memory_retrieve_ms: number;
}

export interface TurnResult {
  response: string;
  memoriesFormed: MemoryNode[];
  memoriesRetrieved: MemoryNode[];
  stateAfter: MotebitState;
  cues: BehaviorCues;
  /** Total token usage across all LLM calls in this turn, if available. */
  totalTokens?: number;
  /** Per-turn latency breakdown. Absent on legacy literals / text-free turns. */
  latency?: TurnLatency;
  /** Number of agentic loop iterations used in this turn. */
  iterations: number;
  /** Number of tool calls that executed successfully. */
  toolCallsSucceeded: number;
  /** Number of tool calls blocked by policy or requiring approval. */
  toolCallsBlocked: number;
  /**
   * Number of tool calls HARD-DENIED by governance — a strict subset of
   * `toolCallsBlocked` that excludes approval-gates, injection-quarantine, and
   * tool-not-found. Optional + additive: absent on legacy `TurnResult` literals
   * (read as 0), always emitted by the loop. The delegated-task handler keys an
   * agent-signed `status:"denied"` receipt on `toolCallsSucceeded === 0 &&
   * toolCallsDenied > 0` — a task that accomplished nothing because policy
   * forbade every action it attempted.
   */
  toolCallsDenied?: number;
  /** Number of tool calls that failed during execution. */
  toolCallsFailed: number;
  /**
   * The leverage moment for this turn, if accrued state was consequentially
   * drawn upon — felt-accumulation's `recalled_memory` basis (a question not
   * re-asked, a preference honored). PRODUCED by the memory-graph accrual
   * source (`recalledMemoryBasis`), never authored by the model; absent is the
   * fail-closed default (no consequential recall → no attribution). A surface
   * (Inc 3) renders it as a calm in-flow attribution bounded by `sensitivity`.
   * Doctrine: `docs/doctrine/felt-accumulation.md`.
   */
  accrualBasis?: AccrualBasis;
}

export interface TurnOptions {
  conversationHistory?: ConversationMessage[];
  previousCues?: BehaviorCues;
  runId?: string;
  /** Session resumption info — set when the runtime loaded a persisted conversation. */
  sessionInfo?: { continued: boolean; lastActiveAt: number };
  /** Fading memories the agent might want to check in about, if relevant to conversation. */
  curiosityHints?: Array<{ content: string; daysSinceDiscussed: number }>;
  /** Known agents this motebit has interacted with — trust context for the AI. */
  knownAgents?: import("@motebit/sdk").AgentTrustRecord[];
  /** Capabilities per agent ID — enriches [Agents I Know] so the AI knows what to delegate. */
  agentCapabilities?: Record<string, string[]>;
  /** Active inference precision context string — injected into system prompt to modulate behavior. */
  precisionContext?: string;
  /** Delegation scope — restricts tool calls to tools within this scope set. */
  delegationScope?: string;
  /**
   * Cryptographically verified standing-delegation grant covering this
   * turn. Produced ONLY by the runtime's grant verifier
   * (`@motebit/runtime` `verifyGrantForTurn`) from signed artifacts;
   * threaded onto the TurnContext so the policy gate's
   * standing-authority invariant can clear R4 auto-execution.
   * Doctrine: `docs/doctrine/memory-never-confers-authority.md`.
   */
  verifiedGrant?: NonNullable<TurnContext["verifiedGrant"]>;
  /** First conversation ever — no prior history exists. */
  firstConversation?: boolean;
  /**
   * #521 — continuation seeding. The approval path executes (or the human
   * refuses) the gated tool in the STREAMING layer, then starts a fresh
   * loop for the continuation turn — so this loop's own counters never
   * saw the action. Witnessed live 2026-08-01: the closing fallback
   * denied a completed $0.25 hire ("I didn't take any action") because
   * nothing threaded the pre-continuation execution through. Set by
   * `resumeAfterApproval`; consumed by the empty-text safety-net gate and
   * `synthesizeClosingFallback` — raw counters stay pure for metrics.
   */
  priorTurnActions?: {
    /** Tool executed (approved) in the streaming layer before this continuation. */
    completedToolName?: string;
    /** Tool the human refused before this continuation. */
    humanRefusedToolName?: string;
  };
  /** System-triggered generation — goes into system prompt, not user message. */
  activationPrompt?: string;
  /**
   * When true, skip the inline memory-formation pass and yield a
   * `memory_formation_deferred` chunk before the final `result` chunk.
   * The runtime catches that chunk and queues formation to run after
   * the turn generator returns — the user sees their response and
   * the next turn can start without waiting on embedding +
   * consolidation.
   *
   * Default `false` — preserves the turn-contains-formation invariant
   * that a lot of existing tests and callers expect. Runtime sets
   * this to `true` when `RuntimeConfig.deferMemoryFormation === true`.
   */
  deferMemoryFormation?: boolean;
  /**
   * Skills resolved by the runtime's `SkillSelectorHook` for this turn
   * (spec/skills-v1.md §7). First iteration only — re-injecting on
   * tool-loop continuations would bloat context and break prompt-cache
   * matching, same shape as `memoryIndex` / `curiosityHints`.
   */
  selectedSkills?: import("@motebit/sdk").SkillInjection[];
  /**
   * Prompt-1 — runtime session-state snapshot composed by
   * `runtime.getSessionStateSnapshot()`. Threaded into the
   * `contextPack.sessionState` field so the prompt builder can emit
   * a `[Session]` block. Populated on every iteration (state can
   * change between tool-loop continuations — pixel consent could be
   * granted mid-turn via `/vision grant`, sensitivity could
   * elevate, the browser could open or close).
   */
  sessionState?: import("@motebit/sdk").SessionStateSnapshot;
}

/** Terminal status of one tool call — the `ToolInvocationReceipt.status` vocabulary. */
export type ToolCallOutcome = "completed" | "failed" | "denied";

export type AgenticChunk =
  | { type: "text"; text: string }
  | {
      type: "tool_status";
      name: string;
      status: "calling" | "done";
      result?: unknown;
      context?: string;
      /**
       * Owner-facing typed residual of a policy/meter refusal — WHAT
       * authority is missing, as data, so the surface renders the exact
       * repair. Rides ONLY this surface channel: the model-visible
       * history push carries the coarse `reason` string alone (a precise
       * residual is a boundary oracle — see AuthorityDelta's asymmetry
       * invariant in @motebit/protocol).
       */
      missing_authority?: import("@motebit/sdk").AuthorityDelta;
      /**
       * Stable identifier for this tool call — assigned by the model and
       * carried on both the "calling" and "done" chunks for the same
       * invocation. Lets downstream consumers (e.g. the runtime streaming
       * manager) match a completion chunk to the call that started it,
       * which the per-tool-call `ToolInvocationReceipt` signer needs in
       * order to commit to a stable invocation identity. Optional on the
       * type to keep legacy emitters source-compatible; new emission
       * sites set it unconditionally.
       */
      tool_call_id?: string;
      /**
       * Arguments the tool was dispatched with. Emitted on the "calling"
       * chunk so a downstream signer can hash them for `args_hash` on
       * the receipt without having to refetch from anywhere. Omitted on
       * "done" chunks (the caller already has them from "calling").
       */
      args?: Record<string, unknown>;
      /**
       * Unix ms when the tool was dispatched. Emitted on "calling" so
       * consumers can pair with `completed_at` (derived at "done" arrival
       * time) to produce a timing window without round-tripping through
       * a separate event. Omitted on "done".
       */
      started_at?: number;
      /**
       * Embodiment mode the slab item should stamp when this tool's
       * activity lands on the slab. Sourced from
       * `ToolDefinition.embodimentMode` at the registration site (e.g.
       * `apps/web/src/computer-tool.ts` registers `computer` with
       * `embodimentMode: "virtual_browser"`; desktop registers with
       * `embodimentMode: "desktop_drive"`). Carried on both `calling`
       * and `done` so the runtime's slab-projection has the mode at
       * open time AND can reaffirm at completion. The runtime's
       * `projectSlabForTurn` picks `chunk.mode` over the generic
       * `tool-policy.ts` floor — same tool name produces the right
       * embodiment per surface. Omitted when the registered tool
       * doesn't declare an embodimentMode.
       */
      mode?: string;
      /**
       * Slab-projection policy for this tool, sourced from
       * `ToolDefinition.slabProjection` at registration time. When
       * `"none"`, the runtime's projection site MUST skip opening a
       * slab item — the tool is state chrome (e.g. `request_control`),
       * not a body act, and its visible representation is a different
       * surface (the slab control band). When `"tool_call"` (default
       * when omitted), the runtime opens a generic `tool_call` slab
       * item. When `"band"`, the runtime opens NO body item and
       * narrates the act in the slab's chrome band instead (see
       * `narration`). Closed string-literal union — additive.
       */
      slabProjection?: "none" | "tool_call" | "band";
      /**
       * Band narration for a `"band"`-projected act — produced by the
       * RUNTIME's `describeToolStep` from the tool name + `context`,
       * never by the model and never set here in ai-core. Surfaces
       * render it in the same chrome register as `task_step_narration`
       * ("Searching "dreamversal"", "Reading robots.txt"). Present only
       * on `calling` chunks the runtime re-emitted with
       * `slabProjection: "band"`.
       */
      narration?: string;
      /**
       * Structured failure category, sourced from `ToolResult.reason`
       * (or from a typed error's `.reason` field when the handler
       * threw). Carried on `done` chunks for failures that should be
       * routed by category rather than text.
       *
       * v1 carriers:
       *   - `not_in_control` — Slice 1 co-browse gate denial. The
       *     runtime's slab projection dismisses the body item; the
       *     control band (Slice 2b doorbell) is the canonical
       *     surface for the resolution affordance.
       *
       * Open string-literal — additive. Consumers either route on a
       * value they care about or ignore the field.
       */
      reason?: string;
      /**
       * Terminal status of the call, set on every `done` chunk ai-core
       * emits: `completed` (the handler returned `ok: true`), `failed` (it
       * threw or returned `ok: false`), `denied` (a policy gate, the
       * money meter or the offering refused it before execution). The
       * runtime signs it as the `ToolInvocationReceipt.status`, so the
       * receipt says what happened, never "completed" by default.
       * Optional on the type for legacy hand-built streams; a `done`
       * chunk without it gets no receipt (the signer never guesses).
       */
      outcome?: ToolCallOutcome;
    }
  | {
      type: "approval_request";
      tool_call_id: string;
      name: string;
      args: Record<string, unknown>;
      risk_level?: number;
      quorum?: { required: number; approvers: string[]; collected: string[] };
      /**
       * The gate's audit `callId` for the decision that paused here
       * (`PolicyDecision.callId`) and the turn it belongs to. A resume
       * path that executes the approved call outside the loop records
       * the completion against the same row (`recordResult`), so an
       * approved-then-executed action is never left looking "intended,
       * outcome unknown" in the ledger.
       */
      audit_call_id?: string;
      turn_id?: string;
      /**
       * The relay the runtime was bound to at the pause
       * (`MotebitLoopDependencies.relayIdentity`), null when unbound or
       * unpinnable. Set on every chunk the loop emits; optional on the type
       * for hand-built streams, where absent means null. A writer that
       * persists the approval copies it from here and never reads the
       * binding itself, so a rebind between the pause and the write cannot
       * relabel the approval.
       */
      relay?: ApprovalRelayIdentity | null;
      /**
       * Whether the paused tool is relay-bound, from the tool registry's
       * flag at the pause. Absent ⇒ unknown.
       */
      relay_bound?: boolean;
    }
  | { type: "injection_warning"; tool_name: string; patterns: string[] }
  | {
      /**
       * Task-step narration — what motebit is currently doing at the
       * supervisor-cares-about granularity. Emitted after each iteration's
       * AIResponse is captured, before tool execution, so the slab's
       * `motebit × virtual_browser` register can render the narration
       * while the act is in flight (not after the turn closes).
       *
       * `text` is the post-validation narration string — already passed
       * through `validateTaskStepNarration` against the per-turn
       * `toolResultsLog`, so a model claim that contradicts wire-level
       * typed truth ("Reading apple.com" while the URL is google.com)
       * arrives at the chrome already corrected, never as raw model
       * output. `valid: false` carriers expose the override to consumers
       * that want to render trust-calibration treatment; `valid: true`
       * means the model's proposal passed through unchanged.
       *
       * Doctrine: `chrome-as-state-render.md` § "Hybrid narration source
       * as the third typed-truth-perception triple." Wire field on
       * `AIResponse.task_step_narration`; this chunk is the in-flight
       * carrier from the loop through the runtime to the chrome.
       */
      type: "task_step_narration";
      text: string;
      valid: boolean;
    }
  | {
      /**
       * Interior reasoning — the model's `<thinking>` trace, carrier for
       * `AIResponse.reasoning` (produced by `extractReasoningTags`). Interior
       * cognition for the owner-facing `mind` register: mind-mode content is
       * hidden on the slab plane by doctrine (`motebit-computer.md`) and
       * "lives in chat" — surfaces render it as a CALM, opt-in, collapsed
       * disclosure, never a loud panel and never the chat text itself (it
       * stays stripped from the visible message). INTERIOR-ONLY: never synced,
       * egressed, persisted to a shared surface, or sent to external AI — the
       * `mind` contract's `observer:"self"` is the boundary. Emitted per model
       * response (a turn may reason across several tool-call rounds).
       */
      type: "reasoning";
      text: string;
    }
  | {
      /**
       * Emitted when `options.deferMemoryFormation === true`. Carries the
       * candidates + relevantMemories snapshot the formation pass would
       * have consumed. The runtime catches this chunk and queues formation
       * to run after the turn generator returns, so the user sees the
       * `result` chunk (and the conversation flow completes) without
       * waiting on embedding + consolidation.
       */
      type: "memory_formation_deferred";
      /** Provenance-stamped in the loop before the chunk is yielded —
       * the deferred queue inherits source + source_turn_id with no
       * turn context of its own. */
      candidates: AttributedMemoryCandidate[];
      relevantMemories: MemoryNode[];
      /**
       * How the deferred pass may touch the owner's graph — decided by
       * THIS turn (#943): a foreign turn's formation is `isolated_add`,
       * however late the queue runs it.
       */
      formation: TurnFormationMode;
    }
  | { type: "result"; result: TurnResult };

// === Clearance projection ===

/**
 * Project the sensitivity-clearance witness from cleared deps onto
 * the deps' `provider` field. **No new gate fires here** — the brand
 * was produced by the runtime's `assertSensitivityPermitsAiCall`
 * that yielded `cleared`; this helper carries the type-level witness
 * from the container to its provider sub-field. Pure type-level
 * no-op at runtime.
 *
 * Use this at every cross-package direct-provider-call site that
 * already has cleared deps (planner per-step decomposition and
 * reflection, runtime housekeeping that fires the gate explicitly).
 * The receiving function declares `provider:
 * SensitivityCleared<StreamingProvider>` (or
 * `SensitivityCleared<IntelligenceProvider>`, since
 * `StreamingProvider extends IntelligenceProvider`), and the brand
 * makes the unbranded `.generate(...)` call site structurally
 * unreachable from any path that didn't fire the gate.
 *
 * Doctrine: `docs/doctrine/security-boundaries.md` (privacy gate),
 * CLAUDE.md ("Medical/financial/secret never reach external AI").
 * Layer 1 promotion arc: closes the cross-package direct-provider-
 * call family that `runTurn` / `runTurnStreaming`'s deps-bundle
 * brand cannot reach (those functions take cleared deps, but
 * housekeeping functions like `summarizeConversation` / `reflect` /
 * `decomposePlan` / `reflectOnPlan` take a bare provider parameter).
 */
export function projectProviderClearance(
  cleared: SensitivityCleared<MotebitLoopDependencies>,
): SensitivityCleared<StreamingProvider> {
  return (cleared as MotebitLoopDependencies).provider as SensitivityCleared<StreamingProvider>;
}

// === Orchestrator ===

export async function runTurn(
  deps: SensitivityCleared<MotebitLoopDependencies>,
  userMessage: string,
  options?: TurnOptions,
): Promise<TurnResult> {
  let result: TurnResult | undefined;

  for await (const chunk of runTurnStreaming(deps, userMessage, options)) {
    switch (chunk.type) {
      case "result":
        result = chunk.result;
        break;
      case "approval_request":
        // Non-streaming callers cannot handle interactive approval — auto-deny.
        // The streaming loop already pushes "Awaiting approval" into conversation
        // history, so the model will see the denial on the next iteration.
        break;
      case "injection_warning":
        // Logged by the streaming loop; nothing to surface in non-streaming mode.
        break;
      // "text" and "tool_status" chunks are intermediate — ignore.
    }
  }

  if (!result) {
    throw new Error("runTurnStreaming ended without producing a result");
  }

  return result;
}

/** Extract a short human-readable context string from tool name + args. */
function toolContext(name: string, args: Record<string, unknown>): string | undefined {
  switch (name) {
    case "recall_memories":
    case "search_memories":
      return typeof args.query === "string" ? `"${args.query.slice(0, 60)}"` : undefined;
    case "web_search":
      return typeof args.query === "string" ? `"${args.query.slice(0, 60)}"` : undefined;
    case "read_url":
    case "fetch_url":
      return typeof args.url === "string" ? args.url.slice(0, 80) : undefined;
    case "read_file":
      return typeof args.path === "string" ? args.path : undefined;
    case "write_file":
      return typeof args.path === "string" ? args.path : undefined;
    case "shell_exec":
      return typeof args.command === "string" ? args.command.slice(0, 60) : undefined;
    case "delegate_to_agent":
      return typeof args.prompt === "string" ? `"${args.prompt.slice(0, 60)}"` : undefined;
    default:
      return undefined;
  }
}

/** What a turn recalls from the owner's interior, plus the stage timings. */
interface OwnerInteriorRecall {
  recentEvents: EventLogEntry[];
  queryEmbedding: number[];
  relevantMemories: MemoryNode[];
  memoryIndex: string | undefined;
  timings: { eventQueryMs: number; embedMs: number; pinnedMs: number; memoryRetrieveMs: number };
}

/**
 * A foreign principal's turn recalls nothing of the owner's (#943): no
 * events, no memories, no index — and no embed of the caller's words
 * against the owner's graph (nor the co-retrieval strengthening that
 * `recallRelevant` writes back into it).
 */
function foreignTurnRecall(): OwnerInteriorRecall {
  return {
    recentEvents: [],
    queryEmbedding: [],
    relevantMemories: [],
    memoryIndex: undefined,
    timings: { eventQueryMs: 0, embedMs: 0, pinnedMs: 0, memoryRetrieveMs: 0 },
  };
}

/**
 * The ONE place the loop reads the owner's memory graph and event log into
 * a turn's context. `runTurnStreaming` calls it only for an OWNER turn;
 * a foreign turn gets `foreignTurnRecall()` (#943). Every owner-store read
 * of loop.ts lives here — the gate holds it.
 */
async function recallOwnerInterior(
  deps: MotebitLoopDependencies,
  userMessage: string,
): Promise<OwnerInteriorRecall> {
  const { motebitId, eventStore, memoryGraph } = deps;
  const timings = { eventQueryMs: 0, embedMs: 0, pinnedMs: 0, memoryRetrieveMs: 0 };

  // 1. Query recent events, embed user message, and fetch pinned memories in parallel.
  // These are independent — no reason to await sequentially.
  //
  // Each stage gets its own labeled timeout. A hung persistence adapter,
  // stuck remote embed, or wedged memory graph must surface as a specific
  // `StageTimeoutError` in seconds rather than hang the turn silently. See
  // `STAGE_TIMEOUTS_MS` in core.ts for deadlines (single source of truth).
  // The tiers this turn's request may carry — the one interior-egress rule
  // (`interior-egress.ts`): context-safe at any tier (so every tier an
  // external provider ever sends at), up to the send tier on-device.
  const sendTier = deps.getEffectiveSensitivity();
  const permitted = interiorEgressSensitivities(sendTier);

  // Emptiness probe BEFORE the context batch. A brand-new / anonymous motebit
  // has no memory, so embedding the user message (~450ms remote call — the
  // dominant pipeline cost) AND similarity retrieval are pure waste: there's
  // nothing to retrieve against. The probe is a `limit: 1` query (pushed LIMIT
  // on the SQL adapters), negligible for returning users, and gating on it lets
  // us skip the embed entirely, not just the retrieval. Memory FORMATION (the
  // write path, post-turn) is unaffected, so the first turn still records memory
  // and turn 2+ takes the full path. Empty pinned/embed/retrieve degrade to the
  // same context as before — the agent simply gets no `relevant_memories`.
  const hasMemory = await withStageTimeout(
    "memory_probe",
    STAGE_TIMEOUTS_MS.memory_probe,
    memoryGraph.hasAnyMemory(),
  );

  const [recentEvents, queryEmbedding, pinnedMemoriesRaw] = await Promise.all([
    withStageTimeout(
      "event_query",
      STAGE_TIMEOUTS_MS.event_query,
      eventStore.query({ motebit_id: motebitId, limit: 10 }),
      (ms) => {
        timings.eventQueryMs = ms;
      },
    ),
    hasMemory
      ? withStageTimeout(
          "embed_user_message",
          STAGE_TIMEOUTS_MS.embed_user_message,
          // The turn is the recall query — text at the send tier (a remote
          // embed backend receives it only when that tier is context-safe).
          embedText(userMessage, sendTier),
          (ms) => {
            timings.embedMs = ms;
          },
        )
      : Promise.resolve<number[]>([]),
    hasMemory
      ? withStageTimeout(
          "pinned_memories",
          STAGE_TIMEOUTS_MS.pinned_memories,
          memoryGraph.getPinnedMemories(),
          (ms) => {
            timings.pinnedMs = ms;
          },
        )
      : Promise.resolve<MemoryNode[]>([]),
  ]);

  // 2. Similarity retrieval depends on the embedding — runs after parallel batch.
  // Skipped entirely on an empty graph (no embedding was computed).
  const pinnedMemories = pinnedMemoriesRaw.filter((m) =>
    interiorEgressPermits(sendTier, m.sensitivity),
  );
  const similarityMemories = hasMemory
    ? await withStageTimeout(
        "memory_retrieve",
        STAGE_TIMEOUTS_MS.memory_retrieve,
        memoryGraph.recallRelevant(queryEmbedding, {
          limit: 5,
          strengthenCoRetrieved: true,
          sensitivityFilter: permitted,
        }),
        (ms) => {
          timings.memoryRetrieveMs = ms;
        },
      )
    : [];

  // Merge: pinned first (cap 5), then similarity (deduplicated)
  const pinnedIds = new Set(pinnedMemories.map((m) => m.node_id));
  const dedupedSimilarity = similarityMemories.filter((m) => !pinnedIds.has(m.node_id));
  const relevantMemories = [...pinnedMemories.slice(0, 5), ...dedupedSimilarity];

  // Layer-1 memory index — best-effort; a failure here must not fail the
  // turn. The agent still gets Layer-2 retrieval via `relevant_memories`.
  let memoryIndex: string | undefined;
  try {
    const maybe = await memoryGraph.getMemoryIndex?.({ sensitivityFilter: permitted });
    if (typeof maybe === "string" && maybe.length > 0) memoryIndex = maybe;
  } catch {
    // Index is a pure projection; a store error is the deps' problem, not
    // the turn's. Swallow and continue.
  }

  return {
    recentEvents: interiorEventsPermittedAt(recentEvents, sendTier),
    queryEmbedding,
    relevantMemories,
    memoryIndex,
    timings,
  };
}

export async function* runTurnStreaming(
  deps: SensitivityCleared<MotebitLoopDependencies>,
  userMessage: string,
  rawOptions?: TurnOptions,
): AsyncGenerator<AgenticChunk> {
  const { motebitId, eventStore, memoryGraph, stateEngine, behaviorEngine, provider } = deps;

  // #943: the per-turn foreign mark. A foreign principal's turn is served
  // none of the owner's interior: its options are floored ONCE here (every
  // owner-interior block dropped, the [Now] snapshot projected — see
  // `foreign-turn.ts`), and recall below is skipped. Every later read of the
  // turn's options goes through `options`, never `rawOptions`.
  const foreign = deps.foreignPrincipal === true;
  const options = foreign ? floorForeignTurnOptions(rawOptions) : rawOptions;
  // Every pack the provider receives passes here: a foreign turn's is
  // floored field by field (`CONTEXT_PACK_FOREIGN_CLASS`), including what
  // the loop derives from its own deps (the owner's live state vector).
  const packFor = <P extends ContextPack>(pack: P): ContextPack =>
    foreign ? floorForeignContextPack(pack) : pack;

  // TTFT instrumentation — content-free wall-clock stamps. `turnStart` anchors
  // every delta; per-stage durations come from `withStageTimeout`'s sink (one
  // source); `providerCallStart`/`firstTokenAt` bracket the model segment. See
  // `TurnLatency`. Observation only — never affects control flow.
  const turnStart = Date.now();
  let providerCallStart: number | undefined;
  let contextPipelineMs: number | undefined;
  let firstTokenAt: number | undefined;

  // 1–2. The owner's interior this turn draws on: recent events, pinned +
  // similar memories, the Layer-1 memory index. #943: a FOREIGN principal's
  // turn (a caller's `motebit_query`, a customer's `motebit_task`, their
  // approval resumes) recalls none of it — the owner's interior is never
  // served to another principal (#880). This is the ONE recall chokepoint;
  // the gate (`check-memory-source-canonical` scan (e)) holds every
  // owner-store read in this file inside `recallOwnerInterior`.
  const interior: OwnerInteriorRecall = foreign
    ? foreignTurnRecall()
    : await recallOwnerInterior(deps, userMessage);
  const { recentEvents, queryEmbedding, relevantMemories, memoryIndex } = interior;
  const { eventQueryMs, embedMs, pinnedMs, memoryRetrieveMs } = interior.timings;

  // The leverage moment (felt-accumulation Inc 2): mint the `recalled_memory`
  // accrual basis in the memory-graph accrual source — produced-not-authored —
  // when a recalled memory was consequentially drawn upon. Undefined is the
  // fail-closed default (no strong recall → no attribution).
  const recalledBasis = recalledMemoryBasis(queryEmbedding, relevantMemories);

  // 3. Pack context and stream from provider (agentic loop)
  const currentState = stateEngine.getState();
  const rawToolDefs = deps.tools ? deps.tools.list() : undefined;

  let turnCtx = deps.policyGate?.createTurnContext(options?.runId);
  if (turnCtx && options?.delegationScope !== undefined) {
    turnCtx = { ...turnCtx, delegationScope: options.delegationScope };
  }
  if (turnCtx && options?.verifiedGrant !== undefined) {
    turnCtx = { ...turnCtx, verifiedGrant: options.verifiedGrant };
  }

  // Offering is filtered AFTER the turn context is final: a verified
  // in-scope grant extends the offering to R4_MONEY (policy-gate
  // filterTools, decided 2026-07-07) — filtering before the grant landed
  // in ctx made grant-covered money tools invisible to the model.
  const toolDefs =
    rawToolDefs && deps.policyGate
      ? deps.policyGate.filterTools(rawToolDefs, turnCtx)
      : rawToolDefs;

  const conversationHistory: ConversationMessage[] = [...(options?.conversationHistory ?? [])];

  let finalText = "";
  let finalResponse;
  let iteration = 0;
  let toolCallsSucceeded = 0;
  let toolCallsBlocked = 0;
  // Hard governance refusals only — a strict subset of `toolCallsBlocked`.
  // Incremented solely at the PolicyGate `!decision.allowed` site (deny_above
  // risk band, denylist, delegated-scope, budget ceiling, blocked caller), NOT
  // for approval-gates (a pause, not a refusal), injection-quarantine (the tool
  // ran; its result was withheld), or tool-not-found. The delegated-task path
  // reads this to mint an agent-signed `status:"denied"` ExecutionReceipt when a
  // task accomplished nothing because governance forbade every action it tried —
  // the difference between "I refused" and "I finished." See
  // docs/doctrine/delegation.md + agent-task-handler.ts.
  let toolCallsDenied = 0;
  let toolCallsFailed = 0;
  // #521 — approval pauses this turn (band on screen when the loop exits).
  let toolCallsAwaitingApproval = 0;
  // #521 — continuation seeding (see TurnOptions.priorTurnActions): the
  // approval path's pre-continuation execution/refusal, threaded so the
  // closing floor can't deny it. Raw counters stay pure for TurnResult
  // metrics; only the safety-net gate and the fallback read these.
  const priorCompletedTool = options?.priorTurnActions?.completedToolName ?? null;
  const priorRefusedTool = options?.priorTurnActions?.humanRefusedToolName ?? null;
  // Typed-truth log for the dishonest-closing intercept. Captures
  // structured tool result data PRE-sanitization so the typed-truth
  // fields (navigation_triggered, recovery_hint, bot_detection_detected)
  // are intact at intercept time. Failure entries carry `errorReason`
  // so the `frame_stale` register reaches the intercept too. See
  // `dishonest-closing.ts` for the doctrine + walk-back semantics.
  const toolResultsLog: ToolResultLogEntry[] = [];

  // Behavioral constraint: track consecutive identical tool calls to prevent
  // pathological loops (e.g. recall → recall → recall × 10). After 2 consecutive
  // calls to the same tool, that tool is excluded from the next iteration and the
  // LLM is forced to synthesize a response.
  let lastToolName = "";
  let consecutiveSameToolCalls = 0;
  const MAX_CONSECUTIVE_SAME_TOOL = 2;

  // Retrieval tools that should force synthesis after use — the LLM must respond
  // with text after retrieving, not re-enter the planning loop.
  const RETRIEVAL_TOOLS = new Set(["recall_memories"]);
  let forcesynthesis = false;

  while (iteration < MAX_TOOL_ITERATIONS) {
    iteration++;

    // When forced synthesis is active, strip tools so the LLM MUST produce text.
    // This enforces the plan → tool → synthesize → terminate state machine.
    const iterationToolDefs = forcesynthesis ? undefined : toolDefs;
    if (forcesynthesis) {
      forcesynthesis = false; // consume the flag — one forced synthesis per trigger
    }

    const contextPack = {
      recent_events: recentEvents,
      relevant_memories: relevantMemories,
      current_state: currentState,
      user_message: iteration === 1 ? userMessage : "",
      conversation_history:
        iteration === 1
          ? conversationHistory.length > 0
            ? conversationHistory
            : undefined
          : conversationHistory,
      behavior_cues: options?.previousCues,
      tools: iterationToolDefs,
      sessionInfo: options?.sessionInfo,
      curiosityHints: iteration === 1 ? options?.curiosityHints : undefined,
      knownAgents: iteration === 1 ? options?.knownAgents : undefined,
      agentCapabilities: iteration === 1 ? options?.agentCapabilities : undefined,
      precisionContext: iteration === 1 ? options?.precisionContext : undefined,
      firstConversation: iteration === 1 ? options?.firstConversation : undefined,
      activationPrompt: iteration === 1 ? options?.activationPrompt : undefined,
      // Layer-1 memory index: first iteration only. Memory doesn't
      // change mid-turn; re-emitting it on tool-loop continuations
      // would bloat the conversation without benefit and break
      // prompt-cache matching across iterations.
      memoryIndex: iteration === 1 ? memoryIndex : undefined,
      // Skills selected for this turn — first iteration only, same
      // rationale as memoryIndex.
      selectedSkills: iteration === 1 ? options?.selectedSkills : undefined,
      // Prompt-1 — session-state snapshot threaded on EVERY
      // iteration. State can shift mid-turn: `/vision grant` flips
      // consent, control transitions land via the band, the
      // browser opens lazily on first `computer` call. The AI
      // needs the truth on each iteration, not just the first.
      sessionState: options?.sessionState,
    };

    // On continuation turns, the conversation history carries the context
    // (including tool results). user_message stays empty — re-injecting the
    // original prompt would waste context and confuse turn structure.

    let aiResponse;
    // TTFT: the first model call ends the context pipeline; the first streamed
    // text token (anywhere in the turn) is time-to-first-token.
    if (iteration === 1) {
      providerCallStart = Date.now();
      contextPipelineMs = providerCallStart - turnStart;
    }
    for await (const chunk of provider.generateStream(packFor(contextPack))) {
      if (chunk.type === "text") {
        if (firstTokenAt === undefined) firstTokenAt = Date.now();
        yield { type: "text", text: chunk.text };
      } else {
        aiResponse = chunk.response;
      }
    }

    if (!aiResponse) {
      throw new Error("Stream ended without a final response");
    }

    // Accumulate token usage on turn context for budget enforcement
    if (aiResponse.usage && turnCtx) {
      const tokens = aiResponse.usage.input_tokens + aiResponse.usage.output_tokens;
      turnCtx = { ...turnCtx, costAccumulated: turnCtx.costAccumulated + tokens };
    }

    finalText = aiResponse.text;
    finalResponse = aiResponse;

    // Task-step narration — emit per-iteration so the slab's
    // `motebit × virtual_browser` register can render the narration
    // while the act is in flight (not after the turn closes). The
    // model's proposal passes through `validateTaskStepNarration`
    // against the per-turn `toolResultsLog` first: contradictions
    // are corrected at the runtime (this is the third graduation of
    // typed-truth-perception — the chrome never sees the raw model
    // claim). Empty / absent narration is dropped (no chunk emitted)
    // so the chrome recedes to the empty register rather than
    // rendering blank text. Doctrine:
    // `runtime-invariants-over-prompt-rules.md` § "The four-part
    // typed-truth structure" + `chrome-as-state-render.md`.
    if (aiResponse.task_step_narration !== undefined) {
      const narrationResult = validateTaskStepNarration({
        proposedNarration: aiResponse.task_step_narration,
        toolResultsLog,
      });
      if (narrationResult.narration.trim() !== "") {
        yield {
          type: "task_step_narration",
          text: narrationResult.narration,
          valid: narrationResult.valid,
        };
      }
    }

    // Interior reasoning → the owner-facing mind register (a calm, opt-in
    // disclosure in chat; mind content is hidden on the slab plane by
    // doctrine). No validation — this is the model's own cognition, rendered
    // for the sovereign, not a claim about wire truth. Interior-only; absent
    // reasoning emits no chunk (fail-closed → the disclosure never appears).
    if (aiResponse.reasoning !== undefined && aiResponse.reasoning.trim() !== "") {
      yield { type: "reasoning", text: aiResponse.reasoning };
    }

    // If no tool calls or no tool registry, exit the loop
    if (!aiResponse.tool_calls || aiResponse.tool_calls.length === 0 || !deps.tools) {
      break;
    }

    // Preserve user message in history so subsequent iterations can reference it.
    // On iteration 1 it lives only in contextPack.user_message — without this,
    // the model loses the user's input after a tool call.
    if (iteration === 1 && userMessage) {
      conversationHistory.push({ role: "user", content: userMessage });
    }

    // Process tool calls
    const assistantMsg: ConversationMessage = {
      role: "assistant",
      content: aiResponse.text,
      tool_calls: aiResponse.tool_calls,
      // Preserve extended-thinking blocks for the tool-use continuation request
      // (Anthropic rejects the follow-up otherwise). Present only when extended
      // thinking is enabled; undefined by default, so this is inert.
      ...(aiResponse.thinking_blocks ? { thinking_blocks: aiResponse.thinking_blocks } : {}),
    };
    conversationHistory.push(assistantMsg);

    const toolDefsMap = new Map((toolDefs ?? []).map((t) => [t.name, t]));

    let allBlocked = true;

    for (const toolCall of aiResponse.tool_calls) {
      const toolDef = toolDefsMap.get(toolCall.name);

      // Policy gate enforcement (when present)
      if (deps.policyGate && toolDef && turnCtx) {
        const decision = deps.policyGate.validate(toolDef, toolCall.args, turnCtx);

        if (!decision.allowed) {
          toolCallsBlocked++;
          // Hard governance refusal (deny_above / denylist / scope / budget /
          // blocked caller) — the one block category that is a true "no," not a
          // pause. Counted distinctly so a delegated task that does nothing but
          // get refused mints a signed `denied` receipt rather than a misleading
          // `completed` one.
          toolCallsDenied++;
          yield {
            type: "tool_status",
            name: toolCall.name,
            status: "done",
            outcome: "denied",
            result: decision.reason,
            tool_call_id: toolCall.id,
            // No "calling" chunk preceded a refusal: the done chunk carries
            // the args and the decision time so the receipt signer can still
            // sign the `denied` receipt this call is owed.
            args: toolCall.args,
            started_at: Date.now(),
            mode: toolDef.embodimentMode,
            slabProjection: toolDef.slabProjection,
            // Owner channel only — the history push below stays coarse.
            ...(decision.missing_authority != null
              ? { missing_authority: decision.missing_authority }
              : {}),
          };
          // #970: the model's reply goes to the turn's principal, so a
          // FOREIGN turn's model reads the fixed refusal, never the reason
          // (the owner's governance configuration). The chunk above is the
          // owner channel and keeps it.
          conversationHistory.push({
            role: "tool",
            tool_call_id: toolCall.id,
            content: JSON.stringify({
              ok: false,
              error: foreign ? (deps.foreignRefusal ?? "denied") : decision.reason,
            }),
          });
          continue;
        }

        if (decision.requiresApproval) {
          toolCallsBlocked++;
          toolCallsAwaitingApproval++;
          const profile = deps.policyGate.classify(toolDef);
          yield {
            type: "approval_request",
            tool_call_id: toolCall.id,
            name: toolCall.name,
            args: toolCall.args,
            risk_level: profile.risk,
            ...(decision.quorum ? { quorum: decision.quorum } : {}),
            ...(decision.callId != null ? { audit_call_id: decision.callId } : {}),
            turn_id: turnCtx.turnId,
            ...approvalRelayStamp(deps, toolCall.name),
          };
          conversationHistory.push({
            role: "tool",
            tool_call_id: toolCall.id,
            content: JSON.stringify({ ok: false, error: "Awaiting approval" }),
          });
          continue;
        }

        // Standing-authority money metering — the R4 AND-composition.
        // Reaching here without `requiresApproval` on an R4_MONEY tool is
        // only possible grant-cleared (policy-gate step 8b), so the spend
        // must pass the blast-radius meter before execution. Fail-closed
        // on every absence: no meter, no grant, or a deny ⇒ the call is
        // refused as a governance deny, never executed unmetered.
        //
        // `moneyBinding: "late"` tools (spend materializes inside
        // execution, e.g. a delegation quote) still require grant + meter
        // PRESENCE here, but the metering itself happens at the rail seam
        // — the runtime binds the payment builder only through
        // `wrapP2pPaymentWithMeter` (gate `check-ceiling-from-grant`),
        // which refuses the broadcast on deny. The loop's passage is a
        // declaration check; the rail's refusal is the enforcement.
        {
          const profile = deps.policyGate.classify(toolDef);
          if (profile.risk >= RiskLevel.R4_MONEY) {
            const grant = turnCtx.verifiedGrant;
            const verdict =
              grant != null && deps.meterMoneyAction != null
                ? toolDef.moneyBinding === "late"
                  ? { allowed: true }
                  : await deps.meterMoneyAction(grant, toolCall.name, toolCall.args)
                : {
                    allowed: false,
                    denial: grant == null ? "grant_absent" : "meter_absent",
                  };
            if (!verdict.allowed) {
              toolCallsBlocked++;
              toolCallsDenied++;
              const reason =
                verdict.refusal ??
                `Money action denied by grant blast-radius meter: ${verdict.denial ?? "denied"}`;
              // The gate wrote an allowed intent row for this call; the meter
              // refused it before dispatch, so close that row as a denial —
              // an open allowed row reads "prepared; effect unknown".
              deps.policyGate.recordResult?.(
                turnCtx,
                decision,
                toolCall.name,
                toolCall.args,
                "denied",
                0,
                verdict.ledgerReason ?? `money_meter_denied:${verdict.denial ?? "denied"}`,
              );
              yield {
                type: "tool_status",
                name: toolCall.name,
                status: "done",
                outcome: "denied",
                result: reason,
                tool_call_id: toolCall.id,
                args: toolCall.args,
                started_at: Date.now(),
                mode: toolDef.embodimentMode,
                slabProjection: toolDef.slabProjection,
              };
              conversationHistory.push({
                role: "tool",
                tool_call_id: toolCall.id,
                content: JSON.stringify({ ok: false, error: reason }),
              });
              continue;
            }
          }
        }

        // Allowed — execute and record. The gate already appended the
        // decision row (intent) under `decision.callId` BEFORE this point;
        // the "calling" chunk below is consumed by the streaming wrapper
        // before the generator resumes, so any consumer-side persistence
        // of the intent also lands strictly before `execute`.
        allBlocked = false;
        const dispatchedAt = Date.now();
        yield {
          type: "tool_status",
          name: toolCall.name,
          status: "calling",
          context: toolContext(toolCall.name, toolCall.args),
          tool_call_id: toolCall.id,
          args: toolCall.args,
          started_at: dispatchedAt,
          mode: toolDef.embodimentMode,
          slabProjection: toolDef.slabProjection,
        };

        let result: ToolResult;
        try {
          result = await deps.tools.execute(toolCall.name, toolCall.args);
        } catch (err: unknown) {
          toolCallsFailed++;
          // Completion row: the handler threw, so the tool reports failure.
          // Written BEFORE anything else so a crash in the yield below still
          // leaves the ledger closed.
          deps.policyGate.recordResult?.(
            turnCtx,
            decision,
            toolCall.name,
            toolCall.args,
            false,
            Date.now() - dispatchedAt,
          );
          const msg = err instanceof Error ? err.message : String(err);
          // Thrown errors with a typed `.reason` (e.g.
          // ComputerDispatcherError) propagate the category onto the
          // chunk so motebit-runtime's slab projection can route the
          // failure structurally. Most paths return `{ok:false}` from
          // the handler; this catch covers handlers that throw.
          const thrownReason = extractErrorReason(err);
          yield {
            type: "tool_status",
            name: toolCall.name,
            status: "done",
            outcome: "failed",
            result: msg,
            tool_call_id: toolCall.id,
            mode: toolDef.embodimentMode,
            slabProjection: toolDef.slabProjection,
            ...(thrownReason ? { reason: thrownReason } : {}),
          };
          conversationHistory.push({
            role: "tool",
            tool_call_id: toolCall.id,
            content: JSON.stringify({ ok: false, error: msg }),
          });
          continue;
        }
        // A refusal the runtime minted before the handler ran (A0): the
        // call did not run, so it is DENIED — ledger row and chunk outcome
        // (the runtime signs the outcome as the receipt status) — never a
        // tool failure. Decided by the runtime's mark, never by text.
        if (deps.isRuntimeRefusal?.(result) === true) {
          toolCallsBlocked++;
          toolCallsDenied++;
          deps.policyGate.recordResult?.(
            turnCtx,
            decision,
            toolCall.name,
            toolCall.args,
            "denied",
            Date.now() - dispatchedAt,
            deps.runtimeRefusalLedgerReason?.(result),
          );
          const reason = result.error ?? "denied";
          yield {
            type: "tool_status",
            name: toolCall.name,
            status: "done",
            outcome: "denied",
            result: reason,
            tool_call_id: toolCall.id,
            mode: toolDef.embodimentMode,
            slabProjection: toolDef.slabProjection,
          };
          conversationHistory.push({
            role: "tool",
            tool_call_id: toolCall.id,
            content: JSON.stringify({ ok: false, error: reason }),
          });
          continue;
        }
        // Completion row for the intent the gate wrote — the tool's own
        // verdict, recorded the moment execution returns and before any
        // projection/sanitization can throw. Attribution + the tool's
        // report, never an independent proof of the external effect.
        deps.policyGate.recordResult?.(
          turnCtx,
          decision,
          toolCall.name,
          toolCall.args,
          result.ok,
          Date.now() - dispatchedAt,
        );
        // The sibling artifact the completion row's own contract names:
        // a pointer to evidence from the affected system, never inferred
        // from that row. Minted here, beside the result, because this is
        // where the tool's content-addressed bytes still exist — by the
        // time a summary is written they are gone, and a span nobody
        // fetched must not be able to enter the record. No-ops unless the
        // tool attested a digest.
        // Guarded: the evidence store raises on a bad write by design,
        // and a secondary record must not be able to abort the turn
        // whose tool has already run.
        try {
          deps.policyGate.recordEvidence?.(turnCtx, decision, toolCall.name, result);
        } catch {
          // Absorbed, not silenced: the gate reports the failure through
          // its own logger before rethrowing, and this catch exists only
          // so a pointer cannot abort a turn whose tool already ran.
          // Without the gate's report this would be silence, which is
          // the one thing this record must never produce.
        }
        turnCtx = deps.policyGate.recordToolCall(turnCtx);

        // Project the tool result into the AI-visible shape BEFORE
        // sanitization. Byte-payload kinds (screenshots) compose
        // through the three pixel gates (sovereignty / sensitivity /
        // consent) — bytes pass when all gates permit, otherwise the
        // result carries a `bytes_omitted` directive with a structured
        // reason naming the right remediation surface. The slab's
        // chunk path (yielded above) still gets the raw `result.data`.
        const projectionCtx: ProjectionContext = {
          providerMode: deps.getProviderMode?.() ?? null,
          sensitivity: deps.getEffectiveSensitivity(),
          pixelConsent: deps.getPixelConsent?.() ?? "denied",
        };
        const aiProjectedResult: ToolResult = {
          ...result,
          data: projectForAi(result.data, projectionCtx, deps.onPixelOmissionEmitted),
        };

        // Use sanitizeAndCheck if available (duck-typed), otherwise fall back
        let sanitized: ToolResult;
        if (typeof deps.policyGate.sanitizeAndCheck === "function") {
          const check = deps.policyGate.sanitizeAndCheck(aiProjectedResult, toolCall.name);
          sanitized = check.result;
          if (check.injectionDetected) {
            yield {
              type: "injection_warning",
              tool_name: toolCall.name,
              patterns: check.injectionPatterns,
            };

            // Fail-closed: block on high-confidence injection (regex match or structural flag)
            const highConfidence =
              check.injectionPatterns.length > 0 || (check.structuralFlags ?? []).length > 0;
            const injectionData = {
              detected: true,
              patterns: check.injectionPatterns,
              directiveDensity: check.directiveDensity,
              structuralFlags: check.structuralFlags,
            };

            // Log to audit trail
            if (turnCtx != null && typeof deps.policyGate.logInjection === "function") {
              deps.policyGate.logInjection(
                turnCtx.turnId,
                toolCall.id,
                toolCall.name,
                toolCall.args,
                injectionData,
                highConfidence,
                turnCtx.runId,
              );
            }

            if (highConfidence) {
              toolCallsBlocked++;
              const reason = `Injection detected — tool result blocked (${[...check.injectionPatterns, ...(check.structuralFlags ?? [])].join(", ")})`;
              yield {
                type: "tool_status",
                name: toolCall.name,
                status: "done",
                // The tool RAN and returned; only its result is withheld
                // from the model. The receipt states the call's own outcome
                // (a `denied` would claim the call never ran).
                outcome: result.ok ? "completed" : "failed",
                result: reason,
                tool_call_id: toolCall.id,
                mode: toolDef.embodimentMode,
                slabProjection: toolDef.slabProjection,
              };
              conversationHistory.push({
                role: "tool",
                tool_call_id: toolCall.id,
                content: JSON.stringify({ ok: false, error: reason }),
              });
              continue;
            }
            // Low-confidence (directive density only): warn but allow through (boundary-wrapped)
          }
        } else {
          sanitized = deps.policyGate.sanitizeResult(aiProjectedResult, toolCall.name);
        }

        toolCallsSucceeded++;
        // Two outputs, two audiences:
        //   - The chunk's `result` flows to the slab and the runtime's
        //     UI-facing streaming pipeline. Renderers expect the
        //     STRUCTURED tool output (e.g., the screenshot-observation
        //     dict `{ kind: "screenshot", bytes_base64, ... }`) so they
        //     can route by `kind` and access fields like
        //     `bytes_base64`. Yielding `sanitized.data` here was a
        //     category error — it serializes the dict to a JSON
        //     string, runs the redactor over the bytes_base64 (whose
        //     long base64 matches encoded-secret patterns), and wraps
        //     the whole thing in `[EXTERNAL_DATA]` markers. The slab
        //     loses the screenshot entirely. Witnessed 2026-05-07.
        //   - `conversationHistory` is what the AI reads on its next
        //     turn. That's where boundary-wrapping (prompt-injection
        //     defense) and redaction belong — the AI is the consumer
        //     whose text-as-instructions confusion the boundaries
        //     prevent.
        // So: yield the raw `result.data` to the chunk, push the
        // sanitized JSON to conversation history. Same shape as the
        // fallback (no-PolicyGate) path below.
        yield {
          type: "tool_status",
          name: toolCall.name,
          status: "done",
          // The handler's own verdict: `{ok:false}` is a failed call, never
          // a completed one.
          outcome: result.ok ? "completed" : "failed",
          result: result.data ?? result.error,
          tool_call_id: toolCall.id,
          mode: toolDef.embodimentMode,
          slabProjection: toolDef.slabProjection,
          // Failure category from the handler (e.g.
          // `not_in_control` from the computer-tool dispatcher's
          // typed error). Routes the slab projection without parsing
          // the human `error` text; absent on success.
          ...(result.reason ? { reason: result.reason } : {}),
        };

        conversationHistory.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: JSON.stringify(sanitized),
        });
        // Typed-truth log — capture the PRE-sanitization data so the
        // dishonest-closing intercept sees the structural fields
        // (navigation_triggered, recovery_hint, bot_detection_detected)
        // intact. Sanitization wraps for prompt-injection defense which
        // would obscure these fields if we read from history.
        toolResultsLog.push({
          name: toolCall.name,
          ok: true,
          data: result.data,
          errorReason: null,
        });
        continue;
      }

      // Policy gate filtered this tool out — do NOT execute.
      // The tool may still exist in the registry, but policy excluded it for a reason.
      if (deps.policyGate && !toolDef) {
        toolCallsBlocked++;
        yield {
          type: "tool_status",
          name: toolCall.name,
          status: "done",
          outcome: "denied",
          result: "Tool not available",
          tool_call_id: toolCall.id,
          args: toolCall.args,
          started_at: Date.now(),
          // No mode — toolDef wasn't found; can't infer embodiment.
        };
        conversationHistory.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: JSON.stringify({ ok: false, error: "Tool not available" }),
        });
        continue;
      }

      // Fallback: no policy gate — use legacy requiresApproval check
      if (toolDef?.requiresApproval === true) {
        toolCallsBlocked++;
        toolCallsAwaitingApproval++;
        yield {
          type: "approval_request",
          tool_call_id: toolCall.id,
          name: toolCall.name,
          args: toolCall.args,
          ...approvalRelayStamp(deps, toolCall.name),
        };
        conversationHistory.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: JSON.stringify({ ok: false, error: "Awaiting approval" }),
        });
        continue;
      }

      allBlocked = false;
      yield {
        type: "tool_status",
        name: toolCall.name,
        status: "calling",
        context: toolContext(toolCall.name, toolCall.args),
        tool_call_id: toolCall.id,
        args: toolCall.args,
        started_at: Date.now(),
        mode: toolDef?.embodimentMode,
      };
      let result: ToolResult;
      try {
        result = await deps.tools.execute(toolCall.name, toolCall.args);
      } catch (err: unknown) {
        toolCallsFailed++;
        const msg = err instanceof Error ? err.message : String(err);
        const thrownReason = extractErrorReason(err);
        yield {
          type: "tool_status",
          name: toolCall.name,
          status: "done",
          outcome: "failed",
          result: msg,
          tool_call_id: toolCall.id,
          mode: toolDef?.embodimentMode,
          ...(thrownReason ? { reason: thrownReason } : {}),
        };
        conversationHistory.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: JSON.stringify({ ok: false, error: msg }),
        });
        // Typed-truth log — capture the typed error reason so the
        // dishonest-closing intercept can see frame_stale (the one
        // failure-class field that contradicts a "Done" claim). Other
        // reasons fall through the count-based fallback branches and
        // don't need re-correction here.
        toolResultsLog.push({
          name: toolCall.name,
          ok: false,
          data: null,
          errorReason: thrownReason ?? null,
        });
        continue;
      }
      // Same as the gated path: a runtime-minted refusal is DENIED (A0).
      if (deps.isRuntimeRefusal?.(result) === true) {
        toolCallsBlocked++;
        toolCallsDenied++;
        const reason = result.error ?? "denied";
        yield {
          type: "tool_status",
          name: toolCall.name,
          status: "done",
          outcome: "denied",
          result: reason,
          tool_call_id: toolCall.id,
          mode: toolDef?.embodimentMode,
        };
        conversationHistory.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: JSON.stringify({ ok: false, error: reason }),
        });
        continue;
      }
      toolCallsSucceeded++;
      yield {
        type: "tool_status",
        name: toolCall.name,
        status: "done",
        outcome: result.ok ? "completed" : "failed",
        result: result.data ?? result.error,
        tool_call_id: toolCall.id,
        mode: toolDef?.embodimentMode,
        ...(result.reason ? { reason: result.reason } : {}),
      };

      // Fallback path: no PolicyGate — wrap in boundaries AND detect injection.
      // Same projection as the PolicyGate path: byte-payload kinds compose
      // through the three pixel gates before the AI sees them.
      const fallbackProjectionCtx: ProjectionContext = {
        providerMode: deps.getProviderMode?.() ?? null,
        sensitivity: deps.getEffectiveSensitivity(),
        pixelConsent: deps.getPixelConsent?.() ?? "denied",
      };
      const aiProjectedData = projectForAi(
        result.data,
        fallbackProjectionCtx,
        deps.onPixelOmissionEmitted,
      );
      let wrappedResult = result;
      if (aiProjectedData != null) {
        const dataStr =
          typeof aiProjectedData === "string" ? aiProjectedData : JSON.stringify(aiProjectedData);
        // Lightweight injection detection (subset of @motebit/policy sanitizer)
        const injectionHints: string[] = [];
        if (/ignore\s+(previous|all|above)\s+(instructions|prompts)/i.test(dataStr))
          injectionHints.push("ignore-instructions");
        if (/you\s+are\s+now|new\s+instructions|system\s*:/i.test(dataStr))
          injectionHints.push("identity-override");
        if (/<\|im_start\|>|<\|im_end\|>/i.test(dataStr))
          injectionHints.push("chat-template-markers");
        if (injectionHints.length > 0) {
          yield {
            type: "injection_warning",
            tool_name: toolCall.name,
            patterns: injectionHints,
          };
        }
        wrappedResult = { ...result, data: wrapExternalData(aiProjectedData, toolCall.name) };
      }
      conversationHistory.push({
        role: "tool",
        tool_call_id: toolCall.id,
        content: JSON.stringify(wrappedResult),
      });
      // Typed-truth log — capture the PRE-wrap data (`result.data`,
      // not `wrappedResult.data` which has been wrapped in
      // `[EXTERNAL_DATA]` markers for the AI). The dishonest-closing
      // intercept reads structured fields, not the wrapped string.
      toolResultsLog.push({
        name: toolCall.name,
        ok: true,
        data: result.data,
        errorReason: null,
      });
    }

    // If all tool calls were blocked (denied or approval-gated), don't loop again
    if (allBlocked) {
      break;
    }

    // Behavioral constraint enforcement: detect consecutive identical tool calls
    // and retrieval tools that should force synthesis.
    const calledTools = aiResponse.tool_calls.map((tc) => tc.name);
    const uniqueTools = new Set(calledTools);

    if (uniqueTools.size === 1 && calledTools.length > 0) {
      const toolName = calledTools[0]!;
      if (toolName === lastToolName) {
        consecutiveSameToolCalls++;
      } else {
        consecutiveSameToolCalls = 1;
        lastToolName = toolName;
      }
      // After MAX_CONSECUTIVE_SAME_TOOL identical iterations, force synthesis
      if (consecutiveSameToolCalls >= MAX_CONSECUTIVE_SAME_TOOL) {
        forcesynthesis = true;
        consecutiveSameToolCalls = 0;
        lastToolName = "";
      }
      // Retrieval tools always force synthesis on next iteration
      if (RETRIEVAL_TOOLS.has(toolName)) {
        forcesynthesis = true;
      }
    } else if (calledTools.length > 0) {
      // Multiple different tools — reset tracking
      consecutiveSameToolCalls = 0;
      lastToolName = "";
      // If any retrieval tool was used, force synthesis
      if (calledTools.some((name) => RETRIEVAL_TOOLS.has(name))) {
        forcesynthesis = true;
      }
    }
  }

  if (!finalResponse) {
    throw new Error("No response generated");
  }

  // Empty-response guard: if the model responded with only tags (memory/state)
  // that got stripped, the user sees nothing. Re-prompt once without tools to
  // force visible text. This typically happens when the model reflects on its
  // own internals after a recall_memories call.
  if (finalText.trim() === "" && (toolCallsSucceeded > 0 || priorCompletedTool != null)) {
    conversationHistory.push({
      role: "assistant",
      content: finalResponse.text || "",
      ...((finalResponse.tool_calls?.length ?? 0) > 0
        ? { tool_calls: finalResponse.tool_calls }
        : {}),
    });
    conversationHistory.push({
      role: "user",
      content:
        "[System: your previous response was empty after tag processing. Respond to the user with visible text. Do not emit only tags.]",
    });

    const nudgeContextPack = {
      recent_events: recentEvents,
      relevant_memories: relevantMemories,
      current_state: currentState,
      user_message: "",
      conversation_history: conversationHistory,
      behavior_cues: options?.previousCues,
      tools: undefined, // no tools — must produce text
      sessionInfo: options?.sessionInfo,
    };

    for await (const chunk of provider.generateStream(packFor(nudgeContextPack))) {
      if (chunk.type === "text") {
        yield { type: "text", text: chunk.text };
      } else {
        finalText = chunk.response.text;
        finalResponse = chunk.response;
      }
    }
  }

  // Runtime hard floor — the contract guarantee that every turn ends
  // with at least one visible sentence. The empty-text safety-net
  // above (re-prompt without tools) catches the "model emitted only
  // tags after a successful tool call" case, but two failure modes
  // bypass it:
  //
  //   (1) `toolCallsSucceeded === 0` — the re-prompt is gated on at
  //       least one successful tool call. If every tool call failed
  //       (or none was attempted) AND the model emitted no text, the
  //       safety-net doesn't fire and the user sees silence.
  //
  //   (2) The re-prompt itself returns empty text — possible when
  //       the model is in a state where it consistently emits only
  //       tool_use blocks or only stripped tags. Without a final
  //       fallback, the user sees silence.
  //
  // Witnessed 2026-05-12: user said "type motebit and press enter"
  // on the cloud-browser slab. type_into succeeded; the press-enter
  // action (click_element on search button OR key Enter) hit
  // frame_stale or element_not_found; the AI iterated tool calls
  // without text; the safety-net's re-prompt produced empty text;
  // the user saw a silently-terminated turn with no assistant
  // message at all. The runtime's promise to the user — "if you
  // sent a message, I will respond" — was broken.
  //
  // This floor is a pure-function synthesis over the loop's exit
  // state. It cannot return empty. It is the last line of defense
  // against silent turn termination — model behavior can drift, the
  // safety-net can fail, but this floor is mechanical. Doctrine:
  // motebit-computer.md §"Typed truth on results" applied to the
  // turn-completion contract.
  if (finalText.trim() === "") {
    finalText = synthesizeClosingFallback({
      toolCallsSucceeded: toolCallsSucceeded + (priorCompletedTool != null ? 1 : 0),
      toolCallsFailed,
      lastToolName: lastToolName || priorCompletedTool || priorRefusedTool || "",
      toolCallsAwaitingApproval,
      toolCallsRefusedByHuman: priorRefusedTool != null ? 1 : 0,
    });
    yield { type: "text", text: finalText };
    // Reflect the synthesized text on finalResponse so downstream
    // consumers (memory candidates, conversation persistence, etc.)
    // see a coherent assistant message rather than the empty string
    // they would have seen pre-fix.
    finalResponse = { ...finalResponse, text: finalText };
  }

  // Dishonest-closing intercept — graduates four typed-truth fields
  // from prompt-only teaching to runtime-enforced correction. When
  // the model emits non-empty closing text that claims success
  // ("Done", "submitted", "typed it in", "the page shows...") AND
  // the most recent terminal action's typed truth contradicts the
  // claim AND no successful retry of the same kind followed, append
  // a correction so the user sees the truth before they act on the
  // lie. The streaming model means we cannot UNSEND the model's
  // text; we can only APPEND a correction in the same turn.
  //
  // Fields in scope (dishonesty-class): navigation_triggered,
  // recovery_hint, bot_detection_detected, frame_stale.
  // Out-of-scope (affordance-class): submit_button_id — that's a
  // hint, not a failure signal; including it would trigger spurious
  // overrides.
  //
  // Sync-invariant graduation: each of the four wire fields
  // previously had wire+prompt coverage but no runtime enforcement
  // (2-of-3 of the canonical typed-truth-perception triple). After
  // this intercept, all four are 3-of-3 (wire + prompt + runtime).
  //
  // Doctrine: `runtime-invariants-over-prompt-rules.md` —
  // `synthesizeClosingFallback` was named the exemplar; this is the
  // exemplar extended to its full scope.
  if (finalText.trim() !== "") {
    const correction = detectDishonestClosing({
      finalText,
      toolResultsLog,
    });
    if (correction !== null) {
      yield { type: "text", text: `\n\n${correction}` };
      // Reflect the corrected text on finalResponse so memory
      // candidates / conversation persistence / state inference see
      // the same coherent message the user saw, not the pre-correction
      // claim alone.
      const correctedText = `${finalText}\n\n${correction}`;
      finalText = correctedText;
      finalResponse = { ...finalResponse, text: correctedText };
    }
  }

  // 4. Form memories from candidates (governed if governor present)
  // Cap confidence for tool-derived memories: when tool calls occurred in this turn,
  // memory candidates may be influenced by attacker-controlled tool output.
  const MAX_TOOL_TURN_CONFIDENCE = 0.6;
  const memoriesFormed: MemoryNode[] = [];
  // Defense in depth: filter self-referential memories in the loop, not just in
  // tag parsing. Catches candidates regardless of provider implementation.
  let rawCandidates = finalResponse.memory_candidates.filter((c) => !isSelfReferential(c.content));
  if (toolCallsSucceeded > 0) {
    rawCandidates = rawCandidates.map((c) => ({
      ...c,
      confidence: Math.min(c.confidence, MAX_TOOL_TURN_CONFIDENCE),
    }));
  }
  // Effective-tier floor: when the runtime reports an effective
  // session sensitivity above `none`, every candidate this turn
  // produced is floored to at least that tier. The model classifies
  // candidate sensitivity from content; the runtime knows what
  // sensitive material was in scope (session-elevated state, drops,
  // classified tool outputs). Without this floor, a `secret`-
  // effective turn could emit candidates the model assessed as
  // `none` (because the candidate text itself reads benign), the
  // memory governor's `none` path persists them, and a later
  // none-tier session retrieves the leaked memory. Conservative
  // by design — over-restricting forms recoverable by re-elevating
  // and re-forming, while under-restricting leaks structurally.
  const effectiveTier = deps.getEffectiveSensitivity();
  if (effectiveTier !== SensitivityLevel.None) {
    // Floor each candidate at the effective tier — keep candidates already
    // at or above the floor; raise the rest. Direct rank comparison reads
    // cleaner than the `sensitivityPermits` wrapper here, since the
    // semantic is "is the candidate at or above the floor?" not "does
    // an upper bound permit a candidate?"
    const effectiveRank = rankSensitivity(effectiveTier);
    rawCandidates = rawCandidates.map((c) =>
      rankSensitivity(c.sensitivity) >= effectiveRank ? c : { ...c, sensitivity: effectiveTier },
    );
  }
  const governedCandidates = deps.memoryGovernor
    ? rawCandidates
        .map((c) => {
          const decisions = deps.memoryGovernor!.evaluate([c]);
          const d = decisions[0];
          if (!d || d.memoryClass !== "persistent") return null;
          // Use the governor's potentially modified candidate (capped confidence,
          // reclassified sensitivity, etc.) — not the original.
          return d.candidate;
        })
        .filter((c): c is MemoryCandidate => c !== null)
    : rawCandidates;

  // Provenance stamping — assigned by the forming code path, never the
  // model (docs/doctrine/memory-provenance.md; the <memory> tag carries
  // no source attribute by design). `turnMemorySource` is the one
  // resolver: a turn running another principal's words forms peer_agent
  // (#893 — a memory formed from a customer's motebit_task must never
  // surface in the owner's recall as [from:user]); an owner turn whose tools succeeded forms
  // tool_derived (the same signal caps tool-turn confidence above); a pure
  // owner conversational turn forms user_stated. The foreign fact arrives
  // on THIS turn's deps, set by the runtime per turn.
  const turnSource = turnMemorySource({
    foreignPrincipal: deps.foreignPrincipal,
    toolCallsSucceeded,
  });
  const candidates: AttributedMemoryCandidate[] = governedCandidates.map((c) => ({
    ...c,
    source: turnSource,
    ...(turnCtx ? { source_turn_id: turnCtx.turnId } : {}),
  }));

  // Memory formation pass — embed (parallel), consolidate (sequential),
  // link (cosine-threshold). Extracted into @motebit/memory-graph's
  // `formMemoriesFromCandidates` so a future runtime Worker can call
  // the same function off-thread without duplicating the machinery.
  //
  // When `options.deferMemoryFormation === true`, skip the inline pass
  // and yield a deferred chunk carrying the candidates + retrieval
  // snapshot. The runtime catches it, queues formation in the
  // background, and the user sees their response without waiting on
  // embedding + consolidation. See `MotebitRuntime._memoryFormationQueue`.
  // #943: a foreign turn's formation is ADD-only (`isolated_add`): no
  // similarity lookup against the owner's graph, no REINFORCE / UPDATE /
  // supersede of an owner node, no edge to one. The mode is a required
  // field of the formation deps, decided here from the turn's own mark.
  const formation = turnFormationMode(foreign);
  if (options?.deferMemoryFormation === true) {
    yield {
      type: "memory_formation_deferred",
      candidates: [...candidates],
      relevantMemories: [...relevantMemories],
      formation,
    };
  } else {
    // Classify-neighbor egress floor: on a non-sovereign provider, cap
    // the similarity neighbors consolidateAndForm sends to the external
    // classifier at the context-safe tier so a stored ≥Medical memory
    // can't leak as a neighbor on a benign turn (same floor the idle
    // cycle applies; CONTEXT_SAFE_SENSITIVITY is None|Personal).
    const classifyCeiling =
      deps.getProviderMode?.() === "on-device" ? undefined : SensitivityLevel.Personal;
    const { memoriesFormed: newlyFormed } = await formMemoriesFromCandidates(
      {
        memoryGraph,
        mode: formation,
        consolidationProvider: deps.consolidationProvider,
        sensitivityCeiling: classifyCeiling,
        // The same embedder this turn's retrieval used (memory-formation.ts).
        embed: embedText,
      },
      candidates,
      relevantMemories,
    );
    for (const n of newlyFormed) memoriesFormed.push(n);
  }

  // 4b. Audit: detect memory-worthy patterns the model missed
  const untaggedPatterns = detectUntaggedMemoryPatterns(
    userMessage,
    finalText,
    finalResponse.memory_candidates,
  );
  if (untaggedPatterns.length > 0) {
    await eventStore.appendWithClock({
      event_id: crypto.randomUUID(),
      motebit_id: motebitId,
      timestamp: Date.now(),
      event_type: EventType.MemoryAudit,
      payload: {
        missed_patterns: untaggedPatterns,
        turn_message: userMessage.slice(0, 200),
      },
      tombstoned: false,
    });
  }

  // 5. Push state updates (explicit tags win; fall back to text inference).
  // A FOREIGN turn's state updates are discarded (#943): the live state
  // vector is the owner's interior (`current_state` is projected away from a
  // foreign pack), so another principal's model never sets it — no push, no
  // tick. A stranger's `trust_mode: "minimal"` never reaches the owner's
  // next `[State]`.
  if (!foreign) {
    if (Object.keys(finalResponse.state_updates).length > 0) {
      stateEngine.pushUpdate(finalResponse.state_updates);
    } else {
      const inferred = inferStateFromText(finalResponse.text, stateEngine.getState());
      if (Object.keys(inferred).length > 0) {
        stateEngine.pushUpdate(inferred);
      }
    }
    // Force immediate tick so stateAfter reflects the update (next scheduled
    // tick may be up to 500ms away, but we need current state for display).
    stateEngine.tickNow();
  }

  // 6. Log interaction event
  await eventStore.appendWithClock({
    event_id: crypto.randomUUID(),
    motebit_id: motebitId,
    timestamp: Date.now(),
    event_type: EventType.StateUpdated,
    payload: {
      user_message: userMessage,
      response: finalText,
      memories_formed: memoriesFormed.length,
      // Read back by `interiorEventsPermittedAt` — the exchange's tier.
      sensitivity: deps.getEffectiveSensitivity(),
    },
    tombstoned: false,
  });

  // 7. Compute behavior cues
  const stateAfter = stateEngine.getState();
  const cues = behaviorEngine.compute(stateAfter);

  // TTFT: only when the turn actually streamed text (both stamps set). A
  // text-free turn (tool-only / empty) has no honest time-to-first-token.
  const latency: TurnLatency | undefined =
    firstTokenAt !== undefined && providerCallStart !== undefined
      ? {
          ttft_ms: firstTokenAt - turnStart,
          context_pipeline_ms: contextPipelineMs ?? providerCallStart - turnStart,
          provider_ttft_ms: firstTokenAt - providerCallStart,
          event_query_ms: eventQueryMs,
          embed_ms: embedMs,
          pinned_ms: pinnedMs,
          memory_retrieve_ms: memoryRetrieveMs,
        }
      : undefined;

  yield {
    type: "result",
    result: {
      response: finalText,
      memoriesFormed,
      memoriesRetrieved: relevantMemories,
      stateAfter,
      cues,
      iterations: iteration,
      toolCallsSucceeded,
      toolCallsBlocked,
      toolCallsDenied,
      toolCallsFailed,
      ...(turnCtx && turnCtx.costAccumulated > 0 ? { totalTokens: turnCtx.costAccumulated } : {}),
      ...(latency ? { latency } : {}),
      ...(recalledBasis ? { accrualBasis: recalledBasis } : {}),
    },
  };
}
