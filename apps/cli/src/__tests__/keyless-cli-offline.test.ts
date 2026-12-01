/**
 * A CLI with no identity key runs OFFLINE at every sync site
 * (design command-reply-and-cli-plaintext-containment rev 3.1 §6, (d) refuse).
 *
 * Until 2026-11-30 a keyless CLI — no passphrase, a failed decrypt — still
 * synced, raw: its events, plans and conversations reached the relay in
 * plaintext, and the keyless daemon held a socket with no command handler.
 * Now each site builds nothing, says "sync paused: unlock the identity to
 * enable encrypted sync", and the process carries on locally. The factory
 * half is pinned per site (`createRelayEventTransport`, `createRelaySyncSocket`,
 * `createDaemonRelaySync`, `createReplEventRemote` in their own suites); this
 * file holds the rest: the plan and conversation remotes, the delegate push,
 * the REPL's `/sync`, the daemon end to end, and what a remote command gets.
 */
import { vi } from "vitest";

await vi.hoisted(async () => {
  // CONFIG_DIR is read at module load: nothing here reads the developer's ~/.motebit.
  const fs = await import("node:fs");
  const os = await import("node:os");
  const p = await import("node:path");
  process.env["MOTEBIT_CONFIG_DIR"] = fs.mkdtempSync(p.join(os.tmpdir(), "mb-keyless-"));
  for (const k of ["MOTEBIT_SYNC_URL", "MOTEBIT_API_TOKEN", "MOTEBIT_SYNC_TOKEN", "PROBE_OUT"])
    delete process.env[k];
});

import { describe, expect, it, afterEach } from "vitest";
import { createSyncRelay } from "@motebit/relay";
import { bytesToHex, generateKeypair } from "@motebit/crypto";
import { prepareAgentCommandRequest } from "@motebit/encryption";
import {
  createConversationSyncRemote,
  createPlanSyncRemote,
  createRelaySyncSocket,
  SYNC_PAUSED_LINE,
} from "../relay-sync-socket.js";
import { openDelegateEventSync } from "../cli-event-push.js";
import { handleSlashCommand } from "../slash-commands.js";
import { parseCliArgs } from "../args.js";
import { runRow, type SiteSpec } from "./operator-token.probe.js";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

/** Every request any code path makes, recorded and refused. */
function recordFetch(): string[] {
  const seen: string[] = [];
  globalThis.fetch = ((url: string | URL | Request) => {
    seen.push(String(url instanceof Request ? url.url : url));
    return Promise.reject(new Error("no network in this test"));
  }) as typeof fetch;
  return seen;
}

describe("keyless CLI: each sync site builds nothing", () => {
  it("the plan and conversation remotes are null without the sync key", () => {
    for (const make of [createPlanSyncRemote, createConversationSyncRemote]) {
      expect(make({ syncUrl: "https://relay.test", motebitId: "m", encKey: undefined })).toBeNull();
      expect(
        make({ syncUrl: "https://relay.test", motebitId: "m", encKey: new Uint8Array(32) }),
      ).not.toBeNull();
    }
  });

  it("`motebit delegate`: no key ⇒ the push is never built, nothing is sent, and it says sync is paused", async () => {
    const seen = recordFetch();
    const lines: string[] = [];
    const runtime = {
      motebitId: "mote-keyless",
      connectSync: vi.fn(),
      sync: {} as never,
    };
    const sync = await openDelegateEventSync(runtime as never, {
      syncUrl: "https://relay.test",
      log: (l) => lines.push(l),
      privateKey: () => undefined,
    });
    await sync.close();
    expect(lines).toContain(SYNC_PAUSED_LINE);
    expect(runtime.connectSync).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });

  it("REPL `/sync` with a keyless session: prints the line, sends nothing", async () => {
    const seen = recordFetch();
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      out.push(a.map(String).join(" "));
    });
    const sync = vi.fn();
    const runtime = { sync: { sync, getLastError: () => null } } as never;
    const repl = { moteDb: {} as never, motebitId: "mote-keyless", mcpAdapters: [] };
    await handleSlashCommand(
      "sync",
      "",
      runtime,
      parseCliArgs(["--sync-url", "https://relay.test"]),
      undefined,
      repl as never,
    );
    expect(out).toContain(SYNC_PAUSED_LINE);
    expect(sync).not.toHaveBeenCalled();
    expect(seen).toEqual([]);
  });
});

describe("keyless daemon: no socket, so a remote command is 'nothing delivered'", () => {
  it("no socket is built, the relay holds no connection, and a sealed halt answers 404 — nothing delivered", async () => {
    const relay = await createSyncRelay({
      apiToken: "test-token",
      x402: {
        payToAddress: "0x0000000000000000000000000000000000000000",
        network: "eip155:84532",
        testnet: true,
      },
      drainGraceMs: 10,
      allowPrivateEndpoints: true,
    });
    try {
      const kp = await generateKeypair();
      const motebitId = crypto.randomUUID();
      await relay.app.request("/api/v1/agents/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
        body: JSON.stringify({
          motebit_id: motebitId,
          endpoint_url: "http://localhost:9999/mcp",
          capabilities: [],
          public_key: bytesToHex(kp.publicKey),
        }),
      });
      // What `motebit run` builds when the key does not open.
      const socket = createRelaySyncSocket({
        syncUrl: "http://127.0.0.1:1",
        motebitId,
        deviceId: "dev-1",
        privateKey: () => undefined,
        capabilities: ["unattended_runtime"],
        encKey: undefined,
      });
      expect(socket).toBeNull();
      expect(relay.connections.get(motebitId) ?? []).toEqual([]);

      const req = await prepareAgentCommandRequest({
        command: "halt",
        motebitId,
        identityPrivateKey: kp.privateKey,
      });
      const res = await relay.app.request(`/api/v1/agents/${motebitId}/command`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer test-token" },
        body: JSON.stringify(req.body),
      });
      // Undelivered at once — not a 504 after the deadline.
      expect(res.status).toBe(404);
    } finally {
      await relay.close();
    }
  });

  it("`motebit run` with a passphrase that does not open the key: runs its goal locally, holds no socket, syncs nothing", async () => {
    let socketSeen = true;
    const isSync = (r: { path: string }) =>
      r.path.startsWith("/sync/") || /\/(plans|conversations|messages)\b/.test(r.path);
    const spec: SiteSpec = {
      id: "keyless run",
      kind: "daemon",
      routes: ["flag"],
      sources: [],
      fallback: "no-request",
      passphrase: "wrong",
      daemon: {
        command: (w) => ["run", "--identity", w.identity, "--provider", "local-server"],
        drive: async (w) => {
          socketSeen = await w.own.waitForSocket(12_000);
        },
        channel: isSync,
      },
    };
    const o = await runRow(spec, {
      route: "flag",
      lowerSources: "unset",
      tokens: {},
      bind: [],
      watch: "no-token-in-this-row",
    });
    expect(o.output).toContain(SYNC_PAUSED_LINE);
    expect(o.output).toContain("[goal] executing");
    expect(socketSeen, o.output).toBe(false);
    expect(o.requests, o.output).toBe(0);
  }, 120_000);
});
