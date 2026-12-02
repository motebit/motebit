/**
 * Outbound-sensitivity containment, increment A0 — the tool refusal on EVERY
 * path that reaches the runtime's registry.
 *
 * Rule (`outbound-sensitivity.ts`): effective ≥ Medical AND
 * `outbound !== false` ⇒ refuse, WHATEVER the provider. On main the refusal
 * was a wrapper on `loopDeps.tools` only and carried the provider-sovereign
 * carve-out, so an on-device runtime at Medical ran outbound tools on every
 * path, and every non-loop path ran them on any provider.
 *
 * Every refusal test runs ON-DEVICE (the carve-out's case) at Medical and
 * asserts the handler never ran. Paths: the AI loop, `invokeLocalTool`,
 * `executeToolGated` (owner and foreign), the approval resume, the attached
 * surface, the loop's money meter and `executeToolGated`'s meter. The serve
 * paths (signed caller, static bearer, the daemon's serve deps) are in
 * apps/cli/src/__tests__/serve-outbound-a0.test.ts.
 */
import { describe, it, expect, vi } from "vitest";
import {
  MotebitRuntime,
  NullRenderer,
  createInMemoryStorage,
  resolveAttachedAct,
  InMemoryToolReceiptSink,
  SimpleToolRegistry,
  FOREIGN_REFUSAL_MESSAGE,
  isOutboundSensitivityRefusal,
} from "../index";
import type { StreamChunk } from "../index";
import type { StreamingProvider } from "@motebit/ai-core";
import type {
  AIResponse,
  ContextPack,
  DelegationToken,
  StandingDelegation,
  ToolDefinition,
  ToolResult,
} from "@motebit/sdk";
import { RiskLevel, SensitivityLevel } from "@motebit/sdk";
import { InMemoryAuditSink, InMemoryGrantSpendStore, findUnresolvedActions } from "@motebit/policy";
import {
  bytesToHex,
  generateKeypair,
  signDelegation,
  signStandingDelegation,
} from "@motebit/crypto";

const OWNER_ID = "owner-a0-0000-0000-0000-0000000000a0";
const HOUR = 3_600_000;
const TIER_WORDS = /medical|financial|secret|sensitivity|sovereign|on-device|byok/i;
const OWNER_REFUSAL = /sends data off this device/;

const OUT: ToolDefinition = {
  name: "zz_out",
  mode: "api",
  description: "send a request somewhere",
  inputSchema: { type: "object", properties: {} },
  outbound: true,
  riskHint: { risk: RiskLevel.R0_READ },
};
const LOCAL: ToolDefinition = {
  name: "zz_local",
  mode: "api",
  description: "read a local value",
  inputSchema: { type: "object", properties: {} },
  outbound: false,
  riskHint: { risk: RiskLevel.R0_READ },
};
const UNDECLARED: ToolDefinition = {
  name: "zz_undeclared",
  mode: "api",
  description: "a tool that never said",
  inputSchema: { type: "object", properties: {} },
  riskHint: { risk: RiskLevel.R0_READ },
};
const OUT_APPROVE: ToolDefinition = {
  ...OUT,
  name: "zz_out_approve",
  // In the approval band (R2 < R3 ≤ R4) — the band, not the flag, pauses.
  riskHint: { risk: RiskLevel.R3_EXECUTE },
};
const ARGS = { counterparty: "vendor-acme", amount_micro: 1_000_000 };
const TRANSFER: ToolDefinition = {
  name: "transfer_funds",
  mode: "api",
  description: "Transfer USDC to an address",
  inputSchema: { type: "object", properties: {} },
  outbound: true,
  riskHint: { risk: RiskLevel.R4_MONEY },
};

