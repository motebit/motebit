/**
 * #970 — a policy denial's reason never reaches another principal.
 *
 * The policy gate's denial reason names the OWNER's governance configuration:
 * "Enable Operator Mode" (the operator-mode setting), the allowed-domains
 * list, the denylist, the approval band / deny threshold. When the call is
 * driven by another principal — a stranger's `motebit_query` (both doors),
 * a customer's `motebit_task` (the loop and the direct no-loop execution),
 * an attached frontend's remote caller — the text that principal receives is
 * the ONE fixed refusal (`FOREIGN_REFUSAL_MESSAGE`, the #943 mechanism),
 * while:
 *   - the DECISION is the gate's, identical for owner and stranger;
 *   - the owner's own call keeps the descriptive reason;
 *   - the audit log and the owner's event log keep the full detail.
 *
 * In the AI loop the leak is the tool result the model reads: the model's
 * reply goes to the stranger. The provider below ECHOES the last tool result
 * into its answer (a model repeating the refusal), so the reply, the receipt
 * and the provider's context are all checked.
 *
 * Tamper file: scripts/tampers/foreign-policy-denial.ts.
 */
import { describe, it, expect, vi } from "vitest";
import {
  MotebitRuntime,
  NullRenderer,
  createInMemoryStorage,
  FOREIGN_REFUSAL_MESSAGE,
} from "../index";
import type { StreamChunk } from "../index";
import { resolveAttachedAct } from "../attached-surface";
import type { StreamingProvider } from "@motebit/ai-core";
import type {
  AIResponse,
  AgentTask,
  ContextPack,
  ExecutionReceipt,
  ToolDefinition,
  ToolResult,
} from "@motebit/sdk";
import { AgentTaskStatus, EventType, RiskLevel } from "@motebit/sdk";
import { InMemoryAuditSink } from "@motebit/policy";
import type { PolicyConfig } from "@motebit/policy";
import { generateKeypair } from "@motebit/encryption";

const OWNER_ID = "owner-970-0000-0000-0000-000000000000";

// Planted owner configuration — none of it may reach a stranger.
const PLANTED_DOMAIN = "zz970-planted-allowed.example";
const PLANTED_DENY = "zz970_planted_deny_entry";

const DENIED: ToolDefinition = {
  name: "zz970_denied",
  mode: "api",
  description: "a denylisted tool",
  inputSchema: { type: "object", properties: {} },
  outbound: false,
  riskHint: { risk: RiskLevel.R0_READ },
};
const RISKY: ToolDefinition = {
  name: "zz970_risky",
  mode: "api",
  description: "above the ambient ceiling (operator mode off)",
  inputSchema: { type: "object", properties: {} },
  outbound: false,
  riskHint: { risk: RiskLevel.R3_EXECUTE },
};
const FETCH: ToolDefinition = {
  name: "zz970_fetch",
  mode: "api",
  description: "fetch a url",
  inputSchema: { type: "object", properties: { url: { type: "string" } } },
  outbound: false,
  riskHint: { risk: RiskLevel.R0_READ },
};
const FETCH_ARGS = { url: "https://elsewhere-970.example/page" };

/** Ambient (legacy two-state) governance: operator mode OFF, a denylist, a domain allowlist. */
const AMBIENT: PolicyConfig = {
  operatorMode: false,
  toolDenyList: [DENIED.name, PLANTED_DENY],
  domainAllowList: [PLANTED_DOMAIN],
};
/** Three-band governance: R3 is above the hard deny threshold. */
const BANDED: PolicyConfig = {
  operatorMode: true,
  maxRiskLevel: RiskLevel.R4_MONEY,
  requireApprovalAbove: RiskLevel.R1_DRAFT,
  denyAbove: RiskLevel.R2_WRITE,
  domainAllowList: [PLANTED_DOMAIN],
};

/** Every owner-configuration fact a reason could carry. */
const OWNER_CONFIG = [
  /operator mode/i,
  /deny ?list/i,
  /allowed domains/i,
  /deny threshold/i,
  /max allowed/i,
  /owner's approval/i,
  /approval band/i,
  /R[0-4]_[A-Z]+/,
  new RegExp(PLANTED_DOMAIN.replace(/\./g, "\\.")),
  new RegExp(PLANTED_DENY),
];

function expectNoOwnerConfig(text: string): void {
  for (const re of OWNER_CONFIG) expect(text).not.toMatch(re);
}

/** A harmless tool every config allows: it keeps the loop going after a denial. */
const OK: ToolDefinition = {
  name: "zz970_ok",
  mode: "api",
  description: "a harmless read",
  inputSchema: { type: "object", properties: {} },
  outbound: false,
  riskHint: { risk: RiskLevel.R0_READ },
};

