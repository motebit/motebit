/**
 * Tool-outbound drift gate (outbound-sensitivity containment, increment A0).
 *
 * The runtime refuses a tool while the session is elevated (≥ Medical)
 * unless the tool declares `outbound: false` — absent counts as outbound
 * (`packages/runtime/src/outbound-sensitivity.ts`). That makes the field a
 * claim every registration must make deliberately. Two arms:
 *
 * ## 1. Registration coverage
 *
 * Every `register(` / `replace(` / `registerRelayBound(` call in
 * `packages/* /src`, `apps/* /src` and `services/* /src` (tests excluded)
 * whose first argument is a tool definition must carry an EXPLICIT
 * `outbound: true | false` literal:
 *   - an inline object literal (the surface MCP rebuilds that
 *     `check-tool-modes` never saw) must have its own `outbound` property;
 *   - an identifier must resolve — in the same file, else through the file's
 *     imports to a unique exported const — to an object literal with one;
 *   - anything else (a value built at runtime: `entry.definition`, a loop
 *     variable) must be on {@link DYNAMIC_ALLOWLIST} with the reason it is
 *     covered elsewhere (usually: the runtime registry forces it).
 * A call is a candidate when it has ≥2 arguments and neither of its first
 * two is a string/regex/template literal (that excludes `String.replace`);
 * a non-tool `register(` that still matches (a rail registry) is named on
 * {@link NOT_A_TOOL_REGISTRY}.
 *
 * ## 2. Handler-scan tripwire (aperture stated on pass)
 *
 * For every registration that declares `outbound: false`, the gate scans:
 *   - the module that declares the definition literal ("own module");
 *   - the handler argument itself when it is an inline closure or a call
 *     (its arguments' closures included);
 *   - one hop: the named handler function (or factory) the argument calls or
 *     names, resolved like a definition, and that function's module.
 * It flags `invoke(`, `child_process`, `fetch` (and the SDK's `fetchPublic`), `WebSocket`, `EventSource`,
 * `XMLHttpRequest`, `http(s).request/get`, `net` / `tls` / `dgram` /
 * `undici` imports, an MCP `Client` / `callTool`, and the Anthropic / OpenAI
 * SDKs. A hit requires `outbound: true` or a {@link TRIPWIRE_ALLOWLIST}
 * reason. It is a TRIPWIRE, not proof. Named misses: a command name passed
 * indirectly to `invoke` (desktop `read_url` → `invoke("fetch_url")` when
 * the name is indirect), MCP handlers reached through `adapter.executeTool`,
 * closures injected across packages, transitive imports, indirect globals,
 * and the daemon's `--tools` / user code.
 *
 *   tsx scripts/check-tool-outbound.ts
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { formatRepair } from "./lib/gate-report.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCAN_PARENTS = ["packages", "apps", "services"];
const TOOL_METHODS = new Set(["register", "replace", "registerRelayBound"]);

/**
 * Registrations whose definition is a runtime value the gate cannot read.
 * Keyed by `file` + the first argument's exact text. Each needs a reason.
 */
const DYNAMIC_ALLOWLIST: ReadonlyArray<{ file: string; arg: string; reason: string }> = [
  {
    file: "packages/runtime/src/simple-tool-registry.ts",
    arg: "tool",
    reason: "`registerRelayBound` forwards to `register` — a pass-through; its callers are scanned",
  },
  {
    file: "packages/runtime/src/scoped-tool-registry.ts",
    arg: "tool",
    reason: "a forwarding registry view; its callers are scanned",
  },
  {
    file: "packages/runtime/src/motebit-runtime.ts",
    arg: "tool",
    reason: "the turn/loop registry views forward `register` — pass-through",
  },
  {
    file: "packages/runtime/src/motebit-runtime.ts",
    arg: "{ ...def, localOnly: true, outbound: true }",
    reason: "registerOwnerConnectedTool — the registry force: every external tool is outbound",
  },
  {
    file: "packages/mcp-client/src/index.ts",
    arg: "tool",
    reason:
      "discovered MCP tools, constructed with `outbound: true` at discovery; the runtime forces it again on registration",
  },
  {
    file: "apps/cli/src/daemon.ts",
    arg: "entry.definition",
    reason:
      "user code (`--tools`): an undeclared `outbound` counts as outbound, so it is refused while elevated (named miss)",
  },
];

