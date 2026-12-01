// --- CLI argument parsing, help, version, banner ---

import { parseArgs } from "node:util";
import {
  defaultModelForProvider as sdkDefaultModelForProvider,
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_DEEPSEEK_MODEL,
  DEFAULT_GOOGLE_MODEL,
  DEFAULT_GROQ_MODEL,
  DEFAULT_LOCAL_SERVER_MODEL,
  DEFAULT_OPENAI_MODEL,
  PROVIDER_VERIFICATION,
} from "@motebit/sdk";
import { VERSION } from "./config.js";
import { bold, dim, cyan, green, command } from "./colors.js";
import { PUBLIC_RELAY_URL } from "./sync-opt-in.js";

/**
 * CLI provider flag union. Flat shape mapped onto the three-mode architecture:
 *   motebit-cloud → "proxy"
 *   byok          → "anthropic" | "openai" | "google"
 *   on-device     → "local-server"  (Ollama, LM Studio, llama.cpp, etc.)
 *
 * The pre-1.0 alias `--provider ollama` was removed at 2.0.0; it is refused
 * at parse time with a repair naming `--provider local-server`.
 */
export type CliProvider =
  "anthropic" | "openai" | "google" | "groq" | "deepseek" | "local-server" | "proxy";

export interface CliConfig {
  provider: CliProvider;
  model: string;
  /** True when the model came from an explicit `--model` flag. An implicit
   * model must FOLLOW any later provider change (`defaultModelForProvider`)
   * — an explicit one is the user's word and never silently swapped. */
  modelExplicit: boolean;
  dbPath: string | undefined;
  noStream: boolean;
  syncUrl: string | undefined;
  /**
   * The URL given by `--sync-url` itself, as typed. `--sync` (the public
   * relay shorthand) sets `syncUrl` but never this: `motebit relay bind-token`
   * binds only to a URL the command shows.
   */
  syncUrlFlag?: string | undefined;
  syncToken: string | undefined;
  operator: boolean;
  autoApprove: boolean;
  allowedPaths: string[];
  output: string | undefined;
  identity: string | undefined;
  every: string | undefined;
  once: boolean;
  wallClock: string | undefined;
  project: string | undefined;
  reason: string | undefined;
  /** `motebit runs ack`: explicit acceptance that the goal's next run may repeat effects. */
  allowFreshRun: boolean;
  /** Send the command to the running runtime over the relay, signed, instead of acting locally. */
  remote: boolean;
  destination: string | undefined;
  capability: string | undefined;
  /** `grant create` minting flags + the chat `--grant` presentation id. */
  scope: string | undefined;
  subject: string | undefined;
  lifetimeUsd: string | undefined;
  windowUsd: string | undefined;
  windowHours: string | undefined;
  days: string | undefined;
  cadenceHours: string | undefined;
  grant: string | undefined;
  /**
   * `repo-task delegate` scope flags (spec/repo-change-v1.md §3.1). `paths`
   * are the exact strings given, one per `--path`, never split or trimmed.
   */
  repo?: string;
  baseRef?: string;
  objectFormat?: string;
  paths?: string[];
  maxFiles?: string;
  task?: string;
  taskFile?: string;
  delegateIdentity?: string;
  hours?: string;
  notBefore?: string;
  /**
   * `repo-task run`: the agent identity A's config directory (never the
   * default ~/.motebit) and the delegation directory `delegate` wrote. The
   * worktree is `--repo` (default cwd).
   */
  agent?: string;
  delegation?: string;
  /** `repo-task run --author "Name <email>"`: the git author and committer of both commits. */
  author?: string;
  target: string | undefined;
  budget: string | undefined;
  price: string | undefined;
  plan: boolean;
  sovereign: boolean;
  /**
   * Paid P2P cold-start opt-in (`--pay-new-agents`). When set, a paid
   * delegation to a worker with NO trust history may settle directly
   * peer-to-peer from the sovereign wallet (the Arc-3 acknowledgment);
   * default off → such a delegation degrades to relay-mode. Forwarded as
   * `acknowledgeNoHistoryRisk` into the runtime's relay binding (`bindRelay`,
   * both the chat tools and taps) — the CLI-native equivalent of the web/desktop/
   * mobile "Pay new agents directly" toggle. See
   * docs/doctrine/off-ramp-as-user-action.md § Arc 3.
   */
  payNewAgents: boolean;
  serveTransport: string | undefined;
  servePort: string | undefined;
  tools: string | undefined;
  selfTest: boolean;
  direct: boolean;
  maxTokens?: number;
  routingStrategy?: "cost" | "quality" | "balanced";
  allowedCommands: string[];
  blockedCommands: string[];
  json: boolean;
  /** `motebit verify receipt --lenient` — signature-only (result_hash not checked). */
  lenient?: boolean;
  presentation: boolean;
  all?: boolean;
  /** Solana RPC endpoint override for `motebit wallet`. */
  solanaRpcUrl?: string;
  /** Skip the balance query in `motebit wallet` (address-only). */
  walletAddressOnly?: boolean;
  /** Enable TTS voice output at REPL startup. */
  voice?: boolean;
  /** `motebit up`/`init` — yaml file path override. */
  file?: string;
  /** `motebit up` — print the plan without applying. */
  dryRun?: boolean;
  /** `motebit up` — actually delete routines removed from yaml. */
  prune?: boolean;
  /** `motebit init` — overwrite an existing motebit.yaml. */
  force?: boolean;
  /** `motebit sync retire` / `clear-intent` — act without the confirmation prompt. */
  yes?: boolean;
  /** `motebit logs` — follow mode, polls for new outcomes. */
  tail?: boolean;
  /** `motebit logs` — max number of outcomes to show. */
  limit?: number;
  /** `motebit skills audit` — filter by event type. */
  eventType?: string;
  /** `motebit migrate` — forfeit remaining relay balance instead of withdrawing. */
  waive?: boolean;
  /**
   * `motebit rotate` — rotate even though the retiring key's wallet holds
   * value (or its balance cannot be read): the funds stay at the retired
   * key's address. Never a default; the emergency (compromised-key) door.
   */
  abandonFunds?: boolean;
  /** `motebit relay up` — HTTP port the relay binds to (default 3000). */
  port?: string;
  /** `motebit relay up` — x402 payout address (enables the x402 settlement rail). */
  payToAddress?: string;
  /** `motebit relay up` — x402 CAIP-2 network id (default eip155:84532 / Base Sepolia). */
  network?: string;
  /** `motebit relay up` — x402 facilitator URL override. */
  facilitatorUrl?: string;
  /** `motebit relay up` — public URL to announce; enables federation. */
  federationUrl?: string;
  /** `motebit relay up` — prompt interactively for the relay key passphrase. */
  passphrase?: boolean;
  version: boolean;
  help: boolean;
  positionals: string[];
}

