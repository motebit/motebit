/**
 * `@motebit/molecule-runner` — shared bootstrap kernel for motebit
 * molecule/atom services.
 *
 * Every downstream service (code-review, read-url, research, summarize,
 * web-search) was running the same ~50-line skeleton by hand:
 *
 *   bootstrapAndEmitIdentity → openMotebitDatabase → assemble
 *   StorageAdapters → new MotebitRuntime(..., NullRenderer) → wireServerDeps
 *   → startServiceServer
 *
 * Five sibling copies of the same wire is the exact shape of the drift
 * the `feedback_protocol_primitive_blindness` doctrine names. The boot
 * pattern IS a protocol primitive; it belongs in a package, not inline
 * in each service.
 *
 * This package sits at Layer 6 (alongside `create-motebit`) because it
 * composes @motebit/runtime (L5) with @motebit/mcp-server (L3),
 * @motebit/persistence (L4), @motebit/tools (L1), and
 * @motebit/memory-graph (L2). A Layer-5 package cannot depend on
 * runtime (same-layer production deps are forbidden). A helper inside
 * @motebit/runtime would bloat that package with filesystem +
 * MCP-server plumbing that the orchestrator core shouldn't own.
 *
 * The application-kernel tier is the right home: same layer as
 * `create-motebit`, which also composes lower-layer packages for a
 * single application-facing entry point.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { dirname, resolve as resolvePath } from "node:path";
import { RiskLevel, toMicro } from "@motebit/sdk";
import type { ExecutionReceipt } from "@motebit/sdk";
import { bootstrapAndEmitIdentity, startServiceServer, wireServerDeps } from "@motebit/mcp-server";
import type { AdmittedTaskStore, TaskAdmissionConfig } from "@motebit/mcp-server";
import {
  deriveSolanaAddress,
  createSolanaWalletRail,
  SolanaWalletRail,
  sweepWalletRail,
  USDC_MINT_DEVNET,
  type SweepableWallet,
} from "@motebit/wallet-solana";
import type {
  BootstrapAndEmitIdentityOptions,
  BootstrapAndEmitIdentityResult,
  ServiceHandle,
  ServiceRuntime,
  ServiceServerConfig,
  WireServerDepsOptions,
} from "@motebit/mcp-server";
import { openMotebitDatabase } from "@motebit/persistence";
import type { MotebitDatabase } from "@motebit/persistence";
import { MotebitRuntime, NullRenderer, getOrPinRelayKey } from "@motebit/runtime";
import type { RelayKeyPinStorage } from "@motebit/runtime";
import type { PolicyConfig, StorageAdapters, GrantedDelegationResult } from "@motebit/runtime";
import { createHash } from "node:crypto";
import {
  signStandingDelegation,
  signDelegation,
  mintAudienceToken,
  signDeviceRegistration,
} from "@motebit/crypto";
import type {
  StandingDelegation,
  DelegationToken,
  SpendCeilingV1,
  TokenAudience,
} from "@motebit/sdk";
import { embedText as defaultEmbedText } from "@motebit/memory-graph";
import type { ToolRegistry } from "@motebit/tools";
import { resolveListingPricing, UNIT_COST_ENV } from "./listing-price.js";
import type { ListingPrice, ListingPriceSpec } from "./listing-price.js";
import { fileTaskSpendLedger, memoryTaskSpendLedger, taskSpendFor } from "./task-spend.js";
import { parseMicroEnv } from "./money-env.js";
import type { TaskSpend, TaskSpendLedger } from "./task-spend.js";

// Re-export the receipt builder so molecule authors don't reach into
// `@motebit/mcp-server` for this one helper — runner is the single
// service-facing import.
export { createProviderReadiness, classifyProviderFailure } from "./readiness.js";
export { resolveListingPricing, parseUnitCostOverride, UNIT_COST_ENV } from "./listing-price.js";
export type { ListingPrice, ListingPriceSpec } from "./listing-price.js";
export {
  fileTaskSpendLedger,
  memoryTaskSpend,
  memoryTaskSpendLedger,
  taskSpendFor,
  TASK_SPEND_RETENTION_MS,
} from "./task-spend.js";
export type { TaskSpend, TaskSpendHold, TaskSpendLedger } from "./task-spend.js";
export type { ProviderReadiness, ReadinessVerdict } from "./readiness.js";
export { parseMicroEnv } from "./money-env.js";
export { buildServiceReceipt } from "@motebit/mcp-server";
export type { BuildServiceReceiptInput } from "@motebit/mcp-server";
export type { ServiceHandle } from "@motebit/mcp-server";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * What the caller plugs in after identity is bootstrapped. Every field
 * except `toolRegistry` is optional; the runner fills in sensible
 * defaults for each.
 */
export interface MoleculeBuild {
  /**
   * The tool registry with all molecule-specific tools already
   * registered. Services build this after identity is known because
   * some tool handlers close over the service's private key (e.g. for
   * signing delegation tokens to sub-atoms).
   */
  toolRegistry: ToolRegistry;

  /**
   * Optional `handleAgentTask` generator for the `motebit_task`
   * synthetic tool. Same shape as `WireServerDepsOptions["handleAgentTask"]`.
   * Omit for pure tool-server services that don't handle relay-forwarded
   * task prompts.
   */
  handleAgentTask?: WireServerDepsOptions["handleAgentTask"];

  /**
   * Policy overrides merged into the runtime's PolicyConfig. The most
   * common pair every service sets is
   *
   *   { requireApprovalAbove: R3_EXECUTE, denyAbove: R3_EXECUTE }
   *
   * so the service's own tools + relay-forwarded motebit_task (both R3)
   * run without a human-in-the-loop while R4 money operations stay
   * denied. The default here is exactly that — but callers can pass
   * `{}` for minimal policy (read-only services) or override fields.
   */
  policyOverrides?: Partial<PolicyConfig>;

  /**
   * Optional service listing published to the relay — capabilities, SLA and
   * description ONLY. Pricing is runner-owned: it comes from
   * `MoleculeConfig.pricing`, never from here (`pricing?: never`; a listing
   * that carries its own `pricing` is refused at startup and at every call).
   * The runner calls this detached (never bound) and composes the one listing
   * every consumer reads. When omitted the relay uses the registration-time
   * default (capabilities + boilerplate SLA; no pricing).
   */
  getServiceListing?: MoleculeListingFn;

  /**
   * Optional readiness probe. When it answers `ready: false`, the service
   * withholds its relay heartbeat so discovery freshness decays instead of
   * advertising work the agent cannot currently perform (#610). Build one with
   * `createProviderReadiness`. Omitted ⇒ today's behavior (always advertise).
   */
  checkReadiness?: () => Promise<{ ready: boolean; reason?: string }>;

  /**
   * Custom REST routes handled before MCP auth. Used by web-search for
   * its `/search` public endpoint.
   */
  customRoutes?: ServiceServerConfig["customRoutes"];

  /**
   * Called inside the shutdown path after `runtime.stop()` and
   * `db.close()`. Use for service-specific cleanup (e.g. disconnecting
   * an inbound MCP-client adapter).
   */
  onStop?: () => void | Promise<void>;

  /**
   * Optional override of the private-key buffer zeroization behavior.
   * Defaults to zeroing the bytes on shutdown. Pass `false` to disable
   * (useful in tests where the same key object is asserted on after
   * shutdown).
   */
  zeroPrivateKeyOnShutdown?: boolean;
}

/** The listing fields a molecule supplies. Pricing is not one of them. */
export interface MoleculeListing {
  capabilities: string[];
  sla: { max_latency_ms: number; availability_guarantee: number };
  description: string;
  /** Runner-owned — set `MoleculeConfig.pricing`. Present here ⇒ refused. */
  pricing?: never;
}

export type MoleculeListingFn = () => Promise<MoleculeListing | null>;

/** The composed listing every consumer reads (admission, relay registration, MCP tool). */
type ServiceServerDepsSliceListing = () => Promise<{
  capabilities: string[];
  pricing: ListingPrice[];
  sla: { max_latency_ms: number; availability_guarantee: number };
  description: string;
} | null>;

/**
 * Per-molecule configuration. Mirrors the env-derived config every
 * service used to hand-roll in its own `loadConfig()` helper.
 */
export interface MoleculeConfig {
  /** Persistent data directory (identity files + motebit.md). */
  dataDir: string;
  /** SQLite database path (will be created if absent). */
  dbPath: string;
  /** MCP HTTP transport port. */
  port: number;

  /** Identity bootstrap parameters — passed through to `bootstrapAndEmitIdentity`. */
  serviceName: string;
  displayName: string;
  serviceDescription: string;
  capabilities: string[];

  /**
   * The market listing's coded price — the ONLY way a price reaches the relay.
   * A priced service passes `pricing: LISTING_PRICE`, the literal-only data
   * constant in its `src/pricing.ts` (it cannot read the environment). The
   * runner alone applies the operator override: it reads `MOTEBIT_UNIT_COST`
   * once at boot, REFUSES to start on a malformed value (never lists NaN), and
   * lists one entry per capability with one `unit_cost`, one `per`, USD — in
   * every consumer (task admission, relay registration, the
   * `motebit_service_listing` tool). Omitted ⇒ the listing carries
   * `pricing: []` (unpriced) and a set `MOTEBIT_UNIT_COST` refuses the boot.
   * Requires `getServiceListing` (the rest of the listing).
   * `scripts/check-service-truth.ts` holds every `market: true` service to
   * passing exactly `LISTING_PRICE` here.
   */
  pricing?: ListingPriceSpec;

