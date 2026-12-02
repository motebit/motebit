/**
 * `answerAgentCommandFrame` — the one answer every responder gives to a
 * relay-forwarded `command_request` (spec/signed-request-envelope-v1.md §11).
 *
 * What crosses the relay from a runtime is `{sealed}` or one refusal from
 * the closed, content-free set. A plaintext-shape runtime verb (an old
 * requester) is refused with the fixed reply and NOT executed; a frame
 * carrying both `args` and `sealed_args` is refused and not executed; a
 * sealed one executes only the decrypted arguments, and its answer —
 * error text included — is sealed.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import {
  AGENT_COMMAND_REFUSALS,
  agentCommandRefusal,
  generateKeypair,
  bytesToHex,
  signAgentCommandEnvelope,
  type KeyPair,
} from "@motebit/crypto";
import {
  deriveCommandFrameKey,
  openAgentCommandResult,
  prepareAgentCommandRequest,
} from "@motebit/encryption";

const executed = vi.hoisted(() => ({
  calls: [] as Array<{ command: string; args: string | undefined }>,
  behaviour: "ok" as "ok" | "throw" | "unsealable",
}));
vi.mock("../commands/index.js", () => ({
  executeRemoteCommand: (_rt: unknown, command: string, args?: string) => {
    executed.calls.push({ command, args });
    if (executed.behaviour === "throw") {
      return Promise.reject(new Error("Medical: SENTINEL-ERROR"));
    }
    // A result JSON cannot carry: sealing it throws.
    if (executed.behaviour === "unsealable") return Promise.resolve({ n: BigInt(1) });
    return Promise.resolve({ summary: `ran ${command} with Medical: ${args ?? "none"}` });
  },
}));

import { answerAgentCommandFrame } from "../commands/remote-frame.js";
import { CommandReplayGuard } from "../command-replay-guard.js";

const AGENT = "mote-frame-1";
const runtime = {} as never;
let keys: KeyPair;
let pubHex: string;

beforeAll(async () => {
  keys = await generateKeypair();
  pubHex = bytesToHex(keys.publicKey);
});
beforeEach(() => {
  executed.calls.length = 0;
  executed.behaviour = "ok";
});

function deps(over: Partial<Parameters<typeof answerAgentCommandFrame>[1]> = {}) {
  return {
    runtime,
    motebitId: AGENT,
    identityPublicKey: pubHex,
    commandKey: () => deriveCommandFrameKey(keys.privateKey),
    checkReplay: () => ({ accepted: true }),
    ...over,
  };
}

async function sealedFrame(command: string, args?: string) {
  const req = await prepareAgentCommandRequest({
    command,
    ...(args !== undefined ? { args } : {}),
    motebitId: AGENT,
    identityPrivateKey: keys.privateKey,
  });
  return {
    frame: { id: "f-1", ...req.body } as Record<string, unknown> & { id: string; command: string },
    req,
  };
}

describe("answerAgentCommandFrame — sealed", () => {
  it("executes only the decrypted args, and seals the answer (no Medical text in the reply)", async () => {
    const { frame, req } = await sealedFrame("forget", "SENTINEL-ARG");
    const result = await answerAgentCommandFrame(frame, deps());
    expect(executed.calls).toEqual([{ command: "forget", args: "SENTINEL-ARG" }]);
    expect(JSON.stringify(result)).not.toMatch(/SENTINEL|Medical/);
    expect(Object.keys(result)).toEqual(["sealed"]);
    expect(await req.readReply(result)).toEqual({
      kind: "result",
      result: { summary: "ran forget with Medical: SENTINEL-ARG" },
    });
  });

  it("an execution error is sealed too — never plaintext text", async () => {
    executed.behaviour = "throw";
    const { frame, req } = await sealedFrame("state");
    const result = await answerAgentCommandFrame(frame, deps());
    expect(JSON.stringify(result)).not.toContain("SENTINEL");
    const reply = await req.readReply(result);
    expect(reply).toEqual({
      kind: "result",
      result: { summary: "Error: Medical: SENTINEL-ERROR" },
    });
  });

  it("the answer is bound to the request's signature — it does not open for another", async () => {
    const { frame } = await sealedFrame("state");
    const result = (await answerAgentCommandFrame(frame, deps())) as { sealed: string };
    const env = frame.envelope as { nonce: string };
    await expect(
      openAgentCommandResult({
        key: deriveCommandFrameKey(keys.privateKey),
        motebitId: AGENT,
        command: "state",
        nonce: env.nonce,
        requestSignature: "another-signature",
        sealed: result.sealed,
      }),
    ).rejects.toThrow();
  });
});

describe("answerAgentCommandFrame — refusals (the closed set)", () => {
  it("an OLD requester's plaintext-shape halt is refused with the fixed reply, and NOT executed", async () => {
    const envelope = await signAgentCommandEnvelope({
      command: "halt",
      args: "going out",
      motebitId: AGENT,
      identityPrivateKey: keys.privateKey,
    });
    const result = await answerAgentCommandFrame(
      { id: "f", command: "halt", args: "going out", envelope },
      deps(),
    );
    expect(result).toEqual({
      refused: "requires_sealed",
      summary: "this device requires sealed commands; update the requesting client",
    });
    expect(executed.calls).toEqual([]);
  });

  it("a frame carrying both args and sealed_args is refused and not executed", async () => {
    const { frame } = await sealedFrame("halt", "x");
    const result = await answerAgentCommandFrame({ ...frame, args: "plaintext" }, deps());
    expect(result).toEqual({
      refused: "envelope_invalid",
      summary: AGENT_COMMAND_REFUSALS.envelope_invalid,
    });
    expect(executed.calls).toEqual([]);
  });

  it("a replay refusal is fixed text — the guard's message never crosses", async () => {
    const { frame } = await sealedFrame("halt");
    const result = await answerAgentCommandFrame(
      frame,
      deps({ checkReplay: () => ({ accepted: false, message: "SENTINEL store error" }) as never }),
    );
    expect(result).toEqual({ refused: "replay", summary: AGENT_COMMAND_REFUSALS.replay });
    expect(executed.calls).toEqual([]);
  });

  it("no command key ⇒ no_key, nothing executed", async () => {
    const { frame } = await sealedFrame("halt");
    const result = await answerAgentCommandFrame(frame, deps({ commandKey: () => undefined }));
    expect(result).toEqual({ refused: "no_key", summary: AGENT_COMMAND_REFUSALS.no_key });
    expect(executed.calls).toEqual([]);
  });

  it("sealed_args that do not open under this identity's key ⇒ envelope_invalid", async () => {
    const other = await generateKeypair();
    const { frame } = await sealedFrame("halt", "x");
    const result = await answerAgentCommandFrame(
      frame,
      deps({ commandKey: () => deriveCommandFrameKey(other.privateKey) }),
    );
    expect(result).toEqual({
      refused: "envelope_invalid",
      summary: AGENT_COMMAND_REFUSALS.envelope_invalid,
    });
    expect(executed.calls).toEqual([]);
  });
});

describe("answerAgentCommandFrame — args beside sealed_args", () => {
  it("`args: null` beside sealed_args is absent: the sealed command runs on its decrypted args", async () => {
    const { frame, req } = await sealedFrame("forget", "SENTINEL-ARG");
    const result = await answerAgentCommandFrame({ ...frame, args: null }, deps());
    expect(executed.calls).toEqual([{ command: "forget", args: "SENTINEL-ARG" }]);
    expect((await req.readReply(result)).kind).toBe("result");
  });

  it("any non-null args beside sealed_args is refused and not executed", async () => {
    for (const args of [5, "", { x: 1 }]) {
      const { frame } = await sealedFrame("halt");
      const result = await answerAgentCommandFrame({ ...frame, args }, deps());
      expect(result).toEqual(agentCommandRefusal("envelope_invalid"));
    }
    expect(executed.calls).toEqual([]);
  });
});

describe("answerAgentCommandFrame — the command key is zeroed on every path", () => {
  async function run(over: { behaviour?: typeof executed.behaviour; wrongKey?: boolean } = {}) {
    executed.behaviour = over.behaviour ?? "ok";
    const other = over.wrongKey ? await generateKeypair() : null;
    const handed: Uint8Array[] = [];
    const { frame } = await sealedFrame("state");
    const result = await answerAgentCommandFrame(
      frame,
      deps({
        commandKey: () => {
          const k = deriveCommandFrameKey((other ?? keys).privateKey);
          handed.push(k);
          return k;
        },
      }),
    );
    expect(handed).toHaveLength(1);
    expect(handed[0]!.every((b) => b === 0)).toBe(true);
    return result;
  }

  it("after a sealed answer", async () => {
    expect(Object.keys(await run())).toEqual(["sealed"]);
  });

  it("when sealed_args does not open", async () => {
    expect(await run({ wrongKey: true })).toEqual(agentCommandRefusal("envelope_invalid"));
  });

  it("when sealing the answer throws", async () => {
    expect(await run({ behaviour: "unsealable" })).toEqual(agentCommandRefusal("envelope_invalid"));
  });
});

/**
 * The replay key is the CANONICAL signature, not the string that arrived:
 * base64url decoding accepts many spellings of one 64-byte signature, and
 * each verifies. A relay that re-spells a captured sealed resume must meet
 * "replay", never a second execution.
 */
