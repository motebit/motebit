/**
 * The runtime owns the plan-step adapter (design runtime-relay-binding 4b
 * rev 10.1 §2 "End-game shape", §3 changes 2 and 4).
 *
 * Before this, every surface built its own `RelayDelegationAdapter` over a
 * relay URL and token source it held itself, and installed it on the plan
 * engine with `setDelegationAdapter`. The adapter outlived the binding: after
 * a Disconnect or a relay switch a plan step, a held-step resubmit or a
 * recovery still reached the old relay.
 *
 * Now a surface hands the runtime only its transport hooks
 * (`RelayBinding.planSteps`: `sendRaw`, `onCustomMessage`, `fetch`,
 * `getExplorationDrive`, `onDelegationFailure`, `routingStrategy` — never a
 * URL or a token), and `bindRelay` builds and installs the adapter from the
 * binding snapshot:
 *
 *   - Same generation: the installed adapter object is KEPT (replacing it
 *     mid-step caused #816); the new hooks are swapped into a runtime-owned
 *     slot that the adapter reads on every frame and request. The slot
 *     multiplexes frame listeners within the generation, so a wait that
 *     began on an old socket of the same relay hears the new socket.
 *   - The adapter reads `syncUrl` and `authToken` from the CURRENT snapshot,
 *     after checking that the snapshot's generation is its own, and refuses
 *     otherwise.
 *   - Unbind, a new generation, or a same-generation bind without
 *     `planSteps`: the adapter is removed and ABORTED. The slot's listener
 *     set is cleared and every pending wait is detached, so an aborted wait
 *     never receives the next relay's frames. No new submission, retry or
 *     key rotation starts; the abort error is never conclusive, so the step
 *     is held (undetermined), never failed. An aborted adapter's failures are
 *     not reported to `onDelegationFailure`.
 *   - A binding whose URL cannot be pinned (`relayPinKey` null) installs no
 *     adapter at all, so no step identity ever exists for it.
 *
 * `delegate --plan`'s HTTP-polling adapter is built here too
 * (`installPolling`), from the same binding, with the same abort.
 */
import type { PlanStep, DelegatedStepResult, ExecutionReceipt, TokenAudience } from "@motebit/sdk";
import {
  RelayDelegationAdapter,
  DelegationUndeterminedError,
  planStepIdempotencyKey,
  stepRotation,
  receiptBoundTo,
  taskNamedBy409,
  admittedAs,
} from "@motebit/planner";
import type { StepDelegationAdapter } from "@motebit/planner";
import { relayIdentityOf, type RelayBindingSnapshot } from "./relay-binding.js";

type FrameListener = (msg: { type: string; [key: string]: unknown }) => void;

/**
 * A surface's transport hooks for plan-step delegation — never a URL or a
 * token (those come from the binding).
 */
export interface PlanStepTransport {
  /** Send a raw frame on the surface's current socket. */
  sendRaw: (data: string) => void;
  /** Subscribe to the surface's relay frames; returns the unsubscribe. */
  onCustomMessage: (cb: FrameListener) => () => void;
  /**
   * The fetch every plan-step relay request goes through — the surface's
   * kill switch (mobile's `session.fetch`). Default: the global fetch.
   */
  fetch?: typeof fetch;
  /** The motebit's exploration drive [0-1], passed to the relay for routing. */
  getExplorationDrive?: () => number | undefined;
  /** Called on each failed attempt (trust demotion). Never after an abort. */
  onDelegationFailure?: (
    step: PlanStep,
    attempt: number,
    error: string,
    failedAgentId?: string,
  ) => void;
  routingStrategy?: "cost" | "quality" | "balanced";
}

/** Options for `delegate --plan`'s HTTP-polling adapter (no URL, no token). */
export interface PollingPlanStepOptions {
  routingStrategy?: string;
  /** Called before each retry: the attempt about to run (1-based) and the total. */
  onRetry?: (step: PlanStep, nextAttempt: number, totalAttempts: number) => void;
  /**
   * The text of a 402 refusal for the owner (the CLI's remedy table). A
   * formatter, never a transport. Default: the relay's text.
   */
  describePaymentRequired?: (responseText: string) => string;
  /** Poll interval. Default 2s. */
  pollIntervalMs?: number;
  /** Max retries after the first attempt. Default 2. */
  maxRetries?: number;
  /** First backoff after a 409 on a submission; doubles each time. Default 1s. */
  conflictBackoffMs?: number;
}