  /** Optional bearer token guarding the MCP HTTP endpoint. */
  authToken?: string;
  /**
   * Sync relay URL — enables registration, heartbeat, and remote key
   * resolution. The molecule authenticates to it with its OWN identity key
   * (short-lived audience-bound tokens minted by `makeAuthTokenMinter`); there
   * is no operator-secret path, and `MOTEBIT_API_TOKEN` in a worker
   * environment is refused at boot (`check-worker-no-master-token`).
   */
  syncUrl?: string;
  /** Externally-reachable URL the relay advertises for routing. */
  publicUrl?: string;
  /**
   * The relay operator's PINNED Ed25519 public key (hex) used to verify
   * relay-signed task dispatch tokens (admission) and the relay's own
   * `mcp:call` transport bearer (relay trust, #981). Falls back to `moneyExecution.
   * relayPublicKeyHex`, then to a one-time fetch of the relay's
   * `/.well-known/motebit.json` (trust-on-first-use, logged loudly). Pin it
   * in production.
   */
  relayPublicKeyHex?: string;
  /**
   * Task admission posture (`docs/doctrine/task-admission.md`).
   *   - `"relay"` — `motebit_task` runs only with a relay-signed
   *     `dispatch_token` for this worker and task.
   *   - `"open"`  — any authenticated caller may submit work (pre-admission
   *     behavior).
   * Default: `"relay"` when the molecule is PRICED (any listing entry with
   * `unit_cost > 0`) and relay-registered — a priced listing is a promise
   * that the work is bought — else `"open"`. Flipped 2026-09-13 once every
   * first-party direct caller of a priced atom carried the relay's token
   * (`docs/doctrine/task-admission.md`). Set `"open"` explicitly (or
   * MOTEBIT_TASK_ADMISSION=open) to reopen a priced service; that is an
   * operator decision, never a default.
   */
  taskAdmission?: "relay" | "open";

  /**
   * Money-execution seam — opt-in. When present, the molecule becomes a
   * SPENDING molecule (the Clerk archetype): the runner constructs the runtime
   * with a sovereign Solana rail over the molecule's OWN wallet, the persistent
   * grant-spend store, an R4-permitting policy, and the metered delegation
   * path; self-issues a signed standing grant (a self-imposed spend ceiling —
   * `delegator == delegate`, matching the shipped `grant.ts` path); and exposes
   * a `spend` handle to the builder. Absent ⇒ no money seam (back-compatible).
   * The `dryRun` posture is per-CALL (`spend({ dryRun })`), not here — the
   * primitive isolates a dry run to a throwaway store, so the live Sqlite
   * accumulator is never touched by a dry run regardless of this config.
   */
  moneyExecution?: {
    /** Solana RPC for the sovereign wallet rail (the molecule's own funds). */
    solanaRpcUrl: string;
    /** The relay operator's PINNED Ed25519 public key (hex) — P2P treasury root. */
    relayPublicKeyHex: string;
    /**
     * The USDC SPL mint the sovereign rail transacts in. MUST match the network
     * behind `solanaRpcUrl` and the relay's configured settlement mint — the
     * wallet rail reads its own balance against THIS mint before broadcasting,
     * so a devnet molecule left on the mainnet-USDC default reads an empty ATA
     * and fails every live hop with `insufficient_balance`. Omit only for
     * mainnet (the rail defaults to mainnet USDC). Set to the devnet USDC mint
     * on devnet/staging.
     */
    usdcMint?: string;
    /** The self-imposed signed spend ceiling this molecule commits to. */
    spendCeiling: SpendCeilingV1;
    /** Grant lifetime from issue, ms (default 90 days). */
    grantTtlMs?: number;
  };
}

/**
 * The spend handle a money molecule (the Clerk) receives as the builder's
 * second argument. Thin passthrough to the runtime's metered granted-spend
 * primitive — the service never imports `@motebit/runtime` internals or signs
 * anything itself.
 */
export interface MoleculeSpendHandle {
  /** The self-issued signed grant this molecule spends under (its signed ceiling). */
  heldGrant: StandingDelegation;
  /**
   * Execute a paid sub-delegation under the held grant. Mints a FRESH per-tick
   * token per call (unique `issued_at`, else the meter nonce replays), then
   * drives `MotebitRuntime.executeGrantedDelegation` — which re-composes the
   * full R4 AND fail-closed. `dryRun` exercises verify + scope + meter without
   * broadcasting or touching the live ceiling.
   */
  spend(params: {
    capability: string;
    prompt: string;
    dryRun?: boolean;
    /**
     * Pin the sub-worker by `motebit_id` (a delegating molecule that already
     * knows its atom, e.g. the Researcher's `MOTEBIT_WEB_SEARCH_TARGET_ID`)
     * instead of letting discovery pick by capability. Narrows discovery only;
     * an ineligible pinned worker fails closed (`worker_not_payable`).
     */
    targetWorkerId?: string;
    /**
     * Hard per-call ceiling (integer micro-units) on the resolved total
     * outflow (worker net + fees), enforced by the runtime BEFORE the payment
     * is signed — over it ⇒ `budget_exceeded`, no money moved. A per-task
     * budget passes its REMAINING budget here so the quote and the pay can
     * never diverge past it (a re-ranked worker, a repriced listing).
     */
    maxTotalMicro?: number;
  }): Promise<GrantedDelegationResult>;
  /**
   * The durable spend ledger for ONE admitted relay task — pass the
   * `admittedRelayTaskId` the MCP surface hands `handleAgentTask` (the
   * verified dispatch token's `sub`), never a caller-supplied id. Every run
   * of that task (a timed-out run still paying, its honest retry) charges
   * the same ledger, reserve-before-pay, so a per-task budget bounds the
   * task, not the run. Persisted beside `admitted-tasks.json`.
   */
  taskSpend(admittedRelayTaskId: string): TaskSpend;
}

/**
 * Hooks for advanced customization and tests. Adapter slots let a test
 * stub the database/runtime/identity bootstrap without spinning up real
 * filesystem or network state.
 */
/**
 * A runtime-shaped object — duck-typed to match `MotebitRuntime`'s
 * surface as consumed by `wireServerDeps`. Tests stub this to avoid
 * constructing the full 2000-line runtime for what is, at this layer,
 * an orchestration test.
 */
export interface RunnerRuntime {
  init(): Promise<void>;
  stop(): void;
  // All other fields are read by wireServerDeps — which duck-types
  // them via its own `ServiceRuntime` interface. We keep this loose on
  // purpose; `MotebitRuntime` satisfies both.
  [key: string]: unknown;
}

export interface MoleculeRunnerAdapters {
  /** Override identity bootstrap. Default: `bootstrapAndEmitIdentity` from @motebit/mcp-server. */
  bootstrapIdentity?: (
    options: BootstrapAndEmitIdentityOptions,
  ) => Promise<BootstrapAndEmitIdentityResult>;
  /** Override database open. Default: `openMotebitDatabase` from @motebit/persistence. */
  openDatabase?: (dbPath: string) => Promise<MotebitDatabase>;
  /**
   * Override runtime construction. Default: `new MotebitRuntime(config,
   * { storage, renderer: new NullRenderer(), tools })`. Tests stub this
   * to avoid the real runtime's state-snapshot + memory-graph +
   * SyncEngine instantiation — that machinery is tested inside
   * @motebit/runtime, not here.
   */
  createRuntime?: (
    identity: BootstrapAndEmitIdentityResult,
    storage: StorageAdapters,
    toolRegistry: ToolRegistry,
    policyOverrides: Partial<PolicyConfig>,
  ) => RunnerRuntime;
  /**
   * Override money-runtime construction (used only when `config.moneyExecution`
   * is set). Default: `defaultCreateMoneyRuntime` — a runtime with a sovereign
   * Solana rail, the persistent grant-spend store, an R4-permitting policy, and
   * the metered delegation path enabled. Tests inject a stub exposing
   * `executeGrantedDelegation` + `init`/`stop` to exercise the spend seam
   * without a wallet or relay.
   *
   * TEST SEAM ONLY. The runtime this returns is opaque: the runner cannot
   * see, and does not check, the wallet rail inside it, so the spendable-mint
   * allowlist is NOT enforced on it. `check-molecule-spend-containment`
   * fails any molecule service that names this adapter.
   */
  createMoneyRuntime?: (
    identity: BootstrapAndEmitIdentityResult,
    storage: StorageAdapters,
    toolRegistry: ToolRegistry,
    policyOverrides: Partial<PolicyConfig>,
    config: MoleculeConfig,
    grantSpendStore: unknown,
  ) => RunnerRuntime;
  /**
   * Override local embed function. Default: `embedText` from @motebit/memory-graph.
   * Pass `null` to disable memory embedding entirely (no queryMemories/storeMemory
   * synthetic tools).
   */
  embedText?: ((text: string) => Promise<number[]>) | null;
  /** Override server start. Default: `startServiceServer` from @motebit/mcp-server. */
  startServer?: typeof startServiceServer;
  /** HTTP fetch used for the relay well-known key lookup. Default: global `fetch`. */
  fetch?: typeof fetch;
  /**
   * Durable stores for task admission. Default: JSON files under `dataDir`
   * (`relay-key-pins.json`, `admitted-tasks.json`) — the same persistent
   * volume that holds the identity. Tests inject in-memory stores.
   */
  admissionStores?: {
    pinStorage: RelayKeyPinStorage;
    admittedStore: AdmittedTaskStore;
    /** Per-admitted-task spend ledger. Default (when the stores are injected without one): in-process. */
    spendLedger?: TaskSpendLedger;
  };
  /**
   * Override construction of the sovereign wallet used for sweeping earnings.
   * Default: `createMoleculeWalletRail({ rpcUrl, identitySeed, usdcMint })`.
   * Tests inject a fake to exercise the sweep wiring without a network. The
   * override must carry `spendableMints` equal to `MOLECULE_SPENDABLE_MINTS`
   * or the runner refuses to start.
   */
  createSweepWallet?: (rpcUrl: string, identitySeed: Uint8Array) => SweepableWallet;
  /** Override the log sink for the runner's own boot messages. Default: console.log. */
  log?: (msg: string) => void;
  /**
   * Override the logger passed to `startServiceServer`. Default: its own
   * visible `[motebit/mcp-server]`-prefixed console.warn — preserves the
   * fail-loudly contract every service inherited from the extraction.
   */
  serverLog?: (msg: string) => void;
  /** Override fs.existsSync for dbDir creation. Used by tests to avoid real FS. */
  existsSync?: (path: string) => boolean;
  /** Override fs.mkdirSync for dbDir creation. */
  mkdirSync?: (path: string, options: { recursive: boolean }) => void;
}

