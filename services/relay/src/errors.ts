/**
 * Structured error hierarchy for relay security and economic boundaries.
 *
 * Each error carries a machine-readable `code` and HTTP `statusCode`, enabling
 * programmatic error handling without coupling to message strings. The global
 * error handler in middleware.ts catches RelayError and returns the appropriate
 * HTTP response with a JSON body: { error, code, status }.
 */

// ── Base ────────────────────────────────────────────────────────────────────

/** Base class for all relay errors. Includes error code for programmatic handling. */
export class RelayError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode: number = 500, options?: ErrorOptions) {
    super(message, options);
    this.name = "RelayError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

// ── Auth boundary ───────────────────────────────────────────────────────────

export class AuthenticationError extends RelayError {
  constructor(
    code:
      | "AUTH_MISSING_TOKEN"
      | "AUTH_INVALID_TOKEN"
      | "AUTH_TOKEN_EXPIRED"
      | "AUTH_TOKEN_BLACKLISTED"
      | "AUTH_AGENT_REVOKED"
      | "AUTH_LEGACY_TOKEN",
    message: string,
    options?: ErrorOptions,
  ) {
    super(code, message, 401, options);
    this.name = "AuthenticationError";
  }
}

export class AuthorizationError extends RelayError {
  constructor(
    code:
      "AUTHZ_DEVICE_NOT_AUTHORIZED" | "AUTHZ_NOT_TASK_PARTICIPANT" | "AUTHZ_INVALID_CREDENTIALS",
    message: string,
    options?: ErrorOptions,
  ) {
    super(code, message, 403, options);
    this.name = "AuthorizationError";
  }
}

/**
 * A guardian recovery under a guardian set WITHOUT provenance — by a request
 * not proven with the identity's current key (a paired device's own token,
 * the operator's master token, or a record from before provenance existed).
 * Such a guardian authorizes no key change (identity-authority-writers.md I1,
 * §3.2): a paired device could otherwise plant a guardian it controls and
 * recover the identity to a key of its choosing.
 */
export class GuardianNotProvenError extends RelayError {
  /**
   * `provable`: the identity has a key a request can prove (a holder, or a
   * sovereign id), so the owner can fix it. `legacy`: a non-sovereign id with
   * no held key — no request can prove its key, so there is no fix to name
   * (D2; `guardianEvidencePossible`).
   */
  constructor(kind: "provable" | "legacy" = "provable", options?: ErrorOptions) {
    super(
      "GUARDIAN_NOT_PROVEN",
      kind === "legacy"
        ? "Guardian recovery refused: the guardian on file was not set by a request proven with this identity's current key, and none can be: this is a legacy (non-sovereign) identity with no key the relay holds as its own. Guardian recovery is not available for it — it needs a sovereign identity (the evidence path for legacy identities is not built)."
        : "Guardian recovery refused: the guardian on file was not set by a request proven with this identity's current key. To enable recovery, re-set the guardian with a request proven by the current identity key — POST /api/v1/agents/register with guardian_public_key and guardian_attestation, authenticated by a device holding the identity key — then retry.",
      403,
      options,
    );
    this.name = "GuardianNotProvenError";
  }
}

/**
 * A guardian recovery while guardian recovery is suspended on this relay (P0
 * containment, `guardian-recovery-containment.ts`). Every recovery is refused,
 * whatever its guardian or signatures; ordinary rotation is unaffected.
 */
export class GuardianRecoverySuspendedError extends RelayError {
  constructor(options?: ErrorOptions) {
    super(
      "GUARDIAN_RECOVERY_SUSPENDED",
      "Guardian recovery is temporarily suspended on this relay. No guardian recovery is applied, whatever its guardian or signatures. Ordinary key rotation (signed by the current key, old_key_signature) and guardian registration are unaffected.",
      503,
      options,
    );
    this.name = "GuardianRecoverySuspendedError";
  }
}

/**
 * STOPGAP (2026-11-30, until authenticated pairing ships): seed-transfer
 * pairing is suspended on this relay (`pairing.ts`, config `pairingSuspended`).
 * `/pairing/initiate` and `/pairing/:id/approve` refuse; enrolled devices and
 * every other route are unaffected. The client refusal (`@motebit/sync-engine`
 * `PairingClient`) is the boundary; this is the operational half. Same
 * guidance as the client's `PAIRING_SUSPENDED_MESSAGE`.
 */
export class PairingSuspendedError extends RelayError {
  constructor(options?: ErrorOptions) {
    super(
      "PAIRING_SUSPENDED",
      "Device pairing is suspended: it sends this identity's key through the relay in a way a compromised relay could intercept. " +
        "To bring up a new device, restore your identity there from your recovery seed in the CLI, desktop, or mobile app (not the web app). " +
        "Restoring the identity does not restore memories or responsibilities.",
      503,
      options,
    );
    this.name = "PairingSuspendedError";
  }
}

/**
 * A guardian set for an identity whose guardian could never carry provenance
 * — a legacy (non-sovereign) id with no held key, which no request can prove
 * (D2; `guardianEvidencePossible`). Refused at `/agents/register` rather than
 * stored as a guardian that can never authorize a recovery.
 */
export class GuardianUnprovableError extends RelayError {
  constructor(options?: ErrorOptions) {
    super(
      "GUARDIAN_REQUIRES_SOVEREIGN_IDENTITY",
      "guardian_public_key refused: this is a legacy (non-sovereign) identity with no key the relay holds as its own, so no request can prove the identity's key and a guardian set for it could never authorize a recovery. Guardian recovery needs a sovereign identity (the evidence path for legacy identities is not built).",
      400,
      options,
    );
    this.name = "GuardianUnprovableError";
  }
}

// ── Economic boundary ───────────────────────────────────────────────────────

/**
 * A payment this request already made, credited to the payer's virtual account
 * before the request was refused (#901): the refusal body names it so the
 * client does not pay again.
 */
export interface CreditedPayment {
  /** Amount credited, integer micro-units. */
  amount_micro: number;
  /** Ledger reference of the credit (`relay_transactions.reference_id`). */
  reference: string;
  /** The account it sits in. */
  motebit_id: string;
}

export class InsufficientFundsError extends RelayError {
  /** Set when this request's own payment was credited before the refusal. */
  readonly creditedPayment?: CreditedPayment;
  constructor(
    message: string = "Insufficient funds",
    options?: ErrorOptions & { creditedPayment?: CreditedPayment },
  ) {
    super("INSUFFICIENT_FUNDS", message, 402, options);
    this.name = "InsufficientFundsError";
    if (options?.creditedPayment != null) this.creditedPayment = options.creditedPayment;
  }
}

export class SettlementError extends RelayError {
  constructor(
    code: "SETTLEMENT_FAILED" | "SETTLEMENT_DOUBLE_SETTLE" | "SETTLEMENT_RECEIPT_INVALID",
    message: string,
    options?: ErrorOptions,
  ) {
    super(code, message, 500, options);
    this.name = "SettlementError";
  }
}

export class AllocationError extends RelayError {
  constructor(
    code: "ALLOCATION_HOLD_FAILED" | "ALLOCATION_BUDGET_EXCEEDED",
    message: string,
    options?: ErrorOptions,
  ) {
    super(code, message, 409, options);
    this.name = "AllocationError";
  }
}

// ── Rate limiting ───────────────────────────────────────────────────────────

export class RateLimitError extends RelayError {
  readonly retryAfter: number;

