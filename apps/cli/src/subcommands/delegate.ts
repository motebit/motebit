/**
 * `motebit delegate "<prompt>"` — submit a task to a worker agent
 * and poll for the result.
 *
 * Two modes:
 *   - Default: discover a worker with the requested capability via
 *     the relay's market/candidates endpoint (or use --target to
 *     skip discovery), submit the task, poll for completion.
 *   - --plan: decompose the prompt into a plan via PlanEngine and
 *     delegate each step to the network. This mode initializes a
 *     lightweight local runtime with *no* local capabilities so every
 *     step must route through the relay to a worker agent.
 *
 * `handleDelegatePlan` is private because nothing else uses it. Its
 * HTTP-polling plan-step adapter is built by the runtime from the binding
 * (`runtime.createPollingDelegationAdapter`, design runtime-relay-binding 4b
 * §3.4); `planStep402Remedy` is the CLI's text for a step's 402.
 */

import { openMotebitDatabase } from "@motebit/persistence";
import type { TokenAudience } from "@motebit/sdk";
import { AgentTrustLevel } from "@motebit/sdk";
import type { MotebitRuntime as MotebitRuntimeInstance } from "@motebit/runtime";
import type { CliConfig } from "../args.js";
import { ALL_OPERATOR_TOKEN_SOURCES, operatorTokenFor } from "../relay-operator-token.js";
import { loadFullConfig } from "../config.js";
import { getDbPath } from "../runtime-factory.js";
import { cliRuntimeConfig } from "../sync-configured.js";
import { openDelegateEventSync } from "../cli-event-push.js";
import { electCoordinatorRole } from "../runtime-host.js";
import {
  relayKeyRemedy,
  relayUrlSource,
  resolveRelayKey,
  type RelayKeyDeps,
} from "../relay-pins.js";
import { getRelayUrl, getRelayAuthHeaders, requireMotebitId } from "./_helpers.js";
import { RELAY_TEXT_MAX, sanitizeRelayText } from "@motebit/sync-engine";
import type { PlanChunk } from "@motebit/planner";

// ---------------------------------------------------------------------------
// motebit delegate --plan — multi-agent orchestration via PlanEngine
// ---------------------------------------------------------------------------