/**
 * The price the runner RESOLVED and lists — `config.pricing` with any
 * `MOTEBIT_UNIT_COST` override applied — handed to the builder so a service
 * that budgets against its own price reads the exact number the relay lists,
 * never the environment (`check-service-truth`: no service source names the
 * override). Integer micro-units: `toMicro` at this boundary, never a float
 * in the money path.
 */
export interface MoleculeListingPrice {
  /** The listed `unit_cost` of every capability, in integer micro-units. */
  readonly unitCostMicro: number;
  /** The unit the price is per ("task", "request", …). */
  readonly per: string;
}

/** What the runner knows before the builder runs, beyond identity and spend. */
export interface MoleculeBuildContext {
  /** The resolved listing price; absent ⇔ the molecule lists no price (`config.pricing` unset). */
  readonly listingPrice?: MoleculeListingPrice;
}

/**
 * The resolved listing price of a runner-composed `pricing` array, or
 * `undefined` for an unpriced molecule; throws when the price is too large to
 * be an exact integer micro amount. Every entry carries the same
 * `unit_cost` / `per` by construction (`resolveListingPricing`), so the first
 * entry is the price.
 */
export function listingPriceOf(
  pricing: readonly ListingPrice[] | undefined,
): MoleculeListingPrice | undefined {
  const p = pricing?.[0];
  if (p == null) return undefined;
  const unitCostMicro = toMicro(p.unit_cost);
  if (!Number.isSafeInteger(unitCostMicro))
    throw new Error(
      `listing price: unit_cost ${p.unit_cost} is not an exact integer micro-unit amount — refusing to start rather than budget against an inexact price`,
    );
  return Object.freeze({ unitCostMicro, per: p.per });
}

/**
 * The callback services pass to `runMolecule`. Called after identity
 * bootstrap so tool handlers can close over the service's private key,
 * motebit id, and device id.
 */
export type MoleculeBuilder = (
  identity: BootstrapAndEmitIdentityResult,
  /**
   * The spend handle — present ONLY when `config.moneyExecution` is set (a
   * money molecule). Undefined for ordinary molecules. Back-compatible: a
   * one-argument builder ignores it.
   */
  spend: MoleculeSpendHandle | undefined,
  /** Always passed: the resolved listing price ({@link MoleculeBuildContext}). */
  context: MoleculeBuildContext,
) => MoleculeBuild | Promise<MoleculeBuild>;

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

/**
 * Minimal StorageAdapters slice that every molecule needs. The runtime
 * tolerates missing optional stores (e.g. `serviceListingStore`), so we
 * populate everything the DB exposes — this matches what every service
 * was doing by hand.
 */
function assembleStorageAdapters(db: MotebitDatabase): StorageAdapters {
  // db is typed `MotebitDatabase` from @motebit/persistence; its fields
  // are all adapter instances. The `as unknown as` around gradientStore
  // mirrors the shape services were using (the gradient store exposes a
  // superset of the runtime's expected interface).
  const dbAny = db as unknown as {
    eventStore: StorageAdapters["eventStore"];
    memoryStorage: StorageAdapters["memoryStorage"];
    identityStorage: StorageAdapters["identityStorage"];
    auditLog: StorageAdapters["auditLog"];
    stateSnapshot: StorageAdapters["stateSnapshot"];
    toolAuditSink: StorageAdapters["toolAuditSink"];
    conversationStore: StorageAdapters["conversationStore"];
    planStore?: StorageAdapters["planStore"];
    gradientStore?: unknown;
    agentTrustStore?: StorageAdapters["agentTrustStore"];
    serviceListingStore?: StorageAdapters["serviceListingStore"];
    budgetAllocationStore?: StorageAdapters["budgetAllocationStore"];
    settlementStore?: StorageAdapters["settlementStore"];
    latencyStatsStore?: StorageAdapters["latencyStatsStore"];
    credentialStore?: StorageAdapters["credentialStore"];
    approvalStore?: StorageAdapters["approvalStore"];
  };

  return {
    eventStore: dbAny.eventStore,
    memoryStorage: dbAny.memoryStorage,
    identityStorage: dbAny.identityStorage,
    auditLog: dbAny.auditLog,
    stateSnapshot: dbAny.stateSnapshot,
    toolAuditSink: dbAny.toolAuditSink,
    conversationStore: dbAny.conversationStore,
    planStore: dbAny.planStore,
    gradientStore: dbAny.gradientStore as StorageAdapters["gradientStore"],
    agentTrustStore: dbAny.agentTrustStore,
    serviceListingStore: dbAny.serviceListingStore,
    budgetAllocationStore: dbAny.budgetAllocationStore,
    settlementStore: dbAny.settlementStore,
    latencyStatsStore: dbAny.latencyStatsStore,
    credentialStore: dbAny.credentialStore,
    approvalStore: dbAny.approvalStore,
  };
}

/**
 * The default policy every service-motebit was setting: auto-allow up
 * to R3_EXECUTE so its own tools plus the relay-forwarded motebit_task
 * call (R3) both run without a human-in-the-loop. R4 money operations
 * remain denied.
 *
 * The bands path requires BOTH thresholds set — earlier code only set
 * `requireApprovalAbove` with a typoed `maxRiskAuto` that PolicyConfig
 * does not define, falling through to the legacy path with maxRiskLevel
 * undefined → default R1_DRAFT → every R3+ tool denied. This default
 * locks in the fix.
 */
const DEFAULT_POLICY_OVERRIDES: Partial<PolicyConfig> = {
  requireApprovalAbove: RiskLevel.R3_EXECUTE,
  denyAbove: RiskLevel.R3_EXECUTE,
};

// ---------------------------------------------------------------------------
// Money-execution seam (the Clerk archetype)
// ---------------------------------------------------------------------------

/**
 * The LOCAL tool a paid sub-delegation exercises — the self-grant's scope must
 * cover it, and the runtime's scope fence checks THIS name (not the remote
 * capability, which is metered by amount). Matches interactive-delegation.ts.
 */
const DELEGATE_TOOL = "delegate_to_agent";
const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;
const TICK_TTL_MS = 60 * 60 * 1000; // 1h, ≤ grant.max_token_ttl_ms

/**
 * Self-issue the molecule's signed standing grant — a signed, self-imposed
 * spend ceiling (`delegator == delegate == this molecule`, matching the shipped
 * `apps/cli/src/subcommands/grant.ts` self-grant shape). This is the crypto-
 * honest form of autonomy: because ticks are delegator-signed
 * (`verifyTokenAgainstGrant`), only a self-grant lets the holder mint its own
 * ticks. The owner's control is the wallet balance + this ceiling.
 */
