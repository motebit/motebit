/**
 * Invoke Capability — deterministic surface-affordance → delegation path.
 *
 * Sibling of `interactive-delegation.ts`. Where that path lets the AI loop
 * decide whether to delegate, this one takes an explicit capability name and
 * submits directly. No model in the routing path. No fall-through to the AI
 * loop on failure. Honest degradation: the failure is surfaced verbatim.
 *
 * See `docs/doctrine/surface-determinism.md` for the principle and
 * `plan/cuddly-dancing-sunset.md` for the failure-mode taxonomy this
 * implements.
 */

import type { ExecutionReceipt, IntentOrigin } from "@motebit/sdk";

import type { StreamChunk } from "./runtime-config.js";
import {
  selectAndRunDelegation,
  paymentNoticeChunk,
  type ConfirmP2pPayment,
  type BuildP2pPayment,
  type DelegationError,
  type DelegationErrorCode,
  type DelegationResult,
} from "./relay-delegation.js";
import {
  acknowledgementOf,
  type RelayBindingSnapshot,
  type RelayBindingSource,
} from "./relay-binding.js";

export type { DelegationError, DelegationErrorCode };

export interface InvokeCapabilityDeps {
  motebitId: string;
  logger: { warn(message: string, context?: Record<string, unknown>): void };
  /**
   * Bump trust from a verified receipt. Best-effort. `relayUrl` is the tap's
   * own relay — the capabilities fetch the bump makes goes there.
   */
  bumpTrustFromReceipt: (receipt: ExecutionReceipt, relayUrl: string) => Promise<void>;
  /** Stash the receipt so a concurrent AI loop's handleAgentTask can drain it. */
  stashReceipt: (receipt: ExecutionReceipt) => void;
  /**
   * The sovereign rail's atomic multi-leg payment builder, bound by the runtime
   * from its `SovereignWalletRail`. Present only when a sovereign wallet is
   * configured. When present (and the binding carries a pinned `relayPublicKey`),
   * a paid cross-agent capability settles peer-to-peer instead of relay-custody;
   * absent → every delegation uses the relay-mediated path.
   */
  buildP2pPayment?: BuildP2pPayment;
  /**
   * The same rail's read-only "did the payment land anyway?" lookup (#885).
   * Absent ⇒ a builder error is `payment_status_unknown` (recorded, never retried).
   */
  confirmP2pPayment?: ConfirmP2pPayment;
  /**
   * The runtime's paid-intent ledger (#435/#874). A user tap is a paid path
   * like the AI loop's: threading the ledger here means a tap cannot re-buy
   * work whose result is still outstanding, and a tap whose payment settles
   * without a delivered result is recorded for `/result` to recover.
   */
  paidIntentLedger?: import("./paid-intent-ledger.js").PaidIntentLedger;
  /**
   * The first-person selection for an UNPINNED paid tap (D1): built per tap
   * for its capability. Without it an unpinned tap over more than one
   * candidate, one priced, refuses (`worker_selection_required`).
   */
  workerSelectionFor?: (capability: string) => import("./relay-delegation.js").HireSelection;
  /** The owner's block, asked for a PINNED tap before any network read. */
  isWorkerBlocked?: import("./relay-delegation.js").IsWorkerBlocked;
}

export interface InvokeCapabilityOptions {
  /**
   * Invocation provenance. Default `"user-tap"` — that's the surface this
   * primitive exists to serve. Schedulers and agent-to-agent composers MAY
   * pass other values.
   */
  invocationOrigin?: IntentOrigin;
  /** Abort the in-flight poll. The relay continues processing server-side. */
  signal?: AbortSignal;
  /**
   * Per-invocation cold-start acknowledgment (overrides the config default).
   * The surface sets this from an explicit user opt-in so a paid delegation to
   * a NEW worker (no trust history) is admitted by the relay's P2P eligibility
   * gate rather than falling back to relay-mode. Read fresh per call so a live
   * preference toggle takes effect without a rebind. Absent ⇒ the binding's
   * `acknowledgeNoHistoryRisk`.
   */
  acknowledgeNoHistoryRisk?: boolean;
  /**
   * Pin the delegation to a SPECIFIC worker (the agent the user explicitly tapped
   * to hire), rather than letting capability-discovery pick the first eligible
   * candidate. This is the deterministic "pin who" the surface-determinism
   * doctrine requires for a user-tap hire: the tap names the worker; the runtime
   * does not re-derive it. When set, discovery still resolves the worker's price +
   * settlement address, but only for THIS `motebit_id` — if that worker doesn't
   * advertise the capability P2P-eligibly, the delegation fails closed
   * (`no_routing`) rather than silently substituting a different worker. Absent ⇒
   * capability routing picks (the chip path, e.g. `review_pr`).
   */
  targetWorkerId?: string;
}

