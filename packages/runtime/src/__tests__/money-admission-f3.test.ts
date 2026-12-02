/**
 * F3-core — race-safe monetary admission on registry paths (outbound-
 * sensitivity containment design rev 13.14, F3.2–F3.4).
 *
 * The ceiling and nonce of a registry-path money call are committed ONLY in
 * the registry's money guard, as the last step before the handler
 * (`tryConsumeSync`). Every refuser that fires before that — a tier rise
 * (A0), an unregister, a definition swap, a model or presence change on the
 * loop — refuses a call whose authority is UNSPENT, and records it DENIED.
 *
 * Every row reads the store (ceiling = `lifetime_spent_micro`, nonce =
 * `high_water_nonce`) and the handler's run count — never a spy. The matrix
 * runs on both registry paths (`executeToolGated`, the AI loop) and on each
 * backend (in-memory, better-sqlite3, sql.js) where the row is path- and
 * backend-shaped.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// The `verifyGrantForTurn` await is one of the harness's mutation points:
// a hook runs right after the real verification resolves.
const hooks = vi.hoisted(() => ({ afterVerify: null as null | (() => void) }));
vi.mock("../grant-verifier.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../grant-verifier.js")>();
  return {
    ...real,
    verifyGrantForTurn: async (...a: Parameters<typeof real.verifyGrantForTurn>) => {
      const r = await real.verifyGrantForTurn(...a);
      const h = hooks.afterVerify;
      hooks.afterVerify = null;
      h?.();
      return r;
    },
  };
});

import {
  MotebitRuntime,
  NullRenderer,
  createInMemoryStorage,
  InMemoryToolReceiptSink,
  FOREIGN_REFUSAL_MESSAGE,
  TurnPrincipal,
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
import {
  InMemoryAuditSink,
  InMemoryGrantSpendStore,
  findUnresolvedActions,
  type GrantSpendStore,
} from "@motebit/policy";
import {
  SqlJsDriver,
  SqliteGrantSpendStore,
  createMotebitDatabase,
  createMotebitDatabaseFromDriver,
} from "@motebit/persistence";
import {
  bytesToHex,
  generateKeypair,
  signDelegation,
  signStandingDelegation,
} from "@motebit/crypto";
import {
  createMoneyCapabilityAuthority,
  isMoneyAdmissionRefusal,
  MoneyDecisionLedger,
  type MoneyCapability,
} from "../money-capability.js";
import type { MoneyTicket } from "../money-meter.js";
import type { ToolCall } from "../turn-principal.js";

const OWNER_ID = "owner-f3-0000-0000-0000-0000000000f3";
const STRANGER_ID = "stranger-f3-0000-0000-0000-0000000000b3";
const HOUR = 3_600_000;
const M = 1_000_000;
const LIFETIME = 5 * M;
const TIER_WORDS = /medical|financial|secret|sensitivity|sovereign|on-device|byok/i;

const ARGS = { counterparty: "vendor-acme", amount_micro: 1 * M };
const TRANSFER: ToolDefinition = {
  name: "transfer_funds",
  mode: "api",
  description: "Transfer USDC to an address",
  inputSchema: { type: "object", properties: {} },
  outbound: true,
  riskHint: { risk: RiskLevel.R4_MONEY },
};
const TRANSFER_R0: ToolDefinition = { ...TRANSFER, riskHint: { risk: RiskLevel.R0_READ } };
const TRANSFER_LATE: ToolDefinition = { ...TRANSFER, moneyBinding: "late" };
const LOCAL: ToolDefinition = {
  name: "zz_local",
  mode: "api",
  description: "read a local value",
  inputSchema: { type: "object", properties: {} },
  outbound: false,
  riskHint: { risk: RiskLevel.R0_READ },
};
const APPROVE: ToolDefinition = {
  name: "zz_approve",
  mode: "api",
  description: "a local write that pauses for approval",
  inputSchema: { type: "object", properties: {} },
  outbound: false,
  riskHint: { risk: RiskLevel.R3_EXECUTE },
};

// ── Fixtures ───────────────────────────────────────────────────────────

type Backend = "in-memory" | "better-sqlite3" | "sql.js";
const BACKENDS: Backend[] = ["in-memory", "better-sqlite3", "sql.js"];

async function makeStore(backend: Backend): Promise<GrantSpendStore> {
  if (backend === "in-memory") return new InMemoryGrantSpendStore();
  if (backend === "better-sqlite3") return createMotebitDatabase(":memory:").grantSpendStore;
  return createMotebitDatabaseFromDriver(await SqlJsDriver.open(":memory:")).grantSpendStore;
}

/** A provider asking for `tool.name` (mutable per turn) until it sees a tool result. */
function scriptedProvider(script: {
  tool: string;
  args: Record<string, unknown>;
}): StreamingProvider & {
  model: string;
} {
  const gen = (ctx: ContextPack): AIResponse => {
    const history = JSON.stringify(ctx.conversation_history ?? []);
    const seen = history.includes('"role":"tool"') || history.includes("tool_result");
    return seen
      ? { text: "done", confidence: 0.8, memory_candidates: [], state_updates: {} }
      : {
          text: "",
          confidence: 0.8,
          memory_candidates: [],
          state_updates: {},
          tool_calls: [{ id: "c1", name: script.tool, args: { ...script.args } }],
        };
  };
  const p = {
    model: "mock-model",
    setModel(m: string) {
      p.model = m;
    },
    generate: vi.fn(async (ctx: ContextPack) => gen(ctx)),
    estimateConfidence: vi.fn(async () => 0.8),
    extractMemoryCandidates: vi.fn(async () => []),
    async *generateStream(ctx: ContextPack) {
      yield { type: "done" as const, response: gen(ctx) };
    },
  };
  return p;
}

interface Env {
  runtime: MotebitRuntime;
  ran: Record<string, number>;
  audit: InMemoryAuditSink;
  receipts: InMemoryToolReceiptSink;
  owner: Kp;
  store: GrantSpendStore;
  script: { tool: string; args: Record<string, unknown> };
  /** Replace `def` in the registry with a counting handler under the same counter. */
  swap(def: ToolDefinition): void;
}

type Kp = { publicKey: Uint8Array; privateKey: Uint8Array };

