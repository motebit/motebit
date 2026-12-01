/**
 * Sensitivity-routing drift gate (invariant #65).
 *
 * Privacy doctrine, CLAUDE.md:
 *   "Medical/financial/secret never reach external AI."
 *
 * Pre-existing reality (audited 2026-04-30): the doctrine was claimed
 * but partially enforced. Memory retrieval filtered context-injection
 * via `CONTEXT_SAFE_SENSITIVITY` (works), but provider-mode routing
 * had zero sensitivity references in `provider-resolver.ts`, the
 * runtime's `session_sensitivity` field was hardcoded `"none"`, and no
 * AI-call site checked the user-tier-vs-provider-tier mismatch before
 * invoking `runTurn` / `runTurnStreaming`. A surface that elevated
 * session sensitivity to `medical` would still happily ship the bytes
 * to Anthropic / OpenAI / Google via BYOK.
 *
 * The fix shape (this gate's invariant): every runtime method that
 * invokes the AI provider — via the turn-level orchestrators
 * (`runTurn`, `runTurnStreaming`) OR a direct `provider.generate*`
 * call (housekeeping completions: title generation, summarization,
 * classification) — MUST call `assertSensitivityPermitsAiCall()`
 * somewhere earlier in the same method body. The assertion is the
 * canonical sensitivity-vs-provider gate; it throws
 * `SovereignTierRequiredError` before any provider call when session
 * is medical/financial/secret AND provider is not sovereign.
 *
 * ── Rule ─────────────────────────────────────────────────────────────
 *
 * Scan `packages/runtime/src/motebit-runtime.ts`. For every method
 * containing a call to `runTurn(`, `runTurnStreaming(`, or a direct
 * `.generate(` / `.generateStream(` invocation on a provider
 * reference, the method body MUST also contain a call to
 * `this.assertSensitivityPermitsAiCall()` appearing BEFORE the AI
 * invocation. Methods on `DIRECT_PROVIDER_CALL_ALLOWLIST` are exempt
 * from the direct-call check (consolidation carve-out — see below).
 *
 * ── Why this file only ───────────────────────────────────────────────
 *
 * The runtime is the single orchestrator for user-facing AI calls
 * (per `check-app-primitives` — apps don't reach past the SDK to
 * ai-core directly). Every external-AI call from a motebit surface
 * routes through the runtime. So the runtime file is the boundary
 * where the gate has to fire; gating ai-core directly would either
 * duplicate the check (and surface false positives in test fixtures)
 * or break the runtime's role as the policy gate.
 *
 * Consolidation calls (`provider.generate(...)` for memory
 * consolidation) are intentionally exempted via
 * `DIRECT_PROVIDER_CALL_ALLOWLIST`: high-sensitivity bytes never enter
 * the consolidation path, so there is nothing for this gate to clear.
 * Locking that invariant is the consolidation cycle's job, not this
 * gate's: `runtime/consolidation-cycle.ts:gatherPhase` filters episodic
 * candidates at or above `Medical` out of LLM clustering/summarization
 * whenever the provider is non-sovereign (`deps.providerIsSovereign()`
 * false → BYOK / relay). Sovereign (on-device) providers consolidate
 * every tier — no egress, nothing to protect. The carve-out also covers
 * `consolidatePhase`, which only ever sees the already-filtered cluster
 * set (cross-file from this scan); since the conflict-resolution repair
 * it additionally routes summaries through `consolidateAndForm`, whose
 * classify call sends NEIGHBOR content to the provider — a second
 * egress surface the phase caps with the `sensitivityCeiling` option
 * (≤ Personal on non-sovereign providers), so neighbors honor the same
 * floor the cluster members do.
 *
 * ── Relationship to the `SensitivityCleared<T>` brand ──────────────
 *
 * This gate handles **in-file direct provider calls** within
 * `motebit-runtime.ts` (`generateCompletion`, `wireLoopDeps`'s
 * consolidation provider). It complements — does not replace — the
 * `SensitivityCleared<T>` phantom-type brand promoted in
 * `@motebit/protocol`, which structurally enforces the **cross-
 * package indirect direct-call family**:
 *
 *   - `summarizeConversation` in `@motebit/ai-core` — caller
 *     `ConversationManager` projects cleared provider from
 *     `assertSensitivityPermitsAiCall("summarizeConversation")`.
 *   - `reflect` in `@motebit/ai-core` — caller `performReflection`
 *     in `@motebit/reflection` receives cleared provider from the
 *     runtime's `assertSensitivityPermitsAiCall("runReflection")`.
 *   - `decomposePlan` / `reflectOnPlan` in `@motebit/planner` —
 *     `PlanEngine` projects cleared provider from cleared deps that
 *     `PlanExecutionManager` produced via
 *     `assertSensitivityPermitsAiCall("executePlanStep")`.
 *
 * Each branded parameter makes any path that bypasses the gate a
 * compile error. The static check this file performs is what's
 * left after the brand absorbs the cross-package family: in-file
 * regression coverage for direct `provider.generate(...)` calls
 * inside the runtime's own method bodies, where TS can't enforce
 * "this method call requires the receiver to be branded."
 *
 * Exit 1 on violation. Runs in CI via `pnpm check`.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { checkToolOutbound } from "./check-tool-outbound.js";

/**
 * Every class method of `MotebitRuntime` by name (any modifier, any
 * parameter shape) — the AST, so a `{` in a parameter type cannot cut a body
 * short the way the line heuristic in `sliceMethods` can.
 */