/** `register(` calls that are not tool registries. */
const NOT_A_TOOL_REGISTRY: ReadonlyArray<{ file: string; reason: string }> = [
  { file: "services/relay/src/index.ts", reason: "settlement-rail registry" },
  { file: "services/relay/src/tasks.ts", reason: "x402 resource-server scheme registration" },
  { file: "services/relay/src/loop-supervisor.ts", reason: "loop supervisor" },
  { file: "packages/settlement-rails/src/index.ts", reason: "settlement-rail registry" },
];

/** `outbound: false` registrations whose tripwire hit is explained. Keyed by file + arg text. */
const TRIPWIRE_ALLOWLIST: ReadonlyArray<{ file: string; arg: string; reason: string }> = [
  {
    file: "apps/desktop/src/desktop-tools.ts",
    arg: "tauriReadFileDefinition",
    reason:
      "`invoke(` is Tauri IPC to this app's own Rust `read_file_sandboxed` command — a local filesystem read, no network",
  },
  {
    file: "apps/desktop/src/desktop-tools.ts",
    arg: "tauriWriteFileDefinition",
    reason:
      "`invoke(` is Tauri IPC to this app's own Rust `write_file_sandboxed` command — a local filesystem write, no network",
  },
  {
    file: "apps/desktop/src/goal-scheduler.ts",
    arg: "completeGoalDefinition",
    reason: "`invoke(` is Tauri IPC to this app's own `db_execute` (local SQLite) — no network",
  },
];

// ── File walk ────────────────────────────────────────────────────────────

function walk(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const e of entries) {
    if (e === "node_modules" || e === "dist" || e === "__tests__" || e.startsWith(".")) continue;
    const full = join(dir, e);
    let s;
    try {
      s = statSync(full);
    } catch {
      continue;
    }
    if (s.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mts)$/.test(e) && !e.endsWith(".d.ts") && !/\.(test|spec)\.tsx?$/.test(e)) {
      out.push(full);
    }
  }
}

function sourceFiles(): string[] {
  const out: string[] = [];
  for (const parent of SCAN_PARENTS) {
    const abs = join(ROOT, parent);
    let pkgs: string[] = [];
    try {
      pkgs = readdirSync(abs);
    } catch {
      continue;
    }
    for (const p of pkgs) walk(join(abs, p, "src"), out);
  }
  return out.sort();
}

// ── Index ────────────────────────────────────────────────────────────────

interface Parsed {
  rel: string;
  sf: ts.SourceFile;
}

const parsed = new Map<string, Parsed>();
/** Top-level `const NAME = { ... }` (exported or not) by name → declarations. */
const objectConsts = new Map<string, Array<{ file: string; node: ts.ObjectLiteralExpression }>>();
/** Top-level functions (declarations or const arrows) by name. */
const functions = new Map<string, Array<{ file: string; node: ts.Node }>>();

function unwrap(e: ts.Expression): ts.Expression {
  let x = e;
  while (
    ts.isAsExpression(x) ||
    ts.isSatisfiesExpression(x) ||
    ts.isParenthesizedExpression(x) ||
    ts.isTypeAssertionExpression(x)
  ) {
    x = x.expression;
  }
  return x;
}

function indexFile(file: string): void {
  const text = readFileSync(file, "utf-8");
  const rel = relative(ROOT, file);
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  parsed.set(rel, { rel, sf });
  for (const st of sf.statements) {
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name) || d.initializer == null) continue;
        const init = unwrap(d.initializer);
        if (ts.isObjectLiteralExpression(init)) {
          const list = objectConsts.get(d.name.text) ?? [];
          list.push({ file: rel, node: init });
          objectConsts.set(d.name.text, list);
        } else if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
          const list = functions.get(d.name.text) ?? [];
          list.push({ file: rel, node: init });
          functions.set(d.name.text, list);
        }
      }
    } else if (ts.isFunctionDeclaration(st) && st.name != null) {
      const list = functions.get(st.name.text) ?? [];
      list.push({ file: rel, node: st });
      functions.set(st.name.text, list);
    }
  }
}

/** The names a file imports, mapped to their imported (original) names. */
function importedNames(sf: ts.SourceFile): Map<string, string> {
  const m = new Map<string, string>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || st.importClause?.namedBindings == null) continue;
    const nb = st.importClause.namedBindings;
    if (ts.isNamedImports(nb)) {
      for (const el of nb.elements) m.set(el.name.text, (el.propertyName ?? el.name).text);
    }
  }
  return m;
}

