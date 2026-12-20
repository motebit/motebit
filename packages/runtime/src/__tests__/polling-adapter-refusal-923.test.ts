/**
 * #923 PR 0 follow-up: the HTTP-polling plan-step adapter (`delegate --plan`)
 * stops on a relay refusal of the submission by typed markers
 * (`refusedPayment` for a 402, `refusedSubmission` for any other non-5xx),
 * set where the submission's answer is read, never by matching "HTTP 402" or
 * "Relay task submission failed" in the message. A worker's failed receipt
 * whose text contains either phrase is a worker failure, retried on another
 * worker like any other.
 *
 * Tampered by `scripts/tampers/executor-priced-worker-0.ts`.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { StepStatus } from "@motebit/sdk";
import type { PlanStep, PlanId, ExecutionReceipt, MotebitId, DeviceId } from "@motebit/sdk";
import { PlanStepAdapterOwner } from "../plan-step-adapter.js";
import type { RelayBindingSnapshot } from "../relay-binding.js";

const ME = "mote-923-poll";
const RELAY = "https://relay.invalid";

const snapshot: RelayBindingSnapshot = {
  syncUrl: RELAY,
  authToken: async () => "t",
  tools: true,
  invokeCapability: false,
  generation: 1,
};

const step: PlanStep = {
  step_id: "step-923-p",
  plan_id: "plan-923-p" as PlanId,
  ordinal: 0,
  description: "Polled step",
  prompt: "Do the thing",
  depends_on: [],
  optional: false,
  status: StepStatus.Pending,
  required_capabilities: ["stdio_mcp" as never],
  result_summary: null,
  error_message: null,
  tool_calls_made: 0,
  started_at: null,
  completed_at: null,
  retry_count: 0,
  updated_at: 0,
};

function receipt(taskId: string, status: "completed" | "failed", result: string): ExecutionReceipt {
  return {
    task_id: taskId,
    motebit_id: (status === "failed" ? "agent-bad" : "agent-good") as MotebitId,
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

function adapter() {
  const owner = new PlanStepAdapterOwner({
    motebitId: ME,
    getBinding: () => snapshot,
    install: () => {},
  });
  const a = owner.installPolling({ pollIntervalMs: 1, maxRetries: 2 });
  if (a == null) throw new Error("no polling adapter");
  return a;
}

afterEach(() => vi.unstubAllGlobals());

/** Answers every POST with `answer`; counts the POSTs. */
function refusingRelay(answer: () => Response): { posts: () => number } {
  let posts = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts++;
        return answer();
      }
      return Response.json({ receipt: null });
    }),
  );
  return { posts: () => posts };
}

/** Admits task-N per POST; task-1's receipt fails with `failure`, later tasks complete. */
function failingThenGoodRelay(failure: string): { posts: () => number } {
  let posts = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts++;
        return Response.json({ task_id: `task-${posts}` });
      }
      const id = String(url).split("/").pop()!;
      return Response.json({
        receipt:
          id === "task-1" ? receipt(id, "failed", failure) : receipt(id, "completed", "done"),
      });
    }),
  );
  return { posts: () => posts };
}

const D = "#923 PR 0 follow-up: the polling adapter's refusal markers";

describe(D, () => {
  it("a 402 refusal is posted once, never retried", async () => {
    const relay = refusingRelay(
      () => new Response(JSON.stringify({ error: "no", code: "X" }), { status: 402 }),
    );
    await expect(adapter().delegateStep(step, 2000)).rejects.toThrow(/HTTP 402/);
    expect(relay.posts()).toBe(1);
  });

  it("a 4xx refusal of the submission is posted once, never retried", async () => {
    const relay = refusingRelay(() => new Response("nope", { status: 422 }));
    await expect(adapter().delegateStep(step, 2000)).rejects.toThrow(/Delegation failed after 1/);
    expect(relay.posts()).toBe(1);
  });

  it("a worker's failed receipt whose text says '(HTTP 402)' is still retried on another worker", async () => {
    const relay = failingThenGoodRelay("upstream said (HTTP 402) Payment Required");
    const result = await adapter().delegateStep(step, 2000);
    expect(result.task_id).toBe("task-2");
    expect(relay.posts()).toBe(2);
  });

  it("a worker's failed receipt whose text says 'Relay task submission failed' is still retried on another worker", async () => {
    const relay = failingThenGoodRelay("sub-call: Relay task submission failed (400): bad input");
    const result = await adapter().delegateStep(step, 2000);
    expect(result.task_id).toBe("task-2");
    expect(relay.posts()).toBe(2);
  });
});
