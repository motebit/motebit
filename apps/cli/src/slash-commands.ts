// --- REPL slash command handler ---

import { disconnectMcpServer } from "./mcp-config-wiring.js";
import { namedRelayUrl, normalizeRelayUrl, SYNC_OPT_IN_HINT } from "./sync-opt-in.js";
import {
  ALL_OPERATOR_TOKEN_SOURCES,
  operatorTokenFor,
  operatorTokenIsSet,
} from "./relay-operator-token.js";
import type { MotebitRuntime, ReflectionResult, RelayConfig } from "@motebit/runtime";
import type { TokenAudience } from "@motebit/sdk";
import {
  isTokenAudience,
  fromMicro,
  modelVendorHint,
  motebitCloudAdmission,
  pickerModelForTier,
} from "@motebit/sdk";
import { discoverModels } from "@motebit/ai-core";
import {
  admitModelForProvider,
  liveCatalogServes,
  MONEY_TOOLS_WITHHELD_NOTICE,
} from "./model-admission.js";
import { createSolanaWalletRail } from "@motebit/wallet-solana";
import { renderIdentityCard } from "./subcommands/id.js";
import { DEFAULT_SOLANA_RPC_URL, WALLET_GUIDANCE_LINES } from "./subcommands/wallet.js";
import { renderLedgerSummary } from "./subcommands/ledger.js";
import {
  isoOrDash,
  readDeposits,
  readDiscoveredAgents,
  skippedRowsLine,
  readProposalDetail,
  readProposalList,
  readProposalRespondAck,
  readProposeAck,
  unexpectedRelayResponse,
  type ProposalDetail,
} from "./relay-response-shapes.js";
import { describeDelegateSubmit402 } from "./subcommands/delegate.js";
import { RelayClient, RelayClientError } from "@motebit/relay-client";
import { executeCommand, isServedTool } from "@motebit/runtime";
import { narrateEconomicConsequences } from "@motebit/gradient";
import { computeDecayedConfidence } from "@motebit/memory-graph";
import type { MotebitDatabase } from "@motebit/persistence";
import {
  McpClientAdapter,
  ManifestPinningVerifier,
  type McpServerConfig,
} from "@motebit/mcp-client";
import { InMemoryToolRegistry } from "@motebit/tools";
import { AgentTrustLevel, SensitivityLevel } from "@motebit/sdk";
import type { ExecutionReceipt } from "@motebit/sdk";
import { computeReputationScore } from "@motebit/policy";
import { mintAudienceToken, verifyExecutionReceipt, hexToBytes } from "@motebit/encryption";
import { McpServerAdapter, wireServerDeps } from "@motebit/mcp-server";
import type { McpServerConfig as McpServerAdapterConfig } from "@motebit/mcp-server";
import { type CliConfig, COMMANDS, defaultModelForProvider } from "./args.js";
import type { FullConfig } from "./config.js";
import { CONFIG_DIR, loadFullConfig, saveFullConfig } from "./config.js";
import { join } from "node:path";
import { SkillRegistry, type SkillRecord } from "@motebit/skills";
import { NodeFsSkillStorageAdapter } from "@motebit/skills/node-fs";
import { formatMs, formatTimeAgo } from "./utils.js";
import { signedBootstrapBody } from "./relay-registration.js";
import { green, yellow, red, dim, cyan, command, success, warn } from "./colors.js";
import {
  SqliteConversationSyncStoreAdapter,
  SqlitePlanSyncStoreAdapter,
  syncFailureLine,
} from "./runtime-factory.js";
import { sanitizeRelayText, ConversationSyncEngine, PlanSyncEngine } from "@motebit/sync-engine";
import { deriveSyncEncryptionKey } from "@motebit/encryption";
import {
  createConversationSyncRemote,
  createPlanSyncRemote,
  SYNC_PAUSED_LINE,
} from "./relay-sync-socket.js";
import { parseInterval } from "./intervals.js";
import { handleInvokeCommand, handleReceiptCommand } from "./commands/invoke.js";
import type { VoiceController } from "./voice.js";
import cliSurface from "../etc/cli-surface.json";

export interface ReplContext {
  moteDb: MotebitDatabase;
  motebitId: string;
  mcpAdapters: McpClientAdapter[];
  privateKeyBytes?: Uint8Array;
  deviceId?: string;
  /** Voice controller — optional, off by default. `/voice on` opts in. */
  voice?: VoiceController;
  /**
   * Every relay this REPL session has used. A first `/connect` (one in a
   * session whose runtime is on no relay yet) ADDS to it and nothing is ever
   * removed: a `--grant` presenter reads it each turn. `/connect` in a
   * session already on a relay is refused and adds nothing.
   */
  sessionRelay?: { add(url: string | undefined): void };
}

/** The relay config.json names on disk right now; none when unreadable. */
function savedRelayUrl(): string | undefined {
  try {
    return loadFullConfig().sync_url;
  } catch {
    return undefined;
  }
}

export function isSlashCommand(input: string): boolean {
  return input.startsWith("/");
}

export function parseSlashCommand(input: string): { command: string; args: string } {
  const spaceIdx = input.indexOf(" ");
  if (spaceIdx === -1) {
    return { command: input.slice(1), args: "" };
  }
  return { command: input.slice(1, spaceIdx), args: input.slice(spaceIdx + 1).trim() };
}

/**
 * Bare-name capability routing (#430, surface-determinism): a user who
 * types `wallet` or `motebit wallet` in the REPL has named a capability,
 * not started a conversation — routing that to the AI loop returns an
 * essay where a money-critical answer was needed (witnessed live
 * 2026-07-28, mid-recovery). Exact bare names from a curated READ-ONLY
 * set resolve to their deterministic slash instead.
 *
 * Deliberately narrow, so chat stays chat:
 * - read-only capabilities only — never delegate/grant/withdraw (money
 *   stays behind explicit affordances);
 * - anything containing `?` is a question → chat;
 * - `wallet`/`id`/`balance`/`help` accept NO extra words; `ledger` takes
 *   exactly one (the goal id). A sentence never matches.
 *
 * Returns the equivalent slash input, or null to fall through to chat.
 */
export function resolveBareCommand(input: string): string | null {
  if (input.includes("?")) return null;
  const words = input.trim().split(/\s+/);
  if (words[0] === "motebit") words.shift();
  const name = words[0]?.toLowerCase();
  if (name == null) return null;

  const noArgReads = new Set(["wallet", "id", "balance", "help"]);
  if (noArgReads.has(name) && words.length === 1) return `/${name}`;
  if (name === "ledger" && words.length === 2) return `/ledger ${words[1]}`;
  return null;
}

/**
 * Shell-invocation detector (#500, surface-determinism): a full CLI
 * invocation typed at the chat prompt (`motebit --provider anthropic`,
 * `motebit seed reveal`) is an easy mid-drive slip — no human means it as
 * conversation. Witnessed live 2026-07-31: the fall-through reached a weak
 * model which fabricated an unrelated R4 money intent from it (governance
 * held; the affordance gap is what this closes).
 *
 * The vocabulary is the committed cli-surface baseline — the same file
 * `check-cli-surface` keeps honest against the real dispatcher — never a
 * hand-list. Only a KNOWN subcommand or `--flag` after the `motebit`
 * prefix triggers; "motebit is a droplet of intelligence" stays chat.
 *
 * Returns a dim teach line, or null to fall through. The command is NEVER
 * executed on the user's behalf (a REPL must not shell out on a guess) and
 * never reaches the model.
 */
export function detectShellInvocation(input: string): string | null {
  if (input.includes("?")) return null;
  const words = input.trim().split(/\s+/);
  if (words.length < 2 || words[0] !== "motebit") return null;
  const second = words[1]!;

  const known = second.startsWith("--")
    ? CLI_FLAG_NAMES.has(second.slice(2).split("=")[0]!.toLowerCase())
    : CLI_SUBCOMMAND_NAMES.has(second.toLowerCase());
  if (!known) return null;

  return "  that's a shell command — type `quit`, then run it in your terminal";
}

// The operator-surface vocabulary, inlined into the bundle at build time.
// check-cli-surface guarantees this file matches the live dispatcher, so
// the detector can never teach a command the binary doesn't have.
const CLI_SUBCOMMAND_NAMES = new Set(Object.keys(cliSurface.subcommands));
const CLI_FLAG_NAMES = new Set(cliSurface.flags.map((f) => f.name.toLowerCase()));

function renderProvenanceBadge(record: SkillRecord): string {
  // if/else chain rather than switch — the `command-registry.test.ts` regex
  // scans `case "X":` patterns to enforce slash↔COMMANDS coverage, and these
  // are provenance-status branches, not slash commands.
  const status = record.provenance_status;
  if (status === "verified") return success("[verified]");
  if (status === "trusted_unsigned") return warn("[trusted-unsigned]");
  if (status === "unsigned") return dim("[unsigned]");
  return red("[unverified]");
}

function formatState(state: Record<string, unknown>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(state)) {
    const display = typeof value === "number" ? value.toFixed(3) : String(value);
    lines.push(`  ${key.padEnd(20)} ${display}`);
  }
  return lines.join("\n");
}

// Tools excluded from network exposure when /serve is active: every tool
// whose definition declares `localOnly` (#874, #880) — the runtime's
// `isServedTool`, the same rule every surface and every MCP server
// applies. Several have synthetic counterparts for remote callers
// (delegate_to_agent → motebit_task, recall_memories → the capped
// motebit_recall). There is no name list here: this surface's old list
// had never named `write_file`, so `/serve --operator` served it (#880).
let isServing = false;

/**
 * Resolve the relay sync URL from config, env, or saved config — or
 * undefined: relay sync is opt-in (`sync-opt-in.ts`), never defaulted.
 */
function getRelaySyncUrl(config: CliConfig, fullConfig?: FullConfig): string | undefined {
  return namedRelayUrl(config, fullConfig ?? {});
}

/** What a relay slash command prints when relay sync is off. */
const SYNC_OFF_LINE = `Relay sync is off — ${SYNC_OPT_IN_HINT} (or /connect <url>).`;

/**
 * Get an auth token for a call to the relay at `relayUrl`: the operator
 * (master) token when one is bound to that relay
 * (`relay-operator-token.ts` — the one reader of the flag and the two
 * variables; `/connect`'s refusal asks the same module), else a signed
 * device token. `relayUrl` MUST be the relay the caller requests with it.
 */
async function getRelayToken(
  config: CliConfig,
  repl: ReplContext | undefined,
  relayUrl: string,
  aud = "admin:query",
): Promise<string | undefined> {
  const operator = operatorTokenFor(relayUrl, ALL_OPERATOR_TOKEN_SOURCES, config);
  if (operator !== undefined) return operator.token;
  if (repl?.privateKeyBytes && repl?.deviceId) {
    return (
      await mintAudienceToken(
        { mid: repl.motebitId, did: repl.deviceId, aud },
        repl.privateKeyBytes,
      )
    ).token;
  }
  return undefined;
}

/**
 * Typed relay transport for the flows @motebit/relay-client covers
 * (delegate submit/poll, balance). Auth bridges the CLI's existing
 * master-token-or-device-key logic through the sdk `CredentialSource`
 * contract: the client passes each method's registry audience as
 * `scope`, and `getRelayToken` mints the audience-bound token — so the
 * poll leg gets a `task:query` token instead of replaying the submit
 * token (the relay rejects cross-audience replay), and submit carries
 * the `Idempotency-Key` the relay requires. Remaining `relayFetch`
 * sites migrate as the client grows methods (relay-client Inc 2+).
 */
function makeRelayClient(config: CliConfig, syncUrl: string, repl?: ReplContext): RelayClient {
  return new RelayClient({
    baseUrl: syncUrl,
    auth: {
      credentialSource: {
        getCredential: async ({ scope }) =>
          (await getRelayToken(
            config,
            repl,
            syncUrl,
            scope != null && isTokenAudience(scope) ? scope : undefined,
          )) ?? null,
      },
    },
  });
}

/**
 * Build request headers, with auth, for the relay at `relayUrl` (the relay
 * the caller requests with them). Optional content-type for POST/PUT.
 */
async function makeRelayHeaders(
  config: CliConfig,
  repl: ReplContext | undefined,
  relayUrl: string,
  opts?: { aud?: TokenAudience; json?: boolean },
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {};
  if (opts?.json) headers["Content-Type"] = "application/json";
  const token = await getRelayToken(config, repl, relayUrl, opts?.aud);
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return headers;
}

/** Parse subcommand from args string: "/goal add foo" → { sub: "add", rest: "foo" } */
function parseSub(args: string): { sub: string; rest: string } {
  const m = args.match(/^(\S+)\s*([\s\S]*)$/);
  return m ? { sub: m[1]!, rest: (m[2] ?? "").trim() } : { sub: "", rest: "" };
}

type RelayResult<T> =
  { ok: true; data: T; status: number } | { ok: false; status: number; text: string };

/** The fields of a `/api/v1/agents/discover` row the REPL reads. */
interface DiscoveredListing {
  motebit_id: string;
  capabilities?: string[] | null;
  pricing?: Array<{ capability?: string; unit_cost?: number }> | null;
}

/**
 * True when a 402's remedy is to pay P2P: the relay's `TASK_P2P_PROOF_REQUIRED`,
 * or a codeless 402 (the x402 challenge) on a submission to another agent — a
 * deposit only moves that one to the P2P refusal (`describeDelegateSubmit402`).
 */
function isP2pRefusal(bodyText: string, worker: "self" | "other"): boolean {
  let code: unknown;
  try {
    code = (JSON.parse(bodyText) as { code?: unknown }).code;
  } catch {
    code = undefined;
  }
  return code === "TASK_P2P_PROOF_REQUIRED" || (typeof code !== "string" && worker === "other");
}