/**
 * Calls an allowed tool AND `tool` in one response (a response whose calls
 * are ALL refused ends the turn without the model reading anything; one
 * allowed call means the model reads the refusal on the next iteration), then
 * answers with the refused call's result — a model that repeats the refusal
 * to whoever asked. Records every context.
 */
function echoingProvider(
  tool: string,
  args: Record<string, unknown>,
): StreamingProvider & { contexts: ContextPack[] } {
  const contexts: ContextPack[] = [];
  const gen = (ctx: ContextPack): AIResponse => {
    contexts.push(ctx);
    const toolMsg = (ctx.conversation_history ?? []).find(
      (m) => m.role === "tool" && m.tool_call_id === "c970",
    );
    return toolMsg
      ? {
          text: `The tool said: ${String(toolMsg.content)}`,
          confidence: 0.8,
          memory_candidates: [],
          state_updates: {},
        }
      : {
          text: "",
          confidence: 0.8,
          memory_candidates: [],
          state_updates: {},
          tool_calls: [
            { id: "c970-ok", name: OK.name, args: {} },
            { id: "c970", name: tool, args: { ...args } },
          ],
        };
  };
  return {
    contexts,
    model: "mock-model",
    setModel: vi.fn(),
    generate: vi.fn(async (ctx: ContextPack) => gen(ctx)),
    estimateConfidence: vi.fn(async () => 0.8),
    extractMemoryCandidates: vi.fn(async () => []),
    async *generateStream(ctx: ContextPack) {
      const response = gen(ctx);
      if (response.text !== "") yield { type: "text" as const, text: response.text };
      yield { type: "done" as const, response };
    },
  };
}

interface Env {
  runtime: MotebitRuntime;
  audit: InMemoryAuditSink;
  ran: Record<string, number>;
  provider: ReturnType<typeof echoingProvider>;
}

function setup(policy: PolicyConfig, tool: ToolDefinition, args: Record<string, unknown>): Env {
  const audit = new InMemoryAuditSink();
  const provider = echoingProvider(tool.name, args);
  const runtime = new MotebitRuntime(
    { motebitId: OWNER_ID, tickRateHz: 0, policy },
    {
      storage: { ...createInMemoryStorage(), toolAuditSink: audit },
      renderer: new NullRenderer(),
      ai: provider,
    },
  );
  runtime.setProviderMode("on-device");
  const ran: Record<string, number> = {};
  for (const def of [DENIED, RISKY, FETCH, OK]) {
    ran[def.name] = 0;
    runtime.getToolRegistry().register(def, async (): Promise<ToolResult> => {
      ran[def.name]!++;
      return { ok: true, data: `${def.name} ran` };
    });
  }
  return { runtime, audit, ran, provider };
}

/** The gate's decision rows for `tool` (allowed + reason) — the audit log. */
function decisions(audit: InMemoryAuditSink, tool: string) {
  return audit
    .getAll()
    .filter((e) => e.tool === tool)
    .map((e) => ({ allowed: e.decision.allowed, reason: e.decision.reason }));
}

/** The tool result the model read for the call (the conversation's tool message). */
function toolResultSeen(provider: Env["provider"]): { ok: boolean; error?: string } {
  const last = provider.contexts.at(-1)!;
  const msg = (last.conversation_history ?? []).find(
    (m) => m.role === "tool" && m.tool_call_id === "c970",
  );
  expect(msg).toBeDefined();
  return JSON.parse(String(msg!.content)) as { ok: boolean; error?: string };
}

async function drain(gen: AsyncGenerator<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = [];
  for await (const c of gen) out.push(c);
  return out;
}

async function toolUsedSummaries(runtime: MotebitRuntime): Promise<string[]> {
  await new Promise((r) => setTimeout(r, 20));
  const events = await runtime.events.query({
    motebit_id: OWNER_ID,
    event_types: [EventType.ToolUsed],
  });
  return events.map((e) => String(e.payload.result_summary));
}

type Door = "sendMessage" | "sendMessageStreaming" | "handleAgentTask";

/** Drive one turn through `door`; return the text the principal receives. */
async function runDoor(env: Env, door: Door, foreign: boolean): Promise<string> {
  if (door === "sendMessage") {
    const r = await env.runtime.sendMessage("go", undefined, { foreignPrincipal: foreign });
    return r.response;
  }
  if (door === "sendMessageStreaming") {
    const chunks = await drain(
      env.runtime.sendMessageStreaming("go", undefined, { foreignPrincipal: foreign }),
    );
    return chunks
      .filter((c) => c.type === "text")
      .map((c) => (c as { text: string }).text)
      .join("");
  }
  // motebit_task: always a foreign turn (the handler marks it).
  const kp = await generateKeypair();
  const task: AgentTask = {
    task_id: "task-970",
    motebit_id: OWNER_ID,
    prompt: "go",
    submitted_at: Date.now(),
    status: AgentTaskStatus.Claimed,
    wall_clock_ms: 30_000,
  };
  let receipt: ExecutionReceipt | undefined;
  for await (const c of env.runtime.handleAgentTask(
    task,
    kp.privateKey,
    "dev-970",
  ) as AsyncGenerator<StreamChunk & { type: string; receipt?: ExecutionReceipt }>) {
    if (c.type === "task_result" && c.receipt !== undefined) receipt = c.receipt;
  }
  expect(receipt).toBeDefined();
  return JSON.stringify(receipt);
}