export async function selfIssueGrant(
  identity: BootstrapAndEmitIdentityResult,
  money: NonNullable<MoleculeConfig["moneyExecution"]>,
): Promise<StandingDelegation> {
  // Never sign a limit the enforcer cannot compare: NaN canonicalizes to
  // `null` and the grant would still verify.
  for (const [field, v] of Object.entries(money.spendCeiling)) {
    if (field === "schema") continue;
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
      throw new Error(
        `spendCeiling.${field} must be a non-negative safe integer, got ${String(v)} — refusing to sign the self-grant`,
      );
    }
  }
  const now = Date.now();
  // The grant must carry the key in its ONE canonical spelling (64 lowercase
  // hex, standing-delegation-v1 §5): the signer refuses any other, and a grant
  // over another spelling verifies nowhere. `publicKeyHex` comes verbatim from
  // the stored identity config, which a legacy or hand-edited file may spell
  // in uppercase — lowercasing is a pure respelling (same bytes, same key), so
  // such a config keeps working. A non-hex value still fails loudly at the signer.
  const keyHex = identity.publicKeyHex.toLowerCase();
  return signStandingDelegation(
    {
      grant_id: `clerk-self-grant:${identity.motebitId}`,
      delegator_id: identity.motebitId,
      delegator_public_key: keyHex,
      delegate_id: identity.motebitId,
      delegate_public_key: keyHex,
      scope: DELEGATE_TOOL,
      subject: "market:self-funded-delegation",
      cadence_ms: 0, // no minimum firing interval for interactive spend
      issued_at: now,
      not_before: null,
      expires_at: now + (money.grantTtlMs ?? NINETY_DAYS_MS),
      max_token_ttl_ms: TICK_TTL_MS,
      spend_ceiling: money.spendCeiling,
    },
    identity.privateKey,
  );
}

/** Mint a FRESH per-tick token under the self-grant (unique issued_at). */
export async function mintTick(
  grant: StandingDelegation,
  identity: BootstrapAndEmitIdentityResult,
): Promise<DelegationToken> {
  const now = Date.now();
  return signDelegation(
    {
      delegator_id: grant.delegator_id,
      delegator_public_key: grant.delegator_public_key,
      delegate_id: grant.delegate_id,
      delegate_public_key: grant.delegate_public_key,
      scope: grant.scope,
      issued_at: now,
      expires_at: now + TICK_TTL_MS,
      grant_id: grant.grant_id,
    },
    identity.privateKey,
  );
}

/**
 * An audience-scoped relay token minter bound to this molecule's identity —
 * the same short-lived device-signed token shape the CLI uses
 * (`apps/cli/src/index.ts`). Extracted so it is unit-testable without a relay.
 */
export function makeAuthTokenMinter(
  identity: BootstrapAndEmitIdentityResult,
): (audience?: TokenAudience) => Promise<string> {
  const did = identity.deviceId;
  const pk = identity.privateKey;
  return async (audience: TokenAudience = "task:submit"): Promise<string> => {
    return (await mintAudienceToken({ mid: identity.motebitId, did, aud: audience }, pk)).token;
  };
}

// ---------------------------------------------------------------------------
// Spend containment — which mints a molecule's rails may sign for
// ---------------------------------------------------------------------------

/**
 * The mints a first-party molecule's wallet rails may sign a transfer for:
 * devnet USDC only. ONE constant, passed to every rail this runner builds
 * (the money-execution rail and the earnings-sweep rail) and required, at
 * boot, of every rail the runner can SEE: a `walletOverride` handed to
 * `defaultCreateMoneyRuntime` and the wallet a `createSweepWallet` adapter
 * returns. Not an environment variable and not a per-service option: no env
 * or secret configuration of a `runMolecule` process can make it sign a
 * mainnet-USDC transfer. Changing what a molecule may spend is a reviewed
 * change to this line (`check-molecule-spend-containment`).
 *
 * Not covered: a runtime returned by an injected
 * `MoleculeRunnerAdapters.createMoneyRuntime` is opaque — the runner cannot
 * inspect the rail inside it, so nothing here checks it. That adapter is a
 * test seam; `check-molecule-spend-containment` fails any molecule service
 * that names it.
 */
export const MOLECULE_SPENDABLE_MINTS: readonly string[] = Object.freeze([USDC_MINT_DEVNET]);

/** A rail's allowlist and mint, read structurally (a sweep override is a bare `SweepableWallet`). */
function railSpendFacts(rail: unknown): {
  spendableMints: unknown;
  usdcMint: unknown;
  spendRefused: unknown;
} {
  const r = (rail ?? {}) as {
    spendableMints?: unknown;
    usdcMint?: unknown;
    spendRefused?: unknown;
  };
  return { spendableMints: r.spendableMints, usdcMint: r.usdcMint, spendRefused: r.spendRefused };
}

/**
 * Refuse to proceed unless `rail` carries EXACTLY {@link MOLECULE_SPENDABLE_MINTS}
 * as its spendable-mint allowlist — same length, same entries, same order.
 * Applied to every rail the runner builds, to a `walletOverride` handed to
 * `defaultCreateMoneyRuntime`, and to the wallet a `createSweepWallet`
 * adapter returns — so none of those reaches a running molecule with no
 * allowlist, a wider one, or a different one. NOT applied to a runtime an
 * injected `createMoneyRuntime` adapter returns: that runtime is opaque to
 * the runner (a test seam the static gate keeps out of services).
 */
export function assertMoleculeRailContained(rail: unknown, label: string): void {
  const { spendableMints } = railSpendFacts(rail);
  const exact =
    Array.isArray(spendableMints) &&
    spendableMints.length === MOLECULE_SPENDABLE_MINTS.length &&
    spendableMints.every((mint, i) => mint === MOLECULE_SPENDABLE_MINTS[i]);
  if (!exact) {
    throw new Error(
      `refusing to start: the ${label} rail's spendable-mint allowlist is ` +
        `${spendableMints === undefined ? "absent" : JSON.stringify(spendableMints)}, but every ` +
        `wallet rail of a first-party molecule must carry exactly ` +
        `${JSON.stringify(MOLECULE_SPENDABLE_MINTS)} (MOLECULE_SPENDABLE_MINTS in ` +
        `@motebit/molecule-runner). Build the rail with createMoleculeWalletRail, or pass ` +
        `spendableMints: MOLECULE_SPENDABLE_MINTS.`,
    );
  }
}

/**
 * The ONE place this runner constructs a wallet rail: `createSolanaWalletRail`
 * with {@link MOLECULE_SPENDABLE_MINTS}. Both the money-execution rail and
 * the earnings-sweep rail come from here.
 */
export function createMoleculeWalletRail(args: {
  rpcUrl: string;
  identitySeed: Uint8Array;
  /** Undefined ⇒ the rail's mainnet-USDC default (which the allowlist refuses). */
  usdcMint?: string;
}): SolanaWalletRail {
  const rail = createSolanaWalletRail({
    rpcUrl: args.rpcUrl,
    identitySeed: args.identitySeed,
    usdcMint: args.usdcMint,
    spendableMints: MOLECULE_SPENDABLE_MINTS,
  });
  assertMoleculeRailContained(rail, "constructed");
  return rail;
}

/** One boot-log line: the rail's posture and the mint its adapter PARSED. */
export function describeRailSpendPosture(rail: unknown): string {
  const { usdcMint, spendRefused } = railSpendFacts(rail);
  const mint = typeof usdcMint === "string" ? usdcMint : "not reported";
  return (
    `${spendRefused === true ? "spend REFUSED (rail_spend_refused)" : "spend allowed"}; ` +
    `mint=${mint}; allowlist=${JSON.stringify(MOLECULE_SPENDABLE_MINTS)}`
  );
}

/**
 * Default money-runtime factory: a `MotebitRuntime` with the molecule's own
 * sovereign Solana rail, the persistent grant-spend store (so the lifetime
 * ceiling survives restart), an R4-permitting policy (so the metered R4 spend
 * is admitted — the grant + meter bound it), and the metered delegation path
 * enabled with an audience-scoped token minter + the pinned relay key.
 */
