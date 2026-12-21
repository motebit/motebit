import type {
  PlanStep,
  DelegatedStepResult,
  ExecutionReceipt,
  CollaborativePlanProposal,
  ProposalResponse,
} from "@motebit/sdk";
import type { TokenAudience } from "@motebit/sdk";
import type { StepDelegationAdapter } from "./plan-engine.js";
import type { PlanStepRelayIdentity } from "./step-relay.js";

export interface StepResult {
  status: string;
  result_summary: string;
  receipt?: ExecutionReceipt;
}

export interface CollaborativeDelegationAdapter {
  submitProposal(proposal: CollaborativePlanProposal, steps: PlanStep[]): Promise<void>;
  postStepResult(proposalId: string, stepId: string, result: StepResult): Promise<void>;
  onProposalResponse(cb: (response: ProposalResponse) => void): () => void;
  onStepResult(cb: (proposalId: string, stepId: string, result: StepResult) => void): () => void;
}

export interface RelayDelegationConfig {
  /**
   * The relay's base URL, or a resolver read per request (the runtime-owned
   * adapter reads it from the current binding snapshot and throws once the
   * binding it was built for has ended; design 4b §2).
   */
  syncUrl: string | (() => string);
  motebitId: string;
  /**
   * The relay this adapter submits to (`StepDelegationAdapter.relayIdentity`).
   * Absent ⇒ null: the adapter may first-submit but never settles a held step.
   */
  relayIdentity?: PlanStepRelayIdentity | null;
  /**
   * Aborted when the binding this adapter was built for ends (unbind, or a
   * new generation). After abort no new submission, retry or key rotation
   * starts, a pending wait for a result frame ends at once, and the error is
   * never conclusive — the step is held (undetermined), never failed. A
   * failure seen after abort is not reported to `onDelegationFailure`.
   */
  signal?: AbortSignal;
  /**
   * Mints the bearer for one relay call, given the audience that call's route
   * verifies: `task:submit` for the submission, `task:query` for the poll.
   * A factory, never a static token: a device token is bound to ONE audience,
   * so any single string fails one of the two routes. Static strings were
   * accepted here and three surfaces passed their `sync` socket token, so
   * plan-step delegation was refused on both routes (#827). An operator with a
   * master token passes `async () => masterToken`.
   */
  authToken?: (audience: TokenAudience) => Promise<string>;
  /**
   * The fetch every relay call goes through (default: the global `fetch`,
   * resolved per call). A surface that can turn the relay off hands in its
   * own, so no submission or poll outlives that.
   */
  fetch?: typeof fetch;
  sendRaw: (data: string) => void;
  onCustomMessage: (cb: (msg: { type: string; [key: string]: unknown }) => void) => () => void;
  /** Optional: returns agent's current exploration drive [0-1] from intelligence gradient, passed to relay for routing. */
  getExplorationDrive?: () => number | undefined;
  /** Routing strategy for agent selection: cost, quality, or balanced. */
  routingStrategy?: "cost" | "quality" | "balanced";
  /** Max retry attempts on delegation failure (default 2, so up to 3 total attempts). */
  maxDelegationRetries?: number;
  /** Called on each failed delegation attempt — lets the caller record failures for trust demotion. */
  onDelegationFailure?: (
    step: PlanStep,
    attempt: number,
    error: string,
    failedAgentId?: string,
  ) => void;
}

export class RelayDelegationAdapter implements StepDelegationAdapter {
  /**
   * Every submission carries the step's derived key (#890), so re-posting a
   * held step replays or names the task it already admitted — never a new
   * one — while the key lives in the relay's idempotency window.
   */
  readonly resubmitsIdempotently = true;
  readonly relayIdentity: PlanStepRelayIdentity | null;

  constructor(private config: RelayDelegationConfig) {
    this.relayIdentity = config.relayIdentity ?? null;
  }

