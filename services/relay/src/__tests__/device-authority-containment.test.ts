/**
 * Device-authority containment, increment 1 (design
 * device-authority-containment-2026-11-30 rev 4.2; founder decision: H1 (i),
 * M3 suspend, narrow relaxation).
 *
 * The defect (probed on main): `verifySignedTokenForDevice` checked a token
 * against the device row its `did` names and never asked what CLASS of key
 * verified it. A token signed by a paired device's own key withdrew the
 * identity's balance to an attacker address, wrote its listing `pay_to`, its
 * register `settlement_address` and guardian.
 *
 * The rule (key-class.ts): the ID routes accept only a token verified under
 * the identity's HOLDER key (case-folded); a holder-less identity is refused
 * `no_identity_key_on_file`; DEV routes are unchanged. Destinations a device
 * may have written are not paid (settlement-destination.ts).
 *
 * Every test here was red on main or pins a rule a tamper in
 * scripts/tampers/device-authority-containment.ts removes.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { SyncRelay } from "../index.js";
import {
  generateKeypair,
  bytesToHex,
  signDeviceRegistration,
  mintAudienceToken,
  canonicalJson,
  ed25519Sign,
  deriveSovereignMotebitId,
} from "@motebit/crypto";
import type { KeyPair } from "@motebit/crypto";
import { RELAY_ROUTE_AUDIENCES, type TokenAudience } from "@motebit/protocol";
import {
  createTestRelay,
  createAgent,
  seedBalance,
  walletOf,
  buildP2pPaymentProof,
  JSON_AUTH,
  AUTH_HEADER,
} from "./test-helpers.js";
import {
  AUDIENCE_KEY_CLASS,
  ROUTE_KEY_CLASS,
  rowKeyClass,
  requiredKeyClass,
  resolveRelayRoute,
} from "../key-class.js";
import { Hono } from "hono";
import { verifySignedTokenForDevice, parseTokenPayloadUnsafe } from "../auth.js";
import { registerAgentAuthMiddleware } from "../agents.js";
import { payerCandidates } from "../p2p-payer.js";
import { getAccountBalance, toMicro } from "../accounts.js";
import { startSweepLoop } from "../sweep.js";
import {
  holderKeyOf,
  recordFirstIdentityKey,
  recordOperatorServiceKey,
  proveSovereignFirstKey,
} from "../identity-keys.js";
import { measureIdentityAuthority } from "../identity-authority-census.js";
import type { IdentityManager } from "@motebit/core-identity";

let relay: SyncRelay;
const JSON_HEADERS = { "Content-Type": "application/json" };
const hex = (kp: KeyPair) => bytesToHex(kp.publicKey);
const REFUSALS = new Set(["identity_key_required", "no_identity_key_on_file"]);
const NOT_DERIVED = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgHkv";

beforeEach(async () => {
  relay = await createTestRelay({ pairingSuspended: false }); // pairing fixture: opts out of the seed-transfer suspension
});
afterEach(async () => {
  await relay.close();
});

// ── Doors ──

async function registerSelf(mid: string, deviceId: string, kp: KeyPair): Promise<number> {
  const body = await signDeviceRegistration(
    { motebit_id: mid, device_id: deviceId, public_key: hex(kp), timestamp: Date.now() },
    kp.privateKey,
  );
  const res = await relay.app.request("/api/v1/devices/register-self", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  });
  return res.status;
}

async function bearer(
  mid: string,
  deviceId: string,
  kp: KeyPair,
  aud: TokenAudience,
): Promise<string> {
  const { token } = await mintAudienceToken({ mid, did: deviceId, aud }, kp.privateKey);
  return `Bearer ${token}`;
}

/** Pair a device that keeps its OWN key (no transfer), approved by the holder. */
async function pairDevice(mid: string, ownerDevice: string, owner: KeyPair, kd: KeyPair) {
  const auth = await bearer(mid, ownerDevice, owner, "device:auth");
  const init = await relay.app.request("/pairing/initiate", {
    method: "POST",
    headers: { Authorization: auth },
  });
  expect(init.ok).toBe(true);
  const { pairing_id, pairing_code } = (await init.json()) as {
    pairing_id: string;
    pairing_code: string;
  };
  const claim = await relay.app.request("/pairing/claim", {
    method: "POST",
    headers: JSON_HEADERS,
    body: JSON.stringify({ pairing_code, device_name: "Paired", public_key: hex(kd) }),
  });
  expect(claim.ok).toBe(true);
  const approve = await relay.app.request(`/pairing/${pairing_id}/approve`, {
    method: "POST",
    headers: { Authorization: auth },
  });
  expect(approve.status).toBe(200);
  return ((await approve.json()) as { device_id: string }).device_id;
}

interface Sovereign {
  mid: string;
  K: KeyPair;
  kDevice: string;
  D: KeyPair;
  dDevice: string;
}

