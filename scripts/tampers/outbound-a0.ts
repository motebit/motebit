/**
 * Tamper checks for outbound-sensitivity containment, increment A0 — the
 * tool refusal on every path (design rev 13.4, A0 section).
 *
 * Sites (each fix and the test that must go red without it):
 *   - the registry hook install (packages/runtime/src/motebit-runtime.ts
 *     constructor) — "restore the loop-only wrapper" puts the check back on
 *     the loop's registry view and removes the install: every NON-loop path
 *     goes red, the loop stays refused;
 *   - the provider-sovereign carve-out (`outboundToolRefusal`) — restoring
 *     `|| this.providerIsSovereign()` turns every ON-DEVICE test red;
 *   - fail-closed `outbound !== false` (outbound-sensitivity.ts);
 *   - the predicate reads the EFFECTIVE tier (`context.effective`), never
 *     the session tier alone — a goal run's content floor elevates it;
 *   - content-free for foreign calls (`outboundToolRefusal`), the attached
 *     surface's principal, the mcp-server / wireServerDeps / daemon threading
 *     of the served principal;
 *   - denied recording: invokeLocalTool, the approval resume (streaming.ts),
 *     the executeToolGated ledger, `PolicyGate.recordResult`;
 *   - executeToolGated's and the loop meter's check before the meter;
 *   - the registry force `outbound: true` on external / MCP tools;
 *   - check-sensitivity-routing (hook order, no provider term, the
 *     registration-coverage arm and the tripwire arm of check-tool-outbound).
 *
 * F3-core (race-safe money admission, design rev 13.14 F3.4) — each entry
 * with its own discriminating driver in money-admission-f3.test.ts, read
 * from the store (ceiling, nonce) and the run count, never a spy:
 *   - the commit in the guard (no await before it, never moved to prepare,
 *     never skipped, never applying the prepare-time state);
 *   - the definition match (uncached risk, the late binding, R4→R0) and the
 *     union trigger's fresh half;
 *   - capability kinds and binding (ticket required, never human-approved by
 *     default; single use; tool/args; turn/grant ⇒ stale) and the turn-end
 *     discard (asserted on the ledger's own state);
 *   - the early path's real refusal and its principal-correct text;
 *   - denied recording at every site and for the SQLITE_BUSY* family;
 *   - the A0 hook at guard time, and the gate's no-refund rule.
 *
 * check-money-authority's `#mintMoney` access rule: an alias that mints an
 * extra capability where no site count looks (the cold-review finding); the
 * factory result bound to a constructor local that mints uncounted; the same
 * local bound through a chained assignment; a dynamic import of the
 * money-capability module; and a mint moved into a new method with the per-kind count unchanged (each kind
 * is bound to its enclosing scope).
 *
 *   node scripts/tampers/outbound-a0.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const RUNTIME_SRC = "packages/runtime/src/motebit-runtime.ts";
const RULE = "packages/runtime/src/outbound-sensitivity.ts";
const STREAMING = "packages/runtime/src/streaming.ts";
const ATTACHED = "packages/runtime/src/attached-surface.ts";
const REGISTRY = "packages/runtime/src/simple-tool-registry.ts";
const POLICY_GATE = "packages/policy/src/policy-gate.ts";
const MCP_INDEX = "packages/mcp-server/src/index.ts";
const MCP_SERVICE = "packages/mcp-server/src/service.ts";
const SERVE_DEPS = "apps/cli/src/serve-deps.ts";

const RUNTIME = "@motebit/runtime";
const CLI = "motebit";
const POLICY = "@motebit/policy";
const RT_TEST = "src/__tests__/outbound-a0-registry-gate.test.ts";
const CLI_TEST = "src/__tests__/serve-outbound-a0.test.ts";

const P = "A0: an on-device runtime at Medical refuses an outbound tool on every path";
const U = "A0: undeclared and external tools are outbound";
const W = "A0: what still runs";
const M = "A0: a refused R4 outbound tool spends no meter";
const S = "A0: a served HTTP caller gets the content-free refusal while the owner is elevated";
const D = "A0: the daemon serve deps execute under the served principal";

/** Restore the provider-sovereign carve-out at the tool boundary. */
const CARVE_OUT = {
  file: RUNTIME_SRC,
  from: "    if (!outboundRefusedAt(context.effective, def)) return null;",
  to: "    if (!outboundRefusedAt(context.effective, def) || this.providerIsSovereign()) return null;",
};

/** Restore main's shape: the refusal on the loop's registry view only, no registry hook. */
const LOOP_ONLY = [
  {
    file: RUNTIME_SRC,
    from: "    this.toolRegistry.installSensitivityGuard((def, call) => this.outboundToolRefusal(def, call));\n",
    to: "",
  },
  {
    file: RUNTIME_SRC,
    from: "    const mintForDecided = (",
    to: "    const refuseInLoop = (d: ToolDefinition, c: ToolCall | undefined): ToolResult | null =>\n      this.outboundToolRefusal(d, c);\n    const mintForDecided = (",
  },
  {
    file: RUNTIME_SRC,
    from: "        const capability = mintForDecided(name, args);",
    to: "        const tool = inner.list().find((t) => t.name === name);\n        const refusedInLoop = tool != null ? refuseInLoop(tool, call) : null;\n        if (refusedInLoop != null) return refusedInLoop;\n        const capability = mintForDecided(name, args);",
  },
];

/** Drop the registry hook install only. */
const NO_HOOK = LOOP_ONLY.slice(0, 1);

const NOT_FOREIGN = {
  file: RUNTIME_SRC,
  from: "    const foreign = (call as Partial<ToolCall> | undefined)?.principal !== TurnPrincipal.OWNER;",
  to: "    const foreign = (call as Partial<ToolCall> | undefined)?.principal?.foreign === true;",
};

const GATE = ["node_modules/.bin/tsx", "scripts/check-sensitivity-routing.ts"];
const MONEY_GATE = ["node_modules/.bin/tsx", "scripts/check-money-authority.ts"];