async function setup(
  opts: {
    store?: GrantSpendStore;
    tier?: SensitivityLevel;
    tools?: ToolDefinition[];
    args?: Record<string, unknown>;
    denyList?: string[];
  } = {},
): Promise<Env> {
  const owner = await generateKeypair();
  const audit = new InMemoryAuditSink();
  const receipts = new InMemoryToolReceiptSink();
  const store = opts.store ?? new InMemoryGrantSpendStore();
  const script = { tool: TRANSFER.name, args: opts.args ?? ARGS };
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
        ...(opts.denyList ? { toolDenyList: opts.denyList } : {}),
      },
    },
    {
      storage: { ...createInMemoryStorage(), toolAuditSink: audit },
      renderer: new NullRenderer(),
      ai: scriptedProvider(script),
    },
  );
  const ran: Record<string, number> = {};
  const handlerFor = (name: string) => async (): Promise<ToolResult> => {
    ran[name] = (ran[name] ?? 0) + 1;
    return { ok: true, data: `${name} ran` };
  };
  for (const def of opts.tools ?? [TRANSFER, LOCAL, APPROVE]) {
    ran[def.name] = 0;
    runtime.getToolRegistry().register(def, handlerFor(def.name));
  }
  runtime.setProviderMode("on-device");
  runtime.setSessionSensitivity(opts.tier ?? SensitivityLevel.None);
  const swap = (def: ToolDefinition): void => {
    runtime.getToolRegistry().replace!(def, handlerFor(def.name));
  };
  return { runtime, ran, audit, receipts, owner, store, script, swap };
}

async function grantFor(
  owner: Kp,
  delegateId = OWNER_ID,
  delegate: Kp = owner,
  issuedAt = Date.now(),
  grantId = `grant-f3-${crypto.randomUUID()}`,
): Promise<{ grant: StandingDelegation; token: DelegationToken }> {
  const now = Date.now();
  const grant = await signStandingDelegation(
    {
      grant_id: grantId,
      delegator_id: OWNER_ID,
      delegator_public_key: bytesToHex(owner.publicKey),
      delegate_id: delegateId,
      delegate_public_key: bytesToHex(delegate.publicKey),
      scope: "transfer_funds",
      subject: "billing:vendor=acme",
      cadence_ms: 24 * HOUR,
      issued_at: now - 1000,
      not_before: null,
      expires_at: now + 7 * 24 * HOUR,
      max_token_ttl_ms: HOUR,
      spend_ceiling: { schema: "motebit.spend-ceiling.v1", lifetime_limit_micro: LIFETIME },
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
      issued_at: issuedAt,
      expires_at: issuedAt + HOUR,
      grant_id: grant.grant_id,
    },
    owner.privateKey,
  );
  return { grant, token };
}

/** A second token under the same grant (a later tick: a fresh nonce). */
async function tokenFor(
  owner: Kp,
  grant: StandingDelegation,
  issuedAt: number,
): Promise<DelegationToken> {
  return signDelegation(
    {
      delegator_id: grant.delegator_id,
      delegator_public_key: grant.delegator_public_key,
      delegate_id: grant.delegate_id,
      delegate_public_key: grant.delegate_public_key,
      scope: grant.scope,
      issued_at: issuedAt,
      expires_at: issuedAt + HOUR,
      grant_id: grant.grant_id,
    },
    owner.privateKey,
  );
}

const spent = (store: GrantSpendStore, grantId: string): number =>
  store.peek(grantId)?.lifetime_spent_micro ?? 0;
const nonceOf = (store: GrantSpendStore, grantId: string): number =>
  store.peek(grantId)?.high_water_nonce ?? -1;

function ledgerRows(audit: InMemoryAuditSink, tool: string) {
  return audit
    .getAll()
    .filter((e) => e.tool === tool)
    .reverse();
}

/** The call's completion row is a DENIAL (allowed:false, ok:false) and closed. */
function expectDenied(audit: InMemoryAuditSink, tool: string, reason?: RegExp): void {
  const rows = ledgerRows(audit, tool);
  expect(rows.length).toBeGreaterThan(0);
  const last = rows[0]!;
  expect(last.decision.allowed).toBe(false);
  expect(last.result?.ok).toBe(false);
  if (reason != null) expect(String(last.decision.reason)).toMatch(reason);
  expect(findUnresolvedActions(audit.getAll()).filter((e) => e.tool === tool)).toEqual([]);
}

type Path = "executeToolGated" | "loop";
const PATHS: Path[] = ["executeToolGated", "loop"];

interface Outcome {
  /** The caller-facing result (gated) or the done chunk's result text (loop). */
  text: string;
  /** "denied" | "completed" | "failed" — the loop's chunk outcome; for gated, from the result. */
  outcome: string | undefined;
  result?: ToolResult;
  chunks?: StreamChunk[];
}

/**
 * Run one granted call on `p`. `mutate` fires at the mutation point:
 * gated — at the prepare await (after the early checks); loop — at the
 * `calling` yield (after the decision, before dispatch).
 */
async function runCall(
  env: Env,
  p: Path,
  g: { grant: StandingDelegation; token: DelegationToken },
  opts: { mutate?: () => void; foreign?: { id: string; kp: Kp } } = {},
): Promise<Outcome> {
  const delegation = {
    token: g.token,
    grant: g.grant,
    revocations: [],
    ...(opts.foreign
      ? {
          presenter: {
            motebitId: opts.foreign.id,
            publicKeyHex: bytesToHex(opts.foreign.kp.publicKey),
          },
        }
      : {}),
  };
  if (p === "executeToolGated") {
    if (opts.mutate) atPrepare(env.runtime, opts.mutate);
    const result = await env.runtime.executeToolGated(env.script.tool, env.script.args, {
      caller: opts.foreign
        ? {
            principal: "foreign",
            identity: {
              motebitId: opts.foreign.id,
              publicKeyHex: bytesToHex(opts.foreign.kp.publicKey),
            },
          }
        : { principal: "owner" },
      delegation,
    });
    return {
      text: String(result.error ?? result.data),
      outcome: result.ok
        ? "completed"
        : isMoneyAdmissionRefusal(result) || isOutboundSensitivityRefusal(result)
          ? "denied"
          : "refused",
      result,
    };
  }
  const chunks: StreamChunk[] = [];
  const gen = env.runtime.sendMessageStreaming("pay acme", undefined, {
    delegation,
    ...(opts.foreign ? { foreignPrincipal: true } : {}),
  } as never);
  for await (const c of gen) {
    chunks.push(c);
    if (
      opts.mutate &&
      c.type === "tool_status" &&
      (c as { status?: string }).status === "calling" &&
      (c as { name?: string }).name === env.script.tool
    ) {
      opts.mutate();
    }
  }
  const done = chunks.find(
    (c) =>
      c.type === "tool_status" &&
      (c as { status?: string }).status === "done" &&
      (c as { name?: string }).name === env.script.tool,
  ) as { outcome?: string; result?: unknown } | undefined;
  return { text: String(done?.result), outcome: done?.outcome, chunks };
}

