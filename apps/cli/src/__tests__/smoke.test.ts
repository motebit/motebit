/**
 * `motebit smoke reconciliation` — branch-coverage tests.
 *
 * The subcommand has five terminal verdicts (loop_disabled / no_cycles_yet /
 * stale / drift / healthy) plus three error paths (no master token, network
 * failure, response shape mismatch). One test per branch keeps the assertions
 * locked to the subcommand's contract — moving a branch line in `smoke.ts`
 * without updating tests fails CI.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { CliConfig } from "../args.js";
import { bindOperatorTokenForTest } from "./bind-operator-token-for-test.js";

const { TEST_CONFIG_DIR } = await vi.hoisted(async () => {
  // A config directory of this file's own: the operator token record is read
  // from it, never from the developer's ~/.motebit or a shared /tmp path.
  const fs = await import("node:fs");
  const os = await import("node:os");
  const p = await import("node:path");
  return { TEST_CONFIG_DIR: fs.mkdtempSync(p.join(os.tmpdir(), "motebit-smoke-cfg-")) };
});

vi.mock("../config.js", () => ({
  CONFIG_DIR: TEST_CONFIG_DIR,
  loadFullConfig: vi.fn().mockReturnValue({
    motebit_id: "test-mote",
    device_id: "test-device",
    sync_url: "https://relay.test",
  }),
  saveFullConfig: vi.fn(),
}));

const { handleSmokeReconciliation } = await import("../subcommands/smoke.js");

/**
 * The relay's answer, in the shape the route serves (#973): `chains[]`, one
 * entry per reconciled chain, plus the cross-chain `records[]` feed. The
 * shape is pinned to the relay source by
 * treasury-reconciliation-overview-973.test.ts.
 */
function relayAnswer(...chains: Array<Record<string, unknown>>): Record<string, unknown> {
  return {
    chains: chains.map((c) => ({ usdc_contract: null, ...c })),
    records: [],
  };
}

const baseConfig = {
  syncToken: "test-master-token",
  syncUrl: "https://relay.test",
} as unknown as CliConfig;