/** The binding a runtime-owned adapter was built for has ended. Never conclusive. */
function bindingEnded(): Error {
  return new Error("plan-step relay binding ended (unbound or rebound to another relay)");
}

interface Slot {
  readonly generation: number;
  readonly kind: "socket" | "polling";
  readonly controller: AbortController;
  /** The current transport hooks (socket kind), swapped within the generation. */
  transport: PlanStepTransport | null;
  /** Frame listeners of this generation's waits. Cleared at teardown. */
  readonly listeners: Set<FrameListener>;
  /** The slot's subscription to the current transport's frames. */
  unsubscribe: (() => void) | null;
  /** Set once, right after the slot is made (the adapter's hooks read the slot). */
  adapter: StepDelegationAdapter | null;
}

export interface PlanStepAdapterOwnerDeps {
  motebitId: string;
  /** The runtime's one binding, read per request. */
  getBinding: () => RelayBindingSnapshot | null;
  /** Install (or, with undefined, clear) the plan engine's adapter. */
  install: (adapter: StepDelegationAdapter | undefined) => void;
}

/**
 * Holds the runtime-owned plan-step adapter. No relay URL, token source or
 * key is held here — only an accessor to the binding
 * (`check-runtime-single-relay-binding`).
 */
export class PlanStepAdapterOwner {
  private slot: Slot | null = null;

  constructor(private readonly deps: PlanStepAdapterOwnerDeps) {}

  /** The adapter installed now, if the runtime owns it. */
  get installed(): StepDelegationAdapter | null {
    return this.slot?.adapter ?? null;
  }

  /** The slot's adapter; built before the slot is installed, so never null there. */
  private static adapterOf(slot: Slot): StepDelegationAdapter {
    if (slot.adapter == null) throw new Error("plan-step slot has no adapter");
    return slot.adapter;
  }

  /** Called by `bindRelay` after the snapshot is stored. */
  onBind(snapshot: RelayBindingSnapshot): void {
    const s = this.slot;
    if (s != null && s.generation !== snapshot.generation) this.teardown();
    const kept = this.slot;
    if (kept != null) {
      // Same generation.
      if (kept.kind === "socket") {
        if (snapshot.planSteps == null) {
          this.teardown();
          return;
        }
        this.swapTransport(kept, snapshot.planSteps);
        return;
      }
      // A polling adapter is kept unless the surface now hands socket hooks.
      if (snapshot.planSteps == null) return;
      this.teardown();
    }
    if (snapshot.planSteps == null) return;
    const identity = relayIdentityOf(snapshot);
    // An unpinnable relay gets no plan-step adapter at all.
    if (identity == null) return;
    const slot = this.buildSocket(snapshot, identity, snapshot.planSteps);
    this.slot = slot;
    this.deps.install(PlanStepAdapterOwner.adapterOf(slot));
  }

  /** Called by `unbindRelay`. */
  onUnbind(): void {
    this.teardown();
  }

  /**
   * Abort and forget the runtime-owned adapter without installing anything
   * (`setDelegationAdapter` installs the caller's next).
   */
  release(): void {
    this.teardownSlot();
  }

  /** Build `delegate --plan`'s polling adapter from the binding and install it. */
  installPolling(opts: PollingPlanStepOptions): StepDelegationAdapter | null {
    const snapshot = this.deps.getBinding();
    if (snapshot == null) return null;
    const identity = relayIdentityOf(snapshot);
    if (identity == null) return null;
    this.teardownSlot();
    const controller = new AbortController();
    const live = this.liveCheck(snapshot.generation, controller);
    const adapter = createPollingAdapter({
      motebitId: this.deps.motebitId,
      relayIdentity: identity,
      signal: controller.signal,
      live,
      relayFetch: async (input, init) => {
        live(); // throws once the binding has ended: nothing is sent
        return globalThis.fetch(input, init);
      },
      ...opts,
    });
    this.slot = {
      generation: snapshot.generation,
      kind: "polling",
      controller,
      transport: null,
      listeners: new Set(),
      unsubscribe: null,
      adapter,
    };
    this.deps.install(adapter);
    return adapter;
  }

  /** The binding this adapter was built for, or a throw once it has ended. */
  private liveCheck(generation: number, controller: AbortController): () => RelayBindingSnapshot {
    return () => {
      const b = this.deps.getBinding();
      if (controller.signal.aborted || b == null || b.generation !== generation) {
        throw bindingEnded();
      }
      return b;
    };
  }