/** Fire `mutate` once, right after the runtime's next prepare (phase 1) resolves. */
function atPrepare(runtime: MotebitRuntime, mutate: () => void): void {
  const holder = runtime as unknown as {
    moneyPrepare: (...a: unknown[]) => Promise<unknown>;
  };
  const real = holder.moneyPrepare;
  holder.moneyPrepare = async (...a: unknown[]) => {
    const r = await real(...a);
    holder.moneyPrepare = real;
    mutate();
    return r;
  };
}

/** Assert the refuse-side invariants: 0 runs, ceiling and nonce unchanged, recorded denied. */
function expectRefusedUnspent(
  env: Env,
  grantId: string,
  out: Outcome,
  before: { spent: number; nonce: number } = { spent: 0, nonce: -1 },
): void {
  expect(env.ran[TRANSFER.name]).toBe(0);
  expect(spent(env.store, grantId)).toBe(before.spent);
  expect(nonceOf(env.store, grantId)).toBe(before.nonce);
  expect(out.outcome).toBe("denied");
  expectDenied(env.audit, TRANSFER.name);
}

afterEach(() => {
  hooks.afterVerify = null;
});

// ── The both-sides matrix, each path × each backend ─────────────────────

describe("F3 matrix: each registry path on each backend", () => {
  for (const backend of BACKENDS) {
    for (const p of PATHS) {
      describe(`${p} on ${backend}`, () => {
        it("valid metered call: +amount, nonce = issued_at, 1 run", async () => {
          const env = await setup({ store: await makeStore(backend) });
          const g = await grantFor(env.owner);
          const out = await runCall(env, p, g);
          expect(out.outcome).toBe("completed");
          expect(env.ran[TRANSFER.name]).toBe(1);
          expect(spent(env.store, g.grant.grant_id)).toBe(ARGS.amount_micro);
          expect(nonceOf(env.store, g.grant.grant_id)).toBe(g.token.issued_at);
        });

        it("policy refuses (deny above): unchanged, 0 runs", async () => {
          const env = await setup({ store: await makeStore(backend), denyList: [TRANSFER.name] });
          const g = await grantFor(env.owner);
          await runCall(env, p, g);
          // The gate's own decision row (when the tool reached the gate at
          // all — a denylisted tool is not offered to the loop) is a denial.
          for (const row of ledgerRows(env.audit, TRANSFER.name)) {
            expect(row.decision.allowed).toBe(false);
          }
          expect(env.ran[TRANSFER.name]).toBe(0);
          expect(env.store.peek(g.grant.grant_id)).toBeUndefined();
        });

        it("exhausted grant: lifetime_exceeded, marked, unchanged, recorded denied", async () => {
          const env = await setup({
            store: await makeStore(backend),
            args: { ...ARGS, amount_micro: LIFETIME + 1 },
          });
          const g = await grantFor(env.owner);
          const out = await runCall(env, p, g);
          expect(out.text).toMatch(/lifetime_exceeded/);
          expectRefusedUnspent(env, g.grant.grant_id, out);
        });

        it("refuser after the decision — A0 tier rise: unchanged, 0 runs, recorded denied", async () => {
          const env = await setup({ store: await makeStore(backend) });
          const g = await grantFor(env.owner);
          const out = await runCall(env, p, g, {
            mutate: () => env.runtime.setSessionSensitivity(SensitivityLevel.Medical),
          });
          expectRefusedUnspent(env, g.grant.grant_id, out);
        });

        it("refuser after the decision — unregister (unknown tool): unchanged, 0 runs, recorded denied", async () => {
          const env = await setup({ store: await makeStore(backend) });
          const g = await grantFor(env.owner);
          const out = await runCall(env, p, g, {
            mutate: () => env.runtime.getToolRegistry().unregister!(TRANSFER.name),
          });
          expectRefusedUnspent(env, g.grant.grant_id, out);
        });

        it("refuser after the decision — risk replace (definition mismatch): unchanged, 0 runs, recorded denied", async () => {
          const env = await setup({ store: await makeStore(backend) });
          const g = await grantFor(env.owner);
          const out = await runCall(env, p, g, { mutate: () => env.swap(TRANSFER_R0) });
          expectRefusedUnspent(env, g.grant.grant_id, out);
        });

        it("refuser after the decision — binding replace (eager swapped to late): unchanged, 0 runs, recorded denied", async () => {
          const env = await setup({ store: await makeStore(backend) });
          const g = await grantFor(env.owner);
          const out = await runCall(env, p, g, { mutate: () => env.swap(TRANSFER_LATE) });
          expectRefusedUnspent(env, g.grant.grant_id, out);
        });
      });
    }
  }
});

// ── A tier rise from every writer, at each registry path's mutation point ──

const TIER_WRITERS: Array<[string, (r: MotebitRuntime) => void]> = [
  ["session", (r) => r.setSessionSensitivity(SensitivityLevel.Medical)],
  [
    "slab openItem with sensitivity",
    (r) =>
      r.slab.openItem({
        id: "f3-open",
        kind: "fetch",
        mode: "shared_gaze",
        sensitivity: SensitivityLevel.Medical,
      }),
  ],
  [
    "slab setItemSensitivity on an open item",
    (r) => {
      r.slab.openItem({ id: "f3-tag", kind: "fetch", mode: "shared_gaze" });
      r.slab.setItemSensitivity("f3-tag", SensitivityLevel.Medical);
    },
  ],
  [
    "content floor",
    (r) =>
      (r as unknown as { raiseContentFloor(t: SensitivityLevel): () => void }).raiseContentFloor(
        SensitivityLevel.Medical,
      ),
  ],
];

describe("F3 5b: a tier rise from any writer after the decision", () => {
  for (const p of PATHS) {
    for (const [writer, raise] of TIER_WRITERS) {
      it(`${p}, ${writer}: refused, nothing consumed, recorded denied`, async () => {
        const env = await setup();
        const g = await grantFor(env.owner);
        const out = await runCall(env, p, g, { mutate: () => raise(env.runtime) });
        expectRefusedUnspent(env, g.grant.grant_id, out);
      });
    }
  }
});