describe("answerAgentCommandFrame — a re-spelled signature is the same envelope", () => {
  /** A different final character that decodes to the same 64 bytes. */
  function sameBytesLastChar(sig: string): string {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const bytes = (x: string) => Buffer.from(x, "base64url").toString("hex");
    for (const c of alphabet) {
      const candidate = sig.slice(0, -1) + c;
      if (c !== sig.at(-1) && bytes(candidate) === bytes(sig)) return candidate;
    }
    throw new Error("no alternative spelling");
  }

  const SPELLINGS: Array<[string, (sig: string) => string]> = [
    ["trailing ==", (sig) => sig + "=="],
    ["a changed last character", sameBytesLastChar],
    ["embedded whitespace", (sig) => sig.slice(0, 20) + " " + sig.slice(20)],
  ];

  for (const [label, respell] of SPELLINGS) {
    it(`${label} => replay, and the verb runs once`, async () => {
      const guard = new CommandReplayGuard();
      const d = deps({ checkReplay: (key: string) => guard.check(key) });
      const { frame } = await sealedFrame("resume");
      expect(Object.keys(await answerAgentCommandFrame(frame, d))).toEqual(["sealed"]);
      const env = frame.envelope as { signature: string };
      const respelled = { ...frame, envelope: { ...env, signature: respell(env.signature) } };
      expect(await answerAgentCommandFrame(respelled, d)).toEqual(agentCommandRefusal("replay"));
      expect(executed.calls).toHaveLength(1);
    });
  }
});
