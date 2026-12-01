/**
 * `motebit delegate --sovereign` pays a worker from the owner's wallet, so the
 * worker is NAMED (`--target`), never found by the relay's discovery order —
 * and a pin overrides ranking, never the owner's block (design: money-path
 * selection containments rev 6.1, C1 + D2).
 *
 *   - Without `--target`: exits 1 BEFORE any key use — before
 *     `getRelayAuthHeaders` (which unlocks the identity key) and before
 *     `loadActiveSigningKey` (the passphrase prompt). Nothing is sent.
 *   - With a `--target` the owner has blocked: exits 1, the same way.
 *   - With an unblocked `--target`: the payer is handed the block check too
 *     (`isWorkerBlocked`), reading the same trust store.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openMotebitDatabase } from "@motebit/persistence";
import { AgentTrustLevel } from "@motebit/sdk";
import type { AgentTrustRecord } from "@motebit/sdk";
import type { CliConfig } from "../args.js";

const ME = "019df0f4-084e-7910-90a8-3492ced8fb8f";
const RELAY = "https://relay.test";

const spies = vi.hoisted(() => ({
  dbPath: "",
  getRelayAuthHeaders: vi.fn() as Mock,
  loadActiveSigningKey: vi.fn(async () => ({ privateKey: new Uint8Array(32).fill(1) })) as Mock,
  resolveRelayKey: vi.fn() as Mock,
  resolveAndSubmitP2pDelegation: vi.fn(async () => ({
    ok: false,
    error: { code: "no_routing", message: "stubbed resolver" },
  })) as Mock,
}));

// A temporary config directory with this relay's key recorded — never the
// developer's own.
await vi.hoisted(async () => {
  const { seedConfigDirWithPins } = await import("./helpers/seeded-config-dir.js");
  seedConfigDirWithPins({
    "https://relay.test":
      "ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c" /* SIGNING_PINNED_HEX */,
  });
});

vi.mock("../config.js", async (orig) => ({
  ...(await orig<typeof import("../config.js")>()),
  loadFullConfig: () => ({ motebit_id: ME, device_id: "device-target-test" }),
}));
vi.mock("../identity.js", async (orig) => ({
  ...(await orig<typeof import("../identity.js")>()),
  loadActiveSigningKey: spies.loadActiveSigningKey,
}));
vi.mock("../runtime-factory.js", () => ({ getDbPath: () => spies.dbPath }));
vi.mock("../subcommands/_helpers.js", async (orig) => {
  const real = await orig<typeof import("../subcommands/_helpers.js")>();
  spies.getRelayAuthHeaders.mockImplementation(real.getRelayAuthHeaders);
  return {
    ...real,
    requireMotebitId: () => ME,
    getRelayUrl: () => RELAY,
    getRelayAuthHeaders: spies.getRelayAuthHeaders,
  };
});
vi.mock("../relay-pins.js", async (orig) => {
  const real = await orig<typeof import("../relay-pins.js")>();
  spies.resolveRelayKey.mockImplementation(real.resolveRelayKey);
  return { ...real, resolveRelayKey: spies.resolveRelayKey };
});
vi.mock("@motebit/runtime", async (orig) => ({
  ...(await orig<typeof import("@motebit/runtime")>()),
  resolveAndSubmitP2pDelegation: spies.resolveAndSubmitP2pDelegation,
}));
vi.mock("@motebit/wallet-solana", () => ({
  createSolanaWalletRail: () => ({ buildP2pPayment: vi.fn() }),
}));

async function block(workerId: string): Promise<void> {
  const db = await openMotebitDatabase(spies.dbPath);
  await db.agentTrustStore.setAgentTrust({
    motebit_id: ME,
    remote_motebit_id: workerId,
    trust_level: AgentTrustLevel.Blocked,
    first_seen_at: 1,
    last_seen_at: 2,
    interaction_count: 1,
    successful_tasks: 0,
    failed_tasks: 1,
  } as AgentTrustRecord);
  db.close();
}