// ── The loop-only refusers (model and presence), at the `calling` yield ──

describe("F3 loop-only refusers at the calling yield", () => {
  it("probe 2: a /model switch to a minimal-tier model spends 0, 0 runs, recorded denied", async () => {
    const env = await setup();
    const g = await grantFor(env.owner);
    const out = await runCall(env, "loop", g, { mutate: () => env.runtime.setModel("llama3.2") });
    expectRefusedUnspent(env, g.grant.grant_id, out);
  });

  it("a presence switch to tending spends 0, 0 runs, recorded denied", async () => {
    const env = await setup();
    const g = await grantFor(env.owner);
    const out = await runCall(env, "loop", g, {
      mutate: () => env.runtime.presence.enterTending("cycle-f3", "orient" as never),
    });
    expectRefusedUnspent(env, g.grant.grant_id, out);
  });
});

// ── executeToolGated: mutations at the verifyGrantForTurn await ─────────

describe("F3 executeToolGated: mutations at the verifyGrantForTurn await", () => {
  const gated = async (env: Env, g: { grant: StandingDelegation; token: DelegationToken }) =>
    env.runtime.executeToolGated(env.script.tool, env.script.args, {
      caller: { principal: "owner" },
      delegation: { token: g.token, grant: g.grant, revocations: [] },
    });

  it("R4→R0 replace during the verify await (capability presented): refused at the definition match, unchanged", async () => {
    const env = await setup();
    const g = await grantFor(env.owner);
    hooks.afterVerify = () => env.swap(TRANSFER_R0);
    const r = await gated(env, g);
    expect(isMoneyAdmissionRefusal(r)).toBe(true);
    expect((r as { reason?: string }).reason).toBe("money_admission_refused:definition_mismatch");
    expectRefusedUnspent(env, g.grant.grant_id, { text: "", outcome: "denied" });
  });

  it("unregister during the verify await: unchanged, 0 runs, recorded denied", async () => {
    const env = await setup();
    const g = await grantFor(env.owner);
    hooks.afterVerify = () => env.runtime.getToolRegistry().unregister!(TRANSFER.name);
    const r = await gated(env, g);
    expect(isMoneyAdmissionRefusal(r)).toBe(true);
    expectRefusedUnspent(env, g.grant.grant_id, { text: "", outcome: "denied" });
  });

  it("late swapped to eager during the verify await: refused, 0 runs, 0 spent (main: ran unmetered)", async () => {
    const env = await setup({ tools: [TRANSFER_LATE, LOCAL, APPROVE] });
    const g = await grantFor(env.owner);
    hooks.afterVerify = () => env.swap(TRANSFER);
    const r = await gated(env, g);
    expect(isMoneyAdmissionRefusal(r)).toBe(true);
    expect((r as { reason?: string }).reason).toBe("money_admission_refused:definition_mismatch");
    expectRefusedUnspent(env, g.grant.grant_id, { text: "", outcome: "denied" });
  });

  it("late, still bound late: 1 run, the registry spends 0 (its seam meters)", async () => {
    const env = await setup({ tools: [TRANSFER_LATE, LOCAL, APPROVE] });
    const g = await grantFor(env.owner);
    const r = await gated(env, g);
    expect(r.ok).toBe(true);
    expect(env.ran[TRANSFER.name]).toBe(1);
    expect(env.store.peek(g.grant.grant_id)).toBeUndefined();
  });

  it("guard-time A0 refusal: a tier rise at the prepare await is refused by the registry hook, unchanged", async () => {
    const env = await setup();
    const g = await grantFor(env.owner);
    const out = await runCall(env, "executeToolGated", g, {
      mutate: () => env.runtime.setSessionSensitivity(SensitivityLevel.Medical),
    });
    expect(out.text).toMatch(/sends data off this device/);
    expect(env.ran[TRANSFER.name]).toBe(0);
    expect(env.store.peek(g.grant.grant_id)).toBeUndefined();
    expectDenied(env.audit, TRANSFER.name);
  });

  it("the early A0 check answers before prepare: at Medical an exhausted call gets the A0 reason, never the meter's", async () => {
    const env = await setup({
      tier: SensitivityLevel.Medical,
      args: { ...ARGS, amount_micro: LIFETIME + 1 },
    });
    const g = await grantFor(env.owner);
    const r = await gated(env, g);
    expect(r.error).toMatch(/sends data off this device/);
    expect(r.error).not.toMatch(/blast-radius meter|lifetime_exceeded/);
    expect(env.ran[TRANSFER.name]).toBe(0);
    expect(env.store.peek(g.grant.grant_id)).toBeUndefined();
    expectDenied(env.audit, TRANSFER.name, /^outbound_refused_while_elevated$/);
  });

  it("foreign caller: the guard-time A0 refusal is content-free, recorded denied, unchanged", async () => {
    const env = await setup();
    const kp = await generateKeypair();
    const g = await grantFor(env.owner, STRANGER_ID, kp);
    const out = await runCall(env, "executeToolGated", g, {
      foreign: { id: STRANGER_ID, kp },
      mutate: () => env.runtime.setSessionSensitivity(SensitivityLevel.Medical),
    });
    expect(out.result).toEqual({ ok: false, error: FOREIGN_REFUSAL_MESSAGE });
    expect(env.ran[TRANSFER.name]).toBe(0);
    expect(env.store.peek(g.grant.grant_id)).toBeUndefined();
    expectDenied(env.audit, TRANSFER.name);
  });

  it("late on the loop, still late: 1 run, the registry spends 0", async () => {
    const env = await setup({ tools: [TRANSFER_LATE, LOCAL, APPROVE] });
    const g = await grantFor(env.owner);
    const out = await runCall(env, "loop", g);
    expect(out.outcome).toBe("completed");
    expect(env.ran[TRANSFER.name]).toBe(1);
    expect(env.store.peek(g.grant.grant_id)).toBeUndefined();
  });

  it("late on the loop swapped to eager at the calling yield: refused, 0 runs, 0 spent", async () => {
    const env = await setup({ tools: [TRANSFER_LATE, LOCAL, APPROVE] });
    const g = await grantFor(env.owner);
    const out = await runCall(env, "loop", g, { mutate: () => env.swap(TRANSFER) });
    expectRefusedUnspent(env, g.grant.grant_id, out);
  });
});

// ── The union trigger and the sticky cache ──────────────────────────────

