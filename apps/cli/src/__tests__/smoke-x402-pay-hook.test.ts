/**
 * `motebit smoke x402` — the failure class is decided by `signed` FIRST.
 *
 * A failure inside payment creation that comes AFTER the signature carries the
 * library's `Failed to create payment payload:` prefix, the same prefix a
 * refusal carries. Only the `signed` flag tells them apart, so the report must
 * check it before the prefix, or it would tell the operator "Nothing was
 * signed" about a signature that exists.
 *
 * To make that failure, this file wraps `@x402/fetch`'s real `x402Client` so
 * that one more after-creation hook is registered AFTER paySmokeTask's own;
 * that hook throws once `signed` is already true. Everything else is the real
 * wiring. No network: a stub fetch on `.invalid`, a fake signer.
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("@x402/fetch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@x402/fetch")>();
  class ThrowingAfterSignClient extends actual.x402Client {
    override onAfterPaymentCreation(
      hook: Parameters<InstanceType<typeof actual.x402Client>["onAfterPaymentCreation"]>[0],
    ): this {
      super.onAfterPaymentCreation(hook);
      // Registered after the smoke's hook, so it runs after `signed = true`.
      super.onAfterPaymentCreation(() =>
        Promise.reject(new Error("a later after-creation hook failed")),
      );
      return this;
    }
  }
  return { ...actual, x402Client: ThrowingAfterSignClient };
});

const { paySmokeTask } = await import("../subcommands/smoke-x402-pay.js");
type SmokeSigner = Parameters<typeof paySmokeTask>[0]["signer"];

const SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const BUYER = "0x1111111111111111111111111111111111111111";

const HONEST = {
  scheme: "exact",
  network: "eip155:84532",
  asset: SEPOLIA_USDC,
  amount: "10526",
  payTo: "0x2222222222222222222222222222222222222222",
  maxTimeoutSeconds: 300,
  extra: { name: "USDC", version: "2" },
};

describe("smoke-x402 failure class after a signature (classifyThrown order)", () => {
  it("a library-prefixed failure after signing is SIGNED, with payer, nonce and validBefore", async () => {
    const typed: Array<{ message: Record<string, unknown> }> = [];
    const signer = {
      address: BUYER as `0x${string}`,
      signTypedData: (m: { message: Record<string, unknown> }) => {
        typed.push(m);
        return Promise.resolve(`0x${"ab".repeat(65)}` as `0x${string}`);
      },
    } as unknown as SmokeSigner;

    const requests: Request[] = [];
    const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
      requests.push(input instanceof Request ? input : new Request(input, init));
      const pr = {
        x402Version: 2,
        resource: { url: "https://relay.invalid/agent/worker/task" },
        accepts: [HONEST],
      };
      return Promise.resolve(
        new Response("{}", {
          status: 402,
          headers: { "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(pr)).toString("base64") },
        }),
      );
    }) as typeof globalThis.fetch;

    let message = "";
    try {
      await paySmokeTask({
        relayUrl: "https://relay.invalid",
        buyerToken: "buyer-token",
        buyerId: "buyer-id",
        workerId: "worker",
        network: "eip155:84532",
        asset: SEPOLIA_USDC,
        signer,
        fetchImpl,
      });
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
      // The library's prefix is what makes this case ambiguous without `signed`.
      const cause = (err as { cause?: unknown }).cause;
      expect(cause instanceof Error ? cause.message : "").toMatch(
        /^Failed to create payment payload: a later after-creation hook failed/,
      );
    }

    expect(typed).toHaveLength(1);
    expect(requests).toHaveLength(1);
    const nonce = String(typed[0]?.message.nonce);
    const validBefore = String(typed[0]?.message.validBefore);
    expect(message.startsWith("smoke-x402: a payment authorization WAS signed (payer ")).toBe(true);
    expect(message).toContain(`payer ${BUYER}, nonce ${nonce}, valid until ${validBefore})`);
    expect(message).not.toContain("Nothing was signed");
  });
});