function methodSlicesAst(src: string): MethodSlice[] {
  const sf = ts.createSourceFile("motebit-runtime.ts", src, ts.ScriptTarget.Latest, true);
  const out: MethodSlice[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isMethodDeclaration(n) && n.body != null && ts.isIdentifier(n.name)) {
      out.push({
        name: n.name.text,
        startLine: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
        endLine: sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1,
        body: n.body.getText(sf),
      });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

const TARGET = resolve(ROOT, "packages/runtime/src/motebit-runtime.ts");
const AI_CALL_PATTERNS = [/\brunTurn\s*\(/g, /\brunTurnStreaming\s*\(/g];
/**
 * Direct provider-call pattern. Matches `provider.generate(`,
 * `p.generate(`, `provider.generateStream(`, etc. — any method call on
 * an `IntelligenceProvider` reference that crosses the network boundary
 * outside the `runTurn` / `runTurnStreaming` orchestrators. Housekeeping
 * paths (title generation, summarization, classification) call these
 * directly, and the previous gate scoped only to `runTurn(*` missed them.
 *
 * Scoped to `.generate(` / `.generateStream(` because those are the
 * `IntelligenceProvider` interface's only network methods; nothing else
 * in the codebase shares the name.
 */
const DIRECT_PROVIDER_CALL_PATTERN = /\.(?:generate|generateStream)\s*\(/g;
const GATE_PATTERN = /\bthis\.assertSensitivityPermitsAiCall\s*\(/g;

/**
 * Methods exempt from the direct-provider-call check. The consolidation
 * provider built inside `wireLoopDeps` only ever sees memory bodies the
 * consolidation cycle has already filtered: `consolidation-cycle.ts`
 * gatherPhase drops ≥`Medical` episodics before clustering whenever the
 * provider is non-sovereign, so high-sensitivity bytes never enter that
 * path. Enforcing that invariant is the cycle's job, not this gate's.
 *
 * Adding an entry is a privacy-load-bearing decision: name the
 * justification in the comment so future readers can audit.
 */
const DIRECT_PROVIDER_CALL_ALLOWLIST: ReadonlySet<string> = new Set([
  // Constructs `consolidationProvider`; the inner `provider.generate`
  // call only sees the sensitivity-filtered cluster set produced by
  // `consolidation-cycle.ts:gatherPhase` (≥Medical dropped on non-sovereign).
  "wireLoopDeps",
]);

interface MethodSlice {
  /** 1-indexed line where the method body starts (the line with the opening `{`). */
  startLine: number;
  /** 1-indexed line where the method body ends (the line with the closing `}`). */
  endLine: number;
  /** Source text of the method body (between the braces, trimmed). */
  body: string;
  /** Heuristic name extracted from the declaration line — for diagnostics. */
  name: string;
}

/**
 * Slice the file into method bodies. Heuristic: a method declaration
 * starts at indent depth 2 (`  async name(...)` or `  async *name(...)`)
 * and ends at the matching closing brace at the same indent. Brace
 * counting handles nested blocks.
 *
 * Skips type-import-only patterns and comments. The runtime file
 * follows a consistent class-method idiom so the heuristic is robust.
 */
function sliceMethods(src: string): MethodSlice[] {
  const lines = src.split("\n");
  const slices: MethodSlice[] = [];
  const declRe = /^ {2}(?:async\s+)?\*?[a-zA-Z_$][\w$]*\s*[(<]/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!declRe.test(line)) continue;
    // Find the opening brace — could be on this line or a continuation line.
    let braceLineIdx = i;
    while (braceLineIdx < lines.length && !lines[braceLineIdx]!.includes("{")) {
      braceLineIdx++;
    }
    if (braceLineIdx >= lines.length) continue;
    let depth = 0;
    let started = false;
    let endIdx = braceLineIdx;
    for (let j = braceLineIdx; j < lines.length; j++) {
      const lineJ = lines[j]!;
      for (const ch of lineJ) {
        if (ch === "{") {
          depth++;
          started = true;
        } else if (ch === "}") {
          depth--;
          if (started && depth === 0) {
            endIdx = j;
            break;
          }
        }
      }
      if (started && depth === 0) {
        endIdx = j;
        break;
      }
    }
    const body = lines.slice(braceLineIdx, endIdx + 1).join("\n");
    const nameMatch = line.match(/^ {2}(?:async\s+)?\*?([a-zA-Z_$][\w$]*)/);
    slices.push({
      startLine: i + 1,
      endLine: endIdx + 1,
      body,
      name: nameMatch?.[1] ?? "<unknown>",
    });
    i = endIdx;
  }
  return slices;
}

/**
 * Check a single method body for the gate invariant. Returns null if
 * the method doesn't invoke an AI call (gate is irrelevant) or the
 * gate fires before every AI invocation. Returns a violation otherwise.
 */
function checkMethod(slice: MethodSlice): string | null {
  // Strip block + line comments so commented-out call sites don't
  // false-flag.
  const stripped = slice.body.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

  // Find the earliest AI call site (line offset within the body).
  let firstAiCallOffset = Infinity;
  for (const pat of AI_CALL_PATTERNS) {
    pat.lastIndex = 0;
    const m = pat.exec(stripped);
    if (m && m.index < firstAiCallOffset) firstAiCallOffset = m.index;
  }

  // Direct-provider-call sites — same gate semantics as turn-level
  // calls, applied to `provider.generate*` invocations that bypass
  // `runTurn` / `runTurnStreaming` (housekeeping completions). Methods
  // on the consolidation allowlist are exempt by carve-out.
  if (!DIRECT_PROVIDER_CALL_ALLOWLIST.has(slice.name)) {
    DIRECT_PROVIDER_CALL_PATTERN.lastIndex = 0;
    const m = DIRECT_PROVIDER_CALL_PATTERN.exec(stripped);
    if (m && m.index < firstAiCallOffset) firstAiCallOffset = m.index;
  }

  if (firstAiCallOffset === Infinity) return null; // no AI call — gate not applicable

  GATE_PATTERN.lastIndex = 0;
  const gateMatch = GATE_PATTERN.exec(stripped);
  if (!gateMatch || gateMatch.index > firstAiCallOffset) {
    return `${slice.name} (lines ${slice.startLine}–${slice.endLine}) invokes the AI provider (runTurn / runTurnStreaming / provider.generate) without first calling \`this.assertSensitivityPermitsAiCall()\``;
  }
  return null;
}

/**
 * Surface-affordance registry. Each entry names a user-facing surface
 * that hosts a chat/slash-dispatch and therefore MUST expose a
 * `/sensitivity` affordance — without it, the runtime gate is
 * unreachable from any user action on that surface and the doctrine
 * claim "users can mark a session medical/financial/secret" is dead
 * letter for that surface.
 *
 * `apps/spatial` is intentionally excluded: per `apps/spatial/CLAUDE.md`
 * the surface is embodiment-only with no panels and no slash dispatch.
 * If spatial ever grows a chat surface, it joins this list — the
 * exclusion is structural, not policy.
 */
interface SurfaceAffordance {
  surface: string;
  /** Path (relative to repo root) of the file that hosts slash dispatch. */
  path: string;
}

const SURFACE_AFFORDANCES: ReadonlyArray<SurfaceAffordance> = [
  { surface: "cli", path: "apps/cli/src/slash-commands.ts" },
  { surface: "desktop", path: "apps/desktop/src/ui/chat.ts" },
  { surface: "mobile", path: "apps/mobile/src/slash-commands.ts" },
  { surface: "web", path: "apps/web/src/ui/slash-commands.ts" },
];

/**
 * Affordance check — every registered surface must wire `/sensitivity`
 * to the runtime API. Two signals required: the literal string
 * `"sensitivity"` must appear (the dispatch case) AND at least one of
 * `setSessionSensitivity` / `getSessionSensitivity` must appear (proves
 * the handler routes through the canonical runtime setter rather than
 * forking its own state). Both signals together are what makes the
 * affordance load-bearing — a `case "sensitivity"` that doesn't call
 * the runtime API is decorative.
 */
function checkSurfaceAffordances(): string[] {
  const violations: string[] = [];
  for (const entry of SURFACE_AFFORDANCES) {
    const abs = resolve(ROOT, entry.path);
    if (!existsSync(abs)) {
      violations.push(`${entry.surface}: dispatch file missing at ${entry.path}`);
      continue;
    }
    const src = readFileSync(abs, "utf-8");
    if (!/\bsensitivity\b/.test(src)) {
      violations.push(
        `${entry.surface} (${entry.path}): no \`sensitivity\` handler — users have no way to elevate session_sensitivity, so the runtime gate is unreachable from this surface`,
      );
      continue;
    }
    if (!/\bsetSessionSensitivity\b/.test(src)) {
      violations.push(
        `${entry.surface} (${entry.path}): \`sensitivity\` handler present but doesn't call \`setSessionSensitivity\` — display-only is not enough; users must be able to ELEVATE through the canonical runtime setter, otherwise the affordance is decorative`,
      );
    }
  }
  return violations;
}

const stripComments = (s: string): string =>
  s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");

const REGISTRY = resolve(ROOT, "packages/runtime/src/simple-tool-registry.ts");
const OUTBOUND_RULE = resolve(ROOT, "packages/runtime/src/outbound-sensitivity.ts");

/**
 * Tool-call-boundary check (outbound-sensitivity containment, A0). The
 * outbound-while-elevated refusal is a REGISTRY HOOK, not a loop wrapper —
 * a wrapper on `loopDeps.tools` alone left `invokeLocalTool`,
 * `executeToolGated`, the approval resume, the attached surface and every
 * serve path calling the raw registry. Asserted:
 *
 *   1. the runtime installs the hook (`installSensitivityGuard`) BEFORE the
 *      money guard (`installMoneyGuard`);
 *   2. the registry's `execute` evaluates the hook BEFORE the money guard's
 *      consume, so a refused money call spends no capability;
 *   3. the predicate carries NO provider term — neither the runtime's
 *      `outboundToolRefusal` nor the rule `outboundRefusedAt` mentions
 *      `providerIsSovereign` / `_providerMode` (the model's location and the
 *      tool's destination are independent boundaries);
 *   4. `executeToolGated` evaluates it BEFORE `moneyMeter`, and the loop's
 *      meter (`meterForLoop`) refuses a refused tool before metering;
 *   5. `registerOwnerConnectedTool` forces `outbound: true`.
 */
/**
 * What is installed, not only that something is (AST). Exactly one
 * `installSensitivityGuard(...)` call in the file, made on
 * `this.toolRegistry` inside `MotebitRuntime`'s constructor, BEFORE
 * `installMoneyGuard(...)`, and its argument is the real guard: either
 * `(def, call) => this.outboundToolRefusal(def, call)` (both parameters
 * forwarded, in order, expression body) or
 * `this.outboundToolRefusal.bind(this)`. A stub (`() => null`), a guard that
 * drops the call context (and with it the principal), or any other function
 * fails.
 */
function checkGuardInstall(src: string): string[] {
  const v: string[] = [];
  const sf = ts.createSourceFile("motebit-runtime.ts", src, ts.ScriptTarget.Latest, true);
  const calls = (method: string): ts.CallExpression[] => {
    const out: ts.CallExpression[] = [];
    const visit = (n: ts.Node): void => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        n.expression.name.text === method
      ) {
        out.push(n);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    return out;
  };
  const hooks = calls("installSensitivityGuard");
  const money = calls("installMoneyGuard");
  if (hooks.length === 0) {
    v.push(
      "MotebitRuntime never calls `this.toolRegistry.installSensitivityGuard(...)` — the outbound-while-elevated refusal is not installed on the registry, so every non-loop path runs outbound tools at Medical+. Install it in the constructor, before `installMoneyGuard`.",
    );
    return v;
  }
  if (hooks.length > 1) {
    v.push(
      `MotebitRuntime calls \`installSensitivityGuard\` ${hooks.length} times — install the outbound-sensitivity hook exactly once, in the constructor.`,
    );
    return v;
  }
  const hook = hooks[0]!;
  const line = sf.getLineAndCharacterOfPosition(hook.getStart(sf)).line + 1;
  let ctor: ts.Node | undefined = hook.parent;
  while (ctor != null && !ts.isConstructorDeclaration(ctor)) ctor = ctor.parent;
  const cls = ctor?.parent;
  if (
    ctor == null ||
    cls == null ||
    !ts.isClassDeclaration(cls) ||
    cls.name?.text !== "MotebitRuntime" ||
    (hook.expression as ts.PropertyAccessExpression).expression.getText(sf) !== "this.toolRegistry"
  ) {
    v.push(
      `\`installSensitivityGuard\` (line ${line}) must be called on \`this.toolRegistry\` inside MotebitRuntime's constructor.`,
    );
  }
  if (money.length > 0 && hook.getStart(sf) > money[0]!.getStart(sf)) {
    v.push(
      "`installSensitivityGuard` is installed AFTER `installMoneyGuard` in packages/runtime/src/motebit-runtime.ts — install the sensitivity hook first.",
    );
  }
  const isRefusal = (e: ts.Expression): boolean =>
    ts.isPropertyAccessExpression(e) &&
    e.name.text === "outboundToolRefusal" &&
    e.expression.kind === ts.SyntaxKind.ThisKeyword;
  const arg = hook.arguments.length === 1 ? hook.arguments[0]! : null;
  let real = false;
  if (arg != null && ts.isArrowFunction(arg) && !ts.isBlock(arg.body)) {
    const params = arg.parameters.map((p) => (ts.isIdentifier(p.name) ? p.name.text : null));
    const body = arg.body;
    real =
      params.length === 2 &&
      params.every((p) => p != null) &&
      ts.isCallExpression(body) &&
      isRefusal(body.expression) &&
      body.arguments.length === 2 &&
      body.arguments.every((a, i) => ts.isIdentifier(a) && a.text === params[i]);
  } else if (
    arg != null &&
    ts.isCallExpression(arg) &&
    ts.isPropertyAccessExpression(arg.expression) &&
    arg.expression.name.text === "bind" &&
    isRefusal(arg.expression.expression) &&
    arg.arguments.length === 1 &&
    arg.arguments[0]!.kind === ts.SyntaxKind.ThisKeyword
  ) {
    real = true;
  }
  if (!real) {
    v.push(
      `\`installSensitivityGuard\` (line ${line}) installs \`${arg?.getText(sf) ?? "(no argument)"}\`, not the outbound refusal — the argument must be \`(def, call) => this.outboundToolRefusal(def, call)\` (both parameters forwarded; the call carries the principal) or \`this.outboundToolRefusal.bind(this)\`.`,
    );
  }
  return v;
}

/** Synthetic sources `checkGuardInstall` must pass or fail (run before the repo check). */
const GUARD_INSTALL_SELF_TESTS: ReadonlyArray<{ name: string; install: string; pass: boolean }> = [
  {
    name: "the real guard (arrow forwarding def and call) passes",
    install: "(def, call) => this.outboundToolRefusal(def, call)",
    pass: true,
  },
  { name: "the bound method passes", install: "this.outboundToolRefusal.bind(this)", pass: true },
  { name: "a stub () => null fails", install: "() => null", pass: false },
  {
    name: "a guard that drops the call context fails",
    install: "(def) => this.outboundToolRefusal(def, undefined)",
    pass: false,
  },
  {
    name: "another method with the same shape fails",
    install: "(def, call) => this.somethingElse(def, call)",
    pass: false,
  },
  {
    name: "a block-bodied guard that returns null fails",
    install: "(def, call) => { void this.outboundToolRefusal(def, call); return null; }",
    pass: false,
  },
];

function runGuardInstallSelfTests(): string[] {
  const failed: string[] = [];
  for (const t of GUARD_INSTALL_SELF_TESTS) {
    const src = `class MotebitRuntime {\n  constructor() {\n    this.toolRegistry.installSensitivityGuard(${t.install});\n    this.toolRegistry.installMoneyGuard(money.guard);\n  }\n}\n`;
    const ok = checkGuardInstall(src).length === 0;
    if (ok !== t.pass) failed.push(t.name);
  }
  return failed;
}

function checkOutboundHook(src: string, slices: MethodSlice[]): string[] {
  const v: string[] = [];
  const selfFailed = runGuardInstallSelfTests();
  if (selfFailed.length > 0) {
    v.push(
      `check-sensitivity-routing: ${selfFailed.length} guard-install self-test(s) failed — the gate no longer tells the real guard from a stub: ${selfFailed.join("; ")}. Restore the detection in \`checkGuardInstall\`.`,
    );
  }
  v.push(...checkGuardInstall(src));

  const reg = existsSync(REGISTRY) ? stripComments(readFileSync(REGISTRY, "utf-8")) : "";
  const execAt = reg.indexOf("async execute(");
  const execBody = execAt === -1 ? "" : reg.slice(execAt);
  const sensAt = execBody.indexOf("#sensitivityGuard");
  // The admission consume — the one with the registered entry's definition
  // (F3-core). The only other consume is the unknown-tool branch's, which
  // has no entry and no handler to reach (`undefined` definition).
  const consumeAt = execBody.indexOf(".consume(capability, name, args, entry.definition)");
  const otherConsumes = (execBody.match(/\.consume\(/g) ?? []).length;
  const unknownConsume = /\.consume\(capability, name, args, undefined\)/.test(execBody);
  if (
    sensAt === -1 ||
    consumeAt === -1 ||
    sensAt > consumeAt ||
    otherConsumes !== (unknownConsume ? 2 : 1)
  ) {
    v.push(
      "packages/runtime/src/simple-tool-registry.ts `execute` must evaluate `#sensitivityGuard` BEFORE the money guard's `consume(capability, name, args, entry.definition)` — a refused outbound money call must consume no capability (the only other consume is the unknown-tool branch's, with an `undefined` definition).",
    );
  }

  const providerTerm = /providerIsSovereign|_providerMode|getProviderMode/;
  const refusal = slices.find((s) => s.name === "outboundToolRefusal");
  if (!refusal) {
    v.push(
      "MotebitRuntime is missing `outboundToolRefusal` — the hook the registry runs and `executeToolGated` checks.",
    );
  } else {
    const b = stripComments(refusal.body);
    if (!/outboundRefusedAt\s*\(/.test(b)) {
      v.push(
        `outboundToolRefusal (lines ${refusal.startLine}–${refusal.endLine}) must decide through \`outboundRefusedAt\` (packages/runtime/src/outbound-sensitivity.ts).`,
      );
    }
    if (providerTerm.test(b)) {
      v.push(
        `outboundToolRefusal (lines ${refusal.startLine}–${refusal.endLine}) carries a provider term — the outbound refusal applies WHATEVER the provider. Remove the \`providerIsSovereign\` carve-out; it belongs only on the AI-call boundary.`,
      );
    }
  }
  const rule = existsSync(OUTBOUND_RULE) ? stripComments(readFileSync(OUTBOUND_RULE, "utf-8")) : "";
  const ruleAt = rule.indexOf("export function outboundRefusedAt");
  const ruleBody = ruleAt === -1 ? "" : rule.slice(ruleAt, rule.indexOf("\n}\n", ruleAt));
  if (ruleAt === -1 || /provider/i.test(ruleBody) || !/outbound\s*!==\s*false/.test(ruleBody)) {
    v.push(
      "packages/runtime/src/outbound-sensitivity.ts `outboundRefusedAt` must be exactly `effective ≥ Medical && def.outbound !== false` — no provider term, and an absent `outbound` counts as outbound.",
    );
  }

  const gated = slices.find((s) => s.name === "executeToolGated");
  if (gated) {
    const b = stripComments(gated.body);
    const r = b.indexOf("outboundToolRefusal(");
    const m = b.indexOf("moneyPrepare(");
    if (r === -1 || m === -1 || r > m || /moneyMeter\(/.test(b)) {
      v.push(
        `executeToolGated (lines ${gated.startLine}–${gated.endLine}) must call \`this.outboundToolRefusal(...)\` BEFORE \`this.moneyPrepare(...)\`, and never the committing \`this.moneyMeter(...)\` — a refused R4 outbound tool must spend no ceiling and no nonce, and a registry path commits only in the money guard (F3-core I1).`,
      );
    }
  }
  const meter = slices.find((s) => s.name === "meterForLoop");
  if (meter) {
    const b = stripComments(meter.body);
    const r = b.indexOf("outboundToolRefusal(");
    const m = b.indexOf("this.moneyPrepare(");
    if (
      r === -1 ||
      m === -1 ||
      r > m ||
      /moneyMeter\(/.test(b) ||
      /allowed:\s*true/.test(b.slice(0, m))
    ) {
      v.push(
        `meterForLoop (lines ${meter.startLine}–${meter.endLine}) must refuse an outbound-refused tool with the hook's principal-correct refusal (\`this.outboundToolRefusal(...)\`) BEFORE \`this.moneyPrepare(...)\`, never answer \`allowed: true\` before preparing, and never call the committing \`this.moneyMeter(...)\` (F3-core).`,
      );
    }
  }
  const owner = slices.find((s) => s.name === "registerOwnerConnectedTool");
  if (!owner || !/outbound:\s*true/.test(stripComments(owner.body))) {
    v.push(
      "registerOwnerConnectedTool must force `outbound: true` on every owner-connected / external (MCP) tool, whatever the definition carries.",
    );
  }
  v.push(...checkMoneyAdmission(slices));
  return v;
}

/** Files the money admission lives in (F3-core). */
const MONEY_CAPABILITY = resolve(ROOT, "packages/runtime/src/money-capability.ts");
const MONEY_METER = resolve(ROOT, "packages/runtime/src/money-meter.ts");
const SPEND_STORES: readonly string[] = [
  "packages/policy/src/grant-blast-radius.ts",
  "packages/persistence/src/index.ts",
  "packages/runtime/src/money-capability.ts",
  "packages/runtime/src/money-meter.ts",
];

/** Non-test .ts sources under packages/apps/services `src`. */
function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === "node_modules" || e.name === "dist" || e.name === "__tests__") continue;
      const p = resolve(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (
        /\.tsx?$/.test(e.name) &&
        !/\.(test|spec)\.tsx?$/.test(e.name) &&
        !e.name.endsWith(".d.ts")
      )
        out.push(p);
    }
  };
  for (const top of ["packages", "apps", "services"]) {
    let pkgs: string[] = [];
    try {
      pkgs = readdirSync(resolve(ROOT, top));
    } catch {
      continue;
    }
    for (const pkg of pkgs) walk(resolve(ROOT, top, pkg, "src"));
  }
  return out;
}

/**
 * Race-safe money admission (outbound-sensitivity containment rev 13.14,
 * F3-core). On registry paths the grant's ceiling and nonce are committed
 * ONLY by `tryConsumeSync` inside the money guard's `consume`, the last step
 * before the handler (I1); the dispatch-chain refusers run before it in one
 * synchronous run (I2: unknown tool → the A0 hook → the guard); the guard's
 * trigger is the fail-closed union; every grant-decided eager mint carries a
 * ticket, every late mint is bound late, only the approval resume mints
 * human-approved (I3a, in check-money-authority); the A0 hook stays installed
 * before the guard (I4, above). The async `tryConsume` is called only by the
 * late seam's `createMoneyMeter`, and no refund exists.
 */
function checkMoneyAdmission(slices: MethodSlice[]): string[] {
  const v: string[] = [];
  const reg = existsSync(REGISTRY) ? stripComments(readFileSync(REGISTRY, "utf-8")) : "";
  const exec = reg.slice(Math.max(0, reg.indexOf("async execute(")));
  const unknownAt = exec.indexOf("Unknown tool");
  const sensAt = exec.indexOf("#sensitivityGuard");
  const consumeAt = exec.indexOf(".consume(capability, name, args, entry.definition)");
  // The handler CALL: `result = await (entry.handler …)(args, call)` — the
  // await there is the handler's own, after the commit.
  const handlerAt = exec.indexOf("result = await (entry.handler as CallAwareToolHandler)");
  if (!(unknownAt !== -1 && unknownAt < sensAt && sensAt < consumeAt && consumeAt < handlerAt)) {
    v.push(
      "packages/runtime/src/simple-tool-registry.ts `execute`: the dispatch chain must run in ONE order — unknown tool, the A0 hook (`#sensitivityGuard`), the money guard's `consume(capability, name, args, entry.definition)`, then the handler (F3-core I2).",
    );
  } else if (/\bawait\b|\byield\b/.test(exec.slice(unknownAt, handlerAt))) {
    v.push(
      "packages/runtime/src/simple-tool-registry.ts `execute`: no `await`/`yield` may sit between the first dispatch refuser and the handler call — the commit and the handler share one synchronous run (F3-core I1).",
    );
  }
  if (
    !/capability != null\s*\|\|\s*guard\.isMoney\(entry\.definition\)\s*\|\|\s*guard\.isMoneyFresh\(entry\.definition\)/.test(
      exec,
    )
  ) {
    v.push(
      "packages/runtime/src/simple-tool-registry.ts `execute`: the money guard's trigger must be the fail-closed union — `capability != null || guard.isMoney(entry.definition) || guard.isMoneyFresh(entry.definition)` (a capability presented, the cached classification, OR the current definition read uncached).",
    );
  }
  const cap = existsSync(MONEY_CAPABILITY)
    ? stripComments(readFileSync(MONEY_CAPABILITY, "utf-8"))
    : "";
  const consumeBody = cap.slice(Math.max(0, cap.indexOf("consume(cap, name, args, def)")));
  if (
    !/store\.tryConsumeSync\(/.test(consumeBody) ||
    /\bawait\b/.test(consumeBody.slice(0, consumeBody.indexOf("// ─── The loop")))
  ) {
    v.push(
      "packages/runtime/src/money-capability.ts: the guard's `consume` must commit a metered capability with `store.tryConsumeSync(...)`, synchronously (no `await`) — F3-core I1/I3.",
    );
  }
  if (!/code\.startsWith\("SQLITE_BUSY"\)/.test(cap)) {
    v.push(
      'packages/runtime/src/money-capability.ts: the guard must refuse the WHOLE `SQLITE_BUSY*` family (`code.startsWith("SQLITE_BUSY")`, `SQLITE_BUSY_SNAPSHOT` included) as a marked refusal — never an unmarked error.',
    );
  }
  // I1 + the seam boundary: who calls the store's commits.
  for (const file of sourceFiles()) {
    const rel = file.slice(ROOT.length + 1);
    const text = stripComments(readFileSync(file, "utf-8"));
    if (/\.tryConsumeSync\(/.test(text) && rel !== "packages/runtime/src/money-capability.ts") {
      v.push(
        `${rel}: calls \`tryConsumeSync(...)\` — on registry paths the ceiling and nonce are committed ONLY by the money guard's \`consume\` (packages/runtime/src/money-capability.ts), as the last step before the handler (F3-core I1).`,
      );
    }
    if (/\.tryConsume\(/.test(text)) {
      const meterSrc = rel === "packages/runtime/src/money-meter.ts" ? text : "";
      const start = meterSrc.indexOf("export function createMoneyMeter(");
      const end = meterSrc.indexOf("\n}\n", start);
      const inside = start !== -1 && end !== -1 ? meterSrc.slice(start, end) : "";
      const outside = meterSrc === "" ? text : meterSrc.slice(0, start) + meterSrc.slice(end);
      if (/\.tryConsume\(/.test(outside) || (meterSrc !== "" && !/\.tryConsume\(/.test(inside))) {
        v.push(
          `${rel}: calls the async \`GrantSpendStore.tryConsume(...)\` outside \`createMoneyMeter\` — the committing meter is the late seam's and \`executeGrantedDelegation\`'s only; a registry path prepares (\`createMoneyPrepare\`) and the guard commits.`,
        );
      }
    }
  }
  // No refund: committed authority is never restored.
  for (const rel of SPEND_STORES) {
    const file = resolve(ROOT, rel);
    if (!existsSync(file)) continue;
    const text = stripComments(readFileSync(file, "utf-8"));
    if (
      /\brefund\w*\s*[(:=]|\b(?:unconsume|restoreSpend|releaseCeiling|creditBack)\b/i.test(text)
    ) {
      v.push(
        `${rel}: defines or calls a refund — committed money authority is never restored (an admitted call interrupted after the commit stays consumed; a refusal BEFORE the commit spends nothing). Remove it.`,
      );
    }
  }
  const meterSrc = existsSync(MONEY_METER) ? stripComments(readFileSync(MONEY_METER, "utf-8")) : "";
  if (!/export function createMoneyPrepare\(/.test(meterSrc)) {
    v.push(
      "packages/runtime/src/money-meter.ts must export `createMoneyPrepare` — the registry paths' phase 1 (consumes nothing).",
    );
  }
  void slices;
  return v;
}

/**
 * Surfaces that wire the `recall_memories` tool's search backend. Each must
 * route through the runtime's `recallMemoriesForTool` — the ONE place the
 * sensitivity egress ceiling is applied to explicit recall. A hand-rolled
 * `memory.recallRelevant` closure omits `sensitivityFilter`, and `undefined`
 * disables filtering end-to-end, so a stored medical/financial/secret memory
 * would reach an external provider on a `none`-tier session. That exact bypass
 * shipped on all four surfaces (fixed by centralizing here); this gate keeps it
 * from silently returning.
 */
const MEMORY_RECALL_SURFACES: ReadonlyArray<{ surface: string; path: string }> = [
  { surface: "cli", path: "apps/cli/src/runtime-factory.ts" },
  { surface: "web", path: "apps/web/src/web-app.ts" },
  { surface: "desktop", path: "apps/desktop/src/desktop-tools.ts" },
  { surface: "mobile", path: "apps/mobile/src/mobile-app.ts" },
];

/**
 * Recall-tool egress check. Two parts: (1) the centralized
 * `recallMemoriesForTool` on MotebitRuntime must gate the recall on the
 * provider (`providerIsSovereign` decides the `sensitivityFilter`); (2) every
 * surface wiring `memorySearchFn` must route through it, never a raw
 * `recallRelevant` closure.
 */
function checkRecallEgress(slices: MethodSlice[]): string[] {
  const violations: string[] = [];

  const method = slices.find((s) => s.name === "recallMemoriesForTool");
  if (!method) {
    violations.push(
      "MotebitRuntime is missing `recallMemoriesForTool` — the single sanctioned backend for the recall_memories tool. Surfaces must not hand-roll a `memory.recallRelevant` recall closure, which would omit the sensitivity egress filter.",
    );
  } else {
    const b = method.body.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    if (!/interiorToolSendTier/.test(b) || !/sensitivityFilter/.test(b)) {
      violations.push(
        `recallMemoriesForTool (lines ${method.startLine}–${method.endLine}) must hold the recall's \`sensitivityFilter\` to the tool send tier (\`interiorToolSendTier\` → \`interiorEgressSensitivities\`: external ⇒ context-safe only; on-device ⇒ the session's tier). Found interiorToolSendTier=${/interiorToolSendTier/.test(b)}, sensitivityFilter=${/sensitivityFilter/.test(b)}.`,
      );
    }
  }

  // The `search_conversations` tool (Layer-3 transcript search) is the sibling
  // egress surface: past transcripts carry a per-message `sensitivity`, so
  // `searchConversations` must key its filter on the provider too (external ⇒
  // context-safe messages only). The four surfaces already delegate to it.
  const searchMethod = slices.find((s) => s.name === "searchConversations");
  if (!searchMethod) {
    violations.push(
      "MotebitRuntime is missing `searchConversations` — the sanctioned backend for the search_conversations tool, which must apply the same provider-keyed message egress filter.",
    );
  } else {
    const b = searchMethod.body.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    if (!/interiorToolSendTier/.test(b)) {
      violations.push(
        `searchConversations (lines ${searchMethod.startLine}–${searchMethod.endLine}) must hold its message egress filter to the tool send tier (\`interiorToolSendTier\`) before passing it to \`searchHistory\` — no reference found, so a past medical/financial/secret transcript could reach an external provider.`,
      );
    }
  }

  // The `list_events` tool is the third sibling: event payloads carry tool
  // results, memory content, reflections. `queryEventsForTool` must filter
  // through the interior-egress rule at the tool send tier.
  const eventsMethod = slices.find((s) => s.name === "queryEventsForTool");
  if (!eventsMethod) {
    violations.push(
      "MotebitRuntime is missing `queryEventsForTool` — the sanctioned backend for the list_events tool, which must filter events through `interiorEventsPermittedAt` at the tool send tier.",
    );
  } else {
    const b = eventsMethod.body.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
    if (!/interiorEventsPermittedAt/.test(b) || !/interiorToolSendTier/.test(b)) {
      violations.push(
        `queryEventsForTool (lines ${eventsMethod.startLine}–${eventsMethod.endLine}) must filter through \`interiorEventsPermittedAt(events, this.interiorToolSendTier())\` — a raw events.query returns every payload, Secret ones included, into the next request.`,
      );
    }
  }

  for (const s of MEMORY_RECALL_SURFACES) {
    const abs = resolve(ROOT, s.path);
    if (!existsSync(abs)) {
      violations.push(`${s.surface}: recall-wiring file missing at ${s.path}`);
      continue;
    }
    const src = readFileSync(abs, "utf-8");
    const evIdx = src.indexOf("eventQueryFn");
    if (evIdx !== -1) {
      const evWindow = src.slice(evIdx, evIdx + 300);
      if (!/queryEventsForTool/.test(evWindow) || /events\.query\s*\(/.test(evWindow)) {
        violations.push(
          `${s.surface} (${s.path}): \`eventQueryFn\` does not route through \`runtime.queryEventsForTool\` — a raw \`events.query\` closure returns every event payload (Secret tool results, memories, reflections) into an external request. Repair: \`eventQueryFn: (limit, eventType) => runtime.queryEventsForTool(limit, eventType)\`.`,
        );
      }
    }
    const idx = src.indexOf("memorySearchFn");
    if (idx === -1) continue; // surface doesn't wire recall — nothing to gate
    const window = src.slice(idx, idx + 500);
    if (!/recallMemoriesForTool/.test(window)) {
      violations.push(
        `${s.surface} (${s.path}): \`memorySearchFn\` does not route through \`runtime.recallMemoriesForTool\` — a hand-rolled recall closure omits the sensitivity egress filter (medical/financial/secret would reach an external provider).`,
      );
    } else if (/\.recallRelevant\s*\(/.test(window)) {
      violations.push(
        `${s.surface} (${s.path}): \`memorySearchFn\` calls \`recallRelevant\` directly — recall for the tool must go through \`recallMemoriesForTool\`, which owns the egress filter.`,
      );
    }
  }
  return violations;
}

function main(): void {
  if (!existsSync(TARGET)) {
    console.error(`✗ check-sensitivity-routing: target file missing: ${TARGET}`);
    process.exit(1);
  }
  const src = readFileSync(TARGET, "utf-8");
  const slices = sliceMethods(src);
  const violations: string[] = [];
  for (const slice of slices) {
    const v = checkMethod(slice);
    if (v != null) violations.push(v);
  }
  // Tool-call boundary check (independent of the per-method AI-call check):
  // the outbound-while-elevated refusal is the registry's installed hook.
  violations.push(...checkOutboundHook(src, methodSlicesAst(src)));

  // Every in-repo tool registration declares `outbound` explicitly, and the
  // `outbound: false` handlers pass the network tripwire (A0).
  const outbound = checkToolOutbound();
  for (const f of outbound.failures) violations.push(f.trim());

  // Surface affordance check — every user-facing surface with chat/
  // slash dispatch MUST expose `/sensitivity`. Without this, the
  // runtime gate is unreachable from any user action on that
  // surface (the v1 + v2 enforcement infrastructure exists but
  // session_sensitivity stays pinned at "none" because no one can
  // elevate). spatial is excluded by structure — see SURFACE_AFFORDANCES.
  const affordanceViolations = checkSurfaceAffordances();
  violations.push(...affordanceViolations);

  // Recall-tool egress — the explicit recall_memories path must apply the same
  // provider-keyed sensitivity ceiling the auto-injection path does.
  violations.push(...checkRecallEgress(slices));

  if (violations.length === 0) {
    console.log(
      `✓ check-sensitivity-routing: ${GUARD_INSTALL_SELF_TESTS.length} guard-install self-test(s) passed; AI-call entries (runTurn / runTurnStreaming / direct provider.generate) gate on \`assertSensitivityPermitsAiCall\`, the tool registry carries the outbound-sensitivity hook (exactly once, in the constructor, the real \`outboundToolRefusal\` guard, installed before the money guard, no provider term; executeToolGated and the loop meter refuse before preparing; external tools forced outbound), the money admission commits only in the registry guard (dispatch order unknown → A0 hook → consume → handler with no await between; fail-closed union trigger; \`tryConsumeSync\` called only from money-capability.ts; async \`tryConsume\` only inside \`createMoneyMeter\`; whole \`SQLITE_BUSY*\` family refused; no refund in ${SPEND_STORES.length} spend files; scanned packages/apps/services src, tests excluded), every registered surface (${SURFACE_AFFORDANCES.map((s) => s.surface).join(", ")}) exposes \`/sensitivity\` routed through the canonical runtime setter, and every surface routes recall_memories / list_events through \`recallMemoriesForTool\` / \`queryEventsForTool\` (held to the tool send tier). ${outbound.summary}\n`,
    );
    return;
  }
  console.error(
    `\n✗ check-sensitivity-routing: ${violations.length} sensitivity-gate violation(s).\n\n`,
  );
  for (const v of violations) {
    console.error(`  ${v}\n`);
  }
  console.error(
    'Per CLAUDE.md privacy doctrine ("Medical/financial/secret never reach external AI"), the gate has three load-bearing pieces:\n  1. Every runtime AI-call entry MUST call `this.assertSensitivityPermitsAiCall()` before invoking runTurn / runTurnStreaming OR a direct `provider.generate*` call. Housekeeping completions (title generation, summarization, classification) feed user-authored text straight to the provider, so they take the same gate as a turn.\n  2. The runtime\x27s tool registry MUST carry the outbound-sensitivity hook (`installSensitivityGuard`, before `installMoneyGuard`, predicate `outboundRefusedAt` with no provider term) so a tool not declared `outbound: false` is refused at Medical+ on EVERY path, and every in-repo registration MUST declare `outbound` explicitly (scripts/check-tool-outbound.ts).\n  3. Every user-facing surface with chat/slash dispatch MUST expose `/sensitivity` routed through `runtime.setSessionSensitivity` / `getSessionSensitivity` — without this affordance, the gate is enforced in code but unreachable from any user action.\n  4. The explicit `recall_memories` / `search_conversations` / `list_events` tools MUST route through `runtime.recallMemoriesForTool` / `searchConversations` / `queryEventsForTool`, which hold results to the tool send tier (`interiorToolSendTier`: external ⇒ context-safe tiers only). A hand-rolled `memory.recallRelevant` closure omits `sensitivityFilter` and would return medical/financial/secret memories toward an external provider.\n\nAll four together close the doctrine end-to-end: enforcement at the boundary (turn calls, tool dispatch, AND explicit recall) + a path for users to actually trip the gate.\n',
  );
  process.exit(1);
}

main();