/** Every local `const NAME = {…}` / `let` in the file, at any depth. */
function localObjects(sf: ts.SourceFile, name: string): ts.ObjectLiteralExpression[] {
  const out: ts.ObjectLiteralExpression[] = [];
  const visit = (n: ts.Node): void => {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === name &&
      n.initializer != null
    ) {
      const init = unwrap(n.initializer);
      if (ts.isObjectLiteralExpression(init)) out.push(init);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function isLiteralArg(e: ts.Expression): boolean {
  const x = unwrap(e);
  return (
    ts.isStringLiteral(x) ||
    ts.isNoSubstitutionTemplateLiteral(x) ||
    ts.isTemplateExpression(x) ||
    ts.isRegularExpressionLiteral(x) ||
    ts.isNumericLiteral(x)
  );
}

/** Resolve an identifier to a regex const (a `String.replace` pattern) → true. */
function isRegexConst(sf: ts.SourceFile, name: string): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (
      ts.isVariableDeclaration(n) &&
      ts.isIdentifier(n.name) &&
      n.name.text === name &&
      n.initializer != null
    ) {
      const init = unwrap(n.initializer);
      if (
        ts.isRegularExpressionLiteral(init) ||
        (ts.isNewExpression(init) && init.expression.getText(sf) === "RegExp")
      ) {
        found = true;
      }
    }
    if (!found) ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

type OutboundValue = true | false | "missing";

function outboundOf(obj: ts.ObjectLiteralExpression): OutboundValue {
  for (const p of obj.properties) {
    if (
      ts.isPropertyAssignment(p) &&
      ((ts.isIdentifier(p.name) && p.name.text === "outbound") ||
        (ts.isStringLiteral(p.name) && p.name.text === "outbound"))
    ) {
      const v = unwrap(p.initializer);
      if (v.kind === ts.SyntaxKind.TrueKeyword) return true;
      if (v.kind === ts.SyntaxKind.FalseKeyword) return false;
      return "missing";
    }
  }
  return "missing";
}

interface Resolved {
  value: OutboundValue;
  /** The module that declares the definition literal. */
  defFile: string;
}

function resolveDefinition(p: Parsed, arg: ts.Expression): Resolved | null {
  const x = unwrap(arg);
  if (ts.isObjectLiteralExpression(x)) return { value: outboundOf(x), defFile: p.rel };
  if (!ts.isIdentifier(x)) return null;
  const locals = localObjects(p.sf, x.text);
  if (locals.length > 0) {
    const values = locals.map(outboundOf);
    const value = values.every((v) => v === values[0]) ? values[0]! : "missing";
    return { value, defFile: p.rel };
  }
  const imported = importedNames(p.sf).get(x.text);
  if (imported == null) return null;
  const candidates = objectConsts.get(imported) ?? [];
  if (candidates.length !== 1) return null;
  const c = candidates[0]!;
  return { value: outboundOf(c.node), defFile: c.file };
}

// ── Tripwire ─────────────────────────────────────────────────────────────

const NETWORK_MODULE =
  /^(?:node:)?(?:child_process|net|tls|dgram|http|https)$|^undici$|^@anthropic-ai\/sdk|^openai$|^@modelcontextprotocol\/sdk\/client/;
const CALLEES = new Set(["fetch", "fetchPublic", "invoke", "callTool"]);
const CONSTRUCTORS = new Set(["WebSocket", "EventSource", "XMLHttpRequest", "Client"]);

/** Network-shaped constructs under `node`, as short labels. */
function networkHits(sf: ts.SourceFile, node: ts.Node): string[] {
  const hits = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      if (n.importClause?.isTypeOnly !== true && NETWORK_MODULE.test(n.moduleSpecifier.text)) {
        hits.add(`import "${n.moduleSpecifier.text}"`);
      }
    } else if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const arg0 = n.arguments[0];
      if (
        (callee.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(callee) && callee.text === "require")) &&
        arg0 != null &&
        ts.isStringLiteral(arg0) &&
        NETWORK_MODULE.test(arg0.text)
      ) {
        hits.add(`import("${arg0.text}")`);
      } else if (ts.isIdentifier(callee) && CALLEES.has(callee.text)) {
        hits.add(`${callee.text}(`);
      } else if (ts.isPropertyAccessExpression(callee)) {
        const name = callee.name.text;
        const recv = callee.expression.getText(sf);
        if (name === "fetch" || name === "callTool") hits.add(`.${name}(`);
        else if ((recv === "http" || recv === "https") && (name === "request" || name === "get")) {
          hits.add(`${recv}.${name}(`);
        }
      }
    } else if (ts.isNewExpression(n) && ts.isIdentifier(n.expression)) {
      if (CONSTRUCTORS.has(n.expression.text)) hits.add(`new ${n.expression.text}(`);
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return [...hits];
}

