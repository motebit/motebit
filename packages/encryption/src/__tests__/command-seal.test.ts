/**
 * Sealed agent commands — the seal (spec/signed-request-envelope-v1.md §11).
 *
 * AES-GCM with AAD round-trips, and a ciphertext opens ONLY for the
 * envelope it was sealed for: swapping the nonce, the request signature
 * (in the response), the verb or the direction fails to decrypt. The
 * requester shows a plaintext answer to a sealed request only as a
 * refusal from the closed set.
 */
import { describe, expect, it, beforeAll } from "vitest";
import {
  AGENT_COMMAND_REFUSALS,
  agentCommandRefusal,
  decryptWithAad,
  deriveCommandFrameKey,
  deriveSyncEncryptionKey,
  encryptWithAad,
  generateKeypair,
  openAgentCommandArgs,
  openAgentCommandResult,
  prepareAgentCommandRequest,
  sealAgentCommandArgs,
  sealAgentCommandResult,
  bytesToHex,
  type KeyPair,
} from "../index.js";
import { verifyAgentCommandEnvelope } from "@motebit/crypto";

const AGENT = "mote-seal-1";
let keys: KeyPair;
let key: Uint8Array;
beforeAll(async () => {
  keys = await generateKeypair();
  key = deriveCommandFrameKey(keys.privateKey);
});

describe("encryptWithAad / decryptWithAad", () => {
  it("round-trips under the same AAD and refuses any other", async () => {
    const aad = new TextEncoder().encode("aad-1");
    const sealed = await encryptWithAad(new TextEncoder().encode("hello"), key, aad);
    expect(new TextDecoder().decode(await decryptWithAad(sealed, key, aad))).toBe("hello");
    await expect(decryptWithAad(sealed, key, new TextEncoder().encode("aad-2"))).rejects.toThrow();
  });
});

describe("deriveCommandFrameKey", () => {
  it("is deterministic per identity and domain-separated from the sync key", async () => {
    expect(bytesToHex(deriveCommandFrameKey(keys.privateKey))).toBe(bytesToHex(key));
    expect(bytesToHex(key)).not.toBe(bytesToHex(await deriveSyncEncryptionKey(keys.privateKey)));
    expect(key).toHaveLength(32);
  });
});

describe("request seal — AAD binding", () => {
  const binding = { motebitId: AGENT, command: "forget", nonce: "nonce-1" };

  it("opens for exactly its binding", async () => {
    const sealed = await sealAgentCommandArgs({ key, ...binding, args: "Medical: SENTINEL" });
    expect(sealed).not.toContain("SENTINEL");
    expect(await openAgentCommandArgs({ key, ...binding, sealedArgs: sealed })).toBe(
      "Medical: SENTINEL",
    );
    const none = await sealAgentCommandArgs({ key, ...binding });
    expect(await openAgentCommandArgs({ key, ...binding, sealedArgs: none })).toBeUndefined();
  });

  it("a swapped nonce or verb fails to decrypt", async () => {
    const sealed = await sealAgentCommandArgs({ key, ...binding, args: "x" });
    await expect(
      openAgentCommandArgs({ key, ...binding, nonce: "nonce-2", sealedArgs: sealed }),
    ).rejects.toThrow();
    await expect(
      openAgentCommandArgs({ key, ...binding, command: "halt", sealedArgs: sealed }),
    ).rejects.toThrow();
  });

  it("a request ciphertext does not open as a response (direction is bound)", async () => {
    const sealed = await sealAgentCommandArgs({ key, ...binding, args: "x" });
    await expect(
      openAgentCommandResult({ key, ...binding, requestSignature: "sig", sealed }),
    ).rejects.toThrow();
  });
});

