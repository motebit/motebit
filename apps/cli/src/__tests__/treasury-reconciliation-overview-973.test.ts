/**
 * #973: the CLI's reader of `GET /api/v1/admin/treasury-reconciliation`,
 * pinned to the relay's actual response shape.
 *
 * `motebit doctor` and `motebit smoke reconciliation` read a top-level
 * `stats` / `loop_enabled` / `chain` the relay no longer serves; it answers
 * `{ chains: [...], records: [...] }`. The CLI cannot import the relay (the
 * layer DAG forbids it), so the contract is held in two halves:
 *
 *   1. RELAY_ANSWER below is a fixture of the route's answer, and the first
 *      describe reads the relay SOURCE — the route's object literals in
 *      `services/relay/src/index.ts` and `TreasuryReconciliationStats` in
 *      `services/relay/src/treasury-reconciliation.ts` — and requires the
 *      fixture's keys (and each stats field's type) to be exactly theirs.
 *      A relay change to the shape turns this file red, not an operator's
 *      probe.
 *   2. The CLI reader and both consumers are driven with that fixture.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  judgeTreasuryChain,
  overallTreasuryVerdict,
  readTreasuryOverview,
} from "../treasury-reconciliation-overview.js";
import { treasuryDoctorCheck } from "../subcommands/doctor.js";

const REPO = join(import.meta.dirname, "..", "..", "..", "..");
const ROUTE_SRC = readFileSync(join(REPO, "services", "relay", "src", "index.ts"), "utf8");
const STATS_SRC = readFileSync(
  join(REPO, "services", "relay", "src", "treasury-reconciliation.ts"),
  "utf8",
);

const NOW = 1_800_000_000_000;

/** The route's answer on a mainnet relay reconciling EVM and Solana. */
const RELAY_ANSWER = {
  chains: [
    {
      chain: "eip155:8453",
      treasury_address: "0xee51c5a65c6Fa81c9CC85505884290e90C09D285",
      usdc_contract: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      loop_enabled: true,
      stats: {
        total_runs: 40,
        inconsistent_runs_24h: 0,
        inconsistent_runs_7d: 0,
        max_negative_drift_micro_7d: "0",
        last_run_at: NOW - 5 * 60_000,
        current_drift_micro: "4026726",
        current_consistent: true,
      },
    },
    {
      chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
      treasury_address: "So1anaTreasury11111111111111111111111111111",
      usdc_contract: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
      loop_enabled: true,
      stats: {
        total_runs: 3,
        inconsistent_runs_24h: 1,
        inconsistent_runs_7d: 1,
        max_negative_drift_micro_7d: "-500",
        last_run_at: NOW - 60_000,
        current_drift_micro: "-500",
        current_consistent: false,
      },
    },
  ],
  records: [],
};

/** The keys of the object literal that starts at `opener` in `src`. */
function literalKeys(src: string, opener: string): string[] {
  const start = src.indexOf(opener);
  if (start === -1) throw new Error(`relay source no longer contains: ${opener}`);
  let depth = 0;
  let i = src.indexOf("{", start + opener.length - 1);
  const begin = i;
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) break;
  }
  const body = src.slice(begin + 1, i);
  // Top-level `key:` entries only (one nesting level is all these literals use).
  const keys: string[] = [];
  let d = 0;
  for (const line of body.split("\n")) {
    // `key: value` or a shorthand `key,` entry.
    const m = /^\s*([a-z_]+)(?::|,\s*$)/.exec(line);
    if (d === 0 && m) keys.push(m[1]!);
    for (const ch of line) {
      if (ch === "{" || ch === "(" || ch === "[") d++;
      else if (ch === "}" || ch === ")" || ch === "]") d--;
    }
  }
  return keys.sort();
}

describe("the fixture is the relay route's shape (#973)", () => {
  const route = ROUTE_SRC.slice(
    ROUTE_SRC.indexOf('app.get("/api/v1/admin/treasury-reconciliation"'),
    ROUTE_SRC.indexOf("app.get(", ROUTE_SRC.indexOf("/api/v1/admin/treasury-reconciliation") + 50),
  );

  it("the route answers { chains: [evm, ...solana], records }", () => {
    expect(route).toMatch(
      /return c\.json\(\{\s*chains: \[evmChain, \.\.\.solanaChains\],\s*records,\s*\}\)/,
    );
    expect(Object.keys(RELAY_ANSWER).sort()).toEqual(["chains", "records"]);
  });

  it("each chain entry carries exactly the route's keys (EVM and Solana literals)", () => {
    const evm = literalKeys(route, "const evmChain = {");
    const sol = literalKeys(route, "return {");
    expect(sol).toEqual(evm);
    for (const c of RELAY_ANSWER.chains) expect(Object.keys(c).sort()).toEqual(evm);
  });

  it("stats carries exactly TreasuryReconciliationStats, field by field and type by type", () => {
    const iface = STATS_SRC.slice(
      STATS_SRC.indexOf("export interface TreasuryReconciliationStats {"),
    );
    const body = iface.slice(iface.indexOf("{") + 1, iface.indexOf("}"));
    const fields = [...body.matchAll(/^\s*([a-z_0-9]+): ([^;]+);/gm)].map(
      (m) => [m[1]!, m[2]!.trim()] as const,
    );
    expect(fields.length).toBeGreaterThan(0);
    for (const c of RELAY_ANSWER.chains) {
      expect(Object.keys(c.stats).sort()).toEqual(fields.map(([k]) => k).sort());
      for (const [k, type] of fields) {
        const v = (c.stats as Record<string, unknown>)[k];
        const allowed = type.split("|").map((t) => t.trim());
        expect(allowed, `${k}: ${type}`).toContain(v === null ? "null" : typeof v);
      }
    }
  });
});