export function parseCliArgs(args: string[] = process.argv.slice(2)): CliConfig {
  const cleanArgs = args[0] === "--" ? args.slice(1) : args;
  const { values, positionals } = parseArgs({
    args: cleanArgs,
    options: {
      provider: { type: "string", default: "anthropic" },
      model: { type: "string" },
      "db-path": { type: "string" },
      "no-stream": { type: "boolean", default: false },
      "sync-url": { type: "string" },
      // Opt in to the public relay for this process (`sync-opt-in.ts`);
      // `--sync-url` wins when both are given.
      sync: { type: "boolean", default: false },
      "sync-token": { type: "string" },
      operator: { type: "boolean", default: false },
      "auto-approve": { type: "boolean", default: false },
      "allowed-paths": { type: "string" },
      output: { type: "string", short: "o" },
      identity: { type: "string" },
      every: { type: "string" },
      once: { type: "boolean", default: false },
      "wall-clock": { type: "string" },
      project: { type: "string" },
      reason: { type: "string" },
      "allow-fresh-run": { type: "boolean", default: false },
      remote: { type: "boolean", default: false },
      destination: { type: "string" },
      capability: { type: "string" },
      target: { type: "string" },
      budget: { type: "string" },
      price: { type: "string" },
      plan: { type: "boolean", default: false },
      sovereign: { type: "boolean", default: false },
      "pay-new-agents": { type: "boolean", default: false },
      "serve-transport": { type: "string" },
      "serve-port": { type: "string" },
      tools: { type: "string" },
      "self-test": { type: "boolean", default: false },
      "max-tokens": { type: "string" },
      "routing-strategy": { type: "string" },
      direct: { type: "boolean", default: false },
      "allow-commands": { type: "string" },
      "block-commands": { type: "string" },
      json: { type: "boolean", default: false },
      // `motebit verify receipt` — strict (result_hash binding) by default;
      // `--lenient` is signature-only, `--strict` an accepted no-op alias.
      lenient: { type: "boolean", default: false },
      strict: { type: "boolean", default: false },
      presentation: { type: "boolean", default: false },
      all: { type: "boolean", default: false },
      "solana-rpc-url": { type: "string" },
      "address-only": { type: "boolean", default: false },
      "abandon-funds": { type: "boolean", default: false },
      voice: { type: "boolean", default: false },
      file: { type: "string", short: "f" },
      "dry-run": { type: "boolean", default: false },
      prune: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
      tail: { type: "boolean", default: false },
      limit: { type: "string" },
      waive: { type: "boolean", default: false },
      port: { type: "string" },
      "pay-to-address": { type: "string" },
      network: { type: "string" },
      "facilitator-url": { type: "string" },
      "federation-url": { type: "string" },
      passphrase: { type: "boolean", default: false },
      // `motebit skills audit` — filter by event type
      // (skill_trust_grant / skill_trust_revoke / skill_remove /
      // skill_consent_granted). String type so we can keep the union
      // in TS without parseArgs caring; the handler validates.
      "event-type": { type: "string" },
      // `motebit grant create` — standing-delegation minting flags
      // (money-execution Inc 4; spec/standing-delegation-v1.md §3.3, §6 D4).
      scope: { type: "string" },
      subject: { type: "string" },
      "lifetime-usd": { type: "string" },
      "window-usd": { type: "string" },
      "window-hours": { type: "string" },
      days: { type: "string" },
      "cadence-hours": { type: "string" },
      // Chat: present a stored standing grant each turn (in-process only).
      grant: { type: "string" },
      // `motebit repo-task delegate` — the governed repo change scope, grant
      // and tick (spec/repo-change-v1.md §3.1, §5). `--path` repeats; each
      // value is taken byte for byte.
      repo: { type: "string" },
      "base-ref": { type: "string" },
      "object-format": { type: "string" },
      path: { type: "string", multiple: true },
      "max-files": { type: "string" },
      task: { type: "string" },
      "task-file": { type: "string" },
      delegate: { type: "string" },
      hours: { type: "string" },
      "not-before": { type: "string" },
      // `motebit repo-task run` — the agent side: A's config directory and
      // the delegation directory (`--repo` is the worktree there).
      agent: { type: "string" },
      delegation: { type: "string" },
      author: { type: "string" },
      version: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
    allowPositionals: true,
  });

  // The pre-1.0 `--provider ollama` alias was deprecated at 1.0.0 and
  // removed at 2.0.0 (vendor-neutral flag; the internal representation is
  // `local-server`). Refuse it with the exact repair rather than letting it
  // fall into the generic unknown-provider list. The persisted-value
  // migration in `extractPersonality` (config.ts) is a separate, @permanent
  // lifecycle: a config.json carrying `default_provider: "ollama"` still loads.
  if (values.provider === "ollama") {
    throw new Error(
      `The "ollama" provider alias was removed in motebit 2.0.0. ` +
        `Use \`--provider local-server\` (Ollama, LM Studio, llama.cpp, or any OpenAI-compatible local server).`,
    );
  }
  const rawProvider = values.provider;
  const VALID_PROVIDERS: readonly CliProvider[] = [
    "anthropic",
    "openai",
    "google",
    "groq",
    "deepseek",
    "local-server",
    "proxy",
  ];
  if (!VALID_PROVIDERS.includes(rawProvider as CliProvider)) {
    // Name what has actually been WITNESSED, not just what resolves (#518).
    // Every provider here is wired; only some have had a live turn run through
    // them, and a picker that implies parity is how a catalog of unverified
    // model ids ships unnoticed.
    const withStatus = VALID_PROVIDERS.map((p) => {
      const v = (PROVIDER_VERIFICATION as Record<string, string | undefined>)[p];
      return v === "verified"
        ? `${p} (verified live)`
        : v === "available"
          ? `${p} (unverified)`
          : p;
    });
    throw new Error(
      `Unknown provider "${values.provider}". Use one of: ${withStatus.join(", ")}. ` +
        `"unverified" means wired and expected to ` +
        `work, but no live turn has been witnessed yet — see #518.`,
    );
  }
  const cliProvider = rawProvider as CliProvider;

  const defaultModel = defaultModelForProvider(cliProvider);
  const allowedPaths =
    values["allowed-paths"] != null && values["allowed-paths"] !== ""
      ? values["allowed-paths"].split(",").map((p) => p.trim())
      : [process.cwd()];

  return {
    provider: cliProvider,
    model: values.model ?? defaultModel,
    modelExplicit: values.model != null,
    dbPath: values["db-path"],
    noStream: values["no-stream"],
    syncUrl: values["sync-url"] ?? (values.sync ? PUBLIC_RELAY_URL : undefined),
    syncUrlFlag: values["sync-url"],
    syncToken: values["sync-token"],
    operator: values.operator,
    autoApprove: values["auto-approve"],
    allowedPaths,
    output: values.output,
    identity: values.identity,
    every: values.every,
    once: values.once,
    wallClock: values["wall-clock"],
    project: values.project,
    reason: values.reason,
    allowFreshRun: values["allow-fresh-run"],
    remote: values.remote,
    destination: values.destination,
    capability: values.capability,
    scope: values.scope,
    subject: values.subject,
    lifetimeUsd: values["lifetime-usd"],
    windowUsd: values["window-usd"],
    windowHours: values["window-hours"],
    days: values.days,
    cadenceHours: values["cadence-hours"],
    grant: values.grant,
    repo: values.repo,
    baseRef: values["base-ref"],
    objectFormat: values["object-format"],
    paths: values.path ?? [],
    maxFiles: values["max-files"],
    task: values.task,
    taskFile: values["task-file"],
    delegateIdentity: values.delegate,
    hours: values.hours,
    notBefore: values["not-before"],
    agent: values.agent,
    delegation: values.delegation,
    author: values.author,
    target: values.target,
    budget: values.budget,
    price: values.price,
    plan: values.plan,
    sovereign: values.sovereign,
    payNewAgents: values["pay-new-agents"],
    serveTransport: values["serve-transport"],
    servePort: values["serve-port"],
    tools: values.tools,
    selfTest: values["self-test"],
    maxTokens: values["max-tokens"] != null ? parseInt(values["max-tokens"], 10) : undefined,
    routingStrategy: parseRoutingStrategy(values["routing-strategy"]),
    direct: values.direct,
    allowedCommands:
      values["allow-commands"] != null && values["allow-commands"] !== ""
        ? values["allow-commands"].split(",").map((s) => s.trim())
        : [],
    blockedCommands:
      values["block-commands"] != null && values["block-commands"] !== ""
        ? values["block-commands"].split(",").map((s) => s.trim())
        : [],
    json: values.json,
    lenient: values.lenient,
    presentation: values.presentation,
    all: values.all,
    solanaRpcUrl: values["solana-rpc-url"],
    walletAddressOnly: values["address-only"],
    abandonFunds: values["abandon-funds"],
    voice: values.voice,
    file: values.file,
    dryRun: values["dry-run"],
    prune: values.prune,
    force: values.force,
    yes: values.yes,
    tail: values.tail,
    limit: values.limit != null ? parseInt(values.limit, 10) : undefined,
    eventType: values["event-type"],
    waive: values.waive,
    port: values.port,
    payToAddress: values["pay-to-address"],
    network: values.network,
    facilitatorUrl: values["facilitator-url"],
    federationUrl: values["federation-url"],
    passphrase: values.passphrase,
    version: values.version,
    help: values.help,
    positionals,
  };
}

function parseRoutingStrategy(
  value: string | undefined,
): "cost" | "quality" | "balanced" | undefined {
  if (value == null || value === "") return undefined;
  if (value === "cost" || value === "quality" || value === "balanced") return value;
  throw new Error(`Unknown routing strategy "${value}". Use "cost", "quality", or "balanced".`);
}

/**
 * REPL exit words. Handled by the REPL loop, not the slash dispatcher (exit
 * must run the runtime's shutdown), so they live outside `COMMANDS`. The
 * slash forms are accepted because users reach for `/quit` after `/help`.
 */
const EXIT_INPUTS = new Set(["quit", "exit", "/quit", "/exit"]);

/** True when a trimmed REPL line asks to leave the REPL. */
export function isExitInput(trimmed: string): boolean {
  return EXIT_INPUTS.has(trimmed);
}

/** Command metadata — single source of truth for REPL /help and CLI --help. */
export interface CommandEntry {
  /** Usage pattern, e.g. "/goal add \"<prompt>\" --every <interval>" */
  usage: string;
  /** Short description */
  desc: string;
}

/**
 * Slash command registry. Order here = order in help output.
 * Adding a command? Add an entry here — both /help and --help self-generate.
 */
export const COMMANDS: CommandEntry[] = [
  { usage: "/help", desc: "Show this help" },
  { usage: "/memories", desc: "List all memories" },
  { usage: "/graph", desc: "Memory graph stats — compounding health" },
  { usage: "/curious", desc: "Show decaying memories the agent is curious about" },
  { usage: "/state", desc: "Show current state vector" },
  { usage: "/forget <nodeId>", desc: "Delete a memory by ID" },
  { usage: "/export", desc: "Export all memories and state as JSON" },
  { usage: "/clear", desc: "Clear conversation history" },
  { usage: "/summarize", desc: "Summarize current conversation" },
  { usage: "/conversations", desc: "List recent conversations" },
  { usage: "/welcome", desc: "Onboarding — what a motebit is, what it holds, and how to ask" },
  {
    usage: "/trust",
    desc: "What motebit holds for you — memories, conversations, signed receipts, signed deletions, federation peers",
  },
  { usage: "/conversation <id>", desc: "Load a past conversation" },
  { usage: "/model <name>", desc: "Switch AI model (persists across sessions)" },
  {
    usage: "/connect <url>",
    desc: "Connect to a relay — only in a session started with no relay and no operator token",
  },
  { usage: "/serve [port]", desc: "Start MCP server — accept delegations" },
  { usage: "/sync", desc: "Sync events and conversations" },
  { usage: "/tools", desc: "List registered tools" },
  { usage: "/goals", desc: "List all scheduled goals" },
  { usage: '/goal add "<prompt>" --every <interval>', desc: "Add a scheduled goal" },
  { usage: "/goal remove <id>", desc: "Remove a goal" },
  { usage: "/goal pause <id>", desc: "Pause a goal" },
  { usage: "/goal resume <id>", desc: "Resume a paused goal" },
  { usage: "/goal outcomes <id>", desc: "Show execution history" },
  { usage: "/approvals", desc: "Show pending approval queue" },
  {
    usage: "/runs [id]",
    desc: "What happened while you were away; an id opens one run in full",
  },
  { usage: "/id", desc: "Show your identity card (motebit_id, did, keys)" },
  { usage: "/wallet", desc: "Show your sovereign Solana wallet (address, USDC balance)" },
  { usage: "/ledger <goal-id>", desc: "Show a goal's signed execution ledger" },
  { usage: "/balance", desc: "Show balance and transactions" },
  { usage: "/withdraw <amount>", desc: "Request a withdrawal" },
  { usage: "/deposits", desc: "Show recent deposit transactions" },
  { usage: "/reflect", desc: "Trigger reflection — see what the agent learned" },
  { usage: "/audit", desc: "Audit memory integrity — phantom certainties, conflicts" },
  { usage: "/mcp list", desc: "List MCP servers and trust status" },
  { usage: "/mcp add <name> <url>", desc: "Add an HTTP MCP server" },
  { usage: "/mcp remove <name>", desc: "Remove an MCP server" },
  { usage: "/mcp trust <name>", desc: "Trust an MCP server" },
  { usage: "/mcp untrust <name>", desc: "Untrust an MCP server" },
  { usage: "/agents", desc: "List agents with trust and reputation" },
  { usage: "/agents info <id>", desc: "Full trust record detail" },
  { usage: "/agents trust <id> <level>", desc: "Set trust level" },
  { usage: "/agents block <id>", desc: "Shorthand for Blocked" },
  { usage: "/discover [cap]", desc: "Discover agents on the relay" },
  { usage: "/delegate <id> <prompt>", desc: "Delegate a task via relay" },
  { usage: "/propose <ids> <goal>", desc: "Propose a collaborative plan" },
  { usage: "/proposals", desc: "List active proposals" },
  { usage: "/proposal <id> [accept|reject|counter]", desc: "Respond to a proposal" },
  { usage: "/operator", desc: "Show operator mode status" },
  { usage: "/invoke <cap> <prompt>", desc: "Invoke a capability deterministically (no AI loop)" },
  {
    usage: "/result [task-id]",
    desc: "Fetch a delegated task's result (free, read-only); no id lists paid results not retrieved",
  },
  {
    usage: "/receipt [task-id-prefix]",
    desc: "Re-render an archived receipt (offline-verified); no arg = latest",
  },
  { usage: "/voice [on|off]", desc: "Toggle TTS voice output (opt-in, off by default)" },
  { usage: "/say <text>", desc: "Speak text via TTS (requires voice provider)" },
  { usage: "/skills", desc: "List installed skills with provenance badges" },
  {
    usage: "/sensitivity [<level>]",
    desc: "Show or set session sensitivity tier (none|personal|medical|financial|secret) — high tiers fail-close external AI + outbound tools when provider is not on-device",
  },
  { usage: "/skill <name>", desc: "Show full details + provenance for one skill" },
];

export function printHelp(): void {
  const col = Math.max(...COMMANDS.map((c) => c.usage.length)) + 2;
  console.log(
    `
Usage: motebit [command] [options]

First run:
  motebit                   Interactive setup — creates a new Ed25519 identity
                            (encrypted with a passphrase you choose) and drops
                            you into a REPL. Same command from then on opens
                            the REPL against your existing identity.

Commands:
  id                        Show your identity (motebit_id, did:key, public key)
  wallet                    Show your sovereign Solana wallet (address, USDC balance)
    --solana-rpc-url <url>    Solana RPC endpoint (default: mainnet-beta public RPC)
    --address-only            Skip the balance query (address-only)
  wallet swap <sol>         Disabled: swaps are refused until intent-bound validation exists
  verify-release            Verify this binary's bytes against the operator's signed witness
  doctor                    Check system readiness (Node, SQLite, config)
  seed [reveal]             Recovery-seed backup status; reveal prints it once
                            (passphrase-gated) for transcription to paper
  keychain [enroll|remove]  Store the passphrase in the macOS login Keychain
                            (opt-in; your macOS account is the protection —
                            not biometrics; never replaces the seed backup)
  restore [motebit.md]      Recover an identity from its recovery seed —
                            with a motebit.md for full-bundle restore, or
                            seed-only (re-derives a sovereign id). Also resets
                            a forgotten passphrase when the seed matches the
                            key already on this machine
  export [--output <dir>]   Export identity bundle (motebit.md, credentials, budget, gradient)
    --all                   Include sensitive memories (medical/financial/secret) in export
  verify <path>             Verify a motebit.md identity file signature
  verify <kind> <path>      Verify a wire-format artifact against the
                            published @motebit/wire-schemas contract.
                            Kinds: receipt | token | listing | identity.
                            Validates schema + suite + Ed25519 signature
                            (+ time window for tokens). [--json]
                            Receipts also check result_hash = SHA-256(result)
                            (strict by default; --lenient = signature only)
  register [--sync-url <url> | --sync]  Register this identity with a relay (enables discovery)
  rotate [--reason "..."]   Rotate Ed25519 keypair with cryptographic succession chain
                            Your wallet address IS this key: rotation refuses while
                            the old address holds SOL or tokens, or the relay holds
                            an open withdrawal / P2P payment to it (move or settle
                            them first), or pass --abandon-funds to leave them at
                            the retired key
  machines [--json]         The machines this motebit runs unattended work on (reduced here, never by the relay)
  machines retire <device_id>  Sign a retirement for a machine's line (undo: machines enroll)
  machines enroll <device_id> [--force]  Rejoin a retired line, or enrol an id explicitly
  status                    Identity, relay and compaction floor; a relay pinning it is named
  sync enable [url]         Opt in to relay sync: persist the relay (default ${PUBLIC_RELAY_URL})
  sync disable              Turn relay sync off: remove the persisted relay
  sync status [--json]      Each relay stream behind the compaction floor: acked cursor, last ack, events held back
  sync retire <relay-url> [--force] [--yes]  Stop a relay you no longer use from holding compaction back
  sync clear-intent [--force] [--yes]  Clear the record that this identity syncs (confirm first)
  migrate-keyring [--force] Re-encrypt a plaintext ~/.motebit/dev-keyring.json
                            under a passphrase (recovery path when
                            cli_encrypted_key was lost from config but
                            the private key remains on disk)
  run [--identity <path>]   Start daemon mode (uses exported motebit.md)
    --price <amount>          Set per-task price in USD (enables earning from delegated tasks)
  serve [--identity <path>] Start as MCP server (stdio by default)
    --serve-transport <mode>  Transport: "stdio" (default) or "http"
    --serve-port <port>       HTTP port (default: 3100)
    --tools <path>            JS module exporting tool definitions (array of {definition, handler})
    --direct                  Direct tool execution (no AI loop)
    --self-test               Run self-test after relay registration
  goal add "<prompt>" --every <interval> [--once] [--wall-clock <duration>] [--project <id>]
                            Add a scheduled goal
  goal list                 List all scheduled goals with status
  goal outcomes <goal_id>   Show execution history for a goal
  goal remove <goal_id>     Remove a scheduled goal
  goal pause <goal_id>      Pause a scheduled goal
  goal resume <goal_id>     Resume a paused goal
  lsp                       Start the motebit.yaml Language Server over stdio
                            (LSP-speaking editors — VS Code, Cursor, Vim/
                            Neovim, JetBrains — get diagnostics, hover, and
                            completion for motebit.yaml)
  schema                    Print the motebit.yaml JSON Schema to stdout
                            (vendor into your project for IDE validation
                            without fetching from GitHub)
  ledger <goal_id>          Show execution ledger for a goal [--json]
  credentials               List credentials from relay [--presentation]
  balance                   Show virtual account balance and recent transactions
  fund <amount>             Deposit via Stripe Checkout (opens browser)
  delegate "<prompt>"       Delegate a task to a worker agent
    --capability <cap>        Required capability (default: web_search)
    --target <id>             Skip discovery, delegate to specific agent
    --budget <amount>         With --sovereign: spend ceiling in USD, fees included, checked before payment
                              Otherwise: a discovery price hint only (default 10), not checked at payment
    --plan                    Decompose into multi-step plan, delegate each to specialists
    --sovereign               Pay the --target agent directly via Solana wallet (requires --target; no relay settlement; not with --plan: pay-forward is disabled, #887)
    --pay-new-agents          Allow paid P2P delegation to agents with no trust history (cold-start opt-in; default off)
  grant create --scope <caps> --subject <s> --lifetime-usd <n>  Mint a standing-delegation grant
    --days <n>                Grant lifetime in days (default 7, max 30 — money grants live short)
    --cadence-hours <n>       Tick cadence (default 24); ticks are pre-minted, 1h each
    --window-usd <n>          Optional per-window spend cap (with --window-hours, default 24)
  grant list                List stored grants (state, subject, ceiling)
  grant show <id>           Show a grant + its tick schedule
  grant revoke <id>         Sign the terminal revocation + propagate to the relay cache
  repo-task delegate --repo <owner/name> --path <p> [--path <p> ...] --task <text> --delegate <motebit.md>
                            Sign a governed repo change's scope, grant and single tick (principal side)
    --task-file <file>        Task text from a file instead of --task
    --hours <n>               Grant lifetime (default 24; at most 24)
    --max-files <n>           Most files the change may touch (default: the number of paths)
    --not-before <iso|ms>     Activation time (default: now)
    --object-format <f>       sha1 (default) or sha256; --base-ref main is the only base
    --scope <tools>           Tools granted (default repo_read_blob,repo_write_path)
    --output <dir>            Output directory (default ./repo-task-<grant_id>)
  repo-task revoke <grant_id|grant.json|dir> [--output <dir>]
                            Sign the grant's revocation as <grant_id>.json (for .motebit/revocations/); a grant_id alone needs no files
                            (a revocation signed after a key rotation does not bind grants the old key signed)
  repo-task run --agent <dir> --delegation <dir> [--repo <worktree>] [--provider <p>] [--model <m>]
                            Run the governed change as agent A (its own config dir): preflight at the tip, two commits, self-check; moves no ref, pushes nothing
    --output <dir>            Where the receipt file goes (default: the delegation directory; never inside the repository)
    --author "Name <email>"   Git author and committer of both commits (default: motebit repo-task <repo-task@motebit.invalid>)
  withdraw <amount> [--destination <addr>]  Request a withdrawal
  approvals list            List approval queue items
  approvals show <id>       Show approval detail
  approvals approve <id>    Approve a pending tool call
  approvals deny <id> [--reason <text>]  Deny a pending tool call
  runs                      Goal runs holding their goal (paused on you, or interrupted with side effects), then recent runs
  runs show <run_id>        What one run produced, what its tools reported, and the evidence a stranger could re-check
  runs ack <id> --allow-fresh-run  Release an interrupted run's goal; its next run starts from scratch and may repeat effects — nothing is retried
  halt [goal <id>] [--reason "..."] [--remote]  Stop acting unattended; --remote signs a command to the running runtime and returns its acknowledgement
  resume [<halt_id>|all] [--remote]  Give the permission to act unattended back
  halt-status [--remote]    What is stopped, and whether the motebit has acknowledged it
  federation status           Show relay identity (motebit_id, DID, public key)
  federation peers            List active federation peers
  federation peer <url>       Peer with another relay (mutual handshake)
  federation peer-remove <url>  Un-peer this relay from a remote peer
  federation mesh <url1> <url2> ...  Pair-wise peer N relays (n choose 2 handshakes)
  relay bind-token --sync-url <url> [--sync-token <token>]
                              Record that your operator token belongs to this relay.
                              An operator token (--sync-token / MOTEBIT_API_TOKEN /
                              MOTEBIT_SYNC_TOKEN) is sent only to a relay it is bound to.
                              Once per relay, per config directory and URL spelling;
                              makes no network request.
  relay up                    Start a local sync relay (your own, on your machine)
    --port <n>                  HTTP port (default: 3000)
    --db-path <path>            SQLite path (default: ~/.motebit/relay/relay.db)
    --pay-to-address <addr>     x402 payout address — enables paid task settlement
    --network <caip2>           x402 network (default: eip155:84532, Base Sepolia)
    --facilitator-url <url>     x402 facilitator override
    --federation-url <url>      Public URL for this relay — enables federation (default: off)
    --passphrase                Prompt for relay key encryption passphrase
                                (or set MOTEBIT_RELAY_KEY_PASSPHRASE)
  smoke reconciliation        Operator-side end-to-end probe: asserts the
                              treasury reconciliation loop is enabled, fresh
                              (last cycle within 30 min), and reporting
                              consistent state. Exits non-zero on stale or
                              negative-drift verdicts. Master token required
                              (--sync-token / MOTEBIT_API_TOKEN), bound to the
                              relay with \`motebit relay bind-token\`.
  smoke x402 [--mainnet]      Paid-flow end-to-end probe: bootstraps fresh
                              buyer + worker motebit identities + EVM EOAs,
                              posts a paid listing, drives a real x402
                              settlement (Base Sepolia by default; --mainnet
                              pays at most $0.010526 USDC per run against
                              Base mainnet via the CDP facilitator — a
                              per-run ceiling, not a wallet limit; N runs can
                              pay N times), and verifies the relay
                              records a settlement row. Buyer EOA persists
                              at ~/.motebit/smoke-x402-buyer-eoa.txt; on
                              first --mainnet run the smoke prints the
                              address + funding instructions and exits.

Options:
  --provider <name>       AI provider (default: anthropic)
  --model <model>         AI model to use (default depends on provider)
  --routing-strategy <s>  Agent delegation routing: "cost", "quality", or "balanced"
  --db-path <path>        Database file path (default: ~/.motebit/motebit.db)
  --no-stream             Disable streaming (use blocking mode)
  --sync-url <url>        Opt in to relay sync with this relay (or set MOTEBIT_SYNC_URL).
                          Relay sync is off unless a relay is named here, in the env,
                          or in config.json (\`motebit sync enable\`)
  --sync                  Opt in to relay sync with the public relay (${PUBLIC_RELAY_URL})
  --sync-token <tok>      Operator token for the relay (or set MOTEBIT_API_TOKEN /
                          MOTEBIT_SYNC_TOKEN). Sent only to a relay it is bound to:
                          \`motebit relay bind-token --sync-url <url>\`
  --once                  Create a one-shot goal (runs once then completes)
  --wall-clock <duration> Max wall-clock time per goal run (e.g. '30m', '1h'). Default: 10m
  --project <id>          Project ID for grouping related goals (shared context)
  --operator              Enable operator mode (write/exec tools)
  --allowed-paths <paths> Comma-separated allowed file paths (default: cwd)
  --allow-commands <cmds> Comma-separated shell commands to allow (e.g. node,npm,git)
  --block-commands <cmds> Comma-separated shell commands to always block (e.g. rm,mkfs)
  -v, --version           Print version and exit
  -h, --help              Print this help and exit

Providers:
  anthropic               Uses Anthropic API (requires ANTHROPIC_API_KEY)
                          Default model: ${DEFAULT_ANTHROPIC_MODEL}
  openai                  Uses OpenAI API (requires OPENAI_API_KEY)
                          Default model: ${DEFAULT_OPENAI_MODEL}
  google                  Uses Google API (requires GOOGLE_API_KEY)
                          Default model: ${DEFAULT_GOOGLE_MODEL}
  groq                    Uses Groq API (requires GROQ_API_KEY)
                          Default model: ${DEFAULT_GROQ_MODEL}
  deepseek                Uses DeepSeek API (requires DEEPSEEK_API_KEY)
                          Default model: ${DEFAULT_DEEPSEEK_MODEL}
  local-server            Uses a local inference server — Ollama, LM Studio,
                          llama.cpp, Jan, vLLM, or any OpenAI-compatible
                          endpoint (no API key needed). Default model: ${DEFAULT_LOCAL_SERVER_MODEL}.
  proxy                   Motebit Cloud (subscription via the relay)

Routing strategies (--routing-strategy):
  cost                    Cheapest agent first (cost-primary lexicographic)
  quality                 Most trusted agent first (trust-primary lexicographic)
  balanced                Weighted sum: trust, cost, latency, reliability, risk (default)

Slash commands (in REPL):`,
  );
  for (const { usage, desc } of COMMANDS) {
    const gap = " ".repeat(Math.max(1, col - usage.length));
    console.log(`  ${usage}${gap}${desc}`);
  }
  console.log("  quit, exit         Exit the REPL (/quit and /exit also work)");
}

/** `motebit smoke` usage. Here because this file owns the token flag. */
export const SMOKE_USAGE =
  "Usage: motebit smoke [reconciliation|x402] [--mainnet] [--sync-token <token>]";

/** `motebit relay` usage. */
export const RELAY_USAGE =
  "Usage: motebit relay up [--port|--db-path|--pay-to-address|...]\n" +
  "       motebit relay bind-token --sync-url <url> [--sync-token <token>]";

/** `motebit relay bind-token` usage. */
export const RELAY_BIND_TOKEN_USAGE =
  "Usage: motebit relay bind-token --sync-url <url> [--sync-token <token>]";

export function printVersion(): void {
  console.log(VERSION);
}

/**
 * The per-provider model default — the ONLY legitimate fallback when no
 * explicit model survives config resolution. Extracted from the parse path
 * (2026-07-31 live find): a persisted `default_provider` used to flip the
 * provider AFTER parse-time defaulting, leaving the OLD provider's default
 * on `config.model` — bare `motebit` rendered `local-server · <the old
 * Anthropic default>`, the exact illegal pairing the #471 admission exists
 * to prevent, minted by the fallback path itself. Any code that changes
 * the provider after parse must re-derive the model through this function
 * whenever the model wasn't explicit.
 */
export function defaultModelForProvider(provider: CliProvider): string {
  // One derivation for every surface (#654 cold review): the local ternary
  // chain fell through to DEFAULT_ANTHROPIC_MODEL, so `--provider proxy`
  // sent the BYOK default to Motebit Cloud, which refuses it.
  return sdkDefaultModelForProvider(provider);
}

export function printBanner(opts: {
  motebitId: string;
  provider: string;
  model: string;
  toolCount: number;
  goalCount: number;
  operator: boolean;
}): void {
  const W = 56;
  const pad = (s: string, visibleLen: number) => s + " ".repeat(Math.max(0, W - visibleLen));
  const padPlain = (s: string) => s + " ".repeat(Math.max(0, W - s.length));
  const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max - 1) + "\u2026" : s);
  const id = opts.motebitId.slice(0, 8);
  const maxInfo = Math.max(10, W - 24); // 24 = creature art width
  const model = opts.model.replace(/^claude-/, "");
  const providerInfo = clip(`${opts.provider} \u00b7 ${model}`, maxInfo);
  const toolGoalPlain = `${opts.toolCount} tools \u00b7 ${opts.goalCount} goals`;
  const op = opts.operator ? " \u00b7 operator" : "";
  const toolGoalClipped = clip(toolGoalPlain + op, maxInfo);
  const headerPlain = `\u2500 motebit v${VERSION} `;
  const headerPad = "\u2500".repeat(Math.max(0, W - headerPlain.length));
  const header = `\u2500 ${bold("motebit")}${dim(" v" + VERSION)} `;

  const b = dim; // border shorthand
  console.log(`  ${b("\u256d")}${header}${b(headerPad)}${b("\u256e")}`);
  console.log(`  ${b("\u2502")}${padPlain("")}${b("\u2502")}`);
  console.log(`  ${b("\u2502")}${padPlain("          .")}${b("\u2502")}`);
  console.log(
    `  ${b("\u2502")}${pad(`        .:::.          ${cyan(id)}`, `        .:::.          ${id}`.length)}${b("\u2502")}`,
  );
  console.log(
    `  ${b("\u2502")}${padPlain(`       .:::::.         ${providerInfo}`)}${b("\u2502")}`,
  );
  console.log(
    `  ${b("\u2502")}${pad(`       :::::::         ${green(toolGoalClipped)}`, `       :::::::         ${toolGoalClipped}`.length)}${b("\u2502")}`,
  );
  console.log(`  ${b("\u2502")}${padPlain("       ':::::'")}` + b("\u2502"));
  console.log(`  ${b("\u2502")}${padPlain("         '''")}${b("\u2502")}`);
  console.log(`  ${b("\u2502")}${padPlain("")}${b("\u2502")}`);
  const helpPlain = "   /help for commands \u00b7 /goals to manage";
  const helpStyled = `   ${command("/help")}${dim(" for commands \u00b7 ")}${command("/goals")}${dim(" to manage")}`;
  console.log(`  ${b("\u2502")}${pad(helpStyled, helpPlain.length)}${b("\u2502")}`);
  console.log(`  ${b("\u2570")}${b("\u2500".repeat(W))}${b("\u256f")}`);
}

export function trimHistory(
  history: { role: "user" | "assistant"; content: string }[],
): { role: "user" | "assistant"; content: string }[] {
  const maxMessages = 40;
  if (history.length > maxMessages) {
    return history.slice(history.length - maxMessages);
  }
  return history;
}
