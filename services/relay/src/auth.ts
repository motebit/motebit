import { verifySignedToken, hexToBytes } from "@motebit/encryption";
import { IdentityManager } from "@motebit/core-identity";
import type { TokenAudience } from "@motebit/protocol";
import { createLogger } from "./logger.js";
import {
  achievedKeyClass,
  IDENTITY_KEY_REQUIRED,
  NO_IDENTITY_KEY_ON_FILE,
  type KeyClass,
} from "./key-class.js";

const logger = createLogger({ service: "auth" });

/** Validated token payload shape returned by parseTokenPayloadUnsafe. */
export interface TokenPayload {
  mid: string;
  did: string;
  iat: number;
  exp: number;
  jti?: string;
  aud?: string;
}

/** Validate that a parsed object conforms to the expected token payload schema. */
function validateTokenPayload(obj: unknown): TokenPayload | null {
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    logger.warn("auth.token_payload_invalid", { reason: "not_an_object" });
    return null;
  }
  const rec = obj as Record<string, unknown>;

  // Required string fields
  if (typeof rec.mid !== "string" || rec.mid === "") {
    logger.warn("auth.token_payload_invalid", {
      reason: "mid_missing_or_invalid",
      type: typeof rec.mid,
    });
    return null;
  }
  if (typeof rec.did !== "string" || rec.did === "") {
    logger.warn("auth.token_payload_invalid", {
      reason: "did_missing_or_invalid",
      type: typeof rec.did,
    });
    return null;
  }

  // Required number fields
  if (typeof rec.iat !== "number" || !Number.isFinite(rec.iat)) {
    logger.warn("auth.token_payload_invalid", {
      reason: "iat_missing_or_invalid",
      type: typeof rec.iat,
    });
    return null;
  }
  if (typeof rec.exp !== "number" || !Number.isFinite(rec.exp)) {
    logger.warn("auth.token_payload_invalid", {
      reason: "exp_missing_or_invalid",
      type: typeof rec.exp,
    });
    return null;
  }

  // Optional string fields — present but wrong type is invalid
  if (rec.jti !== undefined && typeof rec.jti !== "string") {
    logger.warn("auth.token_payload_invalid", { reason: "jti_wrong_type", type: typeof rec.jti });
    return null;
  }
  if (rec.aud !== undefined && typeof rec.aud !== "string") {
    logger.warn("auth.token_payload_invalid", { reason: "aud_wrong_type", type: typeof rec.aud });
    return null;
  }

  return {
    mid: rec.mid,
    did: rec.did,
    iat: rec.iat,
    exp: rec.exp,
    ...(typeof rec.jti === "string" ? { jti: rec.jti } : {}),
    ...(typeof rec.aud === "string" ? { aud: rec.aud } : {}),
  };
}

/** Decode the payload half of a signed token without verifying the signature.
 *  Validates the payload structure — returns null if required fields are missing or wrong type. */
export function parseTokenPayloadUnsafe(token: string): TokenPayload | null {
  const dotIdx = token.indexOf(".");
  if (dotIdx === -1) return null;
  try {
    const padded = token.slice(0, dotIdx).replace(/-/g, "+").replace(/_/g, "/");
    const json = atob(padded);
    const parsed: unknown = JSON.parse(json);
    return validateTokenPayload(parsed);
  } catch {
    return null;
  }
}

/**
 * Where the key that verified a token came from: the device row named by
 * the token's `did`, or the agent-registry sibling fallback (service-mode
 * motebits, which have no device row).
 */
export type VerifiedKeySource = "device" | "agent_registry";

/** Verify a signed token against a specific device's public key. O(1) lookup by did.
 *  Rejects tokens whose `aud` claim doesn't match `expectedAudience` (cross-endpoint replay prevention).
 *  Optional blacklistCheck callback rejects tokens whose jti appears in the token blacklist.
 *  Optional agentRevokedCheck callback rejects tokens for revoked agents.
 *  Optional onVerified callback receives, on success only, the (lowercased)
 *  public key the token verified under and where that key came from.
 *
 *  `expectedAudience` is typed as `TokenAudience` (not `string`) so an
 *  enforcement site naming an unregistered audience is a compile error —
 *  the closed registry in `@motebit/protocol` is the canonical vocabulary,
 *  and the line-based `check-audience-canonical` gate cannot see positional
 *  args in multi-line calls. Structural beats lint here.
 *
 *  `keyClass` is REQUIRED (device-authority containment, key-class.ts): the
 *  class of key the route demands. `"identity"` accepts the token only when
 *  the key it verified under IS the identity's holder (case-folded) — a
 *  device row's own key, or a registry-fallback key that is not the holder,
 *  is refused `identity_key_required`, and an identity with no holder
 *  `no_identity_key_on_file` (both via `onReject`). `"device"` is today's
 *  rule. `holderKeyLookup` reads the holder (`identity_keys`); without it an
 *  identity-class check fails closed. `onVerified` also receives the class
 *  the token ACHIEVED, so a DEV route's handler can still ask it.
 */