/** A sovereign identity: holder K (register-self, E-sov) plus a paired device D on its OWN key. */
async function sovereignWithPairedDevice(): Promise<Sovereign> {
  const K = await generateKeypair();
  const D = await generateKeypair();
  const mid = await deriveSovereignMotebitId(hex(K));
  const kDevice = `dev-k-${crypto.randomUUID()}`;
  expect(await registerSelf(mid, kDevice, K)).toBe(201);
  expect(holderKeyOf(relay.moteDb.db, mid)).toBe(hex(K));
  const dDevice = await pairDevice(mid, kDevice, K, D);
  return { mid, K, kDevice, D, dDevice };
}

async function call(
  method: string,
  path: string,
  auth: string,
  body: unknown = {},
  extra: Record<string, string> = {},
): Promise<{ status: number; code: string | undefined }> {
  const res = await relay.app.request(path, {
    method,
    headers: {
      Authorization: auth,
      ...(method === "GET" ? {} : JSON_HEADERS),
      "Idempotency-Key": crypto.randomUUID(),
      ...extra,
    },
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  });
  let code: string | undefined;
  try {
    code = ((await res.json()) as { code?: string }).code;
  } catch {
    code = undefined;
  }
  return { status: res.status, code };
}

function fill(path: string, mid: string): string {
  return path
    .replace(":motebitId", mid)
    .replace(":targetId", mid)
    .replace(":pairingId", "p-none")
    .replace(":approvalId", "a-none")
    .replace(":taskId", "t-none")
    .replace(":proposalId", "pr-none");
}

async function guardianFields(mid: string, g: KeyPair): Promise<Record<string, string>> {
  return {
    guardian_public_key: hex(g),
    guardian_attestation: bytesToHex(
      await ed25519Sign(
        new TextEncoder().encode(
          canonicalJson({
            action: "guardian_attestation",
            guardian_public_key: hex(g),
            motebit_id: mid,
          }),
        ),
        g.privateKey,
      ),
    ),
  };
}

function registryRow(mid: string) {
  return relay.moteDb.db
    .prepare(
      "SELECT settlement_address, settlement_modes, sweep_threshold, guardian_public_key, settlement_address_by_holder FROM agent_registry WHERE motebit_id = ?",
    )
    .get(mid) as {
    settlement_address: string | null;
    settlement_modes: string | null;
    sweep_threshold: number | null;
    guardian_public_key: string | null;
    settlement_address_by_holder: number;
  };
}

const ID_ROWS = RELAY_ROUTE_AUDIENCES.filter((r) => rowKeyClass(r) === "ID");
const DEV_ROWS = RELAY_ROUTE_AUDIENCES.filter(
  (r) => rowKeyClass(r) !== "ID" && !r.path.startsWith("/ws/"),
);

// ── The headline ──

describe("device-authority containment: the money exit", () => {
  it("a device-row token's withdraw goes from 200 with the balance debited to refused", async () => {
    const s = await sovereignWithPairedDevice();
    seedBalance(relay, s.mid, 5);
    const before = getAccountBalance(relay.moteDb.db, s.mid)!.balance;
    expect(before).toBe(5_000_000);
    const r = await call(
      "POST",
      `/api/v1/agents/${s.mid}/withdraw`,
      await bearer(s.mid, s.dDevice, s.D, "account:withdraw"),
      { amount: 5, destination: "AttackerAddr11111111111111111111111111111111" },
    );
    expect(r.status).toBe(403);
    expect(r.code).toBe("identity_key_required");
    expect(getAccountBalance(relay.moteDb.db, s.mid)!.balance).toBe(5_000_000);
  });
});

// ── The route table ──