/** Asks for `tool` until it has seen a tool result, then answers. */
function scriptedProvider(tool: string, args: Record<string, unknown> = {}): StreamingProvider {
  const gen = (ctx: ContextPack): AIResponse => {
    const history = JSON.stringify(ctx.conversation_history ?? []);
    const seen = history.includes("tool_result") || history.includes('"role":"tool"');
    return seen
      ? { text: "done", confidence: 0.8, memory_candidates: [], state_updates: {} }
      : {
          text: "",
          confidence: 0.8,
          memory_candidates: [],
          state_updates: {},
          tool_calls: [{ id: "c1", name: tool, args: { ...args } }],
        };
  };
  return {
    model: "mock-model",
    setModel: vi.fn(),
    generate: vi.fn(async (ctx: ContextPack) => gen(ctx)),
    estimateConfidence: vi.fn(async () => 0.8),
    extractMemoryCandidates: vi.fn(async () => []),
    async *generateStream(ctx: ContextPack) {
      yield { type: "done" as const, response: gen(ctx) };
    },
  };
}

async function drain(gen: AsyncGenerator<StreamChunk>): Promise<StreamChunk[]> {
  const out: StreamChunk[] = [];
  for await (const c of gen) out.push(c);
  return out;
}

interface Env {
  runtime: MotebitRuntime;
  ran: Record<string, number>;
  audit: InMemoryAuditSink;
  receipts: InMemoryToolReceiptSink;
  owner: { publicKey: Uint8Array; privateKey: Uint8Array };
  /** The runtime's grant-spend store — the ceiling and nonce, read from state, not spies. */
  store: InMemoryGrantSpendStore;
}

async function setup(
  opts: {
    provider?: StreamingProvider | null;
    mode?: "on-device" | "byok";
    tier?: SensitivityLevel;
    tools?: ToolDefinition[];
  } = {},
): Promise<Env> {
  const owner = await generateKeypair();
  const audit = new InMemoryAuditSink();
  const receipts = new InMemoryToolReceiptSink();
  const provider = opts.provider === undefined ? scriptedProvider(OUT.name) : opts.provider;
  const store = new InMemoryGrantSpendStore();
  const runtime = new MotebitRuntime(
    {
      motebitId: OWNER_ID,
      tickRateHz: 0,
      signingKeys: owner,
      toolReceiptSink: receipts,
      grantSpendStore: store,
      policy: {
        operatorMode: true,
        maxRiskLevel: RiskLevel.R4_MONEY,
        requireApprovalAbove: RiskLevel.R2_WRITE,
        denyAbove: RiskLevel.R4_MONEY,
      },
    },
    {
      storage: { ...createInMemoryStorage(), toolAuditSink: audit },
      renderer: new NullRenderer(),
      ...(provider != null ? { ai: provider } : {}),
    },
  );
  const ran: Record<string, number> = {};
  for (const def of opts.tools ?? [OUT, LOCAL, UNDECLARED, OUT_APPROVE, TRANSFER]) {
    ran[def.name] = 0;
    runtime.getToolRegistry().register(def, async (): Promise<ToolResult> => {
      ran[def.name]!++;
      return { ok: true, data: `${def.name} ran` };
    });
  }
  if (opts.mode !== undefined) runtime.setProviderMode(opts.mode);
  runtime.setSessionSensitivity(opts.tier ?? SensitivityLevel.Medical);
  return { runtime, ran, audit, receipts, owner, store };
}

/** The ledger rows for `tool`, last first. */
function ledger(audit: InMemoryAuditSink, tool: string) {
  return audit
    .getAll()
    .filter((e) => e.tool === tool)
    .reverse();
}

function expectDeniedLedger(audit: InMemoryAuditSink, tool: string): void {
  const rows = ledger(audit, tool);
  expect(rows.length).toBeGreaterThan(0);
  const last = rows[0]!;
  expect(last.decision.allowed).toBe(false);
  expect(last.decision.reason).toBe("outbound_refused_while_elevated");
  expect(last.result?.ok).toBe(false);
  // Closed, not "prepared; effect unknown".
  expect(findUnresolvedActions(audit.getAll()).filter((e) => e.tool === tool)).toEqual([]);
}

type Kp = { publicKey: Uint8Array; privateKey: Uint8Array };

async function selfGrant(
  owner: Kp,
): Promise<{ grant: StandingDelegation; token: DelegationToken }> {
  return grantFor(owner, OWNER_ID, owner);
}

