// --- Daemon mode and MCP server mode ---

import * as fs from "node:fs";
import type { TokenAudience } from "@motebit/sdk";
import * as path from "node:path";
import {
  MotebitRuntime,
  NullRenderer,
  CommandReplayGuard,
  type CommandReplayStore,
  cmdSelfTest,
  PLANNING_TASK_ROUTER,
  createRelayCapabilitiesFetcher,
  servedToolNames,
  TaskClaimCoordinator,
  AGENT_COMMAND_SEALED_CAPABILITY,
} from "@motebit/runtime";
import type { MintToken, RuntimeConfig } from "@motebit/runtime";
import { attachedServePrincipalDeps, servePrincipalDeps } from "./serve-deps.js";
import { buildHardwareVerifiers } from "@motebit/verify";
import { embedText } from "@motebit/memory-graph";

import type { MotebitPersonalityConfig } from "@motebit/ai-core";
import { DEFAULT_CONFIG } from "@motebit/ai-core";
import { openMotebitDatabase } from "@motebit/persistence";
import { sanitizeRelayText, WebSocketEventStoreAdapter } from "@motebit/sync-engine";
import type { AgentTask, ToolDefinition, ToolHandler } from "@motebit/sdk";
import {
  EventType,
  RiskLevel,
  SensitivityLevel,
  AgentTaskStatus,
  DeviceCapability,
  isSensitivityLevel,
  maxSensitivity,
} from "@motebit/sdk";
import { mintAudienceToken, verifySignedToken, secureErase } from "@motebit/encryption";
import { verify, identityVerifyOutcome, governanceToPolicyConfig } from "@motebit/identity-file";
import { McpServerAdapter, assertOwnerPrincipal } from "@motebit/mcp-server";
import { MemoryClass } from "@motebit/policy";
import type { GrantSpendStore } from "@motebit/policy";
import type {
  MotebitServerDeps,
  McpServerConfig as McpServerAdapterConfig,
  ServedPrincipal,
} from "@motebit/mcp-server";
import { PlanEngine } from "@motebit/planner";
import { bindRelayForCapabilitiesRead } from "./capabilities-relay-binding.js";
import { GoalScheduler } from "./scheduler.js";
import { applyMotebitYaml, resolveYamlPath } from "./subcommands/up.js";
import { formatDiagnostic } from "./yaml-config.js";
import type { CliConfig } from "./args.js";
import { loadFullConfig, extractPersonality } from "./config.js";
import { applyLaunchProvider } from "./provider-config.js";
import { createRunLedgerReader } from "./run-ledger-reader.js";
import { LIVENESS_SESSION_GAP_MS } from "./runtime-coverage.js";
import {
  commandKeyFrom,
  handleRelayCommandFrame,
  type RelayCommandFrame,
} from "./relay-command-frame.js";
import { loadActiveSigningKey, IdentityKeyError } from "./identity.js";
import { createDirectTaskHandler } from "./direct-task-handler.js";
import { createGrantPresenter, daemonGrantRelayUrls } from "./subcommands/grant.js";
import { registerWithRelay, type RelayRegistrationHandle } from "./relay-registration.js";
import { createRelaySyncSocket, SYNC_PAUSED_LINE } from "./relay-sync-socket.js";
import { cliRuntimeConfig, daemonRelay } from "./sync-configured.js";
import { createDaemonRelaySync } from "./daemon-relay-sync.js";
import { startRunEventSync, startServeEventSync, type CliEventPush } from "./cli-event-push.js";
import { enrollOnAnnounce } from "./machine-roster.js";
import { taskResultBearer } from "./task-result-bearer.js";
import { operatorTokenFor, type OperatorTokenSources } from "./relay-operator-token.js";
import {
  electAttachOrCoordinate,
  electCoordinatorRole,
  wireBridgedOrgans,
} from "./runtime-host.js";
import {
  getDbPath,
  createProvider,
  buildToolRegistry,
  buildStorageAdapters,
  deriveGovernanceForRuntime,
} from "./runtime-factory.js";

/**
 * The runtime config both daemons (`motebit run`, `motebit serve`) build.
 * The grant spend store is a REQUIRED argument, not an optional field: a
 * daemon is the unattended process a standing grant spends through, and the
 * runtime's in-memory default re-arms the money meter's window and LIFETIME
 * ceilings on every restart (#436 finding 6). Pass the daemon's own MoteDb
 * `grantSpendStore` (the persistent `SqliteGrantSpendStore`), the same store
 * the REPL wires in `runtime-factory.ts`. It is passed as a `grantSpendStore`
 * property so `check-money-authority` (assertion 7) sees it at the call.
 */
export function daemonRuntimeConfig(
  base: Omit<RuntimeConfig, "syncConfigured" | "grantSpendStore">,
  relay: Parameters<typeof cliRuntimeConfig>[1],
  durable: { grantSpendStore: GrantSpendStore },
): RuntimeConfig {
  return cliRuntimeConfig({ ...base, grantSpendStore: durable.grantSpendStore }, relay);
}

/**
 * Per-process replay memory for remote commands. The daemon is the only
 * surface the relay routes the mutating verbs to, so this is where a
 * replayed envelope has to be caught.
 */
const commandReplayGuard = new CommandReplayGuard();

/**
 * The operator-token sources each daemon has always honoured, kept exactly:
 * `motebit run` reads the flag then the `sync` variable, `motebit serve` the
 * flag then the `api` variable. Neither starts reading the other's.
 */
const RUN_TOKEN_SOURCES: OperatorTokenSources = ["flag", "sync"];
const SERVE_TOKEN_SOURCES: OperatorTokenSources = ["flag", "api"];

/**
 * Point the guard at this machine's shared store once the database is
 * open. Both `motebit run` and `motebit serve` announce
 * `unattended_runtime`, and the relay may route a command to either —
 * so a replay must be visible to whichever process receives it.
 */
function useSharedReplayMemory(moteDb: { commandReplayStore: CommandReplayStore }): void {
  sharedReplayGuard = new CommandReplayGuard(600_000, moteDb.commandReplayStore);
}
let sharedReplayGuard: CommandReplayGuard | null = null;
const replayGuard = (): CommandReplayGuard => sharedReplayGuard ?? commandReplayGuard;