describe("device-authority containment: the route table", () => {
  it("classes exactly the §1 routes as ID, SIG and DEV", () => {
    const A = "/api/v1/agents/:motebitId";
    const expectedId = [
      `POST ${A}/withdraw`,
      `POST ${A}/checkout`,
      "POST /api/v1/subscriptions/:motebitId/cancel",
      "POST /api/v1/subscriptions/:motebitId/resubscribe",
      `PATCH ${A}/sweep-config`,
      `POST ${A}/listing`,
      `POST ${A}/revoke`,
      `POST ${A}/revoke-credential`,
      `POST ${A}/migrate/depart`,
      "DELETE /api/v1/agents/deregister",
      `POST ${A}/revoke-listing`,
      `POST ${A}/restore-listing`,
      "POST /pairing/:pairingId/approve",
    ].sort();
    expect(ID_ROWS.map((r) => `${r.method} ${r.path}`).sort()).toEqual(expectedId);
    const expectedSig = [
      `POST ${A}/rotate-key`,
      `POST ${A}/command`,
      `POST ${A}/bond`,
      `POST ${A}/migrate`,
      `POST ${A}/approvals/:approvalId/vote`,
      `POST ${A}/roster`,
    ].sort();
    expect(
      RELAY_ROUTE_AUDIENCES.filter((r) => rowKeyClass(r) === "SIG")
        .map((r) => `${r.method} ${r.path}`)
        .sort(),
    ).toEqual(expectedSig);
    // proxy-token stays DEV until increment 2; task:submit is DEV at the
    // door (the priced check is in the handler).
    expect(AUDIENCE_KEY_CLASS["proxy:token"]).toBe("DEV");
    expect(AUDIENCE_KEY_CLASS["task:submit"]).toBe("DEV");
    for (const aud of [
      "task:dispatch",
      "browser-sandbox",
      "mcp:call",
      "runtime:attach",
      "pair",
      "account:deposit",
    ] as const) {
      expect(AUDIENCE_KEY_CLASS[aud]).toBe("not_relay");
    }
  });

  it("conformance: every RELAY_ROUTE_AUDIENCES row is classified, no row is not_relay, every sub-table key names a row", () => {
    const keys = new Set(RELAY_ROUTE_AUDIENCES.map((r) => `${r.method} ${r.path}`));
    for (const k of Object.keys(ROUTE_KEY_CLASS)) expect(keys.has(k), k).toBe(true);
    for (const r of RELAY_ROUTE_AUDIENCES) {
      expect(["ID", "SIG", "DEV"], `${r.method} ${r.path}`).toContain(rowKeyClass(r));
    }
  });

  it("an unresolved (method, path) demands the identity key", async () => {
    expect(requiredKeyClass("POST", "/api/v1/agents/x/graph")).toBe("identity");
    expect(resolveRelayRoute("POST", "/api/v1/agents/x/graph")).toBeUndefined();
    // On the deployed relay the /api/v1 master-token catch-all refuses an
    // unregistered path first; the agents middleware must fail closed on its
    // own, so it is mounted alone in front of a route the table lacks.
    const s = await sovereignWithPairedDevice();
    const db = relay.moteDb.db;
    const bare = new Hono();
    bare.onError((err, c) =>
      c.json(
        { code: (err as { code?: string }).code },
        ((err as { statusCode?: number; status?: number }).statusCode ??
          (err as { status?: number }).status ??
          500) as 403,
      ),
    );
    registerAgentAuthMiddleware({
      app: bare,
      apiToken: "unused-master",
      identityManager: {
        loadDeviceById: async (did: string, mid: string) =>
          (db
            .prepare("SELECT public_key FROM devices WHERE device_id = ? AND motebit_id = ?")
            .get(did, mid) as { public_key: string } | undefined) ?? null,
      } as unknown as IdentityManager,
      parseTokenPayloadUnsafe,
      verifySignedTokenForDevice: (t, m, im, aud, cls, bl, rev, lookup, onReject, onVerified) =>
        verifySignedTokenForDevice(t, m, im, aud, cls, bl, rev, lookup, onReject, onVerified, (x) =>
          holderKeyOf(db, x),
        ),
      isTokenBlacklisted: () => false,
      isAgentRevoked: () => false,
    });
    bare.post("/api/v1/agents/:motebitId/graph", (c) => c.json({ reached: true }));
    const post = async (auth: string) => {
      const res = await bare.request(`/api/v1/agents/${s.mid}/graph`, {
        method: "POST",
        headers: { Authorization: auth },
      });
      return {
        status: res.status,
        body: (await res.json()) as { code?: string; reached?: boolean },
      };
    };
    const d = await post(await bearer(s.mid, s.dDevice, s.D, "admin:query"));
    expect(d.status).toBe(403);
    expect(d.body.code).toBe("identity_key_required");
    const k = await post(await bearer(s.mid, s.kDevice, s.K, "admin:query"));
    expect(k.body.reached).toBe(true);
  });

  it("a device-row token is refused on every ID route", async () => {
    const s = await sovereignWithPairedDevice();
    for (const row of ID_ROWS) {
      const r = await call(
        row.method,
        fill(row.path, s.mid),
        await bearer(s.mid, s.dDevice, s.D, row.audience),
      );
      expect(`${row.method} ${row.path} → ${r.status} ${r.code}`).toBe(
        `${row.method} ${row.path} → 403 identity_key_required`,
      );
    }
  });

  it("the identity key passes every ID route", async () => {
    for (const row of ID_ROWS) {
      // A fresh identity per route: revoke and depart end it.
      const s = await sovereignWithPairedDevice();
      const r = await call(
        row.method,
        fill(row.path, s.mid),
        await bearer(s.mid, s.kDevice, s.K, row.audience),
      );
      expect(REFUSALS.has(r.code ?? ""), `${row.method} ${row.path} → ${r.code}`).toBe(false);
    }
  });

  it("a device-row token passes every DEV and SIG route", async () => {
    const s = await sovereignWithPairedDevice();
    for (const row of DEV_ROWS) {
      const r = await call(
        row.method,
        fill(row.path, s.mid),
        await bearer(s.mid, s.dDevice, s.D, row.audience),
      );
      expect(REFUSALS.has(r.code ?? ""), `${row.method} ${row.path} → ${r.code}`).toBe(false);
    }
  });

  it("no holder: every ID route answers no_identity_key_on_file", async () => {
    const D = await generateKeypair();
    const a = await createAgent(relay, hex(D), { holder: false });
    expect(holderKeyOf(relay.moteDb.db, a.motebitId)).toBeNull();
    for (const row of ID_ROWS) {
      const r = await call(
        row.method,
        fill(row.path, a.motebitId),
        await bearer(a.motebitId, a.deviceId, D, row.audience),
      );
      expect(`${row.method} ${row.path} → ${r.status} ${r.code}`).toBe(
        `${row.method} ${row.path} → 403 no_identity_key_on_file`,
      );
    }
  });

  it("refusals are recorded in the auth-event log", async () => {
    const s = await sovereignWithPairedDevice();
    await call(
      "POST",
      `/api/v1/agents/${s.mid}/withdraw`,
      await bearer(s.mid, s.dDevice, s.D, "account:withdraw"),
      { amount: 1 },
    );
    const n = relay.moteDb.db
      .prepare(
        "SELECT COUNT(*) AS n FROM relay_auth_events WHERE reason = 'identity_key_required' AND motebit_id = ?",
      )
      .get(s.mid) as { n: number };
    expect(n.n).toBeGreaterThan(0);
  });
});

