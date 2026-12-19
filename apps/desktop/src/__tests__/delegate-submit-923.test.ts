/**
 * #923 PR 0: the desktop delegate dialog names its worker as `target_agent`
 * and reads a coded 402 in the relay's own words.
 *
 * Tampered by `scripts/tampers/executor-priced-worker-0.ts`.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { delegateSubmitBody, describeDelegate402 } from "../ui/delegate-submit";

const AGENTS_TS = fileURLToPath(new URL("../ui/agents.ts", import.meta.url));

describe("#923 PR 0: desktop delegate dialog", () => {
  it("agents.ts submits every task through delegateSubmitBody, naming the addressed agent", () => {
    // The dialog's handler is DOM-bound, so its wiring is pinned by source:
    // every task POST's body is the helper's, with the URL's own target as
    // the third argument, and no task body is built inline.
    const src = readFileSync(AGENTS_TS, "utf8");
    const posts = [
      ...src.matchAll(/fetch\(`\$\{syncUrl\}\/agent\/\$\{([\w.]+)\}\/task`,\s*\{([\s\S]*?)\}\);/g),
    ];
    expect(posts.length, "the dialog's task POST was not found").toBeGreaterThan(0);
    for (const [, target, init] of posts) {
      const body =
        /body:\s*JSON\.stringify\(\s*delegateSubmitBody\(\s*[\w.]+,\s*[\w.]+,\s*([\w.]+)\s*\)\s*\)/.exec(
          init!,
        );
      expect(body, "the task body is not delegateSubmitBody(...)").not.toBeNull();
      expect(body![1], "target_agent is not the addressed agent").toBe(target);
    }
    expect(src, "a task body is built inline").not.toMatch(/submitted_by\s*:/);
  });

  it("the body names the chosen agent as target_agent", () => {
    expect(delegateSubmitBody("do it", "mote-me", "mote-worker")).toEqual({
      prompt: "do it",
      submitted_by: "mote-me",
      target_agent: "mote-worker",
    });
  });

  it("a coded 402 is the relay's words, never 'add funds'", () => {
    const text = describeDelegate402(
      JSON.stringify({
        error: "Paid direct delegation requires a P2P payment_proof",
        code: "TASK_P2P_PROOF_REQUIRED",
        status: 402,
      }),
    );
    expect(text).toContain("TASK_P2P_PROOF_REQUIRED");
    expect(text).toContain("requires a P2P payment_proof");
    expect(text).not.toMatch(/funds/i);
  });

  it("a codeless 402 (the x402 challenge) still reads as funding", () => {
    expect(describeDelegate402("Payment Required")).toBe(
      "Insufficient balance. Add funds and try again.",
    );
  });
});
