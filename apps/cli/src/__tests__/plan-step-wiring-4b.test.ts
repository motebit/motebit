/**
 * The CLI wiring of design runtime-relay-binding 4b that no unit test can
 * drive (`handleRun` / `handleServe` / `handleDelegatePlan` need a passphrase,
 * a live election and a real relay): a lexical check that each call site is
 * there. The behaviour behind each call is tested where it lives —
 * `capabilities-read-binding.test.ts` (the binding), the runtime's
 * `polling-delegation-adapter.test.ts` and `plan-step-adapter-ownership.test.ts`
 * (the adapter), `delegate-402-table.test.ts` (the 402 text). The gate
 * `check-runtime-single-relay-binding` (A1–A3) forbids the shapes these
 * replaced.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const SRC = join(__dirname, "..");
/** The file's code with comments blanked, so prose never counts. */
const code = (file: string): string =>
  readFileSync(join(SRC, file), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "");

describe("CLI 4b wiring", () => {
  it("the daemon (handleRun) and serve (handleServe) both bind for the capabilities read", () => {
    const daemon = code("daemon.ts");
    const calls = daemon.match(/\bbindRelayForCapabilitiesRead\(runtime,/g) ?? [];
    expect(calls).toHaveLength(2);
    const run = daemon.indexOf("export async function handleRun(");
    const serve = daemon.indexOf("export async function handleServe(");
    const at = [...daemon.matchAll(/\bbindRelayForCapabilitiesRead\(runtime,/g)].map(
      (m) => m.index,
    );
    expect(at.some((i) => i > run && i < serve)).toBe(true);
    expect(at.some((i) => i > serve)).toBe(true);
    // The dead plan-step adapter is gone.
    expect(daemon).not.toMatch(/\bsetDelegationAdapter\(/);
  });

  it("delegate --plan takes its polling adapter from the runtime, with the CLI's 402 text", () => {
    const delegate = code("subcommands/delegate.ts");
    expect(delegate).toMatch(
      /runtime\.createPollingDelegationAdapter\(\{[\s\S]*?describePaymentRequired:\s*planStep402Remedy/,
    );
    expect(delegate).toMatch(/runtime\.createSovereignDelegationAdapter\(\{/);
    // Only the sovereign (non-relay) adapter is installed by hand.
    expect(delegate.match(/\bsetDelegationAdapter\(/g) ?? []).toHaveLength(1);
  });
});
