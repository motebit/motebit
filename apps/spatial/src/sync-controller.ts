/**
 * Spatial sync controller — owns the relay lifecycle: identity bootstrap,
 * agent registration + heartbeat, encrypted WebSocket event sync, plan
 * sync, conversation sync, delegation wiring, token refresh, and
 * orphaned-step recovery.
 *
 * Mirrors the desktop/mobile SyncController pattern — class owns all
 * sync state; runtime, identity, and keypair access come in via
 * getter closures.
 *
 * ### State ownership
 *
 *   - UI status projection (`_syncStatus`, listener set, setSyncStatus)
 *   - Heartbeat timer + last auth token
 *   - WebSocket state (adapter, token refresh timer, event and
 *     sync-engine status unsubscribes)
 *   - Plan + conversation sync engines
 *
 * ### Why private key bytes stay on SpatialApp
 *
 * `_privKeyBytes` also feeds `exportIdentity`, so it lives on the app
 * kernel. The sync controller reads it through a getter (`getPrivKey`)
 * and erases it via `clearPrivKey` when the relay disconnects — the
 * app kernel cooperates by nulling its own reference in that hook.
 */

import type { MotebitRuntime, StorageAdapters, PlanStepTransport } from "@motebit/runtime";
import {
  executeRemoteCommand,
  cmdSelfTest,
  sameRelay,
  verifyAgentCommandEnvelope,
} from "@motebit/runtime";
import { DeviceCapability } from "@motebit/sdk";
import type { TokenAudience } from "@motebit/sdk";
import type {
  CredentialSource,
  CustomMessageCallback,
  EventReceivedCallback,
  SyncStatus as SyncEngineStatus,
} from "@motebit/sync-engine";
import { deriveSyncEncryptionKey, secureErase } from "@motebit/encryption";
import { registerDeviceWithRelay } from "@motebit/core-identity";
import {
  HttpEventStoreAdapter,
  WebSocketEventStoreAdapter,
  EncryptedEventStoreAdapter,
  EncryptedConversationSyncAdapter,
  EncryptedPlanSyncAdapter,
  decryptEventPayload,
  PlanSyncEngine,
  HttpPlanSyncAdapter,
  ConversationSyncEngine,
  HttpConversationSyncAdapter,
  liveAdapter,
} from "@motebit/sync-engine";
import {
  IdbConversationStore,
  IdbConversationSyncStore,
  IdbPlanStore,
  IdbPlanSyncStore,
} from "@motebit/browser-persistence";
import type { SpatialNetworkSettings } from "./spatial-app";

type InternalSyncStatus =
  "disconnected" | "connecting" | "connected" | "syncing" | "error" | "conflict";

const HEARTBEAT_INTERVAL_MS = 5 * 60_000; // 5 minutes
/** Device self-registration retry backoff (#962): 1s, doubling, capped here. */
const REGISTRATION_RETRY_MAX_MS = 60_000;

/**
 * What `connectRelay` achieved (#962) — read by the HUD, so a relay that
 * cannot take this device's events is never shown "online". `ok` only when
 * events sync and the relay has accepted this device.
 */
export type RelayConnectOutcome = { ok: true } | { ok: false; reason: string };

export interface SpatialSyncControllerDeps {
  getRuntime: () => MotebitRuntime | null;
  getMotebitId: () => string;
  getDeviceId: () => string;
  getPublicKey: () => string;
  getNetworkSettings: () => SpatialNetworkSettings;
  getStorage: () => StorageAdapters | null;
  getPlanStore: () => IdbPlanStore | null;
  /** Returns the ephemeral private key bytes held by SpatialApp, or null. */
  getPrivKey: () => Uint8Array | null;
  /** Erase the private key bytes owned by SpatialApp. Called on disconnectRelay. */
  clearPrivKey: () => void;
  /**
   * Signed-token factory, null if identity not bootstrapped. Takes the
   * audience the relay route verifies (default `sync`, the socket's own):
   * register / heartbeat / deregister verify `admin:query`, task submit and
   * poll `task:submit` / `task:query`. A factory hard-coded to `sync` sent
   * the socket's audience to every one of them and all were refused (#827).
   */
  getTokenFactory: () => ((audience?: TokenAudience) => Promise<string>) | null;
}