// ── Case-folding and the registry fallback ──

describe("device-authority containment: the holder comparison", () => {
  it("an uppercase-spelled holder still matches its own lowercased token key", async () => {
    const s = await sovereignWithPairedDevice();
    relay.moteDb.db
      .prepare("UPDATE identity_keys SET public_key = upper(public_key) WHERE motebit_id = ?")
      .run(s.mid);
    const r = await call(
      "PATCH",
      `/api/v1/agents/${s.mid}/sweep-config`,
      await bearer(s.mid, s.kDevice, s.K, "admin:query"),
      { sweep_threshold: 1 },
    );
    // sweep-config 404s without a registry row; the class check came first.
    expect(REFUSALS.has(r.code ?? "")).toBe(false);
  });

  it("a registry-fallback token is identity-class only when the registry key equals the holder", async () => {
    const K = await generateKeypair();
    const R = await generateKeypair();
    const mid = "svc-fallback";
    const noDevice = { loadDeviceById: async () => null } as unknown as IdentityManager;
    const mint = async (kp: KeyPair) =>
      (await mintAudienceToken({ mid, did: "svc", aud: "account:withdraw" }, kp.privateKey)).token;
    const reasons: string[] = [];
    const asR = await verifySignedTokenForDevice(
      await mint(R),
      mid,
      noDevice,
      "account:withdraw",
      "identity",
      undefined,
      undefined,
      () => hex(R),
      (r) => reasons.push(r),
      undefined,
      () => hex(K),
    );
    expect(asR).toBe(false);
    expect(reasons).toEqual(["identity_key_required"]);
    const asK = await verifySignedTokenForDevice(
      await mint(K),
      mid,
      noDevice,
      "account:withdraw",
      "identity",
      undefined,
      undefined,
      () => hex(K),
      undefined,
      undefined,
      () => hex(K).toUpperCase(),
    );
    expect(asK).toBe(true);
  });
});

// ── Priced task:submit and the payer ──

describe("device-authority containment: priced submission", () => {
  async function pricedWorker(): Promise<string> {
    const W = await generateKeypair();
    const w = await createAgent(relay, hex(W));
    await relay.app.request(`/api/v1/agents/${w.motebitId}/listing`, {
      method: "POST",
      headers: JSON_AUTH,
      body: JSON.stringify({
        capabilities: ["web_search"],
        pricing: [{ capability: "web_search", unit_cost: 0.5, currency: "USD", per: "task" }],
        sla: { max_latency_ms: 5000, availability_guarantee: 0.99 },
        description: "priced",
      }),
    });
    return w.motebitId;
  }

  it("a device-row token's priced submission is refused before any funding", async () => {
    const s = await sovereignWithPairedDevice();
    seedBalance(relay, s.mid, 5);
    const worker = await pricedWorker();
    const r = await call(
      "POST",
      `/agent/${worker}/task`,
      await bearer(s.mid, s.dDevice, s.D, "task:submit"),
      { prompt: "priced by D", required_capabilities: ["web_search"] },
    );
    expect(r.status).toBe(403);
    expect(r.code).toBe("identity_key_required");
    expect(getAccountBalance(relay.moteDb.db, s.mid)!.balance).toBe(5_000_000);
    const allocations = relay.moteDb.db
      .prepare("SELECT COUNT(*) AS n FROM relay_allocations WHERE motebit_id = ?")
      .get(s.mid) as { n: number };
    expect(allocations.n).toBe(0);
  });

  it("the P2P payer is derive(holder) only — never the device key a token verified under", async () => {
    const s = await sovereignWithPairedDevice();
    const asD = payerCandidates(relay.moteDb.db, {
      verifiedKey: hex(s.D),
      operator: false,
      submitter: s.mid,
    });
    expect([...asD]).toEqual([]);
    const asK = payerCandidates(relay.moteDb.db, {
      verifiedKey: hex(s.K),
      operator: false,
      submitter: s.mid,
    });
    expect([...asK]).toEqual([walletOf(hex(s.K))]);
  });

  it("the operator's payer is the submitter's holder, not every key the relay holds for it", async () => {
    const s = await sovereignWithPairedDevice();
    const asOp = payerCandidates(relay.moteDb.db, {
      verifiedKey: undefined,
      operator: true,
      submitter: s.mid,
    });
    expect([...asOp]).toEqual([walletOf(hex(s.K))]);
  });
});

// ── Register (M4) ──

