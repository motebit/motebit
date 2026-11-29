/**
 * The owner's held-step view on the CLI (design runtime-relay-binding 4b
 * §3.3, founder decision A1): delegated plan steps held at, or for, a relay
 * other than the one bound. A calm record under `motebit goal list`, never
 * a prompt: it says what each step waits for and offers no action that
 * ends a step (owner abandon is deferred, design 4b §5).
 */
import type { HeldPlanStep } from "@motebit/runtime";
import { describeHeldPlanStep } from "@motebit/runtime";
import { sanitizeRelayText } from "@motebit/sync-engine";
import { formatTimeAgo } from "./utils.js";

/** The lines of the held-step section; empty when nothing is held. */
export function formatHeldPlanSteps(held: readonly HeldPlanStep[], now: number): string[] {
  if (held.length === 0) return [];
  const lines = [`Held delegated steps (${held.length}):`, ""];
  for (const h of held) {
    // `goal list` binds no relay: never "the relay connected now".
    const { status, guidance } = describeHeldPlanStep(h, { relayBound: false });
    const since = h.since != null ? formatTimeAgo(Math.max(0, now - h.since)) : "unknown";
    const plan = sanitizeRelayText(h.plan.title);
    const step = sanitizeRelayText(h.step.description);
    lines.push(`  ${h.plan.plan_id.slice(0, 8)}  ${plan} — step ${h.step.ordinal + 1}: ${step}`);
    lines.push(`            ${sanitizeRelayText(status)} (since ${since})`);
    lines.push(`            ${sanitizeRelayText(guidance)}`);
  }
  return lines;
}
