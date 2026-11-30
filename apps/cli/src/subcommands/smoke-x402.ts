/**
 * `motebit smoke x402` — paid-flow end-to-end probe.
 *
 * Sibling of `motebit smoke reconciliation`: where reconciliation validates
 * the read side (loop is observing correctly), this validates the write side
 * (a real settlement actually flows through every layer).
 *
 * Phase 1 of the smoke ships in-process: two fresh motebit identities
 * (buyer + worker), two fresh EVM EOAs, real bootstrap + listing + paid
 * task POST + signed receipt POST against a live relay. Validates:
 *
 *   - x402 gate is wired and prices listings correctly (402 + payment
 *     requirements with correct gross amount + payTo)
 *   - CDP facilitator settles the payment onchain (or testnet
 *     facilitator on Base Sepolia)
 *   - relay records `relay_settlements` row with x402_tx_hash + non-zero
 *     platform_fee
 *   - the next reconciliation cycle observes the new fee
 *
 * Phase 2 (deferred): spawning a real `motebit run` daemon as the worker
 * instead of in-process receipt POST. The in-process shape uses the same
 * Ed25519 receipt-signing primitives the daemon does, so it exercises the
 * load-bearing economic path; the daemon adds WebSocket task-dispatch
 * observability that doesn't change the validation density of "the loop
 * runs end-to-end."
 *
 * Sibling-but-distinct primitive vs the deposit-detector — canonical
 * doctrine in `packages/treasury-reconciliation/CLAUDE.md` Rule 1.
 */

import * as crypto from "node:crypto";
import { truncateWellFormed, type TokenAudience } from "@motebit/sdk";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  bytesToHex,
  canonicalJson,
  mintAudienceToken,
  generateKeypair,
  secureErase,
  sha256,
  signExecutionReceipt,
} from "@motebit/encryption";

import type { CliConfig } from "../args.js";
import { CONFIG_DIR } from "../config.js";
import { isTrulyAbsent, mkdirOwnerOnly, narrowOnLoad, writeFileAtomic } from "../durable-file.js";
import { getRelayUrl } from "./_helpers.js";
import { signedBootstrapBody } from "../relay-registration.js";
import {
  SMOKE_CAPABILITY,
  SMOKE_CEILING_ATOMIC,
  SMOKE_UNIT_COST_MICRO,
  paySmokeTask,
  type SmokeSigner,
} from "./smoke-x402-pay.js";

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

/** Per-call task unit cost (net) for the listing body, derived from the
 *  integer micro constant `SMOKE_UNIT_COST_MICRO`. The relay grosses it up:
 *  gross = toMicro(net / (1 - platformFeeRate)) — 10526 atomic USDC at the
 *  default 5% fee, which is the smoke's signing ceiling (`smoke-x402-pay.ts`).
 *  Stays small on purpose — the smoke is a validator, not a benchmark. */
const SMOKE_UNIT_COST_USD = Number(SMOKE_UNIT_COST_MICRO) / 1_000_000;

/** The ceiling in dollars, for the operator's banner: "0.010526". */
const SMOKE_CEILING_USD = (Number(SMOKE_CEILING_ATOMIC) / 1_000_000).toFixed(6);

/** Persistent EOA storage. Each EOA file is a single-line `0x...` private
 *  key; never committed (gitignored via `.motebit/` blanket). */
const BUYER_EOA_FILE = path.join(CONFIG_DIR, "smoke-x402-buyer-eoa.txt");
const WORKER_EOA_FILE = path.join(CONFIG_DIR, "smoke-x402-worker-eoa.txt");

/** USDC contract addresses on Base mainnet + Sepolia. Mirrors the same map
 *  the relay uses internally (services/relay/src/deposit-detector.ts). */
const USDC_CONTRACTS = {
  mainnet: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as const,
  testnet: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" as const,
};

/** Network IDs in CAIP-2. */
const NETWORK_IDS = {
  mainnet: "eip155:8453" as const,
  testnet: "eip155:84532" as const,
};

