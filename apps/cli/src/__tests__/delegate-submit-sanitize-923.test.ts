/**
 * #923 PR 0 follow-up (sanitization gap, site A): `motebit delegate` prints a
 * non-402 refusal of its task submission through `sanitizeRelayText`, never
 * as raw relay text. The body here is NOT JSON and carries raw control bytes
 * (OSC with BEL, CSI, a bare BEL) and more than the 200-grapheme cap, so a
 * revert to `text.slice(0, 200)` prints them and fails.
 *
 * Tampered by `scripts/tampers/executor-priced-worker-0.ts`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CliConfig } from "../args.js";

const ME = "00000000-0000-4000-8000-0000000009b1";
const WORKER = "00000000-0000-4000-8000-0000000009b2";
const RELAY = "http://relay.invalid";

vi.mock("../config.js", async (orig) => ({
  ...(await orig<typeof import("../config.js")>()),
  loadFullConfig: () => ({ motebit_id: ME, device_id: "device-sanitize-test" }),
}));
vi.mock("../subcommands/_helpers.js", async (orig) => ({
  ...(await orig<typeof import("../subcommands/_helpers.js")>()),
  requireMotebitId: () => ME,
  getRelayUrl: () => RELAY,
  getRelayAuthHeaders: async () => ({ "Content-Type": "application/json" }),
}));

const { handleDelegate } = await import("../subcommands/delegate.js");

/** A non-JSON relay body: OSC (title) ended by BEL, CSI (clear), a bare BEL, then a flood. */
const HOSTILE_BODY = "\u001b]0;pwned\u0007\u001b[2Jrefused\u0007now " + "x".repeat(300);
/** `sanitizeRelayText(HOSTILE_BODY)`: sequences gone, BEL a space, capped at 200 graphemes. */
const HOSTILE_PRINTED = "refused now " + "x".repeat(188) + "… (112 more characters)";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("#923 PR 0 follow-up: motebit delegate sanitizes a non-402 refusal (site A)", () => {
  it("a 400 with raw control bytes in a non-JSON body prints clean and capped", async () => {
    let posts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        if (init?.method === "POST") posts++;
        return new Response(HOSTILE_BODY, { status: 400 });
      }),
    );
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
      errors.push(a.map(String).join(" "));
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);

    await expect(
      handleDelegate({
        positionals: ["delegate", "do the thing"],
        target: WORKER,
        capability: "web_search",
      } as unknown as CliConfig),
    ).rejects.toThrow("exit 1");

    expect(posts).toBe(1);
    expect(errors).toContain(`Task submission failed (400): ${HOSTILE_PRINTED}`);
    for (const line of errors) {
      // eslint-disable-next-line no-control-regex
      expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    }
  });
});
