/**
 * The long-lived relay socket a daemon holds — `motebit run` and
 * `motebit serve` both build theirs here (#820).
 *
 * The socket authenticates with a signed `sync` token, and a signed token
 * expires (5 minutes by default). The adapter reconnects on its own after a
 * sleep, a network flap or a relay deploy, and each reconnect presents a
 * token again. Both daemon paths used to mint ONE token at startup and hand
 * the adapter that string, so every reconnect after five minutes of uptime
 * presented an expired token, the relay refused it, and the daemon stayed
 * disconnected for good: no remote halt reached it, and the roster saw it
 * go. An always-on runtime that cannot stay reachable.
 *
 * So the adapter gets a `CredentialSource` instead of a string. The
 * adapter resolves it on every (re)connect, and this one mints a fresh
 * token from the device key each time.
 *
 * The key is read through a getter at each mint. On shutdown the daemon
 * zero-fills the key buffer in place (`secureErase`) and then drops its
 * reference, so the getter returns nothing and the source falls back. The
 * source also refuses an all-zero key outright: a reconnect that reads the
 * buffer after it was zero-filled, before the reference was dropped, must
 * not mint a token from an all-zero seed (the relay would refuse it, and
 * the configured fallback would never be tried).
 *
 * Known residual, not this module's: the adapter's `connect()` awaits the
 * credential without a connect-generation check, so a `disconnect()` that
 * lands while a reconnect is minting can leave that socket open. `run`
 * exits synchronously after disconnecting and cannot hit it; `serve`'s
 * window is milliseconds before `process.exit`. #816's adapter rebuild
 * (a connect-generation guard in `ws-adapter.ts`) closes it.
 */
import { mintAudienceToken } from "@motebit/encryption";
import {
  EncryptedConversationSyncAdapter,
  EncryptedEventStoreAdapter,
  EncryptedPlanSyncAdapter,
  HttpConversationSyncAdapter,
  HttpEventStoreAdapter,
  HttpPlanSyncAdapter,
  WebSocketEventStoreAdapter,
} from "@motebit/sync-engine";
import type { CredentialSource } from "@motebit/sync-engine";
import type { EventStoreAdapter } from "@motebit/event-log";

/**
 * THE KEYED FACTORY. Every relay sync transport the CLI builds — the
 * event socket, the event remote, the plan remote, the conversation
 * remote — is constructed in this file and nowhere else, and each
 * constructor here returns `null` when it is not handed the sync
 * encryption key (`encKey`). With no key there is nothing to encrypt
 * with, so nothing is built: the process runs offline and says so with
 * `SYNC_PAUSED_LINE`. A keyless CLI used to sync events, plans and
 * conversations to the relay in plaintext. `check-cli-keyed-sync` fails
 * on a raw `Http*SyncAdapter` / `HttpEventStoreAdapter` /
 * `WebSocketEventStoreAdapter` construction anywhere else in `apps/cli`,
 * and on any construction here not behind the `encKey` predicate.
 */
export const SYNC_PAUSED_LINE = "sync paused: unlock the identity to enable encrypted sync";

export interface DeviceSyncCredentialOptions {
  motebitId: string;
  /** The device id the token names as `did`. No id ⇒ no signed token. */
  deviceId: string | undefined;
  /** The device's signing key, read at each mint. Absent ⇒ the fallback. */
  privateKey: () => Uint8Array | undefined;
  /**
   * The static token to present when no signed token can be minted — the
   * configured sync / master token, exactly what each path fell back to
   * before. Absent ⇒ connect without one.
   */
  fallbackToken?: string;
  /** Token lifetime. Default: `mintAudienceToken`'s own (5 minutes). A test seam. */
  ttlMs?: number;
  /**
   * Told when a mint fails and the fallback is used instead — once per
   * failed mint. Never passed the token or the key.
   */
  onMintError?: (err: unknown) => void;
}

/**
 * A credential source that mints a fresh `sync` token from the device key
 * on every call. Never rejects: the adapter awaits it without a catch, so a
 * rejection would leave the socket unconnected with no reconnect scheduled.
 */
export function deviceSyncCredentialSource(opts: DeviceSyncCredentialOptions): CredentialSource {
  return {
    async getCredential(): Promise<string | null> {
      const key = opts.privateKey();
      if (key != null && !isErased(key) && opts.deviceId != null && opts.deviceId !== "") {
        try {
          return (
            await mintAudienceToken(
              {
                mid: opts.motebitId,
                did: opts.deviceId,
                aud: "sync",
                ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
              },
              key,
            )
          ).token;
        } catch (err: unknown) {
          opts.onMintError?.(err);
        }
      }
      return opts.fallbackToken ?? null;
    },
  };
}

/** A zero-filled buffer is an erased key, not a key: never mint from it. */
function isErased(key: Uint8Array): boolean {
  return key.every((b) => b === 0);
}

export interface RelaySyncSocketOptions extends DeviceSyncCredentialOptions {
  /** The relay's HTTP(S) base URL; the socket URL is derived from it. */
  syncUrl: string;
  /** Capabilities announced on every connect. */
  capabilities: string[];
  /**
   * The sync encryption key. Absent ⇒ no socket is built (`null`): a
   * keyless process holds no relay socket at all, so no command reaches it
   * and nothing it writes leaves in plaintext.
   */
  encKey: Uint8Array | undefined;
  /** The keyed event remote the socket catches up through. */
  httpFallback?: EventStoreAdapter;
  localStore?: EventStoreAdapter;
  /** Reconnect backoff base. Default: the adapter's own. A test seam. */
  reconnectBaseMs?: number;
}