export interface SmokeChain {
  /** CAIP-2 network id. */
  network: (typeof NETWORK_IDS)[keyof typeof NETWORK_IDS];
  /** The smoke's own USDC contract on that network. */
  asset: (typeof USDC_CONTRACTS)[keyof typeof USDC_CONTRACTS];
  /** The `viem/chains` export name; `submitPaidTask` imports it lazily, so
   *  this module never loads viem on CLI start. */
  chain: "base" | "baseSepolia";
}

/**
 * The only place the network id, the USDC address and the viem chain are
 * chosen. `handleSmokeX402` calls it once and passes the result on, so the
 * network the buyer signs on and the asset it signs for cannot disagree.
 */
export function smokeChain(useMainnet: boolean): SmokeChain {
  return useMainnet
    ? { network: NETWORK_IDS.mainnet, asset: USDC_CONTRACTS.mainnet, chain: "base" }
    : { network: NETWORK_IDS.testnet, asset: USDC_CONTRACTS.testnet, chain: "baseSepolia" };
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export async function handleSmokeX402(config: CliConfig): Promise<void> {
  const useMainnet = process.argv.includes("--mainnet");

  const chain = smokeChain(useMainnet);
  const network = chain.network;
  const usdcContract = chain.asset;
  const networkLabel = useMainnet ? "Base mainnet" : "Base Sepolia";

  if (useMainnet) {
    console.log(
      `WARNING: running against Base MAINNET — this will spend real USDC: it pays at most $${SMOKE_CEILING_USD} for this run; it is not a wallet limit.`,
    );
  } else {
    console.log(`Running against ${networkLabel} (testnet, no real money).`);
  }

  const relayUrl = getRelayUrl(config);
  console.log(`relay=${relayUrl}`);
  console.log(`network=${network}`);
  console.log(`usdc=${usdcContract}`);
  console.log("");

  // 1. Bootstrap (or reuse) buyer + worker EVM EOAs.
  //
  // Fresh keypairs on first run, persisted so reruns don't re-generate
  // (which would orphan funded EOAs). The keys are gitignored via the
  // `.motebit/` blanket. For mainnet, the buyer EOA must be operator-
  // funded with USDC before the smoke can settle anything; on first run
  // we print the address + funding instructions and exit.
  const buyerEoa = await loadOrGenerateEoa(BUYER_EOA_FILE, "buyer");
  const workerEoa = await loadOrGenerateEoa(WORKER_EOA_FILE, "worker");

  console.log(`buyer_eoa=${buyerEoa.address}`);
  console.log(`worker_eoa=${workerEoa.address}`);
  console.log("");

  if (useMainnet && buyerEoa.justGenerated) {
    console.log(
      "FUNDING REQUIRED: Buyer EOA was just generated. Fund it with at least $0.05 USDC on Base mainnet,\n" +
        `  then rerun this command. Send to: ${buyerEoa.address}\n` +
        `  USDC contract: ${usdcContract}\n`,
    );
    process.exit(1);
  }

  // 2. Bootstrap fresh motebit identities for buyer + worker. Distinct
  //    Ed25519 keypairs — the relay's self-delegation guard rejects
  //    submitter==executor, so buyer and worker MUST be different
  //    motebit IDs.
  console.log("→ Bootstrapping buyer + worker motebit identities...");
  const buyer = await bootstrapMotebitIdentity(relayUrl);
  const worker = await bootstrapMotebitIdentity(relayUrl);
  console.log(`buyer_id=${buyer.motebitId}`);
  console.log(`worker_id=${worker.motebitId}`);
  console.log("");

  // 3. Worker registers a paid listing pointing at its EVM EOA. The
  //    listing's pay_to_address only ARMS the relay's x402 gate; the 402's
  //    payTo is the relay treasury (`x402Config.payToAddress`), never this
  //    address — x402 is a relay-custody guest rail, and the worker is paid
  //    from its virtual account at settlement.
  console.log("→ Worker posting listing...");
  await postWorkerListing(relayUrl, worker, workerEoa.address);

  // 4. Verify the listing landed with non-null pay_to_address and
  //    non-zero unit_cost. Without this guard, a listing-write bug
  //    would silently produce a free task (x402 gate skipped) and
  //    the smoke would falsely report success.
  await assertListingValid(relayUrl, worker);

  // 5. Buyer submits paid task via @x402/fetch. The wrapped fetch
  //    handles the 402 → sign → resubmit dance automatically using
  //    the buyer's EVM EOA.
  console.log("→ Buyer submitting paid task...");
  const taskId = await submitPaidTask({
    relayUrl,
    buyer,
    buyerEoaPrivateKey: buyerEoa.privateKey,
    workerId: worker.motebitId,
    chain,
  });
  console.log(`task_id=${taskId}`);

  // 6. Worker (in-process) constructs the signed ExecutionReceipt and
  //    submits it. This drives the relay's settlement-write path
  //    (services/relay/src/tasks.ts:946) — the row that the
  //    reconciliation loop will observe in its next cycle.
  console.log("→ Worker signing + submitting receipt...");
  await submitWorkerReceipt({
    relayUrl,
    worker,
    taskId,
    submittedAtMs: Date.now() - 1000,
  });

  // 7. Verify the relay_settlements row was written. We don't have a
  //    direct settlement-by-task endpoint, but the task GET surface
  //    transitions to status=Completed when settlement lands, which is
  //    the proxy signal.
  await assertSettlementLanded({ relayUrl, workerId: worker.motebitId, taskId, buyer });

  // 8. Exit with the next-cycle observation timestamp + the rerun hint
  //    so operators can validate the read side asynchronously via
  //    `motebit smoke reconciliation`.
  const intervalMin = 15;
  const observableAt = new Date(Date.now() + intervalMin * 60_000).toISOString();
  console.log("");
  console.log("OK: paid task settled end-to-end.");
  console.log(`  next reconciliation cycle observable at ${observableAt}`);
  console.log(`  rerun verification:  motebit smoke reconciliation`);

  // Erase the in-memory Ed25519 private keys; the EVM EOA keys stay
  // persisted on disk (intentional — reused across runs).
  secureErase(buyer.privateKey);
  secureErase(worker.privateKey);
}

// ---------------------------------------------------------------------------
// EVM EOA — load or generate
// ---------------------------------------------------------------------------

interface BuyerEoa {
  address: `0x${string}`;
  privateKey: `0x${string}`;
  justGenerated: boolean;
}

async function loadOrGenerateEoa(filePath: string, label: string): Promise<BuyerEoa> {
  // Lazy import — viem is a heavy dep, skip the cost on the not-x402
  // dispatch paths.
  const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
  const { key, justGenerated } = loadOrCreateEoaKeyFile(filePath, generatePrivateKey);
  const privateKey = key as `0x${string}`;
  const account = privateKeyToAccount(privateKey);
  if (justGenerated) console.log(`Generated ${label} EOA at ${filePath} (mode 0600)`);
  return { address: account.address, privateKey, justGenerated };
}

/**
 * The EVM private key in `filePath` — it may control funds — under the
 * key-file rules (`docs/proposals/key-file-durability-v1.md`):
 *
 *  - R1: only ENOENT of the name is "no key yet". A file that exists but
 *    cannot be read, or a dangling symlink, is refused, never regenerated
 *    over.
 *  - R2: a file that does not hold a valid key is left UNTOUCHED and the run
 *    refuses — it is never overwritten, and the user is never told to delete
 *    it.
 *  - R3: narrowed to owner-only on every load; a new key is written
 *    atomically, 0600 from creation, fsync'd, in an owner-only directory.
 *
 * Exported for tests.
 */
export function loadOrCreateEoaKeyFile(
  filePath: string,
  generate: () => string,
): { key: string; justGenerated: boolean } {
  let raw: string | null = null;
  try {
    raw = fs.readFileSync(filePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT" || !isTrulyAbsent(filePath)) {
      throw new Error(
        `${filePath} exists but could not be read (${(err as NodeJS.ErrnoException).code ?? "unreadable"}); it may hold a funded key and was not changed.`,
        { cause: err },
      );
    }
  }
  if (raw != null) {
    narrowOnLoad(filePath);
    const key = raw.trim();
    if (!/^0x[0-9a-f]{64}$/i.test(key)) {
      throw new Error(
        `${filePath} is not a valid EOA private key (expected 0x + 64 hex). It was left untouched — it may still hold a key that controls funds. Move it aside yourself to have a new one generated.`,
      );
    }
    return { key, justGenerated: false };
  }
  mkdirOwnerOnly(path.dirname(filePath));
  const key = generate();
  writeFileAtomic(filePath, key, 0o600);
  return { key, justGenerated: true };
}

// ---------------------------------------------------------------------------
// Motebit identity bootstrap
// ---------------------------------------------------------------------------

export interface BootstrappedMotebit {
  motebitId: string;
  deviceId: string;
  publicKey: Uint8Array;
  privateKey: Uint8Array;
}

async function bootstrapMotebitIdentity(relayUrl: string): Promise<BootstrappedMotebit> {
  // Generate Ed25519 keypair via @motebit/crypto. UUID-derived motebit_id
  // matches what the interactive-setup flow does — server is self-sovereign
  // about IDs (services/relay/src/agents.ts:654 explicitly accepts the
  // caller-provided motebit_id).
  const keypair = await generateKeypair();
  const motebitId = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  const publicKeyHex = bytesToHex(keypair.publicKey);

  const res = await fetch(`${relayUrl}/api/v1/agents/bootstrap`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    // Signed by the key it introduces (#875 — the relay refuses it unsigned).
    body: await signedBootstrapBody({
      motebitId,
      deviceId,
      publicKeyHex,
      privateKey: keypair.privateKey,
    }),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`bootstrap failed (${String(res.status)}): ${text.slice(0, 200)}`);
  }

  // Tokens are minted per-call site with the right audience: market:listing
  // for listings, task:submit for buyer's task POST, task:result for worker's
  // receipt POST, task:query for buyer's settlement polling. Audiences live
  // in services/relay/src/auth.ts; an audience mismatch is a hard 401, not
  // a quiet authorization downgrade — pre-minting one bootstrap-time token
  // and reusing it across endpoints would silently break.
  return {
    motebitId,
    deviceId,
    publicKey: keypair.publicKey,
    privateKey: keypair.privateKey,
  };
}

