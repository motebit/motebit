/**
 * `motebit smoke x402` — the buyer's payment, bounded by what the smoke itself
 * computed.
 *
 * A relay's 402 is a request. It never chooses the amount, the asset, the
 * network, the transfer method, a second signature, or the validity window:
 * the smoke's buyer signs exactly one EIP-3009 `transferWithAuthorization`,
 * and only for a requirement that matches the smoke's own network, asset and
 * ceiling. The ceiling bounds ONE invocation, not the wallet — nothing
 * aggregates across runs, so N runs can pay N times.
 *
 * Kept in its own module so a test can mock `paySmokeTask` and see the call
 * `submitPaidTask` (in `smoke-x402.ts`) makes: a `vi.mock` never intercepts a
 * call made inside the module it mocks.
 *
 * `@x402/*` are imported lazily (heavy; only the paid path loads them).
 */

import * as crypto from "node:crypto";
import { PLATFORM_FEE_RATE, toMicro } from "@motebit/sdk";
import type { registerExactEvmScheme as RegisterExactEvmScheme } from "@x402/evm/exact/client";

// ---------------------------------------------------------------------------
// The ceiling — computed the way the relay computes the gross, in integers
// ---------------------------------------------------------------------------

/** Capability label exposed in the worker's listing and the task body. */
export const SMOKE_CAPABILITY = "echo";

/** The listing's net unit cost, in integer micro-units (1 USD = 1,000,000). */
export const SMOKE_UNIT_COST_MICRO = 10_000n;

/** The protocol's DEFAULT platform fee, in parts per million (50_000n). A
 *  relay charging more is refused by the smoke — fail-closed by design; the
 *  402's own `platform_fee_rate` is the relay's word and is never read.
 *  `toMicro` is `Math.round(x * 1_000_000)` — the canonical converter
 *  (check-money-boundary), here scaling a rate to parts per million. */
export const SMOKE_FEE_PPM = BigInt(toMicro(PLATFORM_FEE_RATE));

/**
 * The relay's gross for a net, in integers: the relay computes
 * `toMicro(net / (1 - feeRate))`, and `toMicro` is `Math.round`, so this is
 * `net * 1e6 / (1e6 - feePpm)` rounded half-up. USDC has 6 decimals, so one
 * atomic unit is one micro-unit.
 */
export function ceilingAtomic(netMicro: bigint, feePpm: bigint): bigint {
  const denominator = 1_000_000n - feePpm;
  return (2n * netMicro * 1_000_000n + denominator) / (2n * denominator);
}

/** The most this smoke signs for, per invocation: 10526n ($0.010526). */
export const SMOKE_CEILING_ATOMIC = ceilingAtomic(SMOKE_UNIT_COST_MICRO, SMOKE_FEE_PPM);

/** The longest validity window the smoke signs (the relay's default is 300). */
export const SMOKE_MAX_TIMEOUT_SECONDS = 600;

// ---------------------------------------------------------------------------
// The policy
// ---------------------------------------------------------------------------

export interface SmokePaymentExpect {
  /** CAIP-2 network the smoke itself chose (`smokeChain`). */
  network: string;
  /** The smoke's own USDC contract for that network. */
  asset: string;
  /** The most the smoke signs for, in atomic units. */
  ceilingAtomic: bigint;
}

/**
 * Why the smoke will not sign `requirement`, or `null` when it will. Every
 * predicate must hold; the first that fails is the reason.
 */