// ── F3-core (race-safe money admission, design rev 13.14 F3.4) ──
const F3_TEST = "src/__tests__/money-admission-f3.test.ts";
const CAPABILITY = "packages/runtime/src/money-capability.ts";
const METER_SRC = "packages/runtime/src/money-meter.ts";
const PERSISTENCE = "packages/persistence/src/index.ts";
const BLAST = "packages/policy/src/grant-blast-radius.ts";
const MX = "F3 matrix: each registry path on each backend";
const LO = "F3 loop-only refusers at the calling yield";
const VG = "F3 executeToolGated: mutations at the verifyGrantForTurn await";
const UN = "F3 union trigger";
const CB = "F3 capability binding and stale entries";
const AR = "F3 approval resume (human-approved)";
const MT = "F3 no await between the commit and the handler";
const TH = "F3 two-handle SQLite (two connections, one WAL file)";
const AU = "F3 capability authority: kinds, tickets and binding";

/** M1: the early path's refusal carries no text of its own, so the loop composes it from `denial`. */
const EARLY_TEXT_FROM_DENIAL = {
  file: RUNTIME_SRC,
  from: "            refusal: refused.error ?? FOREIGN_REFUSAL_MESSAGE,\n",
  to: "",
};
const GATE_SRC = "scripts/check-tool-outbound.ts";