  /** True once the binding this adapter was built for has ended. */
  private get aborted(): boolean {
    return this.config.signal?.aborted === true;
  }

  /** The relay URL, read per request; throws once the binding has ended. */
  private relayUrl(): string {
    if (this.aborted) throw abortedError();
    const u = this.config.syncUrl;
    return typeof u === "function" ? u() : u;
  }

  private relayFetch(input: string, init?: RequestInit): Promise<Response> {
    if (this.aborted) return Promise.reject(abortedError());
    return (this.config.fetch ?? fetch)(input, init);
  }

  private async buildHeaders(audience: TokenAudience): Promise<Record<string, string>> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const { authToken } = this.config;
    if (authToken != null) {
      const token = await authToken(audience);
      if (token !== "") headers["Authorization"] = `Bearer ${token}`;
    }
    return headers;
  }

  async delegateStep(
    step: PlanStep,
    timeoutMs: number,
    onTaskSubmitted?: (taskId: string) => void,
    crossStepExclude?: string[],
    onRotate?: (rotation: number) => void,
  ): Promise<DelegatedStepResult> {
    const maxRetries = this.config.maxDelegationRetries ?? 2;
    const excludeAgents: string[] = [...(crossStepExclude ?? [])];
    let lastError: DelegationError | undefined;
    // One key per logical submission. A retry after a DELIVERY failure (the
    // result never reached us and the relay could not say how the task
    // ended) resubmits under the SAME key, so the relay replays the task it
    // already admitted instead of admitting — and charging for — a second
    // one. Only a task that conclusively FAILED gets a new key: that retry is
    // meant to be a new task, routed away from the agent that failed (#816).
    //
    // The key is DERIVED from the step, never random (#890): two drivers
    // that ever submit the same step — a reconnect's recovery racing a
    // scheduler's resume — present the same key, and the relay admits one
    // task for both.
    //
    // The rotation starts where the step left off (#890 r4): a resumed step
    // re-posts under its CURRENT key, never an earlier one whose task already
    // failed.
    let rotation = stepRotation(step);
    let idempotencyKey = planStepIdempotencyKey(step, rotation);
    let attempts = 0;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      // The binding ended: no new submission or retry starts (design 4b §2).
      if (this.aborted) throw new DelegationUndeterminedError(step.description, abortedError());
      attempts++;
      try {
        const result = await this.attemptDelegation(
          step,
          timeoutMs,
          excludeAgents,
          idempotencyKey,
          // Every attempt: a same-key retry can be the first to learn the
          // task id (attempt 0's POST threw), and recovery needs it.
          onTaskSubmitted,
        );
        return result;
      } catch (err: unknown) {
        // Undetermined: the task may have been admitted and may still
        // complete. Not a failure — no demotion, no retry, no new task.
        if (err instanceof DelegationUndeterminedError) throw err;
        // The binding ended mid-attempt: whatever this attempt saw, no
        // retry, rotation or trust report follows — the step is held, never
        // failed (an abort is never conclusive).
        if (this.aborted) throw new DelegationUndeterminedError(step.description, err);
        lastError = err instanceof Error ? err : new Error(String(err));
        const failedAgentId = this.extractFailedAgentId(lastError);

        // Record the failure for trust demotion
        this.config.onDelegationFailure?.(step, attempt, lastError.message, failedAgentId);

        // Exclude the failed agent from next attempt
        if (failedAgentId) {
          excludeAgents.push(failedAgentId);
        }
        // Rotate ONLY on positive evidence that nothing more is owed for
        // the current key: a signed failed receipt, or a relay refusal
        // before admission (#890 r4). Anything else — a lost answer, a
        // timeout, a task the relay no longer knows — keeps the key.
        if (lastError.conclusive === true) {
          rotation++;
          idempotencyKey = planStepIdempotencyKey(step, rotation);
          // The step forgets the old task BEFORE the new submission, so it
          // can never be settled from the old task's receipt.
          onRotate?.(rotation);
        }

        // Don't retry a relay refusal of the submission (a non-5xx, non-402
        // rejection before admission). Read from the typed marker set at the
        // throw site, never from the message: a worker's failed receipt text
        // can say anything, and wording changes must not change behaviour.
        if (lastError.refusedSubmission === true) {
          break;
        }
        // A 402 is a refusal before admission too: a retry under a new key
        // asks the same relay the same priced question and is refused the
        // same way, so it only adds trust-hook noise. Stop, as the polling
        // adapter does (#923 PR 0). Read from the typed marker the 402 branch
        // sets, never from the message: a worker's failed receipt text can
        // say anything, and that failure stays retryable on another worker.
        if (lastError.refusedPayment === true) {
          break;
        }
      }
    }

    // Out of attempts without a conclusive answer for the current key: its
    // task may have been admitted and may still complete, so this is not a
    // failure either.
    if (lastError?.conclusive !== true) {
      throw new DelegationUndeterminedError(step.description, lastError);
    }
    throw new Error(
      `Delegation failed after ${attempts} attempt(s) for step "${step.description}": ${lastError?.message ?? "unknown error"}`,
      { cause: lastError },
    );
  }

  private async attemptDelegation(
    step: PlanStep,
    timeoutMs: number,
    excludeAgents: string[],
    idempotencyKey: string,
    onTaskSubmitted?: (taskId: string) => void,
  ): Promise<DelegatedStepResult> {
    const { motebitId } = this.config;
    const syncUrl = this.relayUrl();

    const body: Record<string, unknown> = {
      prompt: step.prompt,
      submitted_by: "plan_engine",
      required_capabilities: step.required_capabilities,
      step_id: step.step_id,
      exploration_drive: this.config.getExplorationDrive?.(),
    };
    if (this.config.routingStrategy) {
      body.routing_strategy = this.config.routingStrategy;
    }
    if (excludeAgents.length > 0) {
      body.exclude_agents = excludeAgents;
    }

    const headers = await this.buildHeaders("task:submit");
    headers["Idempotency-Key"] = idempotencyKey;
    // The POST stays here, beside the audience it carries (`task:submit`);
    // submitUnderKey only decides when to send it again.
    const resp = await submitUnderKey(
      () =>
        this.relayFetch(`${syncUrl}/agent/${motebitId}/task`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
      timeoutMs,
      step.description,
    );

    if (!resp.ok) {
      const text = await resp.text();
      // Surface x402 payment requirement so callers can handle budget exhaustion
      // 5xx: the relay may have admitted before it failed — not a refusal.
      if (resp.status >= 500) {
        throw deliveryUncertain(`Relay task submission unconfirmed (${resp.status})`);
      }
      if (resp.status === 402) {
        let detail = text;
        try {
          // The relay's error envelope is `{ error, code, status }`: a coded
          // 402 is reported in the relay's own words, with its code.
          const parsed = JSON.parse(text) as {
            estimated_cost?: number;
            message?: string;
            error?: unknown;
            code?: unknown;
          };
          const words =
            typeof parsed.error === "string" && parsed.error !== "" ? parsed.error : parsed.message;
          detail =
            words != null
              ? typeof parsed.code === "string" && parsed.code !== ""
                ? `${parsed.code}: ${words}`
                : words
              : `Payment required: ${parsed.estimated_cost ?? "unknown"} USDC`;
        } catch {
          // Use raw text
        }
        const refused = conclusive(`Payment required (HTTP 402): ${detail}`);
        refused.refusedPayment = true;
        throw refused;
      }
      // A refusal before admission: nothing was admitted under this key.
      const rejected = conclusive(`Relay task submission failed (${resp.status}): ${text}`);
      rejected.refusedSubmission = true;
      throw rejected;
    }

    let taskResp: { task_id: string; routing_choice?: DelegatedStepResult["routing_choice"] };
    try {
      taskResp = (await resp.json()) as typeof taskResp;
    } catch (err: unknown) {
      // Admitted (2xx), but the answer never arrived whole: same key again.
      throw deliveryUncertain("Relay task submission unconfirmed: response body lost", err);
    }
    const { task_id } = taskResp;
    const routingChoice = taskResp.routing_choice;

    // Persist task_id immediately so recovery can find it if we crash/close
    onTaskSubmitted?.(task_id);

    const settle = (receipt: ExecutionReceipt): DelegatedStepResult => {
      // A receipt about another task answers nothing about this one (#890 r5).
      if (!receiptBoundTo(receipt, task_id)) {
        throw deliveryUncertain(`A receipt for another task arrived for ${task_id}`);
      }
      if (receipt.status === "completed") {
        return {
          step_id: step.step_id,
          task_id,
          receipt,
          result_text: receipt.result,
          routing_choice: routingChoice ?? undefined,
        };
      }
      // A failed receipt is positive evidence only from the worker the relay
      // routed this task to (#890 r5). One signed by anyone else is not the
      // routed worker's verdict: hold, never rotate on it.
      const routed = routingChoice?.selected_agent;
      if (routed != null && routed !== "" && receipt.motebit_id !== routed) {
        throw deliveryUncertain(
          `A failed receipt for ${task_id} is signed by ${receipt.motebit_id}, not the routed worker ${routed}`,
        );
      }
      // A signed failed receipt from the routed worker: conclusive for this
      // key. Attach the failed agent's ID for exclusion.
      const err = conclusive(`Delegated step ${receipt.status}: ${receipt.result}`);
      err.failedAgentId = receipt.motebit_id;
      throw err;
    };

    // Wait for task_result via WebSocket
    const pushed = await this.waitForResultFrame(task_id, timeoutMs);
    if (pushed !== null) return settle(pushed);

    // No result frame in time. That is a DELIVERY failure, not a task
    // failure (#433): the socket that would have carried it may have been
    // replaced or dropped. Ask the relay how the SAME task ended before
    // anything resubmits it (#816).
    let remaining = timeoutMs;
    for (;;) {
      const state = await this.queryTask(task_id);
      if (state.kind === "receipt") return settle(state.receipt);
      if (state.kind === "undetermined") {
        // The relay says the task was GRANTED and its executor was lost (or
        // never answered): it may have run. That is the relay's own verdict,
        // not a timeout — end the step undetermined now. Not a failure: no
        // trust demotion, no retry, no new task (one task, one body).
        throw new DelegationUndeterminedError(
          step.description,
          new Error(
            `Delegated task ${task_id} is undetermined at the relay (${state.reason}): ${state.detail}`,
          ),
        );
      }
      if (state.kind === "expired") {
        // The relay says the task outlived its TTL with NOTHING ever granted
        // it (one task, one body): no body claimed it, no forward sent it —
        // it did not run and never will. Conclusive for this key: the step
        // moves to a new key and a new task. No worker is excluded: none
        // was ever handed it.
        throw conclusive(
          `Delegated task ${task_id} expired at the relay without ever being claimed (${state.reason}): ${state.detail}`,
        );
      }
      if (state.kind === "not_found") {
        // The relay no longer knows this task (#890 r4). That is ABSENCE,
        // never evidence: the task may have been admitted, paid and done.
        // Hold the step on this task and key — never rotate to a new one.
        throw new DelegationUndeterminedError(
          step.description,
          new Error(`Delegated task ${task_id} is no longer known to the relay (404)`),
        );
      }
      if (state.kind !== "pending" || remaining <= 0) {
        const err = new Error(
          `Delegation timed out after ${timeoutMs}ms for step "${step.description}" (relay: ${state.kind})`,
        );
        (err as DelegationError).deliveryUncertain = true;
        throw err;
      }
      // Still running: keep listening, and ask again — bounded by one more
      // timeout's worth of waiting.
      const wait = Math.min(RESULT_POLL_INTERVAL_MS, remaining);
      remaining -= wait;
      const late = await this.waitForResultFrame(task_id, wait);
      if (late !== null) return settle(late);
    }
  }

  /** Resolves with the task's receipt from a task_result frame, or null after `ms`. */
  private waitForResultFrame(taskId: string, ms: number): Promise<ExecutionReceipt | null> {
    const { onCustomMessage, signal } = this.config;
    if (this.aborted) return Promise.resolve(null);
    return new Promise<ExecutionReceipt | null>((resolve, reject) => {
      // The binding ended: stop waiting now (detached; never a frame from
      // whatever is bound next).
      const onAbort = (): void => {
        clearTimeout(timer);
        unsubscribe();
        resolve(null);
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        unsubscribe();
        resolve(null);
      }, ms);

      const unsubscribe = onCustomMessage((msg) => {
        if (msg.type !== "task_result") return;
        if (msg.task_id !== taskId) return;

        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        unsubscribe();

        const receipt = msg.receipt as ExecutionReceipt | undefined;
        if (!receipt) {
          reject(new Error("Delegation completed but no receipt received"));
          return;
        }
        resolve(receipt);
      });
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Ask the relay how a task stands (authenticated `task:query`, the same
   * route `pollTaskResult` uses): a receipt, still pending, gone, or no
   * answer at all.
   */
  private async queryTask(
    taskId: string,
  ): Promise<
    | { kind: "receipt"; receipt: ExecutionReceipt }
    | { kind: "pending" }
    | { kind: "undetermined"; reason: string; detail: string }
    | { kind: "expired"; reason: string; detail: string }
    | { kind: "not_found" }
    | { kind: "unreachable" }
  > {
    const { motebitId } = this.config;
    try {
      const syncUrl = this.relayUrl();
      const resp = await this.relayFetch(`${syncUrl}/agent/${motebitId}/task/${taskId}`, {
        headers: await this.buildHeaders("task:query"),
      });
      if (resp.status === 404) return { kind: "not_found" };
      if (!resp.ok) return { kind: "unreachable" };
      const data = (await resp.json()) as {
        receipt?: ExecutionReceipt | null;
        undetermined?: { reason?: unknown; detail?: unknown } | null;
        expired?: { reason?: unknown; detail?: unknown } | null;
      };
      if (data.receipt != null) return { kind: "receipt", receipt: data.receipt };
      // One task, one body: a granted task whose executor was lost is
      // reported `undetermined` (reason given) — never "pending" forever.
      if (data.undetermined != null) {
        return {
          kind: "undetermined",
          reason:
            typeof data.undetermined.reason === "string" ? data.undetermined.reason : "unknown",
          detail: typeof data.undetermined.detail === "string" ? data.undetermined.detail : "",
        };
      }
      // A task never granted that outlived its TTL is reported `expired`:
      // it did not run — conclusive, never "pending".
      if (data.expired != null) {
        return {
          kind: "expired",
          reason: typeof data.expired.reason === "string" ? data.expired.reason : "unknown",
          detail: typeof data.expired.detail === "string" ? data.expired.detail : "",
        };
      }
      return { kind: "pending" };
    } catch {
      return { kind: "unreachable" };
    }
  }

  /** Extract the failed agent ID from an error if available. */
  private extractFailedAgentId(err: Error): string | undefined {
    return (err as DelegationError).failedAgentId;
  }

  async pollTaskResult(taskId: string, stepId: string): Promise<DelegatedStepResult | null> {
    const { motebitId } = this.config;

    try {
      const syncUrl = this.relayUrl();
      const resp = await this.relayFetch(`${syncUrl}/agent/${motebitId}/task/${taskId}`, {
        headers: await this.buildHeaders("task:query"),
      });

      if (!resp.ok) return null; // Task not found (expired) or auth error

      const data = (await resp.json()) as {
        task: { status: string };
        receipt: ExecutionReceipt | null;
      };

      if (data.receipt == null) return null; // Task still pending/running
      // A receipt about another task is no answer for this one (#890 r5).
      if (!receiptBoundTo(data.receipt, taskId)) return null;

      return {
        step_id: stepId,
        task_id: taskId,
        receipt: data.receipt,
        result_text: data.receipt.result,
      };
    } catch {
      return null; // Network error — caller should retry later
    }
  }
}

/** Internal error type carrying the failed agent's ID for exclusion. */
interface DelegationError extends Error {
  failedAgentId?: string;
  /**
   * Positive evidence that nothing more is owed under the current key: a
   * signed failed receipt, or a refusal before admission. The only errors
   * that rotate a step to a new key (#890 r4).
   */
  conclusive?: boolean;
  /**
   * The result was not delivered and the relay could not say how the task
   * ended: the retry resubmits under the same Idempotency-Key.
   */
  deliveryUncertain?: boolean;
  /**
   * The relay refused the SUBMISSION with HTTP 402, before admission. Set
   * only where the submission's 402 is read, never from message text: a
   * worker's failed `receipt.result` may contain any text (#923 PR 0).
   */
  refusedPayment?: boolean;
  /**
   * The relay rejected the SUBMISSION (a non-5xx, non-402 answer), before
   * admission: asking again asks the same question. Set only at that throw
   * site, never inferred from message text (#923 PR 0 follow-up).
   */
  refusedSubmission?: boolean;
}

/** While the relay reports a timed-out task as still running, how often to ask again. */
const RESULT_POLL_INTERVAL_MS = 15_000;

/** First backoff after a 409; doubles each time, capped (1s, 2s, 4s, … 30s). */
const SUBMIT_CONFLICT_BACKOFF_MS = 1_000;
const SUBMIT_CONFLICT_BACKOFF_MAX_MS = 30_000;

/**
 * The step's outcome is UNDETERMINED: the relay may have admitted the task,
 * and it may still complete, but nothing confirmed it within the step's time
 * budget. Not a failure: it demotes no agent and triggers no retry, because
 * running the step again could run — and pay for — the task twice (#816).
 */
export class DelegationUndeterminedError extends Error {
  readonly undetermined = true;
  constructor(stepDescription: string, cause?: unknown) {
    super(
      `Submission unconfirmed — the task may still complete; check /result (step "${stepDescription}")`,
      cause !== undefined ? { cause } : undefined,
    );
    this.name = "DelegationUndeterminedError";
  }
}

/** The task id a relay 409 names, when it names one (#888). */
export async function taskNamedBy409(resp: Response): Promise<string | null> {
  const header = resp.headers.get("x-motebit-task-id");
  if (header != null && header !== "") return header;
  try {
    const body = (await resp.clone().json()) as { task_id?: unknown };
    return typeof body.task_id === "string" && body.task_id !== "" ? body.task_id : null;
  } catch {
    return null;
  }
}

/**
 * Is this receipt about `taskId`? A receipt names the relay task it
 * discharges (`relay_task_id`, else `task_id`); one about any other task is
 * not an answer for this one (#890 r5).
 */
export function receiptBoundTo(receipt: ExecutionReceipt, taskId: string): boolean {
  const bound =
    (receipt as { relay_task_id?: string }).relay_task_id != null &&
    (receipt as { relay_task_id?: string }).relay_task_id !== ""
      ? (receipt as { relay_task_id?: string }).relay_task_id
      : receipt.task_id;
  return bound === taskId;
}

/** A 201 standing for "the key admitted this task" — what a replay would have answered. */
export function admittedAs(taskId: string): Response {
  return new Response(JSON.stringify({ task_id: taskId }), { status: 201 });
}

/**
 * The Idempotency-Key a plan step's submission carries: derived from the
 * plan, the step, and how many times the step was conclusively failed and
 * re-routed (`rotation`), never random (#890). Every submission of the same
 * attempt of the same step — from any driver, in any process — carries the
 * same key, so the relay admits (and charges for) at most one task for it.
 */
export function planStepIdempotencyKey(
  step: Pick<PlanStep, "plan_id" | "step_id">,
  rotation: number,
): string {
  return `plan-step:${step.plan_id}:${step.step_id}:${rotation}`;
}

/**
 * Is this error the "paid outcome unknown" signal, anywhere in its cause
 * chain? True for `DelegationUndeterminedError` and for any error that
 * carries `undetermined === true` (the sovereign adapter's terminal errors,
 * #887). A caller that sees it must not start the same work again until
 * the outcome is resolved from the relay's task state or the receipt
 * (#890) — it is not a failure.
 */
export function isDelegationUndetermined(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 16; e = e.cause, depth++) {
    if ((e as { undetermined?: unknown }).undetermined === true) return true;
  }
  return false;
}

/**
 * The binding a runtime-owned adapter was built for has ended. Never
 * conclusive: the step it stops is held, never failed (design 4b §2).
 */
function abortedError(): Error {
  return new Error("plan-step relay binding ended (unbound or rebound to another relay)");
}

function conclusive(message: string): DelegationError {
  const err: DelegationError = new Error(message);
  err.conclusive = true;
  return err;
}

/**
 * The step's current key rotation — how many times its delegation was
 * conclusively failed and moved to a new key. Kept on the step's
 * `retry_count` (delegated steps have no local retries), so a resume starts
 * from the current key, never an earlier one (#890 r4).
 */
export function stepRotation(step: Pick<PlanStep, "retry_count">): number {
  const n = step.retry_count;
  return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : 0;
}

function deliveryUncertain(message: string, cause?: unknown): DelegationError {
  const err: DelegationError = new Error(message, cause !== undefined ? { cause } : undefined);
  err.deliveryUncertain = true;
  return err;
}

/**
 * Send a task submission (`post`, which POSTs under its Idempotency-Key). Two answers are not a
 * relay rejection, and neither means "not admitted" (#816):
 * - the fetch throws — the request may have reached the relay and the
 *   response been lost;
 * - 409 — the relay is still processing an earlier request under the same
 *   key.
 * A 409 is retried here with backoff, under the same key and within the
 * step's time budget: once the earlier request finishes, the relay replays
 * its 201 with the same task_id. A 409 that outlasts the budget ends the
 * step as undetermined. A thrown fetch is delivery-uncertain, so the
 * caller's retry keeps the key. Every other response is returned for the
 * caller to judge.
 */
async function submitUnderKey(
  post: () => Promise<Response>,
  budgetMs: number,
  stepDescription: string,
): Promise<Response> {
  let waited = 0;
  for (let conflict = 0; ; conflict++) {
    let resp: Response;
    try {
      resp = await post();
    } catch (err: unknown) {
      throw deliveryUncertain("Relay task submission unconfirmed: no response", err);
    }
    if (resp.ok) return resp;
    // A response that NAMES a task — whatever its status (#888; #890 r5) — is
    // the relay saying this key admitted that task: a 409 while the first
    // request is in flight, or an error that came AFTER admission (the
    // ranking loop's 402). Adopt it; the caller polls it like any admitted
    // task and never rotates away from it.
    const named = await taskNamedBy409(resp);
    if (named != null) return admittedAs(named);
    if (resp.status !== 409) return resp;
    // Still processing under this key: keep backing off, within the step's
    // own time budget, then end the step as undetermined.
    if (waited >= budgetMs) {
      throw new DelegationUndeterminedError(
        stepDescription,
        new Error("Relay task submission still being processed (409)"),
      );
    }
    const wait = Math.min(
      SUBMIT_CONFLICT_BACKOFF_MS * 2 ** conflict,
      SUBMIT_CONFLICT_BACKOFF_MAX_MS,
      budgetMs - waited,
    );
    waited += wait;
    await new Promise<void>((r) => setTimeout(r, wait));
  }
}