  private buildSocket(
    snapshot: RelayBindingSnapshot,
    identity: { pinKey: string; publicKey: string | null },
    transport: PlanStepTransport,
  ): Slot {
    const controller = new AbortController();
    const signal = controller.signal;
    const live = this.liveCheck(snapshot.generation, controller);
    // Every hook reads the slot (its current transport) at call time.
    const slot: Slot = {
      generation: snapshot.generation,
      kind: "socket",
      controller,
      transport: null,
      listeners: new Set<FrameListener>(),
      unsubscribe: null,
      adapter: null,
    };
    const listeners = slot.listeners;
    slot.adapter = new RelayDelegationAdapter({
      syncUrl: () => live().syncUrl,
      motebitId: this.deps.motebitId,
      relayIdentity: identity,
      signal,
      authToken: async (audience: TokenAudience) => live().authToken(audience),
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        live(); // throws once the binding has ended: nothing is sent
        const f = slot.transport?.fetch ?? globalThis.fetch;
        return f(input, init);
      },
      sendRaw: (data: string) => {
        if (signal.aborted) return;
        slot.transport?.sendRaw(data);
      },
      onCustomMessage: (cb) => {
        if (signal.aborted) return () => {};
        listeners.add(cb);
        return () => {
          listeners.delete(cb);
        };
      },
      getExplorationDrive: () => slot.transport?.getExplorationDrive?.(),
      get routingStrategy() {
        if (signal.aborted) return undefined;
        return slot.transport?.routingStrategy ?? bindingRoutingOf(live);
      },
      onDelegationFailure: (step, attempt, error, failedAgentId) => {
        // An aborted adapter's retries are noise in the trust hook (§5).
        if (signal.aborted) return;
        slot.transport?.onDelegationFailure?.(step, attempt, error, failedAgentId);
      },
    });
    this.swapTransport(slot, transport);
    return slot;
  }

  /** Feed the slot's listeners from `transport`'s frames (same generation). */
  private swapTransport(slot: Slot, transport: PlanStepTransport): void {
    slot.unsubscribe?.();
    slot.transport = transport;
    const dispatch: FrameListener = (msg) => {
      if (slot.controller.signal.aborted) return;
      for (const l of [...slot.listeners]) l(msg);
    };
    slot.unsubscribe = transport.onCustomMessage(dispatch);
  }

  /** Abort, detach and forget the slot; returns whether one existed. */
  private teardownSlot(): boolean {
    const s = this.slot;
    if (s == null) return false;
    this.slot = null;
    s.controller.abort();
    s.listeners.clear();
    s.unsubscribe?.();
    s.unsubscribe = null;
    s.transport = null;
    return true;
  }

  /** Abort the runtime-owned adapter and remove it from the plan engine. */
  private teardown(): void {
    if (this.teardownSlot()) this.deps.install(undefined);
  }
}