describe("device-authority containment: register A-fields", () => {
  const endpoint = "http://127.0.0.1:18999/mcp";

  it("a device-class register writes NULL to every A-field, and settlement_modes survives a re-register", async () => {
    const s = await sovereignWithPairedDevice();
    const G = await generateKeypair();
    const kRegister = await relay.app.request("/api/v1/agents/register", {
      method: "POST",
      headers: {
        ...JSON_HEADERS,
        Authorization: await bearer(s.mid, s.kDevice, s.K, "admin:query"),
      },
      body: JSON.stringify({
        endpoint_url: endpoint,
        capabilities: ["web_search"],
        settlement_address: walletOf(hex(s.K)),
        settlement_modes: "relay,p2p",
        sweep_threshold: 5,
      }),
    });
    expect(kRegister.status).toBe(200);
    const dRegister = await relay.app.request("/api/v1/agents/register", {
      method: "POST",
      headers: {
        ...JSON_HEADERS,
        Authorization: await bearer(s.mid, s.dDevice, s.D, "admin:query"),
      },
      body: JSON.stringify({
        endpoint_url: endpoint,
        capabilities: ["web_search"],
        settlement_address: NOT_DERIVED,
        settlement_modes: "relay",
        sweep_threshold: 9,
        ...(await guardianFields(s.mid, G)),
      }),
    });
    expect(dRegister.status).toBe(200);
    let row = registryRow(s.mid);
    expect(row.settlement_address).toBe(walletOf(hex(s.K)));
    expect(row.settlement_modes).toBe("relay,p2p");
    expect(row.sweep_threshold).toBe(5);
    expect(row.guardian_public_key).toBeNull();
    // A re-register naming no modes keeps them (main reset them to `relay`).
    const again = await relay.app.request("/api/v1/agents/register", {
      method: "POST",
      headers: {
        ...JSON_HEADERS,
        Authorization: await bearer(s.mid, s.kDevice, s.K, "admin:query"),
      },
      body: JSON.stringify({ endpoint_url: endpoint, capabilities: ["web_search"] }),
    });
    expect(again.status).toBe(200);
    row = registryRow(s.mid);
    expect(row.settlement_modes).toBe("relay,p2p");
  });

  it("a register that runs E-sov writes its first guardian (class = bearerKeyAtRequest vs the holder after the write)", async () => {
    const K = await generateKeypair();
    const G = await generateKeypair();
    const mid = await deriveSovereignMotebitId(hex(K));
    // An UNSIGNED bootstrap: a device row K, no holder.
    const boot = await relay.app.request("/api/v1/agents/bootstrap", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ motebit_id: mid, device_id: "dev-k", public_key: hex(K) }),
    });
    expect(boot.status).toBe(201);
    expect(holderKeyOf(relay.moteDb.db, mid)).toBeNull();
    const reg = await relay.app.request("/api/v1/agents/register", {
      method: "POST",
      headers: { ...JSON_HEADERS, Authorization: await bearer(mid, "dev-k", K, "admin:query") },
      body: JSON.stringify({
        endpoint_url: endpoint,
        capabilities: ["web_search"],
        settlement_address: NOT_DERIVED,
        ...(await guardianFields(mid, G)),
      }),
    });
    expect(reg.status).toBe(200);
    expect(holderKeyOf(relay.moteDb.db, mid)).toBe(hex(K));
    const row = registryRow(mid);
    expect(row.guardian_public_key).toBe(hex(G));
    expect(row.settlement_address).toBe(NOT_DERIVED);
    expect(row.settlement_address_by_holder).toBe(1);
  });
});

// ── Destinations (M3) ──