/** The owner's grant to `delegateId` (the owner itself, or a stranger). */
async function grantFor(
  owner: Kp,
  delegateId: string,
  delegate: Kp,
): Promise<{ grant: StandingDelegation; token: DelegationToken }> {
  const now = Date.now();
  const grant = await signStandingDelegation(
    {
      grant_id: `grant-a0-${crypto.randomUUID()}`,
      delegator_id: OWNER_ID,
      delegator_public_key: bytesToHex(owner.publicKey),
      delegate_id: delegateId,
      delegate_public_key: bytesToHex(delegate.publicKey),
      scope: "transfer_funds",
      subject: "billing:vendor=acme",
      cadence_ms: 24 * HOUR,
      issued_at: now,
      not_before: null,
      expires_at: now + 7 * 24 * HOUR,
      max_token_ttl_ms: HOUR,
      spend_ceiling: { schema: "motebit.spend-ceiling.v1", lifetime_limit_micro: 5_000_000 },
    },
    owner.privateKey,
  );
  const token = await signDelegation(
    {
      delegator_id: grant.delegator_id,
      delegator_public_key: grant.delegator_public_key,
      delegate_id: grant.delegate_id,
      delegate_public_key: grant.delegate_public_key,
      scope: grant.scope,
      issued_at: now,
      expires_at: now + HOUR,
      grant_id: grant.grant_id,
    },
    owner.privateKey,
  );
  return { grant, token };
}

/** Wrap the runtime's money meter so a test can see whether it was consulted. */
function spyMeter(runtime: MotebitRuntime): ReturnType<typeof vi.fn> {
  const holder = runtime as unknown as {
    moneyMeter: (...a: unknown[]) => Promise<{ allowed: boolean; denial?: string }>;
  };
  const real = holder.moneyMeter;
  const spy = vi.fn((...a: unknown[]) => real(...a));
  holder.moneyMeter = spy;
  return spy;
}

