/**
 * Agent-command envelope convention — the first consumer binding of
 * `signed-request-envelope@1.0` (spec §2's free-form `aud` with the
 * `{host}/{route}` convention): remote `command_request` ingress.
 *
 * A remote command targeting an agent is signed by the agent's OWN
 * identity (v1: only the identity that owns an agent may command it),
 * audience-bound to the target so an envelope signed for agent A
 * replays as garbage at agent B, and digest-bound to the exact
 * `{command, args}` payload. The relay verifies at ingress as defense
 * in depth and forwards the envelope verbatim; every consuming surface
 * re-verifies fail-closed against its own registered identity key —
 * the relay is a convenience layer, never the trust root
 * (`docs/doctrine/daemon-desktop-unification.md` increment 4).
 */
import type { SignedRequestEnvelope } from "@motebit/protocol";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import { signRequestEnvelope, verifyRequestEnvelope } from "./artifacts.js";
import { bytesToHex, canonicalJson, hexToBytes } from "./signing.js";

/** Audience for commands targeting one agent — exact-match per §4 step 3. */
export function agentCommandAudience(targetMotebitId: string): string {
  return `agent-command/${targetMotebitId}`;
}

/**
 * Audience for a SEALED command targeting one agent
 * (`spec/signed-request-envelope-v1.md` §11, "Sealed agent commands").
 *
 * A different audience, not a flag inside the payload: a verifier that
 * predates sealing matches `agent-command/{id}` exactly and so REJECTS a
 * sealed envelope on audience, instead of running the verb with the
 * ciphertext as its argument. The responder enforces that
 * cryptographically, so it holds even when a relay misroutes.
 */
export function agentCommandSealedAudience(targetMotebitId: string): string {
  return `agent-command-sealed/${targetMotebitId}`;
}

/** Canonical detached payload for a SEALED command envelope. */
export function agentCommandSealedPayload(
  command: string,
  sealed_args: string,
): { command: string; sealed_args: string } {
  return { command, sealed_args };
}

/**
 * The capability a responder announces on connect when it answers sealed
 * commands. The relay routes a sealed request only to a peer announcing
 * it, and otherwise answers "device needs update" (nothing delivered).
 * Routing for the user's sake, not safety: the audience above is what
 * refuses a sealed request at an old responder.
 */
export const AGENT_COMMAND_SEALED_CAPABILITY = "sealed_commands" as const;

/**
 * Verbs a runtime answers. A requester seals exactly these; the relay
 * answers every other verb itself (relay-side reads, informational verbs,
 * `mcp`) and never needs one sealed.
 */
export const AGENT_COMMAND_RUNTIME_VERBS: readonly string[] = Object.freeze([
  "state",
  "model",
  "tools",
  "memories",
  "graph",
  "curious",
  "forget",
  "audit",
  "gradient",
  "reflect",
  "summarize",
  "approvals",
  "conversations",
  "runs",
  "halt",
  "resume",
  "halt-status",
]);

/**
 * The closed set of plaintext refusals a responder may send for a runtime
 * verb. Each is fixed text with no content in it: everything else a
 * runtime returns travels inside `result.sealed`. A requester shows the
 * text it holds for the code, never text that arrived on the wire.
 */
export const AGENT_COMMAND_REFUSALS = Object.freeze({
  envelope_invalid: "command_request rejected: envelope invalid",
  replay: "command_request rejected: replay",
  no_key: "command_request rejected: no key to verify or open this command",
  requires_sealed: "this device requires sealed commands; update the requesting client",
  device_needs_update:
    "device needs update: no connected runtime answers sealed commands — nothing was delivered, so nothing was stopped or decided",
} as const);

export type AgentCommandRefusal = keyof typeof AGENT_COMMAND_REFUSALS;

/** A plaintext refusal as it travels in `command_response.result`. */
export interface AgentCommandRefusalResult {
  refused: AgentCommandRefusal;
  summary: string;
}

/** Build the one plaintext reply a runtime may send for a runtime verb. */
export function agentCommandRefusal(code: AgentCommandRefusal): AgentCommandRefusalResult {
  return { refused: code, summary: AGENT_COMMAND_REFUSALS[code] };
}