describe("device-authority containment: destinations", () => {
  async function registeredWithAddress(
    s: Sovereign,
    address: string,
    by: "operator" | "holder",
  ): Promise<void> {
    const res = await relay.app.request("/api/v1/agents/register", {
      method: "POST",
      headers: { ...JSON_AUTH },
      body: JSON.stringify({
        motebit_id: s.mid,
        endpoint_url: "http://127.0.0.1:18999/mcp",
        capabilities: ["web_search"],
      }),
    });
    expect(res.status).toBe(200);
    const patch = await relay.app.request(`/api/v1/agents/${s.mid}/sweep-config`, {
      method: "PATCH",
      headers: {
        ...JSON_HEADERS,
        Authorization:
          by === "operator"
            ? AUTH_HEADER.Authorization
            : await bearer(s.mid, s.kDevice, s.K, "admin:query"),
      },
      body: JSON.stringify({ settlement_address: address, sweep_threshold: 1_000_000 }),
    });
    expect(patch.status).toBe(200);
  }

  async function runSweep(): Promise<number> {
    const interval = startSweepLoop(relay.moteDb.db, { intervalMs: 30, minSweepAmount: 1_000_000 });
    await new Promise((r) => setTimeout(r, 150));
    clearInterval(interval);
    return (
      relay.moteDb.db.prepare("SELECT COUNT(*) AS n FROM relay_withdrawals").get() as { n: number }
    ).n;
  }

  it("the sweep skips an unprovenanced, non-derived address", async () => {
    const s = await sovereignWithPairedDevice();
    await registeredWithAddress(s, NOT_DERIVED, "operator");
    seedBalance(relay, s.mid, 10);
    expect(await runSweep()).toBe(0);
  });

  it("the sweep pays a holder-written address", async () => {
    const s = await sovereignWithPairedDevice();
    await registeredWithAddress(s, NOT_DERIVED, "holder");
    seedBalance(relay, s.mid, 10);
    expect(await runSweep()).toBe(1);
  });

  it("the payer binding serves {} for an unbound address and the address for a bound one", async () => {
    const s = await sovereignWithPairedDevice();
    const caller = await sovereignWithPairedDevice();
    await registeredWithAddress(s, NOT_DERIVED, "operator");
    const read = async () =>
      (await (
        await relay.app.request(`/api/v1/agents/${s.mid}/p2p-eligibility`, {
          headers: {
            Authorization: await bearer(caller.mid, caller.kDevice, caller.K, "market:listing"),
          },
        })
      ).json()) as { settlement_address?: string };
    expect((await read()).settlement_address).toBeUndefined();
    await registeredWithAddress(s, NOT_DERIVED, "holder");
    expect((await read()).settlement_address).toBe(NOT_DERIVED);
  });

  it("federated discovery serves a peer no device-written settlement_address", async () => {
    const s = await sovereignWithPairedDevice();
    await registeredWithAddress(s, NOT_DERIVED, "operator");
    const read = async () =>
      (await (await relay.app.request(`/api/v1/discover/${s.mid}`)).json()) as {
        found: boolean;
        settlement_address?: string;
      };
    const unbound = await read();
    expect(unbound.found).toBe(true);
    expect(unbound.settlement_address).toBeUndefined();
    await registeredWithAddress(s, NOT_DERIVED, "holder");
    expect((await read()).settlement_address).toBe(NOT_DERIVED);
  });

  async function p2pWorker(holder: boolean): Promise<{ id: string; derived: string }> {
    const W = await generateKeypair();
    let id: string;
    if (holder) {
      id = await deriveSovereignMotebitId(hex(W));
      expect(await registerSelf(id, `dev-w-${crypto.randomUUID()}`, W)).toBe(201);
    } else {
      id = (await createAgent(relay, hex(W), { holder: false })).motebitId;
    }
    // The OPERATOR writes the address: not holder-written, not derived.
    await relay.app.request("/api/v1/agents/register", {
      method: "POST",
      headers: JSON_AUTH,
      body: JSON.stringify({
        motebit_id: id,
        endpoint_url: "http://127.0.0.1:18999/mcp",
        capabilities: ["web_search"],
        settlement_address: NOT_DERIVED,
        settlement_modes: "relay,p2p",
      }),
    });
    await relay.app.request(`/api/v1/agents/${id}/listing`, {
      method: "POST",
      headers: JSON_AUTH,
      body: JSON.stringify({
        capabilities: ["web_search"],
        pricing: [{ capability: "web_search", unit_cost: 0.5, currency: "USD", per: "task" }],
        description: "p2p worker",
      }),
    });
    return { id, derived: walletOf(hex(W)) };
  }

  async function submitP2p(s: Sovereign, worker: string, toAddress: string) {
    relay.moteDb.db
      .prepare(
        `INSERT OR REPLACE INTO agent_trust
         (motebit_id, remote_motebit_id, trust_level, interaction_count, first_seen_at, last_seen_at)
         VALUES (?, ?, 'verified', 10, ?, ?)`,
      )
      .run(s.mid, worker, Date.now(), Date.now());
    const proof = buildP2pPaymentProof(relay, {
      workerAddress: toAddress,
      unitCostMicro: toMicro(0.5),
    });
    return call(
      "POST",
      `/agent/${s.mid}/task`,
      await bearer(s.mid, s.kDevice, s.K, "task:submit"),
      {
        prompt: `p2p ${crypto.randomUUID()}`,
        target_agent: worker,
        payment_proof: proof,
        required_capabilities: ["web_search"],
      },
    );
  }

  it("local P2P admission refuses a proof paid to a device-written settlement_address", async () => {
    const s = await sovereignWithPairedDevice();
    const w = await p2pWorker(true);
    const toRegistered = await submitP2p(s, w.id, NOT_DERIVED);
    expect(toRegistered.status).toBe(400);
    expect(toRegistered.code).toBe("TASK_P2P_ADDRESS_MISMATCH");
    const toDerived = await submitP2p(s, w.id, w.derived);
    expect(toDerived.code).not.toBe("TASK_P2P_ADDRESS_MISMATCH");
    expect(toDerived.status).toBe(201);
  });

  it("holder-less worker P2P is refused", async () => {
    const s = await sovereignWithPairedDevice();
    const w = await p2pWorker(false);
    const r = await submitP2p(s, w.id, w.derived);
    expect(r.status).toBe(403);
    expect(r.code).toBe("TASK_P2P_WORKER_NO_IDENTITY_KEY");
  });

  it("pay_to_address_verified is false for a legacy row and true after an ID-class listing write", async () => {
    const s = await sovereignWithPairedDevice();
    await relay.app.request("/api/v1/agents/register", {
      method: "POST",
      headers: JSON_AUTH,
      body: JSON.stringify({
        motebit_id: s.mid,
        endpoint_url: "http://127.0.0.1:18999/mcp",
        capabilities: ["web_search"],
      }),
    });
    const listing = (auth: string) =>
      relay.app.request(`/api/v1/agents/${s.mid}/listing`, {
        method: "POST",
        headers: { ...JSON_HEADERS, Authorization: auth },
        body: JSON.stringify({
          capabilities: ["web_search"],
          pricing: [],
          description: "x",
          pay_to_address: "0x00000000000000000000000000000000000000a1",
        }),
      });
    const candidate = async () => {
      const res = await relay.app.request("/api/v1/market/candidates?capability=web_search", {
        headers: AUTH_HEADER,
      });
      const body = (await res.json()) as {
        candidates: Array<{ motebit_id: string; pay_to_address_verified: boolean }>;
      };
      return body.candidates.find((c) => c.motebit_id === s.mid)!;
    };
    expect((await listing(AUTH_HEADER.Authorization)).status).toBe(200);
    expect((await candidate()).pay_to_address_verified).toBe(false);
    expect((await listing(await bearer(s.mid, s.kDevice, s.K, "market:listing"))).status).toBe(200);
    expect((await candidate()).pay_to_address_verified).toBe(true);
  });
});

