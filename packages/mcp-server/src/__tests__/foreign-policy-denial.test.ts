/**
 * #970 — a policy refusal served to another principal is content-free.
 *
 * The MCP server's two policy doors — a served tool call (`handleToolCall`)
 * and every synthetic tool (`validateSyntheticTool`: motebit_query,
 * motebit_task, …) — used to return `Policy denied: <reason>` / the
 * approval-band note to whoever called. The reason names the OWNER's
 * governance configuration ("Enable Operator Mode", the denylist, the
 * allowed-domains list, the band). Every principal but the owner
 * (`servedPrincipal`: the stdio session; every HTTP caller is "other") now
 * gets `FOREIGN_REFUSAL_MESSAGE`; the owner keeps the descriptive text. The
 * decision is a REAL `PolicyGate`'s and is identical for both.
 *
 * Tamper file: scripts/tampers/foreign-policy-denial.ts.
 */
import { describe, it, expect } from "vitest";
import { FOREIGN_REFUSAL_MESSAGE, InMemoryAuditSink, PolicyGate } from "@motebit/policy";
import type { PolicyConfig } from "@motebit/policy";
import { RiskLevel } from "@motebit/sdk";
import type { ToolDefinition } from "@motebit/sdk";
import { McpServerAdapter } from "../index.js";
import type { MotebitServerDeps, McpServerConfig } from "../index.js";

const PLANTED_DOMAIN = "zz970-planted-allowed.example";
const PLANTED_DENY = "zz970_planted_deny_entry";

const tool = (
  name: string,
  risk: RiskLevel,
  props: Record<string, unknown> = {},
): ToolDefinition => ({
  name,
  description: name,
  inputSchema: { type: "object", properties: props },
  riskHint: { risk },
});
const DENIED = tool("zz970_denied", RiskLevel.R0_READ);
const RISKY = tool("zz970_risky", RiskLevel.R3_EXECUTE);
const FETCH = tool("zz970_fetch", RiskLevel.R0_READ, { url: { type: "string" } });
const BAND = tool("zz970_band", RiskLevel.R2_WRITE);
const FETCH_ARGS = { url: "https://elsewhere-970.example/page" };

const AMBIENT: PolicyConfig = {
  operatorMode: false,
  toolDenyList: [DENIED.name, PLANTED_DENY],
  domainAllowList: [PLANTED_DOMAIN],
};
const BANDED: PolicyConfig = {
  operatorMode: true,
  maxRiskLevel: RiskLevel.R4_MONEY,
  requireApprovalAbove: RiskLevel.R1_DRAFT,
  denyAbove: RiskLevel.R3_EXECUTE,
};

const OWNER_CONFIG = [
  /operator mode/i,
  /deny ?list/i,
  /allowed domains/i,
  /deny threshold/i,
  /max allowed/i,
  /approval band/i,
  /requires approval/i,
  /R[0-4]_[A-Z]+/,
  new RegExp(PLANTED_DOMAIN.replace(/\./g, "\\.")),
  new RegExp(PLANTED_DENY),
];

type Result = { content: Array<{ type: string; text: string }>; isError?: boolean } | null;

interface Harness {
  call(def: ToolDefinition, args: Record<string, unknown>): Promise<Result>;
  synthetic(def: ToolDefinition, args: Record<string, unknown>): Promise<Result>;
  audit: InMemoryAuditSink;
  executed: string[];
}

/**
 * The adapter over a REAL policy gate. `owner` = the stdio session with no
 * auth context; otherwise an HTTP request with an auth context and no motebit
 * caller (a static / pluggable bearer) — the shape `callerFromExtra` reads.
 */
function harness(policy: PolicyConfig, owner: boolean): Harness {
  const audit = new InMemoryAuditSink();
  const gate = new PolicyGate(policy, audit);
  const executed: string[] = [];
  const deps: MotebitServerDeps = {
    motebitId: "owner-970",
    listTools: () => [],
    filterTools: (t) => t,
    validateTool: (t, args) => gate.validate(t, args, gate.createTurnContext()),
    executeTool: async (name) => {
      executed.push(name);
      return { ok: true, data: "ran" };
    },
    getState: () => ({}),
    getMemories: async () => [],
    logToolCall: () => {},
  };
  const config: McpServerConfig = owner
    ? { transport: "stdio" }
    : { transport: "http", port: 0, authToken: "t" };
  const adapter = new McpServerAdapter(config, deps) as unknown as {
    handleToolCall(t: ToolDefinition, a: Record<string, unknown>, extra?: unknown): Promise<Result>;
    validateSyntheticTool(
      t: ToolDefinition,
      a: Record<string, unknown>,
      extra: unknown,
    ): Promise<Result>;
  };
  const extra = owner ? {} : { authInfo: { token: "t", clientId: "c", scopes: [], extra: {} } };
  return {
    call: (def, args) => adapter.handleToolCall(def, args, extra),
    synthetic: (def, args) => adapter.validateSyntheticTool(def, args, extra),
    audit,
    executed,
  };
}

function decisions(audit: InMemoryAuditSink, name: string) {
  return audit
    .getAll()
    .filter((e) => e.tool === name)
    .map((e) => ({
      allowed: e.decision.allowed,
      requiresApproval: e.decision.requiresApproval,
      reason: e.decision.reason,
    }));
}

const CASES: Array<{
  name: string;
  policy: PolicyConfig;
  def: ToolDefinition;
  args: Record<string, unknown>;
  ownerText: RegExp;
}> = [
  { name: "denylist", policy: AMBIENT, def: DENIED, args: {}, ownerText: /is on the deny list/ },
  {
    name: "operator mode",
    policy: AMBIENT,
    def: RISKY,
    args: {},
    ownerText: /Enable Operator Mode/,
  },
  {
    name: "domain allowlist",
    policy: AMBIENT,
    def: FETCH,
    args: FETCH_ARGS,
    ownerText: /not in the allowed domains list/,
  },
  { name: "approval band", policy: BANDED, def: BAND, args: {}, ownerText: /approval band/ },
];

for (const door of ["call", "synthetic"] as const) {
  const label =
    door === "call"
      ? "handleToolCall (a served tool)"
      : "validateSyntheticTool (motebit_query, motebit_task, …)";
  describe(`#970 — ${label}: a non-owner's policy refusal is the fixed reason`, () => {
    for (const c of CASES) {
      it(`${c.name}: an HTTP caller gets FOREIGN_REFUSAL_MESSAGE; the stdio owner the descriptive text; the decision identical`, async () => {
        const stranger = harness(c.policy, false);
        const s = await stranger[door](c.def, c.args);
        expect(s).toEqual({
          content: [{ type: "text", text: FOREIGN_REFUSAL_MESSAGE }],
          isError: true,
        });
        for (const re of OWNER_CONFIG) expect(JSON.stringify(s)).not.toMatch(re);

        const owner = harness(c.policy, true);
        const o = await owner[door](c.def, c.args);
        expect(o?.isError).toBe(true);
        expect(o?.content[0]?.text).toMatch(c.ownerText);

        // The gate decided the same for both; its audit row keeps the reason.
        const sRows = decisions(stranger.audit, c.def.name);
        expect(sRows.length).toBe(1);
        expect(sRows).toEqual(decisions(owner.audit, c.def.name));
        expect(stranger.executed).toEqual([]);
        expect(owner.executed).toEqual([]);
      });
    }
  });
}
