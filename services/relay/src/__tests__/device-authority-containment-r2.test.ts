/**
 * Device-authority containment, increment 1 — the rules the first cold review
 * found unpinned (each is a row in scripts/tampers/device-authority-containment.ts):
 *
 *   - the executor relay's admission of a federated P2P worker reads only an
 *     honoured settlement address (federation-callbacks.ts);
 *   - "key class unset and no operator mark ⇒ refuse", at the priced
 *     submission (tasks.ts) and the ID handlers' check (key-class.ts), the
 *     first on a relay with no master token configured;
 *   - the E-op allowance records only the EXACT listed key;
 *   - pairing provenance compares the row's key to the key pairing carried;
 *   - census Q7 never passes on an empty first-party list.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import type { SyncRelay } from "../index.js";
import {
  generateKeypair,
  bytesToHex,
  signDeviceRegistration,
  deriveSovereignMotebitId,
} from "@motebit/crypto";
import type { KeyPair } from "@motebit/crypto";
import {
  createTestRelay,
  createAgent,
  buildP2pPaymentProof,
  walletOf,
  INSECURE_DEV_POSTURE,
} from "./test-helpers.js";
import { createFederationCallbacks } from "../federation-callbacks.js";
import { TaskQueue } from "../task-queue.js";
import { requireIdentityClass, CALLER_KEY_CLASS } from "../key-class.js";
import { OPERATOR_PRESENTED } from "../auth-events.js";
import {
  holderKeyOf,
  proveSovereignFirstKey,
  recordFirstIdentityKey,
  recordOperatorServiceKey,
} from "../identity-keys.js";
import { measureIdentityAuthority } from "../identity-authority-census.js";
import { startP2pVerifierLoop } from "../p2p-verifier.js";

let relay: SyncRelay | undefined;
afterEach(async () => {
  await relay?.close();
  relay = undefined;
});

const hex = (kp: KeyPair) => bytesToHex(kp.publicKey);
const NOT_DERIVED = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgHkv";

async function registerSelf(r: SyncRelay, mid: string, deviceId: string, kp: KeyPair) {
  const res = await r.app.request("/api/v1/devices/register-self", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      await signDeviceRegistration(
        { motebit_id: mid, device_id: deviceId, public_key: hex(kp), timestamp: Date.now() },
        kp.privateKey,
      ),
    ),
  });
  expect(res.status).toBe(201);
}

function insertDevice(r: SyncRelay, mid: string, deviceId: string, key: string): void {
  r.moteDb.db
    .prepare(
      "INSERT INTO devices (device_id, motebit_id, device_token, public_key, registered_at, device_name) VALUES (?, ?, ?, ?, ?, 'd')",
    )
    .run(deviceId, mid, crypto.randomUUID(), key, Date.now());
}

describe("device-authority containment r2: the executor relay's admission", () => {
  async function admit(byHolder: boolean) {
    relay = await createTestRelay();
    const r = relay;
    const W = await generateKeypair();
    const mid = await deriveSovereignMotebitId(hex(W));
    await registerSelf(r, mid, `w-${crypto.randomUUID()}`, W);
    r.moteDb.db
      .prepare(
        "INSERT INTO agent_registry (motebit_id, public_key, endpoint_url, capabilities, registered_at, last_heartbeat, expires_at, settlement_address, settlement_address_by_holder) VALUES (?, ?, 'https://w.example', '[\"web_search\"]', ?, ?, ?, ?, ?)",
      )
      .run(mid, hex(W), Date.now(), Date.now(), Date.now() + 1e9, NOT_DERIVED, byHolder ? 1 : 0);
    const queue = new TaskQueue(r.moteDb.db);
    const cb = createFederationCallbacks({
      moteDb: r.moteDb,
      identityManager: { listDevices: async () => [] } as never,
      relayIdentity: r.relayIdentity as never,
      connections: r.connections,
      taskQueue: queue as never,
      issueCredentials: false,
      maxTaskQueueSize: 100,
      maxTasksPerSubmitter: 100,
      taskTtlMs: 600_000,
    });
    const taskId = crypto.randomUUID();
    const result = cb.onTaskForwarded({
      taskId,
      originRelay: "origin",
      targetAgent: mid,
      payload: { prompt: "p", submitted_by: "buyer" },
      paymentProof: {
        ...buildP2pPaymentProof(r, { unitCostMicro: 902_500, workerAddress: walletOf(hex(W)) }),
        b_fee_to_address: "SomeExecutorRe1ayTreasury111111111111111111",
        b_fee_amount_micro: 47_500,
      },
    } as never);
    return { entry: queue.get(taskId), result, derived: walletOf(hex(W)) };
  }

  it("a device-written settlement_address is not admitted as the worker's; the honest proof to derive(holder) is", async () => {
    const { entry, result } = await admit(false);
    expect((result as { status?: string }).status).not.toBe("rejected");
    expect(entry).toBeDefined();
    expect(entry!.p2p_admission?.worker_leg).toBe("local");
    expect(entry!.p2p_admission?.worker_address).not.toBe(NOT_DERIVED);
  });

  it("a holder-written settlement_address is admitted as the worker's", async () => {
    const { entry } = await admit(true);
    expect(entry!.p2p_admission?.worker_address).toBe(NOT_DERIVED);
  });
});

describe("device-authority containment r2: an unset key class without the operator mark is refused", () => {
  it("a priced submission on a relay with no master token configured is refused before any task", async () => {
    relay = await createTestRelay({
      enableDeviceAuth: false,
      apiToken: "",
      authPosture: INSECURE_DEV_POSTURE,
    });
    const r = relay;
    const W = await generateKeypair();
    const worker = (await createAgent(r, hex(W))).motebitId;
    r.moteDb.db
      .prepare(
        `INSERT INTO relay_service_listings (listing_id, motebit_id, capabilities, pricing, description, updated_at) VALUES (?, ?, ?, ?, 'priced', ?)`,
      )
      .run(
        crypto.randomUUID(),
        worker,
        JSON.stringify(["web_search"]),
        JSON.stringify([
          { capability: "web_search", unit_cost: 0.5, currency: "USD", per: "task" },
        ]),
        Date.now(),
      );
    const prompt = `unset class ${crypto.randomUUID()}`;
    const res = await r.app.request(`/agent/${worker}/task`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({ prompt }),
    });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { code: string }).code).toMatch(
      /^(identity_key_required|no_identity_key_on_file)$/,
    );
    const n = r.moteDb.db
      .prepare("SELECT COUNT(*) AS n FROM relay_task_queue WHERE prompt = ?")
      .get(prompt) as { n: number };
    expect(n.n).toBe(0);
  });

  it("the ID handlers' check refuses an unset class with no operator mark, and passes only the operator or the identity class", () => {
    const ctx = (vals: Record<string, unknown>) => ({
      get: (k: never) => vals[k as unknown as string],
      req: { method: "POST", path: "/x", header: () => undefined },
    });
    const KC = CALLER_KEY_CLASS as unknown as string;
    const OP = OPERATOR_PRESENTED as unknown as string;
    expect(() => requireIdentityClass(ctx({}), undefined, true)).toThrow(/identity_key_required/);
    expect(() => requireIdentityClass(ctx({}), undefined, false)).toThrow(
      /no_identity_key_on_file/,
    );
    expect(() => requireIdentityClass(ctx({ [KC]: "device" }), undefined, true)).toThrow();
    expect(() =>
      requireIdentityClass(ctx({ [KC]: "device", [OP]: true }), undefined, true),
    ).toThrow();
    expect(() => requireIdentityClass(ctx({ [OP]: true }), undefined, true)).not.toThrow();
    expect(() => requireIdentityClass(ctx({ [KC]: "identity" }), undefined, true)).not.toThrow();
  });
});

describe("device-authority containment r2: the E-op allowance and pairing provenance", () => {
  it("the E-op allowance records only the exact listed key — a registration naming another key M is refused", async () => {
    relay = await createTestRelay();
    const db = relay.moteDb.db;
    const L = await generateKeypair();
    const M = await generateKeypair();
    insertDevice(relay, "legacy-m", "legacy-m-d0", hex(L));
    expect(
      recordOperatorServiceKey(db, {
        motebitId: "legacy-m",
        publicKey: hex(M),
        now: Date.now(),
        firstPartyKey: hex(L),
      }),
    ).toBe(false);
    expect(holderKeyOf(db, "legacy-m")).toBeNull();
  });

  it("pairing provenance requires the row's key to be the key the pairing carried — a rewritten paired row blocks E-sov", async () => {
    relay = await createTestRelay();
    const db = relay.moteDb.db;
    const K = await generateKeypair();
    const claimed = await generateKeypair();
    const rewritten = await generateKeypair();
    const mid = await deriveSovereignMotebitId(hex(K));
    insertDevice(relay, mid, "dev-k", hex(K));
    // The pairing approved device `dev-d` carrying `claimed`; the row now holds another key.
    insertDevice(relay, mid, "dev-d", hex(rewritten));
    db.prepare(
      "INSERT INTO pairing_sessions (pairing_id, motebit_id, initiator_device_id, pairing_code, status, created_at, expires_at, claiming_public_key, approved_device_id) VALUES (?, ?, 'dev-k', ?, 'approved', 0, 0, ?, 'dev-d')",
    ).run(crypto.randomUUID(), mid, crypto.randomUUID().slice(0, 6), hex(claimed));
    const proof = (await proveSovereignFirstKey(mid, hex(K)))!;
    expect(recordFirstIdentityKey(db, proof, { source: "register-self", now: Date.now() })).toBe(
      false,
    );
    expect(holderKeyOf(db, mid)).toBeNull();
  });
});

describe("device-authority containment r2: census Q7", () => {
  it("an unset first-party list fails the gate — it never passes vacuously", async () => {
    relay = await createTestRelay();
    const q7 = (await measureIdentityAuthority(relay.moteDb.db)).q7_holderless_authority;
    expect(q7.first_party_list_configured).toBe(false);
    expect(q7.pass).toBe(false);
    expect(q7.failure).toBe("first-party list not configured");
  });

  it("a configured list whose ids all hold a key passes", async () => {
    relay = await createTestRelay();
    const K = await generateKeypair();
    const a = await createAgent(relay, hex(K));
    const q7 = (await measureIdentityAuthority(relay.moteDb.db, { firstPartyIds: [a.motebitId] }))
      .q7_holderless_authority;
    expect(q7.first_party_list_configured).toBe(true);
    expect(q7.pass).toBe(true);
    expect(q7.failure).toBeNull();
  });
});

describe("device-authority containment r2: the p2p verifier's registry fallback", () => {
  async function verifyPaymentTo(byHolder: boolean): Promise<string> {
    relay = await createTestRelay();
    const r = relay;
    const W = await generateKeypair();
    const mid = await deriveSovereignMotebitId(hex(W));
    await registerSelf(r, mid, `w-${crypto.randomUUID()}`, W);
    r.moteDb.db
      .prepare(
        "INSERT INTO agent_registry (motebit_id, public_key, endpoint_url, capabilities, registered_at, last_heartbeat, expires_at, settlement_address, settlement_address_by_holder) VALUES (?, ?, 'https://w.example', '[\"web_search\"]', ?, ?, ?, ?, ?)",
      )
      .run(mid, hex(W), Date.now(), Date.now(), Date.now() + 1e9, NOT_DERIVED, byHolder ? 1 : 0);
    // A settlement row whose admission recorded NO worker address (the
    // executor's admission of a device-written address, or a legacy row):
    // the verifier falls back to the registry.
    r.moteDb.db
      .prepare(
        `INSERT INTO relay_settlements (settlement_id, allocation_id, task_id, motebit_id, receipt_hash, amount_settled, platform_fee, platform_fee_rate, status, settled_at, settlement_mode, p2p_tx_hash, payment_verification_status, delegator_id, p2p_worker_leg, p2p_worker_address)
         VALUES ('stl', 'alloc', ?, ?, '', 902500, 0, 0, 'completed', ?, 'p2p', 'TXHASH', 'pending', 'buyer', 'local', NULL)`,
      )
      .run(crypto.randomUUID(), mid, Date.now());
    const adapter = {
      ownAddress: "s",
      getUsdcBalance: vi.fn(),
      getUsdcBalanceOf: vi.fn(),
      getSolBalance: vi.fn(),
      sendUsdc: vi.fn(),
      sendUsdcBatch: vi.fn(),
      isReachable: vi.fn().mockResolvedValue(true),
      getTransaction: vi.fn().mockResolvedValue({
        status: "confirmed",
        from: "buyer",
        transfers: [{ to: NOT_DERIVED, amountMicro: 902_500n }],
        slot: 1,
        asset: "USDC",
      }),
    };
    const h = startP2pVerifierLoop(r.moteDb.db, {
      rpcUrl: "http://stub",
      relayTreasuryAddress: "TreasuryUnused1111111111111111111111111111",
      intervalMs: 20,
      maxPerCycle: 10,
      adapter: adapter as never,
    });
    await new Promise((res) => setTimeout(res, 150));
    clearInterval(h);
    return (
      r.moteDb.db
        .prepare(
          "SELECT payment_verification_status AS s FROM relay_settlements WHERE settlement_id = 'stl'",
        )
        .get() as { s: string }
    ).s;
  }

  it("a payment to a device-written registry address is never marked as paying the worker", async () => {
    expect(await verifyPaymentTo(false)).not.toBe("verified");
  });

  it("a payment to a holder-written registry address verifies", async () => {
    expect(await verifyPaymentTo(true)).toBe("verified");
  });
});

describe("device-authority containment r2: pairing provenance by the transferred key", () => {
  it("a paired row holding the key the transfer named (not the claiming key) has provenance — E-sov records K", async () => {
    relay = await createTestRelay();
    const db = relay.moteDb.db;
    const K = await generateKeypair();
    const claimed = await generateKeypair();
    const transferred = await generateKeypair();
    const mid = await deriveSovereignMotebitId(hex(K));
    insertDevice(relay, mid, "dev-k", hex(K));
    insertDevice(relay, mid, "dev-t", hex(transferred));
    db.prepare(
      "INSERT INTO pairing_sessions (pairing_id, motebit_id, initiator_device_id, pairing_code, status, created_at, expires_at, claiming_public_key, approved_device_id, key_transfer_payload) VALUES (?, ?, 'dev-k', ?, 'approved', 0, 0, ?, 'dev-t', ?)",
    ).run(
      crypto.randomUUID(),
      mid,
      crypto.randomUUID().slice(0, 6),
      hex(claimed),
      JSON.stringify({ identity_pubkey_check: hex(transferred) }),
    );
    const proof = (await proveSovereignFirstKey(mid, hex(K)))!;
    expect(recordFirstIdentityKey(db, proof, { source: "register-self", now: Date.now() })).toBe(
      true,
    );
    expect(holderKeyOf(db, mid)).toBe(hex(K));
  });
});

describe("device-authority containment r2: pairing provenance refuses a transfer naming another key", () => {
  it("a paired row whose key is neither the claiming key nor the key the transfer named has no provenance — E-sov does not record K", async () => {
    relay = await createTestRelay();
    const db = relay.moteDb.db;
    const K = await generateKeypair();
    const claimed = await generateKeypair();
    const transferred = await generateKeypair();
    const rowKey = await generateKeypair();
    const mid = await deriveSovereignMotebitId(hex(K));
    insertDevice(relay, mid, "dev-k", hex(K));
    insertDevice(relay, mid, "dev-x", hex(rowKey));
    db.prepare(
      "INSERT INTO pairing_sessions (pairing_id, motebit_id, initiator_device_id, pairing_code, status, created_at, expires_at, claiming_public_key, approved_device_id, key_transfer_payload) VALUES (?, ?, 'dev-k', ?, 'approved', 0, 0, ?, 'dev-x', ?)",
    ).run(
      crypto.randomUUID(),
      mid,
      crypto.randomUUID().slice(0, 6),
      hex(claimed),
      JSON.stringify({ identity_pubkey_check: hex(transferred) }),
    );
    const proof = (await proveSovereignFirstKey(mid, hex(K)))!;
    expect(recordFirstIdentityKey(db, proof, { source: "register-self", now: Date.now() })).toBe(
      false,
    );
    expect(holderKeyOf(db, mid)).toBeNull();
  });
});

describe("device-authority containment r2: registry discovery serves only an honoured settlement address", () => {
  it("GET /api/v1/agents/discover serves a device-written settlement_address as null, and a holder-written one as is", async () => {
    relay = await createTestRelay();
    const r = relay;
    const W = await generateKeypair();
    const mid = await deriveSovereignMotebitId(hex(W));
    await registerSelf(r, mid, `w-${crypto.randomUUID()}`, W);
    r.moteDb.db
      .prepare(
        "INSERT INTO agent_registry (motebit_id, public_key, endpoint_url, capabilities, registered_at, last_heartbeat, expires_at, settlement_address, settlement_address_by_holder) VALUES (?, ?, 'https://w.example', '[\"web_search\"]', ?, ?, ?, ?, 0)",
      )
      .run(mid, hex(W), Date.now(), Date.now(), Date.now() + 1e9, NOT_DERIVED);
    const served = async () => {
      const res = await r.app.request(`/api/v1/agents/discover?motebit_id=${mid}`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        agents: Array<{ motebit_id: string; settlement_address: string | null }>;
      };
      return body.agents.find((a) => a.motebit_id === mid)?.settlement_address;
    };
    expect(await served()).toBeNull();
    r.moteDb.db
      .prepare("UPDATE agent_registry SET settlement_address_by_holder = 1 WHERE motebit_id = ?")
      .run(mid);
    expect(await served()).toBe(NOT_DERIVED);
  });
});
