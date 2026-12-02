// === Tool Registry ===
// `SimpleToolRegistry` is inlined here so the runtime doesn't take a value
// dep on `@motebit/tools`. The main `@motebit/tools` entry pulls in
// node:child_process / node:fs via the shell-exec / read-file / write-file
// builtins; the `@motebit/tools/web-safe` subpath excludes those. Browser
// surfaces import the web-safe subpath; rather than make runtime import
// either subpath, we keep this minimal in-memory registry inline so runtime
// stays neutral on which subpath the consumer uses.

import type { ToolRegistry, ToolDefinition, ToolResult, ToolHandler } from "@motebit/sdk";
import { toolModePriority } from "@motebit/sdk";
import type { ExecutionReceipt } from "@motebit/sdk";
import { takeCarriedReceipt } from "./turn-delegation-receipts.js";
import type { ReceiptDestination } from "./turn-delegation-receipts.js";
import { OWNER_CALL } from "./turn-principal.js";
import type { ToolCall } from "./turn-principal.js";
import type { MoneyCapabilityGuard } from "./money-capability.js";
import { moneyAdmissionRefusal } from "./money-capability.js";

/**
 * A handler registered in the runtime's registry receives the call's
 * context (#943 round 9): whose call it is travels with the call, so an
 * owner-only handler decides from THIS call, never from runtime state.
 */
export type CallAwareToolHandler = (
  args: Record<string, unknown>,
  call: ToolCall,
) => Promise<ToolResult>;

/**
 * The outbound-sensitivity guard (increment A0): given a tool's definition
 * and THIS call, returns the runtime-marked refusal when the call must not
 * run (`outbound-sensitivity.ts`), or null. Never throws.
 */
export type SensitivityToolGuard = (
  definition: ToolDefinition,
  call: ToolCall,
) => ToolResult | null;

export class SimpleToolRegistry implements ToolRegistry {
  // ECMAScript-private: the handlers are reachable only through `execute`,
  // never by reading the map (`registry["tools"]` is undefined at runtime).
  readonly #tools = new Map<
    string,
    { definition: ToolDefinition; handler: ToolHandler; relayBound?: true }
  >();
  /**
   * The money guard (installed once, by the runtime that owns this
   * registry): an R4_MONEY tool runs only with a capability that guard's
   * authority minted for THIS call. Without a guard the registry is a plain
   * in-memory registry (tests, services' own fixed tools).
   */
  #moneyGuard: MoneyCapabilityGuard | null = null;
  /**
   * The outbound-sensitivity guard (installed once, by the runtime that owns
   * this registry). Runs BEFORE the money guard, so a refused money call
   * consumes no capability.
   */
  #sensitivityGuard: SensitivityToolGuard | null = null;
  /**
   * #943: where a hire's receipt goes. The ONE place a tool result's carried
   * `delegation_receipt` is taken off and recorded — for the destination the
   * caller passed into THIS execute (a turn's key), defaulting to the owner.
   */
  private receiptRouter:
    | ((destination: ReceiptDestination, receipt: ExecutionReceipt, trustCredited: boolean) => void)
    | null = null;

  setDelegationReceiptRouter(
    router: (
      destination: ReceiptDestination,
      receipt: ExecutionReceipt,
      trustCredited: boolean,
    ) => void,
  ): void {
    this.receiptRouter = router;
  }

