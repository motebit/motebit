/**
 * Sealed agent commands — the envelope half (spec/signed-request-envelope-v1.md §11).
 *
 * The load-bearing property is H-A: a sealed request must be REFUSED by a
 * verifier that predates sealing, not executed with ciphertext as its
 * argument. That holds only because the audience changes AND the payload
 * key changes; a sealed text carried in `args` under the plain audience
 * would verify at an old responder. The "old verifier" here is exactly
 * main's check: `verifyRequestEnvelope` against `agent-command/{id}` over
 * `{command, args}`.
 */
import { createHash } from "node:crypto";
import { describe, expect, it, beforeAll } from "vitest";
import {
  agentCommandAudience,
  agentCommandPayload,
  agentCommandRequestAad,
  agentCommandResponseAad,
  agentCommandSealedAudience,
  agentCommandSealedPayload,
  readAgentCommandRefusal,
  agentCommandRefusal,
  AGENT_COMMAND_REFUSALS,
  signAgentCommandEnvelope,
  verifyAgentCommandEnvelope,
} from "../agent-command.js";
import { signRequestEnvelope, verifyRequestEnvelope } from "../artifacts.js";
import { generateKeypair, type KeyPair } from "../signing.js";

const AGENT = "36080ffe-seal-8000-a000-00000000000a";
const SEALED = "c2VhbGVkLWNpcGhlcnRleHQ"; // stands in for base64url ciphertext

let keys: KeyPair;
beforeAll(async () => {
  keys = await generateKeypair();
});

/** Main's responder check, verbatim: plain audience over `{command, args}`. */
async function oldVerifierAccepts(
  envelope: unknown,
  command: string,
  args: string | undefined,
): Promise<boolean> {
  return verifyRequestEnvelope(envelope as never, keys.publicKey, {
    payload: agentCommandPayload(command, args),
    expectedAud: agentCommandAudience(AGENT),
  });
}

describe("sealed shape — audience and payload", () => {
  it("signs a sealed command under agent-command-sealed/{id} over {command, sealed_args}", async () => {
    const envelope = await signAgentCommandEnvelope({
      command: "halt",
      sealedArgs: SEALED,
      motebitId: AGENT,
      identityPrivateKey: keys.privateKey,
      nonce: "n-1",
    });
    expect(envelope.aud).toBe(agentCommandSealedAudience(AGENT));
    expect(envelope.aud).toBe(`agent-command-sealed/${AGENT}`);
    expect(agentCommandSealedPayload("halt", SEALED)).toEqual({
      command: "halt",
      sealed_args: SEALED,
    });
    const verdict = await verifyAgentCommandEnvelope({
      envelope,
      command: "halt",
      sealedArgs: SEALED,
      motebitId: AGENT,
      identityPublicKey: keys.publicKey,
    });
    expect(verdict).toEqual({ ok: true, sealed: true });
  });

  it("an OLD responder rejects a sealed halt on audience — it never runs halt with ciphertext as the reason", async () => {
    const envelope = await signAgentCommandEnvelope({
      command: "halt",
      sealedArgs: SEALED,
      motebitId: AGENT,
      identityPrivateKey: keys.privateKey,
      nonce: "n-2",
    });
    // The frame an old responder sees: the relay forwards `sealed_args`, and
    // an old handler reads only `args` — absent, or the ciphertext if a
    // client put it there. Neither verifies.
    expect(await oldVerifierAccepts(envelope, "halt", undefined)).toBe(false);
    expect(await oldVerifierAccepts(envelope, "halt", SEALED)).toBe(false);
  });

  it("the plain shape still verifies as plain (verdict carries no `sealed`)", async () => {
    const envelope = await signAgentCommandEnvelope({
      command: "state",
      motebitId: AGENT,
      identityPrivateKey: keys.privateKey,
    });
    const verdict = await verifyAgentCommandEnvelope({
      envelope,
      command: "state",
      motebitId: AGENT,
      identityPublicKey: keys.publicKey,
    });
    expect(verdict).toEqual({ ok: true });
  });
});

