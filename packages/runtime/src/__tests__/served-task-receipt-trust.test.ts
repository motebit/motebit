/**
 * A delegation receipt carried back while SERVING another principal's task
 * (`handleAgentTask`) earns trust only when it verifies under a key this
 * motebit already holds for the delegatee.
 *
 * The defect (contained here): `absorbDelegationReceipts`' last branch — no
 * stored key, no `requireVerifiable` — credited every such receipt as
 * "unverified first contact" with no signature check, so any receipt a task
 * turn carried back raised `agent_trust` (and issued reputation credentials)
 * for an agent this motebit had never verified. No production code stores a
 * key (`recordAgentInteraction` has no caller), so that branch was the common
 * case on the served path.
 *
 * Real runtime and loop, the same shape as `task-receipt-scoping.test.ts`:
 * `worker__motebit_task` stands in for a motebit MCP tool returning the
 * worker's receipt on its result. Signing keys are configured so a credited
 * receipt also issues a reputation credential — the positive controls prove
 * the credential observation is live.
 *
 * Tampers: scripts/tampers/served-task-receipt-trust.ts.
 */
import { describe, it, expect, vi } from "vitest";
import { MotebitRuntime, NullRenderer, createInMemoryStorage } from "../index";
import type { StreamChunk } from "../index";
import type { StreamingProvider } from "@motebit/ai-core";
import type {
  AIResponse,
  AgentTask,
  AgentTrustRecord,
  ContextPack,
  ExecutionReceipt,
  ToolDefinition,
} from "@motebit/sdk";
import { AgentTaskStatus, AgentTrustLevel, EventType, RiskLevel, asMotebitId } from "@motebit/sdk";
import { bytesToHex, generateKeypair, signExecutionReceipt } from "@motebit/encryption";

const OWNER = "served-owner";

/** An unsigned (shape-checked only) worker receipt; long result clears the quality gate. */
function workerReceipt(taskId: string, worker: string): ExecutionReceipt {
  return {
    task_id: taskId,
    motebit_id: worker,
    device_id: "worker-dev",
    submitted_at: Date.now() - 2000,
    completed_at: Date.now(),
    status: "completed",
    result: "R".repeat(400),
    tools_used: [],
    memories_formed: 0,
    prompt_hash: "a".repeat(64),
    result_hash: "b".repeat(64),
    suite: "motebit-jcs-ed25519-b64-v1",
    signature: `sig-${taskId}`,
  } as ExecutionReceipt;
}

/** The same receipt, validly signed by `kp` (embeds `kp.publicKey`). */
async function signedReceipt(
  taskId: string,
  worker: string,
  kp: { privateKey: Uint8Array; publicKey: Uint8Array },
): Promise<ExecutionReceipt> {
  const { signature: _s, public_key: _pk, ...body } = workerReceipt(taskId, worker);
  return (await signExecutionReceipt(body, kp.privateKey, kp.publicKey)) as ExecutionReceipt;
}

function scriptedProvider(): StreamingProvider {
  const gen = (ctx: ContextPack): AIResponse => {
    const history = JSON.stringify(ctx.conversation_history ?? []);
    const firstUser =
      (ctx.conversation_history ?? []).find((m) => m.role === "user")?.content ?? ctx.user_message;
    const want = /CALL:(\w+)/.exec(String(firstUser))?.[1];
    if (want != null && !history.includes(want)) {
      return {
        text: "",
        confidence: 0.8,
        memory_candidates: [],
        state_updates: {},
        tool_calls: [{ id: `c-${want}`, name: want, args: {} }],
      };
    }
    return { text: "done", confidence: 0.8, memory_candidates: [], state_updates: {} };
  };
  return {
    model: "mock-model",
    setModel: vi.fn(),
    generate: vi.fn(async (ctx: ContextPack) => gen(ctx)),
    estimateConfidence: vi.fn(async () => 0.8),
    extractMemoryCandidates: vi.fn(async () => []),
    async *generateStream(ctx: ContextPack) {
      const r = gen(ctx);
      if (r.text) yield { type: "text" as const, text: r.text };
      yield { type: "done" as const, response: r };
    },
  };
}

