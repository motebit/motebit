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
import type { PlanStep, PlanId, ExecutionReceipt, MotebitId, DeviceId } from "@motebit/sdk";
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

  it("a worker's failed receipt whose text says '(HTTP 402)' is still retried on another worker", async () => {
    let posts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "POST") posts++;
        return Response.json({ task_id: `task-${posts}` });
      }),
    );
    const cb: { current: ((msg: { type: string; [key: string]: unknown }) => void) | null } = {
      current: null,
    };
    const receipt = (
      taskId: string,
      status: "completed" | "failed",
      worker: string,
      result: string,
    ): ExecutionReceipt => ({
      task_id: taskId,
      motebit_id: worker as MotebitId,
      device_id: "device" as DeviceId,
      submitted_at: 0,
      completed_at: 0,
      status,
      result,
      tools_used: [],
      memories_formed: 0,
      prompt_hash: "p",
      result_hash: "r",
      suite: "motebit-jcs-ed25519-b64-v1",
      signature: "sig",
    });
    const adapter = new RelayDelegationAdapter({
      relayIdentity: TEST_RELAY,
      syncUrl: "http://relay.test",
      motebitId: "mote-923",
      sendRaw: vi.fn(),
      onCustomMessage: (listener) => {
        cb.current = listener;
        return () => {
          cb.current = null;
        };
      },
      maxDelegationRetries: 2,
    });
    // Settled into a value at once, so a premature rejection is this test's
    // failure, never an unhandled rejection between the frames below.
    const run = adapter.delegateStep(step, 5000).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await new Promise((r) => setTimeout(r, 20));
    // The worker's own failure text happens to read like a relay 402.
    cb.current?.({
      type: "task_result",
      task_id: "task-1",
      receipt: receipt(
        "task-1",
        "failed",
        "agent-bad",
        "upstream API said (HTTP 402) Payment Required",
      ),
    });
    await new Promise((r) => setTimeout(r, 20));
    cb.current?.({
      type: "task_result",
      task_id: "task-2",
      receipt: receipt("task-2", "completed", "agent-good", "done"),
    });
    const outcome = await run;
    expect(outcome.ok ? null : String(outcome.error), "the step must not fail").toBeNull();
    if (outcome.ok) expect(outcome.value.task_id).toBe("task-2");
    expect(posts, "a worker's failure is retried on another worker").toBe(2);
  });
});
