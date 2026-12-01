/**
 * The one answer to a relay-forwarded `command_request`, for every
 * responder: the CLI daemon and `serve`, desktop, mobile, web, spatial.
 *
 * Five surfaces each carried their own copy of "verify, execute, reply",
 * and sealing adds three steps that must be identical everywhere: open
 * `sealed_args`, refuse the plaintext shape, seal the answer. Five copies
 * of a confidentiality sequence is five places for a surface to forward
 * a memory summary or an error text through the relay in plaintext, so
 * the sequence lives here and each surface hands it a frame.
 *
 * What it returns is the `result` of the `command_response` — either
 * `{sealed}` (everything a runtime says, results and error text alike) or
 * one refusal from the closed, content-free set
 * (`AGENT_COMMAND_REFUSALS`). Never throws.
 *
 * `spec/signed-request-envelope-v1.md` §11.
 */
import {
  agentCommandRefusal,
  bytesToHex,
  fromBase64Url,
  verifyAgentCommandEnvelope,
  type AgentCommandRefusalResult,
} from "@motebit/crypto";
import { openAgentCommandArgs, sealAgentCommandResult } from "@motebit/encryption";
import type { MotebitRuntime } from "../index.js";
import { executeRemoteCommand } from "./index.js";

/** A `command_request` as it arrives on the wire — untrusted. */
export interface AgentCommandFrame {
  id: string;
  command: string;
  args?: unknown;
  sealed_args?: unknown;
  envelope?: unknown;
}

export interface AnswerAgentCommandDeps {
  runtime: MotebitRuntime;
  motebitId: string;
  /** This agent's registered identity public key (hex). Absent ⇒ refused `no_key`. */
  identityPublicKey: string | undefined;
  /**
   * The command-frame key (`deriveCommandFrameKey` over the identity
   * private key), read per frame so a surface need not hold it. Absent ⇒
   * a sealed command is refused `no_key`: nothing can be opened.
   *
   * Each call hands over a FRESH buffer: this function owns it and zeroes
   * it before it returns, on every path, a throw included.
   */
  commandKey: () => Promise<Uint8Array | undefined> | Uint8Array | undefined;
  /**
   * This responder's replay guard — required, so no surface can answer
   * without one. Called only after the envelope verified, with
   * `agentCommandReplayKey(envelope)` — the canonical signature bytes and
   * the signed nonce, so no re-spelling of one signature passes as new. Its
   * message is never forwarded: a replay refusal is fixed text.
   *
   * How wide "single-use" is, is the guard's: the CLI's is shared by
   * `motebit run` and `motebit serve` and durable; desktop, mobile, web and
   * spatial hold an in-memory one per process (see each surface).
   */
  checkReplay: (signature: string) => { accepted: boolean };
}

/**
 * The key an envelope is remembered by: the CANONICAL signature bytes, never
 * the string that arrived. The base64url decoder the verifier uses accepts
 * many spellings of one 64-byte signature (trailing `==`, a final character
 * whose unused bits differ, embedded whitespace), and each verifies; keyed on
 * the raw string, a relay replayed a captured sealed `resume` by appending
 * `==`. Decoded and hex-encoded, every spelling is one key. The signed nonce
 * (required on a sealed envelope) is added beside it.
 */
export function agentCommandReplayKey(envelope: { signature: string; nonce?: unknown }): string {
  const canonical = bytesToHex(fromBase64Url(envelope.signature.replace(/\s+/g, "")));
  return typeof envelope.nonce === "string"
    ? `sig:${canonical}|nonce:${envelope.nonce}`
    : `sig:${canonical}`;
}

/** The `result` a responder sends back for a frame. */
export type AgentCommandFrameResult = { sealed: string } | AgentCommandRefusalResult;

export async function answerAgentCommandFrame(
  frame: AgentCommandFrame,
  deps: AnswerAgentCommandDeps,
): Promise<AgentCommandFrameResult> {
  try {
    const key = deps.identityPublicKey;
    if (key == null || key === "") return agentCommandRefusal("no_key");

    const args = frame.args;
    const sealedArgs = frame.sealed_args;
    if (
      (args !== undefined && args !== null && typeof args !== "string") ||
      (sealedArgs !== undefined && sealedArgs !== null && typeof sealedArgs !== "string")
    ) {
      return agentCommandRefusal("envelope_invalid");
    }
    const verdict = await verifyAgentCommandEnvelope({
      envelope: frame.envelope,
      command: frame.command,
      ...(typeof args === "string" ? { args } : {}),
      ...(typeof sealedArgs === "string" ? { sealedArgs } : {}),
      motebitId: deps.motebitId,
      identityPublicKey: key,
    });
    if (!verdict.ok) return agentCommandRefusal("envelope_invalid");

    // The plaintext shape is refused for every runtime verb, and the verb
    // is not executed: its arguments, and the answer, would cross the
    // relay readable. Refused BEFORE the replay guard, so it consumes
    // nothing.
    if (verdict.sealed !== true) return agentCommandRefusal("requires_sealed");

    const envelope = frame.envelope as { signature: string; nonce: string };

    // An envelope is single-use for this responder (its replay guard).
    // Without it a relay could replay a captured halt — or a resume.
    if (!deps.checkReplay(agentCommandReplayKey(envelope)).accepted) {
      return agentCommandRefusal("replay");
    }

    const commandKey = await deps.commandKey();
    if (commandKey == null || commandKey.length === 0) return agentCommandRefusal("no_key");
    try {
      return await answerOpened(frame, deps, envelope, commandKey, sealedArgs as string);
    } finally {
      // The key is this frame's alone: zeroed on every path, a throw included.
      commandKey.fill(0);
    }
  } catch {
    // A fault in verification or sealing itself. Fixed text: whatever it
    // was must not cross the relay readable.
    return agentCommandRefusal("envelope_invalid");
  }
}

/** Open, execute, seal — under a key the caller zeroes. */
async function answerOpened(
  frame: AgentCommandFrame,
  deps: AnswerAgentCommandDeps,
  envelope: { signature: string; nonce: string },
  commandKey: Uint8Array,
  sealedArgs: string,
): Promise<AgentCommandFrameResult> {
  const binding = {
    key: commandKey,
    motebitId: deps.motebitId,
    command: frame.command,
    nonce: envelope.nonce,
  };
  let opened: string | undefined;
  try {
    opened = await openAgentCommandArgs({ ...binding, sealedArgs });
  } catch {
    return agentCommandRefusal("envelope_invalid");
  }

  // From here every word is sealed — an error included.
  let result: unknown;
  try {
    // `origin: "remote"` is recorded, never trusted: the envelope above
    // is the authorization.
    result = await executeRemoteCommand(deps.runtime, frame.command, opened);
  } catch (err: unknown) {
    result = { summary: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
  return await sealAgentCommandResult({
    ...binding,
    requestSignature: envelope.signature,
    result,
  });
}