const tool = (name: string): ToolDefinition => ({
  name,
  mode: "api",
  description: name,
  inputSchema: { type: "object", properties: {} },
  riskHint: { risk: RiskLevel.R0_READ },
});

async function setup() {
  const storage = createInMemoryStorage();
  const ownerKeys = await generateKeypair();
  const runtime = new MotebitRuntime(
    { motebitId: OWNER, tickRateHz: 0, signingKeys: ownerKeys },
    { storage, renderer: new NullRenderer(), ai: scriptedProvider() },
  );
  // Each call returns the NEXT queued receipt; `credited` mirrors
  // `delegate_to_agent`'s `delegation_receipt_trust_credited: true`.
  const queued: Array<{ receipt: ExecutionReceipt; credited?: boolean }> = [];
  runtime.getToolRegistry().register(tool("worker__motebit_task"), async () => {
    const next = queued.shift();
    return {
      ok: true,
      data: "worker done",
      ...(next ? { delegation_receipt: next.receipt } : {}),
      ...(next?.credited === true ? { delegation_receipt_trust_credited: true } : {}),
    };
  });
  const trust = (worker: string) =>
    storage.agentTrustStore!.getAgentTrust(asMotebitId(OWNER), asMotebitId(worker));
  // Every credential `bumpTrustFromReceipt` issues names its subject by
  // did:key (stored key) or did:motebit (no key), so count them all: nothing
  // else in these turns issues a credential.
  const credentials = () => runtime.getIssuedCredentials();
  const trustEventsAbout = async (worker: string) =>
    (await storage.eventStore.query({ motebit_id: asMotebitId(OWNER) })).filter(
      (e) =>
        e.event_type === EventType.TrustLevelChanged && JSON.stringify(e.payload).includes(worker),
    );
  return { runtime, storage, queued, trust, credentials, trustEventsAbout };
}

/** Seed a stored trust record carrying the delegatee's public key. */
async function seedKey(
  storage: ReturnType<typeof createInMemoryStorage>,
  worker: string,
  publicKey: Uint8Array,
): Promise<AgentTrustRecord> {
  const record: AgentTrustRecord = {
    motebit_id: asMotebitId(OWNER),
    remote_motebit_id: asMotebitId(worker),
    trust_level: AgentTrustLevel.FirstContact,
    public_key: bytesToHex(publicKey),
    first_seen_at: Date.now() - 10_000,
    last_seen_at: Date.now() - 10_000,
    interaction_count: 1,
    successful_tasks: 0,
    failed_tasks: 0,
  };
  await storage.agentTrustStore!.setAgentTrust(record);
  return record;
}

/** Serve a customer's task whose turn hires `worker__motebit_task` once. */
async function serveTask(runtime: MotebitRuntime): Promise<ExecutionReceipt> {
  const kp = await generateKeypair();
  const task: AgentTask = {
    task_id: "served-task",
    motebit_id: OWNER,
    prompt: "CALL:worker__motebit_task",
    submitted_at: Date.now(),
    status: AgentTaskStatus.Claimed,
    wall_clock_ms: 30_000,
  };
  let receipt: ExecutionReceipt | null = null;
  for await (const c of runtime.handleAgentTask(task, kp.privateKey, "dev-1") as AsyncGenerator<
    StreamChunk & { receipt?: ExecutionReceipt }
  >) {
    if (c.type === "task_result") receipt = c.receipt ?? null;
  }
  if (receipt == null) throw new Error("no task receipt");
  return receipt;
}

const settle = () => new Promise((r) => setTimeout(r, 20));