async function handleDelegatePlan(
  config: CliConfig,
  motebitId: string,
  prompt: string,
): Promise<void> {
  // Sovereign pay-forward (§9.1) is disabled until a worker's admission mode
  // is discoverable (#887): refuse before election, key unlock, discovery or
  // payment. The runtime's gate is the one switch.
  if (config.sovereign) {
    const { SOVEREIGN_PAY_FORWARD_ENABLED, SOVEREIGN_PAY_FORWARD_DISABLED_MESSAGE } =
      await import("@motebit/runtime");
    if (!SOVEREIGN_PAY_FORWARD_ENABLED) {
      console.error(SOVEREIGN_PAY_FORWARD_DISABLED_MESSAGE);
      process.exit(1);
    }
  }

  const relayUrl = getRelayUrl(config);

  // Runtime-host election — one sovereign runtime per machine
  // (docs/doctrine/daemon-desktop-unification.md). `delegate --plan`
  // constructs a transient runtime over the shared ~/.motebit WAL and,
  // in sovereign mode, signs with the identity key — a full authority
  // while it lives, however briefly. Coordinator-role for its lifetime:
  // bind before touching shared state, or refuse honestly when another
  // process already coordinates — never a second signing/receipt
  // authority racing the daemon over one key and one database.
  const runtimeRef: { current: MotebitRuntimeInstance | null } = { current: null };
  const hostServer = await electCoordinatorRole(loadFullConfig(), motebitId, runtimeRef);

  // Unlock the relay credential once, before the runtime starts (the
  // passphrase is session-cached; every request below mints its own token).
  await getRelayAuthHeaders(config, relayUrl, { aud: "task:submit", json: true });

  // Initialize runtime with AI provider for plan decomposition
  const { createProvider, buildToolRegistry, buildStorageAdapters, deriveGovernanceForRuntime } =
    await import("../runtime-factory.js");
  const { MotebitRuntime, NullRenderer, PLANNING_TASK_ROUTER } = await import("@motebit/runtime");

  const dbPath = getDbPath(config.dbPath);
  const moteDb = await openMotebitDatabase(dbPath);
  const provider = createProvider(config);
  const registry = buildToolRegistry(config, runtimeRef);
  const storage = buildStorageAdapters(moteDb);
  const governance = deriveGovernanceForRuntime(loadFullConfig().governance);

  // For sovereign mode, load identity keys and configure Solana wallet
  let signingKeys: { privateKey: Uint8Array; publicKey: Uint8Array } | undefined;
  let solanaConfig: { rpcUrl: string } | undefined;
  if (config.sovereign) {
    const fullConfig = loadFullConfig();
    const { fromHex, resolveUnlockPassphrase, decryptPrivateKey } = await import("../identity.js");

    let privateKey: Uint8Array | null = null;
    if (fullConfig.cli_private_key) {
      privateKey = fromHex(fullConfig.cli_private_key);
    } else if (fullConfig.cli_encrypted_key) {
      const passphrase = await resolveUnlockPassphrase("Passphrase (for sovereign wallet): ", {
        encryptedKey: fullConfig.cli_encrypted_key,
      });
      const keyHex = await decryptPrivateKey(fullConfig.cli_encrypted_key, passphrase);
      privateKey = fromHex(keyHex);
    }

    if (!privateKey) {
      console.error("Sovereign delegation requires identity keys. Run `motebit id` to check.");
      process.exit(1);
    }

    // Sovereign delegation derives the public key through the suite
    // dispatcher rather than calling @noble directly — keeps the
    // @noble import surface confined to packages/crypto/suite-dispatch.ts
    // (the one place check-suite-dispatch permits) and PQ-ready: when
    // ML-DSA suites land, only the dispatcher arm changes.
    const { getPublicKeyBySuite } = await import("@motebit/crypto");
    const publicKey = await getPublicKeyBySuite(privateKey, "motebit-jcs-ed25519-hex-v1");
    signingKeys = { privateKey, publicKey };
    solanaConfig = { rpcUrl: config.solanaRpcUrl ?? "https://api.mainnet-beta.solana.com" };
  }

  const runtime = new MotebitRuntime(
    // #962: `syncConfigured` is decided by `cliRuntimeConfig`, last.
    cliRuntimeConfig(
      {
        motebitId,
        policy: {
          maxRiskLevel: governance.policyApproval.maxRiskLevel,
          requireApprovalAbove: governance.policyApproval.requireApprovalAbove,
          denyAbove: governance.policyApproval.denyAbove,
          budget: governance.policyBudget,
        },
        memoryGovernance: governance.memoryGovernance,
        taskRouter: PLANNING_TASK_ROUTER,
        ...(signingKeys ? { signingKeys } : {}),
        ...(solanaConfig ? { solana: solanaConfig } : {}),
      },
      { syncUrl: relayUrl },
    ),
    { storage, renderer: new NullRenderer(), tools: registry },
  );
  runtimeRef.current = runtime;
  await runtime.init();
  runtime.setProvider(provider);
  // #962: this command's events and their sync, closed before it exits
  // (`openDelegateEventSync` is the wiring under test).
  // The push is E2E and signs its device tokens with the identity key: the
  // sovereign keys when loaded, else the key unlocked here (the passphrase is
  // session-cached by the auth headers above). No key: nothing is pushed —
  // the delegation runs and its events stay local (`SYNC_PAUSED_LINE`).
  const syncCfg = loadFullConfig();
  let pushKey: Uint8Array | undefined = signingKeys?.privateKey;
  let pushKeyOwned = false;
  if (!pushKey) {
    try {
      const { loadActiveSigningKey } = await import("../identity.js");
      pushKey = (await loadActiveSigningKey(syncCfg, { promptLabel: "Passphrase: " })).privateKey;
      pushKeyOwned = true;
    } catch {
      pushKey = undefined;
    }
  }
  // The operator token, only when it is bound to this relay; it travels
  // with the URL it is bound to.
  const operator = operatorTokenFor(relayUrl, ALL_OPERATOR_TOKEN_SOURCES, config);
  const eventSync = await openDelegateEventSync(runtime, {
    ...(operator !== undefined
      ? { syncUrl: operator.relayUrl, configuredToken: operator.token }
      : { syncUrl: relayUrl }),
    log: (line) => console.log(line),
    privateKey: () => pushKey,
    ...(pushKey && syncCfg.device_id && syncCfg.device_public_key
      ? {
          device: {
            motebitId,
            deviceId: syncCfg.device_id,
            publicKeyHex: syncCfg.device_public_key,
            privateKey: pushKey,
          },
        }
      : {}),
  });

  // Enable credential publishing to relay (sovereign trust → network trust bridge).
  // The relay is used for discovery; credentials published here feed the routing graph.
  const authTokenFactory = async (aud: TokenAudience = "task:submit"): Promise<string> => {
    const h = await getRelayAuthHeaders(config, relayUrl, { aud, json: true });
    return (h["Authorization"] ?? "").replace("Bearer ", "");
  };
  runtime.bindRelay({
    syncUrl: relayUrl,
    authToken: authTokenFactory,
    // Cold-start opt-in (`--pay-new-agents`) — lets a paid delegation to a
    // no-history worker settle P2P instead of degrading to relay-mode. Process-
    // lifetime config, so a plain boolean (no live getter needed on the CLI).
    ...(config.payNewAgents ? { acknowledgeNoHistoryRisk: true } : {}),
    tools: true,
    invokeCapability: false,
  });

  // Sovereign delegation: pay agents directly via Solana wallet (pattern 9.1).
  // It discovers through the bound relay with the binding's token source
  // (design 4b §3.6: no URL argument).
  if (config.sovereign) {
    const sovereignAdapter = runtime.createSovereignDelegationAdapter({
      routingStrategy: config.routingStrategy,
      onDelegationFailure: (_step, attempt, error) => {
        console.log(sovereignAttemptFailedLine(attempt, error));
      },
    });
    if (!sovereignAdapter) {
      console.error("Sovereign delegation requires identity keys and a configured Solana wallet.");
      console.error("Run `motebit wallet` to check wallet configuration.");
      process.exit(1);
    }
    runtime.setLocalCapabilities([]);
    runtime.setDelegationAdapter(sovereignAdapter);
  } else {
    // Empty local capabilities forces every step to delegate to the network.
    runtime.setLocalCapabilities([]);
    // The HTTP-polling plan-step adapter, built by the runtime from the
    // binding above and installed as its own (design 4b §3.4): the relay URL
    // and token come from the binding per request, a `task:submit` token is
    // minted per submission and `task:query` per poll (#827), every request
    // goes through an abortable fetch, and unbinding aborts it.
    const pollingAdapter = runtime.createPollingDelegationAdapter({
      routingStrategy: config.routingStrategy,
      describePaymentRequired: planStep402Remedy,
      onRetry: (step, next, total) => {
        console.log(`  ↻ Retrying step "${step.description}" (attempt ${next}/${total})`);
      },
    });
    if (pollingAdapter == null) {
      console.error(
        `The relay URL ${relayUrl} cannot be pinned, so plan steps cannot be delegated through it.`,
      );
      process.exit(1);
    }
  } // end else (relay mode)

  // Execute plan
  const goalId = crypto.randomUUID();
  console.log(`\nDecomposing: "${prompt.slice(0, 80)}${prompt.length > 80 ? "..." : ""}"\n`);

  try {
    await printPlanChunks(runtime.executePlan(goalId, prompt));
  } finally {
    await eventSync.close();
    if (pushKeyOwned && pushKey) {
      const { secureErase } = await import("@motebit/encryption");
      secureErase(pushKey);
      pushKey = undefined;
    }
    runtime.stop();
    moteDb.close();
    // Release the bind so the next coordinator-role process can elect.
    await hostServer.close().catch(() => {});
  }
}

