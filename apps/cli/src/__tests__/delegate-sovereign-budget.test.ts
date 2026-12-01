/**
 * `motebit delegate --sovereign --budget <dollars>` is a spend ceiling. A
 * supplied value that is not an exact decimal-dollar amount refuses with exit
 * 1 BEFORE any key use: before `getRelayAuthHeaders` (which unlocks the
 * identity key and signs a `task:submit` token for a sovereign user),
 * `loadActiveSigningKey`, and `resolveRelayKey` (which can write the pins
 * file). It never becomes "no ceiling" (`parseFloat("$5")` is NaN, and
 * `x > NaN` is false downstream).
 *
 * `getRelayAuthHeaders` is SPIED ON, not mocked away: the config below has a
 * `device_id` and no operator token for the relay, so the real call reaches
 * `loadActiveSigningKey`. (`getDeviceAuthHeaders` is called inside
 * `_helpers.ts`, where a module mock cannot see it, so it is not asserted.)
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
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
  loadFullConfig: () => ({ motebit_id: ME, device_id: "device-budget-test" }),
}));
vi.mock("../identity.js", async (orig) => {
  return {
    ...(await orig<typeof import("../identity.js")>()),
    loadActiveSigningKey: spies.loadActiveSigningKey,
  };
});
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
vi.mock("@motebit/runtime", async (orig) => {
  return {
    ...(await orig<typeof import("@motebit/runtime")>()),
    resolveAndSubmitP2pDelegation: spies.resolveAndSubmitP2pDelegation,
  };
});
vi.mock("@motebit/wallet-solana", () => ({
  createSolanaWalletRail: () => ({ buildP2pPayment: vi.fn() }),
}));

function config(budget: string): CliConfig {
  return {
    positionals: ["delegate", "research", "X"],
    sovereign: true,
    target: "worker-researcher",
    capability: "web_search",
    budget,
  } as unknown as CliConfig;
}

async function run(budget: string): Promise<{ outcome: unknown; errors: string }> {
  const { handleDelegate } = await import("../subcommands/delegate.js");
  const outcome = await handleDelegate(config(budget)).catch((err: unknown) => err);
  const errors = (console.error as unknown as ReturnType<typeof vi.fn>).mock.calls
    .map((c) => c.map(String).join(" "))
    .join("\n");
  return { outcome, errors };
}

describe("motebit delegate --sovereign --budget", () => {
  let dir: string;
  const originalFetch = globalThis.fetch;
  const savedEnv = {
    api: process.env["MOTEBIT_API_TOKEN"],
    sync: process.env["MOTEBIT_SYNC_TOKEN"],
  };
  beforeEach(() => {
    // No operator token for the relay: the real auth path is the device key.
    delete process.env["MOTEBIT_API_TOKEN"];
    delete process.env["MOTEBIT_SYNC_TOKEN"];
    dir = mkdtempSync(join(tmpdir(), "motebit-budget-"));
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

  for (const bad of [
    "$5",
    "abc",
    "",
    "-1",
    "1e3",
    "5abc",
    "Infinity",
    "0.0000001",
    " 5",
    "5\n",
    "9007199254.740992",
  ]) {
    it(`--budget ${JSON.stringify(bad)} exits 1 before any key use; nothing unlocked or sent`, async () => {
      const { outcome, errors } = await run(bad);
      expect(spies.getRelayAuthHeaders).not.toHaveBeenCalled();
      expect(spies.loadActiveSigningKey).not.toHaveBeenCalled();
      expect(spies.resolveRelayKey).not.toHaveBeenCalled();
      expect(spies.resolveAndSubmitP2pDelegation).not.toHaveBeenCalled();
      expect(String(outcome)).toContain("exit 1");
      expect(errors).toContain(`--budget ${JSON.stringify(bad)}`);
      expect(errors).toContain("Nothing was unlocked or sent");
    });
  }

  it("--budget 0.5 reaches resolveAndSubmitP2pDelegation as maxTotalMicro 500000", async () => {
    const { outcome } = await run("0.5");
    // The stubbed resolver refuses, so the command exits 1 after the call.
    expect(String(outcome)).toContain("exit 1");
    expect(spies.resolveAndSubmitP2pDelegation).toHaveBeenCalledTimes(1);
    expect(spies.resolveAndSubmitP2pDelegation.mock.calls[0]![0]).toMatchObject({
      maxTotalMicro: 500000,
    });
    // Positive control: on a valid budget the harness DOES see key use, so the
    // "never called" assertions above can discriminate.
    expect(spies.getRelayAuthHeaders).toHaveBeenCalled();
    expect(spies.resolveRelayKey).toHaveBeenCalled();
    // The FIRST unlock is the relay-auth one inside getRelayAuthHeaders (its
    // prompt label), not only the later sovereign-wallet unlock.
    const labels = spies.loadActiveSigningKey.mock.calls.map(
      (c) => (c[1] as { promptLabel?: string } | undefined)?.promptLabel,
    );
    expect(labels[0]).toBe("Passphrase: ");
  });

  it("--budget 0 reaches resolveAndSubmitP2pDelegation as maxTotalMicro 0 (refuse any paid hire)", async () => {
    await run("0");
    expect(spies.resolveAndSubmitP2pDelegation).toHaveBeenCalledTimes(1);
    expect(spies.resolveAndSubmitP2pDelegation.mock.calls[0]![0]).toMatchObject({
      maxTotalMicro: 0,
    });
  });
});