export function smokeRequirementRefusal(
  expect: SmokePaymentExpect,
  x402Version: number,
  requirement: unknown,
): string | null {
  // 1. Version: the amount field is chosen by the version, and the version by
  //    the relay, so v1 is refused outright.
  if (x402Version !== 2) return `x402Version ${String(x402Version)}, not 2`;
  const r = (requirement ?? {}) as Record<string, unknown>;
  // 2. Scheme.
  if (r.scheme !== "exact") return `scheme ${JSON.stringify(r.scheme)}, not "exact"`;
  // 3. Network: exactly the smoke's own.
  if (r.network !== expect.network) {
    return `network ${JSON.stringify(r.network)}, not ${expect.network}`;
  }
  // 4. Asset: the smoke's own USDC contract, compared as an address.
  if (typeof r.asset !== "string" || r.asset.toLowerCase() !== expect.asset.toLowerCase()) {
    return `asset ${JSON.stringify(r.asset)}, not ${expect.asset}`;
  }
  // 5. Transfer method: absent or EIP-3009 (closes the permit2 / EIP-2612 branches).
  const extra = (r.extra ?? undefined) as Record<string, unknown> | undefined;
  const method = extra?.assetTransferMethod;
  if (method !== undefined && method !== "eip3009") {
    return `assetTransferMethod ${JSON.stringify(method)}, not "eip3009"`;
  }
  // 6. Amount: read from `amount` only (what v2 exact signs), decimal digits only.
  const amount = r.amount;
  if (typeof amount !== "string" || !/^[0-9]+$/.test(amount)) {
    return `amount ${JSON.stringify(amount)} is not a decimal-digit string`;
  }
  if (!(BigInt(amount) <= expect.ceilingAtomic)) {
    return `amount ${amount} exceeds ${String(expect.ceilingAtomic)}`;
  }
  // 7. Window: a JS integer in (0, 600]. A string would concatenate into validBefore.
  const timeout = r.maxTimeoutSeconds;
  if (
    typeof timeout !== "number" ||
    !Number.isInteger(timeout) ||
    !(timeout > 0 && timeout <= SMOKE_MAX_TIMEOUT_SECONDS)
  ) {
    return `maxTimeoutSeconds ${JSON.stringify(timeout)} is not an integer in (0, ${String(SMOKE_MAX_TIMEOUT_SECONDS)}]`;
  }
  return null;
}

/**
 * The x402 client policy: keeps only the requirements the smoke will sign.
 * `onRefuse` receives each refusal's reason (for the operator's report).
 */
export function smokePaymentPolicy(
  expect: SmokePaymentExpect,
  onRefuse?: (reason: string) => void,
): <R>(x402Version: number, requirements: R[]) => R[] {
  return <R>(x402Version: number, requirements: R[]): R[] =>
    requirements.filter((requirement) => {
      const reason = smokeRequirementRefusal(expect, x402Version, requirement);
      if (reason !== null) onRefuse?.(reason);
      return reason === null;
    });
}

/** Why the 402's `extensions` refuse the payment, or `null` when there are none. */
export function smokeExtensionsRefusal(extensions: unknown): string | null {
  if (extensions === undefined || extensions === null) return null;
  if (
    typeof extensions === "object" &&
    !Array.isArray(extensions) &&
    Object.keys(extensions).length === 0
  ) {
    return null;
  }
  const keys =
    typeof extensions === "object" ? Object.keys(extensions).join(", ") : typeof extensions;
  return `the 402 declares extensions (${keys}); this smoke signs none`;
}

// ---------------------------------------------------------------------------
// The three failure classes
// ---------------------------------------------------------------------------

/** The prefix `@x402/fetch` puts on every failure inside payment creation. */
const REFUSED_PREFIX = "Failed to create payment payload: ";