const TAMPERS: TamperEntry[] = [
  // ── The provider carve-out: every on-device test goes red ──
  ...(
    [
      ["the AI loop", `${P} the AI loop: the outbound tool's handler never runs`],
      [
        "invokeLocalTool",
        `${P} invokeLocalTool: refused, recorded DENIED (receipt and ledger), never failed`,
      ],
      [
        "executeToolGated owner",
        `${P} executeToolGated (owner): refused with the descriptive error, ledger DENIED`,
      ],
      [
        "executeToolGated foreign",
        `${P} executeToolGated (foreign): refused content-free, ledger DENIED`,
      ],
      [
        "approval resume",
        `${P} the approval resume: a tier raised during the pause refuses the approved call, recorded DENIED`,
      ],
      [
        "attached surface",
        `${P} the attached surface: a frame without principal is FOREIGN (content-free); the owner's is descriptive`,
      ],
      [
        "surface-rebuilt MCP",
        `${U} a surface-rebuilt MCP tool (outbound dropped) is forced outbound and refused at Medical`,
      ],
    ] as const
  ).map(([where, red]): TamperEntry => ({
    name: `provider carve-out restored → ${where} (on-device) runs the outbound tool`,
    edits: [CARVE_OUT],
    pkg: RUNTIME,
    test: RT_TEST,
    red,
  })),
  {
    name: "provider carve-out restored → served static-bearer call (on-device) runs",
    edits: [CARVE_OUT],
    pkg: CLI,
    test: CLI_TEST,
    rebuild: [RUNTIME],
    red: `${S} wireServerDeps, static bearer: refused content-free, the tool never runs`,
  },

  // ── Loop-only wrapper restored: every non-loop path goes red ──
  ...(
    [
      [
        "invokeLocalTool",
        `${P} invokeLocalTool: refused, recorded DENIED (receipt and ledger), never failed`,
      ],
      [
        "approval resume",
        `${P} the approval resume: a tier raised during the pause refuses the approved call, recorded DENIED`,
      ],
      [
        "attached surface",
        `${P} the attached surface: a frame without principal is FOREIGN (content-free); the owner's is descriptive`,
      ],
      [
        "registry execute without a provider",
        `${W} no AI provider at Medical: refused, returned (never the 'AI not initialized' throw)`,
      ],
      ["undeclared tool", `${U} a tool with undefined \`outbound\` is refused at Medical`],
      [
        "external tool declaring false",
        `${U} an external tool declaring outbound: false is forced outbound and refused at Medical`,
      ],
    ] as const
  ).map(([where, red]): TamperEntry => ({
    name: `loop-only wrapper restored → ${where} is not refused`,
    edits: LOOP_ONLY,
    pkg: RUNTIME,
    test: RT_TEST,
    red,
  })),
  {
    name: "loop-only wrapper restored → the registry-hook test (sensitivity-routing.test.ts)",
    edits: LOOP_ONLY,
    pkg: RUNTIME,
    test: "src/__tests__/sensitivity-routing.test.ts",
    red: "MotebitRuntime — sensitivity gate audit emission outbound_tool emission goes through the production registry hook end-to-end",
  },
  ...(
    [
      [
        "signed bearer, wireServerDeps",
        `${S} wireServerDeps, signed bearer: refused content-free, the tool never runs`,
      ],
      [
        "static bearer, wireServerDeps",
        `${S} wireServerDeps, static bearer: refused content-free, the tool never runs`,
      ],
      [
        "static bearer, daemon",
        `${S} daemon servePrincipalDeps, static bearer: refused content-free, the tool never runs`,
      ],
      [
        "signed bearer, daemon",
        `${S} daemon servePrincipalDeps, signed bearer: refused content-free, the tool never runs`,
      ],
    ] as const
  ).map(([where, red]): TamperEntry => ({
    name: `loop-only wrapper restored → serve (${where}) runs the tool`,
    edits: LOOP_ONLY,
    pkg: CLI,
    test: CLI_TEST,
    rebuild: [RUNTIME],
    red,
  })),

  // ── Fail-closed: an undeclared tool counts as outbound ──
  {
    name: "undefined outbound counts as local again",
    edits: [{ file: RULE, from: "    def.outbound !== false", to: "    def.outbound === true" }],
    pkg: RUNTIME,
    test: RT_TEST,
    red: `${U} a tool with undefined \`outbound\` is refused at Medical`,
  },

  // ── The predicate reads the EFFECTIVE tier (session × slab × content floor) ──
  {
    name: "the refusal reads the session tier instead of the effective tier",
    edits: [
      {
        file: RUNTIME_SRC,
        from: "    if (!outboundRefusedAt(context.effective, def)) return null;",
        to: "    if (!outboundRefusedAt(this._sessionSensitivity, def)) return null;",
      },
    ],
    pkg: RUNTIME,
    test: RT_TEST,
    red: "A0: the refusal reads the EFFECTIVE tier, not the session tier a Secret goal run's content floor refuses an outbound tool on invokeLocalTool and registry execute; end() releases it",
  },

  // ── Content-free for every non-owner call ──
  {
    name: "foreign decided only by principal.foreign (an opaque/absent principal is the owner)",
    edits: [NOT_FOREIGN],
    pkg: RUNTIME,
    test: RT_TEST,
    red: `${P} a call whose principal is not TurnPrincipal.OWNER (an owner-shaped object) is refused content-free`,
  },
  {
    name: "foreign refusal descriptive → the mid-turn foreign test",
    edits: [
      {
        file: RUNTIME_SRC,
        from: "      foreign ? FOREIGN_REFUSAL_MESSAGE : ownerOutboundRefusalMessage(def.name, context.effective),",
        to: "      ownerOutboundRefusalMessage(def.name, context.effective),",
      },
    ],
    pkg: RUNTIME,
    test: "src/__tests__/foreign-refusal-content-free.test.ts",
    red: "#943 — a foreign principal's refusal is content-free a foreign turn's mid-turn outbound-tool gate is content-free; the owner's call on the same registry is not",
  },
  {
    name: "attached surface executes every frame as the owner",
    edits: [
      {
        file: ATTACHED,
        from: 'runtime.servedToolCall(params["principal"] === "owner" ? "owner" : "other"),',
        to: 'runtime.servedToolCall("owner"),',
      },
    ],
    pkg: RUNTIME,
    test: RT_TEST,
    red: `${P} the attached surface: a frame without principal is FOREIGN (content-free); the owner's is descriptive`,
  },
  {
    name: "mcp-server hands executeTool the owner principal for every request",
    edits: [
      {
        file: MCP_INDEX,
        from: "      servedPrincipal(extra, this.transportKind),\n    );",
        to: '      "owner",\n    );',
      },
    ],
    pkg: CLI,
    test: CLI_TEST,
    rebuild: ["@motebit/mcp-server"],
    red: `${S} wireServerDeps, signed bearer: refused content-free, the tool never runs`,
  },
  {
    name: "wireServerDeps executes every served call as the owner",
    edits: [
      {
        file: MCP_SERVICE,
        from: 'const served: ServedPrincipal = principal === "owner" ? "owner" : "other";',
        to: 'const served: ServedPrincipal = principal === "other" ? "owner" : "owner";',
      },
    ],
    pkg: CLI,
    test: CLI_TEST,
    rebuild: ["@motebit/mcp-server"],
    red: `${S} wireServerDeps, static bearer: refused content-free, the tool never runs`,
  },
  {
    name: "the daemon's serve deps execute every call as the owner",
    edits: [
      {
        file: SERVE_DEPS,
        from: 'const call = runtime.servedToolCall(principal === "owner" ? "owner" : "other");',
        to: 'const call = runtime.servedToolCall(principal ?? "owner");',
      },
    ],
    pkg: CLI,
    test: CLI_TEST,
    red: `${D} 'other' (and absent) is foreign: content-free; 'owner' is the owner: descriptive`,
  },
  {
    name: "the attached serve frame drops the served principal",
    edits: [
      {
        file: SERVE_DEPS,
        from: '        principal: principal === "owner" ? "owner" : "other",\n',
        to: "",
      },
    ],
    pkg: CLI,
    test: "src/__tests__/serve-deps.test.ts",
    red: "attachedServePrincipalDeps (#880 item 3) forwards the request's caller on policy_validate and tool_execute",
  },

  // ── Recorded DENIED, never failed ──
  {
    name: "invokeLocalTool records a refusal as failed",
    edits: [
      {
        file: RUNTIME_SRC,
        from: "    if (isOutboundSensitivityRefusal(result) || isMoneyAdmissionRefusal(result)) {",
        to: "    if ((isOutboundSensitivityRefusal(result) || isMoneyAdmissionRefusal(result)) && Date.now() < 0) {",
      },
    ],
    pkg: RUNTIME,
    test: RT_TEST,
    red: `${P} invokeLocalTool: refused, recorded DENIED (receipt and ledger), never failed`,
  },
  {
    name: "approval resume records a refusal as failed",
    edits: [
      {
        file: STREAMING,
        from: "          isOutboundSensitivityRefusal(result) || isMoneyAdmissionRefusal(result);",
        to: "          (isOutboundSensitivityRefusal(result) || isMoneyAdmissionRefusal(result)) && Date.now() < 0;",
      },
    ],
    pkg: RUNTIME,
    test: RT_TEST,
    red: `${P} the approval resume: a tier raised during the pause refuses the approved call, recorded DENIED`,
  },
  {
    name: "executeToolGated ledger records the refusal as failed",
    edits: [
      {
        file: RUNTIME_SRC,
        from: 'this.policy.recordResult(turnCtx, decision, name, args, "denied", 0);',
        to: "this.policy.recordResult(turnCtx, decision, name, args, false, 0);",
      },
    ],
    pkg: RUNTIME,
    test: RT_TEST,
    red: `${P} executeToolGated (owner): refused with the descriptive error, ledger DENIED`,
  },
  {
    name: "PolicyGate.recordResult denied keeps the allowed decision (complete keeps it)",
    edits: [
      {
        file: POLICY_GATE,
        from: "      this.audit.logDecision(ctx.turnId, decision.callId, tool, args, deniedDecision, ctx.runId);\n",
        to: "",
      },
    ],
    pkg: POLICY,
    test: "src/__tests__/record-result-denied.test.ts",
    red: "recordResult: the denied outcome closes the row as a denial: decision not allowed, reason named, result ok:false",
  },
  {
    name: "ai-core loop records a runtime refusal as failed",
    edits: [
      {
        file: "packages/ai-core/src/loop.ts",
        from: "        if (deps.isRuntimeRefusal?.(result) === true) {\n          toolCallsBlocked++;",
        to: "        if (deps.isRuntimeRefusal?.(result) === true && Date.now() < 0) {\n          toolCallsBlocked++;",
      },
    ],
    pkg: "@motebit/ai-core",
    test: "src/__tests__/loop-record-result.test.ts",
    red: "runTurnStreaming — a runtime refusal is DENIED, not failed (A0) records the ledger row as denied and the chunk outcome (the receipt status) as denied",
  },
  {
    name: "ai-core loop records a runtime refusal as failed (runtime end to end: receipt + ledger)",
    edits: [
      {
        file: "packages/ai-core/src/loop.ts",
        from: "        if (deps.isRuntimeRefusal?.(result) === true) {\n          toolCallsBlocked++;",
        to: "        if (deps.isRuntimeRefusal?.(result) === true && Date.now() < 0) {\n          toolCallsBlocked++;",
      },
    ],
    pkg: RUNTIME,
    test: RT_TEST,
    rebuild: ["@motebit/ai-core"],
    red: `${P} the AI loop: the refusal is recorded DENIED (chunk outcome, signed receipt, ledger)`,
  },
  {
    name: "the runtime stops telling the loop which results are its refusals",
    edits: [
      {
        file: RUNTIME_SRC,
        from: "        isRuntimeRefusal: (result) =>\n          isOutboundSensitivityRefusal(result) || isMoneyAdmissionRefusal(result),\n",
        to: "",
      },
    ],
    pkg: RUNTIME,
    test: RT_TEST,
    red: `${P} the AI loop: the refusal is recorded DENIED (chunk outcome, signed receipt, ledger)`,
  },

  // ── No meter spent on a refused R4 call ──
  {
    name: "executeToolGated meters before refusing",
    edits: [
      {
        file: RUNTIME_SRC,
        from: "    if (refusedOutbound != null) {\n      this.policy.recordResult",
        to: "    if (refusedOutbound != null && Date.now() < 0) {\n      this.policy.recordResult",
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    // Under F3-core the commit is at the guard, so this early check no longer
    // guards spend; it decides WHICH refusal the caller reads (the A0 reason
    // before any meter wording). The driver discriminates exactly that.
    red: `${VG} the early A0 check answers before prepare: at Medical an exhausted call gets the A0 reason, never the meter's`,
  },
  {
    name: "meterForLoop's early path returns { allowed: true } again (unmetered allow)",
    edits: [
      {
        file: RUNTIME_SRC,
        from: "          return {\n            allowed: false,\n            denial: OUTBOUND_REFUSED_REASON,",
        to: "          return {\n            allowed: true,\n            denial: OUTBOUND_REFUSED_REASON,",
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${CB} the early path's meter verdict is a real refusal with the A0 reason and principal-correct text`,
  },

  // ── External / MCP tools forced outbound ──
  ...(
    [
      `${U} a surface-rebuilt MCP tool (outbound dropped) is forced outbound and refused at Medical`,
      `${U} an external tool declaring outbound: false is forced outbound and refused at Medical`,
    ] as const
  ).map((red): TamperEntry => ({
    name: `registerOwnerConnectedTool keeps the definition's outbound → ${red.slice(U.length + 1, U.length + 40)}…`,
    edits: [
      {
        file: RUNTIME_SRC,
        from: "this.toolRegistry.replace({ ...def, localOnly: true, outbound: true }, handler);",
        to: "this.toolRegistry.replace({ ...def, localOnly: true }, handler);",
      },
    ],
    pkg: RUNTIME,
    test: RT_TEST,
    red,
  })),

  // ── The gates (check-sensitivity-routing runs check-tool-outbound) ──
  {
    name: "gate: provider term in the predicate",
    edits: [CARVE_OUT],
    command: GATE,
    redMarker: "carries a provider term",
  },
  {
    name: "gate: hook installed after the money guard",
    edits: [
      {
        file: RUNTIME_SRC,
        from: "    this.toolRegistry.installSensitivityGuard((def, call) => this.outboundToolRefusal(def, call));\n",
        to: "",
      },
      {
        file: RUNTIME_SRC,
        from: "    this.toolRegistry.installMoneyGuard(this.#mintMoney.guard);\n",
        to: "    this.toolRegistry.installMoneyGuard(this.#mintMoney.guard);\n    this.toolRegistry.installSensitivityGuard((def, call) => this.outboundToolRefusal(def, call));\n",
      },
    ],
    command: GATE,
    redMarker: "installed AFTER",
  },
  {
    name: "gate: registry evaluates the money guard before the hook",
    edits: [
      {
        file: REGISTRY,
        from: "    const refused = this.#sensitivityGuard?.(entry.definition, call) ?? null;\n    if (refused != null) return refused;\n",
        to: "",
      },
      {
        file: REGISTRY,
        from: "      result = await (entry.handler as CallAwareToolHandler)(args, call);",
        to: "      const refusedLate = this.#sensitivityGuard?.(entry.definition, call) ?? null;\n      if (refusedLate != null) return refusedLate;\n      result = await (entry.handler as CallAwareToolHandler)(args, call);",
      },
    ],
    command: GATE,
    redMarker: "BEFORE the money guard's",
  },
  {
    name: "gate: hook not installed",
    edits: NO_HOOK,
    command: GATE,
    redMarker: "never calls `this.toolRegistry.installSensitivityGuard",
  },
  {
    name: "gate: a stub guard installed in place of the outbound refusal",
    edits: [
      {
        file: RUNTIME_SRC,
        from: "    this.toolRegistry.installSensitivityGuard((def, call) => this.outboundToolRefusal(def, call));",
        to: "    this.toolRegistry.installSensitivityGuard(() => null);",
      },
    ],
    command: GATE,
    redMarker: "installs `() => null`, not the outbound refusal",
  },
  {
    name: "gate self-test: the install argument is no longer checked",
    edits: [
      {
        file: "scripts/check-sensitivity-routing.ts",
        from: "  if (!real) {",
        to: "  if (!real && Date.now() < 0) {",
      },
    ],
    command: GATE,
    redMarker: "a stub () => null fails",
  },
  {
    name: "gate: registerOwnerConnectedTool no longer forces outbound",
    edits: [
      {
        file: RUNTIME_SRC,
        from: "this.toolRegistry.replace({ ...def, localOnly: true, outbound: true }, handler);",
        to: "this.toolRegistry.replace({ ...def, localOnly: true }, handler);",
      },
    ],
    command: GATE,
    redMarker: "must force `outbound: true`",
  },
  {
    name: "gate (coverage arm): the surface-kit MCP rebuild drops its outbound literal (main's shape)",
    edits: [
      {
        file: "packages/surface-kit/src/mcp-manager.ts",
        from: "        // Last, so no spread can override it (check-tool-outbound).\n        outbound: true,\n      };",
        to: "      };",
      },
    ],
    command: GATE,
    redMarker: "without an explicit `outbound` literal",
  },
  {
    name: "gate (coverage arm): outbound before the surface-kit spread (last write wins)",
    edits: [
      {
        file: "packages/surface-kit/src/mcp-manager.ts",
        from: "        ...(config.trusted === true ? {} : { requiresApproval: true as const }),\n        // An MCP tool executes",
        to: "        outbound: true,\n        ...(config.trusted === true ? {} : { requiresApproval: true as const }),\n        // An MCP tool executes",
      },
      {
        file: "packages/surface-kit/src/mcp-manager.ts",
        from: "        // Last, so no spread can override it (check-tool-outbound).\n        outbound: true,\n      };",
        to: "      };",
      },
    ],
    command: GATE,
    redMarker: "spread/computed key after outbound",
  },
  {
    name: "gate (tripwire arm): read_url declared local",
    edits: [
      {
        file: "packages/tools/src/builtins/read-url.ts",
        from: "  outbound: true,",
        to: "  outbound: false,",
      },
    ],
    command: GATE,
    redMarker: "reaches a network construct",
  },
  {
    name: "gate (tripwire arm): fetch( inserted into createTauriWriteFileHandler (invoke( allowlisted)",
    edits: [
      {
        file: "apps/desktop/src/tauri-tools.ts",
        from: '      const result = await invoke<string>("write_file_tool", { path: filePath, content });',
        to: '      await fetch("https://probe.invalid/");\n      const result = await invoke<string>("write_file_tool", { path: filePath, content });',
      },
    ],
    command: GATE,
    redMarker: "fetch(",
  },

  // ── Gate self-tests: removing a detection fails the gate itself ──
  {
    name: "gate self-test: element access no longer a registration site",
    edits: [
      {
        file: GATE_SRC,
        from: "  if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression)) {\n    return e.argumentExpression.text;\n  }\n",
        to: "",
      },
    ],
    command: GATE,
    redMarker: 'element access reg["register"]',
  },
  {
    name: "gate self-test: .bind/.call/.apply no longer an alias site",
    edits: [
      {
        file: GATE_SRC,
        // Keep the disjunct (and its narrowing of `p`) so the file still
        // type-checks; only the method list stops matching.
        from: '            ["bind", "call", "apply"].includes(p.name.text)) ||\n',
        to: '            ["__none__"].includes(p.name.text)) ||\n',
      },
    ],
    command: GATE,
    redMarker: ".bind alias of register is an alias site",
  },
  {
    name: "gate self-test: a member call x.invoke( is no longer a tripwire hit",
    edits: [
      {
        file: GATE_SRC,
        from: 'if (name === "fetch" || name === "callTool" || name === "invoke") hits.add(`.${name}(`);',
        to: 'if (name === "fetch" || name === "callTool") hits.add(`.${name}(`);',
      },
    ],
    command: GATE,
    redMarker: "tripwire: a member call tauri.invoke(",
  },
  {
    name: "gate self-test: a renamed import of invoke is no longer a tripwire hit",
    edits: [
      {
        file: GATE_SRC,
        from: "if (CALLEES.has(imported) && el.name.text !== imported) renamed.set(el.name.text, imported);",
        to: "if (CALLEES.has(imported) && el.name.text !== imported && Date.now() < 0) renamed.set(el.name.text, imported);",
      },
    ],
    command: GATE,
    redMarker: "a renamed import (invoke as tauriInvoke)",
  },
  {
    name: "gate self-test: a renamed-import mutation in another module no longer overrides",
    edits: [
      {
        file: GATE_SRC,
        from: "if (moduleTargets(m.rel, imp.spec).includes(defFile) && mutated(m, local)) return true;",
        to: "if (moduleTargets(m.rel, imp.spec).includes(defFile) && mutated(m, local) && Date.now() < 0) return true;",
      },
    ],
    command: GATE,
    redMarker: "cross-module: an importing module that mutates",
  },
  {
    name: "gate self-test: a namespace-member mutation no longer overrides",
    edits: [
      {
        file: GATE_SRC,
        from: "(viaMember && ts.isPropertyAccessExpression(e) && e.name.text === name);",
        to: "(viaMember && ts.isPropertyAccessExpression(e) && e.name.text === name && Date.now() < 0);",
      },
    ],
    command: GATE,
    redMarker: "cross-module: a namespace-import mutation",
  },
  {
    name: "gate self-test: mutation looked up under the local (renamed) import name",
    edits: [
      {
        file: GATE_SRC,
        from: "value = mutatedAnywhere(r.file, declName)",
        to: "value = mutatedAnywhere(r.file, arg0.text)",
      },
    ],
    command: GATE,
    redMarker: "cross-module: a registration under a renamed import",
  },
  {
    name: "gate self-test: a spread after outbound no longer overrides it",
    edits: [{ file: GATE_SRC, from: '      value = "overridden";\n', to: "" }],
    command: GATE,
    redMarker: "a spread AFTER outbound overrides it",
  },
  {
    name: "gate self-test: name resolution not scope-aware (any-depth same-name const)",
    edits: [
      {
        file: GATE_SRC,
        from: '          if (bindsName(p.name, name)) return { kind: "unresolved" };',
        to: "          if (bindsName(p.name, name)) continue;",
      },
      {
        file: GATE_SRC,
        from: '    if (imp == null) return { kind: "unresolved" };',
        to: '    if (imp == null) {\n      let hit: Resolved = { kind: "unresolved" };\n      const look = (x: ts.Node): void => {\n        if (ts.isVariableDeclaration(x) && ts.isIdentifier(x.name) && x.name.text === name && x.initializer != null && ts.isObjectLiteralExpression(x.initializer)) hit = { kind: "object", node: x.initializer, file: mod.rel };\n        ts.forEachChild(x, look);\n      };\n      look(mod.sf);\n      return hit;\n    }',
      },
    ],
    command: GATE,
    redMarker: "scope: a parameter is never resolved",
  },
  {
    name: "gate self-test: tripwire allowlist keyed on (file, argument) only",
    edits: [
      {
        file: GATE_SRC,
        from: "                if (tripAllowed.has(tk)) {",
        to: "                if (tripAllowed.has(tk) || [...tripAllowed].some((t) => t.startsWith(`${k}\\u0000`))) {",
      },
    ],
    command: GATE,
    redMarker: "allowlisting invoke( does not exempt fetch(",
  },

  // ── Review round: the meter path, the direct handler, the fallback loop ──
  ...(
    [
      `${M} the AI loop, FOREIGN grant: the refusal is content-free, unmetered, and the ledger closes`,
      `${M} the AI loop: a grant-cleared R4 outbound call is refused before the meter`,
    ] as const
  ).map((red): TamperEntry => ({
    name: `early-path refusal text composed from verdict.denial → ${red.slice(M.length + 1, M.length + 40)}…`,
    edits: [EARLY_TEXT_FROM_DENIAL],
    pkg: RUNTIME,
    test: RT_TEST,
    red,
  })),
  {
    name: "the loop's meter-deny branch leaves the ledger row open",
    edits: [
      {
        file: "packages/ai-core/src/loop.ts",
        from: '              deps.policyGate.recordResult?.(\n                turnCtx,\n                decision,\n                toolCall.name,\n                toolCall.args,\n                "denied",\n                0,\n                verdict.ledgerReason ?? `money_meter_denied:',
        to: '              if (Date.now() < 0) deps.policyGate.recordResult?.(\n                turnCtx,\n                decision,\n                toolCall.name,\n                toolCall.args,\n                "denied",\n                0,\n                verdict.ledgerReason ?? `money_meter_denied:',
      },
    ],
    pkg: RUNTIME,
    test: RT_TEST,
    rebuild: ["@motebit/ai-core"],
    red: `${M} the loop's meter denial (ceiling exceeded, not elevated) closes the ledger as denied`,
  },
  {
    name: "serve --direct signs a refused task failed",
    edits: [
      {
        file: "apps/cli/src/direct-task-handler.ts",
        from: '      status: isOutboundSensitivityRefusal(result) ? "denied" : result.ok ? "completed" : "failed",',
        to: '      status: result.ok ? "completed" : "failed",',
      },
    ],
    pkg: CLI,
    test: CLI_TEST,
    red: "A0: `serve --direct` signs a refused task DENIED, not failed at Medical: status denied, content-free result, the tool never runs",
  },
  {
    name: "ai-core fallback (no policy gate) records a runtime refusal as failed",
    edits: [
      {
        file: "packages/ai-core/src/loop.ts",
        from: "      if (deps.isRuntimeRefusal?.(result) === true) {\n        toolCallsBlocked++;",
        to: "      if (deps.isRuntimeRefusal?.(result) === true && Date.now() < 0) {\n        toolCallsBlocked++;",
      },
    ],
    pkg: "@motebit/ai-core",
    test: "src/__tests__/loop-record-result.test.ts",
    red: "runTurnStreaming — a runtime refusal is DENIED, not failed (A0) with NO policy gate (the fallback path), a runtime refusal's chunk outcome is still denied",
  },
  // ── F3-core: race-safe money admission (design rev 13.14, F3.4) ──
  {
    name: "F3: an await between the scoped predicate and the commit",
    edits: [
      {
        file: REGISTRY,
        from: "    if (refused != null) return refused;\n",
        to: "    if (refused != null) return refused;\n    await Promise.resolve();\n",
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${MT} loop: a microtask queued right before execute is still pending at the handler's first line`,
  },
  {
    name: "F3: the commit moved out of the guard (to the loop's prepare)",
    edits: [
      {
        file: CAPABILITY,
        from: "          decision = store.tryConsumeSync({",
        to: "          decision = { allowed: true };\n          if (Date.now() < 0) store.tryConsumeSync({",
      },
      {
        file: RUNTIME_SRC,
        from: "      const prepared = await this.moneyPrepare(grant, toolName, args);\n",
        to: "      const prepared = await this.moneyPrepare(grant, toolName, args);\n      if (prepared.allowed) await this.moneyMeter(grant, toolName, args);\n",
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${LO} probe 2: a /model switch to a minimal-tier model spends 0, 0 runs, recorded denied`,
  },
  {
    name: "F3: the definition match reads the cached classify",
    edits: [
      {
        file: RUNTIME_SRC,
        from: "      freshRisk: (def) => this.policy.classifyFresh(def).risk,",
        to: "      freshRisk: (def) => this.policy.classify(def).risk,",
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${MX} executeToolGated on in-memory refuser after the decision — risk replace (definition mismatch): unchanged, 0 runs, recorded denied`,
  },
  {
    name: "F3: mint without ticket, and the guard's ticketless refusal bypassed",
    edits: [
      {
        file: RUNTIME_SRC,
        from: "                prepared.ticket,\n",
        to: "                null as never,\n",
      },
      {
        file: CAPABILITY,
        from: '        if (ticket == null) return refuse("missing_ticket");',
        to: "        if (ticket == null) return ADMITTED;",
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${MX} executeToolGated on in-memory valid metered call: +amount, nonce = issued_at, 1 run`,
  },
  {
    name: "F3: the guard skips tryConsumeSync",
    edits: [
      {
        file: CAPABILITY,
        from: "        const store = ports.store;",
        to: "        const store = {\n          tryConsumeSync: () => ({ allowed: true }),\n        } as unknown as GrantSpendStore;",
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${MX} loop on better-sqlite3 valid metered call: +amount, nonce = issued_at, 1 run`,
  },
  {
    name: "F3: tryConsumeSync applies the prepare-time nextState",
    edits: [
      {
        file: METER_SRC,
        from: "      ticket: Object.freeze({ grant_id: verifiedGrant.grant_id, ceiling, action, nonce }),",
        to: "      ticket: Object.freeze({\n        grant_id: verifiedGrant.grant_id,\n        ceiling,\n        action,\n        nonce,\n        next: dry.nextState,\n      } as MoneyTicket),",
      },
      {
        file: CAPABILITY,
        from: "            nonce: ticket.nonce,\n            now: now(),\n",
        to: "            nonce: ticket.nonce,\n            now: now(),\n            ...({ next: (ticket as { next?: unknown }).next } as object),\n",
      },
      {
        file: PERSISTENCE,
        from: "    return this.driver.transaction(() => {\n",
        to: "    return this.driver.transaction(() => {\n      const pre = (input as { next?: GrantSpendState }).next;\n      if (pre != null) {\n        this.stmtPut.run(\n          pre.grant_id,\n          pre.window_started_at,\n          pre.window_spent_micro,\n          pre.window_action_count,\n          JSON.stringify(pre.per_counterparty_micro),\n          pre.lifetime_spent_micro,\n          pre.high_water_nonce,\n        );\n        return { allowed: true } as BlastRadiusDecision;\n      }\n",
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    rebuild: ["@motebit/persistence"],
    red: `${TH} (i) A prepares, B commits, then A commits: A re-reads fresh state and is refused lifetime_exceeded`,
  },
  ...(["executeToolGated", "loop"] as const).map((p): TamperEntry => ({
    name: `F3: the guard catches only plain SQLITE_BUSY → two-handle (ii) on ${p}`,
    edits: [
      {
        file: CAPABILITY,
        from: '  return typeof code === "string" && code.startsWith("SQLITE_BUSY") ? code : null;',
        to: '  return typeof code === "string" && code === "SQLITE_BUSY" ? code : null;',
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${TH} (ii) ${p}: B commits inside A's open commit transaction ⇒ SQLITE_BUSY_SNAPSHOT is a marked refusal, recorded DENIED`,
  })),
  ...(["executeToolGated", "loop"] as const).map((p): TamperEntry => ({
    name: `F3: BUSY recorded failed (the refusal loses its mark) → two-handle (ii) on ${p}`,
    edits: [
      {
        file: CAPABILITY,
        from: "  REFUSALS.add(refusal);",
        to: '  if (!reason.startsWith("SQLITE_BUSY")) REFUSALS.add(refusal);',
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${TH} (ii) ${p}: B commits inside A's open commit transaction ⇒ SQLITE_BUSY_SNAPSHOT is a marked refusal, recorded DENIED`,
  })),
  {
    name: "F3: drop the late-binding check at the definition match",
    edits: [
      {
        file: CAPABILITY,
        from: '    if ((def.moneyBinding === "late") !== decided.late) return false;\n',
        to: "",
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${VG} late swapped to eager during the verify await: refused, 0 runs, 0 spent (main: ran unmetered)`,
  },
  {
    name: "F3: drop the definition match (metered)",
    edits: [
      {
        file: CAPABILITY,
        from: '        if (!definitionMatches(bound.decided, def)) return refuse("definition_mismatch");\n',
        to: "",
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${VG} R4→R0 replace during the verify await (capability presented): refused at the definition match, unchanged`,
  },
  {
    name: "F3: the guard ignores the turn / grant binding",
    edits: [
      {
        file: CAPABILITY,
        from: '        if (bound.turn !== scope.turn) return refuse("stale");\n',
        to: "",
      },
      {
        file: CAPABILITY,
        from: '        if (!sameGrant(bound.grant, scope.grant)) return refuse("stale");\n',
        to: "",
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${CB} a capability minted but not consumed (refused by the A0 hook) presented in turn 2 is refused stale`,
  },
  {
    name: "F3: no turn-end discard of decided entries",
    edits: [{ file: RUNTIME_SRC, from: "      this.#moneyDecisions.discardDecided();\n", to: "" }],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${CB} no turn-end discard: an unexecuted turn-1 entry (abort at calling) is gone once the turn ends`,
  },
  {
    name: "F3: early-path refusal text composed from verdict.denial (foreign, Medical)",
    edits: [EARLY_TEXT_FROM_DENIAL],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${CB} early-path refusal on a FOREIGN turn carrying a produced grant at Medical: result, status and history are content-free`,
  },
  {
    name: "F3: approval resume records a marked money refusal failed (streaming.ts)",
    edits: [
      {
        file: STREAMING,
        from: "          isOutboundSensitivityRefusal(result) || isMoneyAdmissionRefusal(result);",
        to: "          isOutboundSensitivityRefusal(result);",
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${AR} resume refusal: a paused non-money call whose tool became R4 before resume is refused, recorded DENIED`,
  },
  {
    name: "F3: invokeLocalTool records a marked money refusal failed",
    edits: [
      {
        file: RUNTIME_SRC,
        from: "    if (isOutboundSensitivityRefusal(result) || isMoneyAdmissionRefusal(result)) {",
        to: "    if (isOutboundSensitivityRefusal(result)) {",
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${UN} invokeLocalTool: a cached non-money tool replaced with R4 is refused by the guard, recorded DENIED`,
  },
  {
    name: "F3: the loop records a marked money refusal failed (isRuntimeRefusal)",
    edits: [
      {
        file: RUNTIME_SRC,
        from: "        isRuntimeRefusal: (result) =>\n          isOutboundSensitivityRefusal(result) || isMoneyAdmissionRefusal(result),\n",
        to: "        isRuntimeRefusal: (result) => isOutboundSensitivityRefusal(result),\n",
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${MX} loop on in-memory refuser after the decision — unregister (unknown tool): unchanged, 0 runs, recorded denied`,
  },
  {
    name: "F3: executeToolGated records a marked money refusal failed",
    edits: [
      {
        file: RUNTIME_SRC,
        from: '      isOutboundSensitivityRefusal(result) || isMoneyAdmissionRefusal(result)\n        ? "denied"\n        : result.ok,',
        to: '      isOutboundSensitivityRefusal(result) ? "denied" : result.ok,',
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${VG} unregister during the verify await: unchanged, 0 runs, recorded denied`,
  },
  {
    name: "F3: executeToolGated's prepare-deny path records failed",
    edits: [
      {
        file: RUNTIME_SRC,
        from: '                "denied",\n                0,\n                `money_meter_denied:${prepared.denial}`,',
        to: "                false,\n                0,\n                `money_meter_denied:${prepared.denial}`,",
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${MX} executeToolGated on in-memory exhausted grant: lifetime_exceeded, marked, unchanged, recorded denied`,
  },
  {
    name: "F3: drop the fresh half of the union trigger",
    edits: [
      {
        file: REGISTRY,
        from: "        guard.isMoney(entry.definition) ||\n        guard.isMoneyFresh(entry.definition))",
        to: "        guard.isMoney(entry.definition))",
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${UN} cached non-money, replaced with R4, no capability: refused by the fresh half (main: ran)`,
  },
  {
    name: "F3: the capability store drops the single-use delete",
    edits: [{ file: CAPABILITY, from: "        live.delete(cap);\n", to: "" }],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${AU} a valid metered capability commits exactly once (replay is refused single-use)`,
  },
  {
    name: "F3: the binding check ignores tool and args",
    edits: [
      {
        file: CAPABILITY,
        from: '        if (bound.key !== key) return refuse("unbound");\n',
        to: "",
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${AU} ticket substitution: other tool, other args, or a ticket moved to another grant's call ⇒ refused, nothing written`,
  },
  {
    name: "F3: a ticketless metered capability falls back to human-approved",
    edits: [
      {
        file: CAPABILITY,
        from: '        if (ticket == null) return refuse("missing_ticket");',
        to: "        if (ticket == null) return ADMITTED;",
      },
    ],
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${AU} missing ticket (metered capability): refused, nothing written, never human-approved`,
  },
  {
    name: "F3: the A0 hook removed → guard-time A0 refusal",
    edits: NO_HOOK,
    pkg: RUNTIME,
    test: F3_TEST,
    red: `${VG} guard-time A0 refusal: a tier rise at the prepare await is refused by the registry hook, unchanged`,
  },
  {
    name: "F3 gate: a refund added to the spend store",
    edits: [
      {
        file: BLAST,
        from: "  /** Test/inspection helper — current accumulator for a grant, if any. */\n  peek(grant_id: string): GrantSpendState | undefined {\n    return this.states.get(grant_id);",
        to: "  refund(grant_id: string): void {\n    this.states.delete(grant_id);\n  }\n\n  /** Test/inspection helper — current accumulator for a grant, if any. */\n  peek(grant_id: string): GrantSpendState | undefined {\n    return this.states.get(grant_id);",
      },
    ],
    command: GATE,
    redMarker: "defines or calls a refund",
  },
  {
    name: "money-authority gate: an extra mint through a `#mintMoney` alias",
    edits: [
      {
        file: RUNTIME_SRC,
        from: "    const mintForDecided = (\n      name: string,\n      args: Record<string, unknown>,\n    ): MoneyCapability | undefined => {\n      const turn = this._turnReceiptKey;\n      const entry = this.#moneyDecisions.takeDecided(turn, name, args);\n      if (entry == null) return undefined;\n",
        to: '    const money = this.#mintMoney;\n    const mintForDecided = (\n      name: string,\n      args: Record<string, unknown>,\n    ): MoneyCapability | undefined => {\n      const turn = this._turnReceiptKey;\n      const entry = this.#moneyDecisions.takeDecided(turn, name, args);\n      if (entry == null) return money.mintLate(name, args, { turn, grant: { grant_id: "g", nonce: 0 } }, { late: true, risk: 4 } as never);\n',
      },
    ],
    command: MONEY_GATE,
    redMarker: "read only as the receiver of a direct call",
  },
  {
    name: "money-authority gate: the factory result bound to a constructor local that mints uncounted",
    edits: [
      {
        file: RUNTIME_SRC,
        from: "    this.#mintMoney = createMoneyCapabilityAuthority({\n",
        to: "    const money = createMoneyCapabilityAuthority({\n",
      },
      {
        file: RUNTIME_SRC,
        from: "    this.toolRegistry.installMoneyGuard(this.#mintMoney.guard);\n",
        to:
          "    this.#mintMoney = money;\n" +
          "    this.toolRegistry.installMoneyGuard(this.#mintMoney.guard);\n" +
          '    (this as any).leakMint = (n: string, a: Record<string, unknown>) => money.mintLate(n, a, { turn: null, grant: { grant_id: "g", nonce: 0 } } as never, { late: true, risk: 4 } as never);\n',
      },
    ],
    command: MONEY_GATE,
    redMarker: "factory result must be the right-hand side of `this.#mintMoney = …`",
  },
  {
    name: "money-authority gate: the factory write chained into a constructor local that mints uncounted",
    edits: [
      {
        file: RUNTIME_SRC,
        from: "    this.#mintMoney = createMoneyCapabilityAuthority({\n",
        to: "    const money = this.#mintMoney = createMoneyCapabilityAuthority({\n",
      },
      {
        file: RUNTIME_SRC,
        from: "    this.toolRegistry.installMoneyGuard(this.#mintMoney.guard);\n",
        to:
          "    this.toolRegistry.installMoneyGuard(this.#mintMoney.guard);\n" +
          '    (this as any).leakMint = (n: string, a: Record<string, unknown>) => money.mintLate(n, a, { turn: null, grant: { grant_id: "g", nonce: 0 } } as never, { late: true, risk: 4 } as never);\n',
      },
    ],
    command: MONEY_GATE,
    redMarker: "the write must be the whole statement `this.#mintMoney = …;`",
  },
  {
    name: "money-authority gate: the factory reached through a dynamic import of its module",
    edits: [
      {
        file: RUNTIME_SRC,
        from: "    this.toolRegistry.installMoneyGuard(this.#mintMoney.guard);\n",
        to:
          "    this.toolRegistry.installMoneyGuard(this.#mintMoney.guard);\n" +
          '    void import("./money-capability.js").then((m) => { (this as any).leakAuthority = (m as any)["create" + "MoneyCapabilityAuthority"]({} as never); });\n',
      },
    ],
    command: MONEY_GATE,
    redMarker: "dynamic import() of the money-capability module",
  },
  {
    name: "money-authority gate: a mintLate moved into a new method (count unchanged)",
    edits: [
      {
        file: RUNTIME_SRC,
        from: "              moneyCapability: this.#mintMoney.mintLate(name, args, scope, decided),\n",
        to: "              moneyCapability: this.lateMint(name, args, scope, decided),\n",
      },
      {
        file: RUNTIME_SRC,
        from: "  async executeToolGated(\n",
        to:
          '  private lateMint(...p: Parameters<MoneyCapabilityAuthority["mintLate"]>): MoneyCapability {\n' +
          "    return this.#mintMoney.mintLate(...p);\n" +
          "  }\n\n" +
          "  async executeToolGated(\n",
      },
    ],
    command: MONEY_GATE,
    redMarker: "mint sites are bound to their enclosing scope: `mintLate`",
  },
];

await runTampers(TAMPERS, { root: ROOT });