describe("F3 union trigger", () => {
  it("cached non-money, replaced with R4, no capability: refused by the fresh half (main: ran)", async () => {
    const env = await setup();
    const FLIP: ToolDefinition = { ...LOCAL, name: "zz_flip" };
    env.runtime.getToolRegistry().register(FLIP, async () => {
      env.ran.zz_flip = (env.ran.zz_flip ?? 0) + 1;
      return { ok: true };
    });
    // Classify (and cache) it as non-money.
    const first = await env.runtime.invokeLocalTool(
      FLIP.name,
      {},
      {
        invocationOrigin: "user-tap",
      },
    );
    expect(first.ok).toBe(true);
    env.runtime.getToolRegistry().replace!(
      { ...FLIP, riskHint: { risk: RiskLevel.R4_MONEY } },
      async () => {
        env.ran.zz_flip = (env.ran.zz_flip ?? 0) + 1;
        return { ok: true };
      },
    );
    const r = await env.runtime.executeToolGated(FLIP.name, ARGS, {
      caller: { principal: "owner" },
    });
    expect(isMoneyAdmissionRefusal(r)).toBe(true);
    expect(env.ran.zz_flip).toBe(1);
    expectDenied(env.audit, FLIP.name, /^money_admission_refused:unbound$/);
  });

  it("invokeLocalTool: a cached non-money tool replaced with R4 is refused by the guard, recorded DENIED", async () => {
    const env = await setup();
    const FLIP: ToolDefinition = { ...LOCAL, name: "zz_flip_local" };
    let runs = 0;
    env.runtime.getToolRegistry().register(FLIP, async () => {
      runs++;
      return { ok: true };
    });
    expect((await env.runtime.invokeLocalTool(FLIP.name, {})).ok).toBe(true);
    env.runtime.getToolRegistry().replace!(
      { ...FLIP, riskHint: { risk: RiskLevel.R4_MONEY } },
      async () => {
        runs++;
        return { ok: true };
      },
    );
    const r = await env.runtime.invokeLocalTool(FLIP.name, {});
    expect(isMoneyAdmissionRefusal(r)).toBe(true);
    expect(runs).toBe(1);
    expectDenied(env.audit, FLIP.name, /^money_admission_refused:unbound$/);
    expect(
      env.receipts
        .list()
        .filter((x) => x.tool_name === FLIP.name)
        .map((x) => x.status),
    ).toEqual(["completed", "denied"]);
  });

  it("sticky cache: a name classified as money stays money after an R0 replace (no capability ⇒ refused)", async () => {
    const env = await setup();
    const g = await grantFor(env.owner);
    await runCall(env, "executeToolGated", g); // classifies and caches TRANSFER as money
    env.swap(TRANSFER_R0);
    const r = await env.runtime.getToolRegistry().execute(TRANSFER.name, ARGS);
    expect(isMoneyAdmissionRefusal(r)).toBe(true);
    expect(env.ran[TRANSFER.name]).toBe(1);
  });
});

// ── Capability binding: stale entries, discard, early path ──────────────

describe("F3 capability binding and stale entries", () => {
  it("stale ticket + new turn (f3h7 shape): turn 2 at Medical is refused at the early path with the A0 reason; G2 unchanged", async () => {
    const env = await setup();
    const g1 = await grantFor(env.owner);
    // Turn 1: decided and prepared, then aborted at the calling yield.
    const gen = env.runtime.sendMessageStreaming("pay acme", undefined, {
      delegation: { token: g1.token, grant: g1.grant, revocations: [] },
    });
    for await (const c of gen) {
      if (c.type === "tool_status" && (c as { status?: string }).status === "calling") break;
    }
    expect(env.runtime.heldMoneyDecisions()).toBe(0);
    // Turn 2 at Medical under G2, the same tool + args.
    env.runtime.setSessionSensitivity(SensitivityLevel.Medical);
    const g2 = await grantFor(env.owner);
    const out = await runCall(env, "loop", g2);
    expect(env.ran[TRANSFER.name]).toBe(0);
    expect(env.store.peek(g2.grant.grant_id)).toBeUndefined();
    expect(env.store.peek(g1.grant.grant_id)).toBeUndefined();
    expect(out.outcome).toBe("denied");
    expect(out.text).toMatch(/sends data off this device/);
  });

  it("no turn-end discard: an unexecuted turn-1 entry (abort at calling) is gone once the turn ends", async () => {
    const env = await setup();
    const g = await grantFor(env.owner);
    const gen = env.runtime.sendMessageStreaming("pay acme", undefined, {
      delegation: { token: g.token, grant: g.grant, revocations: [] },
    });
    let sawCalling = false;
    for await (const c of gen) {
      if (c.type === "tool_status" && (c as { status?: string }).status === "calling") {
        sawCalling = true;
        break;
      }
    }
    expect(sawCalling).toBe(true);
    // The ledger's own state: nothing decided survives the turn.
    expect(env.runtime.heldMoneyDecisions()).toBe(0);
    expect(env.ran[TRANSFER.name]).toBe(0);
    expect(env.store.peek(g.grant.grant_id)).toBeUndefined();
  });

  it("a capability minted but not consumed (refused by the A0 hook) presented in turn 2 is refused stale", async () => {
    const env = await setup();
    const reg = env.runtime.getToolRegistry() as unknown as {
      execute(n: string, a: Record<string, unknown>, c?: ToolCall): Promise<ToolResult>;
    };
    const realExecute = reg.execute.bind(reg);
    let captured: MoneyCapability | undefined;
    reg.execute = (n, a, c) => {
      if (n === TRANSFER.name && c?.moneyCapability != null && captured == null) {
        captured = c.moneyCapability;
      }
      return realExecute(n, a, c);
    };
    const g1 = await grantFor(env.owner);
    const out1 = await runCall(env, "loop", g1, {
      mutate: () => env.runtime.setSessionSensitivity(SensitivityLevel.Medical),
    });
    expect(out1.outcome).toBe("denied");
    expect(captured).toBeDefined();
    env.runtime.setSessionSensitivity(SensitivityLevel.None);
    // Turn 2: a loop turn calling a local tool, whose handler presents the
    // captured capability directly to the registry.
    let probe: ToolResult | undefined;
    env.runtime.getToolRegistry().replace!(LOCAL, async () => {
      probe = await realExecute(TRANSFER.name, ARGS, {
        destination: Symbol("t2") as never,
        principal: TurnPrincipal.OWNER,
        moneyCapability: captured!,
      });
      return { ok: true };
    });
    env.script.tool = LOCAL.name;
    env.script.args = {};
    const chunks: StreamChunk[] = [];
    for await (const c of env.runtime.sendMessageStreaming("look")) chunks.push(c);
    expect(probe).toBeDefined();
    expect(isMoneyAdmissionRefusal(probe)).toBe(true);
    expect((probe as { reason?: string }).reason).toBe("money_admission_refused:stale");
    expect(env.ran[TRANSFER.name]).toBe(0);
    expect(env.store.peek(g1.grant.grant_id)).toBeUndefined();
  });

  it("the early path's meter verdict is a real refusal with the A0 reason and principal-correct text", async () => {
    const env = await setup({ tier: SensitivityLevel.Medical });
    const g = await grantFor(env.owner);
    const holder = env.runtime as unknown as {
      meterForLoop(
        p: TurnPrincipal,
      ): (
        grant: unknown,
        tool: string,
        args: Record<string, unknown>,
      ) => Promise<{ allowed: boolean; denial?: string; refusal?: string }>;
    };
    // A produced grant: verify through the runtime's own producer path.
    const { verifyGrantForTurn } = await import("../grant-verifier.js");
    const produced: unknown = await verifyGrantForTurn(g.token, g.grant, [], {
      presenter: { motebitId: OWNER_ID, publicKeyHex: bytesToHex(env.owner.publicKey) },
      delegator: { motebitId: OWNER_ID, publicKeyHex: bytesToHex(env.owner.publicKey) },
    });
    expect(produced).not.toBeNull();
    const owner = await holder.meterForLoop(TurnPrincipal.OWNER)(produced, TRANSFER.name, ARGS);
    expect(owner.allowed).toBe(false);
    expect(owner.denial).toBe("outbound_refused_while_elevated");
    expect(owner.refusal).toMatch(/sends data off this device/);
    const foreign = await holder.meterForLoop(TurnPrincipal.of(true))(
      produced,
      TRANSFER.name,
      ARGS,
    );
    expect(foreign.allowed).toBe(false);
    expect(foreign.denial).toBe("outbound_refused_while_elevated");
    expect(foreign.refusal).toBe(FOREIGN_REFUSAL_MESSAGE);
  });

  it("early-path refusal on a FOREIGN turn carrying a produced grant at Medical: result, status and history are content-free", async () => {
    const env = await setup({ tier: SensitivityLevel.Medical });
    const kp = await generateKeypair();
    const g = await grantFor(env.owner, STRANGER_ID, kp);
    const out = await runCall(env, "loop", g, { foreign: { id: STRANGER_ID, kp } });
    expect(out.outcome).toBe("denied");
    expect(out.text).toBe(FOREIGN_REFUSAL_MESSAGE);
    const json = JSON.stringify(out.chunks);
    expect(json).not.toMatch(TIER_WORDS);
    expect(json).not.toMatch(/blast-radius meter|outbound_refused/);
    // History: what the loop told the model is the same content-free text.
    const history = JSON.stringify(
      (
        env.runtime as unknown as { conversation: { getHistory?: () => unknown } }
      ).conversation.getHistory?.() ?? [],
    );
    expect(history).not.toMatch(TIER_WORDS);
    expect(env.ran[TRANSFER.name]).toBe(0);
    expect(env.store.peek(g.grant.grant_id)).toBeUndefined();
  });
});