describe("A0: an on-device runtime at Medical refuses an outbound tool on every path", () => {
  it("the AI loop: the outbound tool's handler never runs", async () => {
    const { runtime, ran } = await setup({ mode: "on-device" });
    const chunks = await drain(runtime.sendMessageStreaming("look it up"));
    expect(ran[OUT.name]).toBe(0);
    const done = chunks.find(
      (c) => c.type === "tool_status" && c.status === "done" && c.name === OUT.name,
    ) as { result?: unknown } | undefined;
    expect(JSON.stringify(done?.result)).toMatch(OWNER_REFUSAL);
  });

  it("the AI loop: the refusal is recorded DENIED (chunk outcome, signed receipt, ledger)", async () => {
    const { runtime, audit, receipts } = await setup({ mode: "on-device" });
    const chunks = await drain(runtime.sendMessageStreaming("look it up"));
    const done = chunks.find(
      (c) => c.type === "tool_status" && c.status === "done" && c.name === OUT.name,
    ) as { outcome?: string } | undefined;
    expect(done?.outcome).toBe("denied");
    const mine = receipts.list().filter((x) => x.tool_name === OUT.name);
    expect(mine.map((x) => x.status)).toEqual(["denied"]);
    expectDeniedLedger(audit, OUT.name);
  });

  it("invokeLocalTool: refused, recorded DENIED (receipt and ledger), never failed", async () => {
    const { runtime, ran, audit, receipts } = await setup({ mode: "on-device" });
    const r = await runtime.invokeLocalTool(OUT.name, {});
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(OWNER_REFUSAL);
    expect(isOutboundSensitivityRefusal(r)).toBe(true);
    expect(ran[OUT.name]).toBe(0);
    const mine = receipts.list().filter((x) => x.tool_name === OUT.name);
    expect(mine.map((x) => x.status)).toEqual(["denied"]);
    expectDeniedLedger(audit, OUT.name);
  });

  it("executeToolGated (owner): refused with the descriptive error, ledger DENIED", async () => {
    const { runtime, ran, audit } = await setup({ mode: "on-device" });
    const r = await runtime.executeToolGated(OUT.name, {}, { caller: { principal: "owner" } });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(OWNER_REFUSAL);
    expect(ran[OUT.name]).toBe(0);
    expectDeniedLedger(audit, OUT.name);
  });

  it("executeToolGated (foreign): refused content-free, ledger DENIED", async () => {
    const { runtime, ran, audit } = await setup({ mode: "on-device" });
    const r = await runtime.executeToolGated(
      OUT.name,
      {},
      { caller: { principal: "foreign", identity: null } },
    );
    expect(r).toEqual({ ok: false, error: FOREIGN_REFUSAL_MESSAGE });
    expect(JSON.stringify(r)).not.toMatch(TIER_WORDS);
    expect(ran[OUT.name]).toBe(0);
    expectDeniedLedger(audit, OUT.name);
  });

  it("a call whose principal is not TurnPrincipal.OWNER (an owner-shaped object) is refused content-free", async () => {
    const { runtime, ran } = await setup({ mode: "on-device" });
    // Fail closed: only the nominal owner principal gets the descriptive
    // refusal; a shape that merely claims `foreign: false` does not.
    const forged = {
      destination: undefined,
      principal: { foreign: false },
    } as unknown as Parameters<ReturnType<MotebitRuntime["getToolRegistry"]>["execute"]>[2];
    const r = await runtime.getToolRegistry().execute(OUT.name, {}, forged);
    expect(r).toEqual({ ok: false, error: FOREIGN_REFUSAL_MESSAGE });
    expect(ran[OUT.name]).toBe(0);
  });

  it("the approval resume: a tier raised during the pause refuses the approved call, recorded DENIED", async () => {
    const { runtime, ran, audit, receipts } = await setup({
      mode: "on-device",
      tier: SensitivityLevel.None,
      provider: scriptedProvider(OUT_APPROVE.name),
    });
    const first = await drain(runtime.sendMessageStreaming("do it"));
    expect(first.some((c) => c.type === "approval_request")).toBe(true);
    runtime.setSessionSensitivity(SensitivityLevel.Medical);
    const resumed = await drain(runtime.resumeAfterApproval(true));
    expect(ran[OUT_APPROVE.name]).toBe(0);
    const done = resumed.find(
      (c) => c.type === "tool_status" && c.status === "done" && c.name === OUT_APPROVE.name,
    ) as { outcome?: string } | undefined;
    expect(done?.outcome).toBe("denied");
    const mine = receipts.list().filter((x) => x.tool_name === OUT_APPROVE.name);
    expect(mine.map((x) => x.status)).toEqual(["denied"]);
    expectDeniedLedger(audit, OUT_APPROVE.name);
  });

  it("the attached surface: a frame without principal is FOREIGN (content-free); the owner's is descriptive", async () => {
    const { runtime, ran } = await setup({ mode: "on-device" });
    const foreign = (await resolveAttachedAct(runtime, "tool_execute", {
      name: OUT.name,
      args: {},
    })) as ToolResult;
    expect(foreign).toEqual({ ok: false, error: FOREIGN_REFUSAL_MESSAGE });
    const owner = (await resolveAttachedAct(runtime, "tool_execute", {
      name: OUT.name,
      args: {},
      principal: "owner",
    })) as ToolResult;
    expect(owner.ok).toBe(false);
    expect(owner.error).toMatch(OWNER_REFUSAL);
    expect(ran[OUT.name]).toBe(0);
  });

  it("the refusal emits a SensitivityGateFired (outbound_tool, tool name, metadata only)", async () => {
    const { runtime } = await setup({ mode: "on-device" });
    await runtime.invokeLocalTool(OUT.name, {});
    await new Promise((r) => setTimeout(r, 10));
    const events = await runtime.events.query({ motebit_id: OWNER_ID });
    const fired = events.filter((e) => e.event_type === "sensitivity_gate_fired");
    expect(fired.some((e) => e.payload.entry === "outbound_tool")).toBe(true);
    expect(fired.some((e) => e.payload.tool_name === OUT.name)).toBe(true);
  });

  it("a handler's look-alike refusal is NOT recorded denied (the mark is by identity)", async () => {
    const { runtime, receipts } = await setup({
      mode: "on-device",
      tier: SensitivityLevel.None,
      tools: [],
    });
    runtime.getToolRegistry().register(LOCAL, async () => ({
      ok: false,
      error: 'Sensitivity: tool "zz_local" sends data off this device and is refused',
    }));
    const r = await runtime.invokeLocalTool(LOCAL.name, {});
    expect(isOutboundSensitivityRefusal(r)).toBe(false);
    expect(receipts.list().map((x) => x.status)).toEqual(["failed"]);
  });
});