/** The binding's routing strategy, read now (undefined once it has ended). */
function bindingRoutingOf(
  live: () => RelayBindingSnapshot,
): "cost" | "quality" | "balanced" | undefined {
  try {
    return live().routingStrategy;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// HTTP-polling step delegation (`delegate --plan`, relay mode). Moved from
// apps/cli/src/subcommands/delegate.ts (design 4b §3.4): the relay URL and
// token come from the binding per request, every request goes through the
// factory's abortable fetch, and the submit token is minted per submission.
// ---------------------------------------------------------------------------

interface PollingAdapterConfig extends PollingPlanStepOptions {
  motebitId: string;
  relayIdentity: { pinKey: string; publicKey: string | null };
  signal: AbortSignal;
  /** The live binding; throws once it has ended. */
  live: () => RelayBindingSnapshot;
  relayFetch: (input: string, init?: RequestInit) => Promise<Response>;
}

/** An error carrying how the retry must treat it. */
interface StepAttemptError extends Error {
  /** A worker FAILED the task: exclude it, and retry as a new task. */
  failedAgentId?: string;
  /** No answer the relay could resolve: the retry keeps the key (#816). */
  deliveryUncertain?: boolean;
  /** Positive evidence nothing more is owed under the key (#890 r4). */
  conclusive?: boolean;
  /**
   * The relay refused the submission before admission: a 402
   * (`refusedPayment`) or any other non-5xx answer (`refusedSubmission`).
   * Asking again asks the same question, so neither is retried. Set only
   * where the submission's answer is read, never inferred from message text:
   * a worker's failed `receipt.result` may contain any text (#923 PR 0).
   */
  refusedPayment?: boolean;
  refusedSubmission?: boolean;
}

/**
 * Polls the relay for each delegated step's receipt. One Idempotency-Key per
 * logical submission: a retry after a deadline the relay could not resolve
 * reuses it; only a task that conclusively failed gets a new key and excludes
 * the failed worker. Mirrors `RelayDelegationAdapter`, which waits on the
 * socket instead of polling.
 */
function createPollingAdapter(opts: PollingAdapterConfig): StepDelegationAdapter {
  const { motebitId, signal } = opts;
  const maxRetries = opts.maxRetries ?? 2;
  const pollIntervalMs = opts.pollIntervalMs ?? 2000;
  const conflictBackoffMs = opts.conflictBackoffMs ?? 1000;
  const conflictBackoffMaxMs = 30_000;

  const unconfirmed = (message: string, cause?: unknown): StepAttemptError => {
    const err: StepAttemptError = new Error(message, cause !== undefined ? { cause } : undefined);
    err.deliveryUncertain = true;
    return err;
  };

  const headers = async (aud: TokenAudience, json: boolean): Promise<Record<string, string>> => {
    const h: Record<string, string> = json ? { "Content-Type": "application/json" } : {};
    const token = await opts.live().authToken(aud);
    if (token !== "") h["Authorization"] = `Bearer ${token}`;
    return h;
  };

  const submitUnderKey = async (
    post: () => Promise<Response>,
    budgetMs: number,
    stepDescription: string,
  ): Promise<Response> => {
    let waited = 0;
    for (let conflict = 0; ; conflict++) {
      let resp: Response;
      try {
        resp = await post();
      } catch (err: unknown) {
        throw unconfirmed("Relay task submission unconfirmed: no response", err);
      }
      if (resp.ok) return resp;
      // A response that names a task — any status (#888; #890 r5): the key
      // admitted it. Adopt and poll it; never read it as a refusal.
      const named = await taskNamedBy409(resp);
      if (named != null) return admittedAs(named);
      if (resp.status !== 409) return resp;
      if (waited >= budgetMs) {
        throw new DelegationUndeterminedError(
          stepDescription,
          new Error("Relay task submission still being processed (409)"),
        );
      }
      const wait = Math.min(
        conflictBackoffMs * 2 ** conflict,
        conflictBackoffMaxMs,
        budgetMs - waited,
      );
      waited += wait;
      await new Promise<void>((r) => setTimeout(r, wait));
    }
  };

  /** One ask: the receipt, "gone" (404), or null when there is no answer. */
  const query = async (taskId: string): Promise<ExecutionReceipt | "gone" | null> => {
    try {
      const syncUrl = opts.live().syncUrl;
      const pollResp = await opts.relayFetch(`${syncUrl}/agent/${motebitId}/task/${taskId}`, {
        headers: await headers("task:query", false),
      });
      if (pollResp.status === 404) return "gone";
      if (!pollResp.ok) return null;
      const data = (await pollResp.json()) as { receipt: ExecutionReceipt | null };
      return data.receipt ?? null;
    } catch {
      return null;
    }
  };

  const attemptDelegation = async (
    step: PlanStep,
    timeoutMs: number,
    excludeAgents: string[],
    idempotencyKey: string,
    onTaskSubmitted?: (taskId: string) => void,
  ): Promise<DelegatedStepResult> => {
    const syncUrl = opts.live().syncUrl;
    const body: Record<string, unknown> = {
      prompt: step.prompt,
      submitted_by: motebitId,
      required_capabilities: step.required_capabilities,
      step_id: step.step_id,
      routing_strategy: opts.routingStrategy,
    };
    if (excludeAgents.length > 0) body.exclude_agents = excludeAgents;

    // The submit token is minted for THIS submission (`task:submit`).
    const submitHeaders = await headers("task:submit", true);
    const resp = await submitUnderKey(
      () =>
        opts.relayFetch(`${syncUrl}/agent/${motebitId}/task`, {
          method: "POST",
          headers: { ...submitHeaders, "Idempotency-Key": idempotencyKey },
          body: JSON.stringify(body),
        }),
      timeoutMs,
      step.description,
    );

    if (resp.status === 402) {
      const text = await resp.text();
      const remedy = opts.describePaymentRequired?.(text) ?? text.slice(0, 200);
      const err: StepAttemptError = new Error(`${remedy} (HTTP 402)`);
      err.conclusive = true; // refused before admission
      err.refusedPayment = true;
      throw err;
    }
    if (!resp.ok) {
      const text = await resp.text();
      if (resp.status >= 500) {
        throw unconfirmed(`Relay task submission unconfirmed (${resp.status})`);
      }
      const err: StepAttemptError = new Error(
        `Relay task submission failed (${resp.status}): ${text.slice(0, 200)}`,
      );
      err.conclusive = true; // refused before admission
      err.refusedSubmission = true;
      throw err;
    }

    let taskResp: { task_id: string; routing_choice?: { selected_agent?: string } | null };
    try {
      taskResp = (await resp.json()) as typeof taskResp;
    } catch (err: unknown) {
      throw unconfirmed("Relay task submission unconfirmed: response body lost", err);
    }
    const taskId = taskResp.task_id;
    onTaskSubmitted?.(taskId);

    const settle = (receipt: ExecutionReceipt): DelegatedStepResult => {
      if (!receiptBoundTo(receipt, taskId)) {
        throw unconfirmed(`A receipt for another task arrived for ${taskId}`);
      }
      if (receipt.status !== "completed") {
        const routed = taskResp.routing_choice?.selected_agent;
        if (routed != null && routed !== "" && receipt.motebit_id !== routed) {
          throw unconfirmed(
            `A failed receipt for ${taskId} is signed by ${receipt.motebit_id}, not the routed worker ${routed}`,
          );
        }
        const err: StepAttemptError = new Error(
          `Delegated step ${receipt.status}: ${receipt.result}`,
        );
        err.failedAgentId = receipt.motebit_id;
        err.conclusive = true; // a signed failed receipt
        throw err;
      }
      return { step_id: step.step_id, task_id: taskId, receipt, result_text: receipt.result };
    };

    const outcome = (answer: ExecutionReceipt | "gone" | null): DelegatedStepResult | null => {
      if (answer === null) return null;
      if (answer === "gone") {
        // Absence, never evidence (#890 r4): hold on this task and key.
        throw new DelegationUndeterminedError(
          step.description,
          new Error(`Delegated task ${taskId} is no longer known to the relay (404)`),
        );
      }
      return settle(answer);
    };

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise<void>((r) => setTimeout(r, pollIntervalMs));
      // The binding ended: stop polling now (the step is held).
      if (signal.aborted) throw unconfirmed("plan-step relay binding ended", bindingEnded());
      const done = outcome(await query(taskId));
      if (done) return done;
    }
    const last = outcome(await query(taskId));
    if (last) return last;
    throw unconfirmed(`Delegation timed out after ${timeoutMs}ms for step "${step.description}"`);
  };

  return {
    // Every submission carries the step's derived key (#890).
    resubmitsIdempotently: true,
    relayIdentity: opts.relayIdentity,
    async delegateStep(
      step: PlanStep,
      timeoutMs: number,
      onTaskSubmitted?: (taskId: string) => void,
      _excludeAgents?: string[],
      onRotate?: (rotation: number) => void,
    ): Promise<DelegatedStepResult> {
      const excludeAgents: string[] = [];
      let lastError: StepAttemptError | undefined;
      let rotation = stepRotation(step);
      let idempotencyKey = planStepIdempotencyKey(step, rotation);
      let attempts = 0;

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        // The binding ended: no new submission or retry starts (§2).
        if (signal.aborted) throw new DelegationUndeterminedError(step.description, bindingEnded());
        attempts++;
        try {
          return await attemptDelegation(
            step,
            timeoutMs,
            excludeAgents,
            idempotencyKey,
            onTaskSubmitted,
          );
        } catch (err: unknown) {
          if (err instanceof DelegationUndeterminedError) throw err;
          // An abort is never conclusive: no rotation, no retry.
          if (signal.aborted) throw new DelegationUndeterminedError(step.description, err);
          lastError = err instanceof Error ? err : new Error(String(err));
          if (lastError.failedAgentId) excludeAgents.push(lastError.failedAgentId);
          // A refusal before admission is not retried. Read from the typed
          // markers set where the submission's answer is read, never from the
          // message: a worker's failed receipt text can say anything.
          if (lastError.refusedSubmission === true || lastError.refusedPayment === true) {
            break;
          }
          if (lastError.conclusive === true) {
            rotation++;
            idempotencyKey = planStepIdempotencyKey(step, rotation);
            onRotate?.(rotation);
          }
          if (attempt < maxRetries) opts.onRetry?.(step, attempt + 2, maxRetries + 1);
        }
      }
      if (lastError?.conclusive !== true) {
        throw new DelegationUndeterminedError(step.description, lastError);
      }
      throw new Error(
        `Delegation failed after ${attempts} attempt(s): ${lastError?.message ?? "unknown"}`,
        { cause: lastError },
      );
    },
  };
}
