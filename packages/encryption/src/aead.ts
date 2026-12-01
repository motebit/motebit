/**
 * AES-256-GCM with additional authenticated data, and the command-frame key.
 *
 * `encrypt` / `decrypt` in `index.ts` take no AAD. A sealed agent command
 * binds its ciphertext to the envelope it travels in (the verb, the
 * direction, the signed nonce, and for an answer the request's signature),
 * so a ciphertext lifted into another frame does not open there.
 *
 * WebCrypto's `additionalData`. On mobile the WebCrypto is
 * react-native-quick-crypto, whose AES-GCM passes `additionalData` through
 * to the native cipher (`src/aes.ts`, `aesGcmCipher`), so one call serves
 * every surface and the named `@noble/ciphers` fallback is not needed.
 */
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

/** An AES-GCM ciphertext split into its parts (same shape as `EncryptedPayload`). */
export interface AeadPayload {
  ciphertext: Uint8Array;
  nonce: Uint8Array;
  tag: Uint8Array;
}

/** Encrypt under `key`; the result opens only under the same `aad` bytes. */
export async function encryptWithAad(
  plaintext: Uint8Array,
  key: Uint8Array,
  aad: Uint8Array,
): Promise<AeadPayload> {
  const nonce = new Uint8Array(12);
  crypto.getRandomValues(nonce);
  const cryptoKey = await crypto.subtle.importKey("raw", key as BufferSource, "AES-GCM", false, [
    "encrypt",
  ]);
  const result = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce as BufferSource, additionalData: aad as BufferSource },
      cryptoKey,
      plaintext as BufferSource,
    ),
  );
  return {
    ciphertext: result.slice(0, result.length - 16),
    nonce,
    tag: result.slice(result.length - 16),
  };
}

/** Decrypt; throws on a wrong key, a tampered ciphertext, or different `aad`. */
export async function decryptWithAad(
  payload: AeadPayload,
  key: Uint8Array,
  aad: Uint8Array,
): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey("raw", key as BufferSource, "AES-GCM", false, [
    "decrypt",
  ]);
  const combined = new Uint8Array(payload.ciphertext.length + payload.tag.length);
  combined.set(payload.ciphertext);
  combined.set(payload.tag, payload.ciphertext.length);
  return new Uint8Array(
    await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: payload.nonce as BufferSource, additionalData: aad as BufferSource },
      cryptoKey,
      combined,
    ),
  );
}

const COMMAND_FRAME_INFO = new TextEncoder().encode("motebit:command-frame:v1");

/**
 * The key that seals a remote command's arguments and its answer:
 * `HKDF-SHA256(identity private key, ∅, "motebit:command-frame:v1")`.
 * Domain-separated from the sync key (`motebit-sync-encryption-v1`). Every
 * requester signs the envelope with the identity key, so every requester
 * can derive it; so can every responder holding that identity. Pure-JS
 * HKDF, like the sync key: React Native's WebCrypto has no HKDF.
 */
export function deriveCommandFrameKey(identityPrivateKey: Uint8Array): Uint8Array {
  return hkdf(sha256, identityPrivateKey, new Uint8Array(0), COMMAND_FRAME_INFO, 32);
}
