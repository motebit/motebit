/**
 * The manual live scripts default to a model the provider still serves, in a
 * request shape that model accepts.
 *
 * Born 2026-12-18: #1250 removed the retired `claude-sonnet-4-5-20250929`
 * from `ANTHROPIC_MODELS`, but two manual scripts still fell back to it, so
 * running either with no override failed at the API. The scripts make real
 * billed calls on import, so this test reads their source instead of running
 * them, and checks each fallback against the same sdk table and ai-core
 * request-shape classifiers the provider adapter uses.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ANTHROPIC_MODELS } from "../../packages/sdk/src/models.js";
import {
  modelRejectsSamplingParams,
  modelSupportsExtendedThinking,
} from "../../packages/ai-core/src/core.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

/** The literal after `<envExpr> ?? "` — the script's fallback model. */
function fallback(source: string, envExpr: string): string {
  const escaped = envExpr.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = source.match(new RegExp(`${escaped}\\s*\\?\\?\\s*"([^"]+)"`));
  if (!m) throw new Error(`no fallback found for ${envExpr}`);
  return m[1]!;
}

const served = ANTHROPIC_MODELS as readonly string[];

describe("manual live scripts default to a served model", () => {
  it("validate-extended-thinking-live.ts defaults to a served model that accepts budgeted thinking", () => {
    const model = fallback(
      read("scripts/validate-extended-thinking-live.ts"),
      "process.env.VALIDATE_MODEL",
    );
    expect(served).toContain(model);
    // The script sends `thinking: {type:"enabled", budget_tokens}`: the model
    // must support extended thinking AND not be in the family that removed
    // the budget shape (the adapter sends `{type:"adaptive"}` there instead).
    expect(modelSupportsExtendedThinking(model)).toBe(true);
    expect(modelRejectsSamplingParams(model)).toBe(false);
  });

  it("observe-emergent-interior.ts defaults to a served model, and its usage comment names that default", () => {
    const source = read("scripts/observe-emergent-interior.ts");
    const model = fallback(source, 'process.env["OBSERVE_MODEL"]');
    expect(served).toContain(model);
    const documented = source.match(/OBSERVE_MODEL=(\S+) \(default\)/)?.[1];
    expect(documented).toBe(model);
  });
});