/** Fixed rejection texts of pre-sealing verifiers, mapped onto the closed set. */
const LEGACY_REFUSAL_SUMMARIES: Readonly<Record<string, AgentCommandRefusal>> = Object.freeze({
  "command_request rejected: missing signed-request-envelope@1.0 (unsigned remote commands are not accepted)":
    "envelope_invalid",
  "command_request rejected: envelope identity is not this agent's identity": "envelope_invalid",
  "command_request rejected: envelope verification failed (signature, audience, freshness, or payload digest)":
    "envelope_invalid",
  "command_request rejected: no registered identity public key to verify against": "no_key",
});

/**
 * Read a plaintext reply as a refusal from the closed set, or `null`.
 * Accepts the coded shape above, and the fixed reasons a responder that
 * predates sealing sends when it rejects a sealed envelope on audience.
 */
export function readAgentCommandRefusal(result: unknown): AgentCommandRefusal | null {
  if (result == null || typeof result !== "object") return null;
  const r = result as { refused?: unknown; summary?: unknown };
  if (
    typeof r.refused === "string" &&
    Object.prototype.hasOwnProperty.call(AGENT_COMMAND_REFUSALS, r.refused)
  ) {
    return r.refused as AgentCommandRefusal;
  }
  if (typeof r.summary === "string" && Object.keys(r).length === 1) {
    return Object.prototype.hasOwnProperty.call(LEGACY_REFUSAL_SUMMARIES, r.summary)
      ? LEGACY_REFUSAL_SUMMARIES[r.summary]!
      : null;
  }
  return null;
}

/**
 * Additional authenticated data for a sealed REQUEST's `sealed_args`:
 * `JCS({v:1, motebit_id, verb, direction:"req", envelope_nonce})`. The
 * envelope signature covers the ciphertext, so it cannot be in its own
 * AAD; the requester-chosen, signed nonce binds the ciphertext to this
 * one envelope instead. The relay-minted frame id is never used: it is
 * never returned to the requester.
 */
export function agentCommandRequestAad(opts: {
  motebitId: string;
  verb: string;
  nonce: string;
}): Uint8Array {
  return new TextEncoder().encode(
    canonicalJson({
      v: 1,
      motebit_id: opts.motebitId,
      verb: opts.verb,
      direction: "req",
      envelope_nonce: opts.nonce,
    }),
  );
}

/**
 * Additional authenticated data for a sealed RESPONSE (`result.sealed`):
 * the request's fields with `direction:"resp"` plus
 * `request_envelope_sig_digest` (hex SHA-256 of the UTF-8 bytes of the
 * request envelope's `signature`), so an answer opens only for the
 * request it answers.
 */
export function agentCommandResponseAad(opts: {
  motebitId: string;
  verb: string;
  nonce: string;
  requestSignature: string;
}): Uint8Array {
  return new TextEncoder().encode(
    canonicalJson({
      v: 1,
      motebit_id: opts.motebitId,
      verb: opts.verb,
      direction: "resp",
      envelope_nonce: opts.nonce,
      request_envelope_sig_digest: bytesToHex(
        nobleSha256(new TextEncoder().encode(opts.requestSignature)),
      ),
    }),
  );
}

/**
 * Canonical detached payload for a command envelope. Absent `args`
 * normalizes to `null` so signer and verifier hash identical bytes.
 */
export function agentCommandPayload(
  command: string,
  args?: string,
): { command: string; args: string | null } {
  return { command, args: args ?? null };
}

/**
 * Sign a remote command for the given agent (v1: signer == target identity).
 *
 * With `sealedArgs` the envelope is the SEALED shape: audience
 * `agent-command-sealed/{id}`, payload `{command, sealed_args}`, and the
 * nonce is mandatory (it is what the AAD binds the ciphertext to).
 * Exactly one of `args` / `sealedArgs`.
 */
