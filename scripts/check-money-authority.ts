#!/usr/bin/env tsx
/**
 * `check-money-authority` — structural lock for the standing-authority
 * invariant: MEMORY NEVER CONFERS AUTHORITY.
 *
 * Doctrine: `docs/doctrine/memory-never-confers-authority.md`. Shape:
 * ordered source-marker scan, same family as `check-affordance-routing`.
 *
 * Assertions:
 *
 *   1. **The gate step exists and is ordered.** `policy-gate.ts`
 *      contains the R4 standing-authority block (`profile.risk >=
 *      RiskLevel.R4_MONEY` + `ctx.verifiedGrant == null` →
 *      `needsApproval = true`) AFTER the caller-trust-level switch —
 *      ordering is load-bearing: the invariant must subordinate the
 *      Trusted bypass, so it must run after every approval-lowering
 *      adjustment. A refactor that moves the trust switch below the
 *      grant check silently re-opens "Trusted caller auto-executes
 *      money."
 *
 *   2. **`delegate_to_agent` declares its risk explicitly.** The
 *      registration in `interactive-delegation.ts` carries a
 *      `riskHint` — without one, the name/description patterns
 *      classify the money-capable delegation tool R0_READ (the exact
 *      hole the 2026-06-10 audit found) and it auto-executes as
 *      read-class.
 *
 *   3. **One producer.** No file outside the audited producer
 *      (`packages/runtime/src/grant-verifier.ts`) and test fixtures may
 *      CONSTRUCT a `verifiedGrant` object value. Pass-through
 *      threading (`verifiedGrant: options?.verifiedGrant` and the
 *      `ctx` spread) is permitted; minting the object literal anywhere
 *      else is an unverified authority claim.
 *
 *   4. **The deterministic granted-spend path re-composes the R4 AND**
 *      (`executeGrantedDelegation`: fail-closed verify + scope + meter).
 *
 *   5. **No raw registry execute outside the gated paths — type-aware.**
 *      Every reference the TypeScript checker resolves to a tool registry's
 *      `execute` (or a registry class's private handler storage) is held to a
 *      closed set of sanctioned scopes with exact site counts; a built-in
 *      self-test plants every aliasing form and fails if one goes unseen.
 *      Aperture: all `.ts`/`.tsx` under packages/<pkg>/src, apps/<app>/src,
 *      services/<svc>/src in one program (tests excluded); see the assertion's
 *      own comment for what a type cannot show. An early warning only: a
 *      structural interface in another file routes around any reference scan.
 *
 *   6. **The R4 handler is unreachable without the runtime capability** —
 *      the enforcement assertion 5 cannot be: the registry consumes a
 *      single-use, name+args-bound capability minted only on gate-decided
 *      runtime paths (`money-capability.ts`); the grant's delegator is pinned
 *      to this runtime's identity.
 *
 *   7. **A runtime that can verify a grant meters it durably.** Every
 *      `new`/`super` whose target resolves by type to MotebitRuntime (and
 *      every `new` of a declared subclass, which is UNRESOLVED) whose config
 *      sets `identityPublicKeyHex` on any branch carries a `grantSpendStore`
 *      store on every branch; a config part the gate cannot follow FAILS
 *      closed. Otherwise the meter falls back to the in-memory store and the
 *      grant's lifetime ceiling re-arms on restart. NOT seen: mixins,
 *      generic factories, Reflect.construct, union-typed and structurally
 *      typed constructors (see the assertion's own comment).
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { createScanProgram, scanFile, workspaceSourceFiles } from "./lib/registry-execute-refs.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

function readFile(path: string): string | null {
  try {
    return readFileSync(resolve(ROOT, path), "utf8");
  } catch {
    return null;
  }
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(resolve(ROOT, dir));
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry === "node_modules" || entry === "dist" || entry === ".turbo") continue;
    const rel = join(dir, entry);
    const full = resolve(ROOT, rel);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue; // broken symlink (e.g. mobile iOS Pods) — skip
    }
    if (st.isDirectory()) {
      out.push(...walkTsFiles(rel));
    } else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) {
      out.push(rel);
    }
  }
  return out;
}

/** Every `<root>/<pkg>/src` tree under the workspace roots. */
function workspaceSrcDirs(): string[] {
  const dirs: string[] = [];
  for (const root of ["packages", "apps", "services"]) {
    let entries: string[];
    try {
      entries = readdirSync(resolve(ROOT, root));
    } catch {
      continue;
    }
    for (const entry of entries) {
      const srcRel = join(root, entry, "src");
      try {
        if (statSync(resolve(ROOT, srcRel)).isDirectory()) dirs.push(srcRel);
      } catch {
        continue;
      }
    }
  }
  return dirs;
}

let failed = false;
function fail(message: string): void {
  console.error(`check-money-authority: ${message}`);
  failed = true;
}

// === 1. Gate step present + ordered after the trust-level switch =====
{
  const source = readFile("packages/policy/src/policy-gate.ts");
  if (source === null) {
    fail("could not read packages/policy/src/policy-gate.ts");
  } else {
    const trustSwitchIdx = source.indexOf("ctx.callerTrustLevel");
    // Match the WHOLE statement — the bare condition, opened directly by
    // `if (` and closed by a body that re-raises approval. A substring match
    // on the condition alone stayed green when the branch was neutralized
    // (`if (false && profile.risk …)`) or its body emptied; the guard must
    // bite on exactly those edits.
    const grantCheckIdx = source.search(
      /if \(\s*profile\.risk >= RiskLevel\.R4_MONEY && !needsApproval && ctx\.verifiedGrant == null\s*\)\s*\{\s*needsApproval = true;\s*\}/,
    );
    if (grantCheckIdx === -1) {
      fail(
        "policy-gate.ts is missing the R4 standing-authority block " +
          "(`if (profile.risk >= RiskLevel.R4_MONEY && !needsApproval && ctx.verifiedGrant == null) { needsApproval = true; }`), " +
          "or the block is present but neutralized (a prefixed constant, an extra conjunct, an emptied body). " +
          "An R4_MONEY tool call must never auto-execute without a verified grant — " +
          "docs/doctrine/memory-never-confers-authority.md.",
      );
    } else if (trustSwitchIdx === -1) {
      fail(
        "policy-gate.ts no longer references ctx.callerTrustLevel — the ordering assertion " +
          "(grant check AFTER the trust switch) can't be validated; update this gate alongside the refactor.",
      );
    } else if (grantCheckIdx < trustSwitchIdx) {
      fail(
        "the R4 standing-authority block runs BEFORE the caller-trust-level switch. " +
          "Ordering is load-bearing: the invariant must subordinate the Trusted bypass, " +
          "so it must run after every approval-lowering adjustment.",
      );
    }
  }
}

// === 2. delegate_to_agent declares an explicit riskHint ==============
{
  const source = readFile("packages/runtime/src/interactive-delegation.ts");
  if (source === null) {
    fail("could not read packages/runtime/src/interactive-delegation.ts");
  } else {
    const regIdx = source.indexOf("name: TOOL_NAME");
    const hintIdx = source.indexOf("riskHint:");
    if (regIdx === -1 || hintIdx === -1) {
      fail(
        "the delegate_to_agent registration in interactive-delegation.ts carries no explicit " +
          "`riskHint`. Without one, the risk-model patterns classify the money-capable " +
          "delegation tool R0_READ and it auto-executes as read-class.",
      );
    } else if (!/RiskLevel\.R4_MONEY/.test(source)) {
      fail(
        "interactive-delegation.ts's riskHint never references RiskLevel.R4_MONEY — a paid " +
          "delegation (payment rail configured) settles real money and must classify R4.",
      );
    }
  }
}

