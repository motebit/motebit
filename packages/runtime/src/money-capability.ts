/**
 * The money capability — what makes an R4_MONEY tool's handler UNREACHABLE
 * except through a gate-decided runtime path, and the place a registry-path
 * money call is ADMITTED (committed to the grant's ceiling).
 *
 * A static scan of `execute` references can always be routed around (a
 * structural interface in another file, `bind`/`call`/`apply`, a callback, a
 * merged registry). So authority is a RUNTIME object, not a property of the
 * call site: the runtime's `SimpleToolRegistry` refuses a money tool unless
 * the call carries a capability that
 *
 *   - was minted by THIS authority (membership in a closure-private WeakMap —
 *     an object literal shaped like one is not a member),
 *   - is bound to the tool name and the exact arguments it was minted for
 *     (canonical JSON, compared at consumption),
 *   - is bound to the turn it was minted in and, for a grant-decided call,
 *     to that grant (id + the token's nonce) — a capability presented in
 *     another turn, or under another grant, is `stale`,
 *   - matches the definition the decision was made on (payment semantics:
 *     `moneyBinding` and the risk read uncached at mint), and
 *   - has not been used (consumption deletes it — single use).
 *
 * THREE KINDS, set only at mint inside this closure (never a caller label):
 *
 *   - metered — a grant-decided eager call. Carries the ticket phase 1
 *     (`createMoneyPrepare`) returned; `consume` COMMITS it with the store's
 *     synchronous `tryConsumeSync` (re-read + re-evaluate, commit-time
 *     `now`), the last step before the handler. No ticket ⇒ refused.
 *   - late — a grant-decided `moneyBinding: "late"` call. No ticket, no
 *     registry commit: its rail seam meters it (unchanged). Refused unless
 *     the CURRENT definition is still late with the same uncached risk.
 *   - human-approved — the approval resume's mint, under a CONSUMED owner
 *     approval bound to the operation (`MoneyDecisionLedger.takePaused`). No
 *     ticket, no commit: a human approved it, not a grant.
 *
 * Every refusal is a RETURNED, runtime-marked result
 * (`isMoneyAdmissionRefusal`), which every caller records `denied` — never a
 * throw, never `failed`. A storage conflict at the commit (the SQLite
 * `SQLITE_BUSY*` family) is such a refusal, final for that call.
 * Doctrine: docs/doctrine/memory-never-confers-authority.md; design:
 * outbound-sensitivity containment rev 13.14, F3.
 */
import type { ToolDefinition, ToolResult } from "@motebit/sdk";
import type { GrantSpendStore } from "@motebit/policy";
import type { MoneyTicket } from "./money-meter.js";

/** Opaque: carries nothing readable; only its identity is checked. */
export interface MoneyCapability {
  readonly __moneyCapability: true;
}

/** The guard's answer: admitted, or refused with a reason. */
export type MoneyAdmissionVerdict = { admitted: true } | { admitted: false; reason: string };

/** The registry-side half: classify and consume, never mint. */
export interface MoneyCapabilityGuard {
  /** True when the CACHED classification marks `def` money (fails closed: a throw counts as money). */
  isMoney(def: ToolDefinition): boolean;
  /** True when the UNCACHED classification of `def` is money (fails closed). */
  isMoneyFresh(def: ToolDefinition): boolean;
  /**
   * Admit `cap` for this exact call against the CURRENT definition `def`
   * (undefined: the tool is gone). Never throws for a refusal; a storage
   * error other than the `SQLITE_BUSY*` family propagates.
   */
  consume(
    cap: unknown,
    name: string,
    args: Record<string, unknown>,
    def: ToolDefinition | undefined,
  ): MoneyAdmissionVerdict;
}

/** The grant a capability is bound to: its id and the token's signed nonce. */
export interface GrantBinding {
  readonly grant_id: string;
  readonly nonce: number | undefined;
}

/** Where a capability may be used: the turn (its `_turnReceiptKey`) and the grant. */
export interface CapabilityScope {
  readonly turn: symbol | null;
  readonly grant: GrantBinding | null;
}

/** The decided definition's payment semantics, recorded at mint. */
export interface DecidedDefinition {
  readonly late: boolean;
  /** `classifyFresh(decided snapshot).risk`; null when it could not be read (never matches). */
  readonly risk: number | null;
}

/**
 * Canonical key for a tool call's arguments: sorted-key JSON. Throws on a
 * value JSON cannot represent faithfully (cycles, BigInt) — the caller
 * refuses rather than binding a capability to a lossy key.
 */