export async function verifySignedTokenForDevice(
  token: string,
  motebitId: string,
  identityManager: IdentityManager,
  expectedAudience: TokenAudience,
  keyClass: KeyClass,
  blacklistCheck?: (jti: string, motebitId: string) => boolean,
  agentRevokedCheck?: (motebitId: string) => boolean,
  agentKeyLookup?: (motebitId: string) => string | null,
  onReject?: (reason: string) => void,
  onVerified?: (publicKey: string, source: VerifiedKeySource, achieved: KeyClass) => void,
  holderKeyLookup?: (motebitId: string) => string | null,
): Promise<boolean> {
  // Rejection legibility (#460): every `return false` names its reason via
  // the optional callback so the enforcement site can LOG why — witnessed
  // 2026-07-29: a live 401 left zero server-side trace, making device-auth
  // failures undiagnosable from the operator seat. The reason never
  // includes the token; the boolean contract is unchanged (additive).
  const claims = parseTokenPayloadUnsafe(token);
  if (!claims || claims.mid !== motebitId || !claims.did) {
    onReject?.(
      !claims ? "token_unparseable" : claims.mid !== motebitId ? "mid_mismatch" : "did_missing",
    );
    return false;
  }

  // Check if the agent's identity has been revoked
  if (agentRevokedCheck && agentRevokedCheck(motebitId)) {
    onReject?.("agent_revoked");
    return false;
  }

  // Check if this specific token's jti has been blacklisted
  if (blacklistCheck && claims.jti && blacklistCheck(claims.jti, motebitId)) {
    onReject?.("jti_blacklisted");
    return false;
  }

  // Resolve the verifying public key. Device-mode motebits (web/mobile/desktop)
  // have a device row keyed by `did`. Service-mode motebits (molecules) register
  // into `agent_registry` via /api/v1/agents/register and have NO device row —
  // their outbound token is signed by the same identity key that landed in the
  // registry. Check the device store first, then fall back to the agent registry
  // by motebit_id. This is the same sibling fallback the mcp-server's inbound
  // verifier already performs (`mcp-server/service.ts` — "sibling fallback, not a
  // protocol fork"): both tables are siblings of the one identity surface, and
  // checking only the device store silently 401s every service-mode caller.
  const device = await identityManager.loadDeviceById(claims.did, motebitId);
  let pubKeyHex: string | null = device?.public_key ?? null;
  let source: VerifiedKeySource = "device";
  if (pubKeyHex === null && agentKeyLookup) {
    pubKeyHex = agentKeyLookup(motebitId);
    source = "agent_registry";
  }
  if (pubKeyHex === null) {
    onReject?.("no_key_for_device_or_agent");
    return false;
  }

  const pubKeyBytes = hexToBytes(pubKeyHex);
  const payload = await verifySignedToken(token, pubKeyBytes);
  if (payload === null || payload.mid !== motebitId) {
    onReject?.(payload === null ? "signature_or_expiry_invalid" : "payload_mid_mismatch");
    return false;
  }

  // Audience binding: reject tokens missing aud or scoped to a different endpoint
  if (payload.aud !== expectedAudience) {
    onReject?.(
      `audience_mismatch:got=${String(payload.aud ?? "absent")}:expected=${expectedAudience}`,
    );
    return false;
  }

  // The key class the token ACHIEVED: the holder's key, compared
  // case-folded (a legacy uppercase holder spelling still matches its own
  // lowercased token key). A registry-fallback key counts only when it IS
  // the holder. An identity-class route refuses anything else.
  const holder = holderKeyLookup ? holderKeyLookup(motebitId) : null;
  const achieved = achievedKeyClass(pubKeyHex, holder);
  if (keyClass === "identity" && achieved !== "identity") {
    onReject?.(holder === null ? NO_IDENTITY_KEY_ON_FILE : IDENTITY_KEY_REQUIRED);
    return false;
  }

  // The key that verified — from the SAME row read above, never looked up
  // again. A caller that attributes anything to "the key this token
  // verified under" (the machine roster's own bucket and `bound_under`)
  // must get it here: a later re-read of the device row can return a
  // different key, because rotation rewrites device rows (and closes what
  // the old key admitted only afterwards, through a handshake — #767).
  onVerified?.(pubKeyHex.toLowerCase(), source, achieved);
  return true;
}