/**
 * The longest relay- or worker-controlled failure text printed for a plan
 * step, in grapheme clusters. Larger than `RELAY_TEXT_MAX` (200): a step
 * failure wraps the relay's own reason in the planner's prefix and the step
 * description ("Delegation failed after N attempt(s) for step "…": Relay
 * task submission failed (400): …"), so 200 would cut the relay's reason.
 */
const PLAN_FAILURE_TEXT_MAX = 500;

/** `delegate --plan`'s counters across the plan's chunks. */
export interface PlanProgress {
  stepCount: number;
  completedCount: number;
}

/**
 * A relay-controlled id (a task id, a routed agent's id), shown as its first
 * 12 code points AFTER sanitizing: control bytes and escape sequences are
 * gone before the cut, so 12 characters can never carry one (an OSC 52
 * clipboard write fits in 12). Cut by code point, never by UTF-16 unit, so a
 * surrogate pair is never split; no "more characters" suffix, because an id
 * prefix is the display the line has always had.
 */
function shortRelayId(id: string): string {
  return Array.from(sanitizeRelayText(id)).slice(0, 12).join("");
}

/**
 * The lines `delegate --plan` prints for one plan chunk. The relay- and
 * worker-controlled strings it prints (a step's failure, a plan's failure or
 * held reason, a worker's result summary, the task and routed-agent ids) go
 * through `sanitizeRelayText`, never raw. The plan title and step
 * descriptions are the local model's text and are printed as they are.
 */
export function planChunkLines(
  chunk: PlanChunk,
  progress: PlanProgress,
): Array<{ stream: "log" | "error"; text: string }> {
  switch (chunk.type) {
    case "plan_created":
      progress.stepCount = chunk.steps.length;
      return [
        { stream: "log", text: `Plan: ${chunk.plan.title}` },
        { stream: "log", text: `  ${progress.stepCount} steps\n` },
      ];

    case "step_started": {
      const caps = chunk.step.required_capabilities ?? [];
      const capsSuffix = caps.length > 0 ? ` (${caps.join(", ")})` : "";
      return [
        {
          stream: "log",
          text: `Step ${chunk.step.ordinal + 1}/${progress.stepCount}: ${chunk.step.description}${capsSuffix}`,
        },
      ];
    }

    case "step_delegated":
      return [
        {
          stream: "log",
          text: `  → Delegated${chunk.routing_choice?.selected_agent ? ` to ${shortRelayId(chunk.routing_choice.selected_agent)}...` : ""} (task: ${shortRelayId(chunk.task_id)}...)`,
        },
      ];

    case "step_completed": {
      progress.completedCount++;
      // The worker's result, at the default cap (200), as the preview was.
      const preview = sanitizeRelayText(chunk.step.result_summary ?? "");
      return [{ stream: "log", text: `  ✓ ${preview || "completed"}\n` }];
    }

    case "step_failed":
      return [
        { stream: "log", text: `  ✗ ${sanitizeRelayText(chunk.error, PLAN_FAILURE_TEXT_MAX)}\n` },
      ];

    case "plan_completed":
      return [
        {
          stream: "log",
          text: `\nPlan complete. ${progress.completedCount}/${progress.stepCount} steps executed.`,
        },
      ];

    case "plan_failed":
      return [
        {
          stream: "error",
          text: `\nPlan failed: ${sanitizeRelayText(chunk.reason, PLAN_FAILURE_TEXT_MAX)}`,
        },
      ];

    // #890: not a failure — the task may still complete. Running the
    // same goal again resumes this plan; it never delegates it twice.
    case "plan_undetermined":
      return [
        {
          stream: "error",
          text: `\nAwaiting result: ${sanitizeRelayText(chunk.reason, PLAN_FAILURE_TEXT_MAX)}`,
        },
      ];

    case "plan_busy":
      return [
        {
          stream: "error",
          text: "\nThis plan is being run elsewhere right now — try again shortly.",
        },
      ];

    default:
      return [];
  }
}