interface PaymentState {
  signed: boolean;
  authorization?: { from: string; nonce: string; validBefore: string };
  refusals: string[];
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function oneLine(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 300 ? `${flat.slice(0, 300)}…` : flat;
}

/** REFUSED: nothing was signed, and the library refused before or while signing. */
function refusedFailure(state: PaymentState, network: string, message: string, cause: unknown) {
  const libraryReason = message.slice(REFUSED_PREFIX.length);
  const reason =
    state.refusals.length > 0 && libraryReason.includes("filtered out by policies")
      ? [...new Set(state.refusals)].join("; ")
      : libraryReason;
  return new Error(
    `smoke-x402: the relay's 402 asked for a payment this smoke will not sign (${oneLine(reason)}). This smoke signs at most ${String(SMOKE_CEILING_ATOMIC)} atomic USDC (EIP-3009) on ${network}. Nothing was signed.`,
    { cause },
  );
}

/** TRANSPORT: nothing was signed, and the failure came before any payment was created. */
function transportFailure(message: string, cause?: unknown): Error {
  return new Error(
    `smoke-x402: the request failed before any payment was created (${oneLine(message)}). Nothing was signed.`,
    cause === undefined ? undefined : { cause },
  );
}

/** SIGNED: an authorization exists and may already be settled. */
function signedFailure(state: PaymentState, network: string, cause: unknown): Error {
  const from = state.authorization?.from ?? "unknown";
  const nonce = state.authorization?.nonce ?? "unknown";
  const validBefore = state.authorization?.validBefore ?? "unknown";
  return new Error(
    `smoke-x402: a payment authorization WAS signed (payer ${from}, nonce ${nonce}, valid until ${validBefore}) and may already be settled. Do not rerun before it expires. The onchain truth is USDC authorizationState(${from}, ${nonce}) on ${network}. The relay's /api/v1/admin/x402-settlements lists only pending and failed records (the list is limited to the most recent records), so absence there means credited OR never received.`,
    { cause },
  );
}

/** Sorts a thrown failure into exactly one class, decided by the `signed` flag. */
function classifyThrown(state: PaymentState, network: string, err: unknown): Error {
  if (state.signed) return signedFailure(state, network, err);
  const message = errorMessage(err);
  if (message.startsWith(REFUSED_PREFIX)) return refusedFailure(state, network, message, err);
  return transportFailure(message, err);
}

// ---------------------------------------------------------------------------
// paySmokeTask
// ---------------------------------------------------------------------------

export type SmokeSigner = Parameters<typeof RegisterExactEvmScheme>[1]["signer"];

export interface PaySmokeTaskArgs {
  relayUrl: string;
  /** `task:submit` token for the buyer motebit. */
  buyerToken: string;
  /** The buyer's motebit id (the task's `submitted_by`). */
  buyerId: string;
  workerId: string;
  /** CAIP-2 network from `smokeChain`. */
  network: string;
  /** USDC contract from `smokeChain`. */
  asset: string;
  signer: SmokeSigner;
  fetchImpl: typeof globalThis.fetch;
}

/**
 * Submits the smoke's paid task through x402, signing at most one EIP-3009
 * authorization within the ceiling. Returns the relay's `task_id`.
 */
export async function paySmokeTask(args: PaySmokeTaskArgs): Promise<string> {
  const { wrapFetchWithPayment, x402Client } = await import("@x402/fetch");
  const { registerExactEvmScheme } = await import("@x402/evm/exact/client");

  const state: PaymentState = { signed: false, refusals: [] };
  const client = new x402Client();
  registerExactEvmScheme(client, { signer: args.signer });
  client.registerPolicy(
    smokePaymentPolicy(
      { network: args.network, asset: args.asset, ceilingAtomic: SMOKE_CEILING_ATOMIC },
      (reason) => state.refusals.push(reason),
    ),
  );
  // Policies never see the 402's `extensions`; this guard covers them.
  client.onBeforePaymentCreation((ctx) => {
    const reason = smokeExtensionsRefusal(ctx.paymentRequired.extensions);
    if (reason !== null) return Promise.resolve({ abort: true as const, reason });
    return Promise.resolve();
  });
  client.onAfterPaymentCreation((ctx) => {
    // First, before any narrowing: a narrowing failure must never leave
    // `signed` false after a signature exists.
    state.signed = true;
    const payload = ctx.paymentPayload.payload as Record<string, unknown> | undefined;
    const authorization = payload?.authorization as Record<string, unknown> | undefined;
    if (authorization != null) {
      state.authorization = {
        from: String(authorization.from),
        nonce: String(authorization.nonce),
        validBefore: String(authorization.validBefore),
      };
    }
    return Promise.resolve();
  });
  const fetchWithPay = wrapFetchWithPayment(args.fetchImpl, client);

  const taskBody = {
    submitted_by: args.buyerId,
    capability: SMOKE_CAPABILITY,
    prompt: `motebit smoke x402 — ${new Date().toISOString()}`,
    invocation_origin: "user-tap" as const,
  };

  let res: Response;
  try {
    res = await fetchWithPay(`${args.relayUrl}/agent/${encodeURIComponent(args.workerId)}/task`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${args.buyerToken}`,
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: JSON.stringify(taskBody),
    });
  } catch (err) {
    throw classifyThrown(state, args.network, err);
  }

  if (!res.ok) {
    let text = "";
    try {
      text = (await res.text()).slice(0, 200);
    } catch {
      /* the status is the report */
    }
    const detail = `paid task POST failed (${String(res.status)}): ${text}`;
    throw state.signed
      ? signedFailure(state, args.network, new Error(detail))
      : transportFailure(detail);
  }

  // A 200 whose body is malformed or carries no task_id after a signature is
  // SIGNED class: money has likely moved.
  let body: { task_id?: unknown } | undefined;
  try {
    body = (await res.json()) as { task_id?: unknown };
  } catch {
    body = undefined;
  }
  const taskId = body?.task_id;
  if (typeof taskId !== "string" || taskId === "") {
    const detail = "paid task POST returned no task_id";
    throw state.signed
      ? signedFailure(state, args.network, new Error(detail))
      : transportFailure(detail);
  }
  return taskId;
}
