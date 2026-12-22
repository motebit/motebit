import { DEFAULT_CONFIG } from "@motebit/ai-core";
import type { MotebitPersonalityConfig } from "@motebit/ai-core";
import { deriveSyncEncryptionKey } from "@motebit/encryption";
import type { connectMcpServers } from "@motebit/mcp-client";
import { paidResultsNotice } from "@motebit/runtime";
import { MONEY_TOOLS_WITHHELD_NOTICE } from "./model-admission.js";
import { applyConfiguredMaxTokens, applyLaunchProvider } from "./provider-config.js";
import { createSolanaWalletRail } from "@motebit/wallet-solana";
import { preflightGrant, renderPreflight } from "./grant-preflight.js";
import { installTaskPollFault } from "./fault-injection.js";
import {
  parseCliArgs,
  printHelp,
  printVersion,
  printBanner,
  RELAY_USAGE,
  SMOKE_USAGE,
  trimHistory,
  isExitInput,
} from "./args.js";
import type { CliConfig } from "./args.js";
import { IdentityBootstrapRefusedError } from "@motebit/core-identity";
import {
  ConfigDamagedError,
  ConfigIdentityChangedError,
  loadFullConfig,
  extractPersonality,
  persistMotebitPublicKeys,
  VERSION,
} from "./config.js";
import {
  renderUpdateNudge,
  readUpdateState,
  refreshUpdateCheckInBackground,
} from "./update-nudge.js";
import {
  promptPassphrase,
  resolveUnlockPassphrase,
  encryptPrivateKey,
  decryptPrivateKey,
  fromHex,
  refuseIdentityWithoutKey,
} from "./identity.js";
import { getDbPath, buildToolRegistry, createRuntime, syncFailureLine } from "./runtime-factory.js";
import { bootstrapReplIdentity, type CliEventPush } from "./cli-event-push.js";
import { startReplRelay } from "./repl-relay.js";
import {
  relayKeyStartupLine,
  relayUrlSource,
  resolveRelayKey,
  type SessionRelayKey,
} from "./relay-pins.js";
import { connectConfigMcpServers, runtimeMcpServersForRepl } from "./mcp-config-wiring.js";
import { createRunLedgerReader } from "./run-ledger-reader.js";
import { consumeStream } from "./stream.js";
import {
  readInput,
  writeOutput,
  writeLine,
  setModeRow,
  initTerminal,
  destroyTerminal,
  InputClosedError,
} from "./terminal.js";
import { renderModeRow } from "./mode-render.js";
import { electCliRuntimeHost } from "./runtime-host.js";
import { runAttachedRepl } from "./attached-repl.js";
import type { ElectionOutcome } from "@motebit/runtime-host";
import {
  prompt as promptColor,
  meta,
  error as errorColor,
  dim,
  bold,
  cyan,
  warn,
} from "./colors.js";
import {
  isSlashCommand,
  parseSlashCommand,
  handleSlashCommand,
  resolveBareCommand,
  detectShellInvocation,
} from "./slash-commands.js";
import type { ReplContext } from "./slash-commands.js";
import {
  handleAttest,
  handleDoctor,
  handleExport,
  handleVerify,
  handleGrantCreate,
  handleGrantList,
  handleGrantShow,
  handleGrantRevoke,
  handleRepoTaskDelegate,
  handleRepoTaskRevoke,
  handleRepoTaskRun,
  createGrantPresenter,
  loadStoredGrant,
  handleGoalAdd,
  handleGoalList,
  handleGoalOutcomes,
  handleGoalRemove,
  handleGoalSetEnabled,
  handleApprovalList,
  handleApprovalShow,
  handleApprovalApprove,
  handleApprovalDeny,
  handleRunsList,
  handleRunsAck,
  handleRunsShow,
  handleHalt,
  handleResume,
  handleHaltStatus,
  handleId,
  handleInit,
  handleLedger,
  handleLogs,
  handleLsp,
  handleSchema,
  handleSmokeReconciliation,
  handleSmokeX402,
  handleVerifyWire,
  isVerifyKind,
  handlePs,
  handleUp,
  handleCredentials,
  handleRegister,
  handleRelayBindToken,
  handleRelayUp,
  handleRestore,
  handleRotate,
  handleMachines,
  handleSeed,
  handleKeychain,
  seedBackupPostureOf,
  seedBackupWording,
  handleFederationStatus,
  handleFederationPeers,
  handleFederationPeer,
  handleFederationPeerRemove,
  handleFederationMesh,
  handleBalance,
  handleFund,
  handleDelegate,
  handleDiscover,
  handleMigrate,
  handleMigrateKeyring,
  handleWithdraw,
  handleWallet,
  handleWalletSwap,
  handleVerifyRelease,
  handleSkillsInstall,
  handleSkillsAudit,
  handleSkillsList,
  handleSkillsEnable,
  handleSkillsDisable,
  handleSkillsRemove,
  handleSkillsVerify,
  handleSkillsTrust,
  handleSkillsUntrust,
  handleSkillsPublish,
  handleSkillsRunScript,
  handleStatus,
  handleSync,
} from "./subcommands/index.js";
import { handleRun, handleServe } from "./daemon.js";
import { resolveRelayUrl } from "./subcommands/_helpers.js";
import { replGrantRelayUrls, SessionRelays } from "./subcommands/grant.js";
import { formatMs, formatTimeAgo } from "./utils.js";
import { VoiceController } from "./voice.js";
import { sanitizeRelayText } from "@motebit/sync-engine";
import { databaseOpenFailureText } from "./database-open.js";