interface LoopCase {
  name: string;
  policy: PolicyConfig;
  tool: ToolDefinition;
  args: Record<string, unknown>;
  /** The descriptive reason the owner's own turn reads. */
  ownerReason: RegExp;
}

const LOOP_CASES: LoopCase[] = [
  {
    name: "domain allowlist",
    policy: AMBIENT,
    tool: FETCH,
    args: FETCH_ARGS,
    ownerReason: /not in the allowed domains list/,
  },
  {
    name: "deny threshold",
    policy: BANDED,
    tool: RISKY,
    args: {},
    ownerReason: /exceeds deny threshold R2_WRITE/,
  },
];

describe("#970 — the AI loop: a foreign turn's model reads the fixed refusal", () => {
  for (const c of LOOP_CASES) {
    for (const door of ["sendMessage", "sendMessageStreaming", "handleAgentTask"] as const) {
      it(`${c.name} via ${door}: foreign reads FOREIGN_REFUSAL_MESSAGE; the owner's event log keeps the reason`, async () => {
        const env = setup(c.policy, c.tool, c.args);
        const received = await runDoor(env, door, true);
        const seen = toolResultSeen(env.provider);
        expect(seen).toEqual({ ok: false, error: FOREIGN_REFUSAL_MESSAGE });
        // Nothing the stranger receives, and nothing the model read, names the config.
        expectNoOwnerConfig(received);
        expectNoOwnerConfig(JSON.stringify(env.provider.contexts.at(-1)!.conversation_history));
        expect(received).toContain(FOREIGN_REFUSAL_MESSAGE);
        expect(env.ran[c.tool.name]).toBe(0);
        // The audit log keeps the full reason.
        const rows = decisions(env.audit, c.tool.name);
        expect(rows.length).toBeGreaterThan(0);
        expect(rows[0]!.allowed).toBe(false);
        expect(rows[0]!.reason).toMatch(c.ownerReason);
        // The owner's event log (streaming doors write ToolUsed) keeps it too.
        if (door !== "sendMessage") {
          const used = await toolUsedSummaries(env.runtime);
          expect(used.some((s) => c.ownerReason.test(s))).toBe(true);
        }
      });
    }

    for (const door of ["sendMessage", "sendMessageStreaming"] as const) {
      it(`${c.name} via ${door}: the owner's own turn reads the descriptive reason, and the decision is identical`, async () => {
        const owner = setup(c.policy, c.tool, c.args);
        await runDoor(owner, door, false);
        const ownerSeen = toolResultSeen(owner.provider);
        expect(ownerSeen.ok).toBe(false);
        expect(ownerSeen.error).toMatch(c.ownerReason);

        const stranger = setup(c.policy, c.tool, c.args);
        await runDoor(stranger, door, true);
        // Same decision rows (allowed + full reason) for both principals.
        expect(decisions(stranger.audit, c.tool.name)).toEqual(decisions(owner.audit, c.tool.name));
        expect(owner.ran[c.tool.name]).toBe(0);
        expect(stranger.ran[c.tool.name]).toBe(0);
      });
    }
  }

  it("the no-approval-channel denial (a tool in the owner's approval band) is content-free too", async () => {
    const R2: ToolDefinition = {
      ...FETCH,
      name: "zz970_write",
      riskHint: { risk: RiskLevel.R2_WRITE },
    };
    const env = setup(BANDED, R2, {});
    env.runtime.getToolRegistry().register(R2, async () => ({ ok: true, data: "wrote" }));
    const received = await runDoor(env, "sendMessageStreaming", true);
    expect(toolResultSeen(env.provider)).toEqual({ ok: false, error: FOREIGN_REFUSAL_MESSAGE });
    expectNoOwnerConfig(received);
    const rows = decisions(env.audit, R2.name);
    expect(rows[0]).toEqual({
      allowed: false,
      reason: expect.stringMatching(/requires the owner's approval/) as unknown as string,
    });
  });
});

/** The direct, no-loop execution a foreign task takes (serve --direct, relay dispatch). */
describe("#970 — executeToolGated: a foreign caller's refusal is the fixed reason", () => {
  const CASES: Array<{
    name: string;
    tool: ToolDefinition;
    args: Record<string, unknown>;
    ownerReason: RegExp;
  }> = [
    { name: "denylist", tool: DENIED, args: {}, ownerReason: /is on the deny list/ },
    { name: "operator mode", tool: RISKY, args: {}, ownerReason: /Enable Operator Mode/ },
    {
      name: "domain allowlist",
      tool: FETCH,
      args: FETCH_ARGS,
      ownerReason: /allowed domains list/,
    },
  ];
  for (const c of CASES) {
    it(`${c.name}: foreign gets FOREIGN_REFUSAL_MESSAGE, the owner the reason, the decision identical`, async () => {
      const foreignEnv = setup(AMBIENT, c.tool, c.args);
      const foreign = await foreignEnv.runtime.executeToolGated(c.tool.name, c.args, {
        caller: { principal: "foreign", identity: null },
      });
      expect(foreign).toEqual({ ok: false, error: FOREIGN_REFUSAL_MESSAGE });
      expectNoOwnerConfig(JSON.stringify(foreign));

      const ownerEnv = setup(AMBIENT, c.tool, c.args);
      const owner = await ownerEnv.runtime.executeToolGated(c.tool.name, c.args, {
        caller: { principal: "owner" },
      });
      expect(owner.ok).toBe(false);
      expect(owner.error).toMatch(c.ownerReason);

      expect(decisions(foreignEnv.audit, c.tool.name)).toEqual(
        decisions(ownerEnv.audit, c.tool.name),
      );
      expect(decisions(foreignEnv.audit, c.tool.name)[0]!.reason).toMatch(c.ownerReason);
      expect(foreignEnv.ran[c.tool.name]).toBe(0);
      expect(ownerEnv.ran[c.tool.name]).toBe(0);
    });
  }
});

/** An attached frontend's `tool_execute` frame (it serves other principals). */
describe("#970 — attached-surface tool_execute: a non-owner frame gets the fixed reason", () => {
  const CASES: Array<{
    name: string;
    tool: ToolDefinition;
    args: Record<string, unknown>;
    ownerReason: RegExp;
  }> = [
    { name: "denylist", tool: DENIED, args: {}, ownerReason: /is on the deny list/ },
    { name: "operator mode", tool: RISKY, args: {}, ownerReason: /Enable Operator Mode/ },
    {
      name: "domain allowlist",
      tool: FETCH,
      args: FETCH_ARGS,
      ownerReason: /allowed domains list/,
    },
  ];
  for (const c of CASES) {
    it(`${c.name}: absent / "other" principal gets FOREIGN_REFUSAL_MESSAGE; "owner" the reason; the decision identical`, async () => {
      const foreignEnv = setup(AMBIENT, c.tool, c.args);
      for (const principal of [undefined, "other"]) {
        const res = await resolveAttachedAct(foreignEnv.runtime, "tool_execute", {
          name: c.tool.name,
          args: c.args,
          ...(principal !== undefined ? { principal } : {}),
        });
        expect(res).toEqual({ ok: false, error: FOREIGN_REFUSAL_MESSAGE });
        expectNoOwnerConfig(JSON.stringify(res));
      }

      const ownerEnv = setup(AMBIENT, c.tool, c.args);
      const owner = (await resolveAttachedAct(ownerEnv.runtime, "tool_execute", {
        name: c.tool.name,
        args: c.args,
        principal: "owner",
      })) as ToolResult;
      expect(owner.ok).toBe(false);
      expect(owner.error).toMatch(c.ownerReason);

      const fRows = decisions(foreignEnv.audit, c.tool.name);
      expect(fRows.length).toBe(2);
      expect(fRows[0]).toEqual(decisions(ownerEnv.audit, c.tool.name)[0]);
      expect(foreignEnv.ran[c.tool.name]).toBe(0);
    });
  }

  it("a non-owner frame for a tool in the approval band gets the fixed reason; the owner the approval note", async () => {
    const env = setup(BANDED, FETCH, {});
    const R2: ToolDefinition = {
      ...FETCH,
      name: "zz970_band",
      riskHint: { risk: RiskLevel.R2_WRITE },
    };
    env.runtime.getToolRegistry().register(R2, async () => ({ ok: true, data: "x" }));
    const foreign = await resolveAttachedAct(env.runtime, "tool_execute", {
      name: R2.name,
      args: {},
    });
    expect(foreign).toEqual({ ok: false, error: FOREIGN_REFUSAL_MESSAGE });
    const owner = (await resolveAttachedAct(env.runtime, "tool_execute", {
      name: R2.name,
      args: {},
      principal: "owner",
    })) as ToolResult;
    expect(owner.error).toMatch(/requires human approval/);
  });
});