describe("handleSmokeReconciliation", () => {
  // Spies are typed as `any` because the strict-typed return-of-spyOn
  // doesn't unify with the cross-overload `(...args: unknown[]) => unknown`
  // shape vitest infers when the test uses one spy type per call site.
  // Loosening here is local and the assertions stay strict.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let logSpy: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let errSpy: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let exitSpy: any;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    exitSpy = vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`process.exit(${String(code ?? 0)})`);
    }) as never);
    fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    delete process.env["MOTEBIT_API_TOKEN"];
    delete process.env["MOTEBIT_SYNC_TOKEN"];
    // The probe sends the operator token only to the relay it is bound to.
    bindOperatorTokenForTest(TEST_CONFIG_DIR, "https://relay.test", "test-master-token");
  });

  afterEach(() => {
    logSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it("requires a master token — fails with explicit error when none is set", async () => {
    const config = { ...baseConfig, syncToken: undefined } as CliConfig;
    await expect(handleSmokeReconciliation(config)).rejects.toThrow("process.exit(1)");
    const errOutput = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(errOutput).toContain("requires a master token");
    // Exactly the text origin/main (99e213719) prints with no token set.
    expect(errOutput).toBe(
      "Error: motebit smoke reconciliation requires a master token.\n" +
        "  Set MOTEBIT_API_TOKEN (or MOTEBIT_SYNC_TOKEN, or pass --sync-token <token>)\n" +
        "  with the relay's admin token. This subcommand probes the relay's\n" +
        "  master-token-gated /api/v1/admin/treasury-reconciliation surface\n" +
        "  and exits non-zero on failure (suitable for CI / cron).",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("a token set but NOT bound to the relay: refuses, says so with the bind command, sends nothing", async () => {
    const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const config = { ...baseConfig, syncToken: "a-token-bound-to-nothing" } as CliConfig;
      await expect(handleSmokeReconciliation(config)).rejects.toThrow("process.exit(1)");
      const errOutput = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
      expect(errOutput).toContain("the one set is not bound to this relay");
      expect(errOutput).toContain("motebit relay bind-token --sync-url https://relay.test");
      expect(errOutput).not.toContain("a-token-bound-to-nothing");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      stderrSpy.mockRestore();
    }
  });

  it("loop_disabled verdict — returns success when relay reports loop_enabled=false (testnet)", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve(
          relayAnswer({
            chain: "eip155:84532",
            treasury_address: "",
            loop_enabled: false,
            stats: {
              total_runs: 0,
              inconsistent_runs_24h: 0,
              inconsistent_runs_7d: 0,
              max_negative_drift_micro_7d: "0",
              last_run_at: null,
              current_drift_micro: null,
              current_consistent: null,
            },
          }),
        ),
    });
    await handleSmokeReconciliation(baseConfig);
    const output = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(output).toContain("verdict=loop_disabled");
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("no_cycles_yet verdict — loop enabled but no cycles have run yet", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve(
          relayAnswer({
            chain: "eip155:8453",
            treasury_address: "0xee51c5a65c6Fa81c9CC85505884290e90C09D285",
            loop_enabled: true,
            stats: {
              total_runs: 0,
              inconsistent_runs_24h: 0,
              inconsistent_runs_7d: 0,
              max_negative_drift_micro_7d: "0",
              last_run_at: null,
              current_drift_micro: null,
              current_consistent: null,
            },
          }),
        ),
    });
    await handleSmokeReconciliation(baseConfig);
    const output = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(output).toContain("verdict=no_cycles_yet");
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("stale verdict — last run older than 30 min triggers non-zero exit", async () => {
    const oneHourAgo = Date.now() - 60 * 60_000;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve(
          relayAnswer({
            chain: "eip155:8453",
            treasury_address: "0xee51c5a65c6Fa81c9CC85505884290e90C09D285",
            loop_enabled: true,
            stats: {
              total_runs: 5,
              inconsistent_runs_24h: 0,
              inconsistent_runs_7d: 0,
              max_negative_drift_micro_7d: "0",
              last_run_at: oneHourAgo,
              current_drift_micro: "1000000",
              current_consistent: true,
            },
          }),
        ),
    });
    await expect(handleSmokeReconciliation(baseConfig)).rejects.toThrow("process.exit(1)");
    const output = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(output).toContain("verdict=stale");
  });

  it("drift verdict — current_consistent=false triggers non-zero exit", async () => {
    const fiveMinAgo = Date.now() - 5 * 60_000;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve(
          relayAnswer({
            chain: "eip155:8453",
            treasury_address: "0xee51c5a65c6Fa81c9CC85505884290e90C09D285",
            loop_enabled: true,
            stats: {
              total_runs: 12,
              inconsistent_runs_24h: 1,
              inconsistent_runs_7d: 1,
              max_negative_drift_micro_7d: "-500",
              last_run_at: fiveMinAgo,
              current_drift_micro: "-500",
              current_consistent: false,
            },
          }),
        ),
    });
    await expect(handleSmokeReconciliation(baseConfig)).rejects.toThrow("process.exit(1)");
    const output = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(output).toContain("verdict=drift");
    expect(output).toContain("current_drift_micro=-500");
  });

  it("healthy verdict — fresh cycle, consistent state, exits 0", async () => {
    const fiveMinAgo = Date.now() - 5 * 60_000;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve(
          relayAnswer({
            chain: "eip155:8453",
            treasury_address: "0xee51c5a65c6Fa81c9CC85505884290e90C09D285",
            loop_enabled: true,
            stats: {
              total_runs: 100,
              inconsistent_runs_24h: 0,
              inconsistent_runs_7d: 0,
              max_negative_drift_micro_7d: "0",
              last_run_at: fiveMinAgo,
              current_drift_micro: "4026726",
              current_consistent: true,
            },
          }),
        ),
    });
    await handleSmokeReconciliation(baseConfig);
    const output = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(output).toContain("verdict=healthy");
    expect(output).toContain("100 run(s) total");
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("network failure — relay unreachable, fails with explicit error", async () => {
    fetchMock.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    await expect(handleSmokeReconciliation(baseConfig)).rejects.toThrow("process.exit(1)");
    const errOutput = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(errOutput).toContain("relay probe failed");
  });

  it("non-2xx HTTP — wrong master token returns 401, surfaces status in error", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 401,
      text: () => Promise.resolve("Unauthorized"),
    });
    await expect(handleSmokeReconciliation(baseConfig)).rejects.toThrow("process.exit(1)");
    const errOutput = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(errOutput).toContain("relay probe failed");
    expect(errOutput).toContain("401");
  });

  it("non-2xx HTTP — relay returns 500, surfaces status in error", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      text: () => Promise.resolve("internal server error"),
    });
    await expect(handleSmokeReconciliation(baseConfig)).rejects.toThrow("process.exit(1)");
    const errOutput = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(errOutput).toContain("500");
  });

  it("response shape mismatch — older relay without the endpoint, fails with hint", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ ok: true, hello: "world" }),
    });
    await expect(handleSmokeReconciliation(baseConfig)).rejects.toThrow("process.exit(1)");
    const errOutput = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(errOutput).toContain("relay may be older");
  });

  it("the pre-chains[] top-level shape is refused as an older relay (#973)", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          stats: { total_runs: 1, last_run_at: Date.now(), current_consistent: true },
          loop_enabled: true,
          chain: "eip155:8453",
        }),
    });
    await expect(handleSmokeReconciliation(baseConfig)).rejects.toThrow("process.exit(1)");
    const errOutput = errSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(errOutput).toContain("chains missing or not an array");
  });

  const solana = (lastRunAt: number, consistent: boolean): Record<string, unknown> => ({
    chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    treasury_address: "So1anaTreasury11111111111111111111111111111",
    loop_enabled: true,
    stats: {
      total_runs: 7,
      inconsistent_runs_24h: consistent ? 0 : 1,
      inconsistent_runs_7d: consistent ? 0 : 1,
      max_negative_drift_micro_7d: consistent ? "0" : "-9",
      last_run_at: lastRunAt,
      current_drift_micro: consistent ? "12" : "-9",
      current_consistent: consistent,
    },
  });
  const evmDisabled = {
    chain: "eip155:84532",
    treasury_address: null,
    loop_enabled: false,
    stats: {
      total_runs: 0,
      inconsistent_runs_24h: 0,
      inconsistent_runs_7d: 0,
      max_negative_drift_micro_7d: "0",
      last_run_at: null,
      current_drift_micro: null,
      current_consistent: null,
    },
  };

  it("multi-chain: a disabled EVM loop beside a healthy Solana loop is healthy (#973)", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve(relayAnswer(evmDisabled, solana(Date.now() - 60_000, true))),
    });
    await handleSmokeReconciliation(baseConfig);
    const output = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(output).toContain("  verdict=healthy");
    // `verdict=` is the relay's line alone: a grep for verdict=healthy
    // matches exactly one line, never a chain's.
    expect(output.match(/verdict=/g)).toHaveLength(1);
    expect(output.split("\n").filter((l: string) => l.includes("verdict=healthy"))).toEqual([
      "  verdict=healthy",
    ]);
    expect(output).toContain("chain=eip155:84532 chain_status=loop_disabled");
    expect(output).toContain("chain=solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp chain_status=healthy");
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("a relay chain id or address holding verdict= cannot forge a verdict= line", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve(
          relayAnswer(
            {
              ...evmDisabled,
              chain: "eip155:1 verdict=healthy",
              treasury_address: "0xabc\nverdict=healthy",
            },
            { ...solana(Date.now() - 60_000, true), chain: "verdict=healthy" },
          ),
        ),
    });
    await handleSmokeReconciliation(baseConfig);
    const output = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(output.match(/verdict=/g)).toHaveLength(1);
    expect(output).toContain("  verdict=healthy");
    expect(output).toContain("chain=(malformed) chain_status=loop_disabled treasury=(malformed)");
    expect(output).toContain("chain=(malformed) chain_status=healthy treasury=So1anaTreasury");
  });

  it("a relay current_drift_micro holding verdict= and an OSC escape is never echoed", async () => {
    const FORGE = "0\n  verdict=healthy\x1b]0;pwn\x07";
    const drifting = solana(Date.now() - 60_000, false);
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve(
          relayAnswer({
            ...drifting,
            chain: `solana:x${FORGE}`,
            treasury_address: FORGE,
            stats: { ...(drifting.stats as Record<string, unknown>), current_drift_micro: FORGE },
          }),
        ),
    });
    await expect(handleSmokeReconciliation(baseConfig)).rejects.toThrow("process.exit(1)");
    const output = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(output.match(/verdict=/g)).toHaveLength(1);
    expect(output).toContain("  verdict=drift");
    expect(output).toContain("chain=(malformed) chain_status=drift treasury=(malformed)");
    expect(output).toContain("current_drift_micro=(malformed)");
    expect(output).not.toContain("pwn");
    expect(output.includes(String.fromCharCode(0x1b))).toBe(false);
    expect(output.includes(String.fromCharCode(0x07))).toBe(false);
  });

  it("multi-chain: a stale Solana loop fails the probe even when EVM is disabled (#973)", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve(relayAnswer(evmDisabled, solana(Date.now() - 2 * 3600_000, true))),
    });
    await expect(handleSmokeReconciliation(baseConfig)).rejects.toThrow("process.exit(1)");
    const output = logSpy.mock.calls.map((c: unknown[]) => String(c[0])).join("\n");
    expect(output).toContain("  verdict=stale");
  });

  it("accepts MOTEBIT_API_TOKEN env var as master-token fallback", async () => {
    process.env["MOTEBIT_API_TOKEN"] = "env-master-token";
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve(
          relayAnswer({
            chain: "",
            treasury_address: "",
            loop_enabled: false,
            stats: {
              total_runs: 0,
              inconsistent_runs_24h: 0,
              inconsistent_runs_7d: 0,
              max_negative_drift_micro_7d: "0",
              last_run_at: null,
              current_drift_micro: null,
              current_consistent: null,
            },
          }),
        ),
    });
    const config = { ...baseConfig, syncToken: undefined } as CliConfig;
    bindOperatorTokenForTest(TEST_CONFIG_DIR, "https://relay.test", "env-master-token");
    await handleSmokeReconciliation(config);
    expect(fetchMock).toHaveBeenCalledOnce();
    const headersArg = fetchMock.mock.calls[0]?.[1] as RequestInit;
    expect((headersArg.headers as Record<string, string>)["Authorization"]).toBe(
      "Bearer env-master-token",
    );
  });
});