/**
 * The daemon's relay socket: a `WebSocketEventStoreAdapter` whose token is
 * minted fresh on every connect, E2E-only (it refuses a plaintext push,
 * #928). Not connected yet — the caller wires its handlers first, then
 * calls `connect()`. `null` without the sync key.
 */
export function createRelaySyncSocket(
  opts: RelaySyncSocketOptions,
): WebSocketEventStoreAdapter | null {
  if (!opts.encKey) return null;
  return new WebSocketEventStoreAdapter({
    url: opts.syncUrl.replace(/^http/, "ws") + `/ws/sync/${opts.motebitId}`,
    motebitId: opts.motebitId,
    credentialSource: deviceSyncCredentialSource(opts),
    capabilities: opts.capabilities,
    // Declared, not invented: the relay groups peers by machine.
    ...(opts.deviceId != null && opts.deviceId !== "" ? { deviceId: opts.deviceId } : {}),
    ...(opts.httpFallback ? { httpFallback: opts.httpFallback } : {}),
    ...(opts.localStore ? { localStore: opts.localStore } : {}),
    ...(opts.reconnectBaseMs !== undefined ? { reconnectBaseMs: opts.reconnectBaseMs } : {}),
    payloads: "e2e",
  });
}

export interface RelayEventTransportOptions {
  /** The relay's HTTP(S) base URL. */
  syncUrl: string;
  motebitId: string;
  /** The device id minted tokens name as `did`. */
  deviceId: string | undefined;
  /** The device's signing key, read at each mint. */
  privateKey: () => Uint8Array | undefined;
  /**
   * A configured long-lived token (operator master / sync token). Presented
   * when set — exactly what these paths sent before — else a fresh device
   * token is minted per request.
   */
  configuredToken?: string;
  /** The sync encryption key. Absent ⇒ no transport (`null`). */
  encKey: Uint8Array | undefined;
  /** Told when a device-token mint fails. */
  onMintError?: (err: unknown) => void;
}

export interface RelayEventTransport {
  /** The event remote: an encrypting wrapper over an E2E-only transport. */
  remote: EventStoreAdapter;
  /** The credential every relay sync adapter of this process resolves per request. */
  credentials: CredentialSource;
  /** Always true: there is no raw transport. */
  e2e: true;
  /** The HTTP transport under `remote` — E2E-only (refuses plaintext). */
  http: HttpEventStoreAdapter;
}

/**
 * The daemon's relay EVENT transport — `motebit run`'s sync remote and both
 * daemons' socket catch-up (#927, #928).
 *
 * Credentials are resolved per request. Both paths used to capture one
 * value at startup: with no configured token that value was nothing, and
 * every sync request went unauthenticated for good.
 *
 * The remote is E2E and its transport is E2E-only, so nothing reaches the
 * relay in plaintext. `motebit run` once pushed through a bare HTTP adapter
 * while holding the identity key. Without the sync key (the identity key
 * did not decrypt) there is nothing to encrypt with, so nothing is built
 * (`null`): it used to fall back to a raw transport, the path that synced a
 * keyless CLI's events to the relay in plaintext.
 */
export function createRelayEventTransport(
  opts: RelayEventTransportOptions,
): RelayEventTransport | null {
  if (!opts.encKey) return null;
  const minted = deviceSyncCredentialSource({
    motebitId: opts.motebitId,
    deviceId: opts.deviceId,
    privateKey: opts.privateKey,
    ...(opts.onMintError ? { onMintError: opts.onMintError } : {}),
  });
  const credentials: CredentialSource = {
    getCredential: (request) =>
      opts.configuredToken != null && opts.configuredToken !== ""
        ? Promise.resolve(opts.configuredToken)
        : minted.getCredential(request),
  };
  const http = new HttpEventStoreAdapter({
    baseUrl: opts.syncUrl,
    motebitId: opts.motebitId,
    credentialSource: credentials,
    payloads: "e2e",
  });
  return {
    remote: new EncryptedEventStoreAdapter({ inner: http, key: opts.encKey }),
    credentials,
    e2e: true,
    http,
  };
}

/** Options shared by the plan and conversation remotes. */
export interface KeyedSyncRemoteOptions {
  syncUrl: string;
  motebitId: string;
  /** The credential, resolved per request (preferred) … */
  credentialSource?: CredentialSource;
  /** … or a fixed token. */
  authToken?: string;
  /** The sync encryption key. Absent ⇒ no remote (`null`). */
  encKey: Uint8Array | undefined;
}

/** The plan sync remote: encrypted, or nothing (`null`) without the sync key. */
export function createPlanSyncRemote(
  opts: KeyedSyncRemoteOptions,
): EncryptedPlanSyncAdapter | null {
  if (!opts.encKey) return null;
  const http = new HttpPlanSyncAdapter({
    baseUrl: opts.syncUrl,
    motebitId: opts.motebitId,
    ...(opts.credentialSource ? { credentialSource: opts.credentialSource } : {}),
    ...(opts.authToken !== undefined ? { authToken: opts.authToken } : {}),
  });
  return new EncryptedPlanSyncAdapter({ inner: http, key: opts.encKey });
}

/** The conversation sync remote: encrypted, or nothing (`null`) without the sync key. */
export function createConversationSyncRemote(
  opts: KeyedSyncRemoteOptions,
): EncryptedConversationSyncAdapter | null {
  if (!opts.encKey) return null;
  const http = new HttpConversationSyncAdapter({
    baseUrl: opts.syncUrl,
    motebitId: opts.motebitId,
    ...(opts.credentialSource ? { credentialSource: opts.credentialSource } : {}),
    ...(opts.authToken !== undefined ? { authToken: opts.authToken } : {}),
  });
  return new EncryptedConversationSyncAdapter({ inner: http, key: opts.encKey });
}