export function defaultCreateMoneyRuntime(
  identity: BootstrapAndEmitIdentityResult,
  storage: StorageAdapters,
  tools: ToolRegistry,
  policyOverrides: Partial<PolicyConfig>,
  config: MoleculeConfig,
  grantSpendStore: unknown,
  /**
   * Test-only injection of the sovereign wallet rail — the sibling of the
   * `createSweepWallet` adapter override, applied to the money-execution rail.
   * Production callers (`runMolecule`) never pass it, so the deployed path is
   * byte-identical: it constructs the real `createSolanaWalletRail` against
   * `money.solanaRpcUrl`. A cross-artifact activation test injects a rail over
   * a fake `SolanaRpcAdapter` so the REAL composition root (this builder, the
   * R4 authority gate, the metered submission path) can be driven against a
   * booted relay without a live Solana RPC. `adapter-pattern-everywhere`:
   * all I/O abstracted, a fake for tests. See
   * docs/doctrine/composition-preserves-enforcement.md (the runtime→relay bridge).
   */
  walletOverride?: SolanaWalletRail,
): RunnerRuntime {
  const money = config.moneyExecution;
  if (money == null) throw new Error("defaultCreateMoneyRuntime called without moneyExecution");
  const wallet =
    walletOverride ??
    createMoleculeWalletRail({
      rpcUrl: money.solanaRpcUrl,
      identitySeed: identity.privateKey,
      // Match the rail's mint to the network — else a devnet molecule reads the
      // (empty) mainnet-USDC ATA and every live hop fails `insufficient_balance`.
      // Undefined passes through to the rail's mainnet-USDC default, which the
      // spendable-mint allowlist refuses before signing.
      usdcMint: money.usdcMint,
    });
  // Built here or handed in: the rail must carry exactly the runner's
  // allowlist, or the molecule does not start.
  assertMoleculeRailContained(wallet, "money-execution");
  const runtime = new MotebitRuntime(
    {
      motebitId: identity.motebitId,
      // R4-permitting: the grant + blast-radius meter enforce the bound, not
      // an approval prompt (there is no human in a molecule). denyAbove never
      // overridden below R4 or the self-grant could never clear step 8c.
      policy: { ...policyOverrides, denyAbove: RiskLevel.R4_MONEY },
      solanaWallet: wallet,
      grantSpendStore: grantSpendStore as never,
      // The molecule's identity keys double as the delegator signing keys so
      // the runtime can mint routing-decision transcripts for its ranked paid
      // hires (docs/doctrine/routing-decision-transcript.md Inc 3 — without
      // these the producer is silently dormant and every deployed molecule
      // WARNs "no transcripts" in conformance).
      signingKeys: { privateKey: identity.privateKey, publicKey: identity.publicKey },
    },
    { storage, renderer: new NullRenderer(), tools },
  );
  runtime.bindRelay({
    syncUrl: config.syncUrl ?? "",
    authToken: makeAuthTokenMinter(identity),
    relayPublicKey: money.relayPublicKeyHex,
    acknowledgeNoHistoryRisk: true,
    tools: true,
    invokeCapability: false,
  });
  return runtime as unknown as RunnerRuntime;
}

// ---------------------------------------------------------------------------
// Task admission — decide posture + resolve the relay key
// ---------------------------------------------------------------------------

/** Env-derived defaults for task admission; explicit config always wins. */
export function taskAdmissionEnvDefaults(env: NodeJS.ProcessEnv = process.env): {
  taskAdmission?: "relay" | "open";
  relayPublicKeyHex?: string;
} {
  const out: { taskAdmission?: "relay" | "open"; relayPublicKeyHex?: string } = {};
  const mode = env["MOTEBIT_TASK_ADMISSION"]?.trim();
  if (mode === "relay" || mode === "open") out.taskAdmission = mode;
  const key = env["MOTEBIT_RELAY_PUBLIC_KEY"]?.trim();
  if (key) out.relayPublicKeyHex = key;
  return out;
}

/**
 * A tiny durable JSON map under `dataDir` — the admission state a worker
 * must not lose across a restart (its relay-key pin and the task ids it has
 * already admitted). Atomic write via rename; read on every access so a
 * second process on the same volume sees the same truth.
 */
function jsonFileMap(path: string): {
  get(key: string): string | null;
  set(key: string, value: string): void;
  entries(): Record<string, string>;
  replace(all: Record<string, string>): void;
} {
  const read = (): Record<string, string> => {
    try {
      return JSON.parse(readFileSync(path, "utf8")) as Record<string, string>;
    } catch {
      return {};
    }
  };
  const write = (all: Record<string, string>): void => {
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
    renameSync(tmp, path);
  };
  return {
    get: (k) => read()[k] ?? null,
    set: (k, v) => {
      const all = read();
      all[k] = v;
      write(all);
    },
    entries: read,
    replace: write,
  };
}

/** @internal exported for tests */
export function fileAdmissionStores(dataDir: string): {
  pinStorage: RelayKeyPinStorage;
  admittedStore: AdmittedTaskStore;
  spendLedger: TaskSpendLedger;
} {
  const pins = jsonFileMap(resolvePath(dataDir, "relay-key-pins.json"));
  const admitted = jsonFileMap(resolvePath(dataDir, "admitted-tasks.json"));
  return {
    pinStorage: { getItem: (k) => pins.get(k), setItem: (k, v) => pins.set(k, v) },
    // Beside the admission rows it guards; same atomic write. Retained at
    // least as long as the admission row (task-spend.ts, TASK_SPEND_RETENTION_MS).
    spendLedger: fileTaskSpendLedger(resolvePath(dataDir, "task-spend.json")),
    // Value format: "<expiresAt>" = admitted, "<expiresAt>:done" = completed.
    // Legacy rows (pre-completion tracking) are bare numbers and read as
    // admitted-not-completed, so a token whose run was cut short by a deploy
    // stays re-presentable rather than being refused for its TTL.
    admittedStore: {
      has: (id) => {
        const exp = Number(String(admitted.get(id) ?? "").split(":")[0]);
        return Number.isFinite(exp) && exp > Date.now();
      },
      isCompleted: (id) => {
        const raw = String(admitted.get(id) ?? "");
        const exp = Number(raw.split(":")[0]);
        return Number.isFinite(exp) && exp > Date.now() && raw.endsWith(":done");
      },
      add: (id, expiresAt) => {
        const now = Date.now();
        const all = admitted.entries();
        for (const [k, v] of Object.entries(all)) {
          if (Number(String(v).split(":")[0]) <= now) delete all[k];
        }
        all[id] = String(expiresAt);
        admitted.replace(all);
      },
      complete: (id) => {
        const raw = admitted.get(id);
        if (raw == null) return;
        const exp = String(raw).split(":")[0];
        admitted.set(id, `${exp}:done`);
      },
    },
  };
}

const HEX_64 = /^[0-9a-fA-F]{64}$/;

/** @internal exported for tests — the pinned-or-TOFU relay key for transport trust. */
export function resolveRelayTrust(
  config: Pick<MoleculeConfig, "syncUrl" | "relayPublicKeyHex" | "moneyExecution">,
  pinStorage: RelayKeyPinStorage,
  fetchImpl: typeof fetch,
  log: (msg: string) => void,
): { relayPublicKey: string | (() => Promise<string | null>) } | undefined {
  const pinned =
    config.relayPublicKeyHex?.trim() ||
    config.moneyExecution?.relayPublicKeyHex?.trim() ||
    undefined;
  if (pinned != null) {
    if (!HEX_64.test(pinned)) {
      throw new Error(
        `relay trust: relayPublicKeyHex / MOTEBIT_RELAY_PUBLIC_KEY is not a 64-hex Ed25519 public key (got ${pinned.length} chars)`,
      );
    }
    return { relayPublicKey: pinned };
  }
  const syncUrl = config.syncUrl?.replace(/\/+$/, "");
  if (!syncUrl) return undefined;
  return {
    relayPublicKey: async () => {
      const key = await getOrPinRelayKey(syncUrl, {
        fetchImpl,
        storage: pinStorage,
        logger: { warn: (m, ctx) => log(`relay trust: ${m} ${ctx ? JSON.stringify(ctx) : ""}`) },
      });
      return key != null && HEX_64.test(key) ? key : null;
    },
  };
}

// ---------------------------------------------------------------------------
// Relay sub-task binding — the ONE way a molecule opens a relay task for a
// hop it will present to the atom itself.
// ---------------------------------------------------------------------------

export type RelaySubTaskOutcome =
  | { ok: true; relayTaskId: string; dispatchToken?: string }
  | { ok: false; reason: string; status?: number; code?: string };

/**
 * Open a relay task for a sub-delegation this molecule will present DIRECTLY
 * to the atom (`presenter: "submitter"`, delegation spec §3.1 1.2). The relay
 * runs every settlement gate, does NOT route the task itself, and returns the
 * `task:dispatch` token bound to the target — one admission, one presenter.
 * The atom's receipt rides back in this molecule's own delegation chain, which
 * is how the relay settles the sub-task (`settleSubReceipt`).
 *
 * Authenticated as THIS molecule (`task:submit` signed by its own key). Never
 * an operator secret. Intent-stable idempotency key (caller × target ×
 * prompt), so a retry replays the relay's original answer instead of minting
 * a second task (#459).
 *
 * A refusal is returned, never swallowed: the caller decides whether the hop
 * can proceed without admission (it cannot, once the atom enforces admission —
 * docs/doctrine/task-admission.md § "The worker authenticates as itself").
 */