export async function handleRun(config: CliConfig): Promise<void> {
  const explicitIdentity = config.identity != null && config.identity !== "";
  const identityPath = explicitIdentity
    ? path.resolve(config.identity!)
    : path.resolve("motebit.md");

  let identityContent: string;
  try {
    identityContent = fs.readFileSync(identityPath, "utf-8");
  } catch {
    // Daemon mode requires a signed motebit.md (governance fields are
    // read from it, which aren't stored in the CLI config). If the user
    // passed --identity <path> they need that specific file; if they
    // didn't, point at the export path off their interactive identity.
    if (explicitIdentity) {
      console.error(`Error: cannot read identity file: ${identityPath}`);
    } else {
      console.error(
        `No identity file at ${identityPath}.\n` +
          "  `motebit run` is daemon mode and needs a signed motebit.md.\n" +
          "  If you have an interactive identity already: run `motebit export`\n" +
          "  to write one, then `motebit run --identity <path>`.\n" +
          "  If you haven't set up yet: run `motebit` (no arguments) first.",
      );
    }
    process.exit(1);
  }

  // Verify signature
  const verifyResult = await verify(identityContent, { expectedType: "identity" });
  const verifyOutcome = identityVerifyOutcome(verifyResult);
  if (verifyResult.type !== "identity" || !verifyOutcome.valid || !verifyResult.identity) {
    console.error(`Error: identity file is not intact (signature or succession chain).`);
    const msg = verifyOutcome.error;
    if (msg) console.error(`  ${sanitizeRelayText(msg)}`);
    process.exit(1);
  }

  const identity = verifyResult.identity;
  const gov = identity.governance;

  // Fail-closed: require all three governance thresholds before starting daemon mode.
  // Without explicit thresholds, the daemon cannot make safe auto-allow / deny decisions.
  const requiredFields = ["max_risk_auto", "require_approval_above", "deny_above"] as const;
  for (const field of requiredFields) {
    if (!gov[field]) {
      console.error(
        `Error: motebit.md governance.${field} is missing or empty. All three governance thresholds are required for daemon mode.`,
      );
      process.exit(1);
    }
  }

  // Derive policy from governance -- parseRiskLevel throws on invalid values
  const policyConfig = governanceToPolicyConfig(gov);
  const { maxRiskAuto, denyAbove } = policyConfig;

  // Force operator mode from governance
  config.operator = policyConfig.operatorMode;

  const fullConfig = loadFullConfig();
  const personalityConfig: MotebitPersonalityConfig = {
    ...DEFAULT_CONFIG,
    ...extractPersonality(fullConfig),
  };

  // Same derivation as the interactive CLI (#654 cold review): a persisted
  // default_provider flip re-derives an implicit model, and a default_model
  // from another provider era yields — never the BYOK default onto proxy.
  // An explicit --model the provider would not serve fails at start (#654 R3).
  const launchError = applyLaunchProvider(config, personalityConfig, process.argv, (line) =>
    console.log(line),
  );
  if (launchError != null) {
    console.error(`Error: ${launchError}`);
    process.exit(1);
  }

  const motebitId = identity.motebit_id;

  // Build tool registry
  const runtimeRef: { current: MotebitRuntime | null } = { current: null };
  const toolRegistry = buildToolRegistry(config, runtimeRef);

  // Runtime-host election — single-instance enforcement (daemon-desktop
  // unification, increment 2). The daemon is a coordinator by role: if
  // another motebit process already coordinates this machine, refuse
  // honestly instead of running a second authority over the same
  // identity key and database.
  const runtimeHostServer = await electCoordinatorRole(fullConfig, motebitId, runtimeRef);

  const mcpServers = (fullConfig.mcp_servers ?? []).map((s) => ({
    ...s,
    trusted: (fullConfig.mcp_trusted_servers ?? []).includes(s.name),
  }));

  // Create runtime with governance-derived policy. The signed identity file
  // is the source of truth for approval thresholds (maxRiskAuto /
  // requireApprovalAbove / denyAbove). The config.json `governance` block
  // fills in the memory-governance and budget slices that the identity file
  // does not carry — absent means DEFAULT_GOVERNANCE_CONFIG.
  const dbPath = getDbPath(config.dbPath);
  const moteDb = await openMotebitDatabase(dbPath);
  useSharedReplayMemory(moteDb);
  const provider = createProvider(config, personalityConfig);
  const governance = deriveGovernanceForRuntime(fullConfig.governance);

  // The relay this daemon syncs with. Fallback chain: CLI arg > env var >
  // config file. Decided before the runtime: its `syncConfigured` reads it.
  const relay = daemonRelay(config, fullConfig, "run");
  const syncUrl = relay.syncUrl;
  const runtime = new MotebitRuntime(
    // #962: `syncConfigured` is decided by `cliRuntimeConfig`, last.
    daemonRuntimeConfig(
      {
        motebitId,
        mcpServers,
        policy: {
          operatorMode: config.operator,
          maxRiskLevel: maxRiskAuto,
          requireApprovalAbove: policyConfig.requireApprovalAbove,
          denyAbove: policyConfig.denyAbove,
          pathAllowList: config.allowedPaths,
          budget: governance.policyBudget,
        },
        memoryGovernance: governance.memoryGovernance,
        taskRouter: PLANNING_TASK_ROUTER,
        // This motebit's identity key: a standing grant authorizes spending
        // only when this identity signed it.
        ...(fullConfig.device_public_key
          ? { identityPublicKeyHex: fullConfig.device_public_key }
          : {}),
      },
      relay,
      // The persistent spend store: the meter's ceilings survive a restart.
      { grantSpendStore: moteDb.grantSpendStore },
    ),
    {
      storage: buildStorageAdapters(moteDb),
      renderer: new NullRenderer(),
      ai: provider,
      tools: toolRegistry,
    },
  );
  runtimeRef.current = runtime;
  // Bridged organs (an attached desktop's computer-use) surface as
  // policy-gated tools in this coordinator's registry; synced across
  // frontend attach/disconnect.
  wireBridgedOrgans(runtimeHostServer, runtime);

  await runtime.init();

  // Advertise full CLI/desktop capabilities. Kept in step with the
  // WebSocket announcement below — routing reads only the WS set, but
  // two lists disagreeing about what this process IS is how the next
  // reader picks the wrong one.
  runtime.setLocalCapabilities([
    DeviceCapability.StdioMcp,
    DeviceCapability.HttpMcp,
    DeviceCapability.FileSystem,
    DeviceCapability.Keyring,
    DeviceCapability.Background,
    DeviceCapability.UnattendedRuntime,
    DeviceCapability.RunLedger,
  ]);

  // The goal daemon is ONE executor across restarts. Without a stable
  // id, every restart re-honors an active halt and appends another
  // acknowledgement, so a night of three restarts reports three
  // processes stopped on a machine that ran one.
  runtime.setHaltExecutorId(`run@${fullConfig.device_id ?? "unknown"}`);
  // The return view's source. Only this process holds the ledger, so
  // only it can answer "what happened while I was away" — asked from
  // the phone, or anywhere else the consent root reaches.
  runtime.setRunLedgerReader(createRunLedgerReader(moteDb, motebitId));

  // Start goal scheduler
  const goals = moteDb.goalStore.list(motebitId);
  // One liveness session per PROCESS RUN: a restart opens a new row
  // rather than editing the last, so the seam between them stays
  // visible instead of being smoothed over by a bumped timestamp. The
  // scheduler only says it is awake; this closure knows which device
  // and which executor "awake" refers to.
  // A SLEEP is a gap, even though the process never died.
  //
  // Closing a laptop lid does not restart `motebit run`: the process
  // survives and its interval simply stops firing, then fires again on
  // resume. Touching the same row there stretches `last_seen_at` from
  // 01:00 to 09:00 with `started_at` unchanged, so eight hours of sleep
  // read back as eight hours of continuous uptime — and the record
  // built to show that gap reports its opposite.
  //
  // So a tick that arrives long after the last one OPENS A NEW SESSION
  // rather than extending the old. The seam between them is the gap,
  // and it is detected here, at write time, by the only party that can
  // tell: whoever noticed that time passed without a tick.
  let session: { id: string; lastSeen: number } | null = null;
  const liveness = {
    awake: (at: number): void => {
      // A clock that steps BACKWARD is a new session, not a continuation.
      //
      // `at - lastSeen <= gap` is true for negative deltas, so an NTP
      // correction or a VM resume kept touching the same row with an
      // earlier timestamp — leaving `last_seen_at < started_at`, an
      // inverted interval that makes a window report downtime over time
      // the machine was awake, or drops the running session from the
      // read entirely.
      const delta = at - (session?.lastSeen ?? 0);
      const continuous = session != null && delta >= 0 && delta <= LIVENESS_SESSION_GAP_MS;
      if (continuous && session != null) {
        moteDb.runtimeLivenessStore.touch(session.id, at);
        session.lastSeen = at;
        return;
      }
      const id = crypto.randomUUID();
      moteDb.runtimeLivenessStore.open({
        session_id: id,
        motebit_id: motebitId,
        device_id: loadFullConfig().device_id ?? "unknown",
        executor: "run",
        at,
      });
      session = { id, lastSeen: at };
    },
  };

  const scheduler = new GoalScheduler(
    runtime,
    moteDb.goalStore,
    moteDb.approvalStore,
    moteDb.goalOutcomeStore,
    moteDb.goalRunStore,
    moteDb.toolAuditSink,
    motebitId,
    denyAbove,
    liveness,
  );
  scheduler.setPlanEngine(new PlanEngine(moteDb.planStore), moteDb.planStore);
  scheduler.start();

  console.log(
    `Daemon running. motebit_id: ${motebitId.slice(0, 8)}... Goals: ${goals.length}. Policy: max_risk_auto=${RiskLevel[maxRiskAuto]}, deny_above=${RiskLevel[denyAbove]}`,
  );

  // ── motebit.yaml hot-reload ────────────────────────────────────────────
  //
  // If a motebit.yaml exists (in cwd or walking up to root), watch it and
  // re-apply on change. The scheduler re-reads goals each tick (60s), so
  // no IPC is needed — mutating the DB is sufficient for it to pick up
  // adds/updates.
  //
  // Safety: watcher never prunes. Editors sometimes replace-on-save with a
  // transient empty file (vim's `:w` on some plugins), which would otherwise
  // trigger a flood of false deletes. Explicit `motebit up --prune` remains
  // the only path that deletes.
  const watchedYaml = resolveYamlPath(undefined);
  let yamlDebounce: ReturnType<typeof setTimeout> | null = null;
  let yamlApplyInFlight = false;
  if (watchedYaml != null) {
    console.log(`Watching ${watchedYaml} — changes will re-apply automatically.`);
    try {
      fs.watch(watchedYaml, () => {
        if (yamlDebounce) clearTimeout(yamlDebounce);
        yamlDebounce = setTimeout(() => {
          void (async () => {
            if (yamlApplyInFlight) return;
            yamlApplyInFlight = true;
            try {
              const result = await applyMotebitYaml({
                yamlPath: watchedYaml,
                motebitId,
                dbPath: config.dbPath,
                prune: false,
                dryRun: false,
              });
              if (result.kind === "parse_error") {
                for (const d of result.diagnostics) {
                  console.error(formatDiagnostic(d));
                }
                return;
              }
              const { add, update, prune } = result.plan;
              const changed = add.length + update.length;
              if (changed === 0 && !result.plan.configUnchanged) {
                console.log("motebit.yaml: config updated");
              } else if (changed === 0 && prune.length === 0) {
                // True no-op — editor saved without changing content.
                return;
              } else {
                const parts: string[] = [];
                if (add.length > 0) parts.push(`${add.length} add`);
                if (update.length > 0) parts.push(`${update.length} update`);
                if (prune.length > 0)
                  parts.push(`${prune.length} removed (run 'motebit up --prune' to delete)`);
                console.log(`motebit.yaml: ${parts.join(", ")}`);
              }
            } catch (err: unknown) {
              const msg = err instanceof Error ? err.message : String(err);
              console.error(`motebit.yaml reload error: ${sanitizeRelayText(msg)}`);
            } finally {
              yamlApplyInFlight = false;
            }
          })();
        }, 200);
      });
    } catch (err: unknown) {
      // fs.watch errors on some filesystems (e.g., NFS). Non-fatal — the
      // user can still run `motebit up` by hand.
      const msg = err instanceof Error ? err.message : String(err);
      console.log(`(hot-reload unavailable: ${sanitizeRelayText(msg)}; use 'motebit up' manually)`);
    }
  }

  // Wire agent task handler via WebSocket (if sync URL configured — `syncUrl` above)
  let wsAdapter: WebSocketEventStoreAdapter | null = null;
  let daemonRegistration: RelayRegistrationHandle | undefined;
  let runEventPush: CliEventPush | undefined;
  let privKeyBytes: Uint8Array | undefined;

  if (syncUrl != null && syncUrl !== "") {
    // The operator token, only when it is bound to THIS relay
    // (`relay-operator-token.ts`); every use below sends it to
    // `operator.relayUrl`. Unbound or unset: each use behaves as with none.
    const operator = operatorTokenFor(syncUrl, RUN_TOKEN_SOURCES, config);

    // Derive private key for signing execution receipts
    const deviceId = fullConfig.device_id ?? "unknown";

    try {
      const loaded = await loadActiveSigningKey(fullConfig, {
        promptLabel: "Passphrase (for agent signing): ",
      });
      privKeyBytes = loaded.privateKey;
    } catch (err) {
      if (err instanceof IdentityKeyError) {
        console.log(
          `Warning: agent tasks disabled (${err.kind}: ${sanitizeRelayText(err.message)}). → ${err.remedy}`,
        );
      } else {
        console.log(
          `Warning: could not decrypt private key — agent tasks disabled (${sanitizeRelayText(err instanceof Error ? err.message : String(err))})`,
        );
      }
    }

    // The WebSocket for real-time task dispatch is built below by
    // `createRelaySyncSocket`, which mints a fresh signed sync token on
    // EVERY (re)connect (#820) — a token minted once here expired after
    // five minutes, and every later reconnect was refused for good.

    // The relay sync wiring (#927, #928): credentials per request, and E2E
    // whenever the identity key opened — this path pushed plaintext events
    // and plans through bare HTTP adapters while holding the key. One
    // function, shared with `serve` and under test (daemon-relay-sync.ts).
    const relaySync = await createDaemonRelaySync({
      ...(operator !== undefined
        ? { syncUrl: operator.relayUrl, configuredToken: operator.token }
        : { syncUrl }),
      motebitId,
      deviceId: fullConfig.device_id ?? undefined,
      privateKey: () => privKeyBytes,
    });
    // No identity key ⇒ no sync key ⇒ nothing is built: no socket, no
    // event push, no plan sync, no HTTP fallback. The daemon runs its goals
    // locally and holds no relay socket, so a remote command is answered
    // "nothing delivered" by the relay. It used to sync in plaintext.
    if (relaySync == null) {
      console.log(SYNC_PAUSED_LINE);
    } else {
      const eventTransport = relaySync.transport;

      const cliCapabilities = [
        DeviceCapability.StdioMcp,
        DeviceCapability.HttpMcp,
        DeviceCapability.FileSystem,
        DeviceCapability.Keyring,
        DeviceCapability.Background,
        // The daemon wires the durable halt + approval stores, so it can
        // honor a stop and decide a queued approval. The relay routes
        // those verbs by it.
        DeviceCapability.UnattendedRuntime,
        // And this is the process that FIRES goals, so the run ledger is
        // its own record. `motebit serve` announces the capability above
        // and not this one — it can be stopped, and it has nothing to
        // report. Announced here and nowhere else.
        DeviceCapability.RunLedger,
        // It opens and answers sealed commands (spec/signed-request-envelope-v1.md
        // §11); the relay routes a sealed request only to a peer saying so.
        AGENT_COMMAND_SEALED_CAPABILITY,
      ];

      const socket = createRelaySyncSocket({
        ...(operator !== undefined
          ? { syncUrl: operator.relayUrl, fallbackToken: operator.token }
          : { syncUrl }),
        motebitId,
        // Declared, not invented. The relay groups peers by machine to
        // decide whether two unattended runtimes share a database; without
        // this it assigns a random id per connection and reads this
        // process and `motebit serve` as two separate machines.
        deviceId: fullConfig.device_id ?? undefined,
        // Read at each mint. Shutdown zero-fills the key AND drops this
        // reference, so a reconnect after it falls back instead of minting
        // from zeroed bytes (the source also refuses an all-zero key).
        privateKey: () => privKeyBytes,
        onMintError: (err: unknown) => {
          console.warn(
            `Warning: could not mint a relay sync token (${sanitizeRelayText(err instanceof Error ? err.message : String(err))}) — connecting with the configured token instead`,
          );
        },
        capabilities: cliCapabilities,
        encKey: relaySync.encKey,
        httpFallback: eventTransport.remote,
        localStore: moteDb.eventStore,
      });
      if (socket == null) throw new Error("the keyed relay socket was not built with its key");
      wsAdapter = socket;

      // Handle agent task requests and proposal events
      if (privKeyBytes) {
        const privateKey = privKeyBytes;
        // One task, one body: every serving body of this identity receives the
        // broadcast; only the one the relay grants runs it (task-claim.ts).
        const taskClaims = new TaskClaimCoordinator({
          send: (frame) => wsAdapter!.sendRaw(frame),
          onEvent: (e) => {
            if (e.kind === "rejected" && e.reason !== "already_claimed") {
              console.log(
                `Agent task ${e.taskId.slice(0, 8)}... not claimed: ${sanitizeRelayText(e.reason)}`,
              );
            } else if (e.kind === "grant_timeout") {
              console.log(`Agent task ${e.taskId.slice(0, 8)}... claim unanswered — dropped`);
            }
          },
        });
        wsAdapter.onCustomMessage((msg) => {
          if (taskClaims.handleFrame(msg)) return;
          // Proposal fan-out events
          if (msg.type === "proposal") {
            const proposalId = (msg.proposal_id as string | undefined)?.slice(0, 12) ?? "?";
            const initiator = (msg.initiator_motebit_id as string | undefined)?.slice(0, 12) ?? "?";
            console.log(
              `\nIncoming proposal ${proposalId}... from ${initiator}...: Use /proposal ${proposalId} to view or respond.`,
            );
            return;
          }
          if (msg.type === "proposal_response") {
            const proposalId = (msg.proposal_id as string | undefined)?.slice(0, 12) ?? "?";
            const responder = (msg.responder_motebit_id as string | undefined)?.slice(0, 12) ?? "?";
            const response = (msg.response as string | undefined) ?? "?";
            console.log(`\nProposal ${proposalId}... response from ${responder}...: ${response}`);
            return;
          }
          if (msg.type === "proposal_finalized") {
            const proposalId = (msg.proposal_id as string | undefined)?.slice(0, 12) ?? "?";
            const status = (msg.status as string | undefined) ?? "?";
            console.log(`\nProposal ${proposalId}... finalized: ${status}`);
            return;
          }
          if (msg.type === "collaborative_step_result") {
            const proposalId = (msg.proposal_id as string | undefined)?.slice(0, 12) ?? "?";
            const stepId = (msg.step_id as string | undefined)?.slice(0, 8) ?? "?";
            const stepStatus = (msg.status as string | undefined) ?? "?";
            const contributor = (msg.motebit_id as string | undefined)?.slice(0, 12) ?? "?";
            console.log(
              `\nCollaborative step ${stepId}... (proposal ${proposalId}...) ${stepStatus} by ${contributor}...`,
            );
            return;
          }

          // Handle remote command requests (forwarded by relay).
          // Fail-closed: the relay's word is transport, not authorization
          // — only a signed-request-envelope@1.0 from this agent's own
          // identity executes (daemon-desktop unification, increment 4).
          if (msg.type === "command_request") {
            const cmdMsg = msg as unknown as RelayCommandFrame;
            // One handler, shared with serve's below and drivable by the
            // integration harness — see relay-command-frame.ts.
            void handleRelayCommandFrame(cmdMsg, {
              runtime,
              motebitId,
              identityPublicKey: identity.identity.public_key,
              commandKey: commandKeyFrom(() => privKeyBytes),
              checkReplay: (sig) => replayGuard().check(sig),
              reply: (payload) => wsAdapter!.sendRaw(payload),
            });
            return;
          }

          if (msg.type === "task_request" && msg.task != null) {
            // Refuse BEFORE claiming. The chokepoint in `handleAgentTask`
            // will refuse this work, but a claimed task is not
            // re-dispatched — so claiming first would black-hole it, and
            // the submitter (who cleared the settlement gates to get here)
            // would learn nothing until it timed out. Leaving it unclaimed
            // lets the relay offer it elsewhere.
            // Both reads are guarded, and neither failure is swallowed.
            // This handler runs inside the ws-adapter's
            // `catch { /* ignore malformed messages */ }`, so a throw
            // here would drop the task with no log at all — a refusal
            // indistinguishable from never having arrived. Every sibling
            // honoring call in this file logs its failure; this one used
            // to discard it.
            let runHalt: import("@motebit/sdk").HaltRequest | null = null;
            try {
              runHalt = runtime.haltInForce();
            } catch (err: unknown) {
              console.log(
                `[halt] could not read halt state, refusing the task to be safe: ${sanitizeRelayText(err instanceof Error ? err.message : String(err))}`,
              );
              return;
            }
            if (runHalt != null) {
              void runtime.honorHalts().catch((err: unknown) => {
                console.log(
                  `[halt] honoring failed (will retry): ${sanitizeRelayText(err instanceof Error ? err.message : String(err))}`,
                );
              });
              console.log(`\nAgent task not claimed — halted (${runHalt.halt_id.slice(0, 8)})`);
              return;
            }
            const task = msg.task as AgentTask;

            // Check if we have the required capabilities
            const requiredCaps = task.required_capabilities ?? [];
            if (requiredCaps.length > 0) {
              const missingCaps = requiredCaps.filter((c) => !cliCapabilities.includes(c));
              if (missingCaps.length > 0) {
                console.log(
                  `\nAgent task ${task.task_id.slice(0, 8)}... skipped (missing: ${missingCaps.join(", ")})`,
                );
                return;
              }
            }

            console.log(
              `\nAgent task received: ${task.task_id.slice(0, 8)}... prompt: "${task.prompt.slice(0, 80)}"`,
            );

            // Claim the task; execute and post the receipt only on the
            // relay's grant (another body of this identity may win it).
            taskClaims.offer(task.task_id, async () => {
              try {
                let receipt: import("@motebit/sdk").ExecutionReceipt | undefined;
                for await (const chunk of runtime.handleAgentTask(
                  task,
                  privateKey,
                  deviceId,
                  undefined,
                  {
                    delegatedScope: task.delegated_scope,
                  },
                )) {
                  if (chunk.type === "task_result") {
                    receipt = chunk.receipt;
                  }
                }

                if (receipt) {
                  // POST receipt to relay: a configured master token first,
                  // else a minted `task:result` (#827; taskResultBearer).
                  const resultUrl = `${operator?.relayUrl ?? syncUrl}/agent/${motebitId}/task/${task.task_id}/result`;
                  const deviceId = fullConfig.device_id;
                  const resultToken = await taskResultBearer({
                    masterToken: operator?.token,
                    mintTaskResult:
                      deviceId != null
                        ? async () =>
                            (
                              await mintAudienceToken(
                                { mid: motebitId, did: deviceId, aud: "task:result" },
                                privateKey,
                              )
                            ).token
                        : null,
                  });
                  await fetch(resultUrl, {
                    method: "POST",
                    headers: {
                      "Content-Type": "application/json",
                      Authorization: `Bearer ${resultToken}`,
                    },
                    body: JSON.stringify(receipt),
                  });
                  console.log(
                    `Agent task ${task.task_id.slice(0, 8)}... ${receipt.status}. Tools: [${receipt.tools_used.join(", ")}]`,
                  );
                }
              } catch (err: unknown) {
                const errMsg = err instanceof Error ? err.message : String(err);
                console.error(
                  `Agent task ${task.task_id.slice(0, 8)}... error: ${sanitizeRelayText(errMsg)}`,
                );
              }
            });
          }
        });

        console.log(
          `Agent surface: active (WS → ${syncUrl.replace(/^http/, "ws")}/ws/sync/${motebitId})`,
        );
      } else {
        console.log("Agent surface: inactive — passphrase required to sign auth tokens");
      }

      wsAdapter.connect();

      // Bind the configured relay for the hardware-attestation capabilities
      // read only (design runtime-relay-binding 4b §3.5): no delegation tool,
      // no tap, no plan-step adapter — goals stay adapterless (the scheduler
      // drives its own PlanEngine). The plan-step adapter that used to be
      // wired here was dead: nothing drove the runtime's plan engine.
      bindRelayForCapabilitiesRead(runtime, {
        syncUrl,
        operator,
        motebitId,
        deviceId: fullConfig.device_id,
        privateKey: () => privKeyBytes,
      });

      // Register with agent discovery registry so other motebits can find this
      // daemon — signed as THIS motebit (bootstrap → register → listing →
      // heartbeat), never with the operator's sync token and never
      // unauthenticated. See relay-registration.ts.
      if (privKeyBytes && fullConfig.device_id && fullConfig.device_public_key) {
        // Advertise only what another principal may be served (#880) — the
        // same `localOnly` rule web / desktop / mobile advertise by. A
        // relay-dispatched task runs with no localOnly tool, so advertising
        // one invites work this motebit will refuse.
        const toolNames = servedToolNames(runtime.getToolRegistry().list());
        const regBody: Record<string, unknown> = {
          motebit_id: motebitId,
          endpoint_url: syncUrl,
          capabilities: toolNames,
          metadata: { name: `daemon-${motebitId.slice(0, 8)}`, transport: "ws" },
        };
        if (identity.guardian?.public_key) {
          regBody.guardian_public_key = identity.guardian.public_key;
          if (identity.guardian.attestation) {
            regBody.guardian_attestation = identity.guardian.attestation;
          }
        }
        daemonRegistration = await registerWithRelay({
          syncUrl,
          identity: {
            motebitId,
            deviceId: fullConfig.device_id,
            publicKeyHex: fullConfig.device_public_key,
            privateKey: privKeyBytes,
          },
          registration: regBody,
          toolNames,
          price: config.price,
          description: `daemon-${motebitId.slice(0, 8)}`,
        });
        // This process announces `unattended_runtime`, so it passes through
        // the roster's mint step (machine-roster-clients C3, N8): enrol on
        // the first start, re-present the held bytes after. Under its own
        // device key, never the operator's token. Never blocks the daemon.
        if (daemonRegistration.registered) {
          const deviceId = fullConfig.device_id;
          void enrollOnAnnounce(
            {
              motebitId,
              deviceId,
              syncUrl,
              privateKey: () => privKeyBytes ?? null,
              identityPaths: [identityPath],
            },
            (line) => console.log(line),
          );
        }
      } else {
        console.log(
          "Discovery: registration skipped — no device signing key available (the daemon registers with its own key, never the operator's token)",
        );
      }

      // The daemon's own events sync through the same transport (#962;
      // `startRunEventSync` is the wiring under test).
      runEventPush = startRunEventSync(runtime, relaySync, {
        syncUrl,
        log: (line) => console.log(line),
        ...(privKeyBytes && fullConfig.device_id && fullConfig.device_public_key
          ? {
              device: {
                motebitId,
                deviceId: fullConfig.device_id,
                publicKeyHex: fullConfig.device_public_key,
                privateKey: privKeyBytes,
              },
            }
          : {}),
      });

      // Hardware-attestation peer flow — production wiring. Without these
      // two setters the runtime hook in `bumpTrustFromReceipt` is dormant.
      // With them, every successful delegation pulls the worker's
      // self-issued hardware-attestation credential from
      // `/agent/:id/capabilities`, verifies the embedded claim against
      // the bundled platform adapters, and issues a peer
      // AgentTrustCredential carrying the verified claim — making the
      // `HW_ATTESTATION_HARDWARE` (1.0) score visible to routing. See
      // `packages/runtime/src/agent-trust.ts:258` for the hook body.
      // The fetcher holds no relay: the runtime names one per fetch, and
      // fetches nothing while no delegation relay is bound.
      runtime.setHardwareAttestationFetcher(createRelayCapabilitiesFetcher());
      runtime.setHardwareAttestationVerifiers(buildHardwareVerifiers());

      // Plan sync: push/pull plans every 30s for cross-device visibility
      // Plans are encrypted exactly when events are (#928).
      const { SqlitePlanSyncStoreAdapter } = await import("./runtime-factory.js");
      const planSyncEngine = relaySync.planSync(
        new SqlitePlanSyncStoreAdapter(moteDb.planStore, motebitId),
      );
      planSyncEngine.start();
    }
  } else {
    console.log("Agent surface: inactive — use --sync-url to connect to relay");
  }

  // Graceful shutdown on SIGINT/SIGTERM with safety timeout
  const shutdown = (): void => {
    console.log("\nShutting down...");
    const forceExit = setTimeout(() => process.exit(1), 5_000);
    if (typeof forceExit.unref === "function") forceExit.unref(); // Don't block event loop
    try {
      // Best-effort deregistration from agent discovery registry (signed as us).
      if (daemonRegistration) void daemonRegistration.deregister().catch(() => {});
      scheduler.stop();
      runEventPush?.stop();
      wsAdapter?.disconnect();
      // Release the runtime-host socket so a successor can elect.
      void runtimeHostServer.close().catch(() => {});
      runtime.stop();
      moteDb.close();
      // Erase long-lived private key bytes from daemon scope, and drop the
      // reference: the relay socket's credential source reads it at each
      // mint, and must see "no key", never a zero-filled one.
      if (privKeyBytes) {
        secureErase(privKeyBytes);
        privKeyBytes = undefined;
      }
    } catch (err: unknown) {
      console.error(
        "Shutdown error:",
        sanitizeRelayText(err instanceof Error ? err.message : String(err)),
      );
    }
    clearTimeout(forceExit);
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

/**
 * `motebit serve` attached: an MCP frontend over the coordinator's
 * interior (daemon-desktop unification, attach-mode parity). No
 * database handle, no runtime construction, no relay registration, no
 * worker mode — the coordinator is the machine's one authority and its
 * one relay presence; this process only translates MCP traffic into
 * attached reads/acts. `motebit_task` is deliberately absent: signing
 * authority never proxies over the socket. Tool execution is
 * policy-gated on the coordinator regardless of this process's
 * pre-flight (`tool_execute` re-validates), and memory writes run the
 * coordinator's governance with hardcoded `peer_agent` provenance —
 * identical to the local serve path.
 */
async function runServeAttached(
  client: import("@motebit/runtime-host").RuntimeHostClient,
  motebitId: string,
  publicKeyHex: string | undefined,
  transport: "stdio" | "http",
  port: number,
  log: (msg: string) => void,
): Promise<void> {
  const projectMemories = (
    nodes: Array<{
      content: string;
      confidence: number;
      sensitivity: string;
      created_at: number;
      tombstoned?: boolean;
      valid_until?: number | null;
    }>,
    limit: number,
  ): Array<{ content: string; confidence: number; sensitivity: string; created_at: number }> => {
    const now = Date.now();
    return nodes
      .filter((n) => n.tombstoned !== true && (n.valid_until == null || n.valid_until > now))
      .map((n) => ({
        content: n.content,
        confidence: n.confidence,
        sensitivity: n.sensitivity,
        created_at: n.created_at,
      }))
      .slice(0, limit);
  };

  const deps: MotebitServerDeps = {
    motebitId,
    ...(publicKeyHex != null && publicKeyHex !== "" ? { publicKeyHex } : {}),

    listTools: async () => (await client.query("tools_filtered")) as ToolDefinition[],
    // tools_filtered is already policy-filtered on the coordinator.
    filterTools: (tools) => tools,
    // The request's verified caller travels with every policy question and
    // every execution, and `motebit_query` is a foreign turn (#880) —
    // serve-deps.ts, locked by serve-deps.test.ts.
    ...attachedServePrincipalDeps(client, log),

    getState: async () => (await client.query("state")) as Record<string, unknown>,

    getMemories: async (limit = 50, principal) => {
      assertOwnerPrincipal(principal);
      const exported = (await client.query("memory_export")) as {
        nodes: Array<{
          content: string;
          confidence: number;
          sensitivity: string;
          created_at: number;
          tombstoned?: boolean;
          valid_until?: number | null;
        }>;
      };
      return projectMemories(exported.nodes, limit);
    },

    logToolCall: (name, args, result) => {
      void client
        .act("tool_used_log", {
          tool: name,
          args_preview: JSON.stringify(args).slice(0, 200),
          ok: result.ok,
        })
        .catch(() => {});
    },

    queryMemories: async (query: string, limit?: number, principal?: ServedPrincipal) => {
      assertOwnerPrincipal(principal);
      // Embedding is computed here (local model, no network); recall and
      // its sensitivity floor run on the coordinator, which re-checks the
      // principal the frame carries (#943).
      const embedding = await embedText(query);
      const nodes = (await client.query("memory_recall", {
        principal,
        embedding: [...embedding],
        ...(limit !== undefined ? { limit } : {}),
      })) as Array<{
        content: string;
        confidence: number;
        half_life: number;
        memory_type?: string;
        created_at: number;
      }>;
      return nodes.map((n) => ({
        content: n.content,
        confidence: n.confidence,
        similarity: 0,
        half_life_days: Math.round(n.half_life / 86_400_000),
        memory_type: n.memory_type ?? "semantic",
        created_at: n.created_at,
      }));
    },

    storeMemory: async (content: string, sensitivity?: string) =>
      (await client.act("memory_store", {
        content,
        ...(sensitivity !== undefined ? { sensitivity } : {}),
      })) as { node_id: string },

    verifySignedToken: async (token: string, publicKey: Uint8Array) => {
      return verifySignedToken(token, publicKey);
    },
    // handleAgentTask deliberately absent — worker mode belongs to the
    // coordinator; signing authority never proxies over the socket.
  };

  const mcpServer = new McpServerAdapter(
    { name: `motebit-${motebitId.slice(0, 8)}`, transport, port },
    deps,
  );
  await mcpServer.start();

  log(`Attached to the machine's coordinator (pid ${client.coordinatorPid}).`);
  if (transport === "stdio") {
    log("MCP server running (stdio) over the coordinator's interior.");
  } else {
    log(`MCP server running on http://localhost:${port} over the coordinator's interior.`);
  }
  log("Worker mode and relay registration are the coordinator's — not started here.");

  client.onClose(() => {
    console.error(
      "runtime-host: coordinator exited — motebit serve (attached) stopping. Restart to coordinate.",
    );
    process.exit(1);
  });
}

export async function handleServe(config: CliConfig): Promise<void> {
  // Determine transport and port
  const transport = (config.serveTransport ?? "stdio") as "stdio" | "http";
  if (transport !== "stdio" && transport !== "http") {
    console.error(
      `Error: --serve-transport must be "stdio" or "http", got "${transport as string}"`,
    );
    process.exit(1);
  }
  const port =
    config.servePort != null && config.servePort !== "" ? parseInt(config.servePort, 10) : 3100;

  // For stdio mode, all diagnostic output must go to stderr (stdout is the MCP JSON-RPC transport)
  const log =
    transport === "stdio"
      ? (...args: unknown[]) => {
          console.error(...args);
        }
      : (...args: unknown[]) => {
          console.log(...args);
        };

  // Load identity file if provided, otherwise use ambient config
  let motebitId: string;
  let publicKeyHex: string | undefined;
  let guardianPublicKey: string | undefined;
  let guardianAttestation: string | undefined;
  let policyOverrides: {
    operatorMode?: boolean;
    maxRiskLevel?: RiskLevel;
    requireApprovalAbove?: RiskLevel;
    denyAbove?: RiskLevel;
  } = {};

  if (config.identity != null && config.identity !== "") {
    const identityPath = path.resolve(config.identity);
    let identityContent: string;
    try {
      identityContent = fs.readFileSync(identityPath, "utf-8");
    } catch {
      console.error(`Error: cannot read identity file: ${identityPath}`);
      process.exit(1);
    }

    const verifyResult = await verify(identityContent, { expectedType: "identity" });
    const verifyOutcome = identityVerifyOutcome(verifyResult);
    if (verifyResult.type !== "identity" || !verifyOutcome.valid || !verifyResult.identity) {
      console.error(`Error: identity file is not intact (signature or succession chain).`);
      const msg = verifyOutcome.error;
      if (msg) console.error(`  ${sanitizeRelayText(msg)}`);
      process.exit(1);
    }

    const identity = verifyResult.identity;
    const gov = identity.governance;

    // Derive policy from governance if thresholds present
    if (gov.max_risk_auto && gov.require_approval_above && gov.deny_above) {
      const policyConfig = governanceToPolicyConfig(gov);
      policyOverrides = {
        operatorMode: policyConfig.operatorMode,
        maxRiskLevel: policyConfig.maxRiskAuto,
        requireApprovalAbove: policyConfig.requireApprovalAbove,
        denyAbove: policyConfig.denyAbove,
      };
      config.operator = policyConfig.operatorMode;
    }

    motebitId = identity.motebit_id;
    publicKeyHex = identity.identity.public_key;
    guardianPublicKey = identity.guardian?.public_key;
    guardianAttestation = identity.guardian?.attestation;

    log(`Identity: ${motebitId.slice(0, 8)}... (from ${identityPath})`);
  } else {
    // Ambient mode -- use config identity
    const fullConfig = loadFullConfig();
    if (fullConfig.motebit_id == null || fullConfig.motebit_id === "") {
      // Daemon-specific variant of NO_IDENTITY_MESSAGE: the daemon has an
      // escape hatch (`--identity <path>`) that the REPL/subcommand paths
      // don't, so the phrasing mentions both.
      console.error(
        "No motebit identity found. Run `motebit` (no arguments) to create one interactively, or pass `--identity <path>` to load an exported motebit.md.",
      );
      process.exit(1);
    }
    motebitId = fullConfig.motebit_id;
    publicKeyHex = fullConfig.device_public_key;
    log(`Identity: ${motebitId.slice(0, 8)}... (from config)`);
  }

  // Load full config for personality/MCP servers
  const fullConfig = loadFullConfig();
  const personalityConfig: MotebitPersonalityConfig = {
    ...DEFAULT_CONFIG,
    ...extractPersonality(fullConfig),
  };

  // Same derivation as the interactive CLI and `motebit daemon` (#654 cold
  // review) — `motebit serve` had a third private copy.
  const launchError = applyLaunchProvider(config, personalityConfig, process.argv, (line) =>
    log(line),
  );
  if (launchError != null) {
    console.error(`Error: ${launchError}`);
    process.exit(1);
  }

  // Build tool registry
  const runtimeRef: { current: MotebitRuntime | null } = { current: null };
  const toolRegistry = buildToolRegistry(config, runtimeRef);

  // Runtime-host election — `motebit serve` serves both roles: first
  // process coordinates (full runtime below); with a live coordinator it
  // attaches as an MCP frontend over that coordinator's interior
  // (attach-mode parity) — never a second authority, never a second
  // database handle.
  const election = await electAttachOrCoordinate(loadFullConfig(), motebitId, runtimeRef);
  if (election.role === "frontend") {
    await runServeAttached(election.client, motebitId, publicKeyHex, transport, port, log);
    return;
  }
  const runtimeHostServer = election.server;

  // Load external tools from --tools module
  if (config.tools) {
    const { pathToFileURL } = await import("node:url");
    const resolved = path.resolve(config.tools);
    const mod = (await import(pathToFileURL(resolved).href)) as {
      default?: unknown;
      tools?: unknown;
    };
    const entries = mod.default ?? mod.tools;
    if (!Array.isArray(entries)) {
      console.error("Error: --tools module must export default array of { definition, handler }");
      process.exit(1);
    }
    for (const entry of entries as { definition: ToolDefinition; handler: ToolHandler }[]) {
      toolRegistry.register(entry.definition, entry.handler);
      log(`Tool loaded: ${entry.definition.name}`);
    }
  }

  const mcpServers = (fullConfig.mcp_servers ?? []).map((s) => ({
    ...s,
    trusted: (fullConfig.mcp_trusted_servers ?? []).includes(s.name),
  }));

  // Create runtime. Approval thresholds come from the signed identity file
  // via `policyOverrides` when available; the config.json `governance` block
  // supplies memory-governance + budget slices. When no identity file is
  // provided, `governance` also drives approval thresholds.
  const dbPath = getDbPath(config.dbPath);
  const moteDb = await openMotebitDatabase(dbPath);
  useSharedReplayMemory(moteDb);
  // Direct mode doesn't need an LLM — skip provider creation to avoid requiring an API key
  const provider = config.direct ? undefined : createProvider(config, personalityConfig);
  const governance = deriveGovernanceForRuntime(fullConfig.governance);
  const hasIdentityPolicy = policyOverrides.maxRiskLevel !== undefined;

  // The relay `serve` syncs with: the HTTP transport only (stdio serve never
  // reaches one). Fallback chain: CLI arg > env var > config file.
  const relay = daemonRelay(config, fullConfig, transport);
  const syncUrl = relay.syncUrl;
  const runtime = new MotebitRuntime(
    // #962: `syncConfigured` is decided by `cliRuntimeConfig`, last.
    daemonRuntimeConfig(
      {
        motebitId,
        mcpServers,
        policy: {
          operatorMode: config.operator,
          pathAllowList: config.allowedPaths,
          // When no identity file governs policy, fall back to config governance.
          ...(hasIdentityPolicy
            ? {}
            : {
                maxRiskLevel: governance.policyApproval.maxRiskLevel,
                requireApprovalAbove: governance.policyApproval.requireApprovalAbove,
                denyAbove: governance.policyApproval.denyAbove,
              }),
          budget: governance.policyBudget,
          ...policyOverrides,
        },
        memoryGovernance: governance.memoryGovernance,
        taskRouter: PLANNING_TASK_ROUTER,
        // This motebit's identity key: a standing grant (`serve --direct
        // --grant`) authorizes spending only when this identity signed it.
        ...(publicKeyHex != null && publicKeyHex !== ""
          ? { identityPublicKeyHex: publicKeyHex }
          : {}),
      },
      relay,
      // The persistent spend store: the meter's ceilings survive a restart.
      { grantSpendStore: moteDb.grantSpendStore },
    ),
    {
      storage: buildStorageAdapters(moteDb),
      renderer: new NullRenderer(),
      ai: provider,
      tools: toolRegistry,
    },
  );
  runtimeRef.current = runtime;
  // Bridged organs (an attached desktop's computer-use) surface as
  // policy-gated tools in this coordinator's registry; synced across
  // frontend attach/disconnect.
  wireBridgedOrgans(runtimeHostServer, runtime);

  await runtime.init();

  // Registered BEFORE anything can deliver a halt, not after.
  //
  // Serve honors halts on EVERY transport: it executes work through its
  // MCP `motebit_task` tool over stdio as well as http, with or without
  // a relay. Enforcement already refuses at the runtime chokepoint in
  // all of them, but nothing would CALL `honorHalts`, so a local
  // `motebit halt` would sit un-acknowledged forever while every
  // surface reported "no acknowledgement" about a worker that was in
  // fact refusing every task.
  //
  // The ordering matters as much as the registration. These used to run
  // after the relay socket was already connected and a registry
  // round-trip had completed — seconds later. A remote halt arriving in
  // that window honored itself with the per-process default id and no
  // stopper, recorded "nothing was running", and was then honored AGAIN
  // by the ticker under the stable id: two acknowledgement rows for one
  // process, which is the over-reporting the stable id exists to
  // remove. A goal-scoped halt in that window also found no resolver.
  //
  // Serve is the OTHER long-lived executor on this machine and stops
  // different work, so it takes its own stable id — never the daemon's,
  // never a fresh one per restart.
  runtime.setHaltExecutorId(`serve@${loadFullConfig().device_id ?? "unknown"}`);
  // Serve does NOT answer the return view, even though its database is
  // this machine's.
  //
  // It shares the file when it is co-located with the daemon, and holds
  // an empty one when it is not — and serve on its own machine is the
  // arc's own deployment story, a daemon on a laptop and a worker on a
  // VPS. From there this answered "No runs recorded yet" about a
  // motebit that had worked all night: a confident false empty, which
  // is the single failure the return view was built to remove. Serve
  // runs relay-dispatched tasks, not goal runs, so it has no record of
  // its own to report either way. The relay routes the question by
  // `run_ledger`, which only the goal daemon announces.
  // The stopper answers for THIS halt, not for halts in general.
  //
  // Serve executes relay-dispatched tasks. Those are not goal runs, and
  // serve's enforcement asks `haltInForce()` with no goal — so a
  // goal-scoped halt stops nothing here. Returning the motebit-wide
  // sentence for one anyway wrote an acknowledgement claiming this
  // worker had stopped accepting tasks while it went on accepting every
  // one of them: the record says a goal was halted and the work keeps
  // running, which is the failure the whole arc exists to remove.
  // Saying "nothing here runs under that goal" is the honest answer,
  // and it is also the true one.
  const unregisterServeHalt = runtime.onHalt((halt) =>
    halt.goal_id == null
      ? "no further dispatched tasks will be accepted (one already running finishes)"
      : `nothing here runs under goal ${halt.goal_id.slice(0, 8)} — this worker executes relay-dispatched tasks, which are not goal runs, and they continue`,
  );
  // Serve announces `unattended_runtime`, so the relay may route a
  // goal-scoped halt here — and a person can only send the 8-char
  // prefix `motebit goal list` prints. Without a resolver in this
  // process too, the same command would succeed or fail depending on
  // which peer the relay happened to pick.
  runtime.setGoalIdResolver((prefix) => {
    const match = moteDb.goalStore
      .list(motebitId)
      .find((g) => g.goal_id === prefix || g.goal_id.startsWith(prefix));
    return match?.goal_id ?? null;
  });

  // Wire MotebitServerDeps from the runtime
  const deps: MotebitServerDeps = {
    motebitId,
    publicKeyHex,

    // The halt gate for EVERY `motebit_task`, including `--direct`,
    // which replaces `handleAgentTask` and so never reaches the
    // runtime's own chokepoint.
    haltRefusal: () => {
      const halted = runtimeRef.current?.haltInForce() ?? null;
      return halted == null
        ? null
        : `this motebit has been stopped by its owner (halt ${halted.halt_id.slice(0, 8)})`;
    },

    listTools: () => runtime.getToolRegistry().list(),
    filterTools: (tools) => runtime.policy.filterTools(tools),
    // The caller in every policy question, and `motebit_query` as a foreign
    // turn (#880) — serve-deps.ts, locked by serve-deps.test.ts.
    ...servePrincipalDeps(runtime),
    executeTool: (name, args) => runtime.getToolRegistry().execute(name, args),

    getState: () => runtime.getState() as unknown as Record<string, unknown>,

    getMemories: async (limit = 50, principal) => {
      assertOwnerPrincipal(principal);
      const data = await runtime.memory.exportAll();
      const now = Date.now();
      return data.nodes
        .filter((n) => !n.tombstoned && (n.valid_until == null || n.valid_until > now))
        .map((n) => ({
          content: n.content,
          confidence: n.confidence,
          sensitivity: n.sensitivity,
          created_at: n.created_at,
        }))
        .slice(0, limit);
    },

    logToolCall: (name, args, result) => {
      const entry = {
        event_id: crypto.randomUUID(),
        motebit_id: motebitId,
        timestamp: Date.now(),
        event_type: EventType.ToolUsed,
        payload: {
          tool: name,
          args_preview: JSON.stringify(args).slice(0, 200),
          ok: result.ok,
          source: "mcp_server",
        },
        version_clock: 0, // best-effort, non-critical
        tombstoned: false,
      };
      void runtime.events.append(entry).catch(() => {});
    },

    // Synthetic tool backends (`sendMessage` is in servePrincipalDeps above).
    queryMemories: async (query: string, limit?: number, principal?: ServedPrincipal) => {
      assertOwnerPrincipal(principal);
      const embedding = await embedText(query);
      const nodes = await runtime.memory.recallRelevant(embedding, {
        limit: limit ?? 10,
        sensitivityFilter: [SensitivityLevel.None, SensitivityLevel.Personal],
      });
      return nodes.map((n) => ({
        content: n.content,
        confidence: n.confidence,
        similarity: 0,
        half_life_days: Math.round(n.half_life / 86_400_000),
        memory_type: n.memory_type ?? "semantic",
        created_at: n.created_at,
      }));
    },

    storeMemory: async (content: string, sensitivity?: string) => {
      // Run through MemoryGovernor for injection defense — external callers
      // must not bypass the same governance the agentic loop enforces.
      // The caller's declared tier, never below the session's write tier;
      // undeclared or malformed = the write tier, never a default `none`.
      const writeTier = runtime.interiorWriteSensitivity();
      const candidate = {
        content,
        confidence: 0.7,
        sensitivity: isSensitivityLevel(sensitivity)
          ? maxSensitivity(writeTier, sensitivity)
          : writeTier,
      };
      const decisions = runtime.memoryGovernor.evaluate([candidate]);
      const decision = decisions[0];
      if (!decision || decision.memoryClass === MemoryClass.REJECTED) {
        throw new Error(`Memory rejected by governance: ${decision?.reason ?? "unknown"}`);
      }
      // Use the (possibly confidence-capped) candidate from the decision.
      // Provenance: an external caller's write is ALWAYS peer_agent —
      // hard-coded after governance, never caller-derived
      // (docs/doctrine/memory-provenance.md).
      const governedCandidate = decision.candidate;
      const embedding = await embedText(governedCandidate.content);
      const node = await runtime.memory.formMemory(
        { ...governedCandidate, source: "peer_agent" },
        embedding,
      );
      return { node_id: node.node_id };
    },

    // Mutual auth: inject verifySignedToken for motebit caller verification
    verifySignedToken: async (token: string, publicKey: Uint8Array) => {
      return verifySignedToken(token, publicKey);
    },
  };

  // Wire handleAgentTask if private key is available
  const fullConfigForServe = loadFullConfig();
  const deviceId = fullConfigForServe.device_id ?? "unknown";
  let servePrivateKey: Uint8Array | undefined;

  try {
    const loaded = await loadActiveSigningKey(fullConfigForServe, {
      promptLabel: "Passphrase (for agent signing): ",
    });
    servePrivateKey = loaded.privateKey;
  } catch (err) {
    if (err instanceof IdentityKeyError) {
      log(
        `Warning: motebit_task tool disabled (${err.kind}: ${sanitizeRelayText(err.message)}). → ${err.remedy}`,
      );
    } else {
      log(
        `Warning: could not decrypt private key — motebit_task tool disabled (${sanitizeRelayText(err instanceof Error ? err.message : String(err))})`,
      );
    }
  }
  // `serve --direct --grant <id>`: the stored standing grant whose due tick is
  // presented to each direct execution, re-read (with its revocations) per
  // task. Artifacts only — the runtime's `verifyGrantForTurn` derives (or
  // refuses) the authority per task, and only for a caller who IS the grant's
  // delegate (the task submitter is a foreign principal); without it an
  // R4_MONEY tool is refused on this path (no human to approve).
  const serveGrant =
    config.direct && config.grant != null
      ? await createGrantPresenter(config.grant, {
          // Asked each task: the relay named for this identity and the one
          // it pushes to (stdio serve pushes to none, yet a revocation signed
          // on another machine lives on the named one), plus the named relay
          // re-resolved as `motebit grant revoke` resolves it.
          relayUrls: () => daemonGrantRelayUrls(relay, config),
          // Once per outage: the relay could not confirm revocation status,
          // so the grant is withheld and R4 tasks are refused.
          onRevocationUnconfirmed: (reason) =>
            log(
              `Standing grant not presented: its revocation status could not be confirmed with the relay (${sanitizeRelayText(reason)}) — money tasks are refused until it can be`,
            ),
        })
      : null;
  if (servePrivateKey) {
    {
      const privateKey = servePrivateKey;

      if (config.direct) {
        // Direct tool execution mode — bypass AI, execute ONE tool directly.
        // Both callers (the MCP `motebit_task` tool and the relay WebSocket
        // dispatch below) reach the tool through this handler, and it goes
        // through the runtime's policy gate (direct-task-handler.ts, M2).
        deps.handleAgentTask = createDirectTaskHandler({
          runtime,
          motebitId,
          deviceId,
          publicKeyHex,
          privateKey,
          preferExternalTools: Boolean(config.tools),
          log,
          ...(serveGrant != null
            ? { delegationForTask: () => serveGrant.delegationForTurn() }
            : {}),
        });
        log("Agent task handler enabled (direct mode — no LLM)");
      } else {
        deps.handleAgentTask = async function* (prompt: string) {
          const task: AgentTask = {
            task_id: crypto.randomUUID(),
            motebit_id: motebitId,
            prompt,
            submitted_at: Date.now(),
            submitted_by: "mcp_client",
            status: AgentTaskStatus.Running,
          };

          for await (const chunk of runtime.handleAgentTask(task, privateKey, deviceId)) {
            yield chunk;
          }
        };
        log("Agent task handler enabled (private key loaded).");
      }
    }
  }

  // Wire identity file content if --identity was used
  if (config.identity != null && config.identity !== "") {
    try {
      deps.identityFileContent = fs.readFileSync(path.resolve(config.identity), "utf-8");
    } catch {
      // Identity content unavailable -- fallback to JSON identity
    }
  }

  // Create and start MCP server
  const serverConfig: McpServerAdapterConfig = {
    name: `motebit-${motebitId.slice(0, 8)}`,
    transport,
    port,
  };

  const mcpServer = new McpServerAdapter(serverConfig, deps);
  await mcpServer.start();

  const toolList = runtime.getToolRegistry().list();
  // "Exposed" counts what a caller can reach — `localOnly` tools are loaded
  // for this motebit's own loop but never served (#880).
  const toolCount = servedToolNames(toolList).length;
  if (toolList.length > 0) {
    log(`Tools loaded: ${toolList.map((t) => t.name).join(", ")}`);
  }
  if (transport === "stdio") {
    log(`MCP server running (stdio). ${toolCount} tools exposed.`);
    log(`Policy: ${config.operator ? "operator" : "ambient"} mode.`);
  } else {
    log(
      `MCP server running on http://localhost:${port} (StreamableHTTP). ${toolCount} tools exposed.`,
    );
    log(`Policy: ${config.operator ? "operator" : "ambient"} mode.`);
  }

  // Connect to relay (HTTP transport only): WebSocket for task dispatch + HTTP registration
  // Fallback chain: CLI arg > env var > config file
  let serveRegistration: RelayRegistrationHandle | undefined;
  let serveWsAdapter: WebSocketEventStoreAdapter | null = null;
  let serveEventPush: CliEventPush | undefined;
  if (transport === "http" && syncUrl) {
    // Wire WebSocket for task dispatch (same adapter as daemon mode)
    // The operator token, only when it is bound to THIS relay
    // (`relay-operator-token.ts`); every use below sends it to
    // `operator.relayUrl`. Unbound or unset: each use behaves as with none.
    const operator = operatorTokenFor(syncUrl, SERVE_TOKEN_SOURCES, config);

    // Bind the configured relay for the hardware-attestation capabilities
    // read only (design runtime-relay-binding 4b §3.5): no delegation tool,
    // no tap, no plan-step adapter.
    bindRelayForCapabilitiesRead(runtime, {
      syncUrl,
      operator,
      motebitId,
      deviceId: loadFullConfig().device_id,
      privateKey: () => servePrivateKey,
    });

    // The relay event transport (#927, #928): credentials per request, E2E
    // with the key this process already holds — the socket's catch-up below,
    // and `serve`'s own events, which it connected nowhere and never pushed
    // (#962; `startServeEventSync` is the wiring under test).
    const serveRelaySync = await createDaemonRelaySync({
      ...(operator !== undefined
        ? { syncUrl: operator.relayUrl, configuredToken: operator.token }
        : { syncUrl }),
      motebitId,
      deviceId: fullConfigForServe.device_id ?? undefined,
      privateKey: () => servePrivateKey,
    });
    // No identity key ⇒ nothing is built: serve still serves its tools,
    // and its events stay local. It used to push them in plaintext.
    if (serveRelaySync == null) {
      log(SYNC_PAUSED_LINE);
    } else {
      serveEventPush = startServeEventSync(runtime, serveRelaySync, {
        syncUrl,
        log,
        ...(servePrivateKey && fullConfigForServe.device_id && publicKeyHex
          ? {
              device: {
                motebitId,
                deviceId: fullConfigForServe.device_id,
                publicKeyHex,
                privateKey: servePrivateKey,
              },
            }
          : {}),
      });

      if (servePrivateKey && deps.handleAgentTask) {
        // Built below by `createRelaySyncSocket`: a fresh signed sync token
        // on every (re)connect, the master token only when none can be
        // minted (#820 — the same once-minted token as `motebit run`'s).
        const serveEventTransport = serveRelaySync.transport;

        const serveSocket = createRelaySyncSocket({
          ...(operator !== undefined
            ? { syncUrl: operator.relayUrl, fallbackToken: operator.token }
            : { syncUrl }),
          motebitId,
          // Read at each mint; shutdown zero-fills the key and drops this
          // reference, as `motebit run` does.
          privateKey: () => servePrivateKey,
          onMintError: (err: unknown) => {
            log(
              `Warning: could not mint a relay sync token (${sanitizeRelayText(err instanceof Error ? err.message : String(err))}) — connecting with the master token instead`,
            );
          },
          // Serve mode wires the halt store and executes relay-dispatched
          // work, so it is an unattended runtime and says so — without
          // this the relay refuses to route a halt here at all, and a
          // worker that cannot be reached is a worker that cannot be
          // stopped.
          capabilities: [
            DeviceCapability.HttpMcp,
            DeviceCapability.UnattendedRuntime,
            AGENT_COMMAND_SEALED_CAPABILITY,
          ],
          // Same machine as `motebit run` when both are local — see the
          // daemon's own socket above.
          deviceId: fullConfigForServe.device_id ?? undefined,
          encKey: serveRelaySync.encKey,
          httpFallback: serveEventTransport.remote,
          localStore: moteDb.eventStore,
        });
        if (serveSocket == null)
          throw new Error("the keyed relay socket was not built with its key");
        serveWsAdapter = serveSocket;

        // Handle task dispatch — same pattern as daemon mode
        const handleTask = deps.handleAgentTask.bind(deps);
        // One task, one body: only the body the relay grants runs a task.
        const serveTaskClaims = new TaskClaimCoordinator({
          send: (frame) => serveWsAdapter!.sendRaw(frame),
          onEvent: (e) => {
            if (e.kind === "rejected" && e.reason !== "already_claimed") {
              log(
                `Agent task ${e.taskId.slice(0, 8)}... not claimed: ${sanitizeRelayText(e.reason)}`,
              );
            } else if (e.kind === "grant_timeout") {
              log(`Agent task ${e.taskId.slice(0, 8)}... claim unanswered — dropped`);
            }
          },
        });
        serveWsAdapter.onCustomMessage((msg) => {
          if (serveTaskClaims.handleFrame(msg)) return;
          // Handle remote command requests (forwarded by relay)
          if (msg.type === "command_request" && runtimeRef.current) {
            const cmdMsg = msg as unknown as RelayCommandFrame;
            // The same handler the daemon's socket uses, and the one an
            // integration harness can drive — see relay-command-frame.ts.
            void handleRelayCommandFrame(cmdMsg, {
              runtime: runtimeRef.current,
              motebitId,
              identityPublicKey: publicKeyHex,
              commandKey: commandKeyFrom(() => servePrivateKey),
              checkReplay: (sig) => replayGuard().check(sig),
              reply: (payload) => serveWsAdapter!.sendRaw(payload),
            });
            return;
          }

          if (msg.type !== "task_request" || msg.task == null) return;
          const task = msg.task as AgentTask;
          // A halt covers relay-dispatched work too. Serve mode has no
          // goal scheduler, so this is the only place it can be honored —
          // without it, `motebit halt` would record a stop, print "in
          // force from now", and the worker would keep accepting and
          // executing tasks.
          const serveHalt = runtimeRef.current?.haltInForce() ?? null;
          if (serveHalt != null) {
            // Guarded like every other call site: the CLI registers no
            // unhandledRejection handler, and `honorHalts` writes to
            // SQLite, which throws on a busy database. A halted worker
            // must refuse the task, not take the process down.
            void runtimeRef.current?.honorHalts().catch((err: unknown) => {
              log(
                `[halt] honoring failed: ${sanitizeRelayText(err instanceof Error ? err.message : String(err))}`,
              );
            });
            // Not claimed, and deliberately not answered with an invented
            // frame: the relay's inbound vocabulary has `task_claim` and no
            // decline verb, so a `task_reject` would be silently dropped —
            // the appearance of a refusal without one, which is the exact
            // shape of dishonesty this whole arc exists to remove.
            //
            // Known limitation, named rather than papered over: the relay
            // re-dispatches an unclaimed task, so it will come back and be
            // refused again until it times out, and the submitter learns
            // only from that timeout. Giving them a real answer needs a
            // decline verb in the relay's task protocol, which belongs to
            // the task arc, not to halt.
            log(
              `Agent task ${task.task_id.slice(0, 8)}... not claimed — halted (${serveHalt.halt_id.slice(0, 8)}); it will be re-dispatched until it times out`,
            );
            return;
          }
          log(
            `Agent task received: ${task.task_id.slice(0, 8)}... prompt: "${task.prompt.slice(0, 80)}"`,
          );
          serveTaskClaims.offer(task.task_id, async () => {
            try {
              let receipt: Record<string, unknown> | undefined;
              for await (const chunk of handleTask(task.prompt, {
                relayTaskId: task.task_id,
              })) {
                if (chunk.type === "task_result") {
                  receipt = (chunk as { receipt: Record<string, unknown> }).receipt;
                }
              }
              if (receipt) {
                const resultHeaders: Record<string, string> = {
                  "Content-Type": "application/json",
                };
                // A configured master token first (a relay with device auth
                // off refuses device tokens here), else a minted `task:result`
                // with the serve key — matching desktop (#827; taskResultBearer).
                const serveKey = servePrivateKey;
                const serveDeviceId = fullConfigForServe.device_id;
                const resultToken = await taskResultBearer({
                  masterToken: operator?.token,
                  mintTaskResult:
                    serveKey != null && serveDeviceId != null
                      ? async () =>
                          (
                            await mintAudienceToken(
                              { mid: motebitId, did: serveDeviceId, aud: "task:result" },
                              serveKey,
                            )
                          ).token
                      : null,
                });
                if (resultToken) resultHeaders["Authorization"] = `Bearer ${resultToken}`;
                const resultUrl = `${operator?.relayUrl ?? syncUrl}/agent/${motebitId}/task/${task.task_id}/result`;
                await fetch(resultUrl, {
                  method: "POST",
                  headers: resultHeaders,
                  body: JSON.stringify(receipt),
                });
                log(`Agent task ${task.task_id.slice(0, 8)}... completed`);
              }
            } catch (err: unknown) {
              const errMsg = err instanceof Error ? err.message : String(err);
              log(`Agent task ${task.task_id.slice(0, 8)}... error: ${sanitizeRelayText(errMsg)}`);
            }
          });
        });

        serveWsAdapter.connect();
        log("Task dispatch: connected (WebSocket)");
      }
    }

    try {
      // Served tools only (#880) — see the daemon registration above.
      const toolNames = servedToolNames(runtime.getToolRegistry().list());

      // Signed as THIS motebit — bootstrap → register → listing → heartbeat —
      // never with the operator's master token and never unauthenticated
      // (relay-registration.ts). A master token is the OPERATOR's credential;
      // the agent's own key is the only bearer a worker presents.
      const endpointUrl = `http://localhost:${port}`;
      const serveRegBody: Record<string, unknown> = {
        motebit_id: motebitId,
        endpoint_url: endpointUrl,
        capabilities: toolNames,
        metadata: { name: serverConfig.name },
      };
      if (guardianPublicKey) {
        serveRegBody.guardian_public_key = guardianPublicKey;
        if (guardianAttestation) {
          serveRegBody.guardian_attestation = guardianAttestation;
        }
      }
      if (servePrivateKey && fullConfigForServe.device_id && publicKeyHex) {
        serveRegistration = await registerWithRelay({
          syncUrl,
          identity: {
            motebitId,
            deviceId: fullConfigForServe.device_id,
            publicKeyHex,
            privateKey: servePrivateKey,
          },
          registration: serveRegBody,
          toolNames,
          price: config.price,
          description: serverConfig.name ?? `serve-${motebitId.slice(0, 8)}`,
          log,
        });
        // Serve announces `unattended_runtime` too: the same mint step (C3, N8).
        if (serveRegistration.registered) {
          const serveDeviceId = fullConfigForServe.device_id;
          void enrollOnAnnounce(
            {
              motebitId,
              deviceId: serveDeviceId,
              syncUrl,
              privateKey: () => servePrivateKey ?? null,
              ...(config.identity != null && config.identity !== ""
                ? { identityPaths: [path.resolve(config.identity)] }
                : {}),
            },
            log,
          );
        }
      } else {
        log(
          "Registry registration skipped — no device signing key available (serve registers with its own key, never the operator's token)",
        );
      }
      if (serveRegistration?.registered) {
        // Self-test: adversarial onboarding probe via shared command layer.
        // Exercises the exact auth flow production agents use and validates all
        // five sybil defense layers. See packages/runtime/src/commands/self-test.ts.
        if (config.selfTest) {
          await new Promise((r) => setTimeout(r, 500));

          // Surface-provided token minter — the shared layer doesn't know about keys
          const mintToken: MintToken = async (audience: TokenAudience): Promise<string> => {
            if (servePrivateKey && fullConfigForServe.device_id) {
              return (
                await mintAudienceToken(
                  { mid: motebitId, did: fullConfigForServe.device_id, aud: audience },
                  servePrivateKey,
                )
              ).token;
            }
            return operator?.token ?? "";
          };

          const authMethod =
            servePrivateKey && fullConfigForServe.device_id ? "device token" : "master token";
          log(`[self-test] submitting task via relay (auth: ${authMethod})...`);

          try {
            const result = await cmdSelfTest(runtimeRef.current, {
              relay: {
                relayUrl: operator?.relayUrl ?? syncUrl,
                authToken: operator?.token ?? "",
                motebitId,
              },
              mintToken,
              // This runs inside the `regResp.ok` serve block: the daemon has
              // registered as a worker, so it WILL execute the self-delegated
              // task. Serving → the completion poll is meaningful (the live-
              // participant check), not a guaranteed timeout.
              serving: true,
            });
            log(`[self-test] ${result.summary}`);
          } catch (err: unknown) {
            const errMsg = err instanceof Error ? err.message : String(err);
            log(`[self-test] error: ${sanitizeRelayText(errMsg)}`);
          }
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log(`Registry registration error: ${sanitizeRelayText(msg)}`);
    }
  }

  const serveHaltTicker = setInterval(() => {
    void runtimeRef.current?.honorHalts().catch((err: unknown) => {
      log(
        `[halt] honoring failed (will retry): ${sanitizeRelayText(err instanceof Error ? err.message : String(err))}`,
      );
    });
  }, 15_000);
  serveHaltTicker.unref?.();

  // Graceful shutdown with safety timeout
  const shutdown = async (): Promise<void> => {
    log("\nShutting down MCP server...");
    const forceExit = setTimeout(() => process.exit(1), 5_000);
    if (typeof forceExit.unref === "function") forceExit.unref();
    try {
      if (serveRegistration) await serveRegistration.deregister();
      serveEventPush?.stop();
      serveWsAdapter?.disconnect();
      await mcpServer.stop();
      // Release the runtime-host socket so a successor can elect.
      await runtimeHostServer.close().catch(() => {});
      // Released explicitly: if handleServe is ever re-entered in this
      // process, a surviving ticker would keep honoring halts against a
      // stale runtime and each surviving stopper would add another
      // sentence to every future acknowledgement.
      clearInterval(serveHaltTicker);
      unregisterServeHalt?.();
      runtime.stop();
      moteDb.close();
      // Erase the long-lived private key, as `motebit run` does, and drop
      // the reference the relay socket's credential source reads.
      if (servePrivateKey) {
        secureErase(servePrivateKey);
        servePrivateKey = undefined;
      }
    } catch (err: unknown) {
      log(`Shutdown error: ${sanitizeRelayText(err instanceof Error ? err.message : String(err))}`);
    }
    clearTimeout(forceExit);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}