  /**
   * Install the money guard. Once only — a second install throws, so code
   * holding the registry can neither remove nor replace the runtime's guard.
   */
  installMoneyGuard(guard: MoneyCapabilityGuard): void {
    if (this.#moneyGuard != null) throw new Error("money guard already installed");
    this.#moneyGuard = guard;
  }

  /**
   * Install the outbound-sensitivity guard. Once only — a second install
   * throws, so code holding the registry can neither remove nor replace it.
   */
  installSensitivityGuard(guard: SensitivityToolGuard): void {
    if (this.#sensitivityGuard != null) throw new Error("sensitivity guard already installed");
    this.#sensitivityGuard = guard;
  }

  register(tool: ToolDefinition, handler: ToolHandler): void {
    if (this.#tools.has(tool.name)) throw new Error(`Tool "${tool.name}" already registered`);
    this.#tools.set(tool.name, { definition: tool, handler });
  }

  /**
   * Register a RELAY-BOUND tool: one whose handler reaches the runtime's
   * delegation relay binding (`relay-binding.ts`). The flag belongs to the
   * registry entry, never to a list of names a reader could forget: the AI
   * loop stamps it on an `approval_request` at the pause, a recovered
   * approval for such a tool runs only under the relay it was approved
   * under, and `invokeLocalTool` refuses a carried approval for one that
   * names no relay. It survives `replace` (a replaced handler may still
   * reach the relay, so the flag fails closed) and ends with `unregister`.
   */
  registerRelayBound(tool: ToolDefinition, handler: ToolHandler): void {
    this.register(tool, handler);
    const entry = this.#tools.get(tool.name);
    if (entry != null) entry.relayBound = true;
  }

  /** Whether the registered tool `name` is relay-bound (false when absent). */
  isRelayBound(name: string): boolean {
    return this.#tools.get(name)?.relayBound === true;
  }

  /**
   * List registered tool definitions, sorted by cost tier:
   *   api (0) → ax (1) → pixels (2) → undeclared (3)
   * Within each tier, registration order is preserved (stable sort).
   * Mirrors the sort in `@motebit/tools`'s `InMemoryToolRegistry` —
   * runtime keeps its own implementation so it stays layer-neutral
   * (see file header).
   */
  list(): ToolDefinition[] {
    const entries = [...this.#tools.values()].map((t, i) => ({ def: t.definition, i }));
    entries.sort((a, b) => {
      const diff = toolModePriority(a.def.mode) - toolModePriority(b.def.mode);
      return diff !== 0 ? diff : a.i - b.i;
    });
    return entries.map(({ def }) => def);
  }
  has(name: string): boolean {
    return this.#tools.has(name);
  }
  get(name: string): ToolDefinition | undefined {
    return this.#tools.get(name)?.definition;
  }

  /**
   * Execute a tool. `call` names who a hire's receipt belongs to (a turn's
   * key, passed by that turn's loop deps, or the owner) and whose call it
   * is; it defaults to `OWNER_CALL` — every caller that names no turn is an
   * owner door. The handler receives the same `call`.
   */
  async execute(
    name: string,
    args: Record<string, unknown>,
    call: ToolCall = OWNER_CALL,
  ): Promise<ToolResult> {
    const guard = this.#moneyGuard;
    const capability = (call as Partial<ToolCall> | undefined)?.moneyCapability;
    const entry = this.#tools.get(name);
    if (!entry) {
      // A money call whose tool is gone (an `unregister` after the decision)
      // is a refused admission — marked, recorded denied — and its
      // capability is spent here, never left to be presented again.
      if (guard != null && capability != null) {
        const verdict = guard.consume(capability, name, args, undefined);
        if (!verdict.admitted) return moneyAdmissionRefusal(verdict.reason, name);
      }
      return { ok: false, error: `Unknown tool: ${name}` };
    }
    // The outbound-sensitivity check, before anything else can act on the
    // call (the money guard's consume included): however this method was
    // reached, an outbound tool does not run while the session is elevated.
    const refused = this.#sensitivityGuard?.(entry.definition, call) ?? null;
    if (refused != null) return refused;
    // The money admission: however this method was reached (alias, wrapper,
    // structural interface, bind/call/apply, callback, a registry that merged
    // this one), a money tool's handler runs only under a capability minted
    // for exactly this call — checked and, for a metered call, COMMITTED here,
    // single use, as the last step before the handler (nothing in between).
    // Fail-closed union trigger: a capability presented, OR the cached
    // classification says money (the sticky name cache), OR the CURRENT
    // definition classifies money uncached (a non-money name replaced by an
    // R4 definition). No capability ⇒ refused.
    if (
      guard != null &&
      (capability != null ||
        guard.isMoney(entry.definition) ||
        guard.isMoneyFresh(entry.definition))
    ) {
      const verdict = guard.consume(capability, name, args, entry.definition);
      if (!verdict.admitted) return moneyAdmissionRefusal(verdict.reason, name);
    }
    let result: ToolResult;
    try {
      result = await (entry.handler as CallAwareToolHandler)(args, call);
    } catch (err: unknown) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    const carried = takeCarriedReceipt(result);
    if (carried != null) {
      this.receiptRouter?.(call.destination, carried.receipt, carried.trustCredited);
    }
    return result;
  }

  merge(other: ToolRegistry): void {
    for (const def of other.list()) {
      if (!this.#tools.has(def.name)) {
        this.#tools.set(def.name, {
          definition: def,
          handler: (args, call?: ToolCall) =>
            (
              other as ToolRegistry & {
                execute(n: string, a: Record<string, unknown>, c?: ToolCall): Promise<ToolResult>;
              }
            ).execute(def.name, args, call),
        });
      }
    }
  }

  /** Replace the handler for an existing tool, or register if new. */
  replace(tool: ToolDefinition, handler: ToolHandler): void {
    const relayBound = this.#tools.get(tool.name)?.relayBound;
    this.#tools.set(tool.name, {
      definition: tool,
      handler,
      ...(relayBound === true ? { relayBound } : {}),
    });
  }

  /**
   * Mark a registered tool `localOnly` (#943), keeping its handler — the
   * owner-connected floor applied to an entry that got here first.
   */
  markLocalOnly(name: string): void {
    const entry = this.#tools.get(name);
    if (entry != null && entry.definition.localOnly !== true) {
      this.#tools.set(name, { ...entry, definition: { ...entry.definition, localOnly: true } });
    }
  }

  unregister(name: string): boolean {
    return this.#tools.delete(name);
  }

  get size(): number {
    return this.#tools.size;
  }
}