  constructor(
    message: string = "Rate limit exceeded",
    retryAfter: number = 60,
    options?: ErrorOptions,
  ) {
    super("RATE_LIMIT_EXCEEDED", message, 429, options);
    this.name = "RateLimitError";
    this.retryAfter = retryAfter;
  }
}

// ── Federation ──────────────────────────────────────────────────────────────

export class FederationError extends RelayError {
  constructor(
    code:
      | "FEDERATION_PEER_UNKNOWN"
      | "FEDERATION_SIGNATURE_INVALID"
      | "FEDERATION_DISABLED"
      | "FEDERATION_PEER_BLOCKED"
      | "FEDERATION_FORWARD_FAILED",
    message: string,
    statusCode: number = 502,
    options?: ErrorOptions,
  ) {
    super(code, message, statusCode, options);
    this.name = "FederationError";
  }
}

// ── Task ────────────────────────────────────────────────────────────────────

export class TaskError extends RelayError {
  constructor(
    code:
      | "TASK_NOT_FOUND"
      | "TASK_EXPIRED"
      | "TASK_ALREADY_CLAIMED"
      | "TASK_ALREADY_ANSWERED"
      | "TASK_INVALID_INPUT"
      | "TASK_QUEUE_FULL"
      | "TASK_PER_SUBMITTER_LIMIT"
      | "TASK_CONFLICT"
      | "TASK_P2P_INELIGIBLE"
      | "TASK_P2P_NO_ADDRESS"
      | "TASK_P2P_ADDRESS_MISMATCH"
      | "TASK_P2P_AMOUNT_MISMATCH"
      | "TASK_P2P_FEE_ADDRESS_MISMATCH"
      | "TASK_P2P_FEE_AMOUNT_MISMATCH"
      | "TASK_P2P_PROOF_REQUIRED"
      | "TASK_P2P_PROOF_REPLAYED"
      | "TASK_P2P_PROOF_ALREADY_ADMITTED"
      | "TASK_P2P_PROOF_NOT_PAYER"
      | "TASK_P2P_PROOF_UNVERIFIED"
      | "TASK_P2P_WORKER_NO_IDENTITY_KEY"
      | "TASK_X402_SETTLEMENT_FAILED"
      | "TASK_X402_PAYMENT_UNBOUND"
      | "TASK_X402_OUTCOME_UNKNOWN"
      | "TASK_X402_OUTCOME_PENDING"
      | "TASK_X402_PAYMENT_REPLAYED"
      | "TASK_GRANT_REVOKED"
      // A capability-routing request refused before admission because
      // federated discovery failed and no free local worker exists (#923
      // PR 3a, delegation-v1 1.6); the Idempotency-Key is freed.
      | "TASK_ROUTING_UNAVAILABLE"
      // The relay-wide freeze code, carried by an x402 outcome the freeze
      // left uncredited (`X402OutcomeUnknownError` phase "frozen").
      | "EMERGENCY_FROZEN",
    message: string,
    statusCode: number = 400,
    options?: ErrorOptions,
  ) {
    super(code, message, statusCode, options);
    this.name = "TaskError";
  }
}

/**
 * A P2P payment proof that is already bound to an admitted task (#918): one
 * onchain payment funds exactly one task. A refusal before admission (the key
 * is freed). `existingTaskId` is set only when the caller is entitled to see
 * that task (`mayDiscloseAdmittedTask`: the operator, or the token-verified
 * submitter of a token-verified admission); otherwise no id (cf. #903).
 */
export class P2pProofAlreadyAdmittedError extends TaskError {
  readonly existingTaskId?: string;
  constructor(existingTaskId: string | undefined, options?: ErrorOptions) {
    super(
      "TASK_P2P_PROOF_ALREADY_ADMITTED",
      existingTaskId != null
        ? `This payment proof (tx_hash) already funds task ${existingTaskId}; each onchain payment funds exactly one task. Poll that task's result, or replay the Idempotency-Key that admitted it. A new task needs a new payment.`
        : "This payment proof (tx_hash) already funds another task; each onchain payment funds exactly one task. A new task needs a new payment.",
      409,
      options,
    );
    this.name = "P2pProofAlreadyAdmittedError";
    if (existingTaskId != null) this.existingTaskId = existingTaskId;
  }
}

/** The x402 settlement record a refusal names (#907 round 2). No task content. */
export interface X402SettlementRef {
  /** The EIP-3009 authorizer (payer), lowercase. */
  payer: string;
  /** The authorization nonce, lowercase. */
  nonce: string;
  amount_micro: number;
  /** The account a landed payment is credited to. */
  delegator: string;
  network: string;
  status: string;
  /** Unix seconds; an unexecuted authorization can never land after this. */
  valid_before: number;
}

/**
 * The x402 settle did not end in a known state (a timeout, a 5xx, a network
 * error, an unrecognised refusal, a settlement that cannot be attributed), or
 * an earlier request under this key is still in that state ("pending"). The
 * transfer may have landed: the client must NOT pay again. The record is
 * reconciled from the chain, and a landed payment is credited once to
 * `delegator`'s account.
 */
export class X402OutcomeUnknownError extends TaskError {
  readonly settlement?: X402SettlementRef;
  /**
   * `frozen`: the transfer SETTLED onchain, and the emergency freeze (which
   * landed during the settle call) refused its credit — a 503
   * `EMERGENCY_FROZEN` that still names the record, so the client knows not
   * to pay again. The reconciler credits it once after unfreeze.
   */
  constructor(
    settlement: X402SettlementRef | undefined,
    phase: "unknown" | "pending" | "frozen" = "unknown",
  ) {
    super(
      phase === "pending"
        ? "TASK_X402_OUTCOME_PENDING"
        : phase === "frozen"
          ? "EMERGENCY_FROZEN"
          : "TASK_X402_OUTCOME_UNKNOWN",
      (phase === "pending"
        ? "An earlier request under this Idempotency-Key paid via x402 and its outcome is still being reconciled. "
        : phase === "frozen"
          ? "The x402 payment settled onchain, but the relay entered emergency freeze before crediting it. "
          : "The x402 payment outcome is unknown: the transfer may have landed. ") +
        (phase === "frozen"
          ? "Do NOT pay again. Once the freeze lifts it is reconciled against the chain and credited once to the delegator's account, and a same-key retry after that is funded from the account. No task was admitted."
          : "Do NOT pay again. It is reconciled against the chain; if it landed it is credited once to the delegator's account, and a same-key retry after that is funded from the account. No task was admitted."),
      phase === "pending" ? 409 : phase === "frozen" ? 503 : 402,
    );
    this.name = "X402OutcomeUnknownError";
    if (settlement != null) this.settlement = settlement;
  }
}

/** This signed EIP-3009 authorization already has a settlement record: never settled twice. */
export class X402PaymentReplayedError extends TaskError {
  readonly settlement?: X402SettlementRef;
  constructor(settlement: X402SettlementRef | undefined) {
    super(
      "TASK_X402_PAYMENT_REPLAYED",
      "This x402 payment (EIP-3009 authorization) was already presented to this relay; one authorization is settled at most once. It was not settled again. A new task needs a new payment.",
      409,
    );
    this.name = "X402PaymentReplayedError";
    if (settlement != null) this.settlement = settlement;
  }
}

// ── Emergency freeze ────────────────────────────────────────────────────────

/**
 * A money-moving write refused because the relay is frozen. Raised from the
 * write's own transaction by the freeze guards (`installFreezeMoneyGuards`),
 * so a request or replay already past the entry check when the freeze landed
 * commits nothing. Its claim or queue entry is left as it was; the work
 * resumes after unfreeze.
 */
export class EmergencyFrozenError extends RelayError {
  constructor(
    message: string = "Relay is in emergency freeze mode — money-moving writes are suspended",
    options?: ErrorOptions,
  ) {
    super("EMERGENCY_FROZEN", message, 503, options);
    this.name = "EmergencyFrozenError";
  }
}