export async function openRelaySubTask(args: {
  syncUrl: string;
  /** Mints the caller's own `task:submit` bearer. */
  mintToken: (audience: TokenAudience) => Promise<string>;
  callerMotebitId: string;
  targetMotebitId: string;
  prompt: string;
  capability: string;
  fetchImpl?: typeof fetch;
}): Promise<RelaySubTaskOutcome> {
  const fetchImpl = args.fetchImpl ?? fetch;
  const idempotencyKey = `sub-${createHash("sha256")
    .update(`${args.callerMotebitId}\n${args.targetMotebitId}\n${args.prompt}`)
    .digest("hex")
    .slice(0, 32)}`;
  try {
    const resp = await fetchImpl(
      `${args.syncUrl.replace(/\/+$/, "")}/agent/${args.targetMotebitId}/task`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${await args.mintToken("task:submit")}`,
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({
          prompt: args.prompt,
          submitted_by: args.callerMotebitId,
          required_capabilities: [args.capability],
          presenter: "submitter",
        }),
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!resp.ok) {
      let code: string | undefined;
      let reason = `relay refused the sub-task (${resp.status})`;
      try {
        const err = (await resp.json()) as { code?: unknown; error?: unknown };
        if (typeof err.code === "string") code = err.code;
        if (typeof err.error === "string") reason = `${reason}: ${err.error}`;
      } catch {
        // non-JSON refusal body — status is the signal
      }
      return { ok: false, reason, status: resp.status, ...(code != null ? { code } : {}) };
    }
    const body = (await resp.json()) as { task_id?: unknown; dispatch_token?: unknown };
    if (typeof body.task_id !== "string" || body.task_id === "") {
      return { ok: false, reason: "relay answered without a task_id", status: resp.status };
    }
    return {
      ok: true,
      relayTaskId: body.task_id,
      ...(typeof body.dispatch_token === "string" ? { dispatchToken: body.dispatch_token } : {}),
    };
  } catch (err: unknown) {
    return {
      ok: false,
      reason: `relay unreachable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/** @internal exported for tests */
export async function resolveTaskAdmission(
  config: Pick<
    MoleculeConfig,
    "syncUrl" | "relayPublicKeyHex" | "moneyExecution" | "taskAdmission" | "serviceName"
  >,
  molecule: { getServiceListing?: ServiceServerDepsSliceListing },
  fetchImpl: typeof fetch,
  log: (msg: string) => void,
  stores: { pinStorage: RelayKeyPinStorage; admittedStore: AdmittedTaskStore },
  env: NodeJS.ProcessEnv = process.env,
): Promise<TaskAdmissionConfig | undefined> {
  const envDefaults = taskAdmissionEnvDefaults(env);
  let priced = false;
  if (molecule.getServiceListing) {
    try {
      const listing = await molecule.getServiceListing();
      // A null listing is a service that publishes nothing — nothing priced.
      priced = listing?.pricing.some((p) => p.unit_cost > 0) ?? false;
    } catch (err) {
      // A listing that cannot be read is treated as priced: the failure mode
      // must be "refuse work until the relay admits it", never "work free".
      priced = true;
      log(
        `task admission: listing unreadable (${err instanceof Error ? err.message : String(err)}) — treating as priced`,
      );
    }
  }
  const configured = config.taskAdmission ?? envDefaults.taskAdmission;
  // Default: a PRICED, relay-registered listing is a promise that the work is
  // bought, so it runs only relay-admitted work. Reopening it is an explicit
  // operator decision (config or MOTEBIT_TASK_ADMISSION=open), logged as such.
  const defaulted = priced && Boolean(config.syncUrl) ? "relay" : "open";
  const mode = configured ?? defaulted;
  if (mode === "open") {
    if (configured != null && priced && config.syncUrl) {
      log(
        "task admission: OPEN by explicit operator choice on a PRICED relay-registered listing — any relay-registered identity can run this work without paying.",
      );
    } else {
      log(`task admission: open (${configured != null ? "configured" : "unpriced or no relay"})`);
    }
    return undefined;
  }
  if (configured == null)
    log("task admission: relay dispatch required (default for a priced listing)");

  // Empty strings are "unset", never a pinned key; a NON-empty malformed pin is
  // a configuration error that must stop the boot, not a silent deny-all that
  // logs "pinned relay key".
  const pinnedRaw =
    config.relayPublicKeyHex?.trim() ||
    config.moneyExecution?.relayPublicKeyHex?.trim() ||
    envDefaults.relayPublicKeyHex ||
    undefined;
  if (pinnedRaw != null) {
    if (!HEX_64.test(pinnedRaw)) {
      throw new Error(
        `task admission: relayPublicKeyHex / MOTEBIT_RELAY_PUBLIC_KEY is not a 64-hex Ed25519 public key (got ${pinnedRaw.length} chars) — fix the pin; refusing to start a priced service that could never admit work`,
      );
    }
    log("task admission: relay dispatch required (pinned relay key)");
    return { relayPublicKey: pinnedRaw, admittedStore: stores.admittedStore };
  }
  const syncUrl = config.syncUrl?.replace(/\/+$/, "");
  if (!syncUrl) {
    // Nothing to verify against and nothing to fetch from: deny all rather
    // than open. The operator asked for admission without giving the worker
    // a relay — a configuration error the first task surfaces, not a reason
    // to work for free.
    log(
      "task admission: relay dispatch required but NO relay key and NO syncUrl — every task will be refused",
    );
    return { relayPublicKey: () => Promise.resolve(null), admittedStore: stores.admittedStore };
  }
  log(
    `task admission: relay dispatch required — relay key NOT pinned in config; using the persisted trust-on-first-use pin for ${syncUrl} (rotation verified against the relay's signed succession chain). Set relayPublicKeyHex / MOTEBIT_RELAY_PUBLIC_KEY to pin explicitly.`,
  );
  return {
    // The same TOFU-with-succession primitive every delegator surface uses
    // for the P2P fee-leg treasury key (`@motebit/runtime` relay-key-pin):
    // first fetch persists the pin; a later key change is honored only when
    // the relay's signed succession chain roots at our pin; otherwise fail
    // closed. Never a bare re-fetch on every task.
    relayPublicKey: async () => {
      const key = await getOrPinRelayKey(syncUrl, {
        fetchImpl,
        storage: stores.pinStorage,
        logger: { warn: (m, ctx) => log(`task admission: ${m} ${ctx ? JSON.stringify(ctx) : ""}`) },
      });
      return key != null && HEX_64.test(key) ? key : null;
    },
    admittedStore: stores.admittedStore,
  };
}

/** A listing-pricing refusal — the one listing-read failure that stops the boot. */
class ListingPricingRefusal extends Error {}

function refuseOwnPricing(serviceName: string): Error {
  return new ListingPricingRefusal(
    `${serviceName}: getServiceListing() returned its own \`pricing\` — listing pricing is runner-owned. ` +
      `Pass it to runMolecule as config \`pricing: LISTING_PRICE\` (services/<name>/src/pricing.ts) ` +
      `and drop \`pricing\` from getServiceListing; refusing to publish a price from a second path.`,
  );
}

/**
 * Compose the one listing function every consumer reads — task admission,
 * relay registration (mcp-server calls it as `deps.getServiceListing()`), and
 * the `motebit_service_listing` tool (which calls it detached). The molecule's
 * own function is always invoked DETACHED, so a `this`-sensitive listing reads
 * the same everywhere; its result contributes capabilities/SLA/description
 * only, and the pricing is a frozen copy of `config.pricing` (`[]` when
 * unpriced), copied fresh per call so no consumer can mutate another's view.
 *
 * Refuses (throws) at startup when the listing carries its own `pricing`, or
 * when `pricing` is configured with no listing (or a null one) to carry it;
 * a later call that turns up with `pricing` throws instead of publishing.
 *
 * @internal exported for tests
 */
export async function composeServiceListing(
  own: MoleculeListingFn | undefined,
  pricing: readonly ListingPrice[] | undefined,
  serviceName: string,
): Promise<ServiceServerDepsSliceListing | undefined> {
  const frozen = Object.freeze((pricing ?? []).map((p) => Object.freeze({ ...p })));
  if (own == null) {
    if (pricing != null)
      throw new Error(
        `${serviceName}: config.pricing is set but the molecule returns no getServiceListing — a price with no listing to publish it on; return getServiceListing (capabilities, sla, description)`,
      );
    return undefined;
  }
  const inner: () => Promise<unknown> = own;
  const read = async (): Promise<Awaited<ReturnType<ServiceServerDepsSliceListing>>> => {
    const l = (await inner()) as MoleculeListing | null | undefined;
    if (l == null) {
      if (pricing != null)
        throw new ListingPricingRefusal(
          `${serviceName}: getServiceListing() returned null but config.pricing is set — refusing to drop the price`,
        );
      return null;
    }
    if (Object.prototype.hasOwnProperty.call(l, "pricing")) throw refuseOwnPricing(serviceName);
    return {
      capabilities: l.capabilities,
      pricing: frozen.map((p) => ({ ...p })),
      sla: l.sla,
      description: l.description,
    };
  };
  // Startup refusal: a listing that brings its own price never boots. Any other
  // read failure keeps today's behaviour (boot; admission treats an unreadable
  // listing as priced; registration publishes nothing that round).
  try {
    await read();
  } catch (err) {
    if (err instanceof ListingPricingRefusal) throw err;
  }
  return read;
}

// ---------------------------------------------------------------------------
// runMolecule — the entrypoint services call
// ---------------------------------------------------------------------------

/**
 * Boot a molecule and block until shutdown. The returned `ServiceHandle`
 * has a `shutdown()` the caller can invoke; otherwise the server's
 * built-in SIGINT/SIGTERM handlers (installed by `startServiceServer`)
 * handle graceful termination.
 *
 * Pipeline:
 *   1. Bootstrap identity → emit motebit.md
 *   2. Open SQLite database (creating the parent directory if absent)
 *   3. Assemble StorageAdapters from the DB
 *   4. Invoke `build(identity)` to get the service-specific tool
 *      registry, handleAgentTask, policy, and listing
 *   5. Construct MotebitRuntime with NullRenderer + the assembled storage
 *   6. `wireServerDeps` → `startServiceServer`
 *
 * The private key bytes are zeroed on shutdown by default.
 */
export async function runMolecule(
  config: MoleculeConfig,
  build: MoleculeBuilder,
  adapters: MoleculeRunnerAdapters = {},
): Promise<ServiceHandle> {
  const log = adapters.log ?? defaultLog;
  // 0. The listing price — resolved FIRST, before identity or storage, so a
  //    malformed MOTEBIT_UNIT_COST refuses the boot with nothing touched. The
  //    one read of the override env (src/listing-price.ts).
  const unitCostRaw = process.env["MOTEBIT_UNIT_COST"];
  if (config.pricing == null && unitCostRaw !== undefined)
    throw new Error(
      `${config.serviceName}: ${UNIT_COST_ENV} is set but this molecule lists no price (config.pricing unset) — refusing to start with an override that would publish nothing; unset it`,
    );
  const pricing: ListingPrice[] | undefined =
    config.pricing != null ? resolveListingPricing(config.pricing, unitCostRaw) : undefined;
  const listingPrice = listingPriceOf(pricing);
  if (pricing != null)
    log(
      `Listing price: $${pricing[0]!.unit_cost}/${pricing[0]!.per} (${unitCostRaw !== undefined ? `${UNIT_COST_ENV} override` : "coded default"}) for ${pricing.map((p) => p.capability).join(", ")}`,
    );
  const bootstrap = adapters.bootstrapIdentity ?? bootstrapAndEmitIdentity;
  const openDb = adapters.openDatabase ?? openMotebitDatabase;
  const startServer = adapters.startServer ?? startServiceServer;
  const existsSyncFn = adapters.existsSync ?? existsSync;
  const mkdirSyncFn = adapters.mkdirSync ?? mkdirSync;

  // 1. Identity bootstrap + motebit.md emission
  const identity = await bootstrap({
    dataDir: config.dataDir,
    serviceName: config.serviceName,
    displayName: config.displayName,
    serviceDescription: config.serviceDescription,
    capabilities: config.capabilities,
  });
  log(
    `Identity ${identity.isFirstLaunch ? "generated" : "loaded"}: ${identity.motebitId} ` +
      `(data dir: ${config.dataDir})`,
  );

  // 2. Database — ensure parent dir, open
  const absDbPath = resolvePath(config.dbPath);
  const dbDir = dirname(absDbPath);
  if (!existsSyncFn(dbDir)) mkdirSyncFn(dbDir, { recursive: true });
  const db = await openDb(absDbPath);
  // Driver identity in boot logs. A database file never falls back to
  // sql.js any more: a dropped native binding (`pnpm deploy --prod`) makes
  // `openDb` throw DatabaseOpenError (native_unavailable) above, failing the
  // boot. check-deploy-parity rule 4 prevents the drop; this line keeps the
  // driver observable in fly logs.
  // Optional chain: test adapters inject stub databases without a driver.
  const driverName = (db as { db?: { driverName?: string } }).db?.driverName ?? "unknown";
  log(`Database open: ${absDbPath} (driver: ${driverName})`);

  // 3. Build molecule-specific pieces. A money molecule (moneyExecution set)
  //    receives a spend handle whose runtime ref is filled AFTER construction —
  //    the builder closes over it; its task handlers deref it at task time
  //    (long after the runtime exists), closing the chicken-and-egg.
  const runtimeRef: { current: RunnerRuntime | null } = { current: null };
  // Admission state (relay-key pin, admitted task ids, per-task spend) lives
  // under the data dir; built before the molecule so the spend handle can key
  // its ledger to the admitted task.
  const admissionStores = adapters.admissionStores ?? fileAdmissionStores(config.dataDir);
  const spendLedger = admissionStores.spendLedger ?? memoryTaskSpendLedger();
  let spend: MoleculeSpendHandle | undefined;
  if (config.moneyExecution) {
    const heldGrant = await selfIssueGrant(identity, config.moneyExecution);
    spend = {
      heldGrant,
      spend: async ({ capability, prompt, dryRun, targetWorkerId, maxTotalMicro }) => {
        const rt = runtimeRef.current;
        const exec = rt?.executeGrantedDelegation;
        if (typeof exec !== "function") return { ok: false, code: "sync_not_enabled" };
        const token = await mintTick(heldGrant, identity);
        return (exec as (p: unknown) => Promise<GrantedDelegationResult>).call(rt, {
          capability,
          prompt,
          delegation: { token, grant: heldGrant },
          ...(dryRun != null ? { dryRun } : {}),
          ...(targetWorkerId != null ? { targetWorkerId } : {}),
          ...(maxTotalMicro != null ? { maxTotalMicro } : {}),
        });
      },
      taskSpend: (admittedRelayTaskId) => taskSpendFor(spendLedger, admittedRelayTaskId),
    };
    log(`Money seam: self-grant ${heldGrant.grant_id} (signed ceiling; dry-run is per-call)`);
  }
  const molecule = await build(identity, spend, listingPrice != null ? { listingPrice } : {});
  // Pricing is runner-owned: compose the ONE listing function before anything
  // reads it. Refuses (throws) when the molecule's listing carries its own
  // pricing, or when config prices a service that publishes no listing.
  const getServiceListing = await composeServiceListing(
    molecule.getServiceListing,
    pricing,
    config.serviceName,
  );

  // 4. Storage + runtime
  const storage = assembleStorageAdapters(db);
  // MERGE the molecule's overrides ONTO the R3 baseline — never replace it.
  // `?? DEFAULT` was a footgun: a molecule passing a partial or EMPTY object
  // (`policyOverrides: {}`, which several services copy-pasted) is defined, so
  // `??` kept it and dropped `denyAbove: R3_EXECUTE` → default R1_DRAFT → the
  // relay-forwarded `motebit_task` (always R3) DENIED, and the service silently
  // never executes a paid task (the 2026-07-15 Auditor conformance failure:
  // "requires R3_EXECUTE but max allowed is R1_DRAFT"). The baseline is a
  // floor every task-receiving molecule needs; a molecule can still RAISE
  // denyAbove (e.g. the Clerk's R4 money path) by setting it explicitly.
  const policyOverrides: Partial<PolicyConfig> = {
    ...DEFAULT_POLICY_OVERRIDES,
    ...molecule.policyOverrides,
  };
  let runtime: RunnerRuntime;
  if (config.moneyExecution && adapters.createMoneyRuntime) {
    runtime = adapters.createMoneyRuntime(
      identity,
      storage,
      molecule.toolRegistry,
      policyOverrides,
      config,
      db.grantSpendStore,
    );
  } else if (config.moneyExecution) {
    // The money-execution rail is built here so its posture is on the boot
    // log; `defaultCreateMoneyRuntime` re-checks its allowlist.
    const moneyRail = createMoleculeWalletRail({
      rpcUrl: config.moneyExecution.solanaRpcUrl,
      identitySeed: identity.privateKey,
      usdcMint: config.moneyExecution.usdcMint,
    });
    log(`Spend containment (money-execution rail): ${describeRailSpendPosture(moneyRail)}`);
    runtime = defaultCreateMoneyRuntime(
      identity,
      storage,
      molecule.toolRegistry,
      policyOverrides,
      config,
      db.grantSpendStore,
      moneyRail,
    );
  } else {
    const createRuntime = adapters.createRuntime ?? defaultCreateRuntime;
    runtime = createRuntime(identity, storage, molecule.toolRegistry, policyOverrides);
  }
  runtimeRef.current = runtime;
  await runtime.init();
  log(`Runtime initialized (${config.serviceName})`);

  // 5. Wire server deps
  //
  // Relay self-auth: every call this molecule makes to its relay (bootstrap →
  // register → heartbeat → listing → deregister, plus caller-key lookups) is
  // signed by its own identity key. A worker never holds the relay operator's
  // master token — before 2026-09-13 every first-party worker did, so a
  // compromised worker container was a compromised relay.
  const relayAuth = {
    deviceId: identity.deviceId,
    mint: makeAuthTokenMinter(identity),
    // The bootstrap introduction is signed by the identity key (#875: the
    // relay refuses a key it has no proof of possession for).
    signRegistration: (body: { motebit_id: string; device_id: string; public_key: string }) =>
      signDeviceRegistration({ ...body, timestamp: Date.now() }, identity.privateKey),
  };
  if (process.env["MOTEBIT_API_TOKEN"] != null && process.env["MOTEBIT_API_TOKEN"] !== "") {
    log(
      `WARNING: MOTEBIT_API_TOKEN is set in this worker's environment but is NOT used — ` +
        `workers authenticate to the relay with their own identity key. Remove the secret ` +
        `from this deployment; a relay master token has no business in a worker container.`,
    );
  }
  const embedFn =
    adapters.embedText === null ? undefined : (adapters.embedText ?? defaultEmbedText);
  const wireOpts: WireServerDepsOptions = {
    motebitId: identity.motebitId,
    publicKeyHex: identity.publicKeyHex,
    identityFileContent: identity.identityContent,
    syncUrl: config.syncUrl,
    relayAuth,
  };
  if (embedFn) wireOpts.embedText = embedFn;
  if (molecule.handleAgentTask) wireOpts.handleAgentTask = molecule.handleAgentTask;

  const deps = wireServerDeps(runtime as unknown as ServiceRuntime, wireOpts);
  if (getServiceListing) {
    deps.getServiceListing = getServiceListing;
  }
  if (molecule.checkReadiness) {
    deps.checkReadiness = molecule.checkReadiness;
  }

  // 6. Start server
  const serverCfg: ServiceServerConfig = {
    name: `${config.serviceName}-${identity.motebitId.slice(0, 8)}`,
    // The human display name flows to registration metadata.display_name —
    // the self-asserted claim Discover cards render (trust-graph §3).
    ...(config.displayName != null ? { displayName: config.displayName } : {}),
    port: config.port,
    motebitType: "service",
    onStart: (port, toolCount) => {
      log(`MCP server running on http://localhost:${port} (SSE). ${toolCount} tools exposed.`);
    },
    onStop: () => {
      log("Shutting down...");
      runtime.stop();
      db.close();
      if (molecule.onStop) {
        void Promise.resolve(molecule.onStop()).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          log(`molecule onStop error: ${msg}`);
        });
      }
      if (molecule.zeroPrivateKeyOnShutdown !== false) {
        identity.privateKey.fill(0);
      }
    },
  };
  // Task admission — priced work enters through the relay's gate. Decided
  // from the SAME composed listing the relay is sent, so pricing and admission
  // cannot drift apart: a service that charges is a service that requires the relay's
  // signed admission before it spends. Doctrine: task-admission.md.
  const admission = await resolveTaskAdmission(
    config,
    { getServiceListing },
    adapters.fetch ?? fetch,
    log,
    admissionStores,
  );
  if (admission != null) serverCfg.taskAdmission = admission;
  // Relay trust is independent of admission posture: any relay-registered
  // molecule lets its relay authenticate as itself on forwards (a
  // relay-signed mcp:call token bound to this worker, verified under the
  // pinned relay key — never the dispatch token, which only admits a task,
  // #981) so the relay's master token never has to travel.
  const relayTrust = resolveRelayTrust(
    config,
    admissionStores.pinStorage,
    adapters.fetch ?? fetch,
    log,
  );
  if (relayTrust != null) serverCfg.relayTrust = relayTrust;
  if (config.authToken != null) serverCfg.authToken = config.authToken;
  if (config.syncUrl != null) serverCfg.syncUrl = config.syncUrl;
  serverCfg.relayAuth = relayAuth;
  if (config.publicUrl != null) serverCfg.publicEndpointUrl = config.publicUrl;
  if (molecule.customRoutes) serverCfg.customRoutes = molecule.customRoutes;
  if (adapters.serverLog) serverCfg.log = adapters.serverLog;

  // P2P settlement enablement (opt-in, back-compatible). Default — env unset —
  // registers exactly as before (relay-mode only, no settlement fields). When
  // the operator sets MOTEBIT_SETTLEMENT_MODES (e.g. "relay,p2p"), advertise
  // those modes AND a settlement address DERIVED from this service's own
  // identity key (never hardcoded — survives key handling; the relay validates
  // a P2P proof's worker leg against exactly this address). Only enable "p2p"
  // once the service can SPEND received funds (sweep), or earnings accrue here
  // with no way out. See docs/doctrine/off-ramp-as-user-action.md.
  const settlementModes = process.env.MOTEBIT_SETTLEMENT_MODES?.trim();
  if (settlementModes != null && settlementModes.length > 0) {
    serverCfg.settlementModes = settlementModes;
    serverCfg.settlementAddress = deriveSolanaAddress(identity.publicKey);
    log(`Settlement: modes="${settlementModes}" address=${serverCfg.settlementAddress}`);
  }

  // SPEND — sweep accrued earnings out of the service's identity wallet to an
  // operator-controlled destination. Opt-in via MOTEBIT_SWEEP_ADDRESS (only
  // meaningful for a P2P-enabled service that RECEIVES funds). Initial sweep on
  // boot + a periodic timer; the timer is unref'd (never keeps the process
  // alive) and cleared on shutdown. The service pays its own SOL gas
  // (wallet-solana CLAUDE.md rule 4) and nothing tops it up: hold at least
  // 0.005 SOL (GAS_FLOOR_LAMPORTS; 0.01 recommended) at the service's address.
  // Below the floor every sweep and paid sub-delegation is refused before
  // signing (InsufficientSolForGasError).
  const sweepAddress = process.env.MOTEBIT_SWEEP_ADDRESS?.trim();
  const sweepRpcUrl = process.env.MOTEBIT_SOLANA_RPC_URL?.trim();
  if (
    sweepAddress != null &&
    sweepAddress.length > 0 &&
    sweepRpcUrl != null &&
    sweepRpcUrl.length > 0
  ) {
    // Strict: "" is not 0 and "-5" is not a floor (`BigInt` reads both).
    const minMicro = BigInt(
      parseMicroEnv("MOTEBIT_SWEEP_MIN_MICRO", process.env.MOTEBIT_SWEEP_MIN_MICRO, 10_000),
    ); // $0.01 floor
    const intervalMs = Number(process.env.MOTEBIT_SWEEP_INTERVAL_MS ?? `${30 * 60 * 1000}`); // 30 min
    // Same mint-must-match-network rule as the money rail above: on devnet the
    // sweep rail must read the devnet-USDC ATA, not the mainnet default. Empty
    // or unset → undefined → the rail's mainnet-USDC default. Read here (a
    // covered boot line) so the fallback construction below stays branch-free.
    const sweepUsdcMint = process.env.MOTEBIT_SOLANA_USDC_MINT?.trim() || undefined;
    const wallet =
      adapters.createSweepWallet?.(sweepRpcUrl, identity.privateKey) ??
      createMoleculeWalletRail({
        rpcUrl: sweepRpcUrl,
        identitySeed: identity.privateKey,
        usdcMint: sweepUsdcMint,
      });
    // The sweep is a signer too: built here or handed in, its rail carries
    // exactly the runner's allowlist or the molecule does not start.
    assertMoleculeRailContained(wallet, "earnings-sweep");
    log(`Spend containment (earnings-sweep rail): ${describeRailSpendPosture(wallet)}`);
    if (railSpendFacts(wallet).spendRefused === true) {
      // The rail refuses every transfer for its mint, so no sweep can ever
      // send: schedule nothing and read nothing. Earnings stay on the
      // molecule's wallet (recoverable by the key holder).
      log(
        `Sweep NOT started → ${sweepAddress}: the sweep rail refuses to sign for its mint (rail_spend_refused)`,
      );
      return startServer(deps, serverCfg);
    }
    const doSweep = async (): Promise<void> => {
      try {
        const r = await sweepWalletRail(wallet, sweepAddress, minMicro);
        log(
          r.swept
            ? `Swept ${r.balanceMicro} micro-USDC → ${sweepAddress} (${r.signature})`
            : `Sweep skipped (${r.reason}; balance ${r.balanceMicro})`,
        );
      } catch (err: unknown) {
        log(`Sweep failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    void doSweep();
    const sweepTimer = setInterval(() => void doSweep(), intervalMs);
    if (typeof sweepTimer.unref === "function") sweepTimer.unref();
    const prevOnStop = serverCfg.onStop;
    serverCfg.onStop = () => {
      clearInterval(sweepTimer);
      prevOnStop?.();
    };
    log(`Sweep enabled → ${sweepAddress} (every ${intervalMs}ms, min ${minMicro} micro)`);
  }

  return startServer(deps, serverCfg);
}

// ---------------------------------------------------------------------------
// Convenience helpers
// ---------------------------------------------------------------------------

/**
 * Default boot logger — timestamped console.log. Matches the inline
 * logger every service was defining at the top of its index.ts.
 * Services are CLI processes; console output IS the log sink here,
 * same reason mcp-server's default logger ships to console.warn.
 */
export function defaultLog(msg: string): void {
  const ts = new Date().toISOString();
  // eslint-disable-next-line no-console -- intentional: services log to stdout
  console.log(`[${ts}] ${msg}`);
}

/**
 * Default runtime factory — constructs a real `MotebitRuntime` with a
 * `NullRenderer` (headless service). Tests override via
 * `adapters.createRuntime`. Exported so test code can exercise the
 * production path without re-instantiating the runner pipeline.
 */
export function defaultCreateRuntime(
  identity: BootstrapAndEmitIdentityResult,
  storage: StorageAdapters,
  tools: ToolRegistry,
  policyOverrides: Partial<PolicyConfig>,
): RunnerRuntime {
  return new MotebitRuntime(
    { motebitId: identity.motebitId, policy: { ...policyOverrides } },
    { storage, renderer: new NullRenderer(), tools },
  ) as unknown as RunnerRuntime;
}

/**
 * Re-export `ExecutionReceipt` so services assembling delegation chains
 * don't have to add a second `@motebit/sdk` import line alongside their
 * runner import.
 */
export type { ExecutionReceipt };
