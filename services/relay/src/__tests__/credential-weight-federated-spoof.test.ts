/**
 * Credential-weight containment (arc A is the end-game): a PEER relay's P2P
 * forward never counts as an observed hire by the submitter it names.
 *
 * A peered relay forwards P2P tasks to this relay's worker naming a sovereign
 * identity V as `submitted_by`, with a fabricated payment proof. This relay
 * executes them and records P2P settlement audit rows with `delegator_id = V`
 * (payment `pending`), and the proof claims with `submitter_verified = 0`
 * (federation-callbacks.ts: the peer asserted it). `observedHiresByIssuer`
 * must credit V's key with none of them — while pending, after the verifier
 * fails them, and even if the payment verifies (a peer that actually pays from
 * its own wallet still did not prove V hired anyone).
 *
 * Harness: two in-process relays peered through their real routes (the
 * federation e2e setup, trimmed).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { SyncRelay } from "../index.js";
import {
  generateKeypair,
  signExecutionReceipt,
  bytesToHex,
  hexToBytes,
  hexPublicKeyToDidKey,
  // eslint-disable-next-line no-restricted-imports -- tests need direct crypto
} from "@motebit/encryption";
import { deriveSovereignMotebitId } from "@motebit/crypto";
import type { MotebitId, DeviceId } from "@motebit/sdk";
import { deriveSolanaAddress } from "@motebit/wallet-solana";
import { AUTH_HEADER, createTestRelay } from "./test-helpers.js";
import { operatorConfirm, workRequest } from "./federation-messages.js";
import { observedHiresByIssuer } from "../task-routing.js";
import { proveSovereignFirstKey, recordFirstIdentityKey } from "../identity-keys.js";

const RELAY_A_URL = "http://relay-a.test:3000";
const RELAY_B_URL = "http://relay-b.test:3001";
const CAP = "paid-quantum";
const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

function installFetchInterceptor(relayA: SyncRelay, relayB: SyncRelay): void {
  const originalFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const relay = url.startsWith(RELAY_A_URL)
      ? relayA
      : url.startsWith(RELAY_B_URL)
        ? relayB
        : undefined;
    if (relay) {
      const base = relay === relayA ? RELAY_A_URL : RELAY_B_URL;
      return (await relay.app.request(url.slice(base.length), {
        method: init?.method ?? "GET",
        headers: init?.headers as Record<string, string>,
        body: init?.body as string,
      })) as unknown as Response;
    }
    return originalFetch(input, init);
  });
}

async function identityOf(
  relay: SyncRelay,
): Promise<{ relay_motebit_id: string; public_key: string }> {
  const res = await relay.app.request("/federation/v1/identity");
  return (await res.json()) as { relay_motebit_id: string; public_key: string };
}

async function establishPeering(relayA: SyncRelay, relayB: SyncRelay): Promise<void> {
  const idA = await identityOf(relayA);
  const idB = await identityOf(relayB);
  const propose = async (to: SyncRelay, from: typeof idA, url: string): Promise<string> => {
    const res = await to.app.request("/federation/v1/peer/propose", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        relay_id: from.relay_motebit_id,
        public_key: from.public_key,
        endpoint_url: url,
        display_name: "peer",
        nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(32))),
      }),
    });
    expect(res.status, "arrange: propose").toBe(200);
    return ((await res.json()) as { nonce: string }).nonce;
  };
  const nB = await propose(relayB, idA, RELAY_A_URL);
  const nA = await propose(relayA, idB, RELAY_B_URL);
  const confirmB = await relayB.app.request("/federation/v1/peer/confirm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      await operatorConfirm(relayA, nB, AUTH_HEADER, {
        id: idB.relay_motebit_id,
        publicKey: idB.public_key,
      }),
    ),
  });
  expect(confirmB.status, "arrange: confirm on B").toBe(200);
  const confirmA = await relayA.app.request("/federation/v1/peer/confirm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      await operatorConfirm(relayB, nA, AUTH_HEADER, {
        id: idA.relay_motebit_id,
        publicKey: idA.public_key,
      }),
    ),
  });
  expect(confirmA.status, "arrange: confirm on A").toBe(200);
}

/** A sovereign worker on `relay` with a derived settlement address and a paid P2P listing. */
async function registerWorker(relay: SyncRelay): Promise<{
  motebitId: string;
  privateKey: Uint8Array;
  settlementAddress: string;
}> {
  const keypair = await generateKeypair();
  const publicKeyHex = bytesToHex(keypair.publicKey);
  const motebitId = await deriveSovereignMotebitId(publicKeyHex);
  const settlementAddress = deriveSolanaAddress(keypair.publicKey);
  const headers = { "Content-Type": "application/json", ...AUTH_HEADER };
  await relay.app.request("/device/register", {
    method: "POST",
    headers,
    body: JSON.stringify({ motebit_id: motebitId, device_name: "w", public_key: publicKeyHex }),
  });
  await relay.app.request("/api/v1/agents/register", {
    method: "POST",
    headers,
    body: JSON.stringify({
      motebit_id: motebitId,
      endpoint_url: "http://localhost:0/mcp",
      capabilities: [CAP],
      public_key: publicKeyHex,
      settlement_address: settlementAddress,
      settlement_modes: "p2p",
    }),
  });
  await relay.app.request(`/api/v1/agents/${motebitId}/listing`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      capabilities: [CAP],
      pricing: [{ capability: CAP, unit_cost: 1.0, currency: "USD", per: "task" }],
      description: "worker",
    }),
  });
  return { motebitId, privateKey: keypair.privateKey, settlementAddress };
}