describe("served task: a carried receipt with no stored key earns no trust", () => {
  it("a shape-checked receipt for an agent with no stored key credits nothing", async () => {
    const { runtime, queued, trust, credentials, trustEventsAbout } = await setup();
    queued.push({ receipt: workerReceipt("served-unsigned", "worker-unsigned") });
    const receipt = await serveTask(runtime);
    await settle();
    // The hire is still embedded in the task's receipt (provenance untouched).
    expect((receipt.delegation_receipts ?? []).map((d) => d.task_id)).toEqual(["served-unsigned"]);
    expect(await trust("worker-unsigned")).toBeNull();
    expect(credentials()).toHaveLength(0);
    expect(await trustEventsAbout("worker-unsigned")).toHaveLength(0);
  });

  it("a validly self-signed receipt (embedded key) still credits nothing on the served path", async () => {
    const { runtime, queued, trust, credentials, trustEventsAbout } = await setup();
    const kp = await generateKeypair();
    queued.push({ receipt: await signedReceipt("served-selfsigned", "worker-selfsigned", kp) });
    const receipt = await serveTask(runtime);
    await settle();
    expect((receipt.delegation_receipts ?? []).map((d) => d.task_id)).toEqual([
      "served-selfsigned",
    ]);
    expect(await trust("worker-selfsigned")).toBeNull();
    expect(credentials()).toHaveLength(0);
    expect(await trustEventsAbout("worker-selfsigned")).toHaveLength(0);
  });
});

describe("served task: regression guards", () => {
  it("stored key + valid signature is credited", async () => {
    const { runtime, storage, queued, trust, credentials } = await setup();
    const kp = await generateKeypair();
    await seedKey(storage, "worker-keyed", kp.publicKey);
    queued.push({ receipt: await signedReceipt("served-keyed-ok", "worker-keyed", kp) });
    await serveTask(runtime);
    await settle();
    const rec = await trust("worker-keyed");
    expect(rec?.interaction_count).toBe(2);
    expect(rec?.successful_tasks).toBe(1);
    expect(credentials().length).toBeGreaterThan(0);
  });

  it("stored key + bad signature is not credited", async () => {
    const { runtime, storage, queued, trust, credentials } = await setup();
    const stored = await generateKeypair();
    const other = await generateKeypair();
    await seedKey(storage, "worker-forged", stored.publicKey);
    // Signed by a key that is not the stored one.
    queued.push({ receipt: await signedReceipt("served-keyed-bad", "worker-forged", other) });
    await serveTask(runtime);
    await settle();
    const rec = await trust("worker-forged");
    expect(rec?.interaction_count).toBe(1);
    expect(rec?.successful_tasks).toBe(0);
    expect(credentials()).toHaveLength(0);
  });

  it("a receipt already credited where it was made (trustCredited) is skipped", async () => {
    const { runtime, storage, queued, trust } = await setup();
    const kp = await generateKeypair();
    await seedKey(storage, "worker-precredited", kp.publicKey);
    queued.push({
      receipt: await signedReceipt("served-precredited", "worker-precredited", kp),
      credited: true,
    });
    await serveTask(runtime);
    await settle();
    // The tool claimed the credit; absorb must not credit it a second time.
    expect((await trust("worker-precredited"))?.interaction_count).toBe(1);
  });
});

describe("owner-record intake (requireVerifiable) is unchanged", () => {
  it("owner intake credits a receipt that verifies under its embedded key", async () => {
    const { runtime, queued, trust } = await setup();
    const kp = await generateKeypair();
    queued.push({ receipt: await signedReceipt("owner-ok", "worker-owner-ok", kp) });
    await runtime.invokeLocalTool("worker__motebit_task", {});
    await settle();
    expect((await trust("worker-owner-ok"))?.interaction_count ?? 0).toBeGreaterThan(0);
  });

  it("owner intake credits nothing for a shape-checked receipt", async () => {
    const { runtime, queued, trust } = await setup();
    queued.push({ receipt: workerReceipt("owner-unsigned", "worker-owner-unsigned") });
    await runtime.invokeLocalTool("worker__motebit_task", {});
    await settle();
    expect(await trust("worker-owner-unsigned")).toBeNull();
  });
});
