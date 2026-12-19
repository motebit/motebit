/**
 * #923 PR 0 ("client first") — the client half of "the priced worker is the
 * executing worker" (design rev 7.1, cells 10, 13 and 24; mutants M22, M33).
 *
 * PR 0 changes clients only, so that they work against today's relay AND
 * against the relay after PR 3a:
 *
 *   - cell 13 / 24: `cmdSelfTest` NAMES itself as `target_agent` (equal to
 *     the path agent). Today's relay already accepts a non-P2P `target_agent`
 *     equal to the path agent (`submissionTerms`), and pins it (rule 33): the
 *     probe runs on this motebit or on no one. After PR 3a an unnamed
 *     self-path submission becomes a routing request, so an old body could
 *     be refused 402 — the named body keeps its meaning on both relays.
 *   - cell 24: a 402 that carries a relay code is printed in the relay's own
 *     words, never as "fund" (a deposit never clears `TASK_P2P_PROOF_REQUIRED`).
 *   - cell 10 (client side): `classifyRelayError` reads PR 3b's
 *     `TASK_NO_ELIGIBLE_WORKER` (422) as `no_routing`, never as a malformed
 *     request or an unknown error.
 *
 * Tampered by `scripts/tampers/executor-priced-worker-0.ts`.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { cmdSelfTest } from "../commands/self-test.js";
import { classifyRelayError } from "../relay-delegation.js";
import type { MotebitRuntime } from "../index.js";

const SELF = "mote-self-923";

const runtime = {
  getToolRegistry: () => ({ list: () => [{ name: "echo" }, { name: "code_review" }] }),
} as unknown as MotebitRuntime;

const config = {
  relay: { relayUrl: "http://relay.test", authToken: "t", motebitId: SELF },
  mintToken: async () => "tok",
};

afterEach(() => vi.restoreAllMocks());

interface Post {
  url: string;
  body: Record<string, unknown>;
}

/** An injected fetch that answers the submission with `answer` and records it. */
function relay(answer: () => Response): { fetch: typeof fetch; posts: Post[] } {
  const posts: Post[] = [];
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      posts.push({ url, body: JSON.parse(init.body as string) as Record<string, unknown> });
      return answer();
    }
    return Response.json({ status: "pending" });
  });
  return { fetch: fn as unknown as typeof fetch, posts };
}

describe("#923 PR 0: cmdSelfTest names itself as its worker (cells 13, 24)", () => {
  it("the submission is addressed to AND names this motebit as target_agent", async () => {
    const r = relay(() => Response.json({ task_id: "t1" }, { status: 201 }));
    const result = await cmdSelfTest(runtime, { ...config, fetch: r.fetch });
    expect(result.data?.status).toBe("auth_verified");
    expect(r.posts).toHaveLength(1);
    const post = r.posts[0]!;
    expect(post.url).toBe(`http://relay.test/agent/${SELF}/task`);
    expect(post.body).toMatchObject({
      prompt: "self-test",
      submitted_by: SELF,
      target_agent: SELF,
      required_capabilities: ["code_review"],
    });
    // A self-pin is never a P2P submission: no proof rides on it.
    expect(post.body).not.toHaveProperty("payment_proof");
  });
});

describe("#923 PR 0: a coded 402 is printed in the relay's own words (cell 24)", () => {
  const coded = JSON.stringify({
    error:
      "Paid delegation settles P2P: pay the worker with a payment_proof, or name target_agent = your own id",
    code: "TASK_P2P_PROOF_REQUIRED",
    status: 402,
  });

  it("a 402 carrying a code reports the code and the relay's message, never 'fund'", async () => {
    const r = relay(() => new Response(coded, { status: 402 }));
    const result = await cmdSelfTest(runtime, { ...config, fetch: r.fetch });
    expect(result.data?.status).toBe("failed");
    expect(result.data?.httpStatus).toBe(402);
    const hint = String(result.data?.hint);
    expect(hint).toContain("TASK_P2P_PROOF_REQUIRED");
    expect(hint).toContain("name target_agent = your own id");
    expect(hint).not.toMatch(/fund/i);
    // Every surface prints the summary (the CLI daemon logs only that line).
    expect(result.summary).toContain(hint);
    expect(result.summary).not.toMatch(/fund the agent/i);
  });

  it("a codeless 402 (the x402 challenge) still reads as funding", async () => {
    const r = relay(() => new Response("Payment Required", { status: 402 }));
    const result = await cmdSelfTest(runtime, { ...config, fetch: r.fetch });
    expect(result.data?.hint).toBe("Fund the agent's budget on the relay.");
  });

  it("the relay's words are sanitized before they reach a log line or a panel", async () => {
    const hostile = JSON.stringify({
      error: "\u001b]0;pwned\u0007refused\u001b[2J here",
      code: "INSUFFICIENT_FUNDS",
      status: 402,
    });
    const r = relay(() => new Response(hostile, { status: 402 }));
    const result = await cmdSelfTest(runtime, { ...config, fetch: r.fetch });
    expect(result.summary).toContain("INSUFFICIENT_FUNDS: refused here");
    for (const printed of [result.summary, String(result.detail), String(result.data?.hint)]) {
      // eslint-disable-next-line no-control-regex
      expect(printed).not.toMatch(/[\u0000-\u001f\u007f]/);
    }
  });
});

describe("#923 PR 0: classifyRelayError reads TASK_NO_ELIGIBLE_WORKER (cell 10, client side)", () => {
  it("422 TASK_NO_ELIGIBLE_WORKER is no_routing, with the relay's message", () => {
    const body = JSON.stringify({
      error: "No worker other than the submitter can take this capability",
      code: "TASK_NO_ELIGIBLE_WORKER",
      status: 422,
    });
    expect(classifyRelayError(422, body)).toEqual({
      code: "no_routing",
      message: "No worker other than the submitter can take this capability",
      status: 422,
    });
  });

  it("the code decides, whatever the status (a 400 carrying it is still no_routing)", () => {
    const body = JSON.stringify({ error: "x", code: "TASK_NO_ELIGIBLE_WORKER", status: 400 });
    expect(classifyRelayError(400, body).code).toBe("no_routing");
  });

  it("an uncoded 422 stays unknown (no guess from the status alone)", () => {
    expect(classifyRelayError(422, "nope").code).toBe("unknown");
  });
});
