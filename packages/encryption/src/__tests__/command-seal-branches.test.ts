/**
 * The seal's refusal and option branches (spec/signed-request-envelope-v1.md
 * §11): a `sealed_args` that opens but is not the request shape, a sealed
 * value too short to hold a nonce and tag, the relay-answered (plaintext)
 * verbs with arguments and a clock, an explicit nonce, an empty answer —
 * and the PBKDF2 default's environment branches the module reads at import.
 */
import { describe, expect, it, vi, afterEach } from "vitest";
import {
  agentCommandRequestAad,
  canonicalJson,
  toBase64Url,
  verifyAgentCommandEnvelope,
} from "@motebit/crypto";
import {
  deriveCommandFrameKey,
  encryptWithAad,
  generateKeypair,
  openAgentCommandArgs,
  openAgentCommandResult,
  prepareAgentCommandRequest,
  sealAgentCommandResult,
} from "../index.js";

const M = "mote-branches";

/** Seal an arbitrary plaintext under the REQUEST AAD, as a hostile requester could. */
async function sealRaw(key: Uint8Array, nonce: string, plaintext: string): Promise<string> {
  const p = await encryptWithAad(
    new TextEncoder().encode(plaintext),
    key,
    agentCommandRequestAad({ motebitId: M, verb: "forget", nonce }),
  );
  const out = new Uint8Array(p.nonce.length + p.ciphertext.length + p.tag.length);
  out.set(p.nonce, 0);
  out.set(p.ciphertext, p.nonce.length);
  out.set(p.tag, p.nonce.length + p.ciphertext.length);
  return toBase64Url(out);
}

describe("openAgentCommandArgs refuses what is not the request shape", () => {
  const binding = { motebitId: M, command: "forget", nonce: "n-1" };

  it.each([
    ["not an object", "5"],
    ["null", "null"],
    ["an extra field", canonicalJson({ args: "x", extra: 1 })],
    ["no args field", canonicalJson({ other: "x" })],
    ["args not a string", canonicalJson({ args: 7 })],
  ])("%s", async (_label, plaintext) => {
    const kp = await generateKeypair();
    const key = deriveCommandFrameKey(kp.privateKey);
    const sealedArgs = await sealRaw(key, "n-1", plaintext);
    await expect(openAgentCommandArgs({ key, ...binding, sealedArgs })).rejects.toThrow(
      /request shape/,
    );
  });

  it("a sealed value too short to hold a nonce and a tag", async () => {
    const kp = await generateKeypair();
    const key = deriveCommandFrameKey(kp.privateKey);
    await expect(
      openAgentCommandArgs({ key, ...binding, sealedArgs: toBase64Url(new Uint8Array(20)) }),
    ).rejects.toThrow(/too short/);
  });
});

describe("prepareAgentCommandRequest options", () => {
  it("a relay-answered verb carries its args in the plaintext shape, signed at the given time", async () => {
    const kp = await generateKeypair();
    const req = await prepareAgentCommandRequest({
      command: "discover",
      args: "web_search",
      motebitId: M,
      identityPrivateKey: kp.privateKey,
      now: () => 1_700_000_000_000,
    });
    expect(req.sealed).toBe(false);
    expect(req.body.args).toBe("web_search");
    expect((req.body.envelope as { ts: number }).ts).toBe(1_700_000_000_000);
    req.dispose();
    const verdict = await verifyAgentCommandEnvelope({
      envelope: req.body.envelope,
      command: "discover",
      args: "web_search",
      motebitId: M,
      identityPublicKey: kp.publicKey,
      now: 1_700_000_000_000,
    });
    expect(verdict).toEqual({ ok: true });
  });

  it("a sealed verb with an explicit nonce and clock, and an empty answer", async () => {
    const kp = await generateKeypair();
    const req = await prepareAgentCommandRequest({
      command: "state",
      motebitId: M,
      identityPrivateKey: kp.privateKey,
      now: () => 1_700_000_000_000,
      nonce: "fixed-nonce",
    });
    const env = req.body.envelope as { nonce: string; signature: string; ts: number };
    expect(env.nonce).toBe("fixed-nonce");
    expect(env.ts).toBe(1_700_000_000_000);
    // A runtime that answered nothing (an unknown verb) seals `null`.
    const answer = await sealAgentCommandResult({
      key: deriveCommandFrameKey(kp.privateKey),
      motebitId: M,
      command: "state",
      nonce: "fixed-nonce",
      requestSignature: env.signature,
      result: undefined,
    });
    expect(
      await openAgentCommandResult({
        key: deriveCommandFrameKey(kp.privateKey),
        motebitId: M,
        command: "state",
        nonce: "fixed-nonce",
        requestSignature: env.signature,
        sealed: answer.sealed,
      }),
    ).toBeNull();
    expect(await req.readReply(answer)).toEqual({ kind: "result", result: null });
  });
});

describe("the PBKDF2 default iterations, read from the environment at import", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("an override in a test environment is honoured", async () => {
    vi.stubEnv("MOTEBIT_PBKDF2_ITERATIONS", "1000");
    vi.stubEnv("NODE_ENV", "test");
    vi.resetModules();
    const mod = await import("../index.js");
    const salt = new Uint8Array(16).fill(2);
    expect(await mod.deriveKey("pw", salt)).toEqual(await mod.deriveKey("pw", salt, 1000));
  });

  it("no override ⇒ the 600 000 default", async () => {
    vi.stubEnv("MOTEBIT_PBKDF2_ITERATIONS", "");
    vi.resetModules();
    const mod = await import("../index.js");
    const salt = new Uint8Array(16).fill(3);
    expect(await mod.deriveKey("pw", salt)).toEqual(await mod.deriveKey("pw", salt, 600_000));
  });

  it("no process environment (a browser) ⇒ the 600 000 default", async () => {
    const real = globalThis.process;
    vi.resetModules();
    // Only for the module's import-time read; restored before anything else runs.
    vi.stubGlobal("process", { ...real, env: undefined });
    let mod: typeof import("../index.js");
    try {
      mod = await import("../index.js");
    } finally {
      vi.stubGlobal("process", real);
    }
    const salt = new Uint8Array(16).fill(4);
    expect(await mod.deriveKey("pw", salt)).toEqual(await mod.deriveKey("pw", salt, 600_000));
  });
});