// --- Re-exports for tests and external consumers ---
export {
  parseCliArgs,
  printHelp,
  printVersion,
  trimHistory,
  isSlashCommand,
  parseSlashCommand,
  handleSlashCommand,
  formatMs,
  formatTimeAgo,
};
export type { CliConfig, ReplContext };

// --- REPL ---

async function main(): Promise<void> {
  let config: CliConfig;
  try {
    installTaskPollFault();
    config = parseCliArgs();
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${sanitizeRelayText(message)}`);
    printHelp();
    process.exit(1);
  }

  if (config.help) {
    printHelp();
    return;
  }
  if (config.version) {
    printVersion();
    return;
  }

  // --- Subcommands: export / verify ---

  const subcommand = config.positionals[0];

  if (subcommand === "verify") {
    // Two-form dispatch:
    //   motebit verify <kind> <path>      — wire-format artifacts (receipt | token | listing)
    //   motebit verify identity <path>    — explicit identity file
    //   motebit verify [path]             — backward-compat: 1 arg = identity file
    const first = config.positionals[1];
    const second = config.positionals[2];
    if (first === "identity") {
      await handleVerify(second ?? "motebit.md");
    } else if (first != null && isVerifyKind(first)) {
      await handleVerifyWire(first, second, {
        json: config.json,
        lenient: config.lenient === true,
      });
    } else {
      await handleVerify(first ?? "motebit.md");
    }
    return;
  }

  if (subcommand === "id") {
    handleId();
    return;
  }

  if (subcommand === "verify-release") {
    await handleVerifyRelease();
    return;
  }

  if (subcommand === "wallet") {
    if (config.positionals[1] === "swap") {
      await handleWalletSwap(config.positionals[2], { rpcUrl: config.solanaRpcUrl });
      return;
    }
    await handleWallet({
      rpcUrl: config.solanaRpcUrl,
      addressOnly: config.walletAddressOnly,
    });
    return;
  }

  if (subcommand === "attest") {
    await handleAttest(config);
    return;
  }

  if (subcommand === "doctor") {
    await handleDoctor();
    return;
  }

  if (subcommand === "export") {
    await handleExport(config);
    return;
  }

  if (subcommand === "register") {
    await handleRegister(config);
    return;
  }

  if (subcommand === "rotate") {
    await handleRotate(config);
    return;
  }

  if (subcommand === "machines") {
    await handleMachines(config);
    return;
  }

  if (subcommand === "restore") {
    await handleRestore(config);
    return;
  }

  if (subcommand === "seed") {
    await handleSeed(config);
    return;
  }

  if (subcommand === "keychain") {
    await handleKeychain(config);
    return;
  }

  if (subcommand === "run") {
    await handleRun(config);
    return;
  }

  if (subcommand === "serve") {
    await handleServe(config);
    return;
  }

  if (subcommand === "approvals") {
    const approvalCmd = config.positionals[1];
    if (approvalCmd === "list") {
      await handleApprovalList(config);
    } else if (approvalCmd === "show") {
      await handleApprovalShow(config);
    } else if (approvalCmd === "approve") {
      await handleApprovalApprove(config);
    } else if (approvalCmd === "deny") {
      await handleApprovalDeny(config);
    } else {
      console.error("Usage: motebit approvals [list|show|approve|deny]");
      process.exit(1);
    }
    return;
  }

  if (subcommand === "ledger") {
    await handleLedger(config);
    return;
  }

  if (subcommand === "credentials") {
    await handleCredentials(config);
    return;
  }

  if (subcommand === "balance") {
    await handleBalance(config);
    return;
  }

  if (subcommand === "fund") {
    await handleFund(config);
    return;
  }

  if (subcommand === "delegate") {
    await handleDelegate(config);
    return;
  }

  if (subcommand === "withdraw") {
    await handleWithdraw(config);
    return;
  }

  if (subcommand === "discover") {
    await handleDiscover(config);
    return;
  }

  if (subcommand === "migrate") {
    await handleMigrate(config);
    return;
  }

  if (subcommand === "migrate-keyring") {
    await handleMigrateKeyring(config);
    return;
  }

  if (subcommand === "federation") {
    const fedCmd = config.positionals[1];
    if (fedCmd === "status") {
      await handleFederationStatus(config);
    } else if (fedCmd === "peers") {
      await handleFederationPeers(config);
    } else if (fedCmd === "peer") {
      await handleFederationPeer(config);
    } else if (fedCmd === "peer-remove") {
      await handleFederationPeerRemove(config);
    } else if (fedCmd === "mesh") {
      await handleFederationMesh(config);
    } else {
      console.error(
        "Usage: motebit federation [status|peers|peer <url>|peer-remove <url>|mesh <url1> <url2> ...]",
      );
      process.exit(1);
    }
    return;
  }

  if (subcommand === "relay") {
    const relayCmd = config.positionals[1];
    if (relayCmd === "up") {
      await handleRelayUp(config);
    } else if (relayCmd === "bind-token") {
      handleRelayBindToken(config);
    } else {
      console.error(RELAY_USAGE);
      process.exit(1);
    }
    return;
  }

  if (subcommand === "smoke") {
    const smokeCmd = config.positionals[1];
    if (smokeCmd === "reconciliation") {
      await handleSmokeReconciliation(config);
    } else if (smokeCmd === "x402") {
      await handleSmokeX402(config);
    } else {
      console.error(SMOKE_USAGE);
      process.exit(1);
    }
    return;
  }

  if (subcommand === "init") {
    handleInit(config);
    return;
  }

  if (subcommand === "up") {
    await handleUp(config);
    return;
  }

  if (subcommand === "ps") {
    await handlePs(config);
    return;
  }

  if (subcommand === "halt") {
    await handleHalt(config);
    return;
  }

  if (subcommand === "resume") {
    await handleResume(config);
    return;
  }

  if (subcommand === "halt-status") {
    await handleHaltStatus(config);
    return;
  }

  if (subcommand === "runs") {
    const runsCmd = config.positionals[1];
    if (runsCmd == null || runsCmd === "list") {
      await handleRunsList(config);
    } else if (runsCmd === "ack") {
      await handleRunsAck(config);
    } else if (runsCmd === "show") {
      await handleRunsShow(config);
    } else {
      console.error("Usage: motebit runs [list|show <run_id>|ack <run_id> --allow-fresh-run]");
      process.exit(1);
    }
    return;
  }

  if (subcommand === "logs") {
    await handleLogs(config);
    return;
  }

  if (subcommand === "lsp") {
    handleLsp();
    return;
  }

  if (subcommand === "schema") {
    handleSchema();
    return;
  }

  if (subcommand === "goal") {
    const goalCmd = config.positionals[1];
    if (goalCmd === "add") {
      await handleGoalAdd(config);
    } else if (goalCmd === "list") {
      await handleGoalList(config);
    } else if (goalCmd === "outcomes") {
      await handleGoalOutcomes(config);
    } else if (goalCmd === "remove") {
      await handleGoalRemove(config);
    } else if (goalCmd === "pause") {
      await handleGoalSetEnabled(config, false);
    } else if (goalCmd === "resume") {
      await handleGoalSetEnabled(config, true);
    } else {
      console.error("Usage: motebit goal [add|list|outcomes|remove|pause|resume]");
      process.exit(1);
    }
    return;
  }

  if (subcommand === "grant") {
    const grantCmd = config.positionals[1];
    if (grantCmd === "create") {
      await handleGrantCreate(config);
    } else if (grantCmd === "list") {
      await handleGrantList();
    } else if (grantCmd === "show") {
      await handleGrantShow(config.positionals[2]);
    } else if (grantCmd === "revoke") {
      await handleGrantRevoke(config.positionals[2], config);
    } else {
      console.error("Usage: motebit grant [create|list|show|revoke]");
      process.exit(1);
    }
    return;
  }

  // A governed repo change (spec/repo-change-v1.md): the principal side
  // (`delegate`, `revoke`; a sibling of `grant`, never an extension of its
  // money path) and the agent side (`run`).
  if (subcommand === "repo-task") {
    const repoTaskCmd = config.positionals[1];
    if (repoTaskCmd === "delegate") {
      await handleRepoTaskDelegate(config);
    } else if (repoTaskCmd === "revoke") {
      await handleRepoTaskRevoke(config);
    } else if (repoTaskCmd === "run") {
      await handleRepoTaskRun(config);
    } else {
      console.error("Usage: motebit repo-task [delegate|revoke|run]");
      process.exit(1);
    }
    return;
  }

  if (subcommand === "sync") {
    await handleSync(config);
    return;
  }

  if (subcommand === "status") {
    await handleStatus(config);
    return;
  }

  if (subcommand === "skills") {
    const skillsCmd = config.positionals[1];
    if (skillsCmd === "install") {
      await handleSkillsInstall(config);
    } else if (skillsCmd === "list" || skillsCmd === undefined) {
      await handleSkillsList(config);
    } else if (skillsCmd === "enable") {
      await handleSkillsEnable(config);
    } else if (skillsCmd === "disable") {
      await handleSkillsDisable(config);
    } else if (skillsCmd === "remove") {
      await handleSkillsRemove(config);
    } else if (skillsCmd === "verify") {
      await handleSkillsVerify(config);
    } else if (skillsCmd === "trust") {
      await handleSkillsTrust(config);
    } else if (skillsCmd === "untrust") {
      await handleSkillsUntrust(config);
    } else if (skillsCmd === "publish") {
      await handleSkillsPublish(config);
    } else if (skillsCmd === "run-script") {
      await handleSkillsRunScript(config);
    } else if (skillsCmd === "audit") {
      handleSkillsAudit(config);
    } else {
      console.error(
        "Usage: motebit skills [list|install <dir|did:key:…/name@version>|publish <dir>|enable <name>|disable <name>|remove <name>|verify <name>|trust <name>|untrust <name>|audit [skill-name] [--event-type=…] [--limit=N] [--json]|run-script <skill> <script> [args...]]",
      );
      process.exit(1);
    }
    return;
  }

  // Load full config (personality + identity + MCP)
  const fullConfig = loadFullConfig();
  const personalityConfig: MotebitPersonalityConfig = {
    ...DEFAULT_CONFIG,
    ...extractPersonality(fullConfig),
  };

  // Persisted provider/model → config; shared with the daemon (#654 cold
  // review: the daemon's copy forgot to re-derive the model on a flip).
  const launchError = applyLaunchProvider(config, personalityConfig, process.argv, (line) =>
    console.log(dim(`  ${line}`)),
  );
  // An EXPLICIT contradiction fails loud at startup, naming both — never
  // deferred to an opaque first-call API error.
  if (launchError != null) {
    console.error(launchError);
    process.exit(1);
  }
  applyConfiguredMaxTokens(config, fullConfig.max_tokens, process.argv);

  // --- Two-phase onboarding ---
  // Phase 1: Infra (API key) — fail early, deterministic, no narrative.
  // Phase 2: Identity (passphrase) — the creature speaks here.
  // Narrative begins only after the system is valid.

  // Phase 1: API key — environment check, fail fast
  if (config.provider === "anthropic" || config.provider === "openai") {
    const keyEnvName = config.provider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
    const keyUrl =
      config.provider === "openai"
        ? "https://platform.openai.com/api-keys"
        : "https://console.anthropic.com/settings/keys";
    const apiKey = process.env[keyEnvName];

    if (!apiKey) {
      console.log();
      console.log(`  ${bold(keyEnvName)} ${dim("not set")}`);
      console.log();
      console.log(`  ${dim("export")} ${keyEnvName}=${dim("sk-...")}`);
      console.log();
      console.log(
        `  ${dim("To persist:")} ${dim(`echo 'export ${keyEnvName}=sk-...' >> ~/.zshrc`)}`,
      );
      console.log();
      console.log(`  ${dim("Get a key:")} ${cyan(keyUrl)}`);
      console.log(`  ${dim("Or run local:")} ${bold("motebit --provider local-server")}`);
      console.log();
      return;
    }

    // Validate
    try {
      const validateUrl =
        config.provider === "openai"
          ? "https://api.openai.com/v1/models"
          : "https://api.anthropic.com/v1/models";
      const validateHeaders: Record<string, string> =
        config.provider === "openai"
          ? { Authorization: `Bearer ${apiKey}` }
          : { "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
      const resp = await fetch(validateUrl, { headers: validateHeaders });
      if (!resp.ok) {
        console.log();
        console.log(`  ${bold(keyEnvName)} ${dim("is set but invalid")}`);
        console.log();
        console.log(`  ${dim("Check your key:")} ${cyan(keyUrl)}`);
        console.log();
        return;
      }
    } catch {
      // Network error — let it through, will fail later with context
    }
  }

  // Phase 2: Identity — the creature speaks here
  const envPassphrase = process.env["MOTEBIT_PASSPHRASE"];
  let passphrase: string;

  if (fullConfig.cli_encrypted_key) {
    // Returning user. Unlocking is local PBKDF2 — offline, no lockout, no
    // server — so a wrong entry is never terminal. Retry a few times within
    // this run (interactive only); a non-interactive session with a fixed
    // MOTEBIT_PASSPHRASE gets one attempt, since looping a constant is futile.
    const interactive = envPassphrase == null;
    const maxAttempts = interactive ? 3 : 1;
    let unlocked = false;
    passphrase = "";
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      // env → session → enrolled keychain (validated; stale falls to the
      // prompt) → interactive. A keychain-enrolled machine unlocks silently.
      passphrase = await resolveUnlockPassphrase("  Passphrase: ", {
        encryptedKey: fullConfig.cli_encrypted_key,
      });
      try {
        await decryptPrivateKey(fullConfig.cli_encrypted_key, passphrase);
        unlocked = true;
        break;
      } catch {
        if (attempt < maxAttempts) {
          console.log(`  ${dim(`Incorrect — try again (${maxAttempts - attempt} left).`)}`);
        }
      }
    }
    if (!unlocked) {
      // NEVER lead with deletion. `rm ~/.motebit/config.json` erases the
      // identity key — and any wallet funds it controls — irreversibly. The
      // real remedy for a forgotten passphrase is to keep trying (unlimited,
      // offline) or restore from a recovery seed if one was exported.
      console.log();
      console.log(`  ${dim("Passphrase not recognized. Attempts are offline and unlimited —")}`);
      console.log(`  ${dim("re-run `motebit` to keep trying. There is no lockout.")}`);
      console.log();
      console.log(`  ${errorColor("Do not delete ~/.motebit/config.json.")}`);
      console.log(`  ${dim("It holds your identity key and any wallet funds it controls;")}`);
      console.log(`  ${dim("deletion is irreversible without a recovery seed.")}`);
      console.log();
      process.exit(1);
    }
  } else if (fullConfig.cli_private_key != null && fullConfig.cli_private_key !== "") {
    // Migration: plaintext key exists — encrypt it
    console.log(dim("  Migrating private key to encrypted storage..."));
    passphrase = envPassphrase ?? (await promptPassphrase("  Set a passphrase: "));
    if (passphrase === "") {
      console.error("  Passphrase cannot be empty.");
      process.exit(1);
    }
    fullConfig.cli_encrypted_key = await encryptPrivateKey(fullConfig.cli_private_key, passphrase);
    delete fullConfig.cli_private_key;
    const { saveFullConfig } = await import("./config.js");
    // The same key, re-encoded: nothing is replaced, and a kept copy of the
    // plaintext would defeat the migration. Still refused if another process
    // changed the identity while the passphrase was being typed.
    saveFullConfig(fullConfig, { identityChange: "reencrypt-same-key" });
    console.log(dim("  Encrypted. Plaintext removed."));
  } else {
    // Identity birth — unless the config already names an identity whose key
    // the CLI does not hold (the desktop's, or a lost CLI key): refused
    // before any prompt, nothing written.
    refuseIdentityWithoutKey(fullConfig);
    console.log();
    console.log(`  ${bold("Welcome to Motebit.")}`);
    console.log();
    console.log(dim("         ."));
    console.log(dim("       .:::."));
    console.log(dim("      .:::::."));
    console.log(dim("      :::::::"));
    console.log(dim("      ':::::' "));
    console.log(dim("        '''"));
    console.log();
    console.log(`  ${dim("Your mote gets its own Ed25519 keypair — a cryptographic")}`);
    console.log(`  ${dim("identity that signs everything it does.")}`);
    console.log();
    console.log(`  ${dim("The passphrase encrypts this key on disk.")}`);
    console.log(`  ${dim("You'll need it each session.")}`);
    console.log();
    passphrase = envPassphrase ?? (await promptPassphrase("  Set a passphrase: "));
    if (!passphrase) {
      console.error("  Passphrase cannot be empty.");
      process.exit(1);
    }
    if (!envPassphrase) {
      const confirm = await promptPassphrase("  Confirm: ");
      if (confirm !== passphrase) {
        console.log();
        console.log(`  ${dim("Didn't match. Run")} ${bold("motebit")} ${dim("to try again.")}`);
        console.log();
        process.exit(1);
      }
    }
  }

  initTerminal();

  // Terminal is already initialized (initTerminal above) — raw stdin is owned.

  // Bootstrap identity — need DB first for identity storage
  const dbPath = getDbPath(config.dbPath);
  const { motebitId, isFirstLaunch } = await bootstrapReplIdentity({
    dbPath,
    fullConfig,
    passphrase,
    syncConfigured: resolveRelayUrl(config, fullConfig) != null,
  });

  if (isFirstLaunch) {
    console.log();
    console.log(
      `  ${dim("I'm")} ${cyan(motebitId.slice(0, 8))}${dim(". My keypair is stored in ~/.motebit/")}`,
    );
    console.log();
  }

  // Derive sync encryption key from private key (for zero-knowledge relay)
  const reloadedConfig = loadFullConfig();
  let syncEncKey: Uint8Array | undefined;
  let privateKeyBytes: Uint8Array | undefined;
  if (reloadedConfig.cli_encrypted_key) {
    const pkHex = await decryptPrivateKey(reloadedConfig.cli_encrypted_key, passphrase);
    privateKeyBytes = fromHex(pkHex);
    syncEncKey = await deriveSyncEncryptionKey(privateKeyBytes);
  }
  const deviceId = reloadedConfig.device_id;

  // Build tool registry with deferred runtime ref
  const runtimeRef: { current: import("@motebit/runtime").MotebitRuntime | null } = {
    current: null,
  };
  const toolRegistry = buildToolRegistry(config, runtimeRef);

  // Runtime-host election (daemon-desktop unification): one coordinator
  // runtime per machine. If another motebit process already binds the
  // socket, this REPL attaches as a rendering frontend instead of
  // constructing a second authority.
  let election: ElectionOutcome;
  try {
    election = await electCliRuntimeHost({
      fullConfig: reloadedConfig,
      motebitId,
      loadPrivateKey: () =>
        privateKeyBytes !== undefined
          ? Promise.resolve(privateKeyBytes)
          : Promise.reject(
              new Error("signing key unavailable — cannot attach to the running coordinator"),
            ),
      runtimeRef,
    });
  } catch (err: unknown) {
    destroyTerminal();
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Runtime-host election failed: ${sanitizeRelayText(msg)}`);
    // #512 — bind failures and attach failures have different causes and
    // different repairs; the old one-size advice ("incompatible build")
    // sent the 2026-07-31 socket-path bug hunting in the wrong direction.
    if (/bind failed|socket path|sun_path|ENOENT|EACCES/i.test(msg)) {
      console.error(
        "The socket could not be created — check the config directory exists and the path is short enough " +
          "(unix sockets cap at ~104 chars), and remove a stale runtime.sock if one is left over.",
      );
    } else {
      console.error(
        "Another motebit process may be coordinating with an incompatible build. Stop it and retry.",
      );
    }
    process.exit(1);
  }
  if (election.role === "frontend") {
    await runAttachedRepl(election.client, motebitId);
    return;
  }
  const runtimeHostServer = election.server;

  // MCP servers from config — overlay trust from trusted list, inject caller identity for motebit servers
  const trustedServers = fullConfig.mcp_trusted_servers ?? [];
  const mcpServers = (fullConfig.mcp_servers ?? []).map((s) => ({
    ...s,
    trusted: trustedServers.includes(s.name),
    // Inject caller identity for motebit-to-motebit connections
    ...(s.motebit && privateKeyBytes && deviceId
      ? {
          callerMotebitId: motebitId,
          callerDeviceId: deviceId,
          callerPrivateKey: privateKeyBytes,
        }
      : {}),
  }));

  // The sovereign Solana rail — identity key IS the wallet. Constructed
  // here (the one place the decrypted seed exists) and injected; the
  // runtime wraps its payment builder in the money meter at delegation
  // enable. Without the seed (unsigned/degraded sessions) the rail is
  // absent and paid delegation degrades to relay-mode honestly.
  const solanaWallet =
    privateKeyBytes !== undefined
      ? createSolanaWalletRail({
          rpcUrl:
            config.solanaRpcUrl ??
            process.env["SOLANA_RPC_URL"] ??
            "https://api.mainnet-beta.solana.com",
          identitySeed: privateKeyBytes,
        })
      : undefined;

  // Create runtime with tools, policy, MCP config
  const { runtime, moteDb } = await createRuntime(
    config,
    motebitId,
    toolRegistry,
    // #943: the REPL owns each MCP connection (below); the runtime is not
    // handed the servers, or a second connection would outlive `/mcp remove`.
    runtimeMcpServersForRepl(mcpServers),
    personalityConfig,
    syncEncKey,
    solanaWallet,
    // #962: the event remote mints its `sync` device token from these.
    { deviceId, privateKey: () => privateKeyBytes },
  );
  runtimeRef.current = runtime;
  // The interactive terminal holds this machine's ledger, so `/runs`
  // answers from it rather than reporting that it cannot see one. A
  // command registered on a surface that owns the data and answers "I
  // cannot look" would be the ambiguity this view exists to remove.
  runtime.setRunLedgerReader(createRunLedgerReader(moteDb, motebitId));

  // #457: when a pending approval times out (default 10 minutes), say so
  // the MOMENT it happens — previously the expiry was structurally
  // invisible (callback never registered anywhere, chunk never emitted),
  // so a human answering an expired prompt got pure silence after an
  // approved money action. The line may land mid-prompt; the redraw
  // roughness belongs to the #456 rendering arc — silence does not.
  runtime.onApprovalExpired(() => {
    console.log(
      `\n  ${warn("[the pending approval expired — nothing was executed]")}\n  ${dim("(approvals wait 10 minutes; ask again when ready)")}`,
    );
  });

  // #462: when another actor's new turn voids a pending approval (an
  // attached frontend chatting through the runtime-host coordinator, or a
  // new message on this surface), the surface that OWNS the voided prompt
  // must hear it — the voiding turn's stream renders elsewhere.
  runtime.onApprovalVoided((toolName) => {
    console.log(
      `\n  ${warn(`[a new message set aside the pending approval for ${toolName} — nothing was executed]`)}\n  ${dim("(not a refusal; it can be proposed again)")}`,
    );
  });

  // Connect MCP servers
  let mcpAdapters: Awaited<ReturnType<typeof connectMcpServers>> = [];
  let mcpToolCount = 0;
  if (mcpServers.length > 0) {
    try {
      // #943: one connection per server, owned here; each server's tools go
      // to the runtime as owner-connected source `mcp:<name>` —
      // `registerExternalTools` forces `localOnly`, so a foreign turn is
      // never offered them and an attached `motebit serve` never serves
      // them, and `/mcp remove <name>` takes exactly that server out.
      const wired = await connectConfigMcpServers(runtime, mcpServers);
      mcpAdapters = wired.adapters;
      mcpToolCount = wired.toolCount;
      console.log(`MCP: connected to ${mcpAdapters.length} server(s)`);

      // Persist newly pinned motebit public keys
      persistMotebitPublicKeys(mcpAdapters, fullConfig);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`MCP connection failed: ${sanitizeRelayText(message)}`);
    }
  }

  // Init runtime (renderer + MCP handled above)
  await runtime.init();

  // Voice — opt-in only. Off by default. --voice flag or /voice on enables.
  // Provider chain (ElevenLabs → OpenAI → system `say`/`espeak`) is built
  // once from env keys; the controller owns the enabled flag independently.
  const voiceController = new VoiceController({ enabled: config.voice === true });

  // Relay wiring — only when a relay is named. Relay sync is opt-in
  // (`sync-opt-in.ts`): with none, the REPL makes no relay call at all.
  const syncUrl = resolveRelayUrl(config, reloadedConfig);
  // Every relay this session has used: the startup relay now, or the one a
  // first `/connect` names later (`/connect` is refused once the session is
  // on a relay). Added, never replaced; the `--grant` presenter reads the
  // whole set at each turn.
  const sessionRelay = new SessionRelays();
  sessionRelay.add(syncUrl);
  // The relay key this session uses for THIS relay — decided once, here, from
  // the per-relay record (`relay-pins.ts`), and handed to both the relay
  // wiring and the grant pre-flight. No key ⇒ paid peer-to-peer is off and
  // delegation runs relay-mode. With no relay named nothing is resolved (and
  // no relay call is made).
  const sessionRelayKey: SessionRelayKey =
    syncUrl != null ? await resolveRelayKey(syncUrl) : { status: "no_relay" };
  const relaySource = relayUrlSource(config, reloadedConfig);
  if (sessionRelayKey.status !== "no_relay") {
    const relayKeyLine = relayKeyStartupLine(sessionRelayKey, relaySource);
    if (relayKeyLine != null) console.log(dim(`  [${relayKeyLine}]`));
  }
  const replPush: CliEventPush | undefined = await startReplRelay({
    runtime,
    config,
    syncUrl,
    motebitId,
    eventStore: moteDb.eventStore,
    privateKeyBytes,
    deviceId,
    devicePublicKey: reloadedConfig.device_public_key,
    relayPublicKey: sessionRelayKey.status === "key" ? sessionRelayKey.key : undefined,
    log: (line) => console.log(line),
    warn: (line) => console.warn(line),
  });

  const shutdown = async (): Promise<void> => {
    destroyTerminal();
    // Release the runtime-host socket first so a successor can elect.
    await runtimeHostServer.close().catch(() => {});
    replPush?.stop();
    runtime.stop();
    // Disconnect MCP servers
    await Promise.allSettled(mcpAdapters.map((a) => a.disconnect()));
    if (syncUrl) {
      try {
        const result = await runtime.sync.sync();
        const failed = syncFailureLine(runtime.sync);
        if (failed) console.warn(failed);
        else console.log(`Synced on exit: pushed ${result.pushed}, pulled ${result.pulled}`);
      } catch {
        console.warn("Sync on exit failed (changes saved locally)");
      }
    }
    moteDb.close();
  };

  process.on("SIGINT", () => {
    // Retire the region before printing — otherwise "Goodbye!" glues onto
    // the mode row and desyncs the clear math inside destroyTerminal.
    destroyTerminal();
    console.log("Goodbye!");
    void shutdown().then(() => process.exit(0));
  });

  const toolCount = toolRegistry.size + mcpToolCount;
  const goalCount = moteDb.goalStore.list(motebitId).filter((g) => g.status === "active").length;
  console.log();
  printBanner({
    motebitId,
    provider: config.provider,
    model: config.model,
    toolCount,
    goalCount,
    operator: config.operator,
  });
  console.log();

  // Recovery-seed nudge — one dim line, gone forever once the user confirms
  // a backup (`motebit seed reveal`). Calm software: a single actionable
  // line, not a nag — but an unbacked-up sovereign key is a catastrophic
  // loss waiting on a forgotten passphrase or a dead disk, and no operator
  // can help afterwards (#428; the 2026-07-28 founder near-miss).
  const seedPosture = seedBackupPostureOf(loadFullConfig());
  if (seedPosture.status === "not_backed_up") {
    console.log(dim(`  ${seedBackupWording(seedPosture).nudge}`));
    console.log();
  }

  // Update nudge — the seed nudge's register applied to staleness: a global
  // npm install never self-updates, and the 1.11.1→1.11.2 gap was invisible
  // until the founder asked. Cached check, background refresh for the NEXT
  // launch, silent offline; MOTEBIT_NO_UPDATE_CHECK=1 opts out.
  if (process.env["MOTEBIT_NO_UPDATE_CHECK"] !== "1") {
    const updateNudge = renderUpdateNudge({ currentVersion: VERSION, state: readUpdateState() });
    if (updateNudge != null) {
      console.log(dim(`  ${updateNudge}`));
      console.log();
    }
    refreshUpdateCheckInBackground();
  }

  // Capability-tier honesty (#501): when the selected model's tier is
  // withholding money tools, say so ONCE at launch in the nudge register —
  // the owner must never discover the difference mid-conversation.
  if (runtime.moneyToolsWithheld) {
    console.log(dim(`  ${MONEY_TOOLS_WITHHELD_NOTICE}`));
    console.log();
  }

  // Paid results waiting (#874): a delegation whose payment settled but
  // whose result never arrived is on record in the durable ledger. One
  // calm line naming the free fetch — the owner must not have to ask the
  // agent (whose only other route was hiring, and paying, again).
  const paidNotice = paidResultsNotice(runtime.outstandingPaidResults());
  if (paidNotice != null) {
    console.log(dim(`  ${paidNotice}`));
    console.log();
  }

  // First-session activation: creature speaks first after identity birth.
  // Uses generateActivation — no synthetic user message in history.
  if (isFirstLaunch) {
    try {
      const activationRunId = crypto.randomUUID();
      writeOutput(promptColor("mote>") + " ");
      await consumeStream(
        runtime.generateActivation(
          "You just came into existence. The person who created you is here. Speak first.",
          activationRunId,
        ),
        runtime,
      );
    } catch (err: unknown) {
      // Activation is best-effort — if it fails, user still gets the prompt
      const msg = err instanceof Error ? err.message : String(err);
      console.error(dim(`  [activation failed: ${sanitizeRelayText(msg)}]`));
    }
    console.log();
  }

  // Standing-grant presentation (`motebit --grant <id>`): each turn re-reads
  // the stored grant + its revocations and presents the currently-due tick.
  // The runtime derives (or refuses) authority per turn — a null
  // presentation is an honestly grantless turn, never an error.
  const grantPresenter =
    config.grant != null
      ? await createGrantPresenter(config.grant, {
          // Asked each turn: every relay this session has used (startup, or
          // a first `/connect`) plus every source that names one.
          relayUrls: () => replGrantRelayUrls(sessionRelay, config),
          // Once per outage, on the first turn the relay could not confirm
          // revocation status: the grant is withheld, R4 asks for approval.
          onRevocationUnconfirmed: (reason) =>
            console.log(
              dim(
                `  [standing grant not presented: its revocation status could not be confirmed with the relay (${sanitizeRelayText(reason)}) — money actions will ask for approval]`,
              ),
            ),
        })
      : null;
  if (grantPresenter != null) {
    console.log(
      dim(
        `  [standing grant ${grantPresenter.grantId} presented per turn — R4 money clears only within its signed ceiling]`,
      ),
    );
    // Pre-flight: walk the whole authorization chain the first money turn
    // will need and TEACH any blocker now (gate-repair-instructions
    // extended to the product). Advisory only — the verifier/gate/meter
    // remain the authorities; this predicts, the boundary decides.
    const storedForPreflight = loadStoredGrant(grantPresenter.grantId);
    if (storedForPreflight != null) {
      const pf = await preflightGrant({
        stored: storedForPreflight,
        now: Date.now(),
        fullConfig,
        hasRail: solanaWallet !== undefined,
        relayKey: sessionRelayKey,
        relaySource,
        ...(solanaWallet !== undefined ? { getBalanceMicro: () => solanaWallet.getBalance() } : {}),
        readGrantSpend: (gid) => moteDb.grantSpendStore.peek(gid),
      });
      for (const line of renderPreflight(pf, dim)) console.log(line);
    }
  }

  const prompt = (): void => {
    // Refresh the current-truth chrome each cycle — a `/model` switch mid-
    // session updates the row in place; the banner stays history (#480).
    setModeRow(
      renderModeRow({
        model: runtime.currentModel ?? config.model,
        provider: config.provider,
      }),
    );
    readInput(promptColor("you>") + " ").then(
      (line) => void handleLine(line),
      // End of input (a pipe's writer closed, #1296) is the user leaving:
      // the same exit as `/quit`. Without it the REPL sat forever on a
      // closed stdin, held open by its live handles.
      (err: unknown) => {
        if (err instanceof InputClosedError) void exitRepl();
      },
    );
  };

  const exitRepl = async (): Promise<void> => {
    writeOutput("Goodbye!\n");
    await shutdown();
    // Mirror the SIGINT path: exit explicitly. Waiting for the event
    // loop to drain leaves a zombie REPL holding the terminal whenever
    // any live handle remains (the sovereign rail's RPC connection, an
    // MCP socket) — observed 2026-07-07: "Goodbye!" printed, process
    // survived, terminal unusable until a new window.
    process.exit(0);
  };

  const handleLine = async (line: string): Promise<void> => {
    const trimmed = line.trim();

    if (isExitInput(trimmed)) {
      await exitRepl();
      return;
    }

    if (trimmed === "") {
      prompt();
      return;
    }

    // Bare capability names route deterministically (#430): `wallet` or
    // `motebit wallet` typed in the REPL names a capability — invoking it
    // through the AI loop returns an essay where a money-critical answer
    // was needed. Read-only names only; the resolver never matches a
    // question or a sentence.
    const bareSlash = resolveBareCommand(trimmed);
    const effective = bareSlash ?? trimmed;
    // Renderer-routed, never console.log: while the owned region is
    // painted, a direct console write starts at the parked cursor and
    // glues onto the mode row (witnessed live 2026-08-01 — the #500
    // teach line rendered as `── llama3.2 · local-serverthat's a shell
    // command…`). writeLine folds in above the region.
    if (bareSlash != null) writeLine(dim(`  → ${bareSlash}`));

    // A full CLI invocation typed at the chat prompt (#500) teaches instead
    // of reaching the model — a weak model once fabricated a money intent
    // from exactly this noise. Runs after resolveBareCommand so
    // `motebit wallet` still routes deterministically.
    if (bareSlash == null) {
      const shellTeach = detectShellInvocation(trimmed);
      if (shellTeach != null) {
        writeLine(dim(shellTeach));
        writeLine("");
        prompt();
        return;
      }
    }

    if (isSlashCommand(effective)) {
      const { command, args } = parseSlashCommand(effective);
      await handleSlashCommand(command, args, runtime, config, fullConfig, {
        moteDb,
        motebitId,
        mcpAdapters,
        privateKeyBytes,
        deviceId,
        voice: voiceController,
        sessionRelay,
      });
      console.log();
      prompt();
      return;
    }

    try {
      const chatRunId = crypto.randomUUID();
      if (config.noStream) {
        const result = await runtime.sendMessage(trimmed, chatRunId);

        console.log(`\n${promptColor("mote>")} ${result.response}\n`);

        // Same register as the streaming path (#480): the durable mutation
        // renders; the state vector lives behind `/state`.
        if (result.memoriesFormed.length > 0) {
          console.log(
            meta(`  [memories: ${result.memoriesFormed.map((m) => m.content).join(", ")}]`),
          );
          console.log();
        }
      } else {
        writeOutput("\n" + promptColor("mote>") + " ");
        const presentation = await grantPresenter?.presentForTurn();
        const grantOptions =
          presentation?.status === "presented"
            ? { delegation: presentation.delegation }
            : undefined;
        if (presentation?.status === "not_due") {
          console.log(dim("  [no grant tick due this turn — running grantless]"));
        }
        await consumeStream(
          runtime.sendMessageStreaming(trimmed, chatRunId, grantOptions),
          runtime,
          {
            voice: voiceController,
            // Shown at the approval prompt (#432), which states it is NOT
            // enforced: nothing on the REPL payment path reads it as a cap.
            ...(config.budget != null && Number.isFinite(parseFloat(config.budget))
              ? { budgetUsd: parseFloat(config.budget) }
              : {}),
          },
        );
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`\n  ${errorColor("[error: " + sanitizeRelayText(message) + "]")}\n`);
    }

    prompt();
  };

  prompt();
}

main().catch((err: unknown) => {
  // A damaged config is the one failure where a stack trace is the least
  // useful thing to show: the user needs to know the file was left alone and
  // what to do next, not where it was thrown.
  if (
    err instanceof ConfigDamagedError ||
    err instanceof ConfigIdentityChangedError ||
    err instanceof IdentityBootstrapRefusedError
  ) {
    console.error(`Error: ${sanitizeRelayText(err.message)}`);
    process.exit(1);
  }
  // A database the CLI refused to open (fail closed, never a sql.js
  // fallback on the shared file): the typed error carries cause + recovery.
  const dbRefusal = databaseOpenFailureText(err);
  if (dbRefusal !== null) {
    console.error(dbRefusal);
    process.exit(1);
  }
  console.error("Fatal error:", err);
  process.exit(1);
});