// ── Holder-less identities (H1) ──

describe("device-authority containment: establishing a holder", () => {
  async function bootstrapSigned(
    mid: string,
    deviceId: string,
    kp: KeyPair,
    mode: "valid" | "stale" | "bad" | "unsigned",
  ): Promise<number> {
    let body: Record<string, unknown> = {
      motebit_id: mid,
      device_id: deviceId,
      public_key: hex(kp),
    };
    if (mode !== "unsigned") {
      const ts = mode === "stale" ? Date.now() - 60 * 60 * 1000 : Date.now();
      const signed = (await signDeviceRegistration(
        { motebit_id: mid, device_id: deviceId, public_key: hex(kp), timestamp: ts },
        mode === "bad" ? (await generateKeypair()).privateKey : kp.privateKey,
      )) as unknown as Record<string, unknown>;
      body = signed;
    }
    const res = await relay.app.request("/api/v1/agents/bootstrap", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify(body),
    });
    return res.status;
  }

  it("a valid signed bootstrap fills the holder; a stale, bad or missing signature writes none and is not refused", async () => {
    for (const mode of ["stale", "bad", "unsigned"] as const) {
      const K = await generateKeypair();
      const mid = await deriveSovereignMotebitId(hex(K));
      expect(await bootstrapSigned(mid, `dev-${mode}`, K, mode), mode).toBe(201);
      expect(holderKeyOf(relay.moteDb.db, mid), mode).toBeNull();
    }
    const K = await generateKeypair();
    const mid = await deriveSovereignMotebitId(hex(K));
    expect(await bootstrapSigned(mid, "dev-valid", K, "valid")).toBe(201);
    expect(holderKeyOf(relay.moteDb.db, mid)).toBe(hex(K));
  });

  it("a rotated identity's first bootstrap with K2 on a fresh relay is still admitted", async () => {
    const K0 = await generateKeypair();
    const K2 = await generateKeypair();
    const mid = await deriveSovereignMotebitId(hex(K0));
    expect(await bootstrapSigned(mid, "dev-2", K2, "valid")).toBe(201);
    // K2 is not the id's commitment: no holder, but admitted as on main.
    expect(holderKeyOf(relay.moteDb.db, mid)).toBeNull();
  });

  it("E-sov records K when every D≠K row is paired, even with a D-written registry key", async () => {
    const K = await generateKeypair();
    const D = await generateKeypair();
    const mid = await deriveSovereignMotebitId(hex(K));
    const db = relay.moteDb.db;
    await relay.app.request("/api/v1/agents/bootstrap", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ motebit_id: mid, device_id: "dev-k", public_key: hex(K) }),
    });
    seedPairedRow(mid, "dev-d", hex(D), "paired");
    db.prepare(
      "INSERT INTO agent_registry (motebit_id, public_key, endpoint_url, capabilities, registered_at, last_heartbeat, expires_at) VALUES (?, ?, 'http://x', '[]', 0, 0, 0)",
    ).run(mid, hex(D));
    const proof = (await proveSovereignFirstKey(mid, hex(K)))!;
    expect(recordFirstIdentityKey(db, proof, { source: "register-self", now: Date.now() })).toBe(
      true,
    );
    expect(holderKeyOf(db, mid)).toBe(hex(K));
  });

  it("E-sov does not record K when any D≠K row is unpaired", async () => {
    const K = await generateKeypair();
    const D = await generateKeypair();
    const mid = await deriveSovereignMotebitId(hex(K));
    await relay.app.request("/api/v1/agents/bootstrap", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ motebit_id: mid, device_id: "dev-k", public_key: hex(K) }),
    });
    seedPairedRow(mid, "dev-d", hex(D), "unpaired");
    const proof = (await proveSovereignFirstKey(mid, hex(K)))!;
    expect(
      recordFirstIdentityKey(relay.moteDb.db, proof, { source: "register-self", now: Date.now() }),
    ).toBe(false);
  });

  it("E-sov does not record K when a chain exists", async () => {
    const K = await generateKeypair();
    const K1 = await generateKeypair();
    const mid = await deriveSovereignMotebitId(hex(K));
    await relay.app.request("/api/v1/agents/bootstrap", {
      method: "POST",
      headers: JSON_HEADERS,
      body: JSON.stringify({ motebit_id: mid, device_id: "dev-k", public_key: hex(K) }),
    });
    relay.moteDb.db
      .prepare(
        "INSERT INTO relay_key_successions (motebit_id, old_public_key, new_public_key, timestamp, new_key_signature) VALUES (?, ?, ?, ?, 'sig')",
      )
      .run(mid, hex(K), hex(K1), Date.now());
    const proof = (await proveSovereignFirstKey(mid, hex(K)))!;
    expect(
      recordFirstIdentityKey(relay.moteDb.db, proof, { source: "register-self", now: Date.now() }),
    ).toBe(false);
  });

  function seedPairedRow(mid: string, deviceId: string, key: string, kind: "paired" | "unpaired") {
    const db = relay.moteDb.db;
    db.prepare(
      "INSERT INTO devices (device_id, motebit_id, device_token, public_key, registered_at, device_name) VALUES (?, ?, ?, ?, ?, 'd')",
    ).run(deviceId, mid, crypto.randomUUID(), key, Date.now());
    if (kind === "paired") {
      db.prepare(
        "INSERT INTO pairing_sessions (pairing_id, motebit_id, initiator_device_id, pairing_code, status, created_at, expires_at, claiming_public_key, approved_device_id) VALUES (?, ?, 'dev-k', ?, 'approved', 0, 0, ?, ?)",
      ).run(crypto.randomUUID(), mid, crypto.randomUUID().slice(0, 6), key, deviceId);
    }
  }

  it("the E-op allowance records only for a listed, non-sovereign id whose device keys all equal the listed key", async () => {
    const db = relay.moteDb.db;
    const L = await generateKeypair();
    const X = await generateKeypair();
    const legacy = (id: string, keys: string[]) => {
      keys.forEach((k, i) =>
        db
          .prepare(
            "INSERT INTO devices (device_id, motebit_id, device_token, public_key, registered_at, device_name) VALUES (?, ?, ?, ?, ?, 'd')",
          )
          .run(`${id}-d${i}`, id, crypto.randomUUID(), k, Date.now()),
      );
    };
    const now = Date.now();
    legacy("legacy-ok", [hex(L)]);
    expect(
      recordOperatorServiceKey(db, {
        motebitId: "legacy-ok",
        publicKey: hex(L),
        now,
        firstPartyKey: hex(L),
      }),
    ).toBe(true);
    legacy("legacy-mixed", [hex(L), hex(X)]);
    expect(
      recordOperatorServiceKey(db, {
        motebitId: "legacy-mixed",
        publicKey: hex(L),
        now,
        firstPartyKey: hex(L),
      }),
    ).toBe(false);
    legacy("legacy-unlisted", [hex(L)]);
    expect(
      recordOperatorServiceKey(db, { motebitId: "legacy-unlisted", publicKey: hex(L), now }),
    ).toBe(false);
  });

  it("the E-op allowance refuses a sovereign-shaped id even when listed", async () => {
    const db = relay.moteDb.db;
    const L = await generateKeypair();
    const sovereignId = await deriveSovereignMotebitId(hex(L));
    db.prepare(
      "INSERT INTO devices (device_id, motebit_id, device_token, public_key, registered_at, device_name) VALUES (?, ?, ?, ?, ?, 'd')",
    ).run("sov-d0", sovereignId, crypto.randomUUID(), hex(L), Date.now());
    expect(
      recordOperatorServiceKey(db, {
        motebitId: sovereignId,
        publicKey: hex(L),
        now: Date.now(),
        firstPartyKey: hex(L),
      }),
    ).toBe(false);
  });
});

// ── Census Q7 ──

describe("device-authority containment: census Q7", () => {
  it("selects holder-less identities with money authority and fails the pass condition on a holder-less first-party id", async () => {
    const D = await generateKeypair();
    const a = await createAgent(relay, hex(D), { holder: false });
    seedBalance(relay, a.motebitId, 1);
    const s = await sovereignWithPairedDevice();
    const census = await measureIdentityAuthority(relay.moteDb.db, {
      firstPartyIds: [a.motebitId, s.mid],
    });
    const q7 = census.q7_holderless_authority;
    const row = q7.holderless.rows.find((r) => r.motebit_id === a.motebitId);
    expect(row?.selected_by).toContain("balance");
    expect(row?.shape).toBe("legacy");
    expect(row?.first_party).toBe(true);
    expect(q7.holderless.rows.some((r) => r.motebit_id === s.mid)).toBe(false);
    expect(q7.first_party_holderless).toEqual([a.motebitId]);
    expect(q7.pass).toBe(false);
  });
});