/** The capabilities a worker charges for, else the ones it lists. */
function listingCapabilities(listing: DiscoveredListing | undefined): string[] {
  if (listing == null) return [];
  const priced = (listing.pricing ?? [])
    .filter((p) => typeof p.capability === "string" && (p.unit_cost ?? 0) > 0)
    .map((p) => p.capability!);
  return [...new Set(priced.length > 0 ? priced : (listing.capabilities ?? []))];
}

/** Best-effort read of one agent's discovery row; undefined when unknown. */
async function lookupListing(
  config: CliConfig,
  repl: ReplContext,
  syncUrl: string,
  motebitId: string,
): Promise<DiscoveredListing | undefined> {
  try {
    const result = await relayFetch<unknown>(
      syncUrl,
      `/api/v1/agents/discover?motebit_id=${encodeURIComponent(motebitId)}`,
      { headers: await makeRelayHeaders(config, repl, syncUrl) },
    );
    if (!result.ok) return undefined;
    const agents = readDiscoveredAgents(result.data);
    return agents.ok ? agents.value.agents.find((a) => a.motebit_id === motebitId) : undefined;
  } catch {
    return undefined;
  }
}

/** Fetch from relay with standardized error handling. Strips trailing slashes from baseUrl. */
async function relayFetch<T>(
  baseUrl: string,
  path: string,
  opts?: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
  },
): Promise<RelayResult<T>> {
  const url = `${baseUrl.replace(/\/+$/, "")}${path}`;
  const init: RequestInit = { headers: opts?.headers };
  if (opts?.method) init.method = opts.method;
  if (opts?.body != null) init.body = JSON.stringify(opts.body);
  const resp = await fetch(url, init);
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    // The one choke point for every REPL caller that prints `text` (discovery,
    // agent-prefix resolution, proposals, deposits): relay text is sanitized
    // here, never at each print site.
    return { ok: false, status: resp.status, text: sanitizeRelayText(text) };
  }
  const data = (await resp.json()) as T;
  return { ok: true, data, status: resp.status };
}

/** Style a usage pattern: command portion in cyan, args in plain text. */
function styleUsage(usage: string): string {
  // Split on first space-followed-by-arg-or-end-of-command-word
  // Commands: /help, /goal add, /mcp list, /agents trust, etc.
  // We color the command tokens (words starting with /) and subcommand words,
  // leave <args>, [opts], "--flags", and quoted strings unstyled.
  return usage.replace(
    /^(\/\S+(?:\s+(?:add|remove|pause|resume|outcomes|list|trust|untrust|block|info))?)(.*)/,
    (_: string, cmd: string, rest: string) => command(cmd) + rest,
  );
}

/** Render the help listing from the command registry. */
function printHelp(): void {
  const col = Math.max(...COMMANDS.map((c) => c.usage.length)) + 2;
  console.log("\nAvailable commands:");
  for (const { usage, desc } of COMMANDS) {
    const gap = " ".repeat(Math.max(1, col - usage.length));
    console.log(`  ${styleUsage(usage)}${gap}${dim(desc)}`);
  }
  console.log(
    `  ${dim("quit, exit")}${" ".repeat(Math.max(1, col - "quit, exit".length))}${dim("Exit (/quit and /exit also work)")}\n`,
  );
}

/** Build RelayConfig from CLI context for shared command layer. */
async function buildRelayConfig(
  config: CliConfig,
  fullConfig?: FullConfig,
  repl?: ReplContext,
): Promise<RelayConfig | undefined> {
  const relayUrl = getRelaySyncUrl(config, fullConfig);
  if (!relayUrl) return undefined;
  const token = await getRelayToken(config, repl, relayUrl);
  if (!token) return undefined;
  const motebitId = repl?.motebitId ?? "";
  if (!motebitId) return undefined;
  // Each shared command's route verifies its own audience (#827).
  return {
    relayUrl,
    authToken: token,
    motebitId,
    mintToken: async (audience) => (await getRelayToken(config, repl, relayUrl, audience)) ?? token,
  };
}

/**
 * Try executing a command via the shared layer. Returns true if handled.
 * The shared layer handles: state, model (read-only), tools, memories, graph,
 * curious, forget, audit, gradient, reflect, summarize, approvals, conversations,
 * balance, deposits, discover, proposals, withdraw, delegate, propose.
 */
async function trySharedCommand(
  runtime: MotebitRuntime,
  cmd: string,
  args: string,
  config: CliConfig,
  fullConfig?: FullConfig,
  repl?: ReplContext,
): Promise<boolean> {
  const relay = await buildRelayConfig(config, fullConfig, repl);
  const result = await executeCommand(runtime, cmd, args || undefined, relay);
  if (!result) return false;

  // CLI rendering: summary always shown, detail indented below
  console.log(result.summary);
  if (result.detail) {
    for (const line of result.detail.split("\n")) {
      console.log(`  ${line}`);
    }
  }
  return true;
}