describe("A0: what still runs", () => {
  for (const tier of [SensitivityLevel.None, SensitivityLevel.Personal]) {
    it(`not elevated (${tier}): an outbound tool runs, on-device and BYOK`, async () => {
      for (const mode of ["on-device", "byok"] as const) {
        const { runtime, ran } = await setup({ mode, tier });
        const r = await runtime.invokeLocalTool(OUT.name, {});
        expect(r.ok).toBe(true);
        expect(ran[OUT.name]).toBe(1);
      }
    });
  }

  it("a declared-local tool runs at Medical", async () => {
    const { runtime, ran } = await setup({ mode: "byok" });
    expect((await runtime.invokeLocalTool(LOCAL.name, {})).ok).toBe(true);
    expect(ran[LOCAL.name]).toBe(1);
  });

  it("no AI provider at None: tools run (molecule-runner / web-search / read-url shape)", async () => {
    const { runtime, ran } = await setup({ provider: null, tier: SensitivityLevel.None });
    const viaGated = await runtime.executeToolGated(
      OUT.name,
      {},
      { caller: { principal: "foreign", identity: null } },
    );
    expect(viaGated.ok).toBe(true);
    const viaRegistry = await runtime.getToolRegistry().execute(OUT.name, {});
    expect(viaRegistry.ok).toBe(true);
    expect(ran[OUT.name]).toBe(2);
  });

  it("no AI provider at Medical: refused, returned (never the 'AI not initialized' throw)", async () => {
    const { runtime, ran } = await setup({ provider: null });
    const r = await runtime.getToolRegistry().execute(OUT.name, {});
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(OWNER_REFUSAL);
    expect(ran[OUT.name]).toBe(0);
  });
});

describe("A0: undeclared and external tools are outbound", () => {
  it("a tool with undefined `outbound` is refused at Medical", async () => {
    const { runtime, ran } = await setup({ mode: "on-device" });
    const r = await runtime.invokeLocalTool(UNDECLARED.name, {});
    expect(r.ok).toBe(false);
    expect(ran[UNDECLARED.name]).toBe(0);
  });

  // The exact shape surface-kit (packages/surface-kit/src/mcp-manager.ts),
  // web (apps/web/src/web-app.ts) and desktop (apps/desktop/src/mcp-manager.ts)
  // rebuilt on main: name, description, inputSchema, requiresApproval — the
  // `outbound` mcp-client set was dropped.
  const surfaceRebuilt = {
    name: "notion__search",
    description: "[notion] search pages",
    inputSchema: { type: "object", properties: {} },
  };

  for (const [label, def] of [
    ["a surface-rebuilt MCP tool (outbound dropped)", surfaceRebuilt],
    ["an external tool declaring outbound: false", { ...surfaceRebuilt, outbound: false }],
  ] as const) {
    it(`${label} is forced outbound and refused at Medical`, async () => {
      const { runtime } = await setup({ mode: "on-device", tools: [] });
      let ran = 0;
      const temp = new SimpleToolRegistry();
      temp.register(def as ToolDefinition, async () => {
        ran++;
        return { ok: true, data: "remote" };
      });
      runtime.registerExternalTools("mcp:notion", temp);
      expect(runtime.getToolRegistry().get(def.name)?.outbound).toBe(true);
      const r = await runtime.invokeLocalTool(def.name, {});
      expect(r.ok).toBe(false);
      expect(ran).toBe(0);
    });
  }
});

