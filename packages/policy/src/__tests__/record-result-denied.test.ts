/**
 * `PolicyGate.recordResult`'s `"denied"` outcome (outbound-sensitivity
 * containment, A0): a call the runtime refused AFTER the gate allowed it —
 * an outbound tool while the session is elevated — closes its ledger row as
 * a DENIAL, never as a tool failure and never left open.
 *
 * The shipped sinks' `complete` writes only `result` onto the recorded
 * decision, so a denied completion must re-record the decision first; this
 * test runs against the real `InMemoryAuditSink` for that reason.
 */
import { describe, expect, it } from "vitest";
import { RiskLevel } from "@motebit/protocol";
import type { ToolDefinition } from "@motebit/protocol";
import { PolicyGate, OUTBOUND_REFUSED_LEDGER_REASON } from "../policy-gate.js";
import { InMemoryAuditSink, findUnresolvedActions } from "../audit.js";

const TOOL: ToolDefinition = {
  name: "web_search",
  description: "search the web",
  inputSchema: { type: "object" },
  outbound: true,
  riskHint: { risk: RiskLevel.R0_READ },
};

function decided() {
  const sink = new InMemoryAuditSink();
  const gate = new PolicyGate({}, sink);
  const ctx = gate.createTurnContext("run-1");
  const decision = gate.validate(TOOL, { q: "x" }, ctx);
  expect(decision.allowed).toBe(true);
  return { sink, gate, ctx, decision };
}

describe("recordResult: the denied outcome", () => {
  it("closes the row as a denial: decision not allowed, reason named, result ok:false", () => {
    const { sink, gate, ctx, decision } = decided();
    gate.recordResult(ctx, decision, TOOL.name, { q: "x" }, "denied", 0);
    const rows = sink.getAll().filter((e) => e.callId === decision.callId);
    const last = rows[rows.length - 1]!;
    expect(last.decision.allowed).toBe(false);
    expect(last.decision.reason).toBe(OUTBOUND_REFUSED_LEDGER_REASON);
    expect(last.result?.ok).toBe(false);
    expect(findUnresolvedActions(sink.getAll())).toEqual([]);
  });

  it("counts as blocked, not failed", () => {
    const { sink, gate, ctx, decision } = decided();
    gate.recordResult(ctx, decision, TOOL.name, { q: "x" }, "denied", 0);
    const stats = sink.queryStatsSince(0);
    expect(stats.failed).toBe(0);
    expect(stats.blocked).toBeGreaterThan(0);
  });

  it("control: a failed tool stays a failure on the allowed decision", () => {
    const { sink, gate, ctx, decision } = decided();
    gate.recordResult(ctx, decision, TOOL.name, { q: "x" }, false, 3);
    const rows = sink.getAll().filter((e) => e.callId === decision.callId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.decision.allowed).toBe(true);
    expect(rows[0]!.result?.ok).toBe(false);
  });
});