export function canonicalCallKey(name: string, args: Record<string, unknown>): string {
  const seen = new Set<object>();
  const norm = (v: unknown): unknown => {
    if (v === null || typeof v !== "object") {
      if (typeof v === "bigint") throw new Error("bigint argument cannot be bound");
      return v;
    }
    if (seen.has(v)) throw new Error("cyclic argument cannot be bound");
    seen.add(v);
    const out = Array.isArray(v)
      ? v.map(norm)
      : Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, norm((v as Record<string, unknown>)[k])]),
        );
    seen.delete(v);
    return out;
  };
  return JSON.stringify([name, norm(args)]);
}

// ─── Marked refusals ─────────────────────────────────────────────────────

/** Module-private: only {@link moneyAdmissionRefusal} adds to it. */
const REFUSALS = new WeakSet<object>();

/**
 * A fresh money-admission refusal, marked as the runtime's own (by object
 * identity — a handler cannot forge one from its text). `error` is the
 * caller-facing text; when absent it is built from `name` and `reason`.
 */
export function moneyAdmissionRefusal(reason: string, name: string, error?: string): ToolResult {
  const refusal: ToolResult & { reason: string } = {
    ok: false,
    error:
      error ??
      `Governance: tool "${name}" moves money and runs only through the runtime's gated path (a verified standing grant or a human approval for this exact call). Not admitted: ${reason}.`,
    reason: `money_admission_refused:${reason}`,
  };
  REFUSALS.add(refusal);
  return refusal;
}

/** True only for a refusal {@link moneyAdmissionRefusal} minted — by identity, never by text. */
export function isMoneyAdmissionRefusal(result: unknown): boolean {
  return typeof result === "object" && result !== null && REFUSALS.has(result);
}

/** The ledger reason a marked money refusal's completion row carries. */
export function moneyAdmissionLedgerReason(result: unknown): string | undefined {
  if (!isMoneyAdmissionRefusal(result)) return undefined;
  return (result as { reason: string }).reason;
}

/**
 * True for a storage conflict in the `SQLITE_BUSY*` family
 * (`SQLITE_BUSY`, `SQLITE_BUSY_SNAPSHOT`, `SQLITE_BUSY_RECOVERY`, …):
 * the commit did not happen and nothing was written.
 */
function busyCode(err: unknown): string | null {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.startsWith("SQLITE_BUSY") ? code : null;
}

// ─── Consumed approvals (the human-approved kind's authority) ────────────

/** A consumed owner approval, bound to one operation. Opaque outside this module. */
export interface ConsumedApproval {
  readonly __consumedApproval: true;
}

/** Module-private: only {@link MoneyDecisionLedger.takePaused} adds to it. */
const APPROVALS = new WeakMap<object, string>();

// ─── The authority ───────────────────────────────────────────────────────

type Bound =
  | {
      kind: "metered";
      key: string;
      turn: symbol | null;
      grant: GrantBinding;
      decided: DecidedDefinition;
      ticket: MoneyTicket | null;
    }
  | {
      kind: "late";
      key: string;
      turn: symbol | null;
      grant: GrantBinding;
      decided: DecidedDefinition;
    }
  | { kind: "human-approved"; key: string; turn: symbol | null; approval: ConsumedApproval | null };

export interface MoneyCapabilityAuthority {
  /** A grant-decided EAGER call: bound to (tool, args, turn, grant, decided definition) + its ticket. */
  mintMetered(
    name: string,
    args: Record<string, unknown>,
    scope: { turn: symbol | null; grant: GrantBinding },
    decided: DecidedDefinition,
    ticket: MoneyTicket,
  ): MoneyCapability;
  /** A grant-decided LATE call: bound to late + risk; no ticket, no registry commit. */
  mintLate(
    name: string,
    args: Record<string, unknown>,
    scope: { turn: symbol | null; grant: GrantBinding },
    decided: DecidedDefinition,
  ): MoneyCapability;
  /** The approval resume's mint: under a consumed owner approval for this operation. */
  mintHumanApproved(
    name: string,
    args: Record<string, unknown>,
    turn: symbol | null,
    approval: ConsumedApproval,
  ): MoneyCapability;
  /** True while `cap` is minted and not yet consumed. Read-only. */
  isLive(cap: unknown): boolean;
  guard: MoneyCapabilityGuard;
}