/**
 * New `StreamChunk` variant (additive to the union in `./index.ts`). Emitted
 * by this path when a failure is surfaced to the UI. The chat layer maps each
 * code to its user-visible copy — no string parsing.
 */
export interface InvokeErrorChunk {
  type: "invoke_error";
  code: DelegationErrorCode;
  /** Not user-facing verbatim — the UI renders copy per code. */
  message: string;
  retryAfterSeconds?: number;
  status?: number;
}

export class InvokeCapabilityManager {
  /**
   * @param deps the runtime's non-relay dependencies.
   * @param getBinding the runtime's ONE relay binding (`relay-binding.ts`).
   *   Each tap reads it once, when it starts; the manager holds no relay URL,
   *   token source or key of its own.
   */
  constructor(
    private readonly deps: InvokeCapabilityDeps,
    private readonly getBinding: RelayBindingSource,
  ) {}

  /**
   * Submit a single-capability task to the relay and yield the deterministic
   * `StreamChunk` sequence the chat layer already knows how to render:
   *
   *   delegation_start → delegation_complete (full_receipt) → result
   *
   * On failure, yields an `invoke_error` chunk and stops. No fall-through.
   */
  async *invokeCapability(
    capability: string,
    prompt: string,
    options: InvokeCapabilityOptions = {},
  ): AsyncGenerator<StreamChunk> {
    // The tap's ONE snapshot of the binding, read before anything else.
    const binding = this.getBinding();
    if (binding == null || !binding.invokeCapability) {
      // Not bound for taps (first-run state, signed-out device, a
      // Disconnect): surfaced through the same `invoke_error` taxonomy every
      // other failure uses, so the chat layer renders a remediation.
      yield {
        type: "invoke_error",
        code: "sync_not_enabled",
        message: "invokeCapability is not bound to a relay on this runtime",
      };
      return;
    }
    const invocationOrigin = options.invocationOrigin ?? "user-tap";
    const server = "relay";
    const tool = "invoke_capability";

    // Mirrors the `delegation_start` shape the AI-loop path emits for
    // motebit_task tool calls. The UI shows the standard "Delegating to X"
    // indicator; no special casing required.
    yield { type: "delegation_start", server, tool };

    const result = await resolveDelegation(this.deps, binding, {
      capability,
      prompt,
      invocationOrigin,
      signal: options.signal,
      acknowledgeNoHistoryRisk: options.acknowledgeNoHistoryRisk,
      targetWorkerId: options.targetWorkerId,
    });

    // #885: a money warning is the owner's, whatever the outcome.
    const notice = paymentNoticeChunk(result);
    if (!result.ok) {
      if (notice != null) yield notice;
      yield { type: "invoke_error", ...result.error };
      return;
    }

    const receipt = result.receipt;

    // Bump trust (best-effort — trust accrual shouldn't block the UX).
    try {
      await this.deps.bumpTrustFromReceipt(receipt, binding.syncUrl);
    } catch {
      // Best-effort.
    }

    // Stash for any concurrent AI-loop handleAgentTask to drain into its
    // parent receipt's delegation_receipts chain. Preserves composition: a
    // user-tap delegation made during an ongoing AI conversation is still
    // part of the same execution manifest.
    this.deps.stashReceipt(receipt);

    // Yield the result text as a single text chunk so the bubble body has
    // content — matches the AI-loop path where the delegation_complete is
    // preceded by streamed text.
    if (receipt.result != null && receipt.result.length > 0) {
      yield { type: "text", text: receipt.result };
    }
    // #885: another transaction from this hire may have moved money, or the
    // payment record could not be written — shown, never only logged.
    if (notice != null) yield notice;

    yield {
      type: "delegation_complete",
      server,
      tool,
      receipt: {
        task_id: result.taskId,
        status: receipt.status,
        tools_used: receipt.tools_used ?? [],
      },
      full_receipt: receipt,
    };

    // No `result` chunk. The AI-loop path emits one because `runTurnStreaming`
    // wraps a full conversational turn; this path wraps a single capability
    // invocation. The chat-layer chip handler emerges the receipt bubble on
    // `delegation_complete` and exits its `for await` when the generator ends.
  }
}