export async function handleSlashCommand(
  cmd: string,
  args: string,
  runtime: MotebitRuntime,
  config: CliConfig,
  fullConfig?: FullConfig,
  repl?: ReplContext,
): Promise<void> {
  switch (cmd) {
    case "help": {
      printHelp();
      break;
    }

    case "memories": {
      const data = await runtime.memory.exportAll();
      if (data.nodes.length === 0) {
        console.log("No memories stored yet.");
      } else {
        const MS_PER_DAY = 86_400_000;
        // Build edge count per node
        const edgeCounts = new Map<string, number>();
        for (const edge of data.edges) {
          edgeCounts.set(edge.source_id, (edgeCounts.get(edge.source_id) ?? 0) + 1);
          edgeCounts.set(edge.target_id, (edgeCounts.get(edge.target_id) ?? 0) + 1);
        }

        const now = Date.now();
        const live = data.nodes.filter(
          (n) => !n.tombstoned && (n.valid_until == null || n.valid_until > now),
        );
        console.log(`\nMemories (${live.length} nodes, ${data.edges.length} edges):\n`);
        for (const node of live) {
          const halfDays = Math.round(node.half_life / MS_PER_DAY);
          const defaultDays = 30;
          const compounded = halfDays > defaultDays;
          // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison -- MemoryType string enum
          const type = node.memory_type === "episodic" ? "epi" : "sem";
          const edges = edgeCounts.get(node.node_id) ?? 0;
          const pin = node.pinned ? " pin" : "";
          const compound = compounded ? ` \u2191${halfDays}d` : ` ${halfDays}d`;
          // Decay indicator
          const elapsed = now - node.created_at;
          const decayed = computeDecayedConfidence(node.confidence, node.half_life, elapsed);
          const loss = node.confidence - decayed;
          const decay = loss > 0.3 ? " [fading]" : loss > 0.15 ? " [aging]" : "";
          console.log(
            `  ${node.node_id.slice(0, 8)}  [${type} conf=${node.confidence.toFixed(2)}${compound} e=${edges}${pin}${decay}]  ${node.content}`,
          );
        }
      }
      break;
    }

    case "graph": {
      const graphData = await runtime.memory.exportAll();
      const now = Date.now();
      const live = graphData.nodes.filter(
        (n) => !n.tombstoned && (n.valid_until == null || n.valid_until > now),
      );
      const liveIds = new Set(live.map((n) => n.node_id));
      const liveEdges = graphData.edges.filter(
        (e) => liveIds.has(e.source_id) || liveIds.has(e.target_id),
      );

      if (live.length === 0) {
        console.log("No memories in graph.");
        break;
      }

      const DAY = 86_400_000;
      // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison -- MemoryType string enum
      const sem = live.filter((n) => (n.memory_type ?? "semantic") === "semantic").length;
      // eslint-disable-next-line @typescript-eslint/no-unsafe-enum-comparison -- MemoryType string enum
      const epi = live.filter((n) => n.memory_type === "episodic").length;
      const pinned = live.filter((n) => n.pinned).length;
      const avgHalfLife = live.reduce((s, n) => s + n.half_life, 0) / live.length;
      const compounded = live.filter((n) => n.half_life > 30 * DAY).length;
      const avgConf = live.reduce((s, n) => s + n.confidence, 0) / live.length;

      // Edge breakdown
      const edgeTypes = new Map<string, number>();
      for (const e of liveEdges) {
        edgeTypes.set(e.relation_type, (edgeTypes.get(e.relation_type) ?? 0) + 1);
      }

      console.log("\nMemory Graph:\n");
      console.log(
        `  Nodes:      ${live.length} (${sem} semantic, ${epi} episodic, ${pinned} pinned)`,
      );
      console.log(`  Edges:      ${liveEdges.length}`);
      if (edgeTypes.size > 0) {
        const parts = Array.from(edgeTypes.entries())
          .map(([t, c]) => `${c} ${t}`)
          .join(", ");
        console.log(`              ${parts}`);
      }
      console.log(`  Avg conf:   ${avgConf.toFixed(2)}`);
      console.log(`  Avg half:   ${Math.round(avgHalfLife / DAY)}d`);
      console.log(`  Compounded: ${compounded} (half-life > 30d)`);
      console.log(
        `  Density:    ${live.length > 0 ? (liveEdges.length / live.length).toFixed(2) : "0"} edges/node`,
      );

      const curiosityTargets = runtime.getCuriosityTargets();
      if (curiosityTargets.length > 0) {
        const topScore = curiosityTargets[0]!.curiosityScore.toFixed(3);
        console.log(
          `  Curious:    ${curiosityTargets.length} memories fading (top score: ${topScore})`,
        );
      }

      const gradient = runtime.getGradient();
      if (gradient) {
        const delta =
          gradient.delta >= 0 ? `+${gradient.delta.toFixed(4)}` : gradient.delta.toFixed(4);
        console.log(`\n  Gradient:   ${gradient.gradient.toFixed(4)} (${delta})`);

        // Self-model narrative
        const selfModel = runtime.getGradientSummary();
        if (selfModel.snapshotCount > 0) {
          console.log(`\n  ${selfModel.trajectory}`);
          console.log(`  ${selfModel.overall}`);
          if (selfModel.strengths.length > 0)
            console.log(`  Strengths: ${selfModel.strengths.join("; ")}`);
          if (selfModel.weaknesses.length > 0)
            console.log(`  Weaknesses: ${selfModel.weaknesses.join("; ")}`);
          console.log(`  Posture: ${selfModel.posture}`);
        }

        // Economic consequences (only when struggling)
        const econ = narrateEconomicConsequences(gradient);
        if (econ.length > 0) {
          console.log("\n  Economic position:");
          for (const c of econ) console.log(`    - ${c}`);
        }
      }

      // Cached reflection summary
      const lastReflection = runtime.getLastReflection();
      if (lastReflection?.selfAssessment) {
        console.log(`\n  Last reflection: ${lastReflection.selfAssessment}`);
      }
      break;
    }

    case "state": {
      const state = runtime.getState();
      console.log("\nState vector:\n" + formatState(state as unknown as Record<string, unknown>));
      break;
    }

    case "audit": {
      const auditResult = await runtime.auditMemory();
      console.log(`\nMemory audit (${auditResult.nodesAudited} nodes scanned)\n`);

      if (auditResult.phantomCertainties.length > 0) {
        console.log(`Phantom certainties (${auditResult.phantomCertainties.length}):`);
        for (const p of auditResult.phantomCertainties) {
          const label =
            p.node.content.length > 70 ? p.node.content.slice(0, 70) + "..." : p.node.content;
          console.log(`  conf=${p.decayedConfidence.toFixed(2)} edges=${p.edgeCount}  ${label}`);
        }
      }

      if (auditResult.conflicts.length > 0) {
        console.log(`\nConflicts (${auditResult.conflicts.length}):`);
        for (const c of auditResult.conflicts) {
          const aLabel = c.a.content.length > 40 ? c.a.content.slice(0, 40) + "..." : c.a.content;
          const bLabel = c.b.content.length > 40 ? c.b.content.slice(0, 40) + "..." : c.b.content;
          console.log(`  "${aLabel}" vs "${bLabel}"`);
        }
      }

      if (auditResult.nearDeath.length > 0) {
        console.log(`\nNear-death (${auditResult.nearDeath.length}):`);
        for (const nd of auditResult.nearDeath) {
          const label =
            nd.node.content.length > 70 ? nd.node.content.slice(0, 70) + "..." : nd.node.content;
          console.log(`  conf=${nd.decayedConfidence.toFixed(3)}  ${label}`);
        }
      }

      if (
        auditResult.phantomCertainties.length === 0 &&
        auditResult.conflicts.length === 0 &&
        auditResult.nearDeath.length === 0
      ) {
        console.log("No integrity issues found.");
      }
      break;
    }

    case "forget": {
      if (!args) {
        console.log("Usage: /forget <nodeId>");
        break;
      }
      try {
        // Privacy-layer choke point — signs a mutable_pruning cert,
        // audits, lands DeleteRequested on the event log. Same path
        // every other surface uses for user-driven memory deletion.
        const cert = await runtime.privacy.deleteMemory(args, "user_request");
        const sig = cert.kind === "mutable_pruning" ? cert.subject_signature?.signature : null;
        console.log(
          `Deleted memory: ${args}${sig !== null && sig !== undefined ? ` (signed)` : ""}`,
        );
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`Failed to delete memory: ${sanitizeRelayText(message)}`);
      }
      break;
    }

    case "export": {
      const memories = await runtime.memory.exportAll();
      const state = runtime.getState();
      // Filter out sensitive memories (medical/financial/secret) — only None and Personal are display_allowed
      const displayAllowed = new Set<string>([SensitivityLevel.None, SensitivityLevel.Personal]);
      const totalCount = memories.nodes.length;
      const filteredNodes = memories.nodes.filter((n) => displayAllowed.has(n.sensitivity));
      const redactedCount = totalCount - filteredNodes.length;
      const exportData = { memories: { nodes: filteredNodes, edges: memories.edges }, state };
      console.log(JSON.stringify(exportData, null, 2));
      if (redactedCount > 0) {
        console.error(
          `\n(${redactedCount} sensitive ${redactedCount === 1 ? "memory" : "memories"} redacted from export)`,
        );
      }
      break;
    }

    case "clear":
      runtime.resetConversation();
      console.log("Conversation history cleared.");
      break;

    case "summarize": {
      try {
        const summary = await runtime.summarizeCurrentConversation();
        if (summary != null && summary !== "") {
          console.log(`\nSummary:\n${summary}`);
        } else {
          console.log("No conversation to summarize (need at least 2 messages).");
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`Summarization failed: ${sanitizeRelayText(message)}`);
      }
      break;
    }

    case "model": {
      // Known models with short aliases
      // Anthropic aliases resolve through the sdk picker tiers (#654) — the
      // same three models every surface's picker offers, so `/model haiku`
      // can never name an id the registry doesn't carry (#471 found
      // fabricated date-suffixed / "-latest" variants that 404).
      const MODEL_ALIASES: Record<string, string> = {
        opus: pickerModelForTier("strongest"),
        sonnet: pickerModelForTier("default"),
        haiku: pickerModelForTier("fast"),
        "gpt-5.4": "gpt-5.4",
        "gpt-5.4-mini": "gpt-5.4-mini",
        "gpt-5.4-nano": "gpt-5.4-nano",
        o3: "o3",
        qwen3: "qwen3",
        "gpt-oss": "gpt-oss",
        "llama3.2": "llama3.2", // legacy alias — still resolvable, no longer suggested
        mistral: "mistral",
      };

      // Live catalog (#475): the canonical model list lives OUTSIDE the repo
      // — fetch it from the active provider so the list shown IS the list
      // served. The static alias table demotes to name resolution + offline
      // fallback, clearly marked. Soft key read: a missing key means the
      // catalog falls back, never a hard exit.
      const envKey =
        config.provider === "openai"
          ? process.env["OPENAI_API_KEY"]
          : process.env["ANTHROPIC_API_KEY"];
      const catalog = await discoverModels({
        provider: config.provider,
        ...(envKey != null && envKey !== "" ? { apiKey: envKey } : {}),
        ...(config.provider === "local-server" ? { baseUrl: "http://127.0.0.1:11434" } : {}),
      });
      const liveIds = catalog.source === "live" ? new Set(catalog.models.map((m) => m.id)) : null;

      // Provider-aware list (#471): every row names its provider; rows the
      // ACTIVE provider can't serve render dim with the repair spelled out —
      // the affordance must not offer a switch that cannot work.
      const providerLabel = (modelId: string): string => {
        const hint = modelVendorHint(modelId);
        return hint === "local" ? "local-server" : hint;
      };
      const showModelList = (current: string) => {
        if (catalog.source === "live") {
          const col = Math.max(...catalog.models.map((m) => m.id.length)) + 2;
          for (const m of catalog.models) {
            // Tag-normalized: the runtime may hold `qwen3` while ollama
            // lists `qwen3:latest` — same model, the ● must show.
            const active = m.id === current || m.id === `${current}:latest`;
            const marker = active ? green(" ●") : "  ";
            const gap = " ".repeat(Math.max(1, col - m.id.length));
            console.log(`${marker} ${cyan(m.id)}${gap}${dim(m.displayName ?? "")}`);
          }
          console.log(dim(`\n  live from ${config.provider}`));
          // The live catalog lists only the ACTIVE provider's models — the
          // offline fallback list teaches the cross-provider path, and the
          // live branch must too (witnessed 2026-08-01: "where are the
          // others?"). Switching providers is a restart, so name the exact
          // command per provider with its default model.
          const others = (["anthropic", "openai", "google", "local-server"] as const).filter(
            (p) => p !== config.provider,
          );
          console.log(
            dim(
              `  other providers (restart to switch): ${others
                .map((p) => `--provider ${p} (${defaultModelForProvider(p)})`)
                .join(" · ")}`,
            ),
          );
          return;
        }
        const col = Math.max(...Object.keys(MODEL_ALIASES).map((k) => k.length)) + 2;
        for (const [alias, modelId] of Object.entries(MODEL_ALIASES)) {
          const active = modelId === current || alias === current;
          const servable = admitModelForProvider(config.provider, modelId).admissible;
          const marker = active ? green(" ●") : "  ";
          const gap = " ".repeat(Math.max(1, col - alias.length));
          if (servable) {
            console.log(
              `${marker} ${cyan(alias)}${gap}${dim(modelId + " · " + providerLabel(modelId))}`,
            );
          } else {
            console.log(
              dim(
                `${marker} ${alias}${gap}${modelId} · needs --provider ${providerLabel(modelId)}`,
              ),
            );
          }
        }
        console.log(
          dim(`\n  offline list — live catalog unavailable (${catalog.fallbackReason ?? "?"})`),
        );
      };

      if (!args) {
        const current = runtime.currentModel ?? "unknown";
        console.log(`\nCurrent model: ${cyan(current)}\n`);
        showModelList(current);
        console.log(dim(`\n  /model <name> to switch\n`));
        break;
      }
      const input = args.toLowerCase();
      const resolved = MODEL_ALIASES[input];
      // A live catalog admits full ids the alias table never knew about.
      // So does Motebit Cloud's own admission (#654 cold review R2): Cloud
      // has no live catalog adapter, and an id the proxy serves — alias or
      // not (a class alias, a legacy dated id) — must never be "Unknown" here.
      const isFullId =
        Object.values(MODEL_ALIASES).includes(args) ||
        (liveIds != null && liveCatalogServes(liveIds, args)) ||
        (config.provider === "proxy" && motebitCloudAdmission(args).admitted);
      if (!resolved && !isFullId) {
        console.log(`\nUnknown model: ${cyan(args)}\n`);
        showModelList(runtime.currentModel ?? "");
        console.log(dim(`\n  /model <name> to switch\n`));
        break;
      }
      const modelId = resolved ?? args;
      // Live-membership admission first (#475): the provider just told us
      // what it serves — an id outside that list cannot work, whatever the
      // offline heuristic thinks. Tag-normalized (ollama serves bare
      // family names as `:latest`).
      if (liveIds != null && !liveCatalogServes(liveIds, modelId)) {
        console.log(
          `\n  ${warn(`${modelId} is not served by ${config.provider} right now — /model lists what is`)}\n`,
        );
        break;
      }
      // Pre-flight admission (#471, intelligence-pluggability commitment #1):
      // the offline heuristic — load-bearing when the catalog fell back.
      const admission = admitModelForProvider(config.provider, modelId);
      if (!admission.admissible) {
        console.log(`\n  ${warn(admission.teach ?? "model not servable on this provider")}\n`);
        break;
      }
      runtime.setModel(modelId);
      // Capability-tier honesty (#501): a switch that crosses the tier
      // line must say so at the moment it happens — the model-visible
      // toolset just changed.
      if (runtime.moneyToolsWithheld) {
        console.log(`\n  ${dim(MONEY_TOOLS_WITHHELD_NOTICE)}`);
      }
      if (fullConfig) {
        fullConfig.default_model = modelId;
        // Persist the PAIR: a model default with no memory of its provider is
        // the #471 footgun — a later bare `motebit` launch (provider default:
        // local-server) would 404 on a hosted model id. groq/deepseek aren't
        // in the persisted-provider union; for them the model alone persists,
        // and the launch-side admission still yields politely.
        const persistable = ["anthropic", "openai", "google", "local-server", "proxy"];
        if (persistable.includes(config.provider)) {
          fullConfig.default_provider = config.provider as FullConfig["default_provider"];
        }
        saveFullConfig(fullConfig);
      }
      console.log();
      showModelList(modelId);
      console.log();
      break;
    }

    case "sync": {
      if (!getRelaySyncUrl(config, fullConfig)) {
        console.log(SYNC_OFF_LINE);
        break;
      }
      // A REPL with no identity key has no sync key ⇒ nothing to encrypt
      // with: nothing is sent. This door used to push conversations and
      // plans raw.
      if (repl != null && !repl.privateKeyBytes) {
        console.log(SYNC_PAUSED_LINE);
        break;
      }
      try {
        console.log("Syncing events...");
        const result = await runtime.sync.sync();
        // sync() never rejects: a refused push is read here, never silent
        // (#962) — and its text is the relay's, so it prints sanitized (round 6).
        const failed = syncFailureLine(runtime.sync);
        if (failed) console.error(failed);
        console.log(`  Events — pushed: ${result.pushed}, pulled: ${result.pulled}`);
        if (result.conflicts.length > 0) {
          console.log(`  Conflicts: ${result.conflicts.length}`);
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`Event sync failed: ${sanitizeRelayText(message)}`);
      }

      // Conversation sync
      if (repl?.privateKeyBytes) {
        const syncUrl = getRelaySyncUrl(config, fullConfig);
        if (syncUrl != null && syncUrl !== "") {
          try {
            console.log("Syncing conversations...");
            const convStoreAdapter = new SqliteConversationSyncStoreAdapter(
              repl.moteDb.conversationStore,
            );
            const convSyncEngine = new ConversationSyncEngine(convStoreAdapter, repl.motebitId);
            const relayCredential = await getRelayToken(config, repl, syncUrl, "sync");
            // Encrypted, from the keyed factory — the relay stores opaque
            // ciphertext. The key was checked above.
            const encKey = await deriveSyncEncryptionKey(repl.privateKeyBytes);
            const convRemote = createConversationSyncRemote({
              syncUrl,
              motebitId: repl.motebitId,
              ...(relayCredential != null ? { authToken: relayCredential } : {}),
              encKey,
            });
            if (convRemote) convSyncEngine.connectRemote(convRemote);
            const convResult = await convSyncEngine.sync();
            console.log(
              `  Conversations — pushed: ${convResult.conversations_pushed}, pulled: ${convResult.conversations_pulled}`,
            );
            console.log(
              `  Messages — pushed: ${convResult.messages_pushed}, pulled: ${convResult.messages_pulled}`,
            );
            // Plan sync
            console.log("Syncing plans...");
            const planSyncAdapter = new SqlitePlanSyncStoreAdapter(
              repl.moteDb.planStore,
              repl.motebitId,
            );
            const planSyncEngine = new PlanSyncEngine(planSyncAdapter, repl.motebitId);
            // Encrypted like the conversations above: the plan push was the
            // one door of `/sync` that sent plaintext while the key was held (#928).
            const planRemote = createPlanSyncRemote({
              syncUrl,
              motebitId: repl.motebitId,
              ...(relayCredential != null ? { authToken: relayCredential } : {}),
              encKey,
            });
            if (planRemote) planSyncEngine.connectRemote(planRemote);
            const planResult = await planSyncEngine.sync();
            console.log(
              `  Plans — pushed: ${planResult.plans_pushed}, pulled: ${planResult.plans_pulled}`,
            );
            console.log(
              `  Steps — pushed: ${planResult.steps_pushed}, pulled: ${planResult.steps_pulled}`,
            );
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            console.error(`Sync failed: ${sanitizeRelayText(message)}`);
          }
        } else {
          console.log("  Sync: skipped (no sync URL)");
        }
      }
      break;
    }

    case "connect": {
      // /connect <url> — name a relay from inside a REPL session that has none.
      // It never changes the relay of a running session and never sends an
      // operator token. Every check below runs before any request.
      const connectUrl = normalizeRelayUrl(args); // trimmed, trailing slashes stripped
      if (connectUrl === undefined) {
        console.log("Usage: /connect <relay-url>");
        console.log("  Example: /connect https://relay.motebit.com");
        break;
      }
      if (!repl?.privateKeyBytes || !repl?.deviceId) {
        console.log("Error: no signing keys available — cannot authenticate with relay.");
        break;
      }

      // The relay this session's runtime is bound to (startup wiring, or an
      // earlier /connect). A differently spelled URL counts as different.
      const bound = runtime.getDelegationRelay();
      const sameRelay = bound !== null && normalizeRelayUrl(bound.url) === connectUrl;
      if (sameRelay) {
        console.log(
          `This session is already on ${sanitizeRelayText(bound.url)}. Nothing was sent and nothing changed.`,
        );
        break;
      }
      if (bound !== null) {
        const from = sanitizeRelayText(bound.url);
        const to = sanitizeRelayText(connectUrl);
        console.log(
          `This session is on ${from}. /connect cannot change relay while the session is running; nothing was sent to ${to}.`,
        );
        console.log(
          "Another relay is not yet safe for paid delegation or with an operator token: this install's relay key pin and credentials are not kept per relay.",
        );
        console.log("A session keeps the relay it started with or first connected to.");
        break;
      }
      // Refused on a token being SET, bound to a relay or not.
      const operatorToken = operatorTokenIsSet(ALL_OPERATOR_TOKEN_SOURCES, config);
      if (operatorToken !== undefined) {
        console.log(
          `${operatorToken.sentence} /connect does not send an operator token to a relay named inside a session; nothing was sent to ${sanitizeRelayText(connectUrl)}.`,
        );
        console.log(
          "/connect is available in a session started with no relay and no operator token.",
        );
        break;
      }

      console.log(dim(`Connecting to ${connectUrl}...`));

      // 1. Register device with relay (bootstrap)
      try {
        const devicePublicKey = fullConfig?.device_public_key;
        if (devicePublicKey == null || devicePublicKey === "") {
          console.log("Error: no device public key in config — cannot register with relay.");
          break;
        }
        const resp = await fetch(`${connectUrl}/api/v1/agents/bootstrap`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          // Signed by the key it introduces (#875 — the relay refuses it unsigned).
          body: await signedBootstrapBody({
            motebitId: repl.motebitId,
            deviceId: repl.deviceId,
            publicKeyHex: devicePublicKey,
            privateKey: repl.privateKeyBytes,
          }),
        });
        if (!resp.ok && resp.status !== 409) {
          const body = await resp.text();
          console.log(`  Registration failed: ${resp.status} ${sanitizeRelayText(body)}`);
          break;
        }
        console.log(success("  Registered with relay."));
      } catch (err: unknown) {
        console.log(
          `  Cannot reach relay: ${sanitizeRelayText(err instanceof Error ? err.message : String(err))}`,
        );
        break;
      }

      // 2. Bind the delegation relay (the chat tools, as before — /connect
      // never bound the tap path)
      const pk = repl.privateKeyBytes;
      const did = repl.deviceId;
      const mid = repl.motebitId;
      runtime.bindRelay({
        syncUrl: connectUrl,
        authToken: async (audience = "task:submit") => {
          return (await mintAudienceToken({ mid, did, aud: audience }, pk)).token;
        },
        ...(config.routingStrategy !== undefined
          ? { routingStrategy: config.routingStrategy }
          : {}),
        tools: true,
        invokeCapability: false,
      });
      // The session is now on this relay: a standing grant's revocation
      // status is checked against it from the next turn on. Added to the
      // session's set, which only grows. The relay the saved config names
      // right now (another process may have saved one since startup) is added
      // as well — step 4 is about to overwrite it.
      repl.sessionRelay?.add(fullConfig?.sync_url);
      repl.sessionRelay?.add(savedRelayUrl());
      repl.sessionRelay?.add(connectUrl);
      console.log(success("  Interactive delegation enabled."));

      // 3. Discover agents
      try {
        const headers = await makeRelayHeaders(config, repl, connectUrl);
        const resp = await fetch(`${connectUrl}/api/v1/agents/discover`, { headers });
        if (resp.ok) {
          const data = (await resp.json()) as {
            agents: Array<{ motebit_id: string; capabilities: string[] }>;
          };
          const others = data.agents.filter(
            (a) => a.motebit_id !== repl.motebitId && a.capabilities.length > 0,
          );
          for (const agent of others) {
            await runtime.registerServiceListing({
              motebit_id: agent.motebit_id,
              capabilities: agent.capabilities,
              pricing: [],
              sla: { max_latency_ms: 30_000, availability_guarantee: 0.99 },
              description: agent.capabilities.join(", "),
            });
          }
          console.log(
            success(`  Discovered ${others.length} agent${others.length === 1 ? "" : "s"}.`),
          );
        }
      } catch {
        console.log("  Agent discovery skipped (relay may not support it).");
      }

      // 4. Save to config for next launch
      if (fullConfig) {
        fullConfig.sync_url = connectUrl;
        saveFullConfig(fullConfig);
        console.log("  Saved relay URL to config.");
      }

      console.log(green(`  Connected to ${connectUrl}`));
      break;
    }

    case "serve": {
      // /serve [port] — start MCP HTTP server on the running runtime
      const port = args ? parseInt(args, 10) : 3100;
      if (isNaN(port)) {
        console.log("Usage: /serve [port]  (default: 3100)");
        break;
      }
      if (!repl?.privateKeyBytes || !repl?.deviceId) {
        console.log("Error: no signing keys — cannot serve without identity.");
        break;
      }

      const pk = repl.privateKeyBytes;
      const did = repl.deviceId;
      const mid = repl.motebitId;
      const pubHex = fullConfig?.device_public_key;

      // Build MCP server deps from the existing runtime using wireServerDeps
      const serveDeps = wireServerDeps(runtime, {
        motebitId: mid,
        publicKeyHex: pubHex,
      });

      // Security: exclude local-only tools from network exposure — the
      // filesystem, shell, memory and transcript tools act for the owner
      // (each declares `localOnly`). McpServerAdapter refuses them too.
      const origListTools = serveDeps.listTools.bind(serveDeps);
      serveDeps.listTools = async () => (await origListTools()).filter(isServedTool);
      const origFilterTools = serveDeps.filterTools.bind(serveDeps);
      serveDeps.filterTools = (tools) => origFilterTools(tools.filter(isServedTool));

      // Wire handleAgentTask so the server can execute full agentic tasks
      serveDeps.handleAgentTask = async function* (prompt, options) {
        const task = {
          task_id: crypto.randomUUID(),
          motebit_id: mid,
          prompt,
          submitted_at: Date.now(),
          submitted_by: "mcp_client",
          status: "running" as const,
        };
        if (options?.relayTaskId) {
          (task as Record<string, unknown>).relay_task_id = options.relayTaskId;
        }
        for await (const chunk of runtime.handleAgentTask(
          task as Parameters<typeof runtime.handleAgentTask>[0],
          pk,
          did,
        )) {
          yield chunk;
        }
      };

      try {
        const serverConfig: McpServerAdapterConfig = {
          name: `motebit-${mid.slice(0, 8)}`,
          transport: "http",
          port,
        };
        const mcpServer = new McpServerAdapter(serverConfig, serveDeps);
        await mcpServer.start();
        isServing = true;

        const exposedTools = await serveDeps.listTools();
        console.log(success(`  MCP server running on http://localhost:${port}`));
        console.log(dim(`  ${exposedTools.length} tools exposed. Accepting incoming delegations.`));

        // Register with relay if connected
        const syncUrl = getRelaySyncUrl(config, fullConfig);
        if (syncUrl && pubHex) {
          try {
            const headers = await makeRelayHeaders(config, repl, syncUrl, { json: true });
            // Try to extract guardian key from identity file for org trust baseline
            let guardianPubKey: string | undefined;
            let guardianAttest: string | undefined;
            try {
              const { parse } = await import("@motebit/identity-file");
              const fs = await import("node:fs");
              const idPath = config.identity ?? "motebit.md";
              const content = fs.readFileSync(idPath, "utf-8");
              const guardian = parse(content).frontmatter.guardian;
              guardianPubKey = guardian?.public_key;
              guardianAttest = guardian?.attestation;
            } catch {
              // Identity file unavailable — no guardian key, acceptable
            }
            const serveRegBody: Record<string, unknown> = {
              motebit_id: mid,
              endpoint_url: `http://localhost:${port}`,
              public_key: pubHex,
              capabilities: exposedTools.map((t) => t.name),
            };
            if (guardianPubKey) {
              serveRegBody.guardian_public_key = guardianPubKey;
              if (guardianAttest) {
                serveRegBody.guardian_attestation = guardianAttest;
              }
            }
            await fetch(`${syncUrl}/api/v1/agents/register`, {
              method: "POST",
              headers,
              body: JSON.stringify(serveRegBody),
            });
            console.log(success("  Registered as service agent on relay."));
          } catch {
            console.log("  Relay registration skipped (relay unreachable).");
          }
        }
      } catch (err: unknown) {
        console.log(
          `  Error starting server: ${sanitizeRelayText(err instanceof Error ? err.message : String(err))}`,
        );
      }
      break;
    }

    case "tools": {
      const tools = runtime.getToolRegistry().list();
      if (tools.length === 0) {
        console.log("No tools registered.");
      } else {
        // Short human descriptions for built-in tools
        const shortDesc: Record<string, string> = {
          read_file: "Read a local file",
          web_search: "Search the web",
          read_url: "Fetch content from a URL",
          recall_memories: "Search memory graph",
          list_events: "Query recent activity",
          create_sub_goal: "Create a child sub-goal",
          complete_goal: "Mark goal as completed",
          report_progress: "Log a progress observation",
          delegate_to_agent: "Delegate a task to a remote agent",
        };
        const networkCount = tools.filter(isServedTool).length;
        const label = isServing
          ? `\nRegistered tools (${tools.length}, ${networkCount} network-exposed):\n`
          : `\nRegistered tools (${tools.length}):\n`;
        console.log(label);
        const col = Math.max(...tools.map((t) => t.name.length)) + 2;
        for (const tool of tools) {
          const local = !isServedTool(tool);
          const marker = isServing
            ? local
              ? dim("\u25CB [local]   ")
              : green("\u25CF [network] ")
            : "  ";
          const gap = " ".repeat(Math.max(1, col - tool.name.length));
          const desc = shortDesc[tool.name] ?? tool.description.split(".")[0] ?? tool.description;
          console.log(`${marker}${cyan(tool.name)}${gap}${dim(desc)}`);
        }
      }
      break;
    }

    case "conversations": {
      const convList = runtime.listConversations(20);
      if (convList.length === 0) {
        console.log("No conversations found.");
      } else {
        console.log(`\nConversations (${convList.length}):\n`);
        for (const c of convList) {
          const id = c.conversationId.slice(0, 8);
          const ago = formatTimeAgo(Date.now() - c.lastActiveAt);
          const title = c.title ?? "(untitled)";
          console.log(
            `  ${id}  ${ago.padEnd(10)} ${String(c.messageCount).padEnd(4)} msgs  ${title}`,
          );
        }
        console.log("\nLoad a conversation: /conversation <id>");
      }
      break;
    }

    case "conversation": {
      if (args == null || args === "") {
        const convId = runtime.getConversationId();
        if (convId != null && convId !== "") {
          console.log(`Active conversation: ${convId.slice(0, 8)}...`);
        } else {
          console.log("No active conversation. Use /conversations to list past ones.");
        }
        break;
      }
      const convList = runtime.listConversations(100);
      const match = convList.find(
        (c) => c.conversationId === args || c.conversationId.startsWith(args),
      );
      if (!match) {
        console.log(`No conversation found matching "${args}".`);
        break;
      }
      runtime.loadConversation(match.conversationId);
      const history = runtime.getConversationHistory();
      console.log(
        `Loaded conversation ${match.conversationId.slice(0, 8)} (${history.length} messages)`,
      );
      break;
    }

    case "operator":
      console.log(`Operator mode: ${config.operator ? "enabled" : "disabled"}`);
      if (!config.operator) {
        console.log("  Start with --operator to enable write/exec tools");
      }
      break;

    case "goals": {
      if (!repl) {
        console.log("Goals not available in this context.");
        break;
      }
      const goals = repl.moteDb.goalStore.list(repl.motebitId);
      if (goals.length === 0) {
        console.log("No goals scheduled. Use /goal add to create one.");
        break;
      }
      console.log(`\nGoals (${goals.length}):\n`);
      for (const g of goals) {
        const id = g.goal_id.slice(0, 8);
        const interval = formatMs(g.interval_ms);
        const statusIcon =
          g.status === "active"
            ? "+"
            : g.status === "paused"
              ? "~"
              : g.status === "completed"
                ? "*"
                : "!";
        const mode = g.mode === "once" ? " (once)" : "";
        const outcomes = repl.moteDb.goalOutcomeStore.listForGoal(g.goal_id, 1);
        const lastOutcome =
          outcomes.length > 0
            ? ` — last: ${outcomes[0]!.status}${outcomes[0]!.summary != null && outcomes[0]!.summary !== "" ? ` "${outcomes[0]!.summary.slice(0, 30)}"` : ""}`
            : "";
        console.log(
          `  [${statusIcon}] ${id}  "${g.prompt.slice(0, 45)}" every ${interval}${mode}${lastOutcome}`,
        );
      }
      console.log(`\n  + active  ~ paused  * completed  ! failed`);
      break;
    }

    case "goal": {
      if (!repl) {
        console.log("Goals not available in this context.");
        break;
      }
      const { sub: goalSub, rest: goalArgs } = parseSub(args);

      if (goalSub === "add") {
        // Parse: /goal add "prompt" --every 30m [--once]
        const promptMatch =
          goalArgs.match(/^["'](.+?)["']\s*(.*)$/) ?? goalArgs.match(/^(\S+)\s*(.*)$/);
        if (!promptMatch) {
          console.log('Usage: /goal add "check emails" --every 30m [--once]');
          break;
        }
        const prompt = promptMatch[1]!;
        const rest = promptMatch[2] ?? "";
        const everyMatch = rest.match(/--every\s+(\S+)/);
        if (!everyMatch) {
          console.log(
            'Error: --every <interval> is required. E.g. /goal add "check emails" --every 30m',
          );
          break;
        }
        let intervalMs: number;
        try {
          intervalMs = parseInterval(everyMatch[1]!);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          console.log(`Error: ${sanitizeRelayText(msg)}`);
          break;
        }
        const once = rest.includes("--once");
        let wallClockMs: number | null = null;
        const wallClockMatch = rest.match(/--wall-clock\s+(\S+)/);
        if (wallClockMatch) {
          try {
            wallClockMs = parseInterval(wallClockMatch[1]!);
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            console.log(`Error parsing --wall-clock: ${sanitizeRelayText(msg)}`);
            break;
          }
        }
        const projectMatch = rest.match(/--project\s+(\S+)/);
        const projectId = projectMatch ? projectMatch[1]! : null;
        const goalId = crypto.randomUUID();
        repl.moteDb.goalStore.add({
          goal_id: goalId,
          motebit_id: repl.motebitId,
          prompt,
          interval_ms: intervalMs,
          last_run_at: null,
          enabled: true,
          created_at: Date.now(),
          mode: once ? "once" : "recurring",
          status: "active",
          parent_goal_id: null,
          max_retries: 3,
          consecutive_failures: 0,
          wall_clock_ms: wallClockMs,
          project_id: projectId,
          // Written at the session's tier; a scheduled run sends at no
          // lower tier (runtime goal-run.ts).
          sensitivity: runtime.goalCreationSensitivity(),
        });
        const modeLabel = once ? " (one-shot)" : "";
        const wallClockLabel = wallClockMs != null ? ` (wall-clock: ${wallClockMatch![1]})` : "";
        const projectLabel = projectId != null ? ` [project: ${projectId}]` : "";
        console.log(
          `Goal added: ${goalId.slice(0, 8)} — "${prompt}" every ${everyMatch[1]}${modeLabel}${wallClockLabel}${projectLabel}`,
        );
      } else if (goalSub === "remove") {
        if (!goalArgs) {
          console.log("Usage: /goal remove <goal_id>");
          break;
        }
        const goals = repl.moteDb.goalStore.list(repl.motebitId);
        const match = goals.find((g) => g.goal_id === goalArgs || g.goal_id.startsWith(goalArgs));
        if (!match) {
          console.log(`No goal found matching "${goalArgs}".`);
          break;
        }
        repl.moteDb.goalStore.remove(match.goal_id);
        console.log(`Goal removed: ${match.goal_id.slice(0, 8)}`);
      } else if (goalSub === "pause") {
        if (!goalArgs) {
          console.log("Usage: /goal pause <goal_id>");
          break;
        }
        const goals = repl.moteDb.goalStore.list(repl.motebitId);
        const match = goals.find((g) => g.goal_id === goalArgs || g.goal_id.startsWith(goalArgs));
        if (!match) {
          console.log(`No goal found matching "${goalArgs}".`);
          break;
        }
        repl.moteDb.goalStore.setEnabled(match.goal_id, false);
        console.log(`Goal paused: ${match.goal_id.slice(0, 8)}`);
      } else if (goalSub === "resume") {
        if (!goalArgs) {
          console.log("Usage: /goal resume <goal_id>");
          break;
        }
        const goals = repl.moteDb.goalStore.list(repl.motebitId);
        const match = goals.find((g) => g.goal_id === goalArgs || g.goal_id.startsWith(goalArgs));
        if (!match) {
          console.log(`No goal found matching "${goalArgs}".`);
          break;
        }
        repl.moteDb.goalStore.setEnabled(match.goal_id, true);
        console.log(`Goal resumed: ${match.goal_id.slice(0, 8)}`);
      } else if (goalSub === "outcomes") {
        if (!goalArgs) {
          console.log("Usage: /goal outcomes <goal_id>");
          break;
        }
        const goals = repl.moteDb.goalStore.list(repl.motebitId);
        const match = goals.find((g) => g.goal_id === goalArgs || g.goal_id.startsWith(goalArgs));
        if (!match) {
          console.log(`No goal found matching "${goalArgs}".`);
          break;
        }
        const outcomes = repl.moteDb.goalOutcomeStore.listForGoal(match.goal_id, 10);
        if (outcomes.length === 0) {
          console.log(`No outcomes for goal ${match.goal_id.slice(0, 8)}.`);
          break;
        }
        console.log(`\nOutcomes for ${match.goal_id.slice(0, 8)} (${outcomes.length}):\n`);
        for (const o of outcomes) {
          const ago = formatTimeAgo(Date.now() - o.ran_at);
          const detail =
            o.error_message != null && o.error_message !== ""
              ? `[error: ${o.error_message.slice(0, 40)}]`
              : o.summary != null && o.summary !== ""
                ? `"${o.summary.slice(0, 50)}"`
                : "—";
          console.log(
            `  ${ago.padEnd(10)} ${o.status.padEnd(11)} tools:${o.tool_calls_made} mem:${o.memories_formed}  ${detail}`,
          );
        }
      } else {
        console.log("Usage: /goal [add|remove|pause|resume|outcomes] — or /goals to list");
      }
      break;
    }

    case "approvals": {
      if (!repl) {
        console.log("Approvals not available in this context.");
        break;
      }
      const items = repl.moteDb.approvalStore.listAll(repl.motebitId);
      const pending = items.filter((a) => a.status === "pending");
      if (pending.length === 0) {
        console.log("No pending approvals.");
        if (items.length > 0) {
          console.log(`(${items.length} total — use 'motebit approvals list' for full history)`);
        }
        break;
      }
      console.log(`\nPending approvals (${pending.length}):\n`);
      for (const a of pending) {
        const id = a.approval_id.slice(0, 8);
        const ago = formatTimeAgo(Date.now() - a.created_at);
        const goalId = a.goal_id.slice(0, 8);
        console.log(`  ${id}  ${a.tool_name.padEnd(20)} goal:${goalId}  ${ago}`);
        if (a.args_preview) {
          console.log(`         args: ${a.args_preview.slice(0, 60)}`);
        }
      }
      console.log(`\nApprove/deny via: motebit approvals approve/deny <id>`);
      break;
    }

    case "reflect": {
      try {
        console.log("Reflecting...");
        const reflection: ReflectionResult = await runtime.reflect();

        if (reflection.insights.length > 0) {
          console.log("\nInsights:");
          for (const insight of reflection.insights) {
            console.log(`  - ${insight}`);
          }
        }

        if (reflection.planAdjustments.length > 0) {
          console.log("\nAdjustments:");
          for (const adj of reflection.planAdjustments) {
            console.log(`  - ${adj}`);
          }
        }

        if (reflection.patterns.length > 0) {
          console.log("\nRecurring patterns:");
          for (const pattern of reflection.patterns) {
            console.log(`  - ${pattern}`);
          }
        }

        if (reflection.selfAssessment) {
          console.log(`\nSelf-assessment: ${reflection.selfAssessment}`);
        }

        const storedCount = reflection.insights.length + reflection.patterns.length;
        if (storedCount > 0) {
          console.log(`\n  [${storedCount} item(s) stored as memories]`);
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`Reflection failed: ${sanitizeRelayText(message)}`);
      }
      break;
    }

    case "mcp": {
      if (!fullConfig) {
        console.log("MCP config not available.");
        break;
      }
      const { sub: subCmd, rest: serverName } = parseSub(args);

      if (subCmd == null || subCmd === "" || subCmd === "list") {
        const servers = fullConfig.mcp_servers ?? [];
        const trusted = fullConfig.mcp_trusted_servers ?? [];
        if (servers.length === 0) {
          console.log("No MCP servers configured.");
        } else {
          console.log(`\nMCP servers (${servers.length}):\n`);
          const nameCol = Math.max(...servers.map((s) => s.name.length)) + 2;
          for (const s of servers) {
            const isTrusted = trusted.includes(s.name);
            const transport = s.transport ?? "stdio";
            const adapter = repl?.mcpAdapters.find((a) => a.serverName === s.name);
            const connected = adapter?.isConnected ? "connected" : "disconnected";
            const motebitStatus = adapter?.isMotebit
              ? adapter.verifiedIdentity?.verified
                ? " motebit:verified"
                : " motebit:unverified"
              : "";
            const nameGap = " ".repeat(Math.max(1, nameCol - s.name.length));
            const trustLabel = isTrusted
              ? green("trusted".padEnd(12))
              : dim("untrusted".padEnd(12));
            const connLabel = connected === "connected" ? green(connected) : dim(connected);
            console.log(
              `  ${cyan(s.name)}${nameGap}${dim(transport.padEnd(8))}${trustLabel} ${connLabel}${dim(motebitStatus)}`,
            );
          }
        }
      } else if (subCmd === "add") {
        if (!repl) {
          console.log("REPL context not available.");
          break;
        }
        // Parse: /mcp add <name> <url> [--motebit]
        const addArgs = serverName.split(/\s+/);
        const motebitFlag = addArgs.includes("--motebit");
        const filtered = addArgs.filter((a) => a !== "--motebit");
        const addName = filtered[0];
        const addUrl = filtered[1];
        if (!addName || !addUrl) {
          console.log("Usage: /mcp add <name> <url> [--motebit]");
          break;
        }
        const existing = (fullConfig.mcp_servers ?? []).find((s) => s.name === addName);
        if (existing) {
          console.log(`Server "${addName}" already configured. Use /mcp remove first.`);
          break;
        }
        const serverCfg: McpServerConfig = {
          name: addName,
          transport: "http",
          url: addUrl,
          ...(motebitFlag ? { motebit: true } : {}),
          ...(motebitFlag && repl.privateKeyBytes && repl.deviceId
            ? {
                callerMotebitId: repl.motebitId,
                callerDeviceId: repl.deviceId,
                callerPrivateKey: repl.privateKeyBytes,
              }
            : {}),
          // First-connect pins manifest hash; fail-closed on subsequent mismatches
          serverVerifier: new ManifestPinningVerifier(),
        };
        const adapter = new McpClientAdapter(serverCfg);
        try {
          await adapter.connect();
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          const hint = /ECONNREFUSED/.test(message)
            ? "Is the server running? Check the URL and port."
            : /ENOTFOUND|EAI_AGAIN/.test(message)
              ? "DNS resolution failed. Check the hostname."
              : /ETIMEDOUT|timeout/i.test(message)
                ? "Connection timed out. The server may be unreachable."
                : /identity|signature|verification|public.?key/i.test(message)
                  ? "The server's identity could not be verified. Use --motebit only with trusted servers."
                  : /manifest|hash|tool/i.test(message)
                    ? "Manifest validation failed."
                    : "Check the URL and ensure the server accepts MCP connections.";
          console.log(`Failed to connect to "${addName}": ${sanitizeRelayText(message)}`);
          console.log(`  ${hint}`);
          break;
        }
        // Register tools -- cleanup adapter on failure
        try {
          const tmpRegistry = new InMemoryToolRegistry();
          adapter.registerInto(tmpRegistry);
          runtime.registerExternalTools(`mcp:${addName}`, tmpRegistry);
          if (adapter.isMotebit) {
            runtime.registerMotebitToolServer(
              adapter.serverName,
              adapter.getTools().map((t) => t.name),
            );
          }
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          try {
            await adapter.disconnect();
          } catch {
            /* best effort */
          }
          console.log(`Tool registration failed for "${addName}": ${sanitizeRelayText(message)}`);
          break;
        }
        // Track adapter
        repl.mcpAdapters.push(adapter);
        // Persist to config (without transient fields like callerPrivateKey)
        const persistCfg: McpServerConfig = {
          name: addName,
          transport: "http",
          url: addUrl,
          ...(motebitFlag ? { motebit: true } : {}),
        };
        // Persist verifier-applied manifest pin
        if (adapter.serverConfig.toolManifestHash) {
          persistCfg.toolManifestHash = adapter.serverConfig.toolManifestHash;
        }
        if (adapter.serverConfig.pinnedToolNames) {
          persistCfg.pinnedToolNames = adapter.serverConfig.pinnedToolNames;
        }
        if (adapter.verifiedIdentity?.verified && adapter.serverConfig.motebitPublicKey) {
          persistCfg.motebitPublicKey = adapter.serverConfig.motebitPublicKey;
        }
        fullConfig.mcp_servers = [...(fullConfig.mcp_servers ?? []), persistCfg];
        saveFullConfig(fullConfig);
        // Output
        const toolCount = adapter.getTools().length;
        const verifiedStr = adapter.verifiedIdentity?.verified
          ? ` (motebit: ${adapter.verifiedIdentity.motebit_id?.slice(0, 12)}... verified)`
          : "";
        console.log(`Added "${addName}" — ${toolCount} tool(s)${verifiedStr}`);
      } else if (subCmd === "remove") {
        if (!repl) {
          console.log("REPL context not available.");
          break;
        }
        const removeName = serverName;
        if (!removeName) {
          console.log("Usage: /mcp remove <name>");
          break;
        }
        // Disconnect the server's one adapter and unregister its tools (#943:
        // the REPL owns the only connection, so this takes it out of service).
        await disconnectMcpServer(runtime, repl.mcpAdapters, removeName);
        // Remove from config
        fullConfig.mcp_servers = (fullConfig.mcp_servers ?? []).filter(
          (s) => s.name !== removeName,
        );
        fullConfig.mcp_trusted_servers = (fullConfig.mcp_trusted_servers ?? []).filter(
          (n) => n !== removeName,
        );
        saveFullConfig(fullConfig);
        console.log(`Removed "${removeName}".`);
      } else if (subCmd === "trust") {
        if (!serverName) {
          console.log("Usage: /mcp trust <server-name>");
          break;
        }
        const trusted = fullConfig.mcp_trusted_servers ?? [];
        if (!trusted.includes(serverName)) {
          fullConfig.mcp_trusted_servers = [...trusted, serverName];
          saveFullConfig(fullConfig);
        }
        console.log(`Marked "${serverName}" as trusted. Restart to apply.`);
      } else if (subCmd === "untrust") {
        if (!serverName) {
          console.log("Usage: /mcp untrust <server-name>");
          break;
        }
        const trusted = fullConfig.mcp_trusted_servers ?? [];
        fullConfig.mcp_trusted_servers = trusted.filter((n) => n !== serverName);
        saveFullConfig(fullConfig);
        console.log(`Marked "${serverName}" as untrusted. Restart to apply.`);
      } else {
        console.log(
          "Usage: /mcp [list|add <name> <url>|remove <name>|trust <name>|untrust <name>]",
        );
      }
      break;
    }

    case "discover": {
      const discoverArg = args.trim();

      // Domain-based discovery: argument contains a dot -> DNS/well-known lookup
      if (discoverArg && discoverArg.includes(".")) {
        try {
          const { discoverMotebit } = await import("@motebit/mcp-client");
          const result = await discoverMotebit(discoverArg);
          if (result.identityVerified) {
            console.log(`\nFound motebit at ${result.domain}:`);
            if (result.motebitId) console.log(`  ID: ${result.motebitId}`);
            if (result.motebitType) console.log(`  Type: ${result.motebitType}`);
            if (result.serviceName) console.log(`  Name: ${result.serviceName}`);
            if (result.endpointUrl) console.log(`  Endpoint: ${result.endpointUrl}`);
            console.log(`  Identity: verified \u2713`);
            console.log(`\nUse /mcp add ${result.domain} to connect.`);
          } else {
            console.log(`No motebit found at ${discoverArg}: ${result.error ?? "unknown error"}`);
          }
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          console.log(`Discovery error: ${sanitizeRelayText(message)}`);
        }
        break;
      }

      // Relay-based discovery: no argument or capability filter
      const syncUrl = getRelaySyncUrl(config, fullConfig);
      if (!syncUrl) {
        console.log(SYNC_OFF_LINE);
        break;
      }
      try {
        const capParam = discoverArg || undefined;
        const queryStr = capParam ? `?capability=${encodeURIComponent(capParam)}` : "";
        const headers = await makeRelayHeaders(config, repl, syncUrl);
        const discoverResult = await relayFetch<unknown>(
          syncUrl,
          `/api/v1/agents/discover${queryStr}`,
          { headers },
        );
        if (!discoverResult.ok) {
          console.log(`Discovery failed (${discoverResult.status}): ${discoverResult.text}`);
          break;
        }
        const discovered = readDiscoveredAgents(discoverResult.data);
        if (!discovered.ok) {
          console.log(unexpectedRelayResponse("discover", discovered.problem));
          break;
        }
        if (discovered.value.skipped > 0) console.log(skippedRowsLine(discovered.value.skipped));
        const data = { agents: discovered.value.agents };
        if (data.agents.length === 0) {
          console.log(
            capParam ? `No agents found with capability "${capParam}".` : "No agents registered.",
          );
        } else {
          console.log(`\nDiscovered agents (${data.agents.length}):\n`);
          for (const agent of data.agents) {
            const caps =
              agent.capabilities.length > 0
                ? sanitizeRelayText(agent.capabilities.slice(0, 5).join(", "))
                : "none";
            const endpoint = sanitizeRelayText(agent.endpoint_url ?? "—");
            console.log(
              `  ${cyan(sanitizeRelayText(agent.motebit_id).slice(0, 12).padEnd(14))} ${endpoint.padEnd(30)} ${dim("[" + caps + "]")}`,
            );
          }
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(`Discovery error: ${sanitizeRelayText(message)}`);
      }
      break;
    }

    case "agents": {
      const records = await runtime.listTrustedAgents();
      if (!args || args === "") {
        // /agents — list all
        if (records.length === 0) {
          console.log("No known agents. Interact with an MCP agent to see trust records.");
          break;
        }
        console.log(`\nKnown agents (${records.length}):\n`);
        for (const r of records) {
          const rep = computeReputationScore(r);
          const successful = r.successful_tasks ?? 0;
          const failed = r.failed_tasks ?? 0;
          const totalTasks = successful + failed;
          const taskStr = totalTasks > 0 ? `tasks:${successful}/${totalTasks}` : "tasks:0";
          const ago = formatTimeAgo(Date.now() - r.last_seen_at);
          const levelFn =
            r.trust_level === AgentTrustLevel.Trusted
              ? green
              : r.trust_level === AgentTrustLevel.Verified
                ? yellow
                : r.trust_level === AgentTrustLevel.Blocked
                  ? red
                  : dim;
          console.log(
            `  ${cyan(r.remote_motebit_id.slice(0, 12))}  ${levelFn(r.trust_level.padEnd(13))} ${dim(`rep:${rep.toFixed(2)}`)}  ${dim(taskStr.padEnd(12))} ${dim(`interactions:${r.interaction_count}`)}  ${dim(`last seen ${ago}`)}`,
          );
        }
      } else {
        const { sub: agentSub, rest: agentArgs } = parseSub(args);

        if (agentSub === "info") {
          if (!agentArgs) {
            console.log("Usage: /agents info <id>");
            break;
          }
          const match = records.find(
            (r) => r.remote_motebit_id === agentArgs || r.remote_motebit_id.startsWith(agentArgs),
          );
          if (!match) {
            console.log(`No agent found matching "${agentArgs}".`);
            break;
          }
          const rep = computeReputationScore(match);
          const successful = match.successful_tasks ?? 0;
          const failed = match.failed_tasks ?? 0;
          console.log(`\nAgent: ${match.remote_motebit_id}`);
          console.log(`  Trust level:      ${match.trust_level}`);
          console.log(`  Reputation:       ${rep.toFixed(4)}`);
          console.log(`  Interactions:     ${match.interaction_count}`);
          console.log(`  Tasks succeeded:  ${successful}`);
          console.log(`  Tasks failed:     ${failed}`);
          console.log(`  First seen:       ${new Date(match.first_seen_at).toISOString()}`);
          console.log(`  Last seen:        ${new Date(match.last_seen_at).toISOString()}`);
          if (match.public_key) {
            console.log(`  Public key:       ${match.public_key.slice(0, 16)}...`);
          }
          if (match.notes) {
            console.log(`  Notes:            ${match.notes}`);
          }
        } else if (agentSub === "trust") {
          const trustParts = agentArgs.split(/\s+/);
          const trustId = trustParts[0];
          const trustLevel = trustParts[1];
          if (!trustId || !trustLevel) {
            console.log("Usage: /agents trust <id> <first_contact|verified|trusted|blocked>");
            break;
          }
          const validLevels = Object.values(AgentTrustLevel);
          if (!validLevels.includes(trustLevel as AgentTrustLevel)) {
            console.log(`Invalid trust level. Valid: ${validLevels.join(", ")}`);
            break;
          }
          const match = records.find(
            (r) => r.remote_motebit_id === trustId || r.remote_motebit_id.startsWith(trustId),
          );
          if (!match) {
            console.log(`No agent found matching "${trustId}".`);
            break;
          }
          await runtime.setAgentTrustLevel(match.remote_motebit_id, trustLevel as AgentTrustLevel);
          console.log(
            `Trust level for ${match.remote_motebit_id.slice(0, 12)} set to: ${trustLevel}`,
          );
        } else if (agentSub === "block") {
          if (!agentArgs) {
            console.log("Usage: /agents block <id>");
            break;
          }
          const match = records.find(
            (r) => r.remote_motebit_id === agentArgs || r.remote_motebit_id.startsWith(agentArgs),
          );
          if (!match) {
            console.log(`No agent found matching "${agentArgs}".`);
            break;
          }
          await runtime.setAgentTrustLevel(match.remote_motebit_id, AgentTrustLevel.Blocked);
          console.log(`Agent ${match.remote_motebit_id.slice(0, 12)} blocked.`);
        } else {
          // Treat as /agents info <id> for convenience
          const match = records.find(
            (r) => r.remote_motebit_id === agentSub || r.remote_motebit_id.startsWith(agentSub),
          );
          if (match) {
            const rep = computeReputationScore(match);
            const successful = match.successful_tasks ?? 0;
            const failed = match.failed_tasks ?? 0;
            console.log(`\nAgent: ${match.remote_motebit_id}`);
            console.log(`  Trust level:      ${match.trust_level}`);
            console.log(`  Reputation:       ${rep.toFixed(4)}`);
            console.log(`  Interactions:     ${match.interaction_count}`);
            console.log(`  Tasks succeeded:  ${successful}`);
            console.log(`  Tasks failed:     ${failed}`);
            console.log(`  First seen:       ${new Date(match.first_seen_at).toISOString()}`);
            console.log(`  Last seen:        ${new Date(match.last_seen_at).toISOString()}`);
          } else {
            console.log("Usage: /agents [info <id>|trust <id> <level>|block <id>]");
          }
        }
      }
      break;
    }

    case "delegate": {
      if (!repl) {
        console.log("Delegate not available in this context.");
        break;
      }
      // Parse: /delegate <motebit-id-or-prefix> <prompt>
      const delegateSpaceIdx = args.indexOf(" ");
      if (delegateSpaceIdx === -1 || !args.trim()) {
        console.log("Usage: /delegate <motebit-id-or-prefix> <prompt>");
        break;
      }
      const rawTargetId = args.slice(0, delegateSpaceIdx).trim();
      const delegatePrompt = args.slice(delegateSpaceIdx + 1).trim();
      if (!rawTargetId || !delegatePrompt) {
        console.log("Usage: /delegate <motebit-id-or-prefix> <prompt>");
        break;
      }

      const syncUrl = getRelaySyncUrl(config, fullConfig);
      if (!syncUrl) {
        console.log(SYNC_OFF_LINE);
        break;
      }

      // Resolve prefix to full motebit ID if needed (UUID is 36 chars)
      let targetMotebitId = rawTargetId;
      // The target's discovery row, kept so a P2P remedy can name its capability.
      let targetListing: DiscoveredListing | undefined;
      const UUID_LENGTH = 36;
      if (rawTargetId.length < UUID_LENGTH) {
        try {
          const discoverHeaders = await makeRelayHeaders(config, repl, syncUrl);
          const discoverResult = await relayFetch<unknown>(syncUrl, `/api/v1/agents/discover`, {
            headers: discoverHeaders,
          });
          if (!discoverResult.ok) {
            console.log(
              `Failed to resolve agent prefix (${discoverResult.status}): ${discoverResult.text}`,
            );
            break;
          }
          const discovered = readDiscoveredAgents(discoverResult.data);
          if (!discovered.ok) {
            console.log(unexpectedRelayResponse("discover", discovered.problem));
            break;
          }
          if (discovered.value.skipped > 0) {
            console.log(skippedRowsLine(discovered.value.skipped));
          }
          const matchedAgent = discovered.value.agents.find((a) =>
            a.motebit_id.startsWith(rawTargetId),
          );
          if (!matchedAgent) {
            console.log(
              `No agent found matching prefix "${rawTargetId}". Use /discover to list agents.`,
            );
            break;
          }
          targetMotebitId = matchedAgent.motebit_id;
          targetListing = matchedAgent;
          console.log(
            `Resolved: ${rawTargetId} → ${sanitizeRelayText(targetMotebitId).slice(0, 12)}...`,
          );
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          console.log(`Agent resolution failed: ${sanitizeRelayText(message)}`);
          break;
        }
      }

      // Typed relay transport: mints the correct audience per leg
      // (task:submit for the POST, task:query for the poll — the relay
      // rejects cross-audience replay) and carries the Idempotency-Key
      // the relay requires on submission.
      const relayClient = makeRelayClient(config, syncUrl, repl);

      // Submit the task
      let taskId: string;
      try {
        console.log(`Delegating to ${targetMotebitId.slice(0, 12)}...`);
        const submitResult = await relayClient.submitTask(
          targetMotebitId,
          {
            prompt: delegatePrompt,
            submitted_by: repl.motebitId,
            // Named as well as addressed, as `motebit delegate` does: an
            // explicit `target_agent` equal to the path agent pins the task to
            // that agent whatever token carries it — executed by it or by no
            // one, never re-routed (#923 PR 0; services/relay rule 33). For
            // `/delegate <own id>` that keeps the task on this motebit.
            target_agent: targetMotebitId,
          },
          { idempotencyKey: crypto.randomUUID() },
        );
        taskId = submitResult.task_id;
        console.log(`Task submitted: ${taskId.slice(0, 12)}...`);
      } catch (err: unknown) {
        if (err instanceof RelayClientError && err.kind === "http" && err.status === 402) {
          // The shared 402 reading — never the raw body. `/delegate` parses no
          // flags, so a P2P remedy names the full shell command — with the
          // target's capability, read from discovery (a GET, never a retry).
          const worker = targetMotebitId === repl.motebitId ? "self" : "other";
          const p2p = isP2pRefusal(err.body ?? "", worker);
          if (p2p && targetListing == null) {
            targetListing = await lookupListing(config, repl, syncUrl, targetMotebitId);
          }
          const remedy = describeDelegateSubmit402(
            err.body ?? "",
            {
              repl: {
                prompt: delegatePrompt,
                target: targetMotebitId,
                capabilities: listingCapabilities(targetListing),
              },
            },
            worker,
          );
          for (const line of remedy) console.log(line);
        } else if (err instanceof RelayClientError && err.kind === "http") {
          console.log(
            `Task submission failed (${err.status}): ${sanitizeRelayText(err.body ?? "")}`,
          );
        } else {
          const message = err instanceof Error ? err.message : String(err);
          console.log(`Task submission error: ${sanitizeRelayText(message)}`);
        }
        break;
      }

      // Poll for result (max 60s, 2s intervals)
      const POLL_INTERVAL_MS = 2000;
      const MAX_POLLS = 30;
      let receipt: ExecutionReceipt | null = null;
      let agentId: string | undefined;

      for (let poll = 0; poll < MAX_POLLS; poll++) {
        await new Promise<void>((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
        try {
          const pollData = await relayClient.getTask(targetMotebitId, taskId);
          if (pollData.receipt != null) {
            receipt = pollData.receipt;
            agentId = receipt.motebit_id;
            break;
          }
          // Still pending/running
          if (poll === 0) process.stdout.write("Waiting");
          else process.stdout.write(".");
        } catch {
          // Not ready yet or network hiccup — keep polling
        }
      }
      if (receipt === null) {
        console.log("\nTask timed out after 60s. The agent may still be running.");
        break;
      }
      console.log(); // newline after dots

      // Verify the receipt signature if we have the agent's public key
      let receiptVerified = false;
      const agentRecords = await runtime.listTrustedAgents();
      const agentRecord = agentRecords.find((r) => r.remote_motebit_id === targetMotebitId);
      if (agentRecord?.public_key) {
        try {
          const pubKeyBytes = hexToBytes(agentRecord.public_key);
          receiptVerified = await verifyExecutionReceipt(receipt, pubKeyBytes);
        } catch {
          receiptVerified = false;
        }
      }

      // Bump trust on verified receipt
      const prevLevel = agentRecord?.trust_level ?? AgentTrustLevel.FirstContact;
      let newLevel = prevLevel;
      try {
        await runtime.bumpTrustFromReceipt(receipt, receiptVerified);
        const updatedRecords = await runtime.listTrustedAgents();
        const updated = updatedRecords.find((r) => r.remote_motebit_id === targetMotebitId);
        newLevel = updated?.trust_level ?? prevLevel;
      } catch {
        // Best effort — trust bump is non-critical
      }

      // Display result
      const statusIcon = receipt.status === "completed" ? "\u2713" : "\u2717";
      console.log(
        `${statusIcon} Task ${receipt.status} by ${(agentId ?? targetMotebitId).slice(0, 12)}...`,
      );
      if (receipt.result) {
        console.log(`Result: ${receipt.result}`);
      }
      console.log(`Receipt: ${receiptVerified ? "verified" : "unverified"} (Ed25519)`);
      if (prevLevel !== newLevel) {
        console.log(`Trust: ${prevLevel} \u2192 ${newLevel}`);
      } else {
        console.log(`Trust: ${prevLevel}`);
      }
      break;
    }

    case "propose": {
      if (!repl) {
        console.log("Propose not available in this context.");
        break;
      }

      // Parse: /propose <id1,id2,...> <goal text>
      const proposeSpaceIdx = args.indexOf(" ");
      if (proposeSpaceIdx === -1 || !args.trim()) {
        console.log('Usage: /propose <motebit-id,...> "<goal>"');
        break;
      }
      const rawParticipantIds = args.slice(0, proposeSpaceIdx).trim();
      const proposalGoal = args.slice(proposeSpaceIdx + 1).trim();
      if (!rawParticipantIds || !proposalGoal) {
        console.log('Usage: /propose <motebit-id,...> "<goal>"');
        break;
      }

      const participantIds = rawParticipantIds
        .split(",")
        .map((id) => id.trim())
        .filter((id) => id.length > 0);
      if (participantIds.length === 0) {
        console.log("Error: no participant IDs provided.");
        break;
      }

      const proposeSyncUrl = getRelaySyncUrl(config, fullConfig);
      if (!proposeSyncUrl) {
        console.log(SYNC_OFF_LINE);
        break;
      }

      const proposeHeaders = await makeRelayHeaders(config, repl, proposeSyncUrl, {
        aud: "proposal",
        json: true,
      });

      // Simple decomposition: distribute goal steps round-robin across participants.
      // Each participant gets a step: research, implementation, verification, etc.
      const stepTemplates = [
        {
          description: "Research and plan approach",
          prompt: `Research the best approach for: ${proposalGoal}`,
        },
        {
          description: "Implement core functionality",
          prompt: `Implement the core functionality for: ${proposalGoal}`,
        },
        {
          description: "Verify and integrate results",
          prompt: `Verify and integrate all results for: ${proposalGoal}`,
        },
      ];

      // Generate as many steps as participants (one step per participant, min 2 steps)
      const numSteps = Math.max(participantIds.length, 2);
      const steps = Array.from({ length: numSteps }, (_, i) => {
        const template = stepTemplates[i % stepTemplates.length] ?? stepTemplates[0]!;
        const assignedId = participantIds[i % participantIds.length]!;
        return {
          description: template.description,
          prompt: template.prompt,
          assigned_motebit_id: assignedId,
          ordinal: i,
        };
      });

      // Build participants list with assigned step ordinals
      const participantsPayload = participantIds.map((id) => ({
        motebit_id: id,
        assigned_steps: steps.filter((s) => s.assigned_motebit_id === id).map((s) => s.ordinal),
      }));

      const proposalId = crypto.randomUUID();
      const planId = crypto.randomUUID();
      const expiresAt = Date.now() + 60 * 60 * 1000; // 1 hour

      try {
        const proposeResult = await relayFetch<unknown>(proposeSyncUrl, `/api/v1/proposals`, {
          method: "POST",
          headers: proposeHeaders,
          body: {
            proposal_id: proposalId,
            plan_id: planId,
            initiator_motebit_id: repl.motebitId,
            participants: participantsPayload,
            plan_snapshot: { goal: proposalGoal, steps },
            expires_at: expiresAt,
          },
        });
        if (!proposeResult.ok) {
          console.log(
            `Proposal submission failed (${proposeResult.status}): ${proposeResult.text}`,
          );
          break;
        }
        const ack = readProposeAck(proposeResult.data);
        if (!ack.ok) {
          console.log(unexpectedRelayResponse("propose", ack.problem));
          break;
        }
        const ackId = sanitizeRelayText(ack.value.proposal_id);
        console.log(
          `Proposal ${ackId.slice(0, 12)}... sent to ${participantIds.length} agent(s). Waiting for responses...`,
        );
        console.log(`  Goal: ${proposalGoal}`);
        console.log(
          `  Steps: ${steps.length} (distributed across ${participantIds.length} participants)`,
        );
        console.log(`  Expires: ${new Date(expiresAt).toISOString()}`);
        console.log(`  Use /proposal ${ackId.slice(0, 8)} to check status.`);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(`Proposal error: ${sanitizeRelayText(message)}`);
      }
      break;
    }

    case "proposals": {
      if (!repl) {
        console.log("Proposals not available in this context.");
        break;
      }

      const proposalsSyncUrl = getRelaySyncUrl(config, fullConfig);
      if (!proposalsSyncUrl) {
        console.log(SYNC_OFF_LINE);
        break;
      }

      const proposalsHeaders = await makeRelayHeaders(config, repl, proposalsSyncUrl, {
        aud: "proposal",
      });

      try {
        const listResult = await relayFetch<unknown>(proposalsSyncUrl, `/api/v1/proposals`, {
          headers: proposalsHeaders,
        });
        if (!listResult.ok) {
          console.log(`Failed to fetch proposals (${listResult.status}): ${listResult.text}`);
          break;
        }
        const list = readProposalList(listResult.data);
        if (!list.ok) {
          console.log(unexpectedRelayResponse("proposals", list.problem));
          break;
        }
        const proposals = list.value;

        if (proposals.length === 0) {
          console.log("No active proposals.");
          break;
        }

        console.log(`\nProposals (${proposals.length}):\n`);
        console.log(
          `${"ID".padEnd(12)}  ${"STATUS".padEnd(10)}  ${"ROLE".padEnd(10)}  ${"CREATED".padEnd(24)}`,
        );
        console.log("-".repeat(62));
        for (const p of proposals) {
          const idPrefix = sanitizeRelayText(p.proposal_id).slice(0, 10);
          const role = p.initiator_motebit_id === repl.motebitId ? "initiator" : "participant";
          const created = isoOrDash(p.created_at).slice(0, 19).replace("T", " ");
          console.log(
            `${idPrefix}..  ${sanitizeRelayText(p.status).padEnd(10)}  ${role.padEnd(10)}  ${created}`,
          );
        }
        console.log("\nUse /proposal <id> to view details or respond.");
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(`Proposals error: ${sanitizeRelayText(message)}`);
      }
      break;
    }

    case "proposal": {
      if (!repl) {
        console.log("Proposal not available in this context.");
        break;
      }

      const proposalArgParts = args.trim().split(/\s+/);
      const proposalId = proposalArgParts[0];
      const proposalAction = proposalArgParts[1]; // accept | reject | counter | undefined

      if (!proposalId) {
        console.log("Usage: /proposal <id> [accept|reject|counter]");
        break;
      }

      const proposalSyncUrl = getRelaySyncUrl(config, fullConfig);
      if (!proposalSyncUrl) {
        console.log(SYNC_OFF_LINE);
        break;
      }

      const proposalHeaders = await makeRelayHeaders(config, repl, proposalSyncUrl, {
        aud: "proposal",
        json: true,
      });

      // First, fetch the proposal details. Every relay answer is checked
      // before it is read (#1298): a missing field is a printed refusal,
      // never a TypeError that ends the REPL.
      let proposalData: ProposalDetail | null = null;
      let proposalShapeProblem: string | null = null;

      try {
        const detailResult = await relayFetch<unknown>(
          proposalSyncUrl,
          `/api/v1/proposals/${encodeURIComponent(proposalId)}`,
          { headers: proposalHeaders },
        );
        if (detailResult.ok) {
          const detail = readProposalDetail(detailResult.data);
          if (detail.ok) proposalData = detail.value;
          else proposalShapeProblem = detail.problem;
        } else if (detailResult.status === 404) {
          // Try prefix match by listing proposals
          const listResult = await relayFetch<unknown>(proposalSyncUrl, `/api/v1/proposals`, {
            headers: proposalHeaders,
          });
          if (listResult.ok) {
            const list = readProposalList(listResult.data);
            if (!list.ok) proposalShapeProblem = list.problem;
            const match = list.ok
              ? list.value.find((p) => p.proposal_id.startsWith(proposalId))
              : undefined;
            if (match) {
              const fullResult = await relayFetch<unknown>(
                proposalSyncUrl,
                `/api/v1/proposals/${encodeURIComponent(match.proposal_id)}`,
                { headers: proposalHeaders },
              );
              if (fullResult.ok) {
                const detail = readProposalDetail(fullResult.data);
                if (detail.ok) proposalData = detail.value;
                else proposalShapeProblem = detail.problem;
              }
            }
          }
          if (!proposalData && proposalShapeProblem == null) {
            console.log(`Proposal not found: ${proposalId}`);
            break;
          }
        } else {
          console.log(`Failed to fetch proposal (${detailResult.status}): ${detailResult.text}`);
          break;
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(`Proposal fetch error: ${sanitizeRelayText(message)}`);
        break;
      }

      if (proposalShapeProblem != null) {
        console.log(unexpectedRelayResponse("proposal", proposalShapeProblem));
        break;
      }
      if (proposalData == null) break;
      const proposal: ProposalDetail = proposalData;

      // No action — display details
      if (!proposalAction) {
        const isInitiator = proposal.initiator_motebit_id === repl.motebitId;
        console.log(`\nProposal: ${sanitizeRelayText(proposal.proposal_id).slice(0, 12)}...`);
        console.log(`  Status:    ${sanitizeRelayText(proposal.status)}`);
        console.log(`  Role:      ${isInitiator ? "initiator" : "participant"}`);
        console.log(
          `  Initiator: ${sanitizeRelayText(proposal.initiator_motebit_id).slice(0, 12)}...`,
        );
        console.log(`  Created:   ${isoOrDash(proposal.created_at)}`);
        console.log(`  Expires:   ${isoOrDash(proposal.expires_at)}`);

        const snapshot = proposal.plan_snapshot;
        if (
          typeof snapshot === "object" &&
          snapshot !== null &&
          "goal" in snapshot &&
          typeof snapshot.goal === "string" &&
          snapshot.goal !== ""
        ) {
          console.log(`  Goal:      ${sanitizeRelayText(snapshot.goal)}`);
        }

        if (proposal.participants.length > 0) {
          console.log(`\n  Participants (${proposal.participants.length}):`);
          for (const p of proposal.participants) {
            const steps = p.assigned_steps.join(", ") || "none";
            const response = sanitizeRelayText(p.response ?? "pending");
            console.log(
              `    ${sanitizeRelayText(p.motebit_id).slice(0, 12)}...  steps=[${steps}]  response=${response}`,
            );
          }
        }

        const myParticipant = proposal.participants.find((p) => p.motebit_id === repl.motebitId);
        if (myParticipant && !myParticipant.response && proposal.status === "pending") {
          console.log("\n  You have not responded. Use:");
          console.log(`    /proposal ${proposalId} accept`);
          console.log(`    /proposal ${proposalId} reject`);
          console.log(`    /proposal ${proposalId} counter`);
        }
        break;
      }

      // Respond to proposal
      const validActions = ["accept", "reject", "counter"] as const;
      type ValidAction = (typeof validActions)[number];
      if (!validActions.includes(proposalAction as ValidAction)) {
        console.log("Action must be: accept, reject, or counter");
        break;
      }

      const responseMap: Record<ValidAction, string> = {
        accept: "accept",
        reject: "reject",
        counter: "counter",
      };

      const responseBody: {
        responder_motebit_id: string;
        response: string;
        counter_steps?: Array<{ ordinal: number; reason: string; description?: string }>;
      } = {
        responder_motebit_id: repl.motebitId,
        response: responseMap[proposalAction as ValidAction],
      };

      if (proposalAction === "counter") {
        // Simple counter: suggest all steps be assigned to caller
        responseBody.counter_steps = [
          {
            ordinal: 0,
            reason: "Prefer to handle all steps locally",
            description: "Revised step assignment",
          },
        ];
        console.log("Sending counter-proposal (all steps assigned to you)...");
      }

      try {
        const respondResult = await relayFetch<unknown>(
          proposalSyncUrl,
          `/api/v1/proposals/${encodeURIComponent(proposal.proposal_id)}/respond`,
          { method: "POST", headers: proposalHeaders, body: responseBody },
        );
        if (!respondResult.ok) {
          console.log(`Response failed (${respondResult.status}): ${respondResult.text}`);
          break;
        }
        const respond = readProposalRespondAck(respondResult.data);
        if (!respond.ok) {
          console.log(unexpectedRelayResponse("proposal respond", respond.problem));
          break;
        }
        const respondData = respond.value;
        console.log(
          `Responded: ${proposalAction}. Proposal status: ${sanitizeRelayText(respondData.status)}`,
        );
        if (respondData.all_responded) {
          console.log("All participants have responded.");
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(`Response error: ${sanitizeRelayText(message)}`);
      }
      break;
    }

    case "id": {
      const idLines = renderIdentityCard(fullConfig ?? {});
      if (idLines == null) {
        console.log("No identity on this machine. Run `motebit init` or `motebit restore`.");
        break;
      }
      for (const line of idLines) console.log(line);
      break;
    }

    case "wallet": {
      // The REPL already unlocked the identity key at startup — the wallet
      // read reuses it, no re-prompt (the key stays owned by the REPL; the
      // rail copies, we never erase here).
      if (!repl?.privateKeyBytes) {
        console.log("Wallet needs the unlocked identity key — run `motebit wallet` in a shell.");
        break;
      }
      try {
        const rail = createSolanaWalletRail({
          rpcUrl: config.solanaRpcUrl ?? DEFAULT_SOLANA_RPC_URL,
          identitySeed: repl.privateKeyBytes,
        });
        console.log();
        console.log(`  chain        solana`);
        console.log(`  asset        USDC`);
        console.log(`  address      ${rail.address}`);
        try {
          const microUsdc = await rail.getBalance();
          console.log(`  balance      ${fromMicro(Number(microUsdc)).toFixed(2)} USDC`);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          console.log(`  balance      (unavailable: ${sanitizeRelayText(msg)})`);
        }
        console.log();
        for (const line of WALLET_GUIDANCE_LINES) console.log(dim(line));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.log(`Wallet error: ${sanitizeRelayText(msg)}`);
      }
      break;
    }

    case "ledger": {
      const goalId = args.trim();
      if (goalId === "") {
        console.log("Usage: /ledger <goal-id>");
        break;
      }
      const ledgerSyncUrl = getRelaySyncUrl(config, fullConfig);
      if (!ledgerSyncUrl) {
        console.log(SYNC_OFF_LINE);
        break;
      }
      if (!repl) {
        console.log("Ledger requires an active REPL session.");
        break;
      }
      try {
        const ledgerToken = await getRelayToken(config, repl, ledgerSyncUrl);
        const ledgerRes = await fetch(
          `${ledgerSyncUrl.replace(/\/$/, "")}/agent/${repl.motebitId}/ledger/${goalId}`,
          ledgerToken ? { headers: { Authorization: `Bearer ${ledgerToken}` } } : {},
        );
        if (!ledgerRes.ok) {
          console.log(`Ledger error: relay returned ${ledgerRes.status}`);
          break;
        }
        const manifest = (await ledgerRes.json()) as unknown;
        for (const line of renderLedgerSummary(manifest)) console.log(line);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.log(`Ledger error: ${sanitizeRelayText(msg)}`);
      }
      break;
    }

    case "balance": {
      const balSyncUrl = getRelaySyncUrl(config, fullConfig);
      if (!balSyncUrl) {
        console.log(SYNC_OFF_LINE);
        break;
      }
      if (!repl) {
        console.log("Balance requires an active REPL session.");
        break;
      }
      try {
        const balClient = makeRelayClient(config, balSyncUrl, repl);
        const balData = await balClient.getBalance(repl.motebitId);
        console.log(`\nBalance: $${balData.balance.toFixed(2)} ${balData.currency}`);
        const recentTx = balData.transactions.slice(0, 5);
        if (recentTx.length > 0) {
          console.log("Recent:");
          for (const tx of recentTx) {
            const sign = tx.amount >= 0 ? "+" : "";
            const ago = formatTimeAgo(Date.now() - new Date(tx.created_at).getTime());
            console.log(
              `  ${sign}$${Math.abs(tx.amount).toFixed(2)}  ${tx.type.padEnd(20)} ${ago}`,
            );
          }
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(`Balance error: ${sanitizeRelayText(message)}`);
      }
      break;
    }

    case "withdraw": {
      const wdSyncUrl = getRelaySyncUrl(config, fullConfig);
      if (!wdSyncUrl) {
        console.log(SYNC_OFF_LINE);
        break;
      }
      if (!repl) {
        console.log("Withdraw requires an active REPL session.");
        break;
      }
      const wdParts = args.split(/\s+/);
      const wdAmountStr = wdParts[0];
      if (!wdAmountStr) {
        console.log("Usage: /withdraw <amount> [destination]");
        break;
      }
      const wdAmount = parseFloat(wdAmountStr);
      if (isNaN(wdAmount) || wdAmount <= 0) {
        console.log("Error: amount must be a positive number.");
        break;
      }
      const wdDest = wdParts[1] ?? undefined;
      try {
        const wdClient = makeRelayClient(config, wdSyncUrl, repl);
        const wdResult = await wdClient.withdraw(
          repl.motebitId,
          { amount: wdAmount, ...(wdDest ? { destination: wdDest } : {}) },
          { idempotencyKey: crypto.randomUUID() },
        );
        const w = wdResult.withdrawal;
        console.log(`Withdrawal of $${wdAmount.toFixed(2)} ${w.status}.`);
        console.log(`  ID: ${w.withdrawal_id.slice(0, 12)}...`);
        if (w.payout_reference != null && w.payout_reference !== "") {
          console.log(`  Payout: ${w.payout_reference}`);
        }
      } catch (err: unknown) {
        if (err instanceof RelayClientError && err.kind === "http") {
          console.log(
            err.status === 402
              ? "Insufficient balance."
              : `Withdrawal failed (${err.status}): ${err.body ?? ""}`,
          );
        } else {
          const message = err instanceof Error ? err.message : String(err);
          console.log(`Withdrawal error: ${sanitizeRelayText(message)}`);
        }
      }
      break;
    }

    case "deposits": {
      const depSyncUrl = getRelaySyncUrl(config, fullConfig);
      if (!depSyncUrl) {
        console.log(SYNC_OFF_LINE);
        break;
      }
      if (!repl) {
        console.log("Deposits requires an active REPL session.");
        break;
      }
      try {
        // The balance route verifies `account:balance`; the helper's
        // `admin:query` default was refused without a master token (#827).
        const depHeaders = await makeRelayHeaders(config, repl, depSyncUrl, {
          aud: "account:balance",
        });
        const depResult = await relayFetch<unknown>(
          depSyncUrl,
          `/api/v1/agents/${repl.motebitId}/balance`,
          { headers: depHeaders },
        );
        if (!depResult.ok) {
          console.log(`Deposits request failed (${depResult.status}): ${depResult.text}`);
          break;
        }
        const depRead = readDeposits(depResult.data);
        if (!depRead.ok) {
          console.log(unexpectedRelayResponse("deposits", depRead.problem));
          break;
        }
        const deposits = depRead.value;
        if (deposits.length === 0) {
          console.log("No deposit transactions found.");
          break;
        }
        console.log(`\nDeposits (${deposits.length}):\n`);
        for (const tx of deposits) {
          const ago = formatTimeAgo(Date.now() - new Date(tx.created_at).getTime());
          const ref = tx.reference ? `  ref=${sanitizeRelayText(tx.reference)}` : "";
          const desc = tx.description ? `  ${sanitizeRelayText(tx.description)}` : "";
          console.log(`  +$${Math.abs(tx.amount).toFixed(2)}  ${ago}${ref}${desc}`);
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.log(`Deposits error: ${sanitizeRelayText(message)}`);
      }
      break;
    }

    case "curious": {
      const targets = runtime.getCuriosityTargets();
      if (targets.length === 0) {
        console.log("No curiosity targets — all memories are healthy or too far gone.");
        break;
      }
      const MS_PER_DAY = 86_400_000;
      console.log(`\nCuriosity targets (${targets.length}):\n`);
      for (const t of targets) {
        const ageDays = Math.round((Date.now() - t.node.created_at) / MS_PER_DAY);
        const halfDays = Math.round(t.node.half_life / MS_PER_DAY);
        console.log(
          `  ${t.node.node_id.slice(0, 8)}  score=${t.curiosityScore.toFixed(3)}  conf=${t.node.confidence.toFixed(2)}\u2192${t.decayedConfidence.toFixed(2)}  loss=${t.confidenceLoss.toFixed(2)}  stale=${t.staleness.toFixed(1)}x  age=${ageDays}d  half=${halfDays}d`,
        );
        console.log(`             ${t.node.content}`);
      }
      console.log("\nThese memories are fading. Confirm or update them to reinforce.");
      break;
    }

    case "invoke": {
      // Deterministic capability affordance — routes through
      // `runtime.invokeCapability`, NOT the AI loop. This is the
      // doctrine enforced by `scripts/check-affordance-routing.ts`.
      await handleInvokeCommand(args, { runtime, voice: repl?.voice });
      break;
    }

    case "receipt": {
      // Re-render an archived receipt, verified offline against the
      // embedded public keys. Read-only; no relay, no AI loop.
      await handleReceiptCommand(args, {});
      break;
    }

    case "voice": {
      const sub = args.trim().toLowerCase();
      if (!repl?.voice) {
        console.log(
          warn(
            "Voice is unavailable — no TTS providers wired. Set ELEVENLABS_API_KEY or OPENAI_API_KEY.",
          ),
        );
        break;
      }
      if (sub === "on" || sub === "enable") {
        repl.voice.enable();
        console.log(green("Voice enabled."));
      } else if (sub === "off" || sub === "disable") {
        repl.voice.disable();
        console.log(dim("Voice disabled."));
      } else if (sub === "" || sub === "status") {
        console.log(repl.voice.enabled ? green("voice: on") : dim("voice: off"));
      } else {
        console.log(warn("Usage: /voice [on|off|status]"));
      }
      break;
    }

    case "say": {
      if (!repl?.voice) {
        console.log(
          warn(
            "Voice is unavailable — no TTS providers wired. Set ELEVENLABS_API_KEY or OPENAI_API_KEY.",
          ),
        );
        break;
      }
      if (!args.trim()) {
        console.log(warn("Usage: /say <text>"));
        break;
      }
      // Explicit opt-in for this utterance — bypass the enabled flag.
      const result = await repl.voice.speak(args);
      if (!result.spoke && result.error) {
        console.log(red(`  [voice: ${result.error}]`));
      }
      break;
    }

    case "skills": {
      const registry = new SkillRegistry(
        new NodeFsSkillStorageAdapter({ root: join(CONFIG_DIR, "skills") }),
      );
      const records = await registry.list();
      if (records.length === 0) {
        console.log();
        console.log(dim("  No skills installed."));
        console.log(`  ${dim("Install:")} ${command("motebit skills install <directory>")}`);
        console.log();
        break;
      }
      console.log();
      for (const r of records) {
        const badge = renderProvenanceBadge(r);
        const enabledTag = r.index.enabled ? "" : dim(" [disabled]");
        const sensitivity = r.manifest.motebit.sensitivity ?? "none"; // write-tier-gate: exempt skill manifest display
        const sensTag = sensitivity === "none" ? "" : dim(` [${sensitivity}]`);
        console.log(
          `  ${cyan(r.manifest.name)} ${dim(`v${r.manifest.version}`)} ${badge}${sensTag}${enabledTag}`,
        );
        console.log(`    ${dim(r.manifest.description)}`);
      }
      console.log();
      break;
    }

    case "skill": {
      const name = args.trim();
      if (!name) {
        console.log(warn("Usage: /skill <name>"));
        break;
      }
      const registry = new SkillRegistry(
        new NodeFsSkillStorageAdapter({ root: join(CONFIG_DIR, "skills") }),
      );
      const record = await registry.get(name);
      if (!record) {
        console.log(red(`  Skill not installed: ${name}`));
        break;
      }
      const badge = renderProvenanceBadge(record);
      console.log();
      console.log(`  ${cyan(record.manifest.name)} ${dim(`v${record.manifest.version}`)} ${badge}`);
      console.log(`    ${dim(record.manifest.description)}`);
      console.log(`    ${dim("sensitivity:")} ${record.manifest.motebit.sensitivity ?? "none"}`);
      if (record.manifest.platforms && record.manifest.platforms.length > 0) {
        console.log(`    ${dim("platforms:")} ${record.manifest.platforms.join(", ")}`);
      }
      console.log(`    ${dim("installed:")} ${record.index.installed_at}`);
      console.log(`    ${dim("enabled:")} ${record.index.enabled ? "yes" : "no"}`);
      console.log(
        `    ${dim("trusted:")} ${record.index.trusted ? "yes (operator-attested)" : "no"}`,
      );
      console.log();
      break;
    }

    case "sensitivity": {
      // Session-sensitivity tier control. The runtime's gate
      // (`assertSensitivityPermitsAiCall` / `assertSensitivityPermitsOutboundTool`)
      // fail-closes external AI + outbound tool calls when the tier is
      // medical/financial/secret AND the configured provider is not
      // sovereign. Without this affordance the gate is unreachable from
      // any user action — the v1+v2 plumbing landed but session_sensitivity
      // stayed pinned at "none". This command is the user-facing entry point.
      const arg = args.trim().toLowerCase();
      if (arg === "" || arg === "status") {
        console.log(`session sensitivity: ${cyan(runtime.getSessionSensitivity())}`);
        break;
      }
      const VALID: ReadonlyArray<SensitivityLevel> = [
        SensitivityLevel.None,
        SensitivityLevel.Personal,
        SensitivityLevel.Medical,
        SensitivityLevel.Financial,
        SensitivityLevel.Secret,
      ];
      // SensitivityLevel is a string-valued enum; comparing the
      // user's lowercase input against the enum value is structurally
      // safe — but eslint's no-unsafe-enum-comparison flags the
      // direct comparison. Cast to string on both sides so the check
      // is on the string-value axis, which is the actual contract
      // (enum members carry the same string values as wire format).
      const argStr = arg;
      const match = VALID.find((v) => (v as string) === argStr);
      if (match == null) {
        console.log(
          warn(
            `Usage: /sensitivity [<level>] — level ∈ {${VALID.join(", ")}} (current: ${runtime.getSessionSensitivity()})`,
          ),
        );
        break;
      }
      runtime.setSessionSensitivity(match);
      const elevated =
        match === SensitivityLevel.Medical ||
        match === SensitivityLevel.Financial ||
        match === SensitivityLevel.Secret;
      if (elevated) {
        console.log(
          green(`session elevated to ${match}`) +
            dim(
              " — outbound tools and external AI will fail-close until you run a sovereign (on-device) provider.",
            ),
        );
      } else {
        console.log(green(`session sensitivity: ${match}`));
      }
      break;
    }

    case "trust": {
      // Delegates to the shared cmdTrust dispatcher — the canonical
      // 5-dimension trust-accumulation summary (memories +
      // conversations + signed receipts + signed deletions +
      // federation peers). Same projection web/desktop/mobile use;
      // CLI gets the same content rendered via tryRunSharedCommand's
      // calm formatter.
      await trySharedCommand(runtime, cmd, args, config, fullConfig, repl);
      break;
    }

    case "runs": {
      // Delegates to the shared `cmdRuns` dispatcher — the same return
      // view the phone gets over a signed envelope, rendered here from
      // this machine's own ledger. One command, one shape, whichever
      // surface a person happens to be holding.
      await trySharedCommand(runtime, cmd, args, config, fullConfig, repl);
      break;
    }

    case "result": {
      // Delegates to the shared `cmdResult` — the free, read-only fetch of a
      // delegated task's result by id, and the list of paid results never
      // retrieved (#874). Deterministic: no model in the path, never
      // submits, never pays.
      await trySharedCommand(runtime, cmd, args, config, fullConfig, repl);
      break;
    }

    case "welcome": {
      // Delegates to the shared cmdWelcome dispatcher — the
      // onboarding tour naming the three thesis pillars. Same
      // content fires on every chat surface so the first-encounter
      // experience is coherent regardless of how the user reached
      // motebit.
      await trySharedCommand(runtime, cmd, args, config, fullConfig, repl);
      break;
    }

    default: {
      // Try the shared command layer before giving up
      const handled = await trySharedCommand(runtime, cmd, args, config, fullConfig, repl);
      if (!handled) {
        console.log(
          `Unknown command: ${command("/" + cmd)}. Type ${command("/help")} for available commands.`,
        );
      }
    }
  }
}
