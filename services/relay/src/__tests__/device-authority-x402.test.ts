/**
 * Device-authority containment §3, the x402 carve-out: a PRICED submission
 * demands the identity key, checked before `x402Payment.settle()`. On main a
 * device-row token's x402-paid submission settled the payment onchain and
 * booked an allocation in the identity's name; now it is refused with ZERO
 * settles and no allocation row. Its own file: the facilitator is mocked
 * module-wide (`x402-fake-facilitator.ts`).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { SyncRelay } from "../index.js";
import {
  generateKeypair,
  bytesToHex,
  signDeviceRegistration,
  mintAudienceToken,
  deriveSovereignMotebitId,
} from "@motebit/crypto";
import type { KeyPair } from "@motebit/crypto";
import { createAgent, createTestRelay, JSON_AUTH } from "./test-helpers.js";
import { facilitator, signPayment } from "./x402-fake-facilitator.js";

vi.mock(
  "../x402-facilitator.js",
  async () => (await import("./x402-fake-facilitator.js")).fakeFacilitatorModule,
);

let relay: SyncRelay;
const hex = (kp: KeyPair) => bytesToHex(kp.publicKey);

beforeEach(async () => {
  facilitator.reset();
  relay = await createTestRelay();
});
afterEach(async () => {
  await relay.close();
});

describe("device-authority containment: the x402 carve-out", () => {
  it("a device-row token's x402-paid submission makes zero settles and no allocation row", async () => {
    // A sovereign identity: holder K, and a paired device D on its own key.
    const K = await generateKeypair();
    const D = await generateKeypair();
    const mid = await deriveSovereignMotebitId(hex(K));
    const kDevice = `dev-k-${crypto.randomUUID()}`;
    const selfReg = await relay.app.request("/api/v1/devices/register-self", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        await signDeviceRegistration(
          { motebit_id: mid, device_id: kDevice, public_key: hex(K), timestamp: Date.now() },
          K.privateKey,
        ),
      ),
    });
    expect(selfReg.status).toBe(201);
    const dDevice = `dev-d-${crypto.randomUUID()}`;
    relay.moteDb.db
      .prepare(
        "INSERT INTO devices (device_id, motebit_id, device_token, public_key, registered_at, device_name) VALUES (?, ?, ?, ?, ?, 'd')",
      )
      .run(dDevice, mid, crypto.randomUUID(), hex(D), Date.now());

    // A $1.00 worker that opts into x402 with a pay_to_address.
    const W = await generateKeypair();
    const worker = (await createAgent(relay, hex(W))).motebitId;
    await relay.app.request(`/api/v1/agents/${worker}/listing`, {
      method: "POST",
      headers: JSON_AUTH,
      body: JSON.stringify({
        capabilities: ["web_search"],
        pricing: [{ capability: "web_search", unit_cost: 1, currency: "USD", per: "task" }],
        description: "x402 worker",
        pay_to_address: "0x00000000000000000000000000000000000000a1",
      }),
    });

    const body = {
      prompt: `x402 by D ${crypto.randomUUID()}`,
      required_capabilities: ["web_search"],
    };
    const submit = async (key: string, payment?: string) => {
      const { token } = await mintAudienceToken(
        { mid, did: dDevice, aud: "task:submit" },
        D.privateKey,
      );
      return relay.app.request(`/agent/${worker}/task`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          "Idempotency-Key": key,
          ...(payment != null ? { "PAYMENT-SIGNATURE": payment } : {}),
        },
        body: JSON.stringify(body),
      });
    };
    const key = crypto.randomUUID();
    const challenge = await submit(key);
    expect(challenge.status).toBe(402);
    const payment = signPayment(challenge.headers.get("PAYMENT-REQUIRED")!, "payer-d");
    const paid = await submit(key, payment);
    expect(paid.status).toBe(403);
    expect(((await paid.json()) as { code: string }).code).toBe("identity_key_required");
    expect(facilitator.settleCalls).toBe(0);
    const allocations = relay.moteDb.db
      .prepare("SELECT COUNT(*) AS n FROM relay_allocations WHERE motebit_id = ?")
      .get(mid) as { n: number };
    expect(allocations.n).toBe(0);
  });
});