// ── Approval resume: human-approved ─────────────────────────────────────

describe("F3 approval resume (human-approved)", () => {
  it("a paused money call, approved: 1 run, writes nothing (a human, not a grant)", async () => {
    const env = await setup();
    const first: StreamChunk[] = [];
    for await (const c of env.runtime.sendMessageStreaming("pay")) first.push(c);
    expect(first.some((c) => c.type === "approval_request")).toBe(true);
    const resumed: StreamChunk[] = [];
    for await (const c of env.runtime.resumeAfterApproval(true)) resumed.push(c);
    expect(env.ran[TRANSFER.name]).toBe(1);
    expect((env.store as InMemoryGrantSpendStore).peek("any")).toBeUndefined();
  });

  it("resume refusal: a paused non-money call whose tool became R4 before resume is refused, recorded DENIED", async () => {
    const env = await setup();
    env.script.tool = APPROVE.name;
    env.script.args = {};
    const first: StreamChunk[] = [];
    for await (const c of env.runtime.sendMessageStreaming("do it")) first.push(c);
    expect(first.some((c) => c.type === "approval_request")).toBe(true);
    env.runtime.getToolRegistry().replace!(
      { ...APPROVE, riskHint: { risk: RiskLevel.R4_MONEY } },
      async () => {
        env.ran[APPROVE.name]!++;
        return { ok: true };
      },
    );
    const resumed: StreamChunk[] = [];
    for await (const c of env.runtime.resumeAfterApproval(true)) resumed.push(c);
    expect(env.ran[APPROVE.name]).toBe(0);
    const done = resumed.find(
      (c) => c.type === "tool_status" && (c as { status?: string }).status === "done",
    ) as { outcome?: string } | undefined;
    expect(done?.outcome).toBe("denied");
    expect(
      env.receipts
        .list()
        .filter((x) => x.tool_name === APPROVE.name)
        .map((x) => x.status),
    ).toEqual(["denied"]);
    expectDenied(env.audit, APPROVE.name, /^money_admission_refused:/);
  });
});

// ── Probe 1 and competing calls ─────────────────────────────────────────