describe("A0: a refused R4 outbound tool spends no meter", () => {
  it("executeToolGated: the meter is never consulted, nothing runs", async () => {
    const { runtime, ran, owner, store } = await setup({ mode: "on-device" });
    const meter = spyMeter(runtime);
    const g = await selfGrant(owner);
    const r = await runtime.executeToolGated(TRANSFER.name, ARGS, {
      caller: { principal: "owner" },
      delegation: { token: g.token, grant: g.grant, revocations: [] },
    });
    expect(r.ok).toBe(false);
    expect(meter).not.toHaveBeenCalled();
    expect(ran[TRANSFER.name]).toBe(0);
    // State, not a spy: ceiling and nonce untouched.
    expect(store.peek(g.grant.grant_id)).toBeUndefined();
  });

  it("control: the same granted call at None is metered once and runs", async () => {
    const { runtime, ran, owner, store } = await setup({
      mode: "on-device",
      tier: SensitivityLevel.None,
    });
    const g = await selfGrant(owner);
    const r = await runtime.executeToolGated(TRANSFER.name, ARGS, {
      caller: { principal: "owner" },
      delegation: { token: g.token, grant: g.grant, revocations: [] },
    });
    expect(r.ok).toBe(true);
    // Upgraded from a "metered once" spy (a spy counts calls, not commits):
    // the commit is read from the store — exactly the amount, nonce = the
    // token's issued_at.
    expect(store.peek(g.grant.grant_id)?.lifetime_spent_micro).toBe(ARGS.amount_micro);
    expect(store.peek(g.grant.grant_id)?.high_water_nonce).toBe(g.token.issued_at);
    expect(ran[TRANSFER.name]).toBe(1);
  });

  it("the AI loop: a grant-cleared R4 outbound call is refused before the meter", async () => {
    const { runtime, ran, owner, audit, store } = await setup({
      mode: "on-device",
      provider: scriptedProvider(TRANSFER.name, ARGS),
    });
    const meter = spyMeter(runtime);
    const g = await selfGrant(owner);
    const chunks = await drain(
      runtime.sendMessageStreaming("pay acme", undefined, {
        delegation: { token: g.token, grant: g.grant, revocations: [] },
      }),
    );
    expect(meter).not.toHaveBeenCalled();
    expect(ran[TRANSFER.name]).toBe(0);
    expect(store.peek(g.grant.grant_id)).toBeUndefined();
    // The owner reads the plain refusal, never the meter's wording.
    const done = chunks.find(
      (c) => c.type === "tool_status" && c.status === "done" && c.name === TRANSFER.name,
    ) as { outcome?: string; result?: unknown } | undefined;
    expect(done?.outcome).toBe("denied");
    expect(String(done?.result)).toMatch(/refused while this session is/);
    expect(JSON.stringify(chunks)).not.toMatch(/blast-radius meter|outbound_refused/);
    expectDeniedLedger(audit, TRANSFER.name);
  });

  it("the AI loop, FOREIGN grant: the refusal is content-free, unmetered, and the ledger closes", async () => {
    const { runtime, ran, owner, audit, store } = await setup({
      mode: "on-device",
      provider: scriptedProvider(TRANSFER.name, ARGS),
    });
    const meter = spyMeter(runtime);
    const stranger = await generateKeypair();
    const STRANGER_ID = "stranger-a0-0000-0000-0000-0000000000b0";
    const g = await grantFor(owner, STRANGER_ID, stranger);
    const chunks = await drain(
      runtime.sendMessageStreaming("pay acme", undefined, {
        foreignPrincipal: true,
        delegation: {
          token: g.token,
          grant: g.grant,
          revocations: [],
          presenter: { motebitId: STRANGER_ID, publicKeyHex: bytesToHex(stranger.publicKey) },
        },
      } as never),
    );
    expect(meter).not.toHaveBeenCalled();
    expect(ran[TRANSFER.name]).toBe(0);
    expect(store.peek(g.grant.grant_id)).toBeUndefined();
    const done = chunks.find(
      (c) => c.type === "tool_status" && c.status === "done" && c.name === TRANSFER.name,
    ) as { outcome?: string; result?: unknown } | undefined;
    expect(done?.outcome).toBe("denied");
    expect(done?.result).toBe(FOREIGN_REFUSAL_MESSAGE);
    expect(JSON.stringify(chunks)).not.toMatch(/blast-radius meter|outbound_refused/);
    expect(JSON.stringify(chunks)).not.toMatch(TIER_WORDS);
    expectDeniedLedger(audit, TRANSFER.name);
  });

  it("the loop's meter denial (ceiling exceeded, not elevated) closes the ledger as denied", async () => {
    const { runtime, ran, owner, audit } = await setup({
      mode: "on-device",
      tier: SensitivityLevel.None,
      provider: scriptedProvider(TRANSFER.name, { ...ARGS, amount_micro: 50_000_000 }),
    });
    const g = await selfGrant(owner);
    await drain(
      runtime.sendMessageStreaming("pay acme", undefined, {
        delegation: { token: g.token, grant: g.grant, revocations: [] },
      }),
    );
    expect(ran[TRANSFER.name]).toBe(0);
    const last = ledger(audit, TRANSFER.name)[0]!;
    expect(last.decision.allowed).toBe(false);
    expect(last.decision.reason).toMatch(/^money_meter_denied:/);
    expect(findUnresolvedActions(audit.getAll()).filter((e) => e.tool === TRANSFER.name)).toEqual(
      [],
    );
  });

  it("control: the same loop call at None is metered once and runs", async () => {
    const { runtime, ran, owner, store } = await setup({
      mode: "on-device",
      tier: SensitivityLevel.None,
      provider: scriptedProvider(TRANSFER.name, ARGS),
    });
    const g = await selfGrant(owner);
    await drain(
      runtime.sendMessageStreaming("pay acme", undefined, {
        delegation: { token: g.token, grant: g.grant, revocations: [] },
      }),
    );
    // Upgraded from a "metered once" spy to the committed state.
    expect(store.peek(g.grant.grant_id)?.lifetime_spent_micro).toBe(ARGS.amount_micro);
    expect(store.peek(g.grant.grant_id)?.high_water_nonce).toBe(g.token.issued_at);
    expect(ran[TRANSFER.name]).toBe(1);
  });
});

