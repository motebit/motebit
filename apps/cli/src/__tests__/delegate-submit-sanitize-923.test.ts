/**
 * #923 PR 0 follow-up (sanitization gap): `motebit delegate` prints relay
 * text only through `sanitizeRelayText`, never raw.
 *
 *   - site A: a non-402 refusal of the task submission;
 *   - the 402 `code` in `describeDelegateSubmit402`, capped at 64 (the JSON
 *     escape `\u001b` parses to a raw ESC);
 *   - a discovery failure (no `--target`).
 *
 * Each body carries raw control bytes (OSC with BEL, CSI, a bare BEL) and
 * more than the cap, so a revert to a raw value or `slice(0, 200)` prints
 * them and fails.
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
/** A coded 402 whose code is hostile and overlong. */
const HOSTILE_402 = JSON.stringify({
  error: "refused\u0007here",
  code: "\u001b[31m" + "C".repeat(100) + "\u0007",
  status: 402,
});
const HOSTILE_402_PRINTED = `The relay refused payment (${"C".repeat(64)}… (36 more characters)): refused here`;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Run `motebit delegate` against a relay answering every request with `answer`; returns printed lines. */
async function run(answer: () => Response, target: string | undefined): Promise<string[]> {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => answer()),
  );
  const printed: string[] = [];
  const record = (...a: unknown[]): void => {
    printed.push(a.map(String).join(" "));
  };
  vi.spyOn(console, "error").mockImplementation(record);
  vi.spyOn(console, "log").mockImplementation(record);
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`exit ${code}`);
  }) as never);
  await expect(
    handleDelegate({
      positionals: ["delegate", "do the thing"],
      ...(target != null ? { target } : {}),
      capability: "web_search",
    } as unknown as CliConfig),
  ).rejects.toThrow("exit 1");
  for (const line of printed) expect(line).not.toMatch(CONTROL);
  return printed;
}

describe("#923 PR 0 follow-up: motebit delegate sanitizes a non-402 refusal (site A)", () => {
  it("a 400 with raw control bytes in a non-JSON body prints clean and capped", async () => {
    const printed = await run(() => new Response(HOSTILE_BODY, { status: 400 }), WORKER);
    expect(printed).toContain(`Task submission failed (400): ${HOSTILE_PRINTED}`);
  });
});

describe("#923 PR 0 follow-up: motebit delegate sanitizes relay text (402 code, discovery)", () => {
  it("a 402 code with raw control bytes is printed clean and capped at 64", async () => {
    const printed = await run(() => new Response(HOSTILE_402, { status: 402 }), WORKER);
    expect(printed).toContain(HOSTILE_402_PRINTED);
  });

  it("a discovery failure with raw control bytes in a non-JSON body prints clean and capped", async () => {
    const printed = await run(() => new Response(HOSTILE_BODY, { status: 500 }), undefined);
    expect(printed).toContain(`Discovery failed (500): ${HOSTILE_PRINTED}`);
  });

  it("a 402's words are capped by grapheme with the 'more characters' suffix, never split mid-pair", async () => {
    // 250 astral graphemes (two UTF-16 units each): a 300-unit slice would cut
    // at 150 graphemes and drop the suffix.
    const body = JSON.stringify({ error: "😀".repeat(250), code: "SOME_CODE", status: 402 });
    const printed = await run(() => new Response(body, { status: 402 }), WORKER);
    expect(printed).toContain(
      `The relay refused payment (SOME_CODE): ${"😀".repeat(200)}… (50 more characters)`,
    );
  });
});
