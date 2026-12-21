/**
 * #923 PR 0 follow-up: the REPL's `/connect` prints a refused device
 * registration's body only through `sanitizeRelayText`, never raw. The body
 * is NOT JSON and carries raw control bytes (OSC with BEL, CSI, a bare BEL)
 * and more than the 200-grapheme cap.
 *
 * A session with no relay and no operator token (the only case in which
 * `/connect` sends anything), a stubbed fetch on a `.invalid` relay, an
 * ephemeral key and a temporary config directory.
 *
 * Tampered by `scripts/tampers/executor-priced-worker-0.ts`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

await vi.hoisted(async () => {
  // CONFIG_DIR is read at module load: never the developer's ~/.motebit.
  const fs = await import("node:fs");
  const os = await import("node:os");
  const p = await import("node:path");
  process.env["MOTEBIT_CONFIG_DIR"] = fs.mkdtempSync(p.join(os.tmpdir(), "motebit-923-conn-"));
  for (const k of [
    "MOTEBIT_SYNC_URL",
    "MOTEBIT_RELAY_URL",
    "MOTEBIT_API_TOKEN",
    "MOTEBIT_SYNC_TOKEN",
  ])
    delete process.env[k];
});

import { bytesToHex, generateKeypair } from "@motebit/encryption";
import type { MotebitRuntime } from "@motebit/runtime";
import type { MotebitDatabase } from "@motebit/persistence";
import type { CliConfig } from "../args.js";
import type { FullConfig } from "../config.js";
import { handleSlashCommand, type ReplContext } from "../slash-commands.js";

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("#923 PR 0 follow-up: /connect sanitizes a refused registration", () => {
  it("a 400 with raw control bytes in a non-JSON body prints clean and capped", async () => {
    const hostile = "\u001b]0;pwned\u0007\u001b[2Jrefused\u0007now " + "x".repeat(300);
    const posts: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.method === "POST") posts.push(String(url));
        return new Response(hostile, { status: 400 });
      }),
    );
    const printed: string[] = [];
    const record = (...a: unknown[]): void => {
      printed.push(a.map(String).join(" "));
    };
    vi.spyOn(console, "log").mockImplementation(record);
    vi.spyOn(console, "error").mockImplementation(record);

    const kp = await generateKeypair();
    const repl = {
      moteDb: {} as MotebitDatabase,
      motebitId: "mote-923-connect",
      deviceId: "mote-923-connect-dev",
      privateKeyBytes: kp.privateKey,
      mcpAdapters: [],
    } as unknown as ReplContext;
    await handleSlashCommand(
      "connect",
      "http://relay.invalid",
      { getDelegationRelay: () => null } as unknown as MotebitRuntime,
      {} as CliConfig,
      { device_public_key: bytesToHex(kp.publicKey) } as FullConfig,
      repl,
    );

    expect(posts).toEqual(["http://relay.invalid/api/v1/agents/bootstrap"]);
    expect(printed).toContain(
      `  Registration failed: 400 refused now ${"x".repeat(188)}… (112 more characters)`,
    );
    // Only the relay's line: the REPL's own lines carry its color escapes.
    const relayLines = printed.filter((l) => l.includes("Registration failed"));
    expect(relayLines).toHaveLength(1);
    for (const line of relayLines) expect(line).not.toMatch(CONTROL);
  });
});
