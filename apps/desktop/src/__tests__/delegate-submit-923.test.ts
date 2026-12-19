/**
 * #923 PR 0: the desktop delegate dialog names its worker as `target_agent`
 * and reads a coded 402 in the relay's own words.
 *
 * Tampered by `scripts/tampers/executor-priced-worker-0.ts`.
 */
import { describe, it, expect } from "vitest";
import { delegateSubmitBody, describeDelegate402 } from "../ui/delegate-submit";

describe("#923 PR 0: desktop delegate dialog", () => {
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
