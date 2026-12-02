/**
 * The requester zeroes the command-frame key it derives, on every exit path
 * (spec/signed-request-envelope-v1.md §11): after `readReply`, on `dispose`
 * (a reply that never came), and when sealing or signing throws.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

const derived = vi.hoisted(() => ({ keys: [] as Uint8Array[] }));
vi.mock("../aead.js", async () => {
  const actual = await vi.importActual<typeof import("../aead.js")>("../aead.js");
  return {
    ...actual,
    deriveCommandFrameKey: (k: Uint8Array) => {
      const key = actual.deriveCommandFrameKey(k);
      derived.keys.push(key);
      return key;
    },
  };
});

import { generateKeypair, prepareAgentCommandRequest } from "../index.js";

const zeroed = (k: Uint8Array): boolean => k.every((b) => b === 0);

beforeEach(() => {
  derived.keys.length = 0;
});

describe("prepareAgentCommandRequest — the command-frame key is zeroed on every path", () => {
  it("after readReply, whatever the reply", async () => {
    const kp = await generateKeypair();
    const req = await prepareAgentCommandRequest({
      command: "halt",
      motebitId: "m",
      identityPrivateKey: kp.privateKey,
    });
    expect(zeroed(derived.keys[0]!)).toBe(false);
    await expect(req.readReply({ summary: "plaintext" })).rejects.toThrow();
    expect(zeroed(derived.keys[0]!)).toBe(true);
  });

  it("on dispose, when no reply is read (a failed request)", async () => {
    const kp = await generateKeypair();
    const req = await prepareAgentCommandRequest({
      command: "halt",
      motebitId: "m",
      identityPrivateKey: kp.privateKey,
    });
    req.dispose();
    expect(zeroed(derived.keys[0]!)).toBe(true);
  });

  it("when signing throws", async () => {
    // A key the signer refuses: derivation succeeds, the signature throws.
    await expect(
      prepareAgentCommandRequest({
        command: "halt",
        motebitId: "m",
        identityPrivateKey: new Uint8Array(5).fill(1),
      }),
    ).rejects.toThrow();
    expect(derived.keys).toHaveLength(1);
    expect(zeroed(derived.keys[0]!)).toBe(true);
  });
});