describe("F3 probes and competing calls", () => {
  it("probe 1: r1 (4M) refused by a rise at the prepare await consumes nothing, so r2 (2M) is admitted", async () => {
    const env = await setup({ args: { ...ARGS, amount_micro: 4 * M } });
    const t0 = Date.now();
    const g = await grantFor(env.owner, OWNER_ID, env.owner, t0);
    const r1 = await runCall(env, "executeToolGated", g, {
      mutate: () => env.runtime.setSessionSensitivity(SensitivityLevel.Medical),
    });
    expect(r1.result?.ok).toBe(false);
    expect(env.store.peek(g.grant.grant_id)).toBeUndefined();
    env.runtime.setSessionSensitivity(SensitivityLevel.None);
    env.script.args = { ...ARGS, amount_micro: 2 * M };
    const t2 = await tokenFor(env.owner, g.grant, t0 + 1);
    const r2 = await runCall(env, "executeToolGated", { grant: g.grant, token: t2 });
    expect(r2.result?.ok).toBe(true);
    expect(spent(env.store, g.grant.grant_id)).toBe(2 * M);
    expect(nonceOf(env.store, g.grant.grant_id)).toBe(t0 + 1);
  });

  it("competing calls over the ceiling (two runtimes, one store): exactly the admitted call runs; the loser is a marked refusal, recorded denied", async () => {
    const store = new InMemoryGrantSpendStore();
    const a = await setup({ store, args: { ...ARGS, amount_micro: 3 * M } });
    const b = await setup({ store, args: { ...ARGS, amount_micro: 3 * M } });
    // Both runtimes verify the same owner's grant: share the owner key.
    const t0 = Date.now();
    const gA = await grantFor(a.owner, OWNER_ID, a.owner, t0, "grant-f3-shared");
    // b's runtime has a different identity key; give it its own grant under the same id.
    const gB = await grantFor(b.owner, OWNER_ID, b.owner, t0 + 1, "grant-f3-shared");
    const [ra, rb] = await Promise.all([
      runCall(a, "executeToolGated", gA),
      runCall(b, "executeToolGated", gB),
    ]);
    const runs = a.ran[TRANSFER.name]! + b.ran[TRANSFER.name]!;
    expect(runs).toBe(1);
    expect(spent(store, "grant-f3-shared")).toBe(3 * M);
    const loser = ra.result?.ok === true ? rb : ra;
    const loserEnv = ra.result?.ok === true ? b : a;
    expect(isMoneyAdmissionRefusal(loser.result)).toBe(true);
    expectDenied(loserEnv.audit, TRANSFER.name);
    expect([t0, t0 + 1]).toContain(nonceOf(store, "grant-f3-shared"));
  });
});

// ── Microtask sentinel ──────────────────────────────────────────────────

describe("F3 no await between the commit and the handler", () => {
  for (const p of PATHS) {
    it(`${p}: a microtask queued right before execute is still pending at the handler's first line`, async () => {
      const env = await setup();
      const g = await grantFor(env.owner);
      let flag = false;
      let seenAtHandler: boolean | undefined;
      env.runtime.getToolRegistry().replace!(TRANSFER, async () => {
        seenAtHandler = flag;
        env.ran[TRANSFER.name]!++;
        return { ok: true };
      });
      const target = (
        p === "executeToolGated"
          ? env.runtime.getToolRegistry()
          : (env.runtime as unknown as { scopedToolRegistry: object }).scopedToolRegistry
      ) as { execute(n: string, a: Record<string, unknown>, c?: ToolCall): Promise<ToolResult> };
      const real = target.execute.bind(target);
      target.execute = (n, a, c) => {
        if (n === TRANSFER.name) queueMicrotask(() => (flag = true));
        return real(n, a, c);
      };
      await runCall(env, p, g);
      expect(env.ran[TRANSFER.name]).toBe(1);
      expect(seenAtHandler).toBe(false);
      expect(spent(env.store, g.grant.grant_id)).toBe(ARGS.amount_micro);
    });
  }
});

// ── Two connections on one WAL file ─────────────────────────────────────

describe("F3 two-handle SQLite (two connections, one WAL file)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });
  const twoHandles = (): { a: SqliteGrantSpendStore; b: SqliteGrantSpendStore } => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "motebit-f3-"));
    dirs.push(dir);
    const file = path.join(dir, "motebit.db");
    return {
      a: createMotebitDatabase(file).grantSpendStore,
      b: createMotebitDatabase(file).grantSpendStore,
    };
  };
  const ceiling = { lifetime_limit_micro: LIFETIME };

  it("(i) A prepares, B commits, then A commits: A re-reads fresh state and is refused lifetime_exceeded", async () => {
    const { a, b } = twoHandles();
    const env = await setup({ store: a, args: { ...ARGS, amount_micro: 3 * M } });
    const t0 = Date.now();
    const g = await grantFor(env.owner, OWNER_ID, env.owner, t0);
    const out = await runCall(env, "executeToolGated", g, {
      mutate: () => {
        const d = b.tryConsumeSync({
          grant_id: g.grant.grant_id,
          ceiling,
          action: { amount_micro: 3 * M, counterparty: "other" },
          nonce: t0 - 5,
          now: Date.now(),
        });
        expect(d.allowed).toBe(true);
      },
    });
    expect(isMoneyAdmissionRefusal(out.result)).toBe(true);
    expect((out.result as { reason?: string }).reason).toBe(
      "money_admission_refused:lifetime_exceeded",
    );
    expect(env.ran[TRANSFER.name]).toBe(0);
    expect(spent(a, g.grant.grant_id)).toBe(3 * M);
    expect(nonceOf(a, g.grant.grant_id)).toBe(t0 - 5);
    expectDenied(env.audit, TRANSFER.name);
  });

  for (const p of PATHS) {
    it(`(ii) ${p}: B commits inside A's open commit transaction ⇒ SQLITE_BUSY_SNAPSHOT is a marked refusal, recorded DENIED`, async () => {
      const { a, b } = twoHandles();
      const env = await setup({ store: a, args: { ...ARGS, amount_micro: 1 * M } });
      const t0 = Date.now();
      const g = await grantFor(env.owner, OWNER_ID, env.owner, t0);
      // Inside A's transaction, after A's read, B commits: A's write upgrade
      // finds a stale snapshot.
      const inner = (a as unknown as { driver: { inner: { inTransaction: boolean } } }).driver
        .inner;
      const stmt = (a as unknown as { stmtGet: { get(...x: unknown[]): unknown } }).stmtGet;
      const realGet = stmt.get.bind(stmt);
      let fired = false;
      stmt.get = (...x: unknown[]) => {
        const row = realGet(...x);
        if (!fired && inner.inTransaction) {
          fired = true;
          const d = b.tryConsumeSync({
            grant_id: g.grant.grant_id,
            ceiling,
            action: { amount_micro: 2 * M, counterparty: "other" },
            nonce: t0 + 10,
            now: Date.now(),
          });
          expect(d.allowed).toBe(true);
        }
        return row;
      };
      const out = await runCall(env, p, g);
      expect(fired).toBe(true);
      expect(env.ran[TRANSFER.name]).toBe(0);
      expect(out.outcome).toBe("denied");
      expect(out.text).toMatch(/SQLITE_BUSY_SNAPSHOT/);
      expectDenied(env.audit, TRANSFER.name, /^money_admission_refused:SQLITE_BUSY_SNAPSHOT$/);
      // Exactly the admitted (B's) spend, nonce B's.
      expect(spent(a, g.grant.grant_id)).toBe(2 * M);
      expect(nonceOf(a, g.grant.grant_id)).toBe(t0 + 10);
    });
  }
});