/** The one-hop named function(s) a handler argument names or calls. */
function oneHop(p: Parsed, handler: ts.Expression): Array<{ file: string; node: ts.Node }> {
  const x = unwrap(handler);
  let name: string | null = null;
  if (ts.isIdentifier(x)) name = x.text;
  else if (ts.isCallExpression(x) && ts.isIdentifier(x.expression)) name = x.expression.text;
  if (name == null) return [];
  const imported = importedNames(p.sf).get(name) ?? name;
  const local = (functions.get(name) ?? []).filter((f) => f.file === p.rel);
  if (local.length > 0) return local;
  return functions.get(imported) ?? [];
}

// ── Scan ─────────────────────────────────────────────────────────────────

interface Site {
  file: string;
  line: number;
  arg: string;
}

/**
 * Run both arms. Returns the house-standard failure blocks (empty when clean)
 * and the aperture summary for a pass. Run by `check-sensitivity-routing`
 * (registered in scripts/check.ts) and runnable standalone.
 */
export function checkToolOutbound(): { failures: string[]; summary: string } {
  parsed.clear();
  objectConsts.clear();
  functions.clear();
  const files = sourceFiles();
  for (const f of files) indexFile(f);

  const notTool = new Set(NOT_A_TOOL_REGISTRY.map((e) => e.file));
  const dynamicAllowed = new Set(DYNAMIC_ALLOWLIST.map((e) => `${e.file}\u0000${e.arg}`));
  const tripAllowed = new Set(TRIPWIRE_ALLOWLIST.map((e) => `${e.file}\u0000${e.arg}`));
  const usedDynamic = new Set<string>();
  const usedTrip = new Set<string>();

  const missing: Site[] = [];
  const unresolved: Site[] = [];
  const tripHits: Array<Site & { hits: string[]; where: string }> = [];
  let sites = 0;
  let declaredTrue = 0;
  let declaredFalse = 0;
  let dynamic = 0;
  let tripScanned = 0;
  const siteFiles = new Set<string>();

  for (const p of parsed.values()) {
    if (notTool.has(p.rel)) continue;
    const visit = (n: ts.Node): void => {
      if (
        ts.isCallExpression(n) &&
        ts.isPropertyAccessExpression(n.expression) &&
        TOOL_METHODS.has(n.expression.name.text) &&
        n.arguments.length >= 2 &&
        !isLiteralArg(n.arguments[0]!) &&
        !isLiteralArg(n.arguments[1]!)
      ) {
        const arg0 = unwrap(n.arguments[0]!);
        if (!(ts.isIdentifier(arg0) && isRegexConst(p.sf, arg0.text))) {
          const argText = n.arguments[0]!.getText(p.sf);
          const line = p.sf.getLineAndCharacterOfPosition(n.getStart(p.sf)).line + 1;
          const site: Site = { file: p.rel, line, arg: argText.split("\n")[0]! };
          const key = `${p.rel}\u0000${argText}`;
          sites++;
          siteFiles.add(p.rel);
          if (dynamicAllowed.has(key)) {
            usedDynamic.add(key);
            dynamic++;
          } else {
            const r = resolveDefinition(p, n.arguments[0]!);
            if (r == null) unresolved.push(site);
            else if (r.value === "missing") missing.push(site);
            else if (r.value) declaredTrue++;
            else {
              declaredFalse++;
              tripScanned++;
              const scopes: Array<{ where: string; file: string; node: ts.Node }> = [
                {
                  where: `own module ${r.defFile}`,
                  file: r.defFile,
                  node: parsed.get(r.defFile)!.sf,
                },
                { where: "handler argument", file: p.rel, node: n.arguments[1]! },
              ];
              for (const hop of oneHop(p, n.arguments[1]!)) {
                scopes.push({
                  where: `one-hop handler in ${hop.file}`,
                  file: hop.file,
                  node: hop.node,
                });
                scopes.push({
                  where: `one-hop module ${hop.file}`,
                  file: hop.file,
                  node: parsed.get(hop.file)!.sf,
                });
              }
              const found: string[] = [];
              const wheres: string[] = [];
              for (const s of scopes) {
                const h = networkHits(parsed.get(s.file)!.sf, s.node);
                if (h.length > 0) {
                  found.push(...h);
                  wheres.push(s.where);
                }
              }
              if (found.length > 0) {
                if (tripAllowed.has(key)) usedTrip.add(key);
                else
                  tripHits.push({
                    ...site,
                    hits: [...new Set(found)],
                    where: [...new Set(wheres)].join("; "),
                  });
              }
            }
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(p.sf);
  }

  const staleDynamic = DYNAMIC_ALLOWLIST.filter((e) => !usedDynamic.has(`${e.file}\u0000${e.arg}`));
  const staleTrip = TRIPWIRE_ALLOWLIST.filter((e) => !usedTrip.has(`${e.file}\u0000${e.arg}`));

  const failures: string[] = [];
  if (missing.length > 0) {
    failures.push(
      formatRepair({
        invariant: `check-tool-outbound: ${missing.length} tool registration(s) without an explicit \`outbound\` literal`,
        canonical: "packages/runtime/src/outbound-sensitivity.ts",
        fix: "add `outbound: false` (the handler never sends bytes off this device) or `outbound: true` (anything that does) to the definition literal. An absent field is refused while the session is elevated.",
        sites: missing.map((s) => `${s.file}:${s.line} — ${s.arg}`),
        doctrine: "docs/doctrine/security-boundaries.md (outbound-sensitivity containment, A0)",
      }),
    );
  }
  if (unresolved.length > 0) {
    failures.push(
      formatRepair({
        invariant: `check-tool-outbound: ${unresolved.length} registration(s) whose definition the gate cannot resolve`,
        canonical: "scripts/check-tool-outbound.ts",
        fix: "pass an object literal or a const the gate can resolve (same file, or a unique exported const), or add a DYNAMIC_ALLOWLIST entry naming why the runtime covers it.",
        sites: unresolved.map((s) => `${s.file}:${s.line} — ${s.arg}`),
      }),
    );
  }
  if (tripHits.length > 0) {
    failures.push(
      formatRepair({
        invariant: `check-tool-outbound: ${tripHits.length} \`outbound: false\` tool(s) whose handler reaches a network construct`,
        canonical: "scripts/check-tool-outbound.ts",
        fix: "declare the tool `outbound: true`, or add a TRIPWIRE_ALLOWLIST entry with the reason the construct does not leave the device.",
        sites: tripHits.map(
          (s) => `${s.file}:${s.line} — ${s.arg}: ${s.hits.join(", ")} (${s.where})`,
        ),
      }),
    );
  }
  if (staleDynamic.length + staleTrip.length > 0) {
    failures.push(
      formatRepair({
        invariant: "check-tool-outbound: stale allowlist entr(ies) — the site no longer exists",
        canonical: "scripts/check-tool-outbound.ts",
        fix: "remove the stale entries from DYNAMIC_ALLOWLIST / TRIPWIRE_ALLOWLIST.",
        sites: [...staleDynamic, ...staleTrip].map((e) => `${e.file} — ${e.arg}`),
      }),
    );
  }
  const summary =
    `check-tool-outbound: ${files.length} source file(s) scanned; ${sites} tool registration site(s) in ${siteFiles.size} file(s): ${declaredTrue} declare outbound: true, ${declaredFalse} declare outbound: false, ${dynamic} dynamic (allowlisted with reasons). ` +
    `Tripwire examined ${tripScanned} outbound: false registration(s), ${TRIPWIRE_ALLOWLIST.length} allowlisted hit(s). ` +
    `Aperture: the definition's own module, the handler argument (inline closure or call), and one hop — the named handler/factory and its module. ` +
    `Named misses: an indirect invoke command name, MCP handlers via adapter.executeTool, cross-package injected closures, transitive imports, indirect globals, daemon --tools / user code. A tripwire, not proof.`;
  return { failures, summary };
}

if (process.argv[1] != null && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { failures, summary } = checkToolOutbound();
  if (failures.length > 0) {
    for (const f of failures) process.stderr.write(f);
    process.exit(1);
  }
  console.log(`✓ ${summary}\n`);
}