export async function signAgentCommandEnvelope(opts: {
  command: string;
  args?: string;
  sealedArgs?: string;
  motebitId: string;
  identityPrivateKey: Uint8Array;
  now?: () => number;
  nonce?: string;
}): Promise<SignedRequestEnvelope> {
  const sealedArgs = opts.sealedArgs;
  if (sealedArgs !== undefined && opts.args !== undefined) {
    throw new Error("signAgentCommandEnvelope: exactly one of args / sealedArgs");
  }
  if (sealedArgs !== undefined && (opts.nonce === undefined || opts.nonce === "")) {
    throw new Error("signAgentCommandEnvelope: a sealed command requires a nonce");
  }
  return signRequestEnvelope(
    sealedArgs !== undefined
      ? agentCommandSealedPayload(opts.command, sealedArgs)
      : agentCommandPayload(opts.command, opts.args),
    {
      motebit_id: opts.motebitId,
      ts: (opts.now ?? Date.now)(),
      aud:
        sealedArgs !== undefined
          ? agentCommandSealedAudience(opts.motebitId)
          : agentCommandAudience(opts.motebitId),
      ...(opts.nonce !== undefined ? { nonce: opts.nonce } : {}),
    },
    opts.identityPrivateKey,
  );
}

/**
 * `sealed: true` when the envelope verified as the SEALED shape: the
 * caller then executes only the decrypted `sealed_args` and seals its
 * answer.
 */
export type AgentCommandVerdict = { ok: true; sealed?: true } | { ok: false; reason: string };

/**
 * Verify an inbound `command_request` fail-closed. Returns a verdict,
 * never throws on bad input: missing envelope, foreign identity, bad
 * signature, stale timestamp, audience mismatch, and payload tamper
 * all reject with an honest reason the consumer can surface.
 */
export async function verifyAgentCommandEnvelope(opts: {
  /** The `envelope` field of the inbound message — untrusted. */
  envelope: unknown;
  command: string;
  args?: string;
  /**
   * The frame's `sealed_args`. The envelope's audience chooses the shape:
   * a sealed audience requires exactly this and no `args`; a plain one
   * requires its absence.
   */
  sealedArgs?: string;
  /** This agent's identity — both expected signer and audience target. */
  motebitId: string;
  /** The agent's registered identity public key (hex or bytes). */
  identityPublicKey: Uint8Array | string;
  /** Test seam for the §4 freshness check. */
  now?: number;
}): Promise<AgentCommandVerdict> {
  const candidate = opts.envelope as Partial<SignedRequestEnvelope> | null | undefined;
  if (
    candidate == null ||
    typeof candidate !== "object" ||
    typeof candidate.signature !== "string" ||
    typeof candidate.motebit_id !== "string"
  ) {
    return {
      ok: false,
      reason:
        "command_request rejected: missing signed-request-envelope@1.0 (unsigned remote commands are not accepted)",
    };
  }
  if (candidate.motebit_id !== opts.motebitId) {
    return {
      ok: false,
      reason: "command_request rejected: envelope identity is not this agent's identity",
    };
  }
  // The audience chooses the shape, and the frame must carry exactly the
  // field that shape calls for: a frame with both, or with the one the
  // audience does not name, is refused before any signature work.
  const sealedArgs = opts.sealedArgs;
  const sealed = candidate.aud === agentCommandSealedAudience(opts.motebitId);
  const shapeMatches = sealed
    ? sealedArgs !== undefined && opts.args === undefined
    : sealedArgs === undefined;
  if (!shapeMatches) {
    return {
      ok: false,
      reason:
        "command_request rejected: the frame's argument field does not match the envelope's audience (exactly one of args / sealed_args)",
    };
  }
  if (sealed && (typeof candidate.nonce !== "string" || candidate.nonce === "")) {
    return {
      ok: false,
      reason: "command_request rejected: a sealed command envelope must carry a nonce",
    };
  }
  const key =
    typeof opts.identityPublicKey === "string"
      ? hexToBytes(opts.identityPublicKey)
      : opts.identityPublicKey;
  const valid = await verifyRequestEnvelope(candidate as SignedRequestEnvelope, key, {
    payload:
      sealedArgs !== undefined && sealed
        ? agentCommandSealedPayload(opts.command, sealedArgs)
        : agentCommandPayload(opts.command, opts.args),
    expectedAud: sealed
      ? agentCommandSealedAudience(opts.motebitId)
      : agentCommandAudience(opts.motebitId),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  });
  if (!valid) {
    return {
      ok: false,
      reason:
        "command_request rejected: envelope verification failed (signature, audience, freshness, or payload digest)",
    };
  }
  return sealed ? { ok: true, sealed: true } : { ok: true };
}
