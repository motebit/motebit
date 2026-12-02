/**
 * The one handler for a `command_request` frame the relay forwarded.
 *
 * Both long-lived executors on a machine answer these — `motebit run`
 * and `motebit serve` — and until now each carried its own copy of the
 * sequence: verify the envelope, check the replay guard, execute, reply.
 * Two copies of a security sequence is two places to get it wrong, and
 * `check-relay-frame-origin` found exactly that shape when it had to be
 * taught that one file holds two handlers.
 *
 * It is also what makes the sequence testable. A fake socket that only
 * records payloads proves nothing about what a runtime does with a
 * frame; a harness that calls THIS drives the real verification, the
 * real replay guard and the real command layer, which is where the
 * defects of this arc have actually lived.
 *
 * The sequence itself — verify, refuse the plaintext shape, open
 * `sealed_args`, execute, seal the answer — is `answerAgentCommandFrame`
 * in `@motebit/runtime`, the one every responder on every surface runs
 * (spec/signed-request-envelope-v1.md §11). This file adds the CLI's
 * machine-wide replay guard and the reply.
 *
 * Fail-closed at every step. The relay's word is transport, never
 * authorization: only a `signed-request-envelope@1.0` from this agent's
 * own identity executes, and only its sealed shape.
 */
// From `@motebit/runtime`, never from `@motebit/crypto` directly: an app
// consumes the product vocabulary, and the protocol floor is for
// independent implementers. `check-app-primitives` enforces it.
import {
  answerAgentCommandFrame,
  deriveCommandFrameKey,
  type MotebitRuntime,
} from "@motebit/runtime";

/**
 * The command-frame key from the identity key, read at each frame. Nothing
 * when the key is absent or was zero-filled on shutdown — a key derived
 * from zeros would open nothing, and must not be mistaken for one.
 */
export function commandKeyFrom(
  identityPrivateKey: () => Uint8Array | undefined,
): () => Uint8Array | undefined {
  return () => {
    const key = identityPrivateKey();
    if (key == null || key.length === 0 || key.every((b) => b === 0)) return undefined;
    return deriveCommandFrameKey(key);
  };
}

/** A `command_request` as it arrives on the wire. */
export interface RelayCommandFrame {
  id: string;
  command: string;
  args?: unknown;
  sealed_args?: unknown;
  envelope?: unknown;
}

export interface RelayCommandFrameDeps {
  runtime: MotebitRuntime;
  motebitId: string;
  /**
   * This agent's registered identity public key — the authorization
   * root, and `undefined` when there isn't one yet.
   *
   * Optional on purpose, and refused here rather than at the call site.
   * `motebit serve` carried that guard and the daemon's copy did not;
   * with no key there is nothing to verify an envelope against, and the
   * only safe answer is to reject rather than to trust the relay's
   * forwarding alone. Making it structural means a third caller cannot
   * forget the check the second one remembered.
   */
  identityPublicKey: string | undefined;
  /**
   * The command-frame key (`deriveCommandFrameKey` over the identity
   * private key). Absent ⇒ a sealed command is refused: nothing can be
   * opened, and nothing is answered in plaintext.
   */
  commandKey: () => Uint8Array | undefined;
  /**
   * The replay guard for THIS MACHINE. `motebit run` and `motebit serve`
   * share one, which is why a single envelope must reach a machine once:
   * the second process would reject its own motebit's halt as a replay.
   * Its message is never forwarded — a replay refusal is fixed text.
   */
  checkReplay(signature: string): { accepted: boolean; message?: string };
  /** Send the `command_response` frame back up the socket. */
  reply(payload: string): void;
}

/**
 * Answer one frame. Never throws — a caller that hears nothing cannot
 * tell a crash from a refusal, and a socket that has gone away in the
 * meantime is not a reason to take the process down with it.
 */
export async function handleRelayCommandFrame(
  frame: RelayCommandFrame,
  deps: RelayCommandFrameDeps,
): Promise<void> {
  const result = await answerAgentCommandFrame(frame, {
    runtime: deps.runtime,
    motebitId: deps.motebitId,
    identityPublicKey: deps.identityPublicKey,
    commandKey: deps.commandKey,
    checkReplay: (sig) => deps.checkReplay(sig),
  });
  // The reply is guarded too, so the docstring above stays true. Both
  // call sites `void` this, and the CLI registers no `unhandledRejection`
  // handler — so a throw from `reply` would take the process down while
  // answering a frame.
  try {
    deps.reply(JSON.stringify({ type: "command_response", id: frame.id, result }));
  } catch {
    // Nothing left to say it to.
  }
}