describe("credential-weight containment: a peer's P2P forward", () => {
  let relayA: SyncRelay;
  let relayB: SyncRelay;
  beforeEach(async () => {
    relayA = await createTestRelay({
      enableDeviceAuth: false,
      federation: { endpointUrl: RELAY_A_URL, displayName: "A" },
    });
    relayB = await createTestRelay({
      enableDeviceAuth: false,
      federation: { endpointUrl: RELAY_B_URL, displayName: "B" },
    });
    installFetchInterceptor(relayA, relayB);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all([relayA.close(), relayB.close()]);
  });

  it("naming a sovereign V as submitter credits V's key with no hire: pending, failed or verified", async () => {
    const worker = await registerWorker(relayB);
    const ws = { readyState: 1, send: vi.fn(), close: vi.fn() };
    relayB.connections.set(worker.motebitId, [{ ws: ws as never, deviceId: "w-device" }]);
    await establishPeering(relayA, relayB);

    const aPriv = hexToBytes(
      (
        relayA.moteDb.db.prepare("SELECT private_key_hex FROM relay_identity").get() as {
          private_key_hex: string;
        }
      ).private_key_hex,
    );
    const aTreasury = deriveSolanaAddress(hexToBytes((await identityOf(relayA)).public_key));
    const bTreasury = deriveSolanaAddress(hexToBytes((await identityOf(relayB)).public_key));

    // V: a sovereign identity with an E-sov holder on B — the shape whose key
    // the join DOES credit when V itself hires.
    const vkp = await generateKeypair();
    const vHex = bytesToHex(vkp.publicKey);
    const vId = await deriveSovereignMotebitId(vHex);
    const proof = await proveSovereignFirstKey(vId, vHex);
    expect(
      recordFirstIdentityKey(relayB.moteDb.db, proof!, {
        source: "register-self",
        now: Date.now(),
      }),
      "arrange: V's E-sov holder",
    ).toBe(true);
    const vDid = hexPublicKeyToDidKey(vHex);

    const taskIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      let tx = "";
      for (const b of crypto.getRandomValues(new Uint8Array(88))) tx += BASE58[b % 58];
      const taskId = crypto.randomUUID();
      const req = await workRequest({
        route: "/federation/v1/task/forward",
        body: {
          task_id: taskId,
          origin_relay: relayA.relayIdentity.relayMotebitId,
          target_agent: worker.motebitId,
          task_payload: {
            prompt: `spoof ${i}`,
            required_capabilities: [CAP],
            submitted_by: vId,
          },
          payment_proof: {
            tx_hash: tx,
            chain: "solana",
            network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
            to_address: worker.settlementAddress,
            amount_micro: 902_500,
            fee_to_address: aTreasury,
            fee_amount_micro: 50_000,
            b_fee_to_address: bTreasury,
            b_fee_amount_micro: 47_500,
          },
        },
        privateKey: aPriv,
        recipient: relayB.relayIdentity,
      });
      const forwarded = await relayB.app.request("/federation/v1/task/forward", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(req),
      });
      expect(forwarded.status, "arrange: B accepts the peer's forward").toBeLessThan(300);
      const receipt = await signExecutionReceipt(
        {
          task_id: taskId,
          relay_task_id: taskId,
          motebit_id: worker.motebitId as unknown as MotebitId,
          device_id: "w-device" as unknown as DeviceId,
          submitted_at: Date.now(),
          completed_at: Date.now(),
          status: "completed" as const,
          result: "ok",
          tools_used: [],
          memories_formed: 0,
          prompt_hash: "a",
          result_hash: "b",
        },
        worker.privateKey,
      );
      const answered = await relayB.app.request(
        `/agent/${worker.motebitId}/task/${taskId}/result`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", ...AUTH_HEADER },
          body: JSON.stringify(receipt),
        },
      );
      expect(answered.status, "arrange: the worker answers").toBe(200);
      taskIds.push(taskId);
    }

    const rows = relayB.moteDb.db
      .prepare(
        `SELECT s.delegator_id, s.settlement_mode, s.payment_verification_status, c.submitter_verified
           FROM relay_settlements s
           JOIN relay_p2p_proof_claims c ON c.tx_hash = s.p2p_tx_hash
          WHERE s.task_id IN (${taskIds.map(() => "?").join(",")})`,
      )
      .all(...taskIds) as Array<Record<string, unknown>>;
    expect(rows, "arrange: B recorded V as the delegator of every forwarded task").toEqual(
      taskIds.map(() => ({
        delegator_id: vId,
        settlement_mode: "p2p",
        payment_verification_status: "pending",
        submitter_verified: 0,
      })),
    );

    const observed = () => observedHiresByIssuer(relayB.moteDb.db, worker.motebitId)(vDid);
    expect(observed(), "pending").toBe(0);
    const setStatus = (status: string) =>
      relayB.moteDb.db
        .prepare(
          `UPDATE relay_settlements SET payment_verification_status = ?
            WHERE task_id IN (${taskIds.map(() => "?").join(",")})`,
        )
        .run(status, ...taskIds);
    setStatus("failed");
    expect(observed(), "failed").toBe(0);
    setStatus("verified");
    expect(observed(), "verified, but the submitter was only the peer's word").toBe(0);
  });
});