export function createMoneyCapabilityAuthority(ports: {
  /** The CACHED classification's money verdict (main's sticky name cache). */
  isMoney(def: ToolDefinition): boolean;
  /** The UNCACHED risk of `def` (`PolicyGate.classifyFresh`). */
  freshRisk(def: ToolDefinition): number;
  /** The risk at or above which a tool moves money. */
  moneyRisk: number;
  /** The current turn and grant (the runtime's `_turnReceiptKey` / `_activeTurnGrant`). */
  currentScope(): CapabilityScope;
  /** The grant-spend store a metered capability commits to. */
  store: GrantSpendStore;
  now?: () => number;
}): MoneyCapabilityAuthority {
  const live = new WeakMap<object, Bound>();
  const now = ports.now ?? Date.now;
  const keyOf = (name: string, args: Record<string, unknown>): string => {
    try {
      return canonicalCallKey(name, args);
    } catch {
      // An unbindable call gets a key no call can match.
      return `\u0000unbindable:${crypto.randomUUID()}`;
    }
  };
  const issue = (bound: Bound): MoneyCapability => {
    const cap = Object.freeze({}) as MoneyCapability;
    live.set(cap, bound);
    return cap;
  };
  const freshRiskOf = (def: ToolDefinition): number | null => {
    try {
      return ports.freshRisk(def);
    } catch {
      return null;
    }
  };
  const refuse = (reason: string): MoneyAdmissionVerdict => ({ admitted: false, reason });
  const ADMITTED: MoneyAdmissionVerdict = { admitted: true };
  const sameGrant = (a: GrantBinding, b: GrantBinding | null): boolean =>
    b != null && a.grant_id === b.grant_id && a.nonce === b.nonce;
  /** The definition match: the CURRENT definition against the decided snapshot, never current against current. */
  const definitionMatches = (
    decided: DecidedDefinition,
    def: ToolDefinition | undefined,
  ): boolean => {
    if (def == null || decided.risk == null) return false;
    if ((def.moneyBinding === "late") !== decided.late) return false;
    const risk = freshRiskOf(def);
    return risk != null && risk === decided.risk;
  };

  return {
    mintMetered(name, args, scope, decided, ticket) {
      return issue({
        kind: "metered",
        key: keyOf(name, args),
        turn: scope.turn,
        grant: scope.grant,
        decided: { late: false, risk: decided.risk },
        ticket,
      });
    },
    mintLate(name, args, scope, decided) {
      return issue({
        kind: "late",
        key: keyOf(name, args),
        turn: scope.turn,
        grant: scope.grant,
        decided: { late: true, risk: decided.risk },
      });
    },
    mintHumanApproved(name, args, turn, approval) {
      return issue({ kind: "human-approved", key: keyOf(name, args), turn, approval });
    },
    isLive(cap) {
      return cap !== null && typeof cap === "object" && live.has(cap);
    },
    guard: {
      isMoney(def) {
        try {
          return ports.isMoney(def);
        } catch {
          return true;
        }
      },
      isMoneyFresh(def) {
        const risk = freshRiskOf(def);
        return risk == null || risk >= ports.moneyRisk;
      },
      consume(cap, name, args, def) {
        if (cap === null || typeof cap !== "object") return refuse("unbound");
        const bound = live.get(cap);
        if (bound === undefined) return refuse("unbound");
        live.delete(cap);
        let key: string;
        try {
          key = canonicalCallKey(name, args);
        } catch {
          return refuse("unbound");
        }
        if (bound.key !== key) return refuse("unbound");
        const scope = ports.currentScope();
        if (bound.turn !== scope.turn) return refuse("stale");
        if (bound.kind === "human-approved") {
          const approval = bound.approval;
          if (approval == null || APPROVALS.get(approval) !== key) return refuse("unbound");
          APPROVALS.delete(approval);
          if (def == null) return refuse("definition_mismatch");
          return ADMITTED;
        }
        if (!sameGrant(bound.grant, scope.grant)) return refuse("stale");
        if (bound.kind === "late") {
          return definitionMatches(bound.decided, def) ? ADMITTED : refuse("definition_mismatch");
        }
        // metered
        const ticket = bound.ticket;
        if (ticket == null) return refuse("missing_ticket");
        if (ticket.grant_id !== bound.grant.grant_id || ticket.nonce !== bound.grant.nonce) {
          return refuse("unbound");
        }
        if (!definitionMatches(bound.decided, def)) return refuse("definition_mismatch");
        const store = ports.store;
        if (typeof store.tryConsumeSync !== "function") return refuse("meter_not_atomic");
        let decision: ReturnType<NonNullable<GrantSpendStore["tryConsumeSync"]>>;
        try {
          // THE COMMIT: re-read + re-evaluate against current state, with the
          // commit-time `now`. The handler call follows with no code between.
          decision = store.tryConsumeSync({
            grant_id: ticket.grant_id,
            ceiling: ticket.ceiling,
            action: ticket.action,
            nonce: ticket.nonce,
            now: now(),
          });
        } catch (err) {
          const code = busyCode(err);
          if (code != null) return refuse(code);
          throw err;
        }
        return decision.allowed ? ADMITTED : refuse(decision.denial ?? "denied");
      },
    },
  };
}