/**
 * Pick the settlement path for ONE tap, on that tap's binding snapshot (a
 * module function, not a method: the manager holds no relay, and the
 * snapshot is passed down per call — `check-runtime-single-relay-binding`).
 *
 * When a sovereign rail (`buildP2pPayment`) AND a pinned `relayPublicKey`
 * are both configured, a PAID cross-agent capability settles peer-to-peer
 * (`resolveAndSubmitP2pDelegation`) — the relay never custodies the
 * worker's earnings. If no payable P2P worker advertises the capability (a
 * free task, or cold-start before the worker is p2p-eligible), it falls
 * back to the relay-mediated path — but ONLY on the pre-broadcast codes
 * (`no_routing` / `worker_not_payable`). Once a payment may have moved, the
 * P2P result is surfaced verbatim, never silently re-run as a relay-custody
 * task (which would double-charge). Absent rail/key → relay-mode, as before.
 */
async function resolveDelegation(
  deps: InvokeCapabilityDeps,
  binding: RelayBindingSnapshot,
  call: {
    capability: string;
    prompt: string;
    invocationOrigin: IntentOrigin;
    signal: AbortSignal | undefined;
    acknowledgeNoHistoryRisk: boolean | undefined;
    targetWorkerId: string | undefined;
  },
): Promise<DelegationResult> {
  // Per-invocation opt-in overrides the binding's (read fresh so a live
  // surface preference toggle takes effect without a rebind).
  const ack = call.acknowledgeNoHistoryRisk ?? acknowledgementOf(binding);
  return selectAndRunDelegation({
    motebitId: deps.motebitId,
    syncUrl: binding.syncUrl,
    authToken: binding.authToken,
    prompt: call.prompt,
    requiredCapabilities: [call.capability],
    ...(call.targetWorkerId != null ? { targetWorkerId: call.targetWorkerId } : {}),
    // Unpinned: the owner's first-person selector chooses (never discovery
    // order). Pinned: the owner's block still holds.
    ...(call.targetWorkerId == null && deps.workerSelectionFor != null
      ? { selection: deps.workerSelectionFor(call.capability) }
      : {}),
    ...(deps.isWorkerBlocked != null ? { isWorkerBlocked: deps.isWorkerBlocked } : {}),
    ...(deps.buildP2pPayment ? { buildP2pPayment: deps.buildP2pPayment } : {}),
    ...(deps.confirmP2pPayment ? { confirmP2pPayment: deps.confirmP2pPayment } : {}),
    ...(binding.relayPublicKey != null ? { relayPublicKey: binding.relayPublicKey } : {}),
    ...(ack === true ? { acknowledgeNoHistoryRisk: true } : {}),
    ...(binding.routingStrategy ? { routingStrategy: binding.routingStrategy } : {}),
    ...(deps.paidIntentLedger != null ? { paidIntentLedger: deps.paidIntentLedger } : {}),
    invocationOrigin: call.invocationOrigin,
    ...(binding.timeoutMs != null ? { timeoutMs: binding.timeoutMs } : {}),
    logger: deps.logger,
    ...(call.signal ? { signal: call.signal } : {}),
  });
}
