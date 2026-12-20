/**
 * #923 PR 0: the REPL's `/delegate <id>` NAMES its worker as `target_agent`,
 * the way `motebit delegate` already does.
 *
 * An explicit `target_agent` equal to the path agent pins the task to that
 * agent whatever token carries it (services/relay rule 33; today's relay
 * already accepts it, `submissionTerms`). Without it, `/delegate <own id>`
 * is a self-path submission, which the relay after PR 3a reads as a
 * capability-routing request, and a master-token `/delegate <other>` naming
 * an unknown submitter is unpinned (#1112 F1).
 *
 * Tampered by `scripts/tampers/executor-priced-worker-0.ts`.
 */
import { describe, it, expect, vi, afterEach } from "vitest";

await vi.hoisted(async () => {
  // CONFIG_DIR is read at module load: never the developer's ~/.motebit.
  const fs = await import("node:fs");
  const os = await import("node:os");
  const p = await import("node:path");
  process.env["MOTEBIT_CONFIG_DIR"] = fs.mkdtempSync(p.join(os.tmpdir(), "motebit-923-cfg-"));
  for (const k of ["MOTEBIT_SYNC_URL", "MOTEBIT_API_TOKEN", "MOTEBIT_SYNC_TOKEN"])
    delete process.env[k];
});

import { bindOperatorTokenForTest } from "./bind-operator-token-for-test.js";
import { handleSlashCommand, type ReplContext } from "../index.js";
import type { MotebitRuntime } from "@motebit/runtime";
import type { MotebitDatabase } from "@motebit/persistence";
import type { CliConfig } from "../args.js";

const OTHER = "00000000-0000-4000-8000-000000000923";
const SELF = "00000000-0000-4000-8000-0000000009a3";

interface Post {
  url: string;
  body: Record<string, unknown>;
}

const INSUFFICIENT_402 = (): Response =>
  new Response(
    JSON.stringify({ error: "Insufficient funds", code: "INSUFFICIENT_FUNDS", status: 402 }),
    { status: 402 },
  );

/** Run `/delegate <target> <prompt>` as `self`; the relay refuses the POST so nothing polls. */
async function replDelegate(
  target: string,
  self: string,
  answer: () => Response = INSUFFICIENT_402,
  printed: string[] = [],
): Promise<Post[]> {
  const posts: Post[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        posts.push({ url: String(url), body: JSON.parse(init.body as string) as Post["body"] });
        return answer();
      }
      return new Response("not found", { status: 404 });
    }),
  );
  const record = (...a: unknown[]): void => {
    printed.push(a.map(String).join(" "));
  };
  vi.spyOn(console, "log").mockImplementation(record);
  vi.spyOn(console, "error").mockImplementation(record);
  const repl: ReplContext = {
    moteDb: {} as MotebitDatabase,
    motebitId: self,
    mcpAdapters: [],
  };
  const config = {
    syncUrl: "http://relay.test",
    syncToken: "operator-token",
  } as unknown as CliConfig;
  bindOperatorTokenForTest(
    process.env["MOTEBIT_CONFIG_DIR"]!,
    "http://relay.test",
    "operator-token",
  );
  await handleSlashCommand(
    "delegate",
    `${target} summarize this`,
    {} as MotebitRuntime,
    config,
    undefined,
    repl,
  );
  return posts;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("#923 PR 0: REPL /delegate names its worker (cell 24)", () => {
  it("/delegate <other id> posts to that agent AND names it as target_agent", async () => {
    const posts = await replDelegate(OTHER, SELF);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toBe(`http://relay.test/agent/${OTHER}/task`);
    expect(posts[0]!.body).toMatchObject({
      prompt: "summarize this",
      submitted_by: SELF,
      target_agent: OTHER,
    });
  });

  it("/delegate <own id> names this motebit as target_agent (a self-pin, never a routing request)", async () => {
    const posts = await replDelegate(SELF, SELF);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toBe(`http://relay.test/agent/${SELF}/task`);
    expect(posts[0]!.body).toMatchObject({ submitted_by: SELF, target_agent: SELF });
    expect(posts[0]!.body).not.toHaveProperty("payment_proof");
  });
});

describe("#923 PR 0 follow-up: REPL /delegate sanitizes a non-402 refusal (site B)", () => {
  // A non-JSON relay body: OSC (title) ended by BEL, CSI (clear), a bare BEL, then a flood.
  const hostile = "\u001b]0;pwned\u0007\u001b[2Jrefused\u0007now " + "x".repeat(300);

  it("a 400 with raw control bytes in a non-JSON body prints clean and capped", async () => {
    const printed: string[] = [];
    const posts = await replDelegate(
      OTHER,
      SELF,
      () => new Response(hostile, { status: 400 }),
      printed,
    );
    expect(posts).toHaveLength(1);
    // `sanitizeRelayText(hostile)`: sequences gone, BEL a space, capped at 200 graphemes.
    expect(printed).toContain(
      `Task submission failed (400): refused now ${"x".repeat(188)}… (112 more characters)`,
    );
    for (const line of printed) {
      // eslint-disable-next-line no-control-regex
      expect(line).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    }
  });
});

describe("#923 PR 0 follow-up: REPL sanitizes relay text (402 code, relayFetch)", () => {
  // eslint-disable-next-line no-control-regex
  const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

  it("/delegate: a 402 code with raw control bytes is printed clean and capped at 64", async () => {
    const printed: string[] = [];
    const hostile402 = JSON.stringify({
      error: "refused\u0007here",
      code: "\u001b[31m" + "C".repeat(100) + "\u0007",
      status: 402,
    });
    await replDelegate(OTHER, SELF, () => new Response(hostile402, { status: 402 }), printed);
    expect(printed).toContain(
      `The relay refused payment (${"C".repeat(64)}… (36 more characters)): refused here`,
    );
    for (const line of printed) expect(line).not.toMatch(CONTROL);
  });

  it("/discover: a relay failure with raw control bytes in a non-JSON body prints clean and capped", async () => {
    const hostile = "\u001b]0;pwned\u0007\u001b[2Jrefused\u0007now " + "x".repeat(300);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(hostile, { status: 400 })),
    );
    const printed: string[] = [];
    const record = (...a: unknown[]): void => {
      printed.push(a.map(String).join(" "));
    };
    vi.spyOn(console, "log").mockImplementation(record);
    vi.spyOn(console, "error").mockImplementation(record);
    bindOperatorTokenForTest(
      process.env["MOTEBIT_CONFIG_DIR"]!,
      "http://relay.test",
      "operator-token",
    );
    await handleSlashCommand(
      "discover",
      "",
      {} as MotebitRuntime,
      { syncUrl: "http://relay.test", syncToken: "operator-token" } as unknown as CliConfig,
      undefined,
      { moteDb: {} as MotebitDatabase, motebitId: SELF, mcpAdapters: [] } as ReplContext,
    );
    expect(printed).toContain(
      `Discovery failed (400): refused now ${"x".repeat(188)}… (112 more characters)`,
    );
    for (const line of printed) expect(line).not.toMatch(CONTROL);
  });
});
