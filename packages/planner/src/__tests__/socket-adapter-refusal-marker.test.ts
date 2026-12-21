/**
 * #923 PR 0 follow-up: the socket adapter stops on a relay refusal of the
 * submission by a typed marker (`refusedSubmission`), set where the refusal
 * is read, never by matching "Relay task submission failed" in the message.
 * The same move PR 0 made for the 402 (`refusedPayment`).
 *
 * Tampered by `scripts/tampers/executor-priced-worker-0.ts`.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { DeviceCapability, StepStatus } from "@motebit/sdk";
import type { PlanStep, PlanId, ExecutionReceipt, MotebitId, DeviceId } from "@motebit/sdk";
import { RelayDelegationAdapter } from "../delegation-adapter.js";

const TEST_RELAY = { pinKey: "relay.invalid", publicKey: null } as const;

const step: PlanStep = {
  step_id: "step-923-f",
  plan_id: "plan-923-f" as PlanId,
  ordinal: 0,
  description: "Refused step",
  prompt: "Do the thing",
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

afterEach(() => vi.unstubAllGlobals());

function receipt(
  taskId: string,
  status: "completed" | "failed",
  worker: string,
  result: string,
): ExecutionReceipt {
  return {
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
  };
}

describe("#923 PR 0 follow-up: the socket adapter's refusal marker", () => {
  it("a 4xx refusal of the submission is posted once, whatever its body says", async () => {
    let posts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "POST") posts++;
        // A body with none of the adapter's own wording in it.
        return new Response("\u001b[31mnope\u0007", { status: 422 });
      }),
    );
    const failures: string[] = [];
    const adapter = new RelayDelegationAdapter({
      relayIdentity: TEST_RELAY,
      syncUrl: "http://relay.test",
      motebitId: "mote-923-f",
      sendRaw: vi.fn(),
      onCustomMessage: () => () => {},
      maxDelegationRetries: 2,
      onDelegationFailure: (_s, _a, error) => failures.push(error),
    });
    await expect(adapter.delegateStep(step, 5000)).rejects.toThrow(/Delegation failed after 1/);
    expect(posts, "a refusal before admission is not retried").toBe(1);
    expect(failures).toHaveLength(1);
  });

  it("a worker's failed receipt whose text says 'Relay task submission failed' is still retried on another worker", async () => {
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
    const adapter = new RelayDelegationAdapter({
      relayIdentity: TEST_RELAY,
      syncUrl: "http://relay.test",
      motebitId: "mote-923-f",
      sendRaw: vi.fn(),
      onCustomMessage: (listener) => {
        cb.current = listener;
        return () => {
          cb.current = null;
        };
      },
      maxDelegationRetries: 2,
    });
    const run = adapter.delegateStep(step, 5000).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await new Promise((r) => setTimeout(r, 20));
    // The worker's own failure text happens to read like the relay refusal.
    cb.current?.({
      type: "task_result",
      task_id: "task-1",
      receipt: receipt(
        "task-1",
        "failed",
        "agent-bad",
        "sub-call: Relay task submission failed (400): bad input",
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