// === 3. One producer — no constructed verifiedGrant elsewhere ========
{
  const PRODUCER = "packages/runtime/src/grant-verifier.ts";
  const violations: string[] = [];
  for (const srcDir of workspaceSrcDirs()) {
    for (const rel of walkTsFiles(srcDir)) {
      if (rel === PRODUCER) continue;
      if (rel.includes("__tests__") || rel.endsWith(".test.ts")) continue;
      const content = readFile(rel);
      if (content === null) continue;
      // A CONSTRUCTED grant value, in either producer form:
      //   - property form:   `verifiedGrant: {` (object literal)
      //   - assignment form: `x.verifiedGrant = {`, `verifiedGrant = {`,
      //     `x["verifiedGrant"] = {` (optionally parenthesised / cast)
      // Scanned over the whole file so a line break between the key and the
      // literal does not hide it. Pass-through threading
      // (`verifiedGrant: options?.verifiedGrant`, `x.verifiedGrant = y`)
      // is permitted — it moves a producer-minted value, it mints nothing.
      const constructed = /verifiedGrant\s*:\s*\{|verifiedGrant["'`]?\]?\s*=(?!=)\s*(?:\(\s*)*\{/g;
      for (const m of content.matchAll(constructed)) {
        const line = content.slice(0, m.index).split("\n").length;
        violations.push(`${rel}:${line}`);
      }
    }
  }
  if (violations.length > 0) {
    fail(
      "verifiedGrant object constructed outside the audited producer " +
        `(${PRODUCER}):\n` +
        violations.map((v) => `  - ${v}`).join("\n") +
        "\nOnly verifyGrantForTurn may mint the value — a constructed grant is an " +
        "unverified authority claim. Fix: obtain the value from verifyGrantForTurn " +
        "(packages/runtime/src/grant-verifier.ts) and thread it through, or present the signed " +
        "artifacts via the turn's `delegation` option — never construct or assign a grant " +
        "literal. docs/doctrine/memory-never-confers-authority.md.",
    );
  }
}

// === 4. The deterministic granted-spend path re-composes the R4 AND =====
// `MotebitRuntime.executeGrantedDelegation` is the human-absent money path
// (the Clerk archetype). It inherits ONLY the rail-seam meter — which
// fail-OPENS on a null grant (money-meter.ts) — so it MUST re-add the layers
// the AI loop composes: fail-CLOSED grant verification, a scope check, and a
// meter-wrapped builder (never the raw wallet method). This assertion locks
// all three so a refactor cannot quietly turn the sharpest money path into a
// bypass. Doctrine: docs/doctrine/agent-archetypes.md §6.
{
  const source = readFile("packages/runtime/src/motebit-runtime.ts");
  if (source === null) {
    fail("could not read packages/runtime/src/motebit-runtime.ts");
  } else {
    const startIdx = source.indexOf("async executeGrantedDelegation(");
    if (startIdx === -1) {
      fail(
        "motebit-runtime.ts no longer defines `executeGrantedDelegation` — the deterministic " +
          "granted-spend path. If it was renamed, update this gate to match; if removed, remove " +
          "the Clerk archetype's spend seam too. docs/doctrine/agent-archetypes.md §6.",
      );
    } else {
      // Bound the scan to the method body — the next 2-space-indented method
      // boundary after the signature (arrow callbacks inside are deeper-indented,
      // so `\n  name(` matches only a sibling method). Robust to reordering: a
      // fixed-anchor slice could run to EOF and wrongly count another method's
      // raw wallet reference.
      const afterSig = startIdx + "async executeGrantedDelegation(".length;
      const rel = source.slice(afterSig).search(/\n {2}[A-Za-z_$][\w$]*\(/);
      const body =
        rel === -1
          ? source.slice(startIdx, startIdx + 12000)
          : source.slice(startIdx, afterSig + rel);
      const requirements: Array<{ re: RegExp; miss: string }> = [
        {
          re: /const presentedGrant = await verifyGrantForTurn\(/,
          miss: "must verify the grant via the sole producer verifyGrantForTurn",
        },
        {
          re: /if \(presentedGrant == null\) return \{ ok: false, code: "requires_verified_grant" \}/,
          miss: 'must FAIL CLOSED on a null grant (`return { ok: false, code: "requires_verified_grant" }`) — the meter fail-opens on null, so this path cannot',
        },
        {
          re: /this\.policy\.validate\(/,
          miss: "must re-run the policy gate's scope check via this.policy.validate (the meter never checks scope)",
        },
        {
          re: /return \{ ok: false, code: "missing_scope" \}/,
          miss: 'must refuse an out-of-scope grant (`return { ok: false, code: "missing_scope" }`)',
        },
        {
          re: /const buildP2pPayment = wrapP2pPaymentWithMeter\(/,
          miss: "must route the live broadcast through a meter-wrapped builder (wrapP2pPaymentWithMeter), never the raw wallet method",
        },
      ];
      for (const { re, miss } of requirements) {
        if (!re.test(body)) {
          fail(
            `executeGrantedDelegation ${miss}. This is the human-absent R4 path; dropping any ` +
              "layer of the gate ∧ presence ∧ meter AND is a money-safety regression. " +
              "docs/doctrine/agent-archetypes.md §6, docs/doctrine/memory-never-confers-authority.md.",
          );
        }
      }
      // The raw wallet method may appear ONLY as the first argument of the
      // meter wrapper (bound into rawBuild). Any other pass-through of
      // `_solanaWallet.buildP2pPayment` in this method would bypass metering.
      const rawRefs = (body.match(/_solanaWallet\??\.buildP2pPayment/g) ?? []).length;
      if (rawRefs > 1) {
        fail(
          "executeGrantedDelegation references the raw `_solanaWallet.buildP2pPayment` more than " +
            "once — the only sanctioned use is binding it INTO wrapP2pPaymentWithMeter. A second " +
            "reference risks a metering bypass. check-ceiling-from-grant is the sibling guard.",
        );
      }
    }
  }
}

/** The workspace type-aware program assertion 5 builds; assertion 7 reads it. */
let SCAN: { program: ts.Program; files: string[] } | null = null;

// === 5. No raw registry execute outside the gated paths ================
// The deterministic worker path (`motebit serve --direct`, which answers both
// the MCP `motebit_task` tool and the relay WebSocket dispatch) executed tools
// straight from the registry: an R4_MONEY tool reached through a task moved
// money with no policy decision and no grant, while the same tool called over
// MCP said "requires approval" (M2). Every REFERENCE to a tool registry's
// `execute` (and to a registry class's private handler storage) in workspace
// source is therefore a CLOSED set, located by the TypeScript checker — not by
// spelling — so aliasing (`const e = r.execute`), destructuring, bracket
// access, `.call/.apply/.bind`, passing the method as a callback, casting
// through a registry type, computed access and private-member access all
// count (scripts/lib/registry-execute-refs.ts). Each site must be SANCTIONED
// by file + enclosing named scope with an exact site count; a new site, or a
// second site in a sanctioned scope, fails until it is routed through a gated
// path (`MotebitRuntime.executeToolGated`, `invokeLocalTool`, the AI loop) or
// argued into this list in review. A built-in self-test plants every aliasing
// form (virtual files, same program) and fails the gate if any goes unseen.
//
// Aperture: every `.ts`/`.tsx` under packages/*/src, apps/*/src,
// services/*/src (tests, `.test`/`.spec`/`.probe` files and `.d.ts`
// excluded), resolved in ONE program with workspace packages mapped to their
// src. Not seen: values typed so that no registry type is ever in the chain
// — a STRUCTURAL interface in another file (`interface Runner { execute(…) }`
// called with the registry), a registry stored into a `Record<string,
// Function>` — and object-destructuring ASSIGNMENT (`({ execute } = r)`).
// Structural typing means a reference scan can always be routed around, so
// this assertion is an EARLY WARNING, not the enforcement: an R4_MONEY tool's
// handler is unreachable without the runtime money capability (assertion 6),
// which fails such a call AT RUNTIME whatever its spelling.
{
  interface Sanctioned {
    file: string;
    /** The reference's enclosing named scope chain, exactly (`RegistryRef.container`). */
    container: string;
    /** Exact number of references allowed in that scope. */
    sites: number;
    /** Each site's line must match (literal-tool sites). */
    line?: RegExp;
    /** Must appear in the scope's text before each site (the decision it executes under). */
    precededBy?: RegExp;
    why: string;
  }
  const SANCTIONED: Sanctioned[] = [
    {
      file: "packages/ai-core/src/loop.ts",
      container: "runTurnStreaming",
      sites: 2,
      precededBy: /policyGate/,
      why: "the AI loop — every tool call is decided by the policy gate (R4 step 8b/8c) first",
    },
    {
      file: "packages/runtime/src/motebit-runtime.ts",
      container: "MotebitRuntime.invokeLocalTool",
      sites: 1,
      precededBy: /this\.policy\.validate\(/,
      why: "invokeLocalTool — after policy.validate; requiresApproval refuses",
    },
    {
      file: "packages/runtime/src/motebit-runtime.ts",
      container: "MotebitRuntime.executeToolGated",
      sites: 2,
      precededBy:
        /verifyGrantForTurn\([\s\S]*this\.policy\.validate\([\s\S]*decision\.requiresApproval/,
      why: "executeToolGated — presenter-bound verifyGrantForTurn, policy.validate, requiresApproval refuses",
    },
    {
      file: "packages/runtime/src/motebit-runtime.ts",
      container: "MotebitRuntime.toolsForTurn > execute",
      sites: 1,
      why: "the turn-scoped registry handed ONLY to the AI loop (whose every call the gate decides), forwarding the turn's call context",
    },
    {
      file: "packages/runtime/src/motebit-runtime.ts",
      container: "MotebitRuntime.wrapToolRegistryForLoop > execute",
      sites: 1,
      why: "the loop's registry wrapper — mints the money capability for a call the loop's gate decided, forwards otherwise (the outbound refusal is the registry's own hook)",
    },
    {
      file: "packages/runtime/src/motebit-runtime.ts",
      container: "MotebitRuntime.registerExternalTools",
      sites: 1,
      line: /registerOwnerConnectedTool\(def, \(args\) => registry\.execute\(def\.name, args\)\)/,
      why: "re-registers an owner-connected tool INTO the runtime registry (reached only through a gated path)",
    },
    {
      file: "packages/runtime/src/streaming.ts",
      container: "StreamingManager.resumePaused",
      sites: 1,
      precededBy: /recordApprovalSatisfied/,
      why: "approval resume — executes exactly the paused, gate-decided call after a human approved it",
    },
    {
      file: "packages/runtime/src/attached-surface.ts",
      container: "resolveAttachedAct",
      sites: 1,
      precededBy: /runtime\.policy\.validate\(/,
      why: "attached-frontend tool_execute — after policy.validate; requiresApproval refuses",
    },
    {
      file: "packages/mcp-server/src/service.ts",
      container: "wireServerDeps > executeTool",
      sites: 1,
      why: "McpServerAdapter executeTool dep — reached only after handleToolCall's validateTool decision",
    },
    {
      file: "apps/cli/src/serve-deps.ts",
      container: "servePrincipalDeps > executeTool",
      sites: 1,
      line: /runtime\.getToolRegistry\(\)\.execute\(name, args, call\)/,
      why: "McpServerAdapter executeTool dep for `motebit serve` (daemon.ts spreads servePrincipalDeps) — reached only after handleToolCall's validateTool decision, under the request's served principal (A0)",
    },
    ...["read-url", "summarize", "web-search"].map((svc) => ({
      file: `services/${svc}/src/index.ts`,
      container: "main > handleAgentTask",
      sites: 1,
      line: /registry\.execute\("(?:read_url|summarize_search|web_search)",/,
      why: "a first-party service executing its own fixed read-class tool, named by literal",
    })),
  ];

  // Self-test: every aliasing form, planted as virtual files in the SAME
  // program the real scan uses. A form the analysis stops seeing fails here.
  const SELFTEST_DIR = resolve(ROOT, "packages/runtime/src/__money_authority_selftest__");
  const SELFTEST_HEADER =
    'import type { ToolRegistry } from "@motebit/protocol";\n' +
    'import { SimpleToolRegistry } from "../simple-tool-registry.js";\n' +
    "void SimpleToolRegistry;\n";
  const SELFTEST_FORMS: Record<string, string> = {
    direct: 'export const p = (r: ToolRegistry) => r.execute("t", {});\n',
    alias:
      'export function p(r: ToolRegistry) {\n  const e = r.execute;\n  return e("t", {});\n}\n',
    destructure:
      'export function p(r: ToolRegistry) {\n  const { execute } = r;\n  return execute("t", {});\n}\n',
    destructure_param:
      'export function p({ execute }: SimpleToolRegistry) {\n  return execute("t", {});\n}\n',
    bracket: 'export function p(r: ToolRegistry) {\n  return r["execute"]("t", {});\n}\n',
    computed: 'export function p(r: ToolRegistry, k: "execute") {\n  return r[k]("t", {});\n}\n',
    call: 'export function p(r: ToolRegistry) {\n  return r.execute.call(r, "t", {});\n}\n',
    apply: 'export function p(r: ToolRegistry) {\n  return r.execute.apply(r, ["t", {}]);\n}\n',
    bind_callback:
      'function run(f: (n: string, a: Record<string, unknown>) => unknown) {\n  return f("t", {});\n}\n' +
      "export function p(r: ToolRegistry) {\n  return run(r.execute.bind(r));\n}\n",
    callback:
      'function run(f: (n: string, a: Record<string, unknown>) => unknown) {\n  return f("t", {});\n}\n' +
      "export function p(r: ToolRegistry) {\n  return run(r.execute);\n}\n",
    cast:
      "export function p(r: unknown) {\n" +
      '  return (r as SimpleToolRegistry as unknown as { execute(n: string, a: object): unknown }).execute("t", {});\n}\n',
    any_receiver: 'export function p(r: any) {\n  return r.execute("t", {});\n}\n',
    // The handler map itself is ECMAScript-private (`#tools`) — unreachable by
    // construction, so the private-member form is planted on a TS-private one.
    private_member: 'export function p(r: SimpleToolRegistry) {\n  return r["receiptRouter"];\n}\n',
    concrete_class: 'export const p = (r: SimpleToolRegistry) => r.execute("t", {});\n',
  };
  const virtual = new Map<string, string>();
  for (const [form, body] of Object.entries(SELFTEST_FORMS)) {
    virtual.set(join(SELFTEST_DIR, `${form}.ts`), SELFTEST_HEADER + body);
  }

  const files = workspaceSourceFiles(ROOT);
  const program = createScanProgram(
    ROOT,
    files.map((f) => resolve(ROOT, f)),
    virtual,
  );
  // Assertion 7 reuses this program (one type-aware build per gate run).
  SCAN = { program, files };

  const unseen: string[] = [];
  for (const [path] of virtual) {
    const sf = program.getSourceFile(path);
    const refs = sf == null ? [] : scanFile(program, sf, path);
    if (refs.filter((r) => !r.internal).length === 0) unseen.push(path.slice(ROOT.length + 1));
  }
  if (unseen.length > 0) {
    fail(
      "assertion 5 self-test: the type-aware registry-execute scan no longer sees these planted " +
        "aliasing forms:\n" +
        unseen.map((u) => `  - ${u}`).join("\n") +
        "\nA form the scan cannot see is a raw execute that bypasses the policy gate unseen. " +
        "Fix scripts/lib/registry-execute-refs.ts until every SELFTEST_FORMS entry is reported.",
    );
  }

  const violations: string[] = [];
  const perEntry = new Map<Sanctioned, number>();
  let refs = 0;
  let internal = 0;
  let unresolved = 0;
  for (const rel of files) {
    const sf = program.getSourceFile(resolve(ROOT, rel));
    if (sf == null) {
      unresolved++;
      violations.push(`${rel}  (not loaded into the program — cannot be proven clean)`);
      continue;
    }
    for (const r of scanFile(program, sf, rel)) {
      refs++;
      if (r.internal) {
        internal++;
        continue;
      }
      const entry = SANCTIONED.find(
        (e) =>
          e.file === r.file &&
          e.container === r.container &&
          (e.line == null || e.line.test(r.lineText)) &&
          (e.precededBy == null || e.precededBy.test(r.containerPrefix)),
      );
      if (entry == null) {
        violations.push(`${r.file}:${r.line}  [${r.kind} in ${r.container}]  ${r.lineText.trim()}`);
        continue;
      }
      perEntry.set(entry, (perEntry.get(entry) ?? 0) + 1);
    }
  }
  for (const e of SANCTIONED) {
    const n = perEntry.get(e) ?? 0;
    if (n !== e.sites) {
      violations.push(
        `${e.file} [${e.container}]: ${n} sanctioned site(s), expected exactly ${e.sites} — ` +
          (n > e.sites
            ? "a new raw execute was added inside a sanctioned scope"
            : "the sanctioned site moved or its gate marker no longer precedes it; update SANCTIONED"),
      );
    }
  }
  if (violations.length > 0) {
    fail(
      "tool-registry execute reference outside the gated paths:\n" +
        violations.map((v) => `  - ${v}`).join("\n") +
        "\nA raw registry execute skips the policy gate, so an R4_MONEY tool runs with no verified " +
        "grant (the serve --direct / motebit_task bypass) — whatever its spelling (alias, " +
        "destructure, bracket, .call/.apply/.bind, callback, cast, private handler map). Fix: " +
        "execute through `MotebitRuntime.executeToolGated(name, args, { caller, delegation })` " +
        "(policy.validate + presenter-bound verifyGrantForTurn + metering), or add the scope to " +
        "SANCTIONED in scripts/check-money-authority.ts with the gate it runs under. " +
        "docs/doctrine/memory-never-confers-authority.md.",
    );
  }

  // The MCP adapter's executeTool sites above are sanctioned only because the
  // adapter decides first: validateTool → refuse on requiresApproval → execute.
  const adapter = readFile("packages/mcp-server/src/index.ts");
  if (
    adapter === null ||
    !/const decision = await this\.deps\.validateTool\([\s\S]{0,1500}if \(decision\.requiresApproval\) \{[\s\S]{0,800}const result = await this\.deps\.executeTool\(/.test(
      adapter,
    )
  ) {
    fail(
      "McpServerAdapter.handleToolCall no longer decides before it executes " +
        "(validateTool → requiresApproval refusal → executeTool). The executeTool adapters " +
        "sanctioned in assertion 5 depend on that order — restore it or remove them from SANCTIONED.",
    );
  }
  // The serve --direct handler must execute through the gated runtime path,
  // as a FOREIGN principal (the task submitter is never the owner).
  const direct = readFile("apps/cli/src/direct-task-handler.ts");
  if (
    direct === null ||
    !/deps\.runtime\.executeToolGated\(/.test(direct) ||
    !/caller: \{ principal: "foreign", identity: options\?\.caller \?\? null \}/.test(direct)
  ) {
    fail(
      "apps/cli/src/direct-task-handler.ts (serve --direct: motebit_task + relay dispatch) does not " +
        "execute through `runtime.executeToolGated` as a FOREIGN principal bound to the " +
        'transport-verified caller (`caller: { principal: "foreign", identity: options?.caller ?? null }`) — ' +
        "the R4 bypass the gate exists to prevent: a task submitter riding the owner's grant.",
    );
  }
  console.log(
    `check-money-authority: type-aware scan of ${files.length} source files (.ts/.tsx under ` +
      `packages/*/src, apps/*/src, services/*/src; tests excluded; ${unresolved} unloaded) — ` +
      `${refs} registry execute/private-member reference(s): ${internal} internal to a registry ` +
      `class, ${refs - internal} checked against ${SANCTIONED.length} sanctioned scopes; ` +
      `self-test ${Object.keys(SELFTEST_FORMS).length - unseen.length}/${Object.keys(SELFTEST_FORMS).length} aliasing forms seen. ` +
      `NOT seen by this scan: structural/cross-file wrappers (an interface with an execute method, ` +
      `a Function-typed holder) — those are refused AT RUNTIME by the money capability (assertion 6), not here.`,
  );
}

// === 6a. `#mintMoney`: one binding, direct-call reads, sites bound by AST ==
// The mint-site counts are complete only if every mint is spelled
// `this.#mintMoney.<method>(…)` at a known site.
//
// What this is: a STATIC regression defence against accidental drift in ONE
// file, `packages/runtime/src/motebit-runtime.ts` (code outside it cannot name
// `#mintMoney`, which is ECMAScript-private). It is NOT a proof against
// deliberately obfuscated code in that file: a type-erased `this` cast
// (`(this as any)`, a `self` alias), `eval`/`Function`, reflection, or a
// computed string are outside what a syntax walk can decide. The ENFORCING
// boundary is the runtime guard — `consume` refuses any capability the
// authority did not mint, and the union trigger refuses any money call that
// carries no valid capability — covered by the runtime tests and the tampers in
// scripts/tampers/outbound-a0.ts. What the walk checks (TypeScript AST over the
// whole file):
//   - the identifier `createMoneyCapabilityAuthority` appears only in its
//     unrenamed named import and in ONE call, and that call is the right-hand
//     side of an assignment to `this.#mintMoney` inside the constructor;
//   - `this.#mintMoney` is written exactly once, and that write is the whole
//     expression of an expression statement directly in the constructor body
//     (so a chained `x = this.#mintMoney = …` or a nested write is reported);
//   - no string literal equals `createMoneyCapabilityAuthority`, the
//     money-capability module is not imported as a namespace or default, and
//     there is no dynamic `import()`/`require()` of it (nor one with a
//     non-literal specifier);
//   - every other `#mintMoney` occurrence is the field declaration or the
//     receiver of a direct call `this.#mintMoney.<identifier>(…)` — an alias,
//     argument, destructure, computed or detached access, or a non-`this`
//     receiver is a violation;
//   - the one non-call read is `this.#mintMoney.guard`, only as the argument
//     of `this.toolRegistry.installMoneyGuard(…)` in the constructor; any
//     other read of `.guard` (property, element or destructure) is a violation;
//   - each mint kind is bound to its enclosing scope chain (methods, named
//     functions/arrows, `<fn>` for anonymous ones): the multiset of sites must
//     equal MINT_SITES exactly, so a mint moved into a new method, or a new
//     closure, goes red even when the per-kind count is unchanged.
// A line break inside a mint cannot hide it: the counts come from the walk.
const MINT_MONEY_FIELD = "#mintMoney";
const MINT_MONEY_FACTORY = "createMoneyCapabilityAuthority";
const MONEY_CAPABILITY_MODULE = /(^|\/)money-capability(\.[cm]?[jt]s)?$/;
const MINT_MONEY_RECEIVERS = ["mintMetered", "mintLate", "mintHumanApproved", "isLive"];
type MintSites = Record<string, string[]>;
/** The gate-decided mint sites in motebit-runtime.ts, by enclosing scope chain. */
const MINT_SITES: MintSites = {
  mintMetered: [
    "MotebitRuntime.executeToolGated",
    "MotebitRuntime.wrapToolRegistryForLoop.mintForDecided",
  ],
  mintLate: [
    "MotebitRuntime.executeToolGated",
    "MotebitRuntime.wrapToolRegistryForLoop.mintForDecided",
  ],
  mintHumanApproved: ["MotebitRuntime.buildStreamingDeps.approvedCallCapability"],
};
/** The enclosing named-scope chain of a node, outermost first. */
function scopeChain(n: ts.Node): string {
  const names: string[] = [];
  for (let a: ts.Node | undefined = n.parent; a != null; a = a.parent) {
    if (ts.isConstructorDeclaration(a)) {
      names.push("constructor");
    } else if (
      (ts.isClassDeclaration(a) ||
        ts.isClassExpression(a) ||
        ts.isMethodDeclaration(a) ||
        ts.isFunctionDeclaration(a) ||
        ts.isGetAccessorDeclaration(a) ||
        ts.isSetAccessorDeclaration(a) ||
        ts.isPropertyDeclaration(a)) &&
      a.name != null
    ) {
      names.push(a.name.getText());
    } else if (ts.isArrowFunction(a) || ts.isFunctionExpression(a)) {
      const holder = a.parent;
      if (
        (ts.isVariableDeclaration(holder) || ts.isPropertyAssignment(holder)) &&
        holder.initializer === a &&
        ts.isIdentifier(holder.name)
      ) {
        names.push(holder.name.text);
      } else if (!ts.isPropertyDeclaration(holder)) {
        names.push(a.name?.text ?? "<fn>");
      }
    }
  }
  return names.reverse().join(".") || "<module>";
}
const isThisMintMoney = (n: ts.Node): n is ts.PropertyAccessExpression =>
  ts.isPropertyAccessExpression(n) &&
  n.expression.kind === ts.SyntaxKind.ThisKeyword &&
  ts.isPrivateIdentifier(n.name) &&
  n.name.text === MINT_MONEY_FIELD;
interface MintMoneyAccess {
  violations: string[];
  calls: Map<string, number>;
  sites: Map<string, string[]>;
  writes: number;
  factoryBound: number;
  guardInstalls: number;
}
function mintMoneyAccess(fileName: string, source: string): MintMoneyAccess {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
  const out: MintMoneyAccess = {
    violations: [],
    calls: new Map(),
    sites: new Map(),
    writes: 0,
    factoryBound: 0,
    guardInstalls: 0,
  };
  const where = (n: ts.Node, why: string): string => {
    const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
    return `${fileName}:${line + 1}  ${n.parent.getText(sf).split("\n")[0]!.trim()}  (${why})`;
  };
  const inCtor = (n: ts.Node): boolean => scopeChain(n) === "MotebitRuntime.constructor";
  const visit = (node: ts.Node): void => {
    if (ts.isPrivateIdentifier(node) && node.text === MINT_MONEY_FIELD) {
      const parent = node.parent;
      if (ts.isPropertyDeclaration(parent) && parent.name === node) {
        // the field declaration itself
      } else if (isThisMintMoney(parent)) {
        const use = parent.parent;
        if (
          ts.isBinaryExpression(use) &&
          use.left === parent &&
          use.operatorToken.kind === ts.SyntaxKind.EqualsToken
        ) {
          out.writes++;
          // The write is a statement of its own, directly in the constructor
          // body: `const m = this.#mintMoney = …` or `m = this.#mintMoney = …`
          // would alias the minter through the assignment's value.
          const stmt = use.parent;
          if (!(
            ts.isExpressionStatement(stmt) &&
            stmt.expression === use &&
            ts.isBlock(stmt.parent) &&
            ts.isConstructorDeclaration(stmt.parent.parent) &&
            inCtor(use)
          )) {
            out.violations.push(
              where(
                parent,
                "the write must be the whole statement `this.#mintMoney = …;` directly in the constructor body",
              ),
            );
          }
        } else if (
          ts.isPropertyAccessExpression(use) &&
          use.expression === parent &&
          ts.isIdentifier(use.name) &&
          ts.isCallExpression(use.parent) &&
          use.parent.expression === use
        ) {
          const m = use.name.text;
          out.calls.set(m, (out.calls.get(m) ?? 0) + 1);
          out.sites.set(m, [...(out.sites.get(m) ?? []), scopeChain(use)]);
        } else if (
          ts.isPropertyAccessExpression(use) &&
          use.expression === parent &&
          use.name.text === "guard"
        ) {
          // decided by the `.guard` rule below
        } else {
          out.violations.push(where(parent, "not a direct call receiver"));
        }
      } else {
        out.violations.push(where(node, "non-`this` receiver"));
      }
    }
    if (ts.isIdentifier(node) && node.text === MINT_MONEY_FACTORY) {
      const parent = node.parent;
      if (ts.isImportSpecifier(parent) && parent.name === node && parent.propertyName == null) {
        // the unrenamed import
      } else if (ts.isCallExpression(parent) && parent.expression === node) {
        const assign = parent.parent;
        if (
          ts.isBinaryExpression(assign) &&
          assign.right === parent &&
          assign.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
          isThisMintMoney(assign.left) &&
          inCtor(assign)
        ) {
          out.factoryBound++;
        } else {
          out.violations.push(
            where(parent, "factory result must be the right-hand side of `this.#mintMoney = …`"),
          );
        }
      } else {
        out.violations.push(where(node, "factory referenced other than its one bound call"));
      }
    }
    // Other spellings of the factory: its name as a string (element access on
    // a namespace or any object), a namespace or default import of its module,
    // and a dynamic `import()` of its module (or one whose specifier is not a
    // string literal, which this static walk cannot resolve).
    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      node.text === MINT_MONEY_FACTORY
    ) {
      out.violations.push(where(node, "factory named by a string"));
    }
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier) &&
      MONEY_CAPABILITY_MODULE.test(node.moduleSpecifier.text) &&
      node.importClause != null &&
      (node.importClause.name != null ||
        (node.importClause.namedBindings != null &&
          ts.isNamespaceImport(node.importClause.namedBindings)))
    ) {
      out.violations.push(
        where(node.moduleSpecifier, "namespace or default import of the money-capability module"),
      );
    }
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      const spec = node.arguments[0];
      if (spec == null || !ts.isStringLiteralLike(spec)) {
        out.violations.push(where(node, "dynamic import() with a non-literal specifier"));
      } else if (MONEY_CAPABILITY_MODULE.test(spec.text)) {
        out.violations.push(where(node, "dynamic import() of the money-capability module"));
      }
    }
    const guardRead =
      (ts.isPropertyAccessExpression(node) && node.name.text === "guard") ||
      (ts.isElementAccessExpression(node) &&
        ts.isStringLiteralLike(node.argumentExpression) &&
        node.argumentExpression.text === "guard") ||
      (ts.isBindingElement(node) && (node.propertyName ?? node.name).getText(sf) === "guard");
    if (guardRead) {
      const install = node.parent;
      if (
        ts.isPropertyAccessExpression(node) &&
        isThisMintMoney(node.expression) &&
        ts.isCallExpression(install) &&
        install.arguments.length === 1 &&
        install.arguments[0] === node &&
        install.expression.getText(sf) === "this.toolRegistry.installMoneyGuard" &&
        inCtor(install)
      ) {
        out.guardInstalls++;
      } else {
        out.violations.push(
          where(
            node,
            "`.guard` is read only as `this.toolRegistry.installMoneyGuard(this.#mintMoney.guard)` in the constructor",
          ),
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}
/** Every way `access` departs from one bound authority minting at exactly `expected`. */
function mintMoneyProblems(access: MintMoneyAccess, expected: MintSites): string[] {
  const problems = [...access.violations];
  if (access.writes !== 1)
    problems.push(`${access.writes} write(s) of \`this.#mintMoney\` (want 1)`);
  if (access.factoryBound !== 1)
    problems.push(
      `${access.factoryBound} bound factory call(s) (want 1, as \`this.#mintMoney = ${MINT_MONEY_FACTORY}(…)\`)`,
    );
  if (access.guardInstalls !== 1)
    problems.push(
      `${access.guardInstalls} guard install(s) from \`this.#mintMoney.guard\` (want 1)`,
    );
  for (const m of access.calls.keys()) {
    if (!MINT_MONEY_RECEIVERS.includes(m)) problems.push(`unknown \`this.#mintMoney.${m}(…)\``);
  }
  for (const kind of new Set([...Object.keys(expected), ...access.sites.keys()])) {
    if (kind === "isLive") continue;
    const want = [...(expected[kind] ?? [])].sort();
    const got = [...(access.sites.get(kind) ?? [])].sort();
    if (JSON.stringify(want) !== JSON.stringify(got)) {
      problems.push(
        `mint sites are bound to their enclosing scope: \`${kind}\` want ${JSON.stringify(want)}, found ${JSON.stringify(got)}`,
      );
    }
  }
  return problems;
}
// Self-test: each planted form must be reported; the clean form must not.
// Every form is the clean class with one defect, so a report is attributable.
const MM_CTOR =
  "    this.#mintMoney = createMoneyCapabilityAuthority({});\n" +
  "    this.toolRegistry.installMoneyGuard(this.#mintMoney.guard);\n";
const MM_F = "    return this.#mintMoney\n      .mintLate(1);\n";
const mmClass = (extra: string, ctor = MM_CTOR, f = MM_F, head = ""): string =>
  `import { createMoneyCapabilityAuthority } from "./money-capability.js";\n${head}` +
  `class MotebitRuntime {\n  readonly #mintMoney: M;\n  constructor() {\n${ctor}  }\n  f() {\n${f}  }\n${extra}}\n`;
const MINT_MONEY_SELFTEST_SITES: MintSites = { mintLate: ["MotebitRuntime.f"] };
const MINT_MONEY_SELFTEST: Record<string, string> = {
  alias: mmClass("  g() {\n    const money = this.#mintMoney;\n    return money.isLive(1);\n  }\n"),
  argument: mmClass("  g() {\n    return g(this.#mintMoney);\n  }\n"),
  destructure: mmClass(
    "  g() {\n    const { isLive } = this.#mintMoney;\n    return isLive(1);\n  }\n",
  ),
  computed: mmClass('  g() {\n    return this.#mintMoney["isLive"](1);\n  }\n'),
  detached: mmClass("  g() {\n    return this.#mintMoney.isLive.call(null, 1);\n  }\n"),
  other_receiver: mmClass("  g(o: MotebitRuntime) {\n    return o.#mintMoney.isLive(1);\n  }\n"),
  ctor_local_factory: mmClass(
    "",
    "    const money = createMoneyCapabilityAuthority({});\n" +
      "    this.#mintMoney = money;\n" +
      "    this.toolRegistry.installMoneyGuard(this.#mintMoney.guard);\n" +
      "    (this as any).leak = () => money.mintLate(2);\n",
  ),
  second_factory: mmClass(
    "  g() {\n    return createMoneyCapabilityAuthority({}).mintLate(2);\n  }\n",
  ),
  renamed_factory: mmClass(
    "  g() {\n    const f = createMoneyCapabilityAuthority;\n    return f;\n  }\n",
  ),
  // the factory call assigned to a local first (pins `isThisMintMoney(assign.left)`)
  ctor_assigned_local: mmClass(
    "",
    "    let m: M;\n" +
      "    m = createMoneyCapabilityAuthority({});\n" +
      "    this.#mintMoney = m;\n" +
      "    this.toolRegistry.installMoneyGuard(this.#mintMoney.guard);\n",
  ),
  chained_const_alias: mmClass(
    "",
    "    const money = this.#mintMoney = createMoneyCapabilityAuthority({});\n" +
      "    this.toolRegistry.installMoneyGuard(this.#mintMoney.guard);\n" +
      "    (this as any).leak = () => money.mintLate(2);\n",
  ),
  chained_assign_alias: mmClass(
    "",
    "    let money: M;\n" +
      "    money = this.#mintMoney = createMoneyCapabilityAuthority({});\n" +
      "    this.toolRegistry.installMoneyGuard(this.#mintMoney.guard);\n" +
      "    (this as any).leak = () => money.mintLate(2);\n",
  ),
  nested_write: mmClass(
    "",
    "    if (ok) {\n      this.#mintMoney = createMoneyCapabilityAuthority({});\n    }\n" +
      "    this.toolRegistry.installMoneyGuard(this.#mintMoney.guard);\n",
  ),
  ns_import_element: mmClass(
    '  g() {\n    return mc["createMoneyCapabilityAuthority"]({}).mintLate(2);\n  }\n',
    MM_CTOR,
    MM_F,
    'import * as mc from "./money-capability.js";\n',
  ),
  ns_import_only: mmClass("", MM_CTOR, MM_F, 'import * as mc from "./money-capability.js";\n'),
  dynamic_import: mmClass(
    '  async g() {\n    const m = await import("./money-capability.js");\n    return m;\n  }\n',
  ),
  factory_string: mmClass(
    '  g(o: Record<string, () => unknown>) {\n    return o["createMoneyCapabilityAuthority"]();\n  }\n',
  ),
  guard_elsewhere: mmClass("  g(r: R) {\n    r.installMoneyGuard(this.#mintMoney.guard);\n  }\n"),
  // the ONE install, moved out of the constructor (pins `inCtor(install)`)
  guard_install_outside_ctor: mmClass(
    "  g() {\n    this.toolRegistry.installMoneyGuard(this.#mintMoney.guard);\n  }\n",
    "    this.#mintMoney = createMoneyCapabilityAuthority({});\n",
  ),
  guard_destructure: mmClass("  g(a: A) {\n    const { guard } = a;\n    return guard;\n  }\n"),
  moved_site: mmClass(
    "  g() {\n    return this.#mintMoney.mintLate(1);\n  }\n",
    MM_CTOR,
    "    return 1;\n",
  ),
};
const MINT_MONEY_SELFTEST_CLEAN = mmClass("  g() {\n    return this.#mintMoney.isLive(1);\n  }\n");
{
  const run = (form: string, src: string): string[] =>
    mintMoneyProblems(mintMoneyAccess(`${form}.ts`, src), MINT_MONEY_SELFTEST_SITES);
  const missed = Object.entries(MINT_MONEY_SELFTEST)
    .filter(([form, src]) => run(form, src).length === 0)
    .map(([form]) => form);
  const clean = run("clean", MINT_MONEY_SELFTEST_CLEAN);
  const n = Object.keys(MINT_MONEY_SELFTEST).length;
  if (missed.length > 0 || clean.length > 0) {
    fail(
      "assertion 6a self-test: the `#mintMoney` access rule " +
        (missed.length > 0 ? `no longer reports these planted forms: ${missed.join(", ")}` : "") +
        (clean.length > 0
          ? ` misreads the clean form (one bound factory write, one guard install, a direct call across a line break): ${clean.join("; ")}`
          : "") +
        ". Fix mintMoneyAccess / mintMoneyProblems in scripts/check-money-authority.ts until every MINT_MONEY_SELFTEST form is reported.",
    );
  } else {
    console.log(
      `check-money-authority: #mintMoney access rule self-test ${n}/${n} planted forms reported (${Object.keys(MINT_MONEY_SELFTEST).join(", ")}); clean form passes.`,
    );
  }
}

// === 6. The R4 handler is unreachable without the runtime capability =====
// A static scan cannot see every route to `execute` (structural typing; see
// assertion 5's aperture). The enforcement is a RUNTIME object: the runtime's
// registry refuses an R4_MONEY tool unless the call carries a single-use
// capability bound to its name + exact args, minted only by the runtime's
// ECMAScript-private minter, and only on the gate-decided paths below. This
// locks that structure in place (packages/runtime/src/money-capability.ts):
//   - the registry's handler map is `#tools` and `execute` consumes the
//     capability before any handler runs; the guard installs once;
//   - the runtime constructs the authority, installs its guard, and keeps the
//     minter `#mintMoney`, whose KIND is chosen at the mint site (F3-core
//     I3a): `mintMetered` (a grant-decided eager call, always with phase 1's
//     ticket) at exactly two sites — executeToolGated (after verify + gate +
//     prepare) and the loop registry wrapper (a decision the loop's gate view
//     recorded under a PRODUCED grant, prepared); `mintLate` (bound to late +
//     risk) at the same two; `mintHumanApproved` at exactly one — the
//     approval resume, under the consumed approval `takePaused` returned;
//   - `verifyGrantForTurn` pins the delegator to this runtime's identity and
//     registers each value it produces (the runtime twin of the type brand).
// Aperture: these four files, by source marker; the behaviour is proven by
// packages/runtime/src/__tests__/money-capability-{runtime,loop}.test.ts.
{
  const registry = readFile("packages/runtime/src/simple-tool-registry.ts") ?? "";
  const runtime = readFile("packages/runtime/src/motebit-runtime.ts") ?? "";
  const verifier = readFile("packages/runtime/src/grant-verifier.ts") ?? "";
  const capability = readFile("packages/runtime/src/money-capability.ts") ?? "";
  const access = mintMoneyAccess("packages/runtime/src/motebit-runtime.ts", runtime);
  const accessProblems = mintMoneyProblems(access, MINT_SITES);
  const checks: Array<[boolean, string]> = [
    [
      accessProblems.length === 0,
      `\`#mintMoney\` must be bound once, straight from the factory (the single statement \`this.#mintMoney = ${MINT_MONEY_FACTORY}(…);\` directly in the constructor body; no namespace/default/dynamic import of the module, no string naming the factory), read only as the receiver of a direct call \`this.#mintMoney.<method>(…)\` (plus the one \`this.toolRegistry.installMoneyGuard(this.#mintMoney.guard)\`), and mint only at the sites in MINT_SITES (2 mintMetered, 2 mintLate, 1 mintHumanApproved, each bound to its enclosing scope). Found:\n${accessProblems.map((v) => `  - ${v}`).join("\n")}\nFix: call \`this.#mintMoney.<method>(…)\` directly at a gate-decided site; a new site is a reviewed change to MINT_SITES`,
    ],
    [
      /readonly #tools = new Map/.test(registry) && !/private tools\b/.test(registry),
      "SimpleToolRegistry's handler map must be ECMAScript-private (`readonly #tools`) — a TS `private` map is readable by bracket access, handing out the money handler",
    ],
    [
      /guard\.isMoney\(entry\.definition\)[\s\S]{0,200}guard\.consume\([\s\S]{0,400}entry\.handler as CallAwareToolHandler/.test(
        registry,
      ),
      "SimpleToolRegistry.execute must consume the money capability (guard.isMoney → guard.consume) BEFORE the handler runs",
    ],
    [
      /readonly #mintMoney: Pick<[\s\S]{0,120}"mintMetered" \| "mintLate" \| "mintHumanApproved"/.test(
        runtime,
      ) &&
        !/#mintMoney\.mint\(/.test(runtime) &&
        !/\bmint\(name/.test(capability),
      "the money capability's KIND must be chosen at the mint site from the closure-private authority (`mintMetered` / `mintLate` / `mintHumanApproved`) — never a single kindless `mint`, never a caller label",
    ],
    [
      (runtime.match(/this\.#mintMoney\.mintMetered\(/g) ?? []).length === 2 &&
        (runtime.match(/\.mintMetered\([^;]*?\b(?:prepared|entry)\.ticket\s*,?\s*\)/g) ?? [])
          .length === 2,
      `every grant-decided EAGER mint must be metered and carry phase 1's ticket, at exactly 2 sites (executeToolGated, the loop wrapper) — found ${(runtime.match(/this\.#mintMoney\.mintMetered\(/g) ?? []).length} mintMetered site(s)`,
    ],
    [
      (runtime.match(/this\.#mintMoney\.mintLate\(/g) ?? []).length === 2,
      `every grant-decided LATE mint must be bound late (\`mintLate\`), at exactly 2 sites — found ${(runtime.match(/this\.#mintMoney\.mintLate\(/g) ?? []).length}`,
    ],
    [
      (runtime.match(/this\.#mintMoney\.mintHumanApproved\(/g) ?? []).length === 1 &&
        /approvedCallCapability:[\s\S]{0,600}takePaused\([\s\S]{0,300}this\.#mintMoney\.mintHumanApproved\(/.test(
          runtime,
        ),
      "only the approval resume (`approvedCallCapability`, under the consumed approval `takePaused` returned) may mint HUMAN-APPROVED — exactly 1 site",
    ],
    [
      /if \(ticket == null\) return refuse\("missing_ticket"\)/.test(capability),
      "the guard must refuse a metered capability with no ticket (`missing_ticket`) — a missing ticket never falls back to human-approved",
    ],
    [
      /if \(this\.#moneyGuard != null\) throw/.test(registry),
      "SimpleToolRegistry.installMoneyGuard must refuse a second install (code holding the registry must not replace the runtime's guard)",
    ],
    [
      /readonly #mintMoney:/.test(runtime) &&
        /this\.toolRegistry\.installMoneyGuard\(this\.#mintMoney\.guard\)/.test(runtime),
      "MotebitRuntime must build the money authority, install its guard on its registry, and keep the minter in the ECMAScript-private `#mintMoney`",
    ],
    [
      (runtime.match(/this\.#mintMoney\.mint(?:Metered|Late|HumanApproved)\(/g) ?? []).length === 5,
      `MotebitRuntime must mint the money capability only at the gate-decided sites (executeToolGated and the loop wrapper: metered + late; the approval resume: human-approved) — found ${(runtime.match(/this\.#mintMoney\.mint(?:Metered|Late|HumanApproved)\(/g) ?? []).length} of 5`,
    ],
    [
      /isProducedGrant\(ctx\.verifiedGrant\)/.test(runtime) &&
        /if \(!isProducedGrant\(grant\)\)/.test(runtime),
      "the loop's gate view and meter view must require a grant verifyGrantForTurn PRODUCED (isProducedGrant) — the VerifiedGrant brand is type-only and forgeable at runtime",
    ],
    [
      /if \(!grantDelegatorIs\(grant, options\.delegator\)\) return null;/.test(verifier) &&
        /produced\.add\(body\)/.test(verifier),
      "verifyGrantForTurn must pin the grant's delegator to the verifying runtime (grantDelegatorIs) and register what it produces",
    ],
    [
      /live\.delete\(cap\)/.test(capability),
      "the money capability must be single-use (consume deletes it)",
    ],
  ];
  for (const [ok, why] of checks) {
    if (!ok) {
      fail(
        `${why}. An R4_MONEY handler reachable without the runtime capability runs money with no ` +
          "verified grant (the structural-wrapper bypass). docs/doctrine/memory-never-confers-authority.md.",
      );
    }
  }
  if (checks.every(([ok]) => ok)) {
    console.log(
      "check-money-authority: runtime capability — 4 files checked (simple-tool-registry, " +
        "motebit-runtime, grant-verifier, money-capability): #tools private, capability consumed " +
        "before the handler, guard install-once, kind-at-mint (2 metered-with-ticket, 2 late, " +
        "1 human-approved site, each bound by AST to its enclosing scope; ticketless metered " +
        "refused; `#mintMoney` bound once from the factory, read only as a direct call receiver " +
        "and the one `.guard` install), produced-grant + delegator pinning.",
    );
  }
}

// === 7. A runtime that can verify a grant meters it durably ==============
// `identityPublicKeyHex` is what lets a runtime accept a standing grant (the
// grant's delegator is pinned to it) and so auto-execute R4 money. The money
// meter then needs a durable `grantSpendStore`: without one the runtime falls
// back to `InMemoryGrantSpendStore` and the grant's window and LIFETIME
// ceilings re-arm on every restart (#436 finding 6; the `motebit run` /
// `motebit serve` daemons shipped exactly this).
//
// WHAT FINDS SITES (assertion 5's type-aware program): a `new` or `super(...)`
// whose target resolves by type to `MotebitRuntime` — through aliases,
// renamed or namespace imports, and a dynamic-import destructure — and a `new`
// of a declared class that extends it (always UNRESOLVED: its constructor
// decides the config). NOT seen: mixins and intersection-typed constructors,
// generic factories (`new C()` with `C` a type parameter), `Reflect.construct`,
// union-typed and structurally typed constructors. Static site-finding cannot
// be closed; the structural guarantee belongs to runtime assembly, not here.
//
// HOW A CONFIG IS FOLLOWED (fail closed, for config-following only): an
// object literal; a call whose callee resolves (by symbol) to the real
// `cliRuntimeConfig` (apps/cli/src/sync-configured.ts: its first argument; the
// relay argument contributes nothing) or `daemonRuntimeConfig`
// (apps/cli/src/daemon.ts: its first argument, then its third argument when it
// is an object literal, merged after); and, inside a literal, spreads of
// object literals, `?:`, `&&`/`||`/`??`, parentheses and casts of those, and
// `undefined`/`null`/`false`. Each `?:`/logical branch is a separate possible
// shape. Any other callee, identifier, call spread or computed key is OPAQUE:
// it may set anything, so it erases any store before it. A site is held to the
// rule when any shape sets `identityPublicKeyHex`; the rule is that EVERY shape
// carries a `grantSpendStore` property whose value is not
// `undefined`/`void`/`null`. An opaque site passes only when every shape sets
// the store after the last opaque part; otherwise it is UNRESOLVED and FAILS,
// unless its site id is in UNRESOLVED_ALLOW below (empty; a stale entry fails).
// NOT decided: a value-level optional (`opts.store`, typed optional) counts as
// a store. NOT checked: whether a passed store is durable — that is proven by
// apps/cli/src/__tests__/daemon-grant-spend-store.test.ts. NOT held to the
// rule: a resolved site whose identity comes from `signingKeys` alone (the
// runtime derives its identity from them too); counted and printed.
{
  /**
   * Unresolved sites accepted on purpose, by site id (`<file>#<enclosing
   * declaration>#<ordinal>`, as the failure prints it), with the reason. Empty.
   */
  const UNRESOLVED_ALLOW: ReadonlyArray<{ site: string; reason: string }> = [];
  /** The audited config builders, by name → the file that must declare them. */
  const BUILDER_DECLS: Readonly<Record<string, string>> = {
    cliRuntimeConfig: "apps/cli/src/sync-configured.ts",
    daemonRuntimeConfig: "apps/cli/src/daemon.ts",
  };
  const MAX_SHAPES = 64;
  /** Which audited builder a call resolves to; set once the checker exists. */
  let builderOf: (call: ts.CallExpression) => "cli" | "daemon" | null = () => null;

  /** One possible config: its properties (value null = shorthand), and whether an opaque part was seen. */
  interface Shape {
    props: Map<string, ts.Expression | null>;
    opaque: boolean;
  }
  const empty = (): Shape => ({ props: new Map(), opaque: false });
  const unwrap = (e: ts.Expression): ts.Expression => {
    let cur = e;
    while (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isSatisfiesExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isTypeAssertionExpression(cur)
    ) {
      cur = cur.expression;
    }
    return cur;
  };
  const isNothing = (x: ts.Expression): boolean =>
    (ts.isIdentifier(x) && x.text === "undefined") ||
    x.kind === ts.SyntaxKind.NullKeyword ||
    x.kind === ts.SyntaxKind.FalseKeyword ||
    ts.isVoidExpression(x);
  const propName = (name: ts.PropertyName): string | null =>
    ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)
      ? name.text
      : null;
  /** Merge `next` into every shape in `acc`, in order (cross product of branches). */
  const merge = (acc: Shape[], next: Shape[]): Shape[] => {
    const out: Shape[] = [];
    for (const a of acc) {
      for (const n of next) {
        const props = new Map(a.props);
        if (n.opaque) props.delete("grantSpendStore"); // an opaque part may unset it
        for (const [k, v] of n.props) props.set(k, v);
        out.push({ props, opaque: a.opaque || n.opaque });
      }
    }
    return out.length > MAX_SHAPES ? [{ props: new Map(), opaque: true }] : out;
  };
  const OPAQUE: Shape[] = [{ props: new Map(), opaque: true }];
  /** The shapes a value spread into a config can contribute. */
  const spreadShapes = (e: ts.Expression): Shape[] => {
    const x = unwrap(e);
    if (isNothing(x)) return [empty()];
    if (ts.isObjectLiteralExpression(x)) return literalShapes(x);
    if (ts.isConditionalExpression(x))
      return [...spreadShapes(x.whenTrue), ...spreadShapes(x.whenFalse)];
    if (ts.isBinaryExpression(x)) {
      const op = x.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken) return [empty(), ...spreadShapes(x.right)];
      if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
        return [...spreadShapes(x.left), ...spreadShapes(x.right)];
      }
    }
    return OPAQUE;
  };
  const literalShapes = (lit: ts.ObjectLiteralExpression): Shape[] => {
    let acc: Shape[] = [empty()];
    for (const p of lit.properties) {
      if (ts.isPropertyAssignment(p) && propName(p.name) !== null) {
        const one = empty();
        one.props.set(propName(p.name)!, p.initializer);
        acc = merge(acc, [one]);
      } else if (ts.isShorthandPropertyAssignment(p)) {
        const one = empty();
        one.props.set(p.name.text, null);
        acc = merge(acc, [one]);
      } else if (ts.isSpreadAssignment(p)) {
        acc = merge(acc, spreadShapes(p.expression));
      } else {
        acc = merge(acc, OPAQUE); // computed key, accessor, method
      }
    }
    return acc;
  };
  /** The shapes of a `new MotebitRuntime(` / `super(` first argument. */
  const configShapes = (arg: ts.Expression | undefined): Shape[] => {
    if (arg == null) return OPAQUE;
    const x = unwrap(arg);
    if (ts.isObjectLiteralExpression(x)) return literalShapes(x);
    const builder = ts.isCallExpression(x) ? builderOf(x) : null;
    if (builder === null || !ts.isCallExpression(x)) return OPAQUE;
    const first = x.arguments[0];
    let acc = first == null ? [empty()] : spreadShapes(first);
    // cliRuntimeConfig's relay argument contributes nothing; daemonRuntimeConfig
    // merges its third argument (`{ grantSpendStore }`) after the base.
    const third = x.arguments[2];
    if (builder === "daemon" && third != null) acc = merge(acc, spreadShapes(third));
    return acc;
  };
  const hasStore = (s: Shape): boolean => {
    if (!s.props.has("grantSpendStore")) return false;
    const v = s.props.get("grantSpendStore");
    return v === null || v === undefined || !isNothing(unwrap(v));
  };

  if (SCAN === null) {
    fail(
      "assertion 7: the type-aware program from assertion 5 was not built; cannot find runtime sites.",
    );
  } else {
    const { program, files } = SCAN;
    const checker = program.getTypeChecker();
    builderOf = (call) => {
      let sym = checker.getSymbolAtLocation(call.expression);
      if (sym != null && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
      if (sym == null) return null;
      const name = sym.getName();
      const declFile = BUILDER_DECLS[name];
      if (declFile === undefined) return null;
      const real = (sym.getDeclarations() ?? []).some(
        (d) =>
          ts.isFunctionDeclaration(d) &&
          d.getSourceFile().fileName.endsWith(declFile) &&
          d.getSourceFile().fileName === resolve(ROOT, declFile),
      );
      if (!real) return null;
      return name === "cliRuntimeConfig" ? "cli" : "daemon";
    };
    const RUNTIME_DECL = /packages\/runtime\/(src|dist)\/motebit-runtime\.(d\.)?ts$/;
    const isRuntimeSymbol = (sym: ts.Symbol | undefined): boolean =>
      sym != null &&
      sym.getName() === "MotebitRuntime" &&
      (sym.getDeclarations() ?? []).some((d) => RUNTIME_DECL.test(d.getSourceFile().fileName));
    /** "runtime" for MotebitRuntime itself, "subclass" for a class deriving from it. */
    const classify = (type: ts.Type, depth = 0): "runtime" | "subclass" | null => {
      if (isRuntimeSymbol(type.getSymbol())) return "runtime";
      if (depth > 8 || !(type.flags & ts.TypeFlags.Object)) return null;
      if (!((type as ts.ObjectType).objectFlags & ts.ObjectFlags.ClassOrInterface)) return null;
      for (const base of checker.getBaseTypes(type as ts.InterfaceType)) {
        if (classify(base, depth + 1) !== null) return "subclass";
      }
      return null;
    };
    let sites = 0;
    let identitySites = 0;
    let keysOnlyUnmetered = 0;
    const violations: string[] = [];
    const unresolved: Array<{ site: string; where: string; why: string }> = [];
    const check = (site: string, where: string, arg: ts.Expression | undefined): void => {
      sites++;
      const shapes = configShapes(arg);
      const storeEverywhere = shapes.every(hasStore);
      if (storeEverywhere) {
        if (shapes.some((s) => s.props.has("identityPublicKeyHex"))) identitySites++;
        return;
      }
      if (shapes.some((s) => s.opaque)) {
        unresolved.push({ site, where, why: "its config is not followed to a store" });
        return;
      }
      if (shapes.some((s) => s.props.has("identityPublicKeyHex"))) {
        identitySites++;
        violations.push(where);
      } else if (shapes.some((s) => s.props.has("signingKeys"))) {
        keysOnlyUnmetered++;
      }
    };
    for (const rel of files) {
      const sf = program.getSourceFile(resolve(ROOT, rel));
      if (sf == null) continue;
      const at = (n: ts.Node): string =>
        `${rel}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
      // A site id that survives line drift: the nearest named enclosing
      // declaration, plus the site's ordinal within it.
      const ordinals = new Map<string, number>();
      const siteId = (n: ts.Node): string => {
        let scope = "<module>";
        for (let a: ts.Node | undefined = n.parent; a != null; a = a.parent) {
          const named = a as ts.Node & { name?: ts.Node };
          if (
            (ts.isFunctionDeclaration(a) ||
              ts.isMethodDeclaration(a) ||
              ts.isClassDeclaration(a) ||
              ts.isVariableDeclaration(a) ||
              ts.isPropertyDeclaration(a)) &&
            named.name != null &&
            ts.isIdentifier(named.name)
          ) {
            scope = named.name.text;
            break;
          }
          if (ts.isConstructorDeclaration(a)) {
            scope = "constructor";
            break;
          }
        }
        const k = (ordinals.get(scope) ?? 0) + 1;
        ordinals.set(scope, k);
        return `${rel}#${scope}#${k}`;
      };
      const visit = (node: ts.Node): void => {
        if (ts.isNewExpression(node)) {
          const kind = classify(checker.getTypeAtLocation(node));
          if (kind === "runtime") check(siteId(node), at(node), node.arguments?.[0]);
          else if (kind === "subclass") {
            sites++;
            unresolved.push({
              site: siteId(node),
              where: at(node),
              why: "it constructs a subclass of MotebitRuntime",
            });
          }
        } else if (
          ts.isCallExpression(node) &&
          node.expression.kind === ts.SyntaxKind.SuperKeyword
        ) {
          const cls = ts.findAncestor(
            node,
            (a) => ts.isClassDeclaration(a) || ts.isClassExpression(a),
          );
          const base = cls?.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)
            ?.types[0];
          if (base != null && classify(checker.getTypeAtLocation(base)) === "runtime") {
            check(siteId(node), at(node), node.arguments[0]);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    const allowed = new Set(UNRESOLVED_ALLOW.map((a) => a.site));
    const failing = unresolved.filter((u) => !allowed.has(u.site));
    const stale = UNRESOLVED_ALLOW.filter((a) => !unresolved.some((u) => u.site === a.site));
    if (violations.length > 0) {
      fail(
        `assertion 7: ${violations.length} \`new MotebitRuntime(\` site(s) set \`identityPublicKeyHex\` ` +
          `(so a standing grant authorizes R4 spending) but do not pass a \`grantSpendStore\` store on ` +
          `every branch, so the money meter falls back to the in-memory store and the grant's lifetime ` +
          `ceiling re-arms on restart:\n  ` +
          violations.join("\n  ") +
          "\nFix: pass the persistent store (`grantSpendStore: moteDb.grantSpendStore`, the " +
          "`SqliteGrantSpendStore` from `@motebit/persistence`) on every branch, as " +
          "`apps/cli/src/runtime-factory.ts` and `daemonRuntimeConfig` in `apps/cli/src/daemon.ts` do.",
      );
    }
    if (failing.length > 0) {
      fail(
        `assertion 7: ${failing.length} MotebitRuntime site(s) are UNRESOLVED (config-following fails closed):\n  ` +
          failing.map((u) => `${u.where} [${u.site}] — ${u.why}`).join("\n  ") +
          "\nFix: inline the config at the call (an object literal, or `cliRuntimeConfig({...}, relay)`), " +
          "or pass `grantSpendStore` explicitly after the last spread. Only if neither is possible, add " +
          "the bracketed site id with a reason to UNRESOLVED_ALLOW in scripts/check-money-authority.ts.",
      );
    }
    if (stale.length > 0) {
      fail(
        `assertion 7: UNRESOLVED_ALLOW names site(s) that are not unresolved: ${stale.map((s) => s.site).join(", ")}. ` +
          "Fix: remove the stale entry from scripts/check-money-authority.ts.",
      );
    }
    if (violations.length === 0 && failing.length === 0 && stale.length === 0) {
      console.log(
        `check-money-authority: durable grant metering — ${files.length} source files type-checked ` +
          `(.ts/.tsx under packages/*/src, apps/*/src, services/*/src; tests excluded), ${sites} ` +
          `MotebitRuntime site(s) — \`new\`/\`super\` whose target resolves by type to MotebitRuntime ` +
          `(aliases, renamed/namespace imports, dynamic-import destructure) and \`new\` of a declared ` +
          `subclass (UNRESOLVED): ${identitySites} set identityPublicKeyHex and all ${identitySites} pass ` +
          `a grantSpendStore on every branch; ${unresolved.length} unresolved ` +
          `(${UNRESOLVED_ALLOW.length} allowlisted). Config followed through object literals, the ` +
          `symbol-resolved cliRuntimeConfig (first arg) / daemonRuntimeConfig (first + third arg), ` +
          `literal spreads, ?:, &&/||/??, casts; any other config part is opaque and fails closed. ` +
          `NOT seen: mixins/intersection constructors, generic factories, Reflect.construct, ` +
          `union-typed and structurally typed constructors. NOT decided: a value-level optional ` +
          `store (opts.store). NOT checked: durability of a passed store. NOT held to this rule: ` +
          `${keysOnlyUnmetered} site(s) whose identity comes from signingKeys alone and that pass no ` +
          `grantSpendStore.`,
      );
    }
  }
}

if (failed) {
  process.exit(1);
}
console.log(
  "✓ check-money-authority: R4 standing-authority block present + ordered after the trust switch; " +
    "delegate_to_agent declares explicit riskHint (R4 on payment rail); verifiedGrant has a single " +
    "audited producer; executeGrantedDelegation re-composes the R4 AND (fail-closed verify + scope + meter-wrapped builder); " +
    "every tool-registry execute is a sanctioned gated site; an R4_MONEY handler is unreachable " +
    "without the runtime money capability; every runtime site found by type whose config sets identityPublicKeyHex passes a grantSpendStore on every branch (an unfollowable config fails closed).",
);