/**
 * Print a plan's chunks as `delegate --plan` does, each line to its stream:
 * stdout for progress and a step's failure, stderr for a plan's failure, a
 * held plan and a busy plan. The loop is the one `handleDelegatePlan` runs.
 */
export async function printPlanChunks(chunks: AsyncIterable<PlanChunk>): Promise<void> {
  const progress: PlanProgress = { stepCount: 0, completedCount: 0 };
  for await (const chunk of chunks) {
    for (const out of planChunkLines(chunk, progress)) {
      if (out.stream === "error") console.error(out.text);
      else console.log(out.text);
    }
  }
}

/** The line for a failed sovereign plan-step attempt; the error text is sanitized. */
export function sovereignAttemptFailedLine(attempt: number, error: string): string {
  return `  ✗ Sovereign attempt ${attempt + 1} failed: ${sanitizeRelayText(error, PLAN_FAILURE_TEXT_MAX)}`;
}

// ---------------------------------------------------------------------------
// motebit delegate "<prompt>" — delegate a task to a worker agent
// ---------------------------------------------------------------------------

/**
 * The CLI paths that submit a task: `delegate`, `delegate --plan`, and the
 * REPL's `/delegate` (which carries what was typed, so its remedy can name
 * the full shell command — `/delegate` parses no flags).
 */
/**
 * `capabilities` is what the REPL learned the pinned target lists on the relay
 * (priced first): `motebit delegate` defaults `--capability` to `web_search`
 * and the sovereign resolver discovers by capability before narrowing to the
 * pin, so the printed command must name the target's own capability.
 */
export type DelegateSubmitPath =
  | "direct"
  | "plan"
  | { repl: { prompt: string; target: string; capabilities?: readonly string[] } };

/**
 * Single-quote `text` for a POSIX shell: nothing inside is expanded (a `!`
 * inside double quotes is history expansion in an interactive shell).
 */