export class SpatialSyncController {
  private _syncStatus: InternalSyncStatus = "disconnected";
  private _syncStatusListeners = new Set<(status: string) => void>();

  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private relayAuthToken: string | null = null;

  private _wsAdapter: WebSocketEventStoreAdapter | null = null;
  private _wsTokenRefreshTimer: ReturnType<typeof setInterval> | null = null;
  private _wsUnsubOnEvent: (() => void) | null = null;
  private _syncUnsubscribe: (() => void) | null = null;

  private _planSyncEngine: PlanSyncEngine | null = null;
  private _convSyncEngine: ConversationSyncEngine | null = null;

  /**
   * #962: the background retry of a device self-registration the relay has
   * not accepted yet. While it runs the relay cannot verify this device's
   * tokens, nothing is pushed, compaction holds — the status reads "error".
   */
  private _registrationRetry: {
    timer: ReturnType<typeof setTimeout> | null;
    stopped: boolean;
  } | null = null;
  private _lastError: string | null = null;

  /**
   * Bumped by every `connectRelay` and `disconnectRelay` (design
   * runtime-relay-binding 4b §3.2). A connect binds the runtime's relay only
   * while the session it took at entry is still current, so a stale startup
   * connect to A that resumes after B is bound binds nothing.
   */
  private _relaySession = 0;

  constructor(private deps: SpatialSyncControllerDeps) {}

  /**
   * Bind the runtime's ONE delegation relay for `session`, only if it is
   * still current: the capabilities read (`tools: false, invokeCapability:
   * false` — spatial registers no delegation tool in its loop) and the plan
   * steps, whose adapter the runtime builds from this binding over the
   * given transport hooks. Spatial pins no relay key.
   */
  private bindRelayFor(session: number, relayUrl: string, planSteps: PlanStepTransport): void {
    if (session !== this._relaySession) return;
    const runtime = this.deps.getRuntime();
    if (runtime == null) return;
    runtime.bindRelay({
      syncUrl: relayUrl,
      // Read per request: a fresh token for the audience the route verifies.
      authToken: async (audience?: TokenAudience) => {
        const tf = this.deps.getTokenFactory();
        return tf ? tf(audience) : "";
      },
      tools: false,
      invokeCapability: false,
      planSteps,
    });
  }

  /** Transport hooks for a socket-less binding: frames never arrive, sends go nowhere. */
  private socketlessPlanSteps(): PlanStepTransport {
    return {
      sendRaw: () => {},
      onCustomMessage: () => () => {},
      getExplorationDrive: () => this.deps.getRuntime()?.getPrecision().explorationDrive,
    };
  }

  /** Why sync is not running (the "error"/"disconnected" status's reason), or null. */
  get lastError(): string | null {
    return this._lastError;
  }

  get syncStatus(): string {
    return this._syncStatus;
  }

  /** Last relay auth token minted during connectRelay, or null. Read by
   *  voice commands that need to construct a RelayConfig for delegation
   *  (the inner chat path uses the tokenFactory getter instead). */
  get lastAuthToken(): string | null {
    return this.relayAuthToken;
  }

  onSyncStatusChange(cb: (status: string) => void): () => void {
    this._syncStatusListeners.add(cb);
    return () => {
      this._syncStatusListeners.delete(cb);
    };
  }

  private setSyncStatus(requested: InternalSyncStatus): void {
    // #962: a device the relay has not accepted cannot push — whatever the
    // socket or engine report, the status shows the failure until it is.
    const status: InternalSyncStatus =
      this._registrationRetry != null &&
      (requested === "connecting" || requested === "connected" || requested === "syncing")
        ? "error"
        : requested;
    this._syncStatus = status;
    for (const cb of this._syncStatusListeners) cb(status);
  }