// ─── The loop's decision ledger ──────────────────────────────────────────

/** One decided money call: what the gate decided on, and (eager) the prepared ticket. */
export interface DecidedEntry {
  readonly turn: symbol | null;
  readonly grant: GrantBinding;
  readonly late: boolean;
  readonly decided: DecidedDefinition;
  ticket: MoneyTicket | null;
}

/**
 * The loop-side ledger of gate decisions, keyed by (turn, grant id + nonce,
 * tool, args). A money call the gate ALLOWED under a produced grant is
 * recorded `decided` with the decided definition's snapshot; phase 1's
 * ticket attaches at `recordMetered` (a `late` call needs none: its rail seam
 * meters); the registry wrapper may take it once, in the SAME turn. Every
 * decided entry is discarded at turn end (`discardDecided`): an unexecuted
 * entry never becomes authority in a later turn. Discarding is not a refund:
 * nothing was committed (the commit happens at the guard). A money call the
 * gate PAUSED is recorded `paused` until the approval resolves. Bounded: the
 * oldest entries fall off.
 */
export class MoneyDecisionLedger {
  static readonly MAX = 256;
  readonly #decided: Array<{ key: string; entry: DecidedEntry }> = [];
  readonly #paused: string[] = [];

  recordDecided(
    turn: symbol | null,
    grant: GrantBinding,
    name: string,
    args: Record<string, unknown>,
    decided: DecidedDefinition,
  ): void {
    const key = safeKey(name, args);
    if (key == null) return;
    this.#decided.push({
      key,
      entry: { turn, grant, late: decided.late, decided, ticket: null },
    });
    if (this.#decided.length > MoneyDecisionLedger.MAX) this.#decided.shift();
  }

  /** Attach phase 1's ticket to this turn's decided eager entry for the call under that grant. */
  recordMetered(
    turn: symbol | null,
    grant: GrantBinding,
    name: string,
    args: Record<string, unknown>,
    ticket: MoneyTicket,
  ): void {
    const key = safeKey(name, args);
    const found = this.#decided.find(
      (e) =>
        e.key === key &&
        e.entry.turn === turn &&
        !e.entry.late &&
        e.entry.ticket == null &&
        e.entry.grant.grant_id === grant.grant_id &&
        e.entry.grant.nonce === grant.nonce,
    );
    if (found != null) found.entry.ticket = ticket;
  }

  /** Drop this turn's decided entry for the call (a refused prepare leaves nothing takeable). */
  discardCall(turn: symbol | null, name: string, args: Record<string, unknown>): void {
    const key = safeKey(name, args);
    const i = this.#decided.findIndex((e) => e.key === key && e.entry.turn === turn);
    if (i >= 0) this.#decided.splice(i, 1);
  }

  /**
   * Take this turn's ready entry for the call: a late one, or an eager one
   * whose ticket is attached. Removed on take (single use).
   */
  takeDecided(
    turn: symbol | null,
    name: string,
    args: Record<string, unknown>,
  ): DecidedEntry | null {
    const key = safeKey(name, args);
    const i = this.#decided.findIndex(
      (e) => e.key === key && e.entry.turn === turn && (e.entry.late || e.entry.ticket != null),
    );
    if (i < 0) return null;
    const [taken] = this.#decided.splice(i, 1);
    return taken!.entry;
  }

  /** Turn end: every decided entry is discarded. */
  discardDecided(): void {
    this.#decided.length = 0;
  }

  /** How many decided entries are held (inspection: the turn-end discard is observable). */
  get decidedCount(): number {
    return this.#decided.length;
  }

  recordPaused(name: string, args: Record<string, unknown>): void {
    const key = safeKey(name, args);
    if (key == null) return;
    this.#paused.push(key);
    if (this.#paused.length > MoneyDecisionLedger.MAX) this.#paused.shift();
  }

  /**
   * One approval resolves the pause: every paused entry is dropped either
   * way. Returns the CONSUMED approval bound to this operation, or null.
   */
  takePaused(name: string, args: Record<string, unknown>): ConsumedApproval | null {
    const key = safeKey(name, args);
    const found = key != null && this.#paused.includes(key);
    this.#paused.length = 0;
    if (!found) return null;
    const approval = Object.freeze({}) as ConsumedApproval;
    APPROVALS.set(approval, key);
    return approval;
  }

  discardPaused(): void {
    this.#paused.length = 0;
  }
}

function safeKey(name: string, args: Record<string, unknown>): string | null {
  try {
    return canonicalCallKey(name, args);
  } catch {
    return null;
  }
}
