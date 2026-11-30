/**
 * `motebit smoke x402` — design test 7: the network and asset the buyer signs
 * for come from ONE place (`smokeChain`), and that choice reaches
 * `paySmokeTask` unchanged.
 *
 * `paySmokeTask` lives in its own module so this file can mock it and see the
 * call `submitPaidTask` makes. The mock throws a sentinel: a returned task id
 * would send `handleSmokeX402` on to the receipt POST and a 60 s poll.
 * No network: every fetch is stubbed, every host is `.invalid`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

vi.mock("../config.js", () => ({
  CONFIG_DIR: path.join(os.tmpdir(), `motebit-smoke-x402-wiring-${String(process.pid)}`),
  loadFullConfig: vi.fn().mockReturnValue({
    motebit_id: "test-mote",
    device_id: "test-device",
    sync_url: "https://relay.invalid",
  }),
  saveFullConfig: vi.fn(),
}));

const SENTINEL = "paySmokeTask mock: stop here";

vi.mock("../subcommands/smoke-x402-pay.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../subcommands/smoke-x402-pay.js")>();
  return {
    ...actual,
    paySmokeTask: vi.fn(async () => {
      throw new Error(SENTINEL);
    }),
  };
});

const cfgMod = await import("../config.js");
const TEST_CONFIG_DIR = (cfgMod as { CONFIG_DIR: string }).CONFIG_DIR;
const payMod = await import("../subcommands/smoke-x402-pay.js");
const paySmokeTask = vi.mocked(payMod.paySmokeTask);
const { smokeChain, submitPaidTask, handleSmokeX402 } =
  await import("../subcommands/smoke-x402.js");

const SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
/** Anvil default account #0 — a well-known test key, used only offline. */
const TEST_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

function buyer() {
  return {
    motebitId: "buyer-id",
    deviceId: "buyer-device",
    publicKey: new Uint8Array(32),
    privateKey: new Uint8Array(32).fill(7),
  };
}

describe("smoke-x402 network and asset wiring (design test 7)", () => {
  beforeEach(() => {
    fs.mkdirSync(TEST_CONFIG_DIR, { recursive: true });
    paySmokeTask.mockClear();
  });

  afterEach(() => {
    fs.rmSync(TEST_CONFIG_DIR, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  it("7a smokeChain: false is Base Sepolia, true is Base mainnet", async () => {
    const chains = await import("viem/chains");
    const testnet = smokeChain(false);
    expect(testnet).toEqual({ network: "eip155:84532", asset: SEPOLIA_USDC, chain: "baseSepolia" });
    expect(`eip155:${String(chains[testnet.chain].id)}`).toBe(testnet.network);
    const mainnet = smokeChain(true);
    expect(mainnet).toEqual({ network: "eip155:8453", asset: MAINNET_USDC, chain: "base" });
    expect(`eip155:${String(chains[mainnet.chain].id)}`).toBe(mainnet.network);
  });

  it("7b submitPaidTask passes its chain's network and asset to paySmokeTask", async () => {
    for (const useMainnet of [false, true]) {
      paySmokeTask.mockClear();
      const chain = smokeChain(useMainnet);
      await expect(
        submitPaidTask({
          relayUrl: "https://relay.invalid",
          buyer: buyer(),
          buyerEoaPrivateKey: TEST_KEY,
          workerId: "worker-id",
          chain,
        }),
      ).rejects.toThrow(SENTINEL);
      expect(paySmokeTask).toHaveBeenCalledTimes(1);
      const args = paySmokeTask.mock.calls[0]?.[0];
      expect(args?.network).toBe(chain.network);
      expect(args?.asset).toBe(chain.asset);
      expect(args?.relayUrl).toBe("https://relay.invalid");
      expect(args?.workerId).toBe("worker-id");
    }
  });

  it("7 argv: handleSmokeX402 without --mainnet sends Sepolia values to paySmokeTask", async () => {
    fs.writeFileSync(path.join(TEST_CONFIG_DIR, "smoke-x402-buyer-eoa.txt"), TEST_KEY);
    fs.writeFileSync(path.join(TEST_CONFIG_DIR, "smoke-x402-worker-eoa.txt"), TEST_KEY);
    const argvBackup = process.argv;
    process.argv = argvBackup.filter((a) => a !== "--mainnet");

    // The stubbed bootstrap: identity bootstrap, listing POST, listing GET.
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.startsWith("https://relay.invalid/")) throw new Error(`unexpected host: ${url}`);
      if (url.endsWith("/api/v1/agents/bootstrap")) return new Response("{}", { status: 200 });
      if (url.endsWith("/listing") && init?.method === "POST") {
        return new Response("{}", { status: 200 });
      }
      if (url.endsWith("/listing")) {
        return new Response(JSON.stringify({ pricing: [{ unit_cost: 0.01 }] }), { status: 200 });
      }
      throw new Error(`unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await expect(handleSmokeX402({ syncUrl: "https://relay.invalid" } as never)).rejects.toThrow(
        SENTINEL,
      );
      expect(paySmokeTask).toHaveBeenCalledTimes(1);
      const args = paySmokeTask.mock.calls[0]?.[0];
      expect(args?.network).toBe("eip155:84532");
      expect(args?.asset).toBe(SEPOLIA_USDC);
    } finally {
      process.argv = argvBackup;
      logSpy.mockRestore();
    }
  });
});
