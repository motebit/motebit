/**
 * Sealed agent commands — both ends of `spec/signed-request-envelope-v1.md`
 * §11 ("Sealed agent commands").
 *
 * A remote command for a runtime verb carries its arguments as
 * `sealed_args` and is answered as `result: {sealed}`, both AES-256-GCM
 * under the command-frame key (`deriveCommandFrameKey`) with an AAD that
 * binds the ciphertext to its envelope (`agentCommandRequestAad` /
 * `agentCommandResponseAad`, `@motebit/crypto`). The relay forwards both
 * and can read neither: a `forget` keyword, a halt reason, a memory
 * summary or an error text never crosses it in plaintext.
 *
 * Wire form of a sealed value: base64url(nonce ‖ ciphertext ‖ tag), with a
 * 12-byte nonce and a 16-byte tag. Request plaintext:
 * UTF-8 `JCS({args: string | null})`. Response plaintext: UTF-8 JSON of the
 * runtime's answer.
 */
import {
  AGENT_COMMAND_REFUSALS,
  AGENT_COMMAND_RUNTIME_VERBS,
  agentCommandRequestAad,
  agentCommandResponseAad,
  canonicalJson,
  fromBase64Url,
  readAgentCommandRefusal,
  signAgentCommandEnvelope,
  toBase64Url,
  type AgentCommandRefusal,
} from "@motebit/crypto";
import type { SignedRequestEnvelope } from "@motebit/protocol";
import { decryptWithAad, deriveCommandFrameKey, encryptWithAad } from "./aead.js";

const NONCE_BYTES = 12;
const TAG_BYTES = 16;

async function seal(plaintext: string, key: Uint8Array, aad: Uint8Array): Promise<string> {
  const p = await encryptWithAad(new TextEncoder().encode(plaintext), key, aad);
  const out = new Uint8Array(p.nonce.length + p.ciphertext.length + p.tag.length);
  out.set(p.nonce, 0);
  out.set(p.ciphertext, p.nonce.length);
  out.set(p.tag, p.nonce.length + p.ciphertext.length);
  return toBase64Url(out);
}

async function open(sealed: string, key: Uint8Array, aad: Uint8Array): Promise<string> {
  const bytes = fromBase64Url(sealed);
  if (bytes.length < NONCE_BYTES + TAG_BYTES) throw new Error("sealed value is too short");
  const plain = await decryptWithAad(
    {
      nonce: bytes.slice(0, NONCE_BYTES),
      ciphertext: bytes.slice(NONCE_BYTES, bytes.length - TAG_BYTES),
      tag: bytes.slice(bytes.length - TAG_BYTES),
    },
    key,
    aad,
  );
  return new TextDecoder("utf-8", { fatal: true }).decode(plain);
}

interface RequestBinding {
  /** The command-frame key. */
  key: Uint8Array;
  motebitId: string;
  /** The verb — the envelope's `command`. */
  command: string;
  /** The envelope's signed nonce. */
  nonce: string;
}

/** Seal a request's arguments (absent ⇒ `null`) into `sealed_args`. */
export function sealAgentCommandArgs(opts: RequestBinding & { args?: string }): Promise<string> {
  return seal(
    canonicalJson({ args: opts.args ?? null }),
    opts.key,
    agentCommandRequestAad({ motebitId: opts.motebitId, verb: opts.command, nonce: opts.nonce }),
  );
}

/**
 * Open `sealed_args`. Returns the arguments (`undefined` when the requester
 * sent none). Throws when the ciphertext does not open under this binding
 * or its plaintext is not the request shape.
 */
export async function openAgentCommandArgs(
  opts: RequestBinding & { sealedArgs: string },
): Promise<string | undefined> {
  const text = await open(
    opts.sealedArgs,
    opts.key,
    agentCommandRequestAad({ motebitId: opts.motebitId, verb: opts.command, nonce: opts.nonce }),
  );
  const parsed = JSON.parse(text) as unknown;
  if (
    parsed == null ||
    typeof parsed !== "object" ||
    Object.keys(parsed).length !== 1 ||
    !("args" in parsed)
  ) {
    throw new Error("sealed_args did not open to the request shape");
  }
  const args = parsed.args;
  if (args === null) return undefined;
  if (typeof args !== "string") throw new Error("sealed_args did not open to the request shape");
  return args;
}

/** Seal a runtime's whole answer — results and error text alike — as `{sealed}`. */
export async function sealAgentCommandResult(
  opts: RequestBinding & { requestSignature: string; result: unknown },
): Promise<{ sealed: string }> {
  return {
    sealed: await seal(
      JSON.stringify(opts.result ?? null),
      opts.key,
      agentCommandResponseAad({
        motebitId: opts.motebitId,
        verb: opts.command,
        nonce: opts.nonce,
        requestSignature: opts.requestSignature,
      }),
    ),
  };
}

