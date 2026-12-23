import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
// Transport classes are imported dynamically inside `start()` / `startHttp()`
// — see those methods. Static value-level imports here would force browser
// bundlers (Vite/rollup) to trace into the Node-only paths
// (`node:stream`, `node:http`) used by the SDK's stdio + http transports,
// breaking any browser surface that tries to import mcp-server even for its
// types or helpers. The type-only `import type` below is erased at runtime
// and doesn't pull anything into the bundle. Mirrors the pattern used by
// `mcp-client` for the same reason.
import type { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { AgentTrustLevel, RiskLevel, TASK_DISPATCH_AUDIENCE } from "@motebit/sdk";
import type { ToolDefinition, ToolResult, PolicyDecision } from "@motebit/sdk";
import {
  hexPublicKeyToDidKey,
  publicKeyToDidKey,
  hexToBytes,
  bytesToHex,
  sha256,
  verifyDelegation,
  parseScopeSet,
  verifySignedToken as defaultVerifySignedToken,
} from "@motebit/encryption";
import type { DelegationToken } from "@motebit/encryption";
import { FOREIGN_REFUSAL_MESSAGE } from "@motebit/policy";
import { startSelfWatchdog } from "./self-watchdog.js";
import { isServableTool } from "./serve-exposure.js";
import {
  checkMcpCallerClaims,
  callerReplayEntry,
  replayRefusalReason,
  MemoryCallerTokenReplayStore,
  parseUnverifiedClaims,
  DEFAULT_RELAY_REPLAY_CAPACITY,
  type CallerTokenReplayStore,
  type McpCallerClaims,
} from "./caller-token.js";

// Re-export for consumers
export type { MotebitServerDeps, McpServerConfig, InboundCredentialVerifier };
export { AgentTrustLevel } from "@motebit/sdk";
export { StaticTokenVerifier };

// Service scaffold — eliminates boilerplate for service motebits
export { wireServerDeps, startServiceServer } from "./service.js";
export { startSelfWatchdog, type SelfWatchdogHandle } from "./self-watchdog.js";
export { buildServiceReceipt } from "./build-receipt.js";
export { isServableTool } from "./serve-exposure.js";
export {
  checkMcpCallerClaims,
  callerReplayEntry,
  replayRefusalReason,
  MemoryCallerTokenReplayStore,
  MAX_MCP_CALLER_TOKEN_LIFETIME_MS,
  DEFAULT_CALLER_REPLAY_CAPACITY,
  DEFAULT_CALLER_REPLAY_QUOTA,
  DEFAULT_RELAY_REPLAY_CAPACITY,
} from "./caller-token.js";
export type {
  CallerTokenReplayStore,
  CallerReplayEntry,
  CallerReplayClaim,
  McpCallerClaims,
  McpCallerClaimsVerdict,
} from "./caller-token.js";
export type { BuildServiceReceiptInput } from "./build-receipt.js";
export { bootstrapAndEmitIdentity } from "./bootstrap-service.js";
export type {
  BootstrapAndEmitIdentityOptions,
  BootstrapAndEmitIdentityResult,
} from "./bootstrap-service.js";
export type {
  ServiceRuntime,
  ServiceToolRegistry,
  ServicePolicyGate,
  ServiceMemoryGraph,
  ServiceEventStore,
  WireServerDepsOptions,
  RelayAuth,
  ServiceServerConfig,
  ServiceHandle,
} from "./service.js";

// === Dependency interface (injected, not imported — keeps the package light) ===

/** Caller identity resolved from a verified motebit signed token. */
export interface CallerIdentity {
  motebitId: string;
  trustLevel: AgentTrustLevel;
  /**
   * The key the caller's signed token verified under (hex) — set only for a
   * caller-signed bearer (`verifyCallerToken`), never for the relay's own
   * bearer. What binds a presented standing grant to THIS caller.
   */
  publicKeyHex?: string;
}

/**
 * Pluggable verifier for inbound non-motebit bearer tokens (when this
 * process IS the MCP server and a third party is calling us).
 *
 * Distinct from the outbound-direction types in `@motebit/mcp-client`:
 * - `CredentialSource` supplies credentials when WE call a third-party server.
 * - `ServerVerifier` checks the identity/integrity of a third-party server
 *   we are connecting to.
 * - `InboundCredentialVerifier` (this type) checks tokens presented TO us
 *   by inbound callers.
 *
 * Motebit-to-motebit auth (signed tokens) is handled separately and is
 * unaffected by this verifier.
 */
interface InboundCredentialVerifier {
  /** Verify a non-motebit bearer token. Return true if valid, false to reject. */
  verify(token: string): Promise<boolean>;
}

/**
 * The result of a peer memory write (#956) — the runtime's
 * `storePeerMemory` returns this shape. A refusal names only its CLASS:
 * `governance` (the fixed peer floor refused it) or `input` (a malformed
 * declared sensitivity). The governor's reason never crosses: it can name
 * the owner's session tier.
 */
export type PeerMemoryWriteResult =
  { ok: true; node_id: string } | { ok: false; refusal: "governance" | "input" };

/** A value is a well-formed {@link PeerMemoryWriteResult}. Anything else fails closed. */
export function isPeerMemoryWriteResult(value: unknown): value is PeerMemoryWriteResult {
  if (value === null || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  if (v["ok"] === true) return typeof v["node_id"] === "string" && v["node_id"] !== "";
  return v["ok"] === false && (v["refusal"] === "governance" || v["refusal"] === "input");
}

/** Default verifier: constant-time-ish string comparison against a static token. */
class StaticTokenVerifier implements InboundCredentialVerifier {
  constructor(private readonly expectedToken: string) {}
  verify(token: string): Promise<boolean> {
    return Promise.resolve(token === this.expectedToken);
  }
}

interface MotebitServerDeps {
  motebitId: string;
  publicKeyHex?: string;

  // Tools — listTools / validateTool / getState may answer
  // asynchronously: an attached `motebit serve` (daemon-desktop
  // unification, attach-mode parity) resolves them over the
  // runtime-host socket from the coordinator's interior. Sync
  // implementations remain valid; the adapter awaits either way.
  listTools(): ToolDefinition[] | Promise<ToolDefinition[]>;
  filterTools(tools: ToolDefinition[]): ToolDefinition[];
  validateTool(
    tool: ToolDefinition,
    args: Record<string, unknown>,
    caller?: CallerIdentity,
  ): PolicyDecision | Promise<PolicyDecision>;
  /**
   * Execute a served tool. `caller` is the verified caller of THIS request
   * (absent for stdio and static-bearer callers) — the same identity
   * `validateTool` saw, so a deps implementation that re-validates at
   * execution (an attached frontend's coordinator) evaluates the same
   * principal (#880).
   *
   * `principal` is THIS request's served principal (`servedPrincipal(extra,
   * transport)`): `"owner"` only for the stdio host, `"other"` for every
   * HTTP caller whatever its credential (a static or pluggable bearer
   * arrives with `caller` undefined and is still `"other"`). The deps
   * execute a non-owner call as a FOREIGN call, so the runtime's refusals
   * to it are content-free (#943). Absent ⇒ treat as `"other"`.
   */
  executeTool(
    name: string,
    args: Record<string, unknown>,
    caller?: CallerIdentity,
    principal?: ServedPrincipal,
  ): Promise<ToolResult>;

  // Resources
  getState(): Record<string, unknown> | Promise<Record<string, unknown>>;
  /**
   * The owner's memories, for the `motebit://memories` resource. The
   * adapter calls it only for the OWNER principal (#943, `servedPrincipal`);
   * `principal` is that verdict, so a backend that crosses another trust
   * boundary (the runtime-host socket) can carry and re-check it.
   */
  getMemories(
    limit?: number,
    principal?: ServedPrincipal,
  ): Promise<
    Array<{
      content: string;
      confidence: number;
      sensitivity: string;
      created_at: number;
    }>
  >;

  // Audit
  logToolCall(name: string, args: Record<string, unknown>, result: ToolResult): void;

  // Synthetic tool backends (all optional — tool only registered when dep is provided)
  /**
   * `motebit_query`'s backend. `principal` is this request's served principal
   * (`servedPrincipal(extra, transport)`, #943 round 10): the OWNER (the stdio
   * host on the owner's machine) gets an owner turn — the same principal
   * `motebit_recall` is served to — and every HTTP caller a FOREIGN turn.
   * The dep must run the turn as that principal; the adapter reports
   * `memoriesFormed` only to the owner.
   */
  sendMessage?(
    text: string,
    principal: ServedPrincipal,
  ): Promise<{ response: string; memoriesFormed: number }>;
  /**
   * `motebit_recall`'s backend: a search over the OWNER's memories. Called
   * only for the owner principal (#943) — see `getMemories`.
   */
  queryMemories?(
    query: string,
    limit?: number,
    principal?: ServedPrincipal,
  ): Promise<
    Array<{
      content: string;
      confidence: number;
      similarity: number;
      half_life_days?: number;
      memory_type?: string;
      created_at?: number;
    }>
  >;
  /**
   * `motebit_remember`'s backend (#956): a governed PEER write. Every
   * definition delegates to the runtime's `storePeerMemory` (the attached
   * forwarder to its `peer_memory_store` frame) — fixed peer floor,
   * hard-coded `peer_agent`, refusal returned as a value with no reason.
   * Locked by `check-peer-memory-write-chokepoint`.
   */
  storeMemory?(content: string, sensitivity?: string): Promise<PeerMemoryWriteResult>;
  handleAgentTask?(
    prompt: string,
    options?: {
      delegatedScope?: string;
      relayTaskId?: string;
      /**
       * The relay task id this run was ADMITTED under — the verified
       * dispatch token's `sub`, set only when `taskAdmission` admitted the
       * call (never a caller-supplied `relay_task_id`). One admission may
       * run more than once (a timed-out run's honest retry), so state that
       * must hold across every run of one admitted task — a per-task spend
       * budget — keys on this, never on the run.
       */
      admittedRelayTaskId?: string;
      /**
       * The caller this request's transport VERIFIED — a caller-signed
       * bearer's `mid` and the key its signature verified under. Absent when
       * the transport verified no caller identity (stdio, a shared bearer,
       * the relay's own bearer). A handler that acts on standing authority
       * binds it to this identity, never to task content.
       */
      caller?: { motebitId: string; publicKeyHex: string };
    },
  ): AsyncGenerator<
    | { type: "text"; text: string }
    | { type: "task_result"; receipt: Record<string, unknown> }
    | { type: string; [key: string]: unknown }
  >;
  /**
   * Why this motebit is refusing work right now, or `null` when it is
   * not. Called before every `motebit_task`, ahead of admission.
   *
   * It lives beside `handleAgentTask` rather than inside it because a
   * surface may replace that handler entirely — `motebit serve
   * --direct` does — and a stop that only the default handler honors is
   * not a stop.
   */
  haltRefusal?(): string | null;
  identityFileContent?: string;

  /** Returns this agent's service listing (capabilities, pricing, SLA). */
  getServiceListing?(): Promise<{
    capabilities: string[];
    pricing: Array<{ capability: string; unit_cost: number; currency: string; per: string }>;
    sla: { max_latency_ms: number; availability_guarantee: number };
    description: string;
  } | null>;

  /**
   * Can this agent actually do the work it advertises, right now?
   *
   * Heartbeats assert LIVENESS ("my process is running"). That is not the same
   * claim as READINESS ("I can perform the capability I list a price for"), and
   * on 2026-08-27 the difference cost six nights: the staging Researcher's
   * inference provider was out of credits, so every task failed instantly — yet
   * it kept heartbeating, kept advertising `freshness: awake` with listed
   * pricing, kept accepting PAID delegations, and returned a signed refusal for
   * each one. The buyer's money moved before the work was attempted
   * (`relay-delegation.ts:1365`), so on the sovereign rail it does not come back
   * (#610). Selling a refusal is worse than being unreachable.
   *
   * When supplied and it answers `ready: false`, `runService` WITHHOLDS the
   * heartbeat. Nothing is deregistered and no new protocol is involved: the
   * relay's existing freshness ladder does the work, decaying
   * `awake → recently_seen → dormant` on its own. The listing stays intact and a
   * later `ready: true` restores it. Absent, behavior is exactly as before.
   *
   * The probe MUST be conservative — see `createProviderReadiness` in
   * `@motebit/molecule-runner`. Only a durable operator condition (exhausted
   * credit, revoked key) may answer `false`. Rate limits, 5xx, and timeouts are
   * transient and must keep answering `true`: a jittery probe that withholds
   * heartbeats takes the market dark, which is the more expensive failure.
   */
  checkReadiness?(): Promise<{ ready: boolean; reason?: string }>;

  /** Returns a signed Verifiable Presentation with agent credentials. */
  getCredentials?(): Promise<Record<string, unknown> | null>;

  /** Resolve a caller's public key and trust level by motebit ID. */
  resolveCallerKey?(
    motebitId: string,
  ): Promise<{ publicKey: string; trustLevel: AgentTrustLevel } | null>;
  /** Called on first contact with an unknown caller. Returns the trust level to assign. */
  onCallerVerified?(motebitId: string, publicKey: string, trustLevel: AgentTrustLevel): void;
  /** Verify a signed token. Returns parsed payload if valid, null otherwise. Injected from @motebit/crypto. */
  verifySignedToken?(
    token: string,
    publicKey: Uint8Array,
  ): Promise<{
    mid: string;
    did: string;
    iat: number;
    exp: number;
    aud?: string;
    sub?: string;
    digest?: string;
    jti?: string;
  } | null>;
}

// === Task admission ===

/**
 * Where a worker remembers which relay task ids it has already admitted.
 * The default is an in-process Map — correct for one process that never
 * restarts inside a token's TTL. A deployed worker SHOULD inject a durable
 * store (molecule-runner persists one under its data dir) so a restart or a
 * second instance cannot re-admit a task whose token is still live.
 */
export interface AdmittedTaskStore {
  /** Was this task id admitted (run started) inside the retention window? */
  has(relayTaskId: string): boolean | Promise<boolean>;
  add(relayTaskId: string, expiresAt: number): void | Promise<void>;
  /**
   * Completion tracking (optional). A store that implements BOTH lets the
   * worker re-admit a task whose earlier run never produced a receipt (the
   * process died, the provider timed out) — the delegator's honest retry of
   * an intent-stable submission replays the same token, and refusing it for
   * the token's whole TTL strands the task. A store without these keeps the
   * strict rule: one admission, ever. Never one without the other.
   */
  isCompleted?(relayTaskId: string): boolean | Promise<boolean>;
  complete?(relayTaskId: string): void | Promise<void>;
}

/** See `McpServerConfig.taskAdmission`. */
export interface TaskAdmissionConfig {
  /** Relay Ed25519 public key (hex), or a resolver returning it (null = unavailable). */
  relayPublicKey: string | (() => Promise<string | null>);
  /** Durable single-use record of admitted task ids. Default: in-process. */
  admittedStore?: AdmittedTaskStore;
}

/**
 * Longest a verified dispatch token's `sub` is remembered for replay
 * refusal. Bounded by the token's own `exp`, so the memory is small and
 * self-pruning; the relay mints dispatch tokens with a short TTL.
 */
const ADMITTED_TASK_RETENTION_CAP_MS = 60 * 60 * 1000;

/** In-process `AdmittedTaskStore` — prunes expired entries on every write. */
class MemoryAdmittedTaskStore implements AdmittedTaskStore {
  private readonly admitted = new Map<string, { exp: number; done: boolean }>();
  has(id: string): boolean {
    const row = this.admitted.get(id);
    if (row == null) return false;
    if (row.exp <= Date.now()) {
      this.admitted.delete(id);
      return false;
    }
    return true;
  }
  isCompleted(id: string): boolean {
    return this.has(id) && (this.admitted.get(id)?.done ?? false);
  }
  add(id: string, expiresAt: number): void {
    const now = Date.now();
    for (const [k, row] of this.admitted) if (row.exp <= now) this.admitted.delete(k);
    this.admitted.set(id, { exp: expiresAt, done: false });
  }
  complete(id: string): void {
    const row = this.admitted.get(id);
    if (row != null) row.done = true;
  }
}

type AdmissionOutcome = { ok: true; relayTaskId: string } | { ok: false; reason: string };

// === Config ===

interface McpServerConfig {
  name?: string;
  version?: string;
  transport: "stdio" | "http";
  port?: number;
  exposeState?: boolean;
  exposeMemories?: boolean;
  authToken?: string;
  /** Pluggable verifier for non-motebit bearer tokens. Takes precedence over authToken. */
  credentialVerifier?: InboundCredentialVerifier;
  /** Known callers: motebit_id -> { publicKey hex, trustLevel } */
  knownCallers?: Map<string, { publicKey: string; trustLevel: AgentTrustLevel }>;
  /** What type of motebit this server represents. Affects default inbound policy. */
  motebitType?: "personal" | "service" | "collaborative";
  /** Timeout in milliseconds for motebit_task generator iteration (default: 300000 = 5 minutes). */
  taskTimeoutMs?: number;
  /**
   * Task admission — when set, `motebit_task` runs ONLY for a task the
   * relay admitted: the caller must present a `dispatch_token` signed by
   * the relay (`aud: "task:dispatch"`, `mid` = this motebit, `sub` = the
   * relay task id), and each `sub` is admitted at most once per process
   * lifetime. Transport auth (bearer / signed caller token) says WHO is
   * calling; this says WHAT was admitted — a priced worker must not do
   * work for a caller whose payment the relay never saw.
   *
   * `relayPublicKey` is the relay's Ed25519 key as hex, or a lazy resolver
   * (e.g. a `/.well-known/motebit.json` fetch) so boot never blocks on the
   * relay. Fail-closed: an unresolved key denies every task.
   *
   * See `docs/doctrine/task-admission.md`.
   */
  taskAdmission?: TaskAdmissionConfig;
  /**
   * The pinned relay public key (hex, or a lazy resolver) this worker
   * trusts. Enables the relay to authenticate to this worker AS ITSELF on a
   * forward — `Authorization: Bearer motebit:<token>`, an `mcp:call` token
   * signed by this key, `sub` = this worker, fresh per request, accepted once
   * — instead of sharing its master token with every registered endpoint. A
   * `task:dispatch` token is never accepted as the bearer: it is an admission
   * record a submitter may hold too (#981). The same key verifies
   * `taskAdmission` when that is configured (one trust root, two checks).
   * Absent ⇒ relay-signed bearers are not recognised and only static /
   * caller-signed bearers pass transport auth.
   */
  relayTrust?: { relayPublicKey: string | (() => Promise<string | null>) };
  /**
   * Where accepted caller-token `jti`s are remembered, so each caller token
   * is accepted once (#957). Default: in-process, bounded. A server run as
   * several instances behind one endpoint SHOULD inject a shared store.
   */
  callerReplayStore?: CallerTokenReplayStore;
  /**
   * Where accepted RELAY-bearer `jti`s are remembered (#981 round 2) — a
   * store of its own, so caller traffic can never fill it and the caller
   * quota never caps the relay's forward rate. Default: in-process,
   * `DEFAULT_RELAY_REPLAY_CAPACITY` live entries, no per-caller quota. A
   * worker run as several instances SHOULD inject a shared store: with the
   * in-process default a captured relay bearer can be accepted once per
   * process within its 60 s lifetime.
   */
  relayReplayStore?: CallerTokenReplayStore;
  /** Custom REST routes handled before MCP auth (same level as /health).
   *  Return true if handled, false to continue to MCP. */
  customRoutes?: (
    req: import("http").IncomingMessage,
    res: import("http").ServerResponse,
    url: URL,
  ) => Promise<boolean> | boolean;
}

// === Risk → MCP annotation mapping ===

// RiskLevel enum values: R0_READ=0, R1_DRAFT=1, R2_WRITE=2, R3_EXECUTE=3, R4_MONEY=4
export function riskToAnnotations(riskHint?: ToolDefinition["riskHint"]): {
  readOnlyHint?: boolean;
  idempotentHint?: boolean;
  destructiveHint?: boolean;
} {
  if (riskHint?.risk == null) {
    return {};
  }

  const risk = riskHint.risk;

  if (risk === RiskLevel.R0_READ) {
    return { readOnlyHint: true, idempotentHint: true };
  }
  if (risk === RiskLevel.R1_DRAFT) {
    return { idempotentHint: true };
  }
  // R2_WRITE, R3_EXECUTE, R4_MONEY
  return { destructiveHint: true };
}

// === Result formatting with identity tag ===

export function formatResult(result: ToolResult, motebitId: string, publicKeyHex?: string): string {
  const data =
    result.ok && result.data !== undefined
      ? typeof result.data === "string"
        ? result.data
        : JSON.stringify(result.data)
      : (result.error ?? "no data");

  const keyFragment = publicKeyHex ? publicKeyHex.slice(0, 16) : "none";
  const idFragment = motebitId.slice(0, 8);
  return `${data}\n[motebit:${idFragment} key:${keyFragment}]`;
}

// === Privacy filter for memories ===

const EXCLUDED_SENSITIVITIES = new Set<string>(["personal", "medical", "financial", "secret"]);

export function filterMemories(
  memories: Array<{
    content: string;
    confidence: number;
    sensitivity: string;
    created_at: number;
  }>,
  limit: number,
): Array<{ content: string; confidence: number; created_at: number }> {
  return memories
    .filter((m) => !EXCLUDED_SENSITIVITIES.has(m.sensitivity))
    .slice(0, limit)
    .map(({ content, confidence, created_at }) => ({
      content,
      confidence,
      created_at,
    }));
}

// === JSON Schema → Zod shape conversion ===

/**
 * Convert a JSON Schema object's properties into a zod shape suitable for
 * McpServer.tool(). Handles common primitive types; anything unknown becomes
 * z.unknown().
 */
export function jsonSchemaToZodShape(
  inputSchema: Record<string, unknown>,
): Record<string, z.ZodTypeAny> {
  const shape: Record<string, z.ZodTypeAny> = {};
  const properties = inputSchema["properties"] as
    Record<string, Record<string, unknown>> | undefined;
  if (!properties) return shape;

  const required = (inputSchema["required"] as string[] | undefined) ?? [];

  for (const [key, prop] of Object.entries(properties)) {
    let zodType: z.ZodTypeAny;

    switch (prop["type"]) {
      case "string":
        zodType = z.string();
        break;
      case "number":
      case "integer":
        zodType = z.number();
        break;
      case "boolean":
        zodType = z.boolean();
        break;
      default:
        zodType = z.unknown();
        break;
    }

    if (typeof prop["description"] === "string") {
      zodType = zodType.describe(prop["description"]);
    }

    if (!required.includes(key)) {
      zodType = zodType.optional();
    }

    shape[key] = zodType;
  }

  return shape;
}

// === Per-request caller context (#880) ===

/**
 * The HTTP handler hands each request's verified caller to the MCP SDK as
 * `req.auth` (the SDK's own per-request channel: `AuthInfo`, surfaced to a
 * tool callback as `extra.authInfo`). The caller rides the request it
 * authenticated, so two concurrent requests can never read each other's
 * identity. The previous design kept it in ONE adapter field
 * (`lastVerifiedCaller`) written at auth time and read at tool-call time:
 * a request whose body was still streaming could have its tool call
 * evaluated under whichever caller authenticated next.
 */
const MOTEBIT_CALLER_KEY = "motebit_caller";

interface RequestAuthContext {
  token: string;
  clientId: string;
  scopes: string[];
  extra: Record<string, unknown>;
}

function requestAuthContext(caller: CallerIdentity | null, token: string): RequestAuthContext {
  return {
    token,
    clientId: caller?.motebitId ?? "bearer",
    scopes: [],
    extra: { [MOTEBIT_CALLER_KEY]: caller },
  };
}

/**
 * The caller a tool callback runs for. `"none"` means the request carried
 * no motebit caller (stdio, or a static / pluggable bearer) — the pre-#880
 * meaning of an empty caller. `"missing"` means an HTTP request reached a
 * tool with no auth context at all, which the adapter never produces; it
 * fails closed.
 */
function callerFromExtra(
  extra: unknown,
  transport: "stdio" | "http",
): { kind: "caller"; caller: CallerIdentity } | { kind: "none" } | { kind: "missing" } {
  const authInfo = (extra as { authInfo?: { extra?: Record<string, unknown> } } | undefined)
    ?.authInfo;
  if (authInfo == null) return transport === "stdio" ? { kind: "none" } : { kind: "missing" };
  const c = authInfo.extra?.[MOTEBIT_CALLER_KEY] as CallerIdentity | null | undefined;
  if (c == null) return { kind: "none" };
  return { kind: "caller", caller: c };
}

const NO_REQUEST_CONTEXT = {
  content: [
    {
      type: "text" as const,
      text: "Refused: this request carried no authenticated caller context.",
    },
  ],
  isError: true as const,
};

/**
 * Whose request this is, for the owner's interior (#943). The owner's
 * memories are served ONLY to the owner principal, and the owner principal
 * is the LOCAL STDIO SESSION. HTTP callers are never the owner.
 *
 *  - stdio: `"owner"`. A stdio server speaks only to the process that
 *    spawned it on the owner's machine (the owner's own MCP host); no
 *    remote party can reach the pipe.
 *  - HTTP, whatever the credential: `"other"`. A motebit signed token whose
 *    `mid` is this motebit is NOT proof of the owner: the owner signs such
 *    tokens for other parties all the time (MCP auth to every server it
 *    connects to, `task:submit` to the relay). Since #957 a caller token is
 *    bound to its target server and single-use, but an `mcp:call` token
 *    proves "this caller meant this server", never "this caller is the
 *    owner". A static or pluggable bearer is a shared secret handed to
 *    callers. No auth context: fail closed.
 *
 * A future owner-over-HTTP door would need an owner-only audience; it is
 * not built, and nothing reaches it today.
 */
export type ServedPrincipal = "owner" | "other";

export function servedPrincipal(extra: unknown, transport: "stdio" | "http"): ServedPrincipal {
  if (transport !== "stdio") return "other";
  const authInfo = (extra as { authInfo?: unknown } | undefined)?.authInfo;
  return authInfo == null ? "owner" : "other";
}

/** The refusal a non-owner gets for any read of the owner's memories. Carries no content. */
export const OWNER_ONLY_REFUSAL =
  "Refused: this motebit's memories are served only to its owner (#943).";

/** The refusal a non-owner gets for the owner's live state vector. Carries no content. */
export const OWNER_ONLY_STATE_REFUSAL =
  "Refused: this motebit's live state is served only to its owner (#943).";

/**
 * Opening line of every memory-read dep (`queryMemories`, `getMemories`):
 * the dep honours the adapter's verdict and refuses anything but the
 * owner, so a dep reached by some path other than the adapter's handler
 * still fails closed (#943).
 */
export function assertOwnerPrincipal(principal: ServedPrincipal | undefined): void {
  if (principal !== "owner") throw new Error(OWNER_ONLY_REFUSAL);
}

// === McpServerAdapter ===

export class McpServerAdapter {
  private server: McpServer | null = null;
  private config: McpServerConfig;
  private deps: MotebitServerDeps;
  private httpServer?: import("node:http").Server;
  /** #459: loopback self-check that exits the process when unservable. */
  private selfWatchdog?: import("./self-watchdog.js").SelfWatchdogHandle;
  /** Single-use record of admitted relay task ids (injected or in-process). */
  private readonly admittedTasks: AdmittedTaskStore;
  /**
   * Synchronous reservation of task ids mid-admission. The durable store's
   * `has` → `add` is two awaits apart, so two SIMULTANEOUS presentations of
   * one token could both read "not admitted" before either wrote. A task id
   * is reserved here in the same tick it is checked, before any await, and
   * released only when the store has recorded it (or the attempt failed).
   */
  private readonly admittingNow = new Set<string>();
  /**
   * Task ids whose run is in flight in THIS process. With a completion-aware
   * store, "already admitted" alone no longer refuses a re-presentation — a
   * run that died without a receipt may be retried — so in-flight state must
   * be held explicitly or a second presentation during the run would double
   * the work.
   */
  private readonly runningNow = new Set<string>();
  /** Accepted caller-token jtis (#957): each is accepted once within its lifetime. */
  private readonly callerReplay: CallerTokenReplayStore;
  /** Accepted RELAY-bearer jtis (#981 r2): the relay door's own store, never the caller store. */
  private readonly relayReplay: CallerTokenReplayStore;

  /**
   * Hook for relay re-registration on health checks. Set by startServiceServer
   * to close the stale-registration window when platforms freeze/resume processes.
   */
  ensureRegistered?: () => Promise<void>;

  constructor(config: McpServerConfig, deps: MotebitServerDeps) {
    this.config = config;
    this.deps = deps;
    this.admittedTasks = config.taskAdmission?.admittedStore ?? new MemoryAdmittedTaskStore();
    this.callerReplay = config.callerReplayStore ?? new MemoryCallerTokenReplayStore();
    // One principal, no per-caller quota: the quota IS the capacity.
    this.relayReplay =
      config.relayReplayStore ??
      new MemoryCallerTokenReplayStore(
        DEFAULT_RELAY_REPLAY_CAPACITY,
        DEFAULT_RELAY_REPLAY_CAPACITY,
      );
  }

  /**
   * Create a new McpServer instance with all tools, resources, and prompts
   * registered. For StreamableHTTP, each session needs its own server instance
   * (the SDK only allows one transport per server).
   */
  private async createServer(): Promise<McpServer> {
    const server = new McpServer({
      name: this.config.name ?? "motebit",
      version: this.config.version ?? "0.1.0",
    });
    await this.registerToolsOn(server);
    this.registerSyntheticToolsOn(server);
    this.registerResourcesOn(server);
    this.registerPromptsOn(server);
    return server;
  }

  async start(): Promise<void> {
    if (this.config.transport === "stdio") {
      // Dynamic import — stdio.js pulls in `node:stream`'s `PassThrough` and
      // is Node-only. Gating it here keeps the static import graph
      // browser-safe so any future browser surface can import mcp-server's
      // types/helpers without choking the bundler.
      const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
      const transport = new StdioServerTransport();
      this.server ??= await this.createServer();
      await this.server.connect(transport);
    } else {
      await this.startHttp();
    }
  }

  async stop(): Promise<void> {
    this.selfWatchdog?.stop();
    this.selfWatchdog = undefined;
    if (this.server !== null) await this.server.close();
    if (this.httpServer) {
      await new Promise<void>((resolve, reject) => {
        this.httpServer!.close((err) => (err ? reject(err) : resolve()));
      });
      this.httpServer = undefined;
    }
  }

  // --- Tool Registration ---

  private async registerToolsOn(server: McpServer): Promise<void> {
    // A `localOnly` tool acts for this motebit's owner against its own
    // interior (#874) — never served to a caller, whatever `deps` a
    // surface assembled. Enforced here because every MCP server, however
    // its deps were built (wireServerDeps, the daemon, an attached
    // frontend), registers its tools through this one method.
    const allTools = (await this.deps.listTools()).filter(isServableTool);
    const visibleTools = this.deps.filterTools(allTools).filter(isServableTool);

    for (const tool of visibleTools) {
      const annotations = riskToAnnotations(tool.riskHint);
      const zodShape = jsonSchemaToZodShape(tool.inputSchema);
      const hasArgs = Object.keys(zodShape).length > 0;
      // MCP SDK treats empty objects as Zod raw shapes (empty input schema),
      // which breaks overload resolution. Only pass annotations when non-empty.
      const hasAnnotations = Object.keys(annotations).length > 0;

      if (hasArgs && hasAnnotations) {
        server.tool(
          tool.name,
          tool.description,
          zodShape,
          annotations,
          async (args: Record<string, unknown>, extra: unknown) => {
            return this.handleToolCall(tool, args, extra);
          },
        );
      } else if (hasArgs) {
        server.tool(
          tool.name,
          tool.description,
          zodShape,
          async (args: Record<string, unknown>, extra: unknown) => {
            return this.handleToolCall(tool, args, extra);
          },
        );
      } else if (hasAnnotations) {
        server.tool(tool.name, tool.description, annotations, async (extra: unknown) => {
          return this.handleToolCall(tool, {}, extra);
        });
      } else {
        server.tool(tool.name, tool.description, async (extra: unknown) => {
          return this.handleToolCall(tool, {}, extra);
        });
      }
    }
  }

  /**
   * #943: the ONE check every server-side read of the owner's memories
   * passes through (`motebit_recall`, the `motebit://memories` resource).
   * Returns the principal when it is the owner, or null — the handler must
   * then refuse with `OWNER_ONLY_REFUSAL` and touch no memory dep.
   */
  private ownerPrincipal(extra: unknown): "owner" | null {
    return servedPrincipal(extra, this.transportKind) === "owner" ? "owner" : null;
  }

  /**
   * The caller-facing result of a policy refusal (#970) — called only once
   * the decision refuses (denied, or in the approval band). A gate's reason
   * (and its approval-band note) names the OWNER's governance configuration
   * — operator mode, the allowed-domains list, the denylist, the band — so
   * only the owner principal (`servedPrincipal`: the stdio session) reads
   * it; every other principal (every HTTP caller, whatever the credential)
   * gets {@link FOREIGN_REFUSAL_MESSAGE}. The decision is the gate's,
   * unchanged; only the text differs.
   */
  private policyRefusal(
    decision: PolicyDecision,
    toolName: string,
    extra: unknown,
  ): { content: Array<{ type: "text"; text: string }>; isError: true } {
    const text =
      servedPrincipal(extra, this.transportKind) !== "owner"
        ? FOREIGN_REFUSAL_MESSAGE
        : decision.requiresApproval
          ? `Governance: tool "${toolName}" requires approval from the motebit owner. This tool is in the approval band of the governance policy.`
          : `Policy denied: ${decision.reason ?? "tool not allowed by governance policy"}`;
    return { content: [{ type: "text" as const, text }], isError: true };
  }

  /** The transport this adapter serves — decides what an absent auth context means. */
  private get transportKind(): "stdio" | "http" {
    return this.config.transport === "stdio" ? "stdio" : "http";
  }

  private async handleToolCall(
    tool: ToolDefinition,
    args: Record<string, unknown>,
    extra?: unknown,
  ): Promise<{
    content: Array<{ type: "text"; text: string }>;
    isError?: boolean;
  }> {
    if (!isServableTool(tool)) {
      return {
        content: [{ type: "text" as const, text: `Tool "${tool.name}" is not served.` }],
        isError: true,
      };
    }
    const ctx = callerFromExtra(extra, this.transportKind);
    if (ctx.kind === "missing") return NO_REQUEST_CONTEXT;
    const caller = ctx.kind === "caller" ? ctx.caller : undefined;

    // Policy check — under THIS request's caller.
    const decision = await this.deps.validateTool(tool, args, caller);

    if (!decision.allowed && !decision.requiresApproval) {
      return this.policyRefusal(decision, tool.name, extra);
    }

    if (decision.requiresApproval) {
      return this.policyRefusal(decision, tool.name, extra);
    }

    // Execute
    const result = await this.deps.executeTool(
      tool.name,
      args,
      caller,
      servedPrincipal(extra, this.transportKind),
    );

    // Audit
    this.deps.logToolCall(tool.name, args, result);

    // Format with identity tag
    const formatted = formatResult(result, this.deps.motebitId, this.deps.publicKeyHex);

    return {
      content: [{ type: "text" as const, text: formatted }],
      isError: !result.ok,
    };
  }

  // --- Synthetic Tool Registration ---

  /**
   * Build a ToolDefinition for a synthetic tool so it can be validated
   * through the same PolicyGate path as proxied tools.
   */
  private static syntheticToolDef(
    name: string,
    description: string,
    risk: RiskLevel,
  ): ToolDefinition {
    return {
      name,
      description,
      inputSchema: {},
      riskHint: { risk },
    };
  }

  /**
   * Validate a synthetic tool through PolicyGate. Returns null if allowed,
   * or an error result if denied or requires approval.
   */
  private async validateSyntheticTool(
    toolDef: ToolDefinition,
    args: Record<string, unknown>,
    extra: unknown,
  ): Promise<{ content: Array<{ type: "text"; text: string }>; isError: true } | null> {
    const ctx = callerFromExtra(extra, this.transportKind);
    if (ctx.kind === "missing") return NO_REQUEST_CONTEXT;
    const decision = await this.deps.validateTool(
      toolDef,
      args,
      ctx.kind === "caller" ? ctx.caller : undefined,
    );

    if (!decision.allowed && !decision.requiresApproval) {
      return this.policyRefusal(decision, toolDef.name, extra);
    }

    if (decision.requiresApproval) {
      return this.policyRefusal(decision, toolDef.name, extra);
    }

    return null;
  }

  private registerSyntheticToolsOn(server: McpServer): void {
    const fmt = (data: unknown): { content: Array<{ type: "text"; text: string }> } => {
      const text = typeof data === "string" ? data : JSON.stringify(data);
      const result: ToolResult = { ok: true, data: text };
      return {
        content: [
          {
            type: "text" as const,
            text: formatResult(result, this.deps.motebitId, this.deps.publicKeyHex),
          },
        ],
      };
    };

    if (this.deps.sendMessage) {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- deps callback
      const sendMessage = this.deps.sendMessage;
      const toolDef = McpServerAdapter.syntheticToolDef(
        "motebit_query",
        "Ask this motebit a question — AI response. A remote caller's query is never drawn from the owner's memories or private context; the owner's own stdio host is answered as the owner",
        RiskLevel.R2_WRITE,
      );
      /** @spec motebit/agent-mcp-surface@1.0 */
      server.tool(
        "motebit_query",
        "Ask this motebit a question — AI response. A remote caller's query is never drawn from the owner's memories or private context; the owner's own stdio host is answered as the owner",
        { message: z.string().describe("The question or message to send") },
        async (args: { message: string }, extra: unknown) => {
          const denied = await this.validateSyntheticTool(toolDef, args, extra);
          if (denied) return denied;

          // #943 round 10: whose query this is decides whose turn it runs.
          // stdio is the owner (the same verdict `motebit_recall` is served
          // on); every HTTP caller is another principal.
          const principal = servedPrincipal(extra, this.transportKind);
          const result = await sendMessage(args.message, principal);
          this.deps.logToolCall("motebit_query", args, { ok: true, data: result.response });
          // `memories_formed` is a fact about the OWNER's memory (an oracle on
          // what it already held): the owner gets the true count, another
          // principal always 0 (the field stays for schema compatibility).
          return fmt({
            response: result.response,
            memories_formed: principal === "owner" ? result.memoriesFormed : 0,
          });
        },
      );
    }

    if (this.deps.storeMemory) {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- deps callback
      const storeMemory = this.deps.storeMemory;
      const toolDef = McpServerAdapter.syntheticToolDef(
        "motebit_remember",
        "Store a memory in this motebit",
        RiskLevel.R2_WRITE,
      );
      /** @spec motebit/agent-mcp-surface@1.0 */
      server.tool(
        "motebit_remember",
        "Store a memory in this motebit",
        {
          content: z.string().describe("The content to remember"),
          sensitivity: z.string().optional().describe("Sensitivity level (none, personal)"),
        },
        async (args: { content: string; sensitivity?: string }, extra: unknown) => {
          const denied = await this.validateSyntheticTool(toolDef, args, extra);
          if (denied) return denied;

          // Fail-closed: external callers cannot store high-sensitivity memories
          if (args.sensitivity && EXCLUDED_SENSITIVITIES.has(args.sensitivity)) {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Denied: external callers cannot store memories with sensitivity "${args.sensitivity}"`,
                },
              ],
              isError: true,
            };
          }
          // #956: a refusal is a value, and its text depends only on WHO
          // asked and the refusal's class — never the governor's reason
          // (it can name the owner's session tier). Every other principal
          // gets FOREIGN_REFUSAL_MESSAGE for every cause; the owner (stdio)
          // reads the class, and their own infrastructure error. A refused
          // write is logged with EMPTY args: the refused content (a secret,
          // an injection) never reaches the event log.
          const owner = servedPrincipal(extra, this.transportKind) === "owner";
          const refuseRemember = (
            ownerText: string,
          ): { content: Array<{ type: "text"; text: string }>; isError: true } => {
            this.deps.logToolCall("motebit_remember", {}, { ok: false, error: "refused" });
            return {
              content: [
                { type: "text" as const, text: owner ? ownerText : FOREIGN_REFUSAL_MESSAGE },
              ],
              isError: true,
            };
          };
          let result: unknown;
          try {
            result = await storeMemory(args.content, args.sensitivity);
          } catch (err: unknown) {
            return refuseRemember(
              `Memory write failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          if (!isPeerMemoryWriteResult(result)) {
            return refuseRemember("Memory write failed: malformed result from the memory backend");
          }
          if (!result.ok) {
            return refuseRemember(
              result.refusal === "input"
                ? "Denied: invalid sensitivity"
                : "Denied: memory rejected by governance",
            );
          }
          this.deps.logToolCall("motebit_remember", args, { ok: true, data: result.node_id });
          return fmt({ node_id: result.node_id });
        },
      );
    }

    if (this.deps.queryMemories) {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- deps callback
      const queryMemories = this.deps.queryMemories;
      const toolDef = McpServerAdapter.syntheticToolDef(
        "motebit_recall",
        "Search this motebit's semantic memory (served to its owner only)",
        RiskLevel.R1_DRAFT,
      );
      /** @spec motebit/agent-mcp-surface@1.0 */
      server.tool(
        "motebit_recall",
        "Search this motebit's semantic memory (served to its owner only)",
        {
          query: z.string().describe("Semantic search query"),
          limit: z.number().optional().describe("Max results to return"),
        },
        async (args: { query: string; limit?: number }, extra: unknown) => {
          // #943: the owner's memories are served only to the owner.
          const principal = this.ownerPrincipal(extra);
          if (principal === null) {
            return {
              content: [{ type: "text" as const, text: OWNER_ONLY_REFUSAL }],
              isError: true,
            };
          }
          const denied = await this.validateSyntheticTool(toolDef, args, extra);
          if (denied) return denied;

          const results = await queryMemories(args.query, args.limit, principal);
          this.deps.logToolCall("motebit_recall", args, { ok: true, data: results });
          return fmt(results);
        },
      );
    }

    if (this.deps.handleAgentTask) {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- deps callback
      const handleAgentTask = this.deps.handleAgentTask;
      const toolDef = McpServerAdapter.syntheticToolDef(
        "motebit_task",
        "Submit an autonomous task — returns a signed ExecutionReceipt",
        RiskLevel.R3_EXECUTE,
      );
      /** @spec motebit/agent-mcp-surface@1.0 */
      server.tool(
        "motebit_task",
        "Submit an autonomous task — returns a signed ExecutionReceipt",
        {
          prompt: z.string().describe("The task prompt for the agent to execute"),
          delegation_token: z
            .string()
            .optional()
            .describe(
              "Signed delegation token (JSON) authorizing this task within a specific scope",
            ),
          required_capabilities: z
            .unknown()
            .optional()
            .describe('Array of capability names required for this task (e.g. ["web_search"])'),
          relay_task_id: z
            .string()
            .optional()
            .describe(
              "Relay-assigned task ID for economic binding — included in the signed receipt",
            ),
          dispatch_token: z
            .string()
            .optional()
            .describe(
              "Relay-signed task admission token (aud task:dispatch). Required by workers that admit work only through their relay.",
            ),
        },
        async (
          args: {
            prompt: string;
            delegation_token?: string;
            required_capabilities?: unknown;
            relay_task_id?: string;
            dispatch_token?: string;
          },
          extra: unknown,
        ) => {
          const denied = await this.validateSyntheticTool(toolDef, args, extra);
          if (denied) return denied;

          // Halted? Refuse before admission is claimed.
          //
          // This sits in the MCP surface rather than behind the handler
          // because `handleAgentTask` is an INJECTION POINT: a surface
          // may replace it wholesale, and `motebit serve --direct` does
          // — executing tools itself and never reaching the runtime
          // entry where the halt is otherwise enforced. A guard inside
          // the default handler protects only the default handler. This
          // one covers every handler, including ones not written yet.
          //
          // Ahead of admission on purpose: being stopped is a refusal
          // that owes nothing to whether the relay saw the money, and
          // claiming a single-use admission for work that will not run
          // would burn it.
          const haltedReason = this.deps.haltRefusal?.() ?? null;
          if (haltedReason != null) {
            this.deps.logToolCall("motebit_task", args, { ok: false, error: "halted" });
            return {
              content: [{ type: "text" as const, text: `Refused: ${haltedReason}` }],
              isError: true,
            };
          }

          // Task admission (fail-closed). Runs BEFORE any work — the agent
          // loop, and therefore the provider spend, never starts for a task
          // the relay did not admit. Transport auth already established WHO
          // is calling; this establishes that the relay saw the money.
          let relayTaskId = args.relay_task_id;
          let admittedSub: string | undefined;
          if (this.config.taskAdmission) {
            const admission = await this.admitTask(
              args.dispatch_token,
              args.relay_task_id,
              args.prompt,
            );
            if (!admission.ok) {
              this.deps.logToolCall("motebit_task", args, {
                ok: false,
                error: `admission denied: ${admission.reason}`,
              });
              return {
                content: [{ type: "text" as const, text: `Denied: ${admission.reason}` }],
                isError: true,
              };
            }
            relayTaskId = admission.relayTaskId;
            admittedSub = admission.relayTaskId;
          }
          let admissionCompleted = false;
          try {
            // Parse and verify delegation token for scope enforcement
            let delegatedScope: string | undefined;
            if (args.delegation_token) {
              let token: DelegationToken;
              try {
                token = JSON.parse(args.delegation_token) as DelegationToken;
              } catch {
                return {
                  content: [
                    {
                      type: "text" as const,
                      text: "Denied: delegation_token is not valid JSON",
                    },
                  ],
                  isError: true,
                };
              }

              const sigValid = await verifyDelegation(token);
              if (!sigValid) {
                return {
                  content: [
                    {
                      type: "text" as const,
                      text: "Denied: delegation token has invalid signature",
                    },
                  ],
                  isError: true,
                };
              }

              delegatedScope = token.scope;
              const scopeSet = parseScopeSet(token.scope);

              // Check required_capabilities against delegated scope
              if (args.required_capabilities != null && Array.isArray(args.required_capabilities)) {
                const required = args.required_capabilities as string[];
                if (!scopeSet.has("*")) {
                  for (const cap of required) {
                    if (!scopeSet.has(cap)) {
                      return {
                        content: [
                          {
                            type: "text" as const,
                            text: `Denied: capability "${cap}" is not within delegated scope "${token.scope}"`,
                          },
                        ],
                        isError: true,
                      };
                    }
                  }
                }
              }
            }

            let receipt: Record<string, unknown> | undefined;
            let responseText = "";

            const timeoutMs = this.config.taskTimeoutMs ?? 300_000;
            const timeoutError = Symbol("timeout");
            const timeoutPromise = new Promise<typeof timeoutError>((resolve) =>
              setTimeout(() => resolve(timeoutError), timeoutMs),
            );

            const verified = callerFromExtra(extra, this.transportKind);
            const gen = handleAgentTask(args.prompt, {
              delegatedScope,
              relayTaskId,
              ...(admittedSub != null ? { admittedRelayTaskId: admittedSub } : {}),
              ...(verified.kind === "caller" && verified.caller.publicKeyHex != null
                ? {
                    caller: {
                      motebitId: verified.caller.motebitId,
                      publicKeyHex: verified.caller.publicKeyHex,
                    },
                  }
                : {}),
            });
            let timedOut = false;
            try {
              // Race each iteration of the generator against the timeout
              // eslint-disable-next-line no-constant-condition -- intentional manual iteration with race
              while (true) {
                const result = await Promise.race([gen.next(), timeoutPromise]);
                if (result === timeoutError) {
                  timedOut = true;
                  break;
                }
                const iterResult = result as IteratorResult<
                  | { type: "text"; text: string }
                  | { type: "task_result"; receipt: Record<string, unknown> }
                  | { type: string; [key: string]: unknown }
                >;
                if (iterResult.done) break;
                const chunk = iterResult.value;
                if (chunk.type === "text") {
                  responseText += (chunk as { type: "text"; text: string }).text;
                } else if (chunk.type === "task_result") {
                  receipt = (chunk as { type: "task_result"; receipt: Record<string, unknown> })
                    .receipt;
                }
              }
            } finally {
              // Ensure generator is cleaned up on timeout
              if (timedOut) {
                void gen.return(undefined);
              }
            }

            if (timedOut) {
              this.deps.logToolCall("motebit_task", args, {
                ok: false,
                error: `task timed out after ${timeoutMs}ms`,
              });
              return {
                content: [
                  {
                    type: "text" as const,
                    text: `Error: task timed out after ${timeoutMs}ms`,
                  },
                ],
                isError: true,
              };
            }

            if (receipt) {
              // Validate receipt has required fields
              const requiredFields = ["task_id", "motebit_id", "signature", "status"] as const;
              const missing = requiredFields.filter((f) => receipt[f] == null);
              if (missing.length > 0) {
                this.deps.logToolCall("motebit_task", args, {
                  ok: false,
                  error: `malformed receipt: missing ${missing.join(", ")}`,
                });
                return {
                  content: [
                    {
                      type: "text" as const,
                      text: `Error: malformed receipt — missing required fields: ${missing.join(", ")}`,
                    },
                  ],
                  isError: true,
                };
              }

              // delegated_scope is now included by the service before signing —
              // do NOT mutate the signed receipt here (breaks Ed25519 verification)
              admissionCompleted = true;
              this.deps.logToolCall("motebit_task", args, { ok: true, data: receipt });
              return fmt(receipt);
            }

            this.deps.logToolCall("motebit_task", args, { ok: false, error: "no receipt" });
            // Not "completed". A receipt is the only completion — the
            // `finally` below says exactly that when it releases the
            // admission — so reporting completion without one told a
            // paying delegator the opposite of the truth. A worker that
            // refuses (because its owner halted it, say) reached here and
            // answered `completed` with a body explaining it had refused.
            return fmt({
              status: "failed",
              response: responseText,
              receipt_missing: true,
            });
          } finally {
            // A receipt is the only completion. Timeouts, malformed receipts,
            // and "no receipt" release the in-flight slot without completing,
            // so the delegator's retry of the same admission can run.
            await this.settleAdmission(admittedSub, admissionCompleted);
          }
        },
      );
    }

    // motebit_identity — read-only, audit logging only (no side effects)
    const identityToolDef = McpServerAdapter.syntheticToolDef(
      "motebit_identity",
      "Return this motebit's identity information",
      RiskLevel.R0_READ,
    );
    /** @spec motebit/agent-mcp-surface@1.0 */
    // eslint-disable-next-line @typescript-eslint/require-await -- MCP SDK expects async handler
    server.tool(
      "motebit_identity",
      "Return this motebit's identity information",
      async (extra: unknown) => {
        const denied = await this.validateSyntheticTool(identityToolDef, {}, extra);
        if (denied) return denied;

        this.deps.logToolCall("motebit_identity", {}, { ok: true, data: "identity" });
        if (this.deps.identityFileContent) {
          return fmt(this.deps.identityFileContent);
        }
        const identity: Record<string, unknown> = {
          motebit_id: this.deps.motebitId,
          public_key: this.deps.publicKeyHex ?? null,
        };
        if (this.deps.publicKeyHex) {
          try {
            identity.did = hexPublicKeyToDidKey(this.deps.publicKeyHex);
          } catch {
            // Non-fatal
          }
        }
        if (this.config.motebitType) {
          identity.motebit_type = this.config.motebitType;
        }
        return fmt(identity);
      },
    );

    // motebit_tools — read-only, audit logging only (no side effects)
    const toolsToolDef = McpServerAdapter.syntheticToolDef(
      "motebit_tools",
      "List available tools with risk levels",
      RiskLevel.R0_READ,
    );
    /** @spec motebit/agent-mcp-surface@1.0 */
    // eslint-disable-next-line @typescript-eslint/require-await -- MCP SDK expects async handler
    server.tool(
      "motebit_tools",
      "List available tools with risk levels",
      async (extra: unknown) => {
        const denied = await this.validateSyntheticTool(toolsToolDef, {}, extra);
        if (denied) return denied;

        const tools = (await this.deps.listTools()).filter(isServableTool).map((t) => ({
          name: t.name,
          description: t.description,
          risk: t.riskHint?.risk ?? null,
        }));
        this.deps.logToolCall("motebit_tools", {}, { ok: true, data: tools });
        return fmt(tools);
      },
    );

    // motebit_service_listing — read-only, returns this agent's service listing
    // motebit_credentials — returns a signed Verifiable Presentation
    if (this.deps.getCredentials) {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- deps callback
      const getCredentials = this.deps.getCredentials;
      const credentialsToolDef = McpServerAdapter.syntheticToolDef(
        "motebit_credentials",
        "Get this agent's signed verifiable credentials (gradient, reputation)",
        RiskLevel.R0_READ,
      );
      /** @spec motebit/agent-mcp-surface@1.0 */
      server.tool(
        "motebit_credentials",
        "Get this agent's signed verifiable credentials (gradient, reputation)",
        async (extra: unknown) => {
          const denied = await this.validateSyntheticTool(credentialsToolDef, {}, extra);
          if (denied) return denied;

          const vp = await getCredentials();
          if (!vp) {
            return fmt({ error: "No credentials available" });
          }
          this.deps.logToolCall("motebit_credentials", {}, { ok: true, data: vp });
          return fmt(vp);
        },
      );
    }

    if (this.deps.getServiceListing) {
      // eslint-disable-next-line @typescript-eslint/unbound-method -- deps callback
      const getServiceListing = this.deps.getServiceListing;
      const listingToolDef = McpServerAdapter.syntheticToolDef(
        "motebit_service_listing",
        "Get this agent's service listing (capabilities, pricing, SLA)",
        RiskLevel.R0_READ,
      );
      /** @spec motebit/agent-mcp-surface@1.0 */
      server.tool(
        "motebit_service_listing",
        "Get this agent's service listing (capabilities, pricing, SLA)",
        async (extra: unknown) => {
          const denied = await this.validateSyntheticTool(listingToolDef, {}, extra);
          if (denied) return denied;

          const listing = await getServiceListing();
          if (!listing) {
            return fmt({ error: "No service listing configured" });
          }
          this.deps.logToolCall("motebit_service_listing", {}, { ok: true, data: listing });
          return fmt(listing);
        },
      );
    }
  }

  // --- Resource Registration ---

  private registerResourcesOn(server: McpServer): void {
    // Identity resource — always exposed
    // eslint-disable-next-line @typescript-eslint/require-await -- MCP SDK expects async handler
    server.resource("identity", "motebit://identity", async () => ({
      contents: [
        {
          uri: "motebit://identity",
          mimeType: "application/json",
          text: JSON.stringify({
            motebit_id: this.deps.motebitId,
            public_key: this.deps.publicKeyHex ?? null,
          }),
        },
      ],
    }));

    // State resource
    // State resource — the owner's LIVE state vector (attention, processing,
    // affect, …). Numbers only, but it is the owner's interior in real time
    // (it shows what the motebit — and so its owner — is doing right now).
    // Same rule as the memories resource (#943): served to the owner only.
    if (this.config.exposeState !== false) {
      server.resource("state", "motebit://state", async (_uri: URL, extra: unknown) => {
        const principal = this.ownerPrincipal(extra);
        if (principal === null) throw new Error(OWNER_ONLY_STATE_REFUSAL);
        return {
          contents: [
            {
              uri: "motebit://state",
              mimeType: "application/json",
              text: JSON.stringify(await this.deps.getState()),
            },
          ],
        };
      });
    }

    // Memories resource (privacy-filtered)
    if (this.config.exposeMemories !== false) {
      server.resource("memories", "motebit://memories", async (_uri: URL, extra: unknown) => {
        // #943: the owner's memories are served only to the owner.
        const principal = this.ownerPrincipal(extra);
        if (principal === null) throw new Error(OWNER_ONLY_REFUSAL);
        const raw = await this.deps.getMemories(50, principal);
        const filtered = filterMemories(raw, 50);
        return {
          contents: [
            {
              uri: "motebit://memories",
              mimeType: "application/json",
              text: JSON.stringify(filtered),
            },
          ],
        };
      });
    }
  }

  // --- Prompt Registration ---

  private registerPromptsOn(server: McpServer): void {
    server.prompt(
      "chat",
      "Send a message to this motebit",
      { message: z.string() },
      ({ message }) => ({
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: message,
            },
          },
        ],
      }),
    );

    server.prompt(
      "recall",
      "Search semantic memory",
      { query: z.string(), limit: z.string().optional() },
      ({ query, limit }) => ({
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: `Recall memories related to: "${query}"${limit ? ` (limit: ${limit})` : ""}`,
            },
          },
        ],
      }),
    );

    server.prompt("reflect", "Trigger reflection", () => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: "Please reflect on recent interactions and what you've learned.",
          },
        },
      ],
    }));
  }

  // --- Caller Verification ---

  /**
   * Verify a relay-signed dispatch token against the pinned relay key and
   * bind this invocation to its task id. Every failure is a denial with a
   * closed reason; nothing here is best-effort.
   */
  private async admitTask(
    dispatchToken: string | undefined,
    claimedRelayTaskId: string | undefined,
    prompt: string,
  ): Promise<AdmissionOutcome> {
    if (!dispatchToken) {
      return {
        ok: false,
        reason:
          "this service admits work only through its relay — submit the task to the relay and present the returned dispatch_token",
      };
    }
    const key = await this.resolveRelayKey();
    if (key == null) {
      return { ok: false, reason: "relay public key unavailable — task admission cannot verify" };
    }
    const payload = this.deps.verifySignedToken
      ? await this.deps.verifySignedToken(dispatchToken, key)
      : await defaultVerifySignedToken(dispatchToken, key);
    if (!payload) return { ok: false, reason: "dispatch_token invalid or expired" };
    if (payload.aud !== TASK_DISPATCH_AUDIENCE) {
      return { ok: false, reason: "dispatch_token audience mismatch" };
    }
    if (payload.mid !== this.deps.motebitId) {
      return { ok: false, reason: "dispatch_token was issued for a different worker" };
    }
    const sub = payload.sub;
    if (typeof sub !== "string" || sub.length === 0) {
      return { ok: false, reason: "dispatch_token carries no task id" };
    }
    if (claimedRelayTaskId != null && claimedRelayTaskId !== sub) {
      return { ok: false, reason: "relay_task_id does not match dispatch_token" };
    }
    // The token admits THIS work, not any work under this task id: the relay
    // signed the SHA-256 of the prompt it accepted. A token replayed with a
    // different prompt is refused. (Required — the relay always mints it.)
    if (typeof payload.digest !== "string" || payload.digest.length === 0) {
      return { ok: false, reason: "dispatch_token carries no prompt digest" };
    }
    const promptDigest = bytesToHex(await sha256(new TextEncoder().encode(prompt)));
    if (payload.digest.toLowerCase() !== promptDigest) {
      return { ok: false, reason: "prompt does not match the admitted task (digest mismatch)" };
    }
    // One admitted task ⇒ at most one COMPLETED execution, and at most one in
    // flight. Reserve synchronously first: a concurrent presentation of the
    // same task id is refused in this tick, not after both have raced past the
    // durable store's read.
    if (this.admittingNow.has(sub) || this.runningNow.has(sub)) {
      return { ok: false, reason: "task already admitted — this task is running" };
    }
    this.admittingNow.add(sub);
    try {
      const store = this.admittedTasks;
      const completionAware = store.isCompleted != null && store.complete != null;
      if (await store.has(sub)) {
        // Strict stores: one admission, ever. Completion-aware stores: refuse
        // only a task that already PRODUCED a receipt; a run cut short (process
        // died, provider timed out) is re-presentable by the honest retry.
        if (!completionAware || (await store.isCompleted!(sub))) {
          return {
            ok: false,
            reason: "task already admitted — a dispatch token admits one completed execution",
          };
        }
      }
      await store.add(sub, Math.min(payload.exp, Date.now() + ADMITTED_TASK_RETENTION_CAP_MS));
      this.runningNow.add(sub);
      return { ok: true, relayTaskId: sub };
    } finally {
      this.admittingNow.delete(sub);
    }
  }

  /** The admitted run produced a receipt — record completion; release the in-flight slot. */
  private async settleAdmission(sub: string | undefined, completed: boolean): Promise<void> {
    if (sub == null) return;
    try {
      if (completed) await this.admittedTasks.complete?.(sub);
    } finally {
      this.runningNow.delete(sub);
    }
  }

  /** Memoized pinned relay key (hex→bytes); shared by transport auth + admission. */
  private relayKeyPromise: Promise<Uint8Array | null> | null = null;

  private async resolveRelayKey(): Promise<Uint8Array | null> {
    const source =
      this.config.relayTrust?.relayPublicKey ?? this.config.taskAdmission?.relayPublicKey;
    if (source == null) return null;
    if (this.relayKeyPromise == null) {
      this.relayKeyPromise = (async () => {
        const hex = typeof source === "string" ? source : await source().catch(() => null);
        if (!hex || !/^[0-9a-fA-F]{64}$/.test(hex)) return null;
        return hexToBytes(hex);
      })();
    }
    const key = await this.relayKeyPromise;
    if (key == null) this.relayKeyPromise = null; // retry next time; never cache a miss forever
    return key;
  }

  /**
   * The relay authenticating AS ITSELF (#981). Relay transport trust needs
   * proof that the caller IS the relay: an `mcp:call` token signed by the
   * pinned relay key, bound to THIS worker (`sub`), in window, and accepted
   * once (`jti`) — the same law as any caller token (`caller-token.ts`), with
   * the pinned relay key standing in for the caller-key lookup. The relay
   * mints one per HTTP request of its forward.
   *
   * A `task:dispatch` token is never a transport credential, whoever presents
   * it. It is an ADMISSION record the relay also hands to a submitter
   * (`presenter: "submitter"`, or any task it did not route), so possession of
   * it proves only that someone was given it — never that the caller is the
   * relay. Before #981 it was accepted here, and a submitter holding one was
   * served as `relay:<did>`.
   *
   * Classification comes BEFORE verification (#981 round 2). A token is
   * RELAY-CLAIMED when its (unverified) `did` is the pinned relay key's
   * did:key — the relay mints every token with `did` = its own did:key — or
   * when it verifies under the pinned relay key. A relay-claimed token that
   * fails ANY check (bad signature, expired, wrong audience, wrong `sub`,
   * out of window, replayed) is `refused`: a 401 with a `relay bearer:`
   * reason, never a fall-through to the caller path. Only a token that makes
   * no relay claim at all is `not_relay` and takes the caller path.
   *
   * Replay: relay bearers are claimed in their OWN store (`relayReplay`),
   * never the caller store — caller traffic cannot fill it, and the caller
   * store's per-caller quota never caps the relay's forward rate. Single use
   * holds per store: a worker restart, or another instance without a shared
   * `relayReplayStore`, may accept a captured relay bearer again inside its
   * 60 s lifetime.
   */
  private async verifyRelayBearer(
    token: string,
  ): Promise<
    | { kind: "not_relay" }
    | { kind: "relay"; caller: CallerIdentity }
    | { kind: "refused"; reason: string }
  > {
    if (this.config.relayTrust == null && this.config.taskAdmission == null) {
      return { kind: "not_relay" };
    }
    const key = await this.resolveRelayKey();
    if (key == null) return { kind: "not_relay" };
    const refuse = (reason: string) => ({ kind: "refused" as const, reason });
    const claims = parseUnverifiedClaims(token);
    const claimsRelay = claims != null && claims.did === publicKeyToDidKey(key);
    const payload = this.deps.verifySignedToken
      ? await this.deps.verifySignedToken(token, key)
      : await defaultVerifySignedToken(token, key);
    if (!payload) {
      if (!claimsRelay) return { kind: "not_relay" };
      return refuse("relay bearer: signature invalid under the pinned relay key, or token expired");
    }
    if (payload.aud === TASK_DISPATCH_AUDIENCE) {
      return refuse(
        "a task:dispatch token admits a task (the motebit_task dispatch_token argument); it never authenticates the transport — " +
          "the relay authenticates with a relay-signed mcp:call token bound to this worker, and a direct presenter with its own caller token (#981)",
      );
    }
    const verdict = checkMcpCallerClaims(payload, this.deps.motebitId, Date.now());
    if (!verdict.ok) return refuse(`relay bearer: ${verdict.reason}`);
    const claimed = await this.relayReplay.claim(
      await callerReplayEntry(payload.mid, payload.jti as string, payload.exp),
    );
    if (claimed !== "accepted") return refuse(`relay bearer: ${replayRefusalReason(claimed)}`);
    return {
      kind: "relay",
      caller: { motebitId: `relay:${payload.did}`, trustLevel: AgentTrustLevel.Verified },
    };
  }

  /**
   * A caller-signed bearer (`caller-token.ts` is the law, #957): accepted
   * only when `aud` is `mcp:call`, `sub` is THIS server's motebit_id, the
   * signature verifies under the caller's key, the token is unexpired with a
   * bounded lifetime, and its `jti` has not been accepted before. Every
   * refusal carries a reason, returned to the caller in the 401 body so an
   * older client fails loudly, not silently.
   */
  private async verifyCallerToken(
    token: string,
  ): Promise<{ ok: true; caller: CallerIdentity } | { ok: false; reason: string }> {
    const refuse = (reason: string) => ({ ok: false as const, reason });
    if (!this.deps.verifySignedToken) {
      return refuse("this server does not verify motebit signed tokens");
    }

    // Parse token payload to extract caller's motebit ID (need mid to look up the key)
    const dotIdx = token.indexOf(".");
    if (dotIdx === -1) return refuse("malformed token");

    let claims: McpCallerClaims;
    try {
      const raw = token.slice(0, dotIdx);
      const padded = raw.replace(/-/g, "+").replace(/_/g, "/");
      const json = atob(padded);
      claims = JSON.parse(json) as McpCallerClaims;
    } catch {
      return refuse("malformed token");
    }
    if (claims == null || typeof claims !== "object") return refuse("malformed token");
    if (typeof claims.mid !== "string" || claims.mid.length === 0) {
      return refuse("token names no caller");
    }
    const mid = claims.mid;

    // Audience, binding, jti shape and time window first, on the unverified
    // claims: a token that could never be accepted here is refused before any
    // key lookup (which may call the relay), with a reason the caller can act
    // on. The payload the verifier returns is checked again below.
    const early = checkMcpCallerClaims(claims, this.deps.motebitId, Date.now());
    if (!early.ok) return early;

    // Look up public key for this caller
    let publicKeyHex: string | undefined;
    let trustLevel = AgentTrustLevel.Unknown;

    // Check knownCallers map first
    const known = this.config.knownCallers?.get(mid);
    if (known) {
      if (known.trustLevel === AgentTrustLevel.Blocked) return refuse("caller is blocked");
      publicKeyHex = known.publicKey;
      trustLevel = known.trustLevel;
    }

    // If not known, try resolveCallerKey
    if (!publicKeyHex && this.deps.resolveCallerKey) {
      const resolved = await this.deps.resolveCallerKey(mid);
      if (resolved) {
        if (resolved.trustLevel === AgentTrustLevel.Blocked) return refuse("caller is blocked");
        publicKeyHex = resolved.publicKey;
        trustLevel = resolved.trustLevel;
      }
    }

    if (!publicKeyHex) {
      // Unknown caller — deny when motebit auth is in use
      return refuse("caller key unknown");
    }

    const pubKeyBytes = hexToBytes(publicKeyHex);
    const payload = await this.deps.verifySignedToken(token, pubKeyBytes);
    if (!payload) return refuse("signature invalid or token expired");
    if (payload.mid !== mid) return refuse("malformed token");

    // Re-check what the verifier vouched for. With the canonical
    // `verifySignedToken` the payload is the same bytes as the claims read
    // above, so this re-check changes nothing; it matters when an injected
    // verifier returns a payload of its own (tests, alternative verifiers).
    const verdict = checkMcpCallerClaims(payload, this.deps.motebitId, Date.now());
    if (!verdict.ok) return verdict;

    // (c) single use. Last, so only a token that is otherwise acceptable —
    // known key, valid signature, in window — can take a store or quota
    // slot; an invalid one cannot burn a jti or fill the store.
    const claimed = await this.callerReplay.claim(
      await callerReplayEntry(mid, payload.jti as string, payload.exp),
    );
    if (claimed !== "accepted") return refuse(replayRefusalReason(claimed));

    // Token signature verified — caller is cryptographically proven.
    // Upgrade FirstContact/Unknown to Verified (the signature IS verification).
    if (trustLevel === AgentTrustLevel.FirstContact || trustLevel === AgentTrustLevel.Unknown) {
      trustLevel = AgentTrustLevel.Verified;
    }

    // Notify caller verified
    if (this.deps.onCallerVerified) {
      this.deps.onCallerVerified(mid, publicKeyHex, trustLevel);
    }

    return { ok: true, caller: { motebitId: mid, trustLevel, publicKeyHex } };
  }

  // --- HTTP Transport (Streamable HTTP) ---

  private async startHttp(): Promise<void> {
    // Both `node:http` and the SDK's HTTP transport are Node-only. Loading
    // them dynamically inside `startHttp()` keeps the static import graph
    // browser-safe — see the import-block comment at the top of the file.
    const http = await import("node:http");
    const { StreamableHTTPServerTransport } =
      await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
    const port = this.config.port ?? 3100;

    // Session ID → transport mapping for stateful connections
    const transports = new Map<string, StreamableHTTPServerTransport>();

    // eslint-disable-next-line @typescript-eslint/no-misused-promises -- HTTP handler needs async
    this.httpServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", `http://localhost:${port}`);

      // CORS headers
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Mcp-Session-Id");
      res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");

      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      // Health endpoint (no auth required).
      // Also triggers relay re-registration if stale — platforms that freeze
      // processes (Fly.io auto_stop) run health checks on wake, before any
      // task traffic arrives. This closes the expired-registration window.
      if (url.pathname === "/health" && req.method === "GET") {
        if (this.ensureRegistered) {
          void this.ensureRegistered();
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status: "ok",
            motebit_id: this.deps.motebitId,
          }),
        );
        return;
      }

      // Custom REST routes (before auth — public endpoints like /search)
      if (this.config.customRoutes) {
        const handled = await this.config.customRoutes(req, res, url);
        if (handled) return;
      }

      // Bearer token auth (skip /health and custom routes, already handled above)
      const authHeader = req.headers["authorization"];
      const bearerToken = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : undefined;

      if (bearerToken?.startsWith("motebit:")) {
        // The relay authenticating as itself: a relay-signed mcp:call token
        // bound to this worker, single-use (#981) — tried first so the relay
        // never needs to hold a worker-accepted static secret. A dispatch
        // token is refused here, never served as the relay. Falls through to
        // the caller-signed path only when the bearer is not relay-signed.
        const relay = await this.verifyRelayBearer(bearerToken.slice(8));
        let callerInfo: CallerIdentity;
        if (relay.kind === "refused") {
          res.writeHead(401, {
            "Content-Type": "application/json",
            "WWW-Authenticate": 'Bearer error="invalid_token"',
          });
          res.end(JSON.stringify({ error: "invalid motebit token", reason: relay.reason }));
          return;
        }
        if (relay.kind === "relay") {
          callerInfo = relay.caller;
        } else {
          const verdict = await this.verifyCallerToken(bearerToken.slice(8));
          if (!verdict.ok) {
            // Loud, not silent: the reason names the fix (an older client
            // minting task:submit learns it must mint mcp:call, #957).
            res.writeHead(401, {
              "Content-Type": "application/json",
              "WWW-Authenticate": 'Bearer error="invalid_token"',
            });
            res.end(JSON.stringify({ error: "invalid motebit token", reason: verdict.reason }));
            return;
          }
          callerInfo = verdict.caller;
        }
        // The verified caller rides THIS request (see RequestAuthContext).
        (req as { auth?: RequestAuthContext }).auth = requestAuthContext(
          callerInfo,
          bearerToken.slice(8),
        );
      } else {
        // Non-motebit token — resolve verifier (pluggable > static > none)
        const verifier =
          this.config.credentialVerifier ??
          (this.config.authToken ? new StaticTokenVerifier(this.config.authToken) : undefined);

        if (verifier) {
          // Fail-closed: false or throw → 401
          let valid = false;
          try {
            valid = bearerToken != null && (await verifier.verify(bearerToken));
          } catch {
            // verifier threw — fail closed
          }
          if (!valid) {
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "unauthorized" }));
            return;
          }
          // Authenticated, but not as a motebit: no caller identity —
          // carried explicitly, so its absence is never an accident.
          (req as { auth?: RequestAuthContext }).auth = requestAuthContext(null, bearerToken!);
        } else {
          // No auth configured and no valid token — reject by default.
          // Open access is never safe for HTTP transport. Operators must
          // set authToken or callers must use motebit signed tokens.
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({ error: "unauthorized — set authToken or use a motebit signed token" }),
          );
          return;
        }
      }

      // MCP endpoint — Streamable HTTP transport
      if (url.pathname === "/mcp") {
        const sessionId = req.headers["mcp-session-id"] as string | undefined;

        if (req.method === "POST") {
          // Read and parse the request body
          let body: unknown;
          try {
            const bodyChunks: Buffer[] = [];
            for await (const chunk of req) {
              bodyChunks.push(chunk as Buffer);
            }
            body = JSON.parse(Buffer.concat(bodyChunks).toString());
          } catch {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                error: { code: -32700, message: "Parse error: invalid JSON" },
                id: null,
              }),
            );
            return;
          }

          let transport: StreamableHTTPServerTransport;

          if (sessionId && transports.has(sessionId)) {
            // Reuse existing transport for this session
            transport = transports.get(sessionId)!;
          } else if (!sessionId && isInitializeRequest(body)) {
            // New initialization request — create a new transport
            transport = new StreamableHTTPServerTransport({
              sessionIdGenerator: () => crypto.randomUUID(),
              onsessioninitialized: (sid) => {
                transports.set(sid, transport);
              },
            });

            transport.onclose = () => {
              const sid = transport.sessionId;
              if (sid) transports.delete(sid);
            };

            // Each session gets its own McpServer instance (required by the SDK —
            // a single McpServer can only be connected to one transport at a time).
            const sessionServer = await this.createServer();
            await sessionServer.connect(transport);
          } else {
            // Invalid: no session ID and not an init request
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                error: { code: -32000, message: "Bad Request: No valid session ID provided" },
                id: null,
              }),
            );
            return;
          }

          await transport.handleRequest(req, res, body);
          return;
        }

        if (req.method === "GET") {
          // SSE stream for server-initiated messages
          if (!sessionId || !transports.has(sessionId)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Invalid or missing session ID" }));
            return;
          }
          const transport = transports.get(sessionId)!;
          await transport.handleRequest(req, res);
          return;
        }

        if (req.method === "DELETE") {
          // Session termination
          if (!sessionId || !transports.has(sessionId)) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Invalid or missing session ID" }));
            return;
          }
          const transport = transports.get(sessionId)!;
          await transport.handleRequest(req, res);
          return;
        }
      }

      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve, reject) => {
      this.httpServer!.once("error", reject);
      this.httpServer!.listen(port, () => {
        this.httpServer!.removeListener("error", reject);
        resolve();
      });
    });

    // #459 ops leg: a wedged-but-alive atom sat unservable for ~25 minutes
    // because Fly restarts on process EXIT, not on failing health checks.
    // The watchdog self-checks over loopback and exits non-zero after
    // repeated failures so the platform restart policy revives a healthy
    // process. Opt-out via MOTEBIT_SELF_WATCHDOG=off (local dev/tests).
    if (process.env["MOTEBIT_SELF_WATCHDOG"] !== "off") {
      this.selfWatchdog = startSelfWatchdog({
        healthUrl: `http://127.0.0.1:${port}/health`,
      });
    }
  }
}