describe("response seal — AAD binding", () => {
  const binding = { motebitId: AGENT, command: "memories", nonce: "nonce-1" };

  it("opens only for the request it answers", async () => {
    const { sealed } = await sealAgentCommandResult({
      key,
      ...binding,
      requestSignature: "sig-A",
      result: { summary: "Medical: SENTINEL" },
    });
    expect(sealed).not.toContain("SENTINEL");
    expect(
      await openAgentCommandResult({ key, ...binding, requestSignature: "sig-A", sealed }),
    ).toEqual({ summary: "Medical: SENTINEL" });
    await expect(
      openAgentCommandResult({ key, ...binding, requestSignature: "sig-B", sealed }),
    ).rejects.toThrow();
    await expect(
      openAgentCommandResult({
        key,
        ...binding,
        nonce: "nonce-2",
        requestSignature: "sig-A",
        sealed,
      }),
    ).rejects.toThrow();
    await expect(
      openAgentCommandResult({
        key,
        ...binding,
        command: "state",
        requestSignature: "sig-A",
        sealed,
      }),
    ).rejects.toThrow();
    // A response does not open as a request either.
    await expect(openAgentCommandArgs({ key, ...binding, sealedArgs: sealed })).rejects.toThrow();
  });
});

describe("prepareAgentCommandRequest — the requester", () => {
  it("seals a runtime verb: no plaintext arg in the body, and the envelope verifies sealed", async () => {
    const req = await prepareAgentCommandRequest({
      command: "forget",
      args: "Medical: SENTINEL",
      motebitId: AGENT,
      identityPrivateKey: keys.privateKey,
    });
    expect(req.sealed).toBe(true);
    expect(JSON.stringify(req.body)).not.toContain("SENTINEL");
    expect(req.body.args).toBeUndefined();
    const verdict = await verifyAgentCommandEnvelope({
      envelope: req.body.envelope,
      command: "forget",
      sealedArgs: req.body.sealed_args as string,
      motebitId: AGENT,
      identityPublicKey: keys.publicKey,
    });
    expect(verdict).toEqual({ ok: true, sealed: true });
  });

  it("an expected-sealed verb answered in plaintext is an error, never a result", async () => {
    const req = await prepareAgentCommandRequest({
      command: "state",
      motebitId: AGENT,
      identityPrivateKey: keys.privateKey,
    });
    await expect(req.readReply({ summary: "state: everything" })).rejects.toThrow(/sealed/);
  });

  it("a closed refusal is shown as a refusal, in the requester's own words", async () => {
    const req = await prepareAgentCommandRequest({
      command: "halt",
      motebitId: AGENT,
      identityPrivateKey: keys.privateKey,
    });
    const reply = await req.readReply({ refused: "requires_sealed", summary: "SENTINEL injected" });
    expect(reply).toEqual({
      kind: "refused",
      refusal: "requires_sealed",
      summary: AGENT_COMMAND_REFUSALS.requires_sealed,
    });
  });

  it("opens the runtime's sealed answer", async () => {
    const req = await prepareAgentCommandRequest({
      command: "halt",
      motebitId: AGENT,
      identityPrivateKey: keys.privateKey,
    });
    const envelope = req.body.envelope as { signature: string; nonce: string };
    const answer = await sealAgentCommandResult({
      key,
      motebitId: AGENT,
      command: "halt",
      nonce: envelope.nonce,
      requestSignature: envelope.signature,
      result: { summary: "stopped" },
    });
    expect(await req.readReply(answer)).toEqual({ kind: "result", result: { summary: "stopped" } });
  });

  it("a relay-answered verb goes in the plaintext shape and its answer is read as is", async () => {
    const req = await prepareAgentCommandRequest({
      command: "balance",
      motebitId: AGENT,
      identityPrivateKey: keys.privateKey,
    });
    expect(req.sealed).toBe(false);
    expect(req.body.sealed_args).toBeUndefined();
    expect(await req.readReply({ summary: "$1" })).toEqual({
      kind: "result",
      result: { summary: "$1" },
    });
    expect(agentCommandRefusal("replay").summary).toBe(AGENT_COMMAND_REFUSALS.replay);
  });
});