function shellQuote(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`;
}

const P2P_SETTLES_LINE =
  "Paid delegation to another agent settles P2P: the relay does not take deposit-funded payment for it.";

/**
 * Who the submission's worker is, as far as the caller knows: `self` (the
 * target is the delegator's own id), `other` (another agent), or `unknown`
 * (`--plan` routes each step by capability, so the relay picks the worker).
 */
export type DelegateSubmitWorker = "self" | "other" | "unknown";

/**
 * The remedy for a 402 on task submission — the one reading every delegate
 * path routes its 402 through. The relay answers 402 for different refusals
 * (`{ error, code, status }`, services/relay/src/errors.ts), and a deposit
 * clears only some of them:
 *   - `INSUFFICIENT_FUNDS` — `motebit fund`.
 *   - a codeless 402 (the x402 challenge, a facilitator outage, a non-JSON
 *     body) — the relay's x402 middleware, which runs before the task
 *     handler whenever the spendable balance is below the price, whoever the
 *     worker is. A deposit clears it only for self-delegation: to another
 *     agent, a funded submission reaches the Arc 3.5 gate and is refused
 *     `TASK_P2P_PROOF_REQUIRED`. So `self` — `motebit fund`; `other` —
 *     `--sovereign`; `unknown` — both, each with when it applies.
 *   - `TASK_P2P_PROOF_REQUIRED` — paid delegation to another agent, local or
 *     on a federated peer, must settle P2P (off-ramp-as-user-action.md
 *     § Arc 3.5), so `motebit fund` can never clear it — `--sovereign`.
 *   - any other code (an x402 settlement refusal, an outcome to reconcile, a
 *     code this client does not know) — the relay's own words, never `fund`.
 */
export function describeDelegateSubmit402(
  bodyText: string,
  path: DelegateSubmitPath,
  worker: DelegateSubmitWorker,
): string[] {
  let code: unknown;
  let error: unknown;
  try {
    ({ code, error } = JSON.parse(bodyText) as { code?: unknown; error?: unknown });
  } catch {
    code = undefined;
  }
  const codeless = typeof code !== "string";
  if (code === "TASK_P2P_PROOF_REQUIRED" || (codeless && worker === "other")) {
    if (typeof path === "object") {
      const { prompt, target, capabilities = [] } = path.repl;
      const known = capabilities.length === 1 ? capabilities[0] : undefined;
      const command = `motebit delegate --sovereign ${shellQuote(prompt)} --target ${target} --capability ${known ?? "<capability>"}`;
      const lines = [
        P2P_SETTLES_LINE,
        `\`/delegate\` cannot pay P2P: exit the REPL and run \`${command}\` to pay the worker directly from your Solana wallet.`,
      ];
      if (known == null) {
        const listed =
          capabilities.length > 1
            ? ` (it lists: ${capabilities.join(", ")})`
            : " (see `/discover`)";
        lines.push(
          `Replace \`<capability>\` with the capability the worker lists${listed}: without it \`motebit delegate\` assumes web_search, which a worker that does not list it refuses.`,
        );
      }
      return lines;
    }
    return path === "plan"
      ? [
          P2P_SETTLES_LINE,
          "`delegate --plan` cannot pay P2P yet (#887): send the paid step on its own with `motebit delegate --sovereign`.",
        ]
      : [
          P2P_SETTLES_LINE,
          "Re-run with `--sovereign` to pay the worker directly from your Solana wallet.",
        ];
  }
  if (typeof code === "string" && code !== "INSUFFICIENT_FUNDS") {
    const words = typeof error === "string" ? error : bodyText;
    return [
      `The relay refused payment (${sanitizeRelayText(code, 64)}): ${sanitizeRelayText(words, RELAY_TEXT_MAX)}`,
    ];
  }
  if (codeless && worker === "unknown") {
    const p2p =
      path === "plan"
        ? "`delegate --plan` cannot pay P2P yet (#887), so send the paid step on its own with `motebit delegate --sovereign`."
        : "send it with `motebit delegate --sovereign`.";
    return [
      "Your relay balance is below this task's price. `motebit fund <amount>` clears this only if the relay routes the task to yourself.",
      `${P2P_SETTLES_LINE} If it goes to another agent, ${p2p}`,
    ];
  }
  return ["Insufficient balance. Run `motebit fund <amount>` to deposit."];
}

/**
 * The remedy for a 402 on `delegate --sovereign`, read from the runtime's
 * `DelegationError`. That path pays from the Solana wallet and never draws
 * on a relay deposit, so a deposit is never the remedy, whatever the code.
 * Empty for any other status.
 */
export function describeSovereignDelegationRefusal(error: {
  code: string;
  message: string;
  status?: number;
}): string[] {
  if (error.status !== 402) return [];
  if (error.code === "payment_proof_required") {
    return [
      "The relay found no usable P2P payment proof on this submission. `--sovereign` pays from your Solana wallet, so a relay deposit cannot clear this.",
    ];
  }
  return [
    "`--sovereign` pays from your Solana wallet, not a relay deposit, so depositing cannot clear this 402.",
  ];
}

/** Injected seams for `handleDelegate` (tests): how the relay's key is resolved. */
export interface DelegateDeps {
  relayKey?: RelayKeyDeps;
}