describe("exactly one of args / sealed_args, chosen by the audience", () => {
  it("rejects a sealed envelope whose frame also carries args", async () => {
    const envelope = await signAgentCommandEnvelope({
      command: "forget",
      sealedArgs: SEALED,
      motebitId: AGENT,
      identityPrivateKey: keys.privateKey,
      nonce: "n-3",
    });
    const verdict = await verifyAgentCommandEnvelope({
      envelope,
      command: "forget",
      args: "plaintext-keyword",
      sealedArgs: SEALED,
      motebitId: AGENT,
      identityPublicKey: keys.publicKey,
    });
    expect(verdict.ok).toBe(false);
  });

  it("rejects a sealed envelope whose frame carries only args", async () => {
    const envelope = await signAgentCommandEnvelope({
      command: "forget",
      sealedArgs: SEALED,
      motebitId: AGENT,
      identityPrivateKey: keys.privateKey,
      nonce: "n-4",
    });
    const verdict = await verifyAgentCommandEnvelope({
      envelope,
      command: "forget",
      args: SEALED,
      motebitId: AGENT,
      identityPublicKey: keys.publicKey,
    });
    expect(verdict.ok).toBe(false);
  });

  it("rejects a plain envelope whose frame carries sealed_args", async () => {
    const envelope = await signAgentCommandEnvelope({
      command: "forget",
      args: "kw",
      motebitId: AGENT,
      identityPrivateKey: keys.privateKey,
    });
    const verdict = await verifyAgentCommandEnvelope({
      envelope,
      command: "forget",
      args: "kw",
      sealedArgs: SEALED,
      motebitId: AGENT,
      identityPublicKey: keys.publicKey,
    });
    expect(verdict.ok).toBe(false);
  });

  it("the signer refuses both, and a sealed command without a nonce", async () => {
    await expect(
      signAgentCommandEnvelope({
        command: "halt",
        args: "x",
        sealedArgs: SEALED,
        motebitId: AGENT,
        identityPrivateKey: keys.privateKey,
        nonce: "n",
      }),
    ).rejects.toThrow(/exactly one/);
    await expect(
      signAgentCommandEnvelope({
        command: "halt",
        sealedArgs: SEALED,
        motebitId: AGENT,
        identityPrivateKey: keys.privateKey,
      }),
    ).rejects.toThrow(/nonce/);
  });

  it("a sealed envelope with no nonce is rejected, even correctly signed", async () => {
    // Signed directly, past the helper's refusal: the verifier must hold
    // the rule on its own.
    const envelope = await signRequestEnvelope(
      agentCommandSealedPayload("halt", SEALED),
      { motebit_id: AGENT, ts: Date.now(), aud: agentCommandSealedAudience(AGENT) },
      keys.privateKey,
    );
    const verdict = await verifyAgentCommandEnvelope({
      envelope,
      command: "halt",
      sealedArgs: SEALED,
      motebitId: AGENT,
      identityPublicKey: keys.publicKey,
    });
    expect(verdict).toMatchObject({ ok: false });
    expect(verdict.ok === false && verdict.reason).toMatch(/nonce/);
  });

  it("rejects sealed_args swapped after signing", async () => {
    const envelope = await signAgentCommandEnvelope({
      command: "halt",
      sealedArgs: SEALED,
      motebitId: AGENT,
      identityPrivateKey: keys.privateKey,
      nonce: "n-5",
    });
    const verdict = await verifyAgentCommandEnvelope({
      envelope,
      command: "halt",
      sealedArgs: SEALED + "A",
      motebitId: AGENT,
      identityPublicKey: keys.publicKey,
    });
    expect(verdict.ok).toBe(false);
  });
});

describe("AAD", () => {
  const dec = (b: Uint8Array) => new TextDecoder().decode(b);

  it("the request AAD is JCS{v, motebit_id, verb, direction:req, envelope_nonce}", () => {
    expect(dec(agentCommandRequestAad({ motebitId: AGENT, verb: "halt", nonce: "n" }))).toBe(
      `{"direction":"req","envelope_nonce":"n","motebit_id":"${AGENT}","v":1,"verb":"halt"}`,
    );
  });

  it("the response AAD adds the request's signature digest and differs by direction", () => {
    const resp = dec(
      agentCommandResponseAad({
        motebitId: AGENT,
        verb: "halt",
        nonce: "n",
        requestSignature: "sig",
      }),
    );
    expect(resp).toBe(
      `{"direction":"resp","envelope_nonce":"n","motebit_id":"${AGENT}","request_envelope_sig_digest":"${createHash("sha256").update("sig", "utf8").digest("hex")}","v":1,"verb":"halt"}`,
    );
    const other = dec(
      agentCommandResponseAad({
        motebitId: AGENT,
        verb: "halt",
        nonce: "n",
        requestSignature: "sig2",
      }),
    );
    expect(other).not.toBe(resp);
  });
});

describe("the closed set of plaintext refusals", () => {
  it("reads every coded refusal, and the fixed reasons of pre-sealing verifiers", () => {
    for (const code of Object.keys(AGENT_COMMAND_REFUSALS)) {
      expect(readAgentCommandRefusal(agentCommandRefusal(code as never))).toBe(code);
    }
    expect(
      readAgentCommandRefusal({
        summary:
          "command_request rejected: envelope verification failed (signature, audience, freshness, or payload digest)",
      }),
    ).toBe("envelope_invalid");
  });

  it("anything else is not a refusal", () => {
    expect(readAgentCommandRefusal({ summary: "Stopped. Medical: SENTINEL" })).toBeNull();
    expect(readAgentCommandRefusal({ refused: "made_up", summary: "x" })).toBeNull();
    expect(readAgentCommandRefusal(null)).toBeNull();
  });
});