async function mintSignedToken(args: {
  motebitId: string;
  deviceId: string;
  privateKey: Uint8Array;
  audience: TokenAudience;
}): Promise<string> {
  return (
    await mintAudienceToken(
      { mid: args.motebitId, did: args.deviceId, aud: args.audience },
      args.privateKey,
    )
  ).token;
}

// ---------------------------------------------------------------------------
// Worker listing
// ---------------------------------------------------------------------------

async function postWorkerListing(
  relayUrl: string,
  worker: BootstrappedMotebit,
  workerPayToAddress: string,
): Promise<void> {
  const token = await mintSignedToken({
    motebitId: worker.motebitId,
    deviceId: worker.deviceId,
    privateKey: worker.privateKey,
    audience: "market:listing",
  });
  const res = await fetch(
    `${relayUrl}/api/v1/agents/${encodeURIComponent(worker.motebitId)}/listing`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        capabilities: [SMOKE_CAPABILITY],
        pricing: [
          {
            capability: SMOKE_CAPABILITY,
            unit_cost: SMOKE_UNIT_COST_USD,
            currency: "USD",
            per: "task",
          },
        ],
        sla: { max_latency_ms: 5000, availability_guarantee: 0.99 },
        description: "smoke-x402 echo worker (auto-generated by `motebit smoke x402`)",
        pay_to_address: workerPayToAddress,
      }),
    },
  );
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`listing POST failed (${String(res.status)}): ${text.slice(0, 200)}`);
  }
}