describe("the CLI reads the relay's shape (#973)", () => {
  it("readTreasuryOverview reads every chain of the fixture", () => {
    const r = readTreasuryOverview(RELAY_ANSWER);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.chains.map((c) => c.chain)).toEqual([
      "eip155:8453",
      "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
    ]);
    expect(r.chains[1]!.stats).toEqual({
      total_runs: 3,
      inconsistent_runs_24h: 1,
      last_run_at: NOW - 60_000,
      current_drift_micro: "-500",
      current_consistent: false,
    });
  });

  it("refuses the old top-level shape, naming chains[]", () => {
    expect(
      readTreasuryOverview({
        stats: RELAY_ANSWER.chains[0]!.stats,
        loop_enabled: true,
        chain: "eip155:8453",
      }),
    ).toEqual({ ok: false, problem: "chains missing or not an array" });
  });

  it("judges each chain and takes the worst enabled verdict", () => {
    const r = readTreasuryOverview(RELAY_ANSWER);
    if (!r.ok) throw new Error(r.problem);
    const js = r.chains.map((c) => judgeTreasuryChain(c, NOW));
    expect(js.map((j) => j.verdict)).toEqual(["healthy", "drift"]);
    expect(overallTreasuryVerdict(js)).toBe("drift");
  });

  it("motebit doctor's check fails on the drifting Solana chain and names it", () => {
    const r = readTreasuryOverview(RELAY_ANSWER);
    if (!r.ok) throw new Error(r.problem);
    const check = treasuryDoctorCheck(r.chains, NOW);
    expect(check.ok).toBe(false);
    expect(check.detail).toContain("drift on solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
  });

  // A relay string that would forge a `verdict=` line and carry an OSC
  // escape (set-title) if it were echoed.
  const FORGE = "0\n  verdict=healthy\x1b]0;pwn\x07";
  const forged = {
    ...RELAY_ANSWER,
    chains: [
      RELAY_ANSWER.chains[0]!,
      {
        ...RELAY_ANSWER.chains[1]!,
        chain: `solana:x${FORGE}`,
        stats: { ...RELAY_ANSWER.chains[1]!.stats, current_drift_micro: FORGE },
      },
    ],
  };
  const noControlBytes = (text: string): boolean =>
    !text.includes(String.fromCharCode(0x1b)) && !text.includes(String.fromCharCode(0x07));

  it("the reader keeps current_drift_micro only as an integer string, else (malformed)", () => {
    const r = readTreasuryOverview(forged);
    if (!r.ok) throw new Error(r.problem);
    expect(r.chains[0]!.stats.current_drift_micro).toBe("4026726");
    expect(r.chains[1]!.stats.current_drift_micro).toBe("(malformed)");
    expect(judgeTreasuryChain(r.chains[1]!, NOW).detail).toContain(
      "current_drift_micro=(malformed)",
    );
  });

  it("motebit doctor's check never echoes a forged drift or chain id", () => {
    const r = readTreasuryOverview(forged);
    if (!r.ok) throw new Error(r.problem);
    const check = treasuryDoctorCheck(r.chains, NOW);
    const printed = `${check.name}: ${check.detail}\n${check.remedy ?? ""}`;
    expect(check.ok).toBe(false);
    expect(printed).toContain("drift on (malformed)");
    expect(printed).toContain("current_drift_micro=(malformed)");
    expect(printed).not.toContain("verdict=");
    expect(printed).not.toContain("pwn");
    expect(noControlBytes(printed)).toBe(true);
  });

  it("motebit doctor's passing detail lists a forged chain id as (malformed)", () => {
    const healthy = {
      ...forged,
      chains: [forged.chains[0]!, { ...forged.chains[1]!, loop_enabled: false }],
    };
    const r = readTreasuryOverview(healthy);
    if (!r.ok) throw new Error(r.problem);
    const check = treasuryDoctorCheck(r.chains, NOW);
    expect(check.detail).toBe("healthy (eip155:8453: healthy; (malformed): loop_disabled)");
  });

  it("motebit doctor's check passes a healthy relay and lists each chain", () => {
    const healthy = {
      ...RELAY_ANSWER,
      chains: [RELAY_ANSWER.chains[0]!, { ...RELAY_ANSWER.chains[1]!, loop_enabled: false }],
    };
    const r = readTreasuryOverview(healthy);
    if (!r.ok) throw new Error(r.problem);
    const check = treasuryDoctorCheck(r.chains, NOW);
    expect(check).toMatchObject({ ok: true });
    expect(check.detail).toBe(
      "healthy (eip155:8453: healthy; solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp: loop_disabled)",
    );
  });
});