  /**
   * Connect to the relay: bootstrap identity, register for discovery, start heartbeat,
   * open encrypted WebSocket for real-time event sync, wire delegation adapter through
   * the WebSocket, and start plan sync.
   *
   * Best-effort — any relay error is swallowed; the app works offline.
   * Must be called after bootstrap() and initAI().
   */
  async connectRelay(): Promise<RelayConnectOutcome> {
    const { relayUrl, showNetwork } = this.deps.getNetworkSettings();
    // A new connect: an older one still in flight binds nothing from here on.
    const session = ++this._relaySession;
    // Leave nothing bound to a relay this connect is not for — so every early
    // return below leaves no binding (and no plan-step adapter) behind.
    const runtimeAtEntry = this.deps.getRuntime();
    const bound = runtimeAtEntry?.getDelegationRelay();
    if (bound != null && (relayUrl === "" || !showNetwork || !sameRelay(bound.url, relayUrl))) {
      runtimeAtEntry!.unbindRelay();
    }
    if (relayUrl === "" || !showNetwork) return { ok: false, reason: "network sync is off" };

    this.stopRegistrationRetry();
    this._lastError = null;
    this.setSyncStatus("connecting");

    const motebitId = this.deps.getMotebitId();
    const tokenFactory = this.deps.getTokenFactory();

    // Mint an initial token
    let authToken: string | null = null;
    if (tokenFactory) {
      try {
        authToken = await tokenFactory();
        this.relayAuthToken = authToken;
      } catch {
        // No private key — relay auth will be anonymous
      }
    }

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (authToken) headers["Authorization"] = `Bearer ${authToken}`;

    // 1. Signed device self-registration (spec/device-self-registration-v1.md)
    // — the relay must know this device's key before it can verify any token
    // it signs. #962: the first attempt runs before the socket connects; one
    // the relay does not accept (unreachable, refused) is retried in the
    // background until it is. The one-shot unsigned bootstrap POST this
    // replaces left a device whose relay was down at startup unknown to it for
    // good: every push refused, compaction held forever.
    const regKey = this.deps.getPrivKey();
    const registered = regKey != null ? await this.registerDeviceOnce(relayUrl, regKey) : false;

    // 2. Register capabilities for discovery
    const runtime = this.deps.getRuntime();
    const toolNames =
      runtime
        ?.getToolRegistry()
        .list()
        .map((t) => t.name) ?? [];
    try {
      // Registration is the agent-registry family: `admin:query`.
      const regToken = tokenFactory ? await tokenFactory("admin:query") : null;
      const regResp = await fetch(`${relayUrl}/api/v1/agents/register`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(regToken ? { Authorization: `Bearer ${regToken}` } : {}),
        },
        body: JSON.stringify({
          motebit_id: motebitId,
          endpoint_url: relayUrl,
          capabilities: toolNames,
          metadata: { name: `spatial-${motebitId.slice(0, 8)}`, transport: "http" },
        }),
      });