async function run(target?: string): Promise<{ outcome: unknown; errors: string }> {
  const { handleDelegate } = await import("../subcommands/delegate.js");
  const config = {
    positionals: ["delegate", "research", "X"],
    sovereign: true,
    capability: "web_search",
    ...(target != null ? { target } : {}),
  } as unknown as CliConfig;
  const outcome = await handleDelegate(config).catch((err: unknown) => err);
  const errors = (console.error as unknown as ReturnType<typeof vi.fn>).mock.calls
    .map((c) => c.map(String).join(" "))
    .join("\n");
  return { outcome, errors };
}

describe("motebit delegate --sovereign names the worker it pays", () => {
  let dir: string;
  const originalFetch = globalThis.fetch;
  const savedEnv = {
    api: process.env["MOTEBIT_API_TOKEN"],
    sync: process.env["MOTEBIT_SYNC_TOKEN"],
  };
  beforeEach(() => {
    delete process.env["MOTEBIT_API_TOKEN"];
    delete process.env["MOTEBIT_SYNC_TOKEN"];
    dir = mkdtempSync(join(tmpdir(), "motebit-target-"));
    spies.dbPath = join(dir, "motebit.db");
    spies.getRelayAuthHeaders.mockClear();
    spies.loadActiveSigningKey.mockClear();
    spies.resolveRelayKey.mockClear();
    spies.resolveAndSubmitP2pDelegation.mockClear();
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    globalThis.fetch = vi.fn(async () => {
      throw new Error("no network in this test");
    }) as unknown as typeof fetch;
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
    if (savedEnv.api != null) process.env["MOTEBIT_API_TOKEN"] = savedEnv.api;
    if (savedEnv.sync != null) process.env["MOTEBIT_SYNC_TOKEN"] = savedEnv.sync;
    rmSync(dir, { recursive: true, force: true });
  });

  it("without --target: exits 1 before the auth headers and the passphrase prompt; nothing sent", async () => {
    const { outcome, errors } = await run();
    expect(String(outcome)).toContain("exit 1");
    expect(errors).toContain("--target");
    expect(spies.getRelayAuthHeaders).not.toHaveBeenCalled();
    expect(spies.loadActiveSigningKey).not.toHaveBeenCalled();
    expect(spies.resolveRelayKey).not.toHaveBeenCalled();
    expect(spies.resolveAndSubmitP2pDelegation).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("a blocked --target: exits 1 before the auth headers and the passphrase prompt; nothing sent", async () => {
    await block("worker-blocked");
    const { outcome, errors } = await run("worker-blocked");
    expect(String(outcome)).toContain("exit 1");
    expect(errors).toContain("blocked");
    expect(spies.getRelayAuthHeaders).not.toHaveBeenCalled();
    expect(spies.loadActiveSigningKey).not.toHaveBeenCalled();
    expect(spies.resolveAndSubmitP2pDelegation).not.toHaveBeenCalled();
  });

  it("an unblocked --target reaches the payer pinned, with the owner's block check wired", async () => {
    await block("someone-else");
    // The stubbed payer asks the block check while the store is open, as the
    // real one does before any network read.
    const answers: Record<string, boolean> = {};
    spies.resolveAndSubmitP2pDelegation.mockImplementationOnce(
      async (p: { isWorkerBlocked?: (id: string) => Promise<boolean> }) => {
        for (const id of ["someone-else", "worker-ok"]) {
          answers[id] = (await p.isWorkerBlocked?.(id)) ?? false;
        }
        return { ok: false, error: { code: "no_routing", message: "stubbed resolver" } };
      },
    );
    const { outcome } = await run("worker-ok");
    // The stubbed resolver refuses, so the command exits 1 after the call.
    expect(String(outcome)).toContain("exit 1");
    expect(spies.resolveAndSubmitP2pDelegation).toHaveBeenCalledTimes(1);
    const params = spies.resolveAndSubmitP2pDelegation.mock.calls[0]![0] as {
      targetWorkerId?: string;
    };
    expect(params.targetWorkerId).toBe("worker-ok");
    expect(answers).toEqual({ "someone-else": true, "worker-ok": false });
  });
});