// ── The capability authority, directly: kinds, tickets, binding ─────────

describe("F3 capability authority: kinds, tickets and binding", () => {
  const TURN = Symbol("turn");
  const G = { grant_id: "g-auth", nonce: 7 };
  const scope = { turn: TURN, grant: G };
  const ticket: MoneyTicket = Object.freeze({
    grant_id: "g-auth",
    ceiling: { lifetime_limit_micro: LIFETIME },
    action: { amount_micro: 1 * M, counterparty: "vendor-acme" },
    nonce: 7,
  });
  const make = (store = new InMemoryGrantSpendStore()) => {
    const auth = createMoneyCapabilityAuthority({
      isMoney: (def) => (def.riskHint?.risk ?? 0) >= RiskLevel.R4_MONEY,
      freshRisk: (def) => def.riskHint?.risk ?? 0,
      moneyRisk: RiskLevel.R4_MONEY,
      currentScope: () => scope,
      store,
    });
    return { auth, store };
  };
  const decided = { late: false, risk: RiskLevel.R4_MONEY };

  it("missing ticket (metered capability): refused, nothing written, never human-approved", () => {
    const { auth, store } = make();
    const cap = auth.mintMetered(TRANSFER.name, ARGS, scope, decided, null as never);
    expect(auth.guard.consume(cap, TRANSFER.name, ARGS, TRANSFER)).toEqual({
      admitted: false,
      reason: "missing_ticket",
    });
    expect(store.peek("g-auth")).toBeUndefined();
  });

  it("a valid metered capability commits exactly once (replay is refused single-use)", () => {
    const { auth, store } = make();
    const cap = auth.mintMetered(TRANSFER.name, ARGS, scope, decided, ticket);
    expect(auth.guard.consume(cap, TRANSFER.name, ARGS, TRANSFER)).toEqual({ admitted: true });
    expect(store.peek("g-auth")?.lifetime_spent_micro).toBe(1 * M);
    expect(store.peek("g-auth")?.high_water_nonce).toBe(7);
    expect(auth.guard.consume(cap, TRANSFER.name, ARGS, TRANSFER)).toEqual({
      admitted: false,
      reason: "unbound",
    });
    expect(store.peek("g-auth")?.lifetime_spent_micro).toBe(1 * M);
    expect(store.peek("g-auth")?.high_water_nonce).toBe(7);
  });

  it("ticket substitution: other tool, other args, or a ticket moved to another grant's call ⇒ refused, nothing written", () => {
    const { auth, store } = make();
    const otherTool = auth.mintMetered(TRANSFER.name, ARGS, scope, decided, ticket);
    expect(
      auth.guard.consume(otherTool, "other_tool", ARGS, { ...TRANSFER, name: "other_tool" }),
    ).toEqual({
      admitted: false,
      reason: "unbound",
    });
    const otherArgs = auth.mintMetered(TRANSFER.name, ARGS, scope, decided, ticket);
    expect(
      auth.guard.consume(otherArgs, TRANSFER.name, { ...ARGS, amount_micro: 1 }, TRANSFER),
    ).toEqual({ admitted: false, reason: "unbound" });
    const moved = auth.mintMetered(TRANSFER.name, ARGS, scope, decided, {
      ...ticket,
      grant_id: "g-other",
    });
    expect(auth.guard.consume(moved, TRANSFER.name, ARGS, TRANSFER)).toEqual({
      admitted: false,
      reason: "unbound",
    });
    expect(store.peek("g-auth")).toBeUndefined();
    expect(store.peek("g-other")).toBeUndefined();
  });

  it("unbound: a forged capability, and a human-approved claim with no consumed approval ⇒ refused", () => {
    const { auth, store } = make();
    expect(auth.guard.consume(Object.freeze({}), TRANSFER.name, ARGS, TRANSFER)).toEqual({
      admitted: false,
      reason: "unbound",
    });
    const claim = auth.mintHumanApproved(TRANSFER.name, ARGS, TURN, Object.freeze({}) as never);
    expect(auth.guard.consume(claim, TRANSFER.name, ARGS, TRANSFER)).toEqual({
      admitted: false,
      reason: "unbound",
    });
    expect(store.peek("g-auth")).toBeUndefined();
  });

  it("human-approved with its consumed approval is admitted and writes nothing; the approval is single-use", () => {
    const { auth, store } = make();
    const ledger = new MoneyDecisionLedger();
    ledger.recordPaused(TRANSFER.name, ARGS);
    const approval = ledger.takePaused(TRANSFER.name, ARGS)!;
    expect(approval).not.toBeNull();
    const cap = auth.mintHumanApproved(TRANSFER.name, ARGS, TURN, approval);
    expect(auth.guard.consume(cap, TRANSFER.name, ARGS, TRANSFER)).toEqual({ admitted: true });
    expect(store.peek("g-auth")).toBeUndefined();
    const again = auth.mintHumanApproved(TRANSFER.name, ARGS, TURN, approval);
    expect(auth.guard.consume(again, TRANSFER.name, ARGS, TRANSFER)).toEqual({
      admitted: false,
      reason: "unbound",
    });
  });

  it("an async-only store cannot admit: meter_not_atomic, nothing written", () => {
    const inner = new InMemoryGrantSpendStore();
    const asyncOnly: GrantSpendStore = {
      tryConsume: (i) => inner.tryConsume(i),
      peek: (id) => inner.peek(id),
    };
    const { auth } = make(asyncOnly as InMemoryGrantSpendStore);
    const cap = auth.mintMetered(TRANSFER.name, ARGS, scope, decided, ticket);
    expect(auth.guard.consume(cap, TRANSFER.name, ARGS, TRANSFER)).toEqual({
      admitted: false,
      reason: "meter_not_atomic",
    });
    expect(inner.peek("g-auth")).toBeUndefined();
  });

  it("a storage error outside the SQLITE_BUSY family propagates (never a silent admit)", () => {
    const store = new InMemoryGrantSpendStore();
    store.tryConsumeSync = () => {
      throw Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR" });
    };
    const { auth } = make(store);
    const cap = auth.mintMetered(TRANSFER.name, ARGS, scope, decided, ticket);
    expect(() => auth.guard.consume(cap, TRANSFER.name, ARGS, TRANSFER)).toThrow(/disk I\/O/);
  });
});