      if (regResp.ok) {
        this.heartbeatTimer = setInterval(() => {
          void (async () => {
            try {
              const tf = this.deps.getTokenFactory();
              const freshToken = tf ? await tf("admin:query") : null;
              const hbHeaders: Record<string, string> = { "Content-Type": "application/json" };
              if (freshToken) hbHeaders["Authorization"] = `Bearer ${freshToken}`;
              await fetch(`${relayUrl}/api/v1/agents/heartbeat`, {
                method: "POST",
                headers: hbHeaders,
              });
            } catch {
              // Best-effort heartbeat
            }
          })();
        }, HEARTBEAT_INTERVAL_MS);
      }
    } catch {
      // Best-effort registration
    }

    // 3. Real-time event sync via encrypted WebSocket
    const privKeyBytes = this.deps.getPrivKey();
    if (runtime && authToken && privKeyBytes) {
      try {
        const encKey = await deriveSyncEncryptionKey(privKeyBytes);
        const storage = this.deps.getStorage();
        const localEventStore = storage?.eventStore ?? null;

        // A fresh token per request (#927): the catch-up, plan and
        // conversation adapters each outlive a five-minute token — the plan
        // and conversation engines poll on their own timers — and each held
        // the first one, so after five minutes every request was refused.
        const syncCredentials: CredentialSource = {
          getCredential: async () => {
            const tf = this.deps.getTokenFactory();
            return tf ? tf() : null;
          },
        };
        // HTTP fallback adapter (for initial sync / offline recovery).
        // E2E-only (#928): a plaintext payload is refused before it leaves.
        const httpAdapter = new HttpEventStoreAdapter({
          baseUrl: relayUrl,
          motebitId,
          credentialSource: syncCredentials,
          payloads: "e2e",
        });
        // A failed catch-up is shown, never swallowed (#927).
        const onCatchUpError = (err: unknown): void => {
          // eslint-disable-next-line no-console -- the status carries no message; the log says why
          console.warn(
            `[sync] catch-up failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          this.setSyncStatus("error");
        };
        const encryptedHttp = new EncryptedEventStoreAdapter({ inner: httpAdapter, key: encKey });

        // WebSocket adapter (real-time)
        const wsUrl =
          relayUrl.replace(/^https?/, (m) => (m === "https" ? "wss" : "ws")) +
          "/ws/sync/" +
          motebitId;

        const wsAdapter = new WebSocketEventStoreAdapter({
          url: wsUrl,
          motebitId,
          authToken,
          capabilities: [DeviceCapability.HttpMcp],
          httpFallback: encryptedHttp,
          localStore: localEventStore ?? undefined,
          onCatchUpError,
          payloads: "e2e",
        });
        this._wsAdapter = wsAdapter;
        // The socket adapter in use now. A token refresh replaces it (#816);
        // every consumer below reaches the socket through this.
        let currentWs = wsAdapter;

        // Plan-step delegation through the WebSocket (design
        // runtime-relay-binding 4b §2): the runtime builds the adapter from
        // the binding; these are only this session's hooks. Frames reach it
        // through this listener set, which `onRelayFrame` feeds from whichever
        // socket is current — a refresh (every 270s) never strands a step's
        // wait on a retired socket (#816).
        const delegationListeners = new Set<CustomMessageCallback>();
        this.bindRelayFor(session, relayUrl, {
          sendRaw: (data: string) => currentWs.sendRaw(data),
          onCustomMessage: (cb) => {
            delegationListeners.add(cb);
            return () => {
              delegationListeners.delete(cb);
            };
          },
          getExplorationDrive: () => this.deps.getRuntime()?.getPrecision().explorationDrive,
        });

        // Encrypted wrapper for outbound events, over whichever socket adapter
        // is current: an append still encrypting when a token refresh swaps
        // the adapter lands on the replacement, not on the retired one (#816).
        // `liveAdapter` also forwards the socket's wire activity to the sync
        // engine's stall watchdog (#914 round 5).
        const liveWs = liveAdapter(() => currentWs);
        const encryptedWs = new EncryptedEventStoreAdapter({ inner: liveWs, key: encKey });

        // Inbound real-time events: decrypt and write to local store
        const onInboundEvent: EventReceivedCallback = (raw) => {
          void (async () => {
            if (!localEventStore) return;
            const dec = await decryptEventPayload(raw, encKey);
            await localEventStore.append(dec);
          })();
        };
        this._wsUnsubOnEvent = wsAdapter.onEvent(onInboundEvent);

        // Handle remote command requests (forwarded by relay). One named
        // handler, attached to whichever adapter is current and answering on
        // it — a token refresh moves it to the replacement (#816).
        const onRelayFrame: CustomMessageCallback = (msg) => {
          for (const listener of [...delegationListeners]) listener(msg);
          const rt = this.deps.getRuntime();
          if (msg.type !== "command_request" || !rt) return;
          // Fail-closed remote ingress: only a signed-request-envelope@1.0
          // from this agent's own identity executes (daemon-desktop
          // unification, increment 4).
          const cmdMsg = msg as unknown as {
            id: string;
            command: string;
            args?: string;
            envelope?: unknown;
          };
          void (async () => {
            try {
              const verdict = await verifyAgentCommandEnvelope({
                envelope: cmdMsg.envelope,
                command: cmdMsg.command,
                args: cmdMsg.args,
                motebitId: this.deps.getMotebitId(),
                identityPublicKey: this.deps.getPublicKey(),
              });
              if (!verdict.ok) {
                currentWs.sendRaw(
                  JSON.stringify({
                    type: "command_response",
                    id: cmdMsg.id,
                    result: { summary: verdict.reason },
                  }),
                );
                return;
              }
              // The one door for a relay frame. The envelope is the
              // authorization; the origin is recorded, never trusted —
              // but a command arriving over the wire and answering as
              // if it were typed here writes a halt record saying the
              // sovereign stopped their motebit from this machine, and
              // lets a view that masks for the wire decide it is not on
              // one.
              const result = await executeRemoteCommand(rt, cmdMsg.command, cmdMsg.args);
              currentWs.sendRaw(
                JSON.stringify({ type: "command_response", id: cmdMsg.id, result }),
              );
            } catch (err: unknown) {
              currentWs.sendRaw(
                JSON.stringify({
                  type: "command_response",
                  id: cmdMsg.id,
                  result: {
                    summary: `Error: ${err instanceof Error ? err.message : String(err)}`,
                  },
                }),
              );
            }
          })();
        };
        let unsubRelayFrame = wsAdapter.onCustomMessage(onRelayFrame);

        runtime.connectSync(encryptedWs);
        if (!registered) this.retryRegistration(relayUrl);
        wsAdapter.connect();

        // Subscribe to sync engine status
        if (this._syncUnsubscribe) this._syncUnsubscribe();
        this._syncUnsubscribe = runtime.sync.onStatusChange((engineStatus: SyncEngineStatus) => {
          if (engineStatus === "syncing") this.setSyncStatus("syncing");
          else if (engineStatus === "idle") this.setSyncStatus("connected");
          else if (engineStatus === "error") this.setSyncStatus("error");
          else if (engineStatus === "offline") this.setSyncStatus("disconnected");
        });

        runtime.startSync();
        this.setSyncStatus("connected");

        // 4. Plan sync — push/pull plans to relay for cross-device visibility
        const planStore = this.deps.getPlanStore();
        if (planStore) {
          const planSyncStore = new IdbPlanSyncStore(planStore, motebitId);
          this._planSyncEngine = new PlanSyncEngine(planSyncStore, motebitId);
          const httpPlanAdapter = new HttpPlanSyncAdapter({
            baseUrl: relayUrl,
            motebitId,
            credentialSource: syncCredentials,
          });
          this._planSyncEngine.connectRemote(
            new EncryptedPlanSyncAdapter({ inner: httpPlanAdapter, key: encKey }),
          );
          void this._planSyncEngine.sync();
          this._planSyncEngine.start();
        }

        // 5. Conversation sync — encrypted, push/pull for cross-device visibility
        if (storage?.conversationStore) {
          const convSyncStore = new IdbConversationSyncStore(
            storage.conversationStore as IdbConversationStore,
            motebitId,
          );
          this._convSyncEngine = new ConversationSyncEngine(convSyncStore, motebitId);
          const httpConvAdapter = new HttpConversationSyncAdapter({
            baseUrl: relayUrl,
            motebitId,
            credentialSource: syncCredentials,
          });
          this._convSyncEngine.connectRemote(
            new EncryptedConversationSyncAdapter({ inner: httpConvAdapter, key: encKey }),
          );
          void this._convSyncEngine.sync();
          this._convSyncEngine.start();
        }

        // 6. Recover orphaned delegated steps from a previous session
        void (async () => {
          try {
            const rt = this.deps.getRuntime();
            if (!rt) return;
            for await (const _chunk of rt.recoverDelegatedSteps()) {
              // Consumed — plan store updates propagate to UI
            }
          } catch {
            // Best-effort
          }
        })();

        // Adversarial onboarding: run self-test once after first relay connection
        void this.runOnboardingSelfTest(relayUrl, authToken ?? "");

        // 7. Token refresh every 4.5 min — rebuild WS with fresh auth. Each
        // refresh retires the adapter it REPLACES (`currentWs`) and attaches
        // every handler to the replacement, so exactly one socket is open and
        // it is the one that answers (#816).
        const refreshTimer = setInterval(() => {
          void (async () => {
            try {
              const tf = this.deps.getTokenFactory();
              if (!tf || !this.deps.getPrivKey()) return;
              const freshToken = await tf();
              // disconnectRelay ended this session while the token was
              // minting: touch nothing of whatever replaced it.
              if (this._wsTokenRefreshTimer !== refreshTimer) {
                clearInterval(refreshTimer);
                currentWs.disconnect();
                return;
              }

              if (this._wsUnsubOnEvent) this._wsUnsubOnEvent();
              this._wsUnsubOnEvent = null;
              unsubRelayFrame();
              const replaced = currentWs;
              replaced.disconnect();

              const freshWs = new WebSocketEventStoreAdapter({
                url: wsUrl,
                motebitId,
                authToken: freshToken,
                capabilities: [DeviceCapability.HttpMcp],
                httpFallback: encryptedHttp,
                localStore: localEventStore ?? undefined,
                onCatchUpError,
                payloads: "e2e",
              });
              // Events the sync engine handed the replaced adapter while it
              // was offline are counted as pushed; they go out on the
              // replacement.
              for (const queued of replaced.takePendingEvents()) void freshWs.append(queued);
              currentWs = freshWs;

              // The session's one delegation adapter follows `currentWs`;
              // its listeners hear the replacement through `onRelayFrame`.

              this._wsUnsubOnEvent = freshWs.onEvent(onInboundEvent);
              unsubRelayFrame = freshWs.onCustomMessage(onRelayFrame);

              freshWs.connect();
              this._wsAdapter = freshWs;
            } catch {
              // Token refresh failed — WS will retry on reconnect
            }
          })();
        }, 4.5 * 60_000);
        this._wsTokenRefreshTimer = refreshTimer;
        if (!registered) {
          return {
            ok: false,
            reason: "the relay has not accepted this device yet; retrying",
          };
        }
        return { ok: true };
      } catch (err: unknown) {
        // Sync setup failed — fall back to delegation-only
        this._lastError = `sync setup failed: ${err instanceof Error ? err.message : String(err)}`;
        this.setSyncStatus("error");
        const rt = this.deps.getRuntime();
        const tf = this.deps.getTokenFactory();
        if (rt != null && tf != null) {
          this.bindRelayFor(session, relayUrl, this.socketlessPlanSteps());
        }
        return { ok: false, reason: this._lastError ?? "sync setup failed" };
      }
    } else if (runtime && tokenFactory) {
      // No private key bytes — delegation only (no encrypted sync)
      this.bindRelayFor(session, relayUrl, this.socketlessPlanSteps());
      this._lastError = "no device key: delegation only, events are not synced";
      this.setSyncStatus("disconnected");
      return { ok: false, reason: this._lastError };
    }
    // #962: no signing key, so no token — nothing can authenticate with the
    // relay and no event is ever pushed. Said, never left "connecting".
    this._lastError = runtime
      ? "no device key: cannot authenticate with the relay, events are not synced"
      : "no runtime: sync cannot start";
    this.setSyncStatus("error");
    return { ok: false, reason: this._lastError };
  }

  /**
   * One signed device self-registration with the relay (#962). True when the
   * relay accepted it. Never throws; the status carries a refusal.
   */
  private async registerDeviceOnce(relayUrl: string, privateKey: Uint8Array): Promise<boolean> {
    try {
      const reg = await registerDeviceWithRelay({
        motebitId: this.deps.getMotebitId(),
        deviceId: this.deps.getDeviceId(),
        publicKey: this.deps.getPublicKey(),
        privateKey,
        syncUrl: relayUrl,
        deviceName: "spatial",
      });
      if (!reg.ok) this._lastError = `device registration refused: ${reg.code}`;
      return reg.ok;
    } catch (err: unknown) {
      this._lastError = `device registration failed: ${err instanceof Error ? err.message : String(err)}`;
      return false;
    }
  }

  /**
   * Retry the device self-registration in the background until the relay
   * accepts it (#962): 1s, doubling to 60s; unref'd timers; ended by
   * `disconnectRelay` or the next `connectRelay`. While it runs the status
   * reads "error". Once accepted, a socket waiting out its reconnect backoff
   * reconnects now.
   */
  private retryRegistration(relayUrl: string): void {
    this.stopRegistrationRetry();
    const loop: { timer: ReturnType<typeof setTimeout> | null; stopped: boolean } = {
      timer: null,
      stopped: false,
    };
    this._registrationRetry = loop;
    this.setSyncStatus("error");
    let delay = 1_000;
    const schedule = (): void => {
      const t = setTimeout(() => {
        loop.timer = null;
        void (async () => {
          if (loop.stopped) return;
          const key = this.deps.getPrivKey();
          const ok = key != null && (await this.registerDeviceOnce(relayUrl, key));
          if (loop.stopped) return;
          if (!ok) {
            delay = Math.min(delay * 2, REGISTRATION_RETRY_MAX_MS);
            schedule();
            return;
          }
          this._registrationRetry = null;
          this._lastError = null;
          const ws = this._wsAdapter;
          if (ws != null && !ws.isConnected) ws.connect();
          this.setSyncStatus("connecting");
        })();
      }, delay);
      (t as { unref?: () => void }).unref?.();
      loop.timer = t;
    };
    schedule();
  }

  private stopRegistrationRetry(): void {
    const loop = this._registrationRetry;
    if (loop == null) return;
    loop.stopped = true;
    if (loop.timer != null) clearTimeout(loop.timer);
    this._registrationRetry = null;
  }

  /**
   * Disconnect from the relay: stop sync, close WebSocket, deregister.
   */
  async disconnectRelay(): Promise<void> {
    // First, synchronously: nothing of this connect reaches the relay again
    // (the runtime removes and aborts its plan-step adapter), and a connect
    // still in flight binds nothing (design 4b §3.2).
    this.deps.getRuntime()?.unbindRelay();
    this._relaySession++;
    this.stopRegistrationRetry();
    // Stop token refresh
    if (this._wsTokenRefreshTimer) {
      clearInterval(this._wsTokenRefreshTimer);
      this._wsTokenRefreshTimer = null;
    }

    // Stop plan sync
    if (this._planSyncEngine) {
      this._planSyncEngine.stop();
      this._planSyncEngine = null;
    }

    // Stop conversation sync
    if (this._convSyncEngine) {
      this._convSyncEngine.stop();
      this._convSyncEngine = null;
    }

    // Unsubscribe event listeners
    if (this._wsUnsubOnEvent) {
      this._wsUnsubOnEvent();
      this._wsUnsubOnEvent = null;
    }
    if (this._syncUnsubscribe) {
      this._syncUnsubscribe();
      this._syncUnsubscribe = null;
    }

    // Close WebSocket
    if (this._wsAdapter) {
      this._wsAdapter.disconnect();
      this._wsAdapter = null;
    }

    // Stop sync engine
    this.deps.getRuntime()?.sync.stop();

    // Stop heartbeat
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    // Best-effort deregistration
    const { relayUrl } = this.deps.getNetworkSettings();
    if (relayUrl !== "") {
      try {
        // `admin:query`, like register; the cached `sync` socket token was
        // refused (#827).
        const tf = this.deps.getTokenFactory();
        const token = tf ? await tf("admin:query") : null;
        const headers: Record<string, string> = {};
        if (token) headers["Authorization"] = `Bearer ${token}`;
        await fetch(`${relayUrl}/api/v1/agents/deregister`, { method: "DELETE", headers });
      } catch {
        // Best-effort
      }
    }

    // Erase private key bytes when disconnecting from relay. The app
    // kernel cooperates by nulling its own reference — `clearPrivKey`
    // reads + erases + nulls in one hop.
    const pk = this.deps.getPrivKey();
    if (pk) {
      secureErase(pk);
      this.deps.clearPrivKey();
    }

    this.setSyncStatus("disconnected");
  }

  /**
   * Run cmdSelfTest exactly once per device. Uses localStorage flag to avoid
   * repeating on subsequent launches. Best-effort — failures are logged, never blocking.
   */
  private async runOnboardingSelfTest(relayUrl: string, authToken: string): Promise<void> {
    const FLAG = "motebit:self-test-done";
    try {
      if (localStorage.getItem(FLAG) === "true") return;
    } catch {
      return; // localStorage unavailable
    }
    const runtime = this.deps.getRuntime();
    if (!runtime) return;

    try {
      const tokenFactory = this.deps.getTokenFactory();
      // Honors the audience cmdSelfTest asks for (`task:submit`, then
      // `task:query`); a factory that ignored it sent `sync` to both (#827).
      const mintToken = async (audience?: TokenAudience): Promise<string> => {
        if (tokenFactory) return tokenFactory(audience);
        return authToken;
      };
      const token = await mintToken();
      if (!token) return;

      const result = await cmdSelfTest(runtime, {
        relay: { relayUrl, authToken: token, motebitId: this.deps.getMotebitId() },
        mintToken,
        // Spatial has no serving path — it is never a worker, so the completion
        // poll could only time out. `auth_verified` (the security pass)
        // terminates immediately and sets the done-flag below.
        serving: false,
        timeoutMs: 30_000,
      });

      // eslint-disable-next-line no-console
      console.log("[self-test]", result.summary);
      if (
        result.data?.status === "passed" ||
        result.data?.status === "auth_verified" ||
        result.data?.status === "skipped"
      ) {
        localStorage.setItem(FLAG, "true");
      }
    } catch (err: unknown) {
      // eslint-disable-next-line no-console
      console.warn("[self-test] error:", err instanceof Error ? err.message : String(err));
    }
  }
}
