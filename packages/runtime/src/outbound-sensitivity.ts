/**
 * The outbound-while-elevated tool refusal (outbound-sensitivity
 * containment, increment A0).
 *
 * ONE rule at the tool boundary, evaluated by the registry hook the runtime
 * installs once (`SimpleToolRegistry.installSensitivityGuard`), before the
 * money guard, on every path that reaches `execute` — the AI loop,
 * `invokeLocalTool`, `executeToolGated`, the approval resume, the attached
 * surface and every served call:
 *
 *   effective sensitivity ≥ Medical  AND  tool.outbound !== false  ⇒  refuse
 *
 * WHATEVER the provider. The model's location and the tool's destination are
 * independent boundaries: on-device inference does not make a network tool
 * private. The provider-sovereign carve-out lives only on the AI-call
 * boundary (`assertSensitivityPermitsAiCall`), never here. An undefined
 * `outbound` counts as outbound (fail closed): an undeclared tool is refused
 * while elevated.
 *
 * The refusal is RETURNED, never thrown, and is marked as the runtime's own
 * by object identity (the `isRelayChangedResult` pattern): a handler cannot
 * forge one from its text, so callers record it as `denied`, not `failed`.
 */
import type { ToolDefinition, ToolResult } from "@motebit/sdk";
import { SensitivityLevel, rankSensitivity } from "@motebit/sdk";

/**
 * True when a tool with definition `def` must be refused at effective tier
 * `effective`. The whole predicate — no provider term.
 */
export function outboundRefusedAt(effective: SensitivityLevel, def: ToolDefinition): boolean {
  return (
    rankSensitivity(effective) >= rankSensitivity(SensitivityLevel.Medical) &&
    def.outbound !== false
  );
}

/** Module-private: only {@link outboundSensitivityRefusal} adds to it. */
const MINTED = new WeakSet<object>();

/**
 * A fresh refusal marked as the runtime's own. `error` is the caller-facing
 * text: descriptive for the owner, content-free for a foreign principal.
 */
export function outboundSensitivityRefusal(error: string): ToolResult {
  const refusal: ToolResult = { ok: false, error };
  MINTED.add(refusal);
  return refusal;
}

/** True only for a refusal {@link outboundSensitivityRefusal} minted — by identity, never by text. */
export function isOutboundSensitivityRefusal(result: unknown): boolean {
  return typeof result === "object" && result !== null && MINTED.has(result);
}

/** The owner's descriptive refusal. Names the tool and the tier; never content. */
export function ownerOutboundRefusalMessage(toolName: string, effective: SensitivityLevel): string {
  return `Sensitivity: tool "${toolName}" sends data off this device and is refused while this session is ${effective}. Lower the session sensitivity to use it.`;
}

/** The ledger reason a refused call's completion row carries. */
export const OUTBOUND_REFUSED_REASON = "outbound_refused_while_elevated";
