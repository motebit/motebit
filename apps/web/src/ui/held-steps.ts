/**
 * The owner's held-step record in the goals panel (design
 * runtime-relay-binding 4b §3.3, founder decision A1). Delegated plan steps
 * held at, or for, a relay other than the one bound now, each with its
 * plan, step, reason, relay and since-when. A record, never a toast or a
 * prompt: it says what each step waits for and offers no control that
 * ends a step (owner abandon is deferred, design 4b §5).
 */
import type { HeldPlanStep } from "@motebit/runtime";
import { describeHeldPlanStep } from "@motebit/runtime";

function ago(ms: number): string {
  if (ms < 60_000) return "just now";
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h ago`;
  return `${Math.round(ms / 86_400_000)}d ago`;
}

/** The held-step section, or null when nothing is held. Text only, no controls. */
export function buildHeldStepsSection(
  held: readonly HeldPlanStep[],
  now: number,
  doc: Document = document,
): HTMLElement | null {
  if (held.length === 0) return null;
  // Styled inline from the panel's tokens (apps/web/index.html holds the
  // stylesheet; this record needs only muted text and spacing).
  const section = doc.createElement("section");
  section.className = "goal-held";
  section.style.cssText = "margin:0 0 12px;font-size:12px;color:var(--text-muted)";
  const heading = doc.createElement("div");
  heading.className = "goal-held-heading";
  heading.style.cssText = "font-weight:600;color:var(--text-secondary);margin-bottom:4px";
  heading.textContent = held.length === 1 ? "1 held step" : `${held.length} held steps`;
  section.appendChild(heading);
  for (const h of held) {
    const { status, guidance } = describeHeldPlanStep(h);
    const row = doc.createElement("div");
    row.className = "goal-held-step";
    row.dataset.reason = h.reason;
    row.style.cssText = "padding:4px 0";
    const title = doc.createElement("div");
    title.className = "goal-held-title";
    title.textContent = `${h.plan.title} — step ${h.step.ordinal + 1}: ${h.step.description}`;
    const line = doc.createElement("div");
    line.className = "goal-held-status";
    const since = h.since != null ? ago(Math.max(0, now - h.since)) : "unknown";
    line.textContent = `${status} · since ${since}`;
    const hint = doc.createElement("div");
    hint.className = "goal-held-guidance";
    hint.textContent = guidance;
    row.append(title, line, hint);
    section.appendChild(row);
  }
  return section;
}