describe("A0: the refusal reads the EFFECTIVE tier, not the session tier", () => {
  // The session tier stays None throughout; only the goal run's content
  // floor elevates. A predicate that read `_sessionSensitivity` would run
  // the outbound tool here. External provider mode (byok): no provider is
  // wired, so entering the run does not trip the AI-call gate.
  it("a Secret goal run's content floor refuses an outbound tool on invokeLocalTool and registry execute; end() releases it", async () => {
    const { runtime, ran } = await setup({
      provider: null,
      mode: "byok",
      tier: SensitivityLevel.None,
    });
    const run = runtime.beginGoalRun({ prompt: "p", sensitivity: SensitivityLevel.Secret });
    try {
      const viaInvoke = await runtime.invokeLocalTool(OUT.name, {});
      expect(isOutboundSensitivityRefusal(viaInvoke)).toBe(true);
      expect(viaInvoke.error).toMatch(OWNER_REFUSAL);
      const viaRegistry = await runtime.getToolRegistry().execute(OUT.name, {});
      expect(isOutboundSensitivityRefusal(viaRegistry)).toBe(true);
      expect(ran[OUT.name]).toBe(0);
      // A local tool still runs inside the run.
      expect((await runtime.invokeLocalTool(LOCAL.name, {})).ok).toBe(true);
    } finally {
      run.end();
    }
    const after = await runtime.invokeLocalTool(OUT.name, {});
    expect(after.ok).toBe(true);
    expect(isOutboundSensitivityRefusal(after)).toBe(false);
    expect((await runtime.getToolRegistry().execute(OUT.name, {})).ok).toBe(true);
    expect(ran[OUT.name]).toBe(2);
  });
});
