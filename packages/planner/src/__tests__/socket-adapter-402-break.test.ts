/**
 * #923 PR 0: the socket plan-step adapter stops on a 402.
 *
 * A 402 on submission is a refusal before admission. After PR 3a a relay
 * answers an unmeetable capability-routing request with 402
 * `TASK_P2P_PROOF_REQUIRED`; asking again under a rotated key asks the same
 * priced question and is refused the same way, while each attempt reports a
 * failure to the trust hook. The polling adapter (`delegate --plan`) already
 * stops; the socket adapter now does too, and reports the relay's own words.
 *
 * Tampered by `scripts/tampers/executor-priced-worker-0.ts`.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { DeviceCapability, StepStatus } from "@motebit/sdk";
import type { PlanStep, PlanId } from "@motebit/sdk";
import { RelayDelegationAdapter } from "../delegation-adapter.js";

const TEST_RELAY = { pinKey: "relay.invalid", publicKey: null } as const;

const step: PlanStep = {
  step_id: "step-923",
  plan_id: "plan-923" as PlanId,
  ordinal: 0,
  description: "Paid step",
  prompt: "Do the paid thing",
  depends_on: [],
  optional: false,
  status: StepStatus.Pending,
  required_capabilities: [DeviceCapability.HttpMcp],
  result_summary: null,
  error_message: null,
  tool_calls_made: 0,
  started_at: null,
  completed_at: null,
  retry_count: 0,
  updated_at: 0,
};

const P2P_402 = JSON.stringify({
  error: "Paid delegation settles P2P: no free worker can take this capability",
  code: "TASK_P2P_PROOF_REQUIRED",
  status: 402,
});

afterEach(() => vi.unstubAllGlobals());

describe("#923 PR 0: the socket adapter stops on a 402", () => {
  it("a coded 402 is posted once, never retried under a new key, and reported in the relay's words", async () => {
    let posts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "POST") posts++;
        return new Response(P2P_402, { status: 402 });
      }),
    );
    const failures: string[] = [];
    const adapter = new RelayDelegationAdapter({
      relayIdentity: TEST_RELAY,
      syncUrl: "http://relay.test",
      motebitId: "mote-923",
      sendRaw: vi.fn(),
      onCustomMessage: () => () => {},
      maxDelegationRetries: 2,
      onDelegationFailure: (_s, _a, error) => failures.push(error),
    });
    await expect(adapter.delegateStep(step, 5000)).rejects.toThrow(
      /HTTP 402.*TASK_P2P_PROOF_REQUIRED: Paid delegation settles P2P/,
    );
    expect(posts, "a 402 refusal is not retried").toBe(1);
    expect(failures).toHaveLength(1);
  });
});