export async function handleDelegate(config: CliConfig, deps: DelegateDeps = {}): Promise<void> {
  const motebitId = requireMotebitId(loadFullConfig());

  const prompt = config.positionals.slice(1).join(" ");
  if (!prompt) {
    console.error('Usage: motebit delegate "<prompt>" [--capability web_search] [--target <id>]');
    process.exit(1);
  }

  // --plan: multi-agent orchestration via PlanEngine
  if (config.plan) {
    await handleDelegatePlan(config, motebitId, prompt);
    return;
  }

  // --sovereign --budget is a spend ceiling. Parse it BEFORE any key use:
  // `getRelayAuthHeaders` below unlocks the identity key and signs a token,
  // and `resolveRelayKey` can write the pins file. A supplied value that is
  // not an exact decimal-dollar amount refuses; it never becomes "no ceiling".
  let budgetMicro: number | undefined;
  if (config.sovereign && config.budget != null) {
    const { parseDollarsToMicro } = await import("@motebit/protocol");
    const parsed = parseDollarsToMicro(config.budget);
    if (parsed == null) {
      console.error(
        `--budget ${JSON.stringify(config.budget)} is not a dollar amount (digits with up to 6 decimals, e.g. 0.50; no sign, $, exponent or spaces). Nothing was unlocked or sent.`,
      );
      process.exit(1);
    }
    budgetMicro = parsed;
  }

  // --sovereign pays a worker from your wallet, so the worker is named, never
  // found: discovery order (or a mispriced listing) must not choose who is
  // paid. And a pin overrides ranking, never your block. Both refusals run
  // BEFORE any key use (`getRelayAuthHeaders`, `loadActiveSigningKey`). The
  // trust store opened here is the one the paid-intent ledger uses below.
  let sovereignDb: Awaited<ReturnType<typeof openMotebitDatabase>> | undefined;
  if (config.sovereign) {
    if (config.target == null || config.target === "") {
      console.error(
        "`delegate --sovereign` pays a worker from your wallet, so it needs `--target <motebit_id>` — find one with `motebit`, then `/discover <capability>`. Nothing was unlocked or sent.",
      );
      process.exit(1);
    }
    sovereignDb = await openMotebitDatabase(getDbPath(config.dbPath));
    const trust = await sovereignDb.agentTrustStore.getAgentTrust(motebitId, config.target);
    if (trust?.trust_level === AgentTrustLevel.Blocked) {
      sovereignDb.close();
      console.error(
        `Worker ${config.target} is blocked in your trust ledger — unblock it first to hire it. Nothing was unlocked or sent.`,
      );
      process.exit(1);
    }
  }

  const relayUrl = getRelayUrl(config);
  const headers = await getRelayAuthHeaders(config, relayUrl, {
    aud: "task:submit",
    json: true,
  });

  const capability = config.capability ?? "web_search";
  let targetMotebitId = config.target;

  // --sovereign: pay the worker directly from the sovereign Solana wallet —
  // single-step paid P2P delegation (#423). This path NEVER falls back to
  // relay-custody: every missing prerequisite refuses loudly with its remedy
  // (the pre-fix behavior silently ignored the flag, hit the empty virtual
  // account, and misdirected a funded sovereign user to `motebit fund`).
  if (config.sovereign) {
    const fullConfig = loadFullConfig();
    // The key THIS relay proved, from the per-relay record — one answer per
    // process (`relay-pins.ts`). A key recorded for another relay is never
    // used here: the fee leg's treasury derives from it.
    const relayKey = await resolveRelayKey(relayUrl, deps.relayKey);
    if (relayKey.status !== "key") {
      console.error(
        `Sovereign delegation requires a pinned relay key for ${sanitizeRelayText(relayUrl)} (the fee leg's treasury derives from it).`,
      );
      console.error(relayKeyRemedy(relayKey, relayUrlSource(config, fullConfig)));
      process.exit(1);
    }
    const { loadActiveSigningKey } = await import("../identity.js");
    let signing: { privateKey: Uint8Array };
    try {
      signing = await loadActiveSigningKey(fullConfig, {
        promptLabel: "Passphrase (for sovereign wallet): ",
      });
    } catch (err: unknown) {
      console.error(
        `Sovereign delegation requires identity keys: ${sanitizeRelayText(err instanceof Error ? err.message : String(err))}`,
      );
      process.exit(1);
    }
    const { createSolanaWalletRail } = await import("@motebit/wallet-solana");
    const rail = createSolanaWalletRail({
      rpcUrl: config.solanaRpcUrl ?? "https://api.mainnet-beta.solana.com",
      identitySeed: signing.privateKey,
    });
    const buildP2pPayment = rail.buildP2pPayment?.bind(rail);
    if (buildP2pPayment == null) {
      console.error("The sovereign rail cannot build atomic P2P payments on this platform.");
      process.exit(1);
    }
    const { resolveAndSubmitP2pDelegation, PaidIntentLedger, p2pPaymentConfirmerOf } =
      await import("@motebit/runtime");
    const { fromMicro } = await import("@motebit/protocol");
    // The durable paid-intent ledger (#874) — the same store the REPL's
    // runtime reads. Without it this path was the one paid door with no
    // interlock at all: it could re-buy work whose result another session
    // was still owed, and a payment it made whose result never arrived
    // was forgotten the moment the process exited.
    const ledgerDb = sovereignDb ?? (await openMotebitDatabase(getDbPath(config.dbPath)));
    const paidIntentLedger = new PaidIntentLedger(ledgerDb.paidIntentStore, motebitId);
    const mintToken = async (aud?: TokenAudience): Promise<string> => {
      const h = await getRelayAuthHeaders(config, relayUrl, {
        aud: aud ?? "task:submit",
        json: true,
      });
      return (h["Authorization"] ?? "").replace("Bearer ", "");
    };

    console.log(
      `Delegating (sovereign P2P) ${targetMotebitId != null ? `to ${targetMotebitId.slice(0, 12)}...` : `— discovering a payable "${capability}" worker`}`,
    );
    const result = await resolveAndSubmitP2pDelegation({
      motebitId,
      syncUrl: relayUrl,
      authToken: mintToken,
      prompt,
      capability,
      ...(targetMotebitId != null ? { targetWorkerId: targetMotebitId } : {}),
      // Asked again by the payer, before any network read: a block written
      // between the check above and now still refuses.
      isWorkerBlocked: async (workerId: string) =>
        (await ledgerDb.agentTrustStore.getAgentTrust(motebitId, workerId))?.trust_level ===
        AgentTrustLevel.Blocked,
      relayPublicKeyHex: relayKey.key,
      buildP2pPayment,
      // #885: a builder that throws is not proof nothing moved — the rail's
      // read-only lookup decides, and "unknown" never pays again.
      ...(p2pPaymentConfirmerOf(rail) != null
        ? { confirmP2pPayment: p2pPaymentConfirmerOf(rail) }
        : {}),
      ...(config.payNewAgents ? { acknowledgeNoHistoryRisk: true } : {}),
      // `--budget` is a hard pre-broadcast ceiling over worker + fee legs,
      // validated above before any key use.
      ...(budgetMicro != null ? { maxTotalMicro: budgetMicro } : {}),
      logger: { warn: (m, ctx) => console.error(`  warn: ${m}`, ctx ?? "") },
      paidIntentLedger,
    });
    ledgerDb.close();

    if (!result.ok) {
      console.error(
        `Sovereign delegation failed (${result.error.code}): ${sanitizeRelayText(result.error.message)}`,
      );
      const settled = result.error.settledPayment;
      const unconfirmed = result.error.unconfirmedPayment;
      if (
        (result.error.code === "payment_not_admitted" ||
          result.error.code === "payment_admission_unconfirmed") &&
        settled != null
      ) {
        // #885: paid, and no relay task is confirmed — nothing to fetch by
        // id, and a second run would pay again.
        console.error(
          `The payment went out (tx ${settled.txHash}), but ` +
            (result.error.code === "payment_not_admitted"
              ? `the relay refused the task. `
              : `the relay has not confirmed admitting the task (it may have). `) +
            `Do not run this again — it would pay a second time. The payment is recorded as ` +
            `${settled.taskId}; after reconciling it, run \`motebit\`, then ` +
            `/result dismiss ${settled.taskId}`,
        );
      } else if (result.error.code === "payment_status_unknown") {
        console.error(
          `The payment may have left your wallet — check its history before paying this worker ` +
            `again.` +
            (unconfirmed?.ledgerId != null
              ? ` It is recorded as ${unconfirmed.ledgerId}; once reconciled, run \`motebit\`, ` +
                `then /result dismiss ${unconfirmed.ledgerId}`
              : ""),
        );
      } else if (settled != null && result.error.code !== "intent_already_paid") {
        // Paid, not delivered: the recovery is a free read, never a re-hire.
        console.error(
          `The payment settled (tx ${settled.txHash}); only the result did not arrive. ` +
            `Fetch it later for free: run \`motebit\`, then /result ${settled.taskId}`,
        );
      }
      if (result.error.code === "p2p_ineligible" && !config.payNewAgents) {
        console.error(
          "Hint: a pair with no trust history needs `--pay-new-agents` (cold-start acknowledgment).",
        );
      }
      for (const line of describeSovereignDelegationRefusal(result.error)) console.error(line);
      process.exit(1);
    }

    const r = result.receipt;
    if (r.status === "completed") {
      console.log(`\n--- Result ---\n`);
      console.log(r.result);
      console.log();
      if (r.tools_used != null && r.tools_used.length > 0) {
        console.log(`Tools: ${r.tools_used.join(", ")}`);
      }
    } else {
      console.log(`Task ${r.status}: ${r.result || "(no result)"}`);
    }
    const s = result.settlement;
    if (s != null && s.paidMicro != null && s.feeMicro != null && s.txHash != null) {
      console.log(
        `Paid: $${fromMicro(s.paidMicro).toFixed(4)} to worker + $${fromMicro(s.feeMicro).toFixed(4)} fee (tx ${s.txHash.slice(0, 12)}…)`,
      );
    }
    // #885: a second payment from this hire, or a payment record that could
    // not be written — never only a log line.
    if (s?.notice != null) console.error(`Warning: ${s.notice}`);
    return;
  }

  // Discover a worker if no target specified
  if (!targetMotebitId) {
    try {
      const maxBudget = config.budget ? parseFloat(config.budget) : 10;
      // Candidate discovery verifies `market:query` (#827: the `task:submit`
      // headers were refused without a master token).
      const discoverHeaders = await getRelayAuthHeaders(config, relayUrl, {
        aud: "market:query",
      });
      const discoverRes = await fetch(
        `${relayUrl}/api/v1/market/candidates?capability=${encodeURIComponent(capability)}&max_budget=${maxBudget}&limit=5`,
        { headers: discoverHeaders },
      );
      if (!discoverRes.ok) {
        const text = await discoverRes.text();
        console.error(`Discovery failed (${discoverRes.status}): ${sanitizeRelayText(text)}`);
        process.exit(1);
      }
      const discoverData = (await discoverRes.json()) as {
        candidates: Array<{
          motebit_id: string;
          composite: number;
          pricing?: Array<{ capability: string; unit_cost: number }>;
          description?: string;
          selected?: boolean;
        }>;
      };
      const candidates = discoverData.candidates ?? [];
      if (candidates.length === 0) {
        console.error(`No agents found with capability "${capability}". Is a worker running?`);
        process.exit(1);
      }
      const best = candidates.find((c) => c.selected) ?? candidates[0]!;
      targetMotebitId = best.motebit_id;
      const price = best.pricing?.find((p) => p.capability === capability)?.unit_cost;
      console.log(
        `Found worker: ${targetMotebitId.slice(0, 12)}...` +
          (price != null ? ` ($${price.toFixed(4)}/request)` : "") +
          (best.description ? ` — ${best.description}` : ""),
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`Discovery error: ${sanitizeRelayText(msg)}`);
      process.exit(1);
    }
  }

  // Submit task
  let taskId: string;
  try {
    console.log(`Delegating to ${targetMotebitId.slice(0, 12)}...`);
    const submitRes = await fetch(`${relayUrl}/agent/${targetMotebitId}/task`, {
      method: "POST",
      headers: { ...headers, "Idempotency-Key": crypto.randomUUID() },
      body: JSON.stringify({
        prompt,
        submitted_by: motebitId,
        required_capabilities: [capability],
        // The worker this delegation is FOR, named as well as addressed: the
        // relay pins an explicit `target_agent` (equal to the path agent)
        // whatever token carries the request — the task is executed by this
        // worker or by no one, never re-routed while it is offline.
        target_agent: targetMotebitId,
      }),
    });
    if (submitRes.status === 402) {
      const worker = targetMotebitId === motebitId ? "self" : "other";
      for (const line of describeDelegateSubmit402(await submitRes.text(), "direct", worker)) {
        console.error(line);
      }
      process.exit(1);
    }
    if (!submitRes.ok) {
      const text = await submitRes.text();
      console.error(`Task submission failed (${submitRes.status}): ${sanitizeRelayText(text)}`);
      process.exit(1);
    }
    const submitData = (await submitRes.json()) as { task_id: string };
    taskId = submitData.task_id;
    console.log(`Task submitted: ${taskId.slice(0, 12)}...`);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Task submission error: ${sanitizeRelayText(msg)}`);
    process.exit(1);
  }

  // Poll for result (60s max, 2s intervals)
  const POLL_INTERVAL_MS = 2000;
  const MAX_POLLS = 30;
  process.stdout.write("Waiting");

  for (let poll = 0; poll < MAX_POLLS; poll++) {
    await new Promise<void>((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    try {
      // `task:query`, minted per poll (#827: the `task:submit` headers were
      // refused on every poll without a master token).
      const pollHeaders = await getRelayAuthHeaders(config, relayUrl, { aud: "task:query" });
      const pollRes = await fetch(`${relayUrl}/agent/${targetMotebitId}/task/${taskId}`, {
        headers: pollHeaders,
      });
      if (!pollRes.ok) {
        process.stdout.write(".");
        continue;
      }
      const pollData = (await pollRes.json()) as {
        task: { status: string };
        receipt: {
          status: string;
          result: string;
          motebit_id: string;
          tools_used?: string[];
          completed_at?: number;
          submitted_at?: number;
        } | null;
      };
      if (pollData.receipt != null) {
        console.log(); // newline after dots
        const r = pollData.receipt;
        if (r.status === "completed") {
          console.log(`\n--- Result ---\n`);
          console.log(r.result);
          console.log();
          if (r.tools_used && r.tools_used.length > 0) {
            console.log(`Tools: ${r.tools_used.join(", ")}`);
          }
          if (r.submitted_at != null && r.completed_at != null) {
            const latency = r.completed_at - r.submitted_at;
            console.log(`Latency: ${latency}ms`);
          }
        } else {
          console.log(`Task ${r.status}: ${r.result || "(no result)"}`);
        }
        return;
      }
      process.stdout.write(".");
    } catch {
      process.stdout.write(".");
    }
  }
  console.log("\nTask timed out after 60s. The worker may still be running.");
  // The poll route needs a signed `task:query` token — the bare curl this
  // used to print could only ever 401 (#874). `/result` mints the token;
  // this path files the task under the worker, so the owner id rides along.
  console.log(
    `Fetch the result later (free, read-only): run \`motebit\`, then /result ${taskId} ${targetMotebitId}`,
  );
}

// ---------------------------------------------------------------------------
// HTTP-polling step delegation (`delegate --plan`, relay mode)
// ---------------------------------------------------------------------------
//
// The adapter itself moved into the runtime (design runtime-relay-binding 4b
// §3.4: `runtime.createPollingDelegationAdapter()`), built from the binding
// `delegate --plan` makes: the URL and token come from that binding per
// request, the submit token is minted per submission, and unbind aborts it.
// What stays here is the CLI's own words for a 402.

/** The owner-facing text of a `--plan` step's 402 refusal (the remedy table). */
export function planStep402Remedy(responseText: string): string {
  return describeDelegateSubmit402(responseText, "plan", "unknown").join(" ");
}
