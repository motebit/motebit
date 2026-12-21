/**
 * #923 PR 0 follow-up (sanitization gap, sites C and G): `cmdSelfTest`
 * returns relay text only through `sanitizeRelayText`.
 *
 *   - C: `detail` (the refused submission's body). The body here is NOT JSON
 *     and carries raw control bytes, so a revert to the raw body (or a bare
 *     `slice`) returns them.
 *   - G: the 402's relay error `code`, capped at 64 graphemes. The JSON
 *     escape `\u001b` parses to a raw ESC, so the code reaches the hint with
 *     raw control bytes and more than 64 graphemes.
 *
 * Tampered by `scripts/tampers/executor-priced-worker-0.ts`.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { cmdSelfTest } from "../commands/self-test.js";
import type { MotebitRuntime } from "../index.js";

const SELF = "mote-self-923-s";

const runtime = {
  getToolRegistry: () => ({ list: () => [{ name: "echo" }] }),
} as unknown as MotebitRuntime;

const config = {
  relay: { relayUrl: "http://relay.invalid", authToken: "t", motebitId: SELF },
  mintToken: async () => "tok",
};

afterEach(() => vi.restoreAllMocks());

function relay(answer: () => Response): typeof fetch {
  return vi.fn(async (_url: string, init?: RequestInit) =>
    init?.method === "POST" ? answer() : Response.json({ status: "pending" }),
  ) as unknown as typeof fetch;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

describe("#923 PR 0 follow-up: cmdSelfTest sanitizes relay text (sites C, G)", () => {
  it("C: a non-JSON refusal body with raw control bytes is returned clean and capped as detail", async () => {
    // OSC (title) ended by BEL, CSI (clear), a bare BEL, then a flood.
    const body = "\u001b]0;pwned\u0007\u001b[2Jrefused\u0007now " + "x".repeat(300);
    const result = await cmdSelfTest(runtime, {
      ...config,
      fetch: relay(() => new Response(body, { status: 400 })),
    });
    expect(result.data?.status).toBe("failed");
    expect(result.detail).toBe(`refused now ${"x".repeat(188)}… (112 more characters)`);
    expect(String(result.detail)).not.toMatch(CONTROL);
  });

  it("G: a 402 code with raw control bytes is printed clean and capped at 64", async () => {
    const code = "\u001b[31m" + "C".repeat(100) + "\u0007";
    const body = JSON.stringify({ error: "refused\u0007here", code, status: 402 });
    const result = await cmdSelfTest(runtime, {
      ...config,
      fetch: relay(() => new Response(body, { status: 402 })),
    });
    const hint = String(result.data?.hint);
    expect(hint).toBe(`${"C".repeat(64)}… (36 more characters): refused here`);
    expect(result.summary).toContain(hint);
    for (const printed of [hint, result.summary]) expect(printed).not.toMatch(CONTROL);
  });
});