/** Open `result.sealed`. Throws unless it opens for exactly this request. */
export async function openAgentCommandResult(
  opts: RequestBinding & { requestSignature: string; sealed: string },
): Promise<unknown> {
  return JSON.parse(
    await open(
      opts.sealed,
      opts.key,
      agentCommandResponseAad({
        motebitId: opts.motebitId,
        verb: opts.command,
        nonce: opts.nonce,
        requestSignature: opts.requestSignature,
      }),
    ),
  ) as unknown;
}

/** What a requester makes of a command's 200 answer. */
export type AgentCommandReply =
  | { kind: "result"; result: unknown }
  /** A refusal from the closed set; `summary` is the requester's own fixed text. */
  | { kind: "refused"; refusal: AgentCommandRefusal; summary: string };

export interface PreparedAgentCommandRequest {
  /** The POST body: `{command, sealed_args, envelope}` or, for a relay-answered verb, `{command, args?, envelope}`. */
  body: Record<string, unknown>;
  /** Whether the request went sealed (a runtime verb). */
  sealed: boolean;
  /**
   * Read the relay's 200 body. A sealed request expects `{sealed}`; a
   * plaintext answer is accepted only as a refusal from the closed set, and
   * anything else throws — an expected-sealed verb answered in plaintext is
   * an error, never a result.
   */
  readReply(body: unknown): Promise<AgentCommandReply>;
  /**
   * Zero the command-frame key this request holds. `readReply` does it
   * itself; a caller that never reads a reply (a transport failure, a
   * non-2xx) calls this in its `finally`. Idempotent.
   */
  dispose(): void;
}

/**
 * Build a remote command the way every requester must: runtime verbs
 * sealed under the command-frame key with a fresh nonce, every other verb
 * (answered by the relay itself) in the plaintext shape.
 */
export async function prepareAgentCommandRequest(opts: {
  command: string;
  args?: string;
  motebitId: string;
  identityPrivateKey: Uint8Array;
  now?: () => number;
  /** Test seam; a fresh UUID by default. */
  nonce?: string;
}): Promise<PreparedAgentCommandRequest> {
  const nonce = opts.nonce ?? crypto.randomUUID();
  if (!AGENT_COMMAND_RUNTIME_VERBS.includes(opts.command)) {
    const envelope = await signAgentCommandEnvelope({
      command: opts.command,
      ...(opts.args !== undefined ? { args: opts.args } : {}),
      motebitId: opts.motebitId,
      identityPrivateKey: opts.identityPrivateKey,
      ...(opts.now ? { now: opts.now } : {}),
      nonce,
    });
    return {
      body: {
        command: opts.command,
        ...(opts.args !== undefined ? { args: opts.args } : {}),
        envelope,
      },
      sealed: false,
      readReply: (body) => Promise.resolve({ kind: "result", result: body }),
      dispose: () => {},
    };
  }
  const key = deriveCommandFrameKey(opts.identityPrivateKey);
  const dispose = (): void => {
    key.fill(0);
  };
  const binding = { key, motebitId: opts.motebitId, command: opts.command, nonce };
  let sealedArgs: string;
  let envelope: SignedRequestEnvelope;
  try {
    sealedArgs = await sealAgentCommandArgs({
      ...binding,
      ...(opts.args !== undefined ? { args: opts.args } : {}),
    });
    envelope = await signAgentCommandEnvelope({
      command: opts.command,
      sealedArgs,
      motebitId: opts.motebitId,
      identityPrivateKey: opts.identityPrivateKey,
      ...(opts.now ? { now: opts.now } : {}),
      nonce,
    });
  } catch (err: unknown) {
    // A failed seal or signature leaves no key behind.
    dispose();
    throw err;
  }
  return {
    body: { command: opts.command, sealed_args: sealedArgs, envelope },
    sealed: true,
    async readReply(body: unknown): Promise<AgentCommandReply> {
      try {
        return await readSealedReply(body, { ...binding, requestSignature: envelope.signature });
      } finally {
        dispose();
      }
    },
    dispose,
  };
}

async function readSealedReply(
  body: unknown,
  binding: RequestBinding & { requestSignature: string },
): Promise<AgentCommandReply> {
  if (
    body != null &&
    typeof body === "object" &&
    typeof (body as { sealed?: unknown }).sealed === "string"
  ) {
    return {
      kind: "result",
      result: await openAgentCommandResult({
        ...binding,
        sealed: (body as { sealed: string }).sealed,
      }),
    };
  }
  const refusal = readAgentCommandRefusal(body);
  if (refusal != null) {
    return { kind: "refused", refusal, summary: AGENT_COMMAND_REFUSALS[refusal] };
  }
  throw new Error(
    `"${binding.command}" is answered only sealed, and this answer arrived in plaintext — refusing to show it`,
  );
}