async function assertListingValid(relayUrl: string, worker: BootstrappedMotebit): Promise<void> {
  // The listing read verifies `market:listing`, like the write; an
  // unauthenticated GET was refused and aborted every smoke run (#827).
  const token = await mintSignedToken({
    motebitId: worker.motebitId,
    deviceId: worker.deviceId,
    privateKey: worker.privateKey,
    audience: "market:listing",
  });
  const res = await fetch(
    `${relayUrl}/api/v1/agents/${encodeURIComponent(worker.motebitId)}/listing`,
    { headers: { Authorization: `Bearer ${token}` } },
  );
  if (!res.ok) {
    throw new Error(`listing GET failed (${String(res.status)})`);
  }
  const body = (await res.json()) as { pricing?: Array<{ unit_cost?: number }> };
  const sum = (body.pricing ?? []).reduce((acc, p) => acc + (p.unit_cost ?? 0), 0);
  if (sum <= 0) {
    throw new Error(
      `listing pricing sums to ${sum} — getAgentPricing would return null and silently skip the x402 gate. Smoke aborted.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Buyer paid task submission via @x402/fetch
// ---------------------------------------------------------------------------

/**
 * The viem and EOA setup for the buyer, then the payment itself through
 * `paySmokeTask` (its own module, so a test can see this call). Takes the
 * `smokeChain` result, never a separate network and flag. Exported for tests.
 */
export async function submitPaidTask(args: {
  relayUrl: string;
  buyer: BootstrappedMotebit;
  buyerEoaPrivateKey: `0x${string}`;
  workerId: string;
  chain: SmokeChain;
}): Promise<string> {
  const chain = args.chain;
  // Lazy imports — heavy deps, only loaded on the paid-flow path.
  const { createWalletClient, http, publicActions } = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const viemChains = await import("viem/chains");

  const account = privateKeyToAccount(args.buyerEoaPrivateKey);
  const walletClient = createWalletClient({
    account,
    chain: viemChains[chain.chain],
    transport: http(),
  }).extend(publicActions);

  const buyerToken = await mintSignedToken({
    motebitId: args.buyer.motebitId,
    deviceId: args.buyer.deviceId,
    privateKey: args.buyer.privateKey,
    audience: "task:submit",
  });

  return paySmokeTask({
    relayUrl: args.relayUrl,
    buyerToken,
    buyerId: args.buyer.motebitId,
    workerId: args.workerId,
    network: chain.network,
    asset: chain.asset,
    // Cast: viem's WalletClient with publicActions is structurally a
    // ClientEvmSigner (per @x402/evm signer.d.mts), but the structural
    // overlap isn't declared as a subtype relation in either library.
    // The double-unknown cast satisfies ts-eslint's no-explicit-any
    // without erasing the intentional cross-library boundary.
    signer: walletClient as unknown as SmokeSigner,
    fetchImpl: globalThis.fetch,
  });
}

// ---------------------------------------------------------------------------
// Worker receipt construction + signing
// ---------------------------------------------------------------------------

/**
 * Build + sign the worker's ExecutionReceipt for the smoke task. Exported so
 * the receipt's self-consistency (result_hash binds result) is unit-testable
 * without a live relay.
 */
export async function buildSmokeWorkerReceipt(args: {
  worker: BootstrappedMotebit;
  taskId: string;
  submittedAtMs: number;
  completedAt: number;
}): Promise<Awaited<ReturnType<typeof signExecutionReceipt>>> {
  const completedAt = args.completedAt;
  // Cut on a code-point boundary: signExecutionReceipt refuses text with an
  // unpaired surrogate (spec/execution-ledger-v1.md §11.4), so the repair
  // lives here, at the text's source.
  const result = `echo-ack-${truncateWellFormed(args.taskId, 8)}`;

  // Hashes are SHA-256 hex — the protocol contract is "what could a verifier
  // reproduce?". result_hash is hex(SHA-256(UTF-8(result))) per
  // spec/execution-ledger-v1.md § Hash fields, so the receipt is
  // self-consistent under strict verification. The smoke has no real prompt
  // string; prompt_hash commits to a canonical-JSON stand-in for the task.
  const promptCanonical = canonicalJson({ smoke: "x402", task_id: args.taskId });
  const promptHashBytes = await sha256(new TextEncoder().encode(promptCanonical));
  const resultHashBytes = await sha256(new TextEncoder().encode(result));

  const receiptBody = {
    task_id: args.taskId,
    motebit_id: args.worker.motebitId,
    public_key: bytesToHex(args.worker.publicKey),
    device_id: args.worker.deviceId,
    submitted_at: args.submittedAtMs,
    completed_at: completedAt,
    status: "completed" as const,
    result,
    tools_used: [],
    memories_formed: 0,
    prompt_hash: bytesToHex(promptHashBytes),
    result_hash: bytesToHex(resultHashBytes),
    relay_task_id: args.taskId,
    invocation_origin: "agent-to-agent" as const,
  };

  return signExecutionReceipt(receiptBody, args.worker.privateKey);
}

async function submitWorkerReceipt(args: {
  relayUrl: string;
  worker: BootstrappedMotebit;
  taskId: string;
  submittedAtMs: number;
}): Promise<void> {
  const signed = await buildSmokeWorkerReceipt({
    worker: args.worker,
    taskId: args.taskId,
    submittedAtMs: args.submittedAtMs,
    completedAt: Date.now(),
  });

  const token = await mintSignedToken({
    motebitId: args.worker.motebitId,
    deviceId: args.worker.deviceId,
    privateKey: args.worker.privateKey,
    audience: "task:result",
  });
  const res = await fetch(
    `${args.relayUrl}/agent/${encodeURIComponent(args.worker.motebitId)}/task/${encodeURIComponent(args.taskId)}/result`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(signed),
    },
  );
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`receipt POST failed (${String(res.status)}): ${text.slice(0, 200)}`);
  }
}

// ---------------------------------------------------------------------------
// Settlement verification
// ---------------------------------------------------------------------------

async function assertSettlementLanded(args: {
  relayUrl: string;
  workerId: string;
  taskId: string;
  buyer: BootstrappedMotebit;
}): Promise<void> {
  // Mint a fresh `task:query` token for the buyer — the GET task endpoint
  // requires this specific audience (services/relay/src/tasks.ts:2147).
  // Re-using a different-audience token would 401 every poll and produce
  // a misleading "settlement did not land" error message.
  const buyerToken = await mintSignedToken({
    motebitId: args.buyer.motebitId,
    deviceId: args.buyer.deviceId,
    privateKey: args.buyer.privateKey,
    audience: "task:query",
  });

  // Poll the task GET surface — its status flips to Completed (and a
  // receipt body becomes visible) when settlement lands. 60-second
  // ceiling matches the relay's TASK_TTL_MS / 10 — enough for any
  // realistic Ed25519 verify + DB transaction round-trip.
  const deadline = Date.now() + 60_000;
  let lastStatus = "(unknown)";
  let lastNonOk = "";
  while (Date.now() < deadline) {
    const res = await fetch(
      `${args.relayUrl}/agent/${encodeURIComponent(args.workerId)}/task/${encodeURIComponent(args.taskId)}`,
      { headers: { Authorization: `Bearer ${buyerToken}` } },
    );
    if (res.ok) {
      const body = (await res.json()) as {
        task?: { status?: string };
        receipt?: { status?: string } | null;
      };
      lastStatus = body.task?.status ?? lastStatus;
      if (body.receipt && body.task?.status === "completed") {
        return;
      }
    } else {
      // Capture the last non-2xx body so the timeout error is honest about
      // what actually went wrong — auth issues vs settlement-pipeline stalls
      // need different remedies.
      lastNonOk = `HTTP ${String(res.status)}: ${(await res.text()).slice(0, 200)}`;
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(
    `settlement did not land within 60s — last task.status=${lastStatus}; ${lastNonOk ? `last_http=${lastNonOk}; ` : ""}the receipt POST returned 200 but the relay's settlement pipeline did not transition the task to completed; check relay logs for receipt verification or settlement errors.`,
  );
}
