/**
 * Tool-outbound drift gate (outbound-sensitivity containment, increment A0).
 *
 * The runtime refuses a tool while the session is elevated (≥ Medical)
 * unless the tool declares `outbound: false` — absent counts as outbound
 * (`packages/runtime/src/outbound-sensitivity.ts`). That makes the field a
 * claim every registration must make deliberately. Two arms, plus self-tests
 * that run first on synthetic sources (a gate that cannot see a form it
 * claims to cover fails itself).
 *
 * ## 1. Registration coverage (conservative)
 *
 * A REGISTRATION SITE in `packages/* /src`, `apps/* /src`, `services/* /src`
 * (tests excluded) is any call of a `register` / `replace` /
 * `registerRelayBound` member — by property access OR element access
 * (`reg["register"](…)`) — with ≥2 arguments, neither of the first two a
 * string/regex/template literal (that excludes `String.replace`), and a first
 * argument that is not a regex const. Its definition passes only when it is:
 *   - a plain object literal with an `outbound: true | false` literal and NO
 *     spread or computed key AFTER it (last write wins, so `{ outbound:
 *     false, ...base }` is unknown); or
 *   - an identifier that resolves, SCOPE-AWARE, to a `const` object literal of
 *     that shape: the nearest enclosing declaration wins, a parameter / loop
 *     variable / `let` of that name makes it unresolvable (never an unrelated
 *     same-name object elsewhere), and an import resolves only into the module
 *     it names; a mutation of the const's `outbound` (from any module) makes it unknown.
 * Anything else fails unless on {@link DYNAMIC_ALLOWLIST} with a reason.
 *
 * An ALIAS SITE — a `register` / `registerRelayBound` / `replace` member
 * taken WITHOUT being called (`.bind` / `.call` / `.apply`, an assignment, a
 * destructure) — hides its registrations from arm 1, so each fails unless on
 * {@link ALIAS_ALLOWLIST} with a reason.
 *
 * ## 2. Handler-scan tripwire (aperture stated on pass)
 *
 * For every registration declaring `outbound: false`, the gate scans the
 * definition's own module, the handler argument (inline closure or call, its
 * argument closures included), and one hop — the named handler / factory it
 * names or calls, resolved like a definition — and that function's module.
 * It flags `invoke(` (also under a renamed import, and as a member call
 * `x.invoke(` — label `.invoke(`), `fetch(` / `fetchPublic(`, `callTool(`, `new
 * WebSocket/EventSource/XMLHttpRequest/Client(`, `http(s).request/get(`, and
 * imports of child_process / net / tls / dgram / http(s) / undici / the
 * Anthropic and OpenAI SDKs / the MCP client. A hit requires `outbound: true`
 * or a {@link TRIPWIRE_ALLOWLIST} entry for that (file, argument,
 * CONSTRUCT) — allowlisting `invoke(` never exempts `fetch(`. It is a
 * TRIPWIRE, not proof. Named misses: an indirect `invoke` command name, MCP
 * handlers reached through `adapter.executeTool`, closures injected across
 * packages, transitive imports, indirect globals, daemon `--tools` / user code,
 * a handler from a property-call factory (`helpers.mk()`: its argument
 * closures are scanned, its body is not), and a definition mutated through a
 * local alias or a re-export. Mutation of a definition const is detected in
 * its own module, in every module importing it by name, and through a
 * namespace member (`ns.def.outbound = …`, conservatively by name).
 *
 *   tsx scripts/check-tool-outbound.ts
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

import { formatRepair } from "./lib/gate-report.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCAN_PARENTS = ["packages", "apps", "services"];
const TOOL_METHODS = new Set(["register", "replace", "registerRelayBound"]);

interface AllowEntry {
  file: string;
  arg: string;
  reason: string;
}
interface TripAllowEntry extends AllowEntry {
  /** The construct label exactly as the tripwire prints it (`invoke(`, `fetch(`, …). */
  construct: string;
}
interface Config {
  dynamic: readonly AllowEntry[];
  alias: readonly AllowEntry[];
  trip: readonly TripAllowEntry[];
  notToolFiles: readonly string[];
}

/** Registrations whose definition is a runtime value the gate cannot read. */
const DYNAMIC_ALLOWLIST: readonly AllowEntry[] = [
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

/** Member aliases of a registry method. Keyed by file + the alias expression's text. */
const ALIAS_ALLOWLIST: readonly AllowEntry[] = [
  {
    file: "packages/runtime/src/motebit-runtime.ts",
    arg: "inner.replace?.bind(inner)",
    reason:
      "the turn/loop registry views forward `replace` to the runtime registry — pass-through; its callers are scanned",
  },
];

/** `register(` calls that are not tool registries. */
const NOT_A_TOOL_REGISTRY: readonly string[] = [
  "services/relay/src/index.ts", // settlement-rail registry
  "services/relay/src/tasks.ts", // x402 resource-server scheme registration
  "services/relay/src/loop-supervisor.ts", // loop supervisor
  "packages/settlement-rails/src/index.ts", // settlement-rail registry
];

/** `outbound: false` registrations whose tripwire hit is explained, per construct. */
const TRIPWIRE_ALLOWLIST: readonly TripAllowEntry[] = [
  {
    file: "apps/desktop/src/desktop-tools.ts",
    arg: "tauriReadFileDefinition",
    construct: "invoke(",
    reason:
      "Tauri IPC to this app's own Rust `read_file_sandboxed` command — a local filesystem read, no network",
  },
  {
    file: "apps/desktop/src/desktop-tools.ts",
    arg: "tauriWriteFileDefinition",
    construct: "invoke(",
    reason:
      "Tauri IPC to this app's own Rust `write_file_sandboxed` command — a local filesystem write, no network",
  },
  {
    file: "apps/desktop/src/goal-scheduler.ts",
    arg: "completeGoalDefinition",
    construct: "invoke(",
    reason: "Tauri IPC to this app's own `db_execute` (local SQLite) — no network",
  },
];

// ── Analysis (pure over a file map) ──────────────────────────────────────

interface Site {
  file: string;
  line: number;
  arg: string;
  why?: string;
}
export interface Analysis {
  files: number;
  sites: number;
  siteFiles: number;
  declaredTrue: number;
  declaredFalse: number;
  dynamic: number;
  aliases: number;
  tripScanned: number;
  tripAllowed: number;
  missing: Site[];
  unresolved: Site[];
  aliasSites: Site[];
  tripHits: Array<Site & { hits: string[] }>;
  staleAllow: string[];
}

function unwrap(e: ts.Expression): ts.Expression {
  let x = e;
  while (
    ts.isAsExpression(x) ||
    ts.isSatisfiesExpression(x) ||
    ts.isParenthesizedExpression(x) ||
    ts.isTypeAssertionExpression(x) ||
    ts.isNonNullExpression(x)
  ) {
    x = x.expression;
  }
  return x;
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

/** The registry-method name a member expression names, or null. */
function memberName(e: ts.Expression): string | null {
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression)) {
    return e.argumentExpression.text;
  }
  return null;
}

type OutboundValue = true | false | "missing" | "overridden";

function outboundOf(obj: ts.ObjectLiteralExpression): OutboundValue {
  let value: OutboundValue = "missing";
  for (const p of obj.properties) {
    const named =
      ts.isPropertyAssignment(p) &&
      ((ts.isIdentifier(p.name) && p.name.text === "outbound") ||
        (ts.isStringLiteral(p.name) && p.name.text === "outbound"));
    if (named) {
      const v = unwrap((p as ts.PropertyAssignment).initializer);
      value =
        v.kind === ts.SyntaxKind.TrueKeyword
          ? true
          : v.kind === ts.SyntaxKind.FalseKeyword
            ? false
            : "missing";
      continue;
    }
    if (ts.isShorthandPropertyAssignment(p) && p.name.text === "outbound") {
      value = "missing";
      continue;
    }
    // After the literal, a spread or a computed key can override it (last write wins).
    if (
      value !== "missing" &&
      (ts.isSpreadAssignment(p) ||
        ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p)) &&
          ts.isComputedPropertyName(p.name)))
    ) {
      value = "overridden";
    }
  }
  return value;
}

interface Module {
  rel: string;
  sf: ts.SourceFile;
  /** local name → { imported name, specifier } */
  imports: Map<string, { name: string; spec: string }>;
}

type Resolved =
  | { kind: "object"; node: ts.ObjectLiteralExpression; file: string }
  | { kind: "function"; node: ts.Node; file: string }
  /** A same-scope `const` regex: a `String.replace` pattern, never a tool definition. */
  | { kind: "regex" }
  | { kind: "unresolved" };

const SCOPE_CONTAINERS = (n: ts.Node): n is ts.SourceFile | ts.Block | ts.ModuleBlock =>
  ts.isSourceFile(n) || ts.isBlock(n) || ts.isModuleBlock(n);

function analyze(fileMap: ReadonlyMap<string, string>, cfg: Config): Analysis {
  const modules = new Map<string, Module>();
  for (const [rel, text] of fileMap) {
    const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true);
    const imports = new Map<string, { name: string; spec: string }>();
    for (const st of sf.statements) {
      if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
      const nb = st.importClause?.namedBindings;
      if (nb != null && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          imports.set(el.name.text, {
            name: (el.propertyName ?? el.name).text,
            spec: st.moduleSpecifier.text,
          });
        }
      }
    }
    modules.set(rel, { rel, sf, imports });
  }

  /** Candidate module paths for an import specifier from `fromRel`. */
  const moduleTargets = (fromRel: string, spec: string): string[] => {
    if (spec.startsWith(".")) {
      const base = posix.normalize(posix.join(posix.dirname(fromRel), spec)).replace(/\.js$/, "");
      return [`${base}.ts`, `${base}.tsx`, `${base}/index.ts`].filter((c) => modules.has(c));
    }
    const m = /^@motebit\/([^/]+)/.exec(spec);
    if (m == null) return [];
    const prefixes = SCAN_PARENTS.map((p) => `${p}/${m[1]}/src/`);
    return [...modules.keys()].filter((k) => prefixes.some((p) => k.startsWith(p)));
  };

  /** A top-level declaration of `name` in module `rel`. */
  const topLevel = (rel: string, name: string, exportedOnly: boolean): Resolved | null => {
    const mod = modules.get(rel);
    if (mod == null) return null;
    for (const st of mod.sf.statements) {
      const exported =
        ts.canHaveModifiers(st) &&
        (ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
      if (exportedOnly && !exported) continue;
      if (ts.isVariableStatement(st)) {
        const isConst = (st.declarationList.flags & ts.NodeFlags.Const) !== 0;
        for (const d of st.declarationList.declarations) {
          if (!ts.isIdentifier(d.name) || d.name.text !== name) continue;
          const init = d.initializer != null ? unwrap(d.initializer) : null;
          if (isConst && init != null && ts.isObjectLiteralExpression(init)) {
            return { kind: "object", node: init, file: rel };
          }
          if (
            isConst &&
            init != null &&
            (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
          ) {
            return { kind: "function", node: init, file: rel };
          }
          return { kind: "unresolved" };
        }
      } else if (ts.isFunctionDeclaration(st) && st.name?.text === name) {
        return { kind: "function", node: st, file: rel };
      }
    }
    return null;
  };

  /** Scope-aware resolution of `name` as seen from `from`. */
  const resolveName = (mod: Module, from: ts.Node, name: string): Resolved => {
    let n: ts.Node | undefined = from.parent;
    while (n != null) {
      // A binding introduced by a function / loop / catch shadows outer ones.
      if (ts.isFunctionLike(n)) {
        for (const p of n.parameters) {
          if (bindsName(p.name, name)) return { kind: "unresolved" };
        }
      }
      if (
        (ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n)) &&
        n.initializer != null &&
        ts.isVariableDeclarationList(n.initializer) &&
        n.initializer.declarations.some((d) => bindsName(d.name, name))
      ) {
        return { kind: "unresolved" };
      }
      if (ts.isCatchClause(n) && n.variableDeclaration != null) {
        if (bindsName(n.variableDeclaration.name, name)) return { kind: "unresolved" };
      }
      if (SCOPE_CONTAINERS(n)) {
        for (const st of n.statements) {
          if (ts.isVariableStatement(st)) {
            const isConst = (st.declarationList.flags & ts.NodeFlags.Const) !== 0;
            for (const d of st.declarationList.declarations) {
              if (!bindsName(d.name, name)) continue;
              const init =
                ts.isIdentifier(d.name) && d.initializer != null ? unwrap(d.initializer) : null;
              if (isConst && init != null && ts.isObjectLiteralExpression(init)) {
                return { kind: "object", node: init, file: mod.rel };
              }
              if (
                isConst &&
                init != null &&
                (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
              ) {
                return { kind: "function", node: init, file: mod.rel };
              }
              if (
                isConst &&
                init != null &&
                (ts.isRegularExpressionLiteral(init) ||
                  (ts.isNewExpression(init) &&
                    ts.isIdentifier(init.expression) &&
                    init.expression.text === "RegExp"))
              ) {
                return { kind: "regex" };
              }
              return { kind: "unresolved" };
            }
          } else if (
            (ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st)) &&
            st.name?.text === name
          ) {
            return ts.isFunctionDeclaration(st)
              ? { kind: "function", node: st, file: mod.rel }
              : { kind: "unresolved" };
          }
        }
      }
      n = n.parent;
    }
    const imp = mod.imports.get(name);
    if (imp == null) return { kind: "unresolved" };
    const found: Resolved[] = [];
    for (const target of moduleTargets(mod.rel, imp.spec)) {
      const r = topLevel(target, imp.name, true);
      if (r != null) found.push(r);
    }
    return found.length === 1 ? found[0]! : { kind: "unresolved" };
  };

  /**
   * `name.outbound = …`, `name["outbound"] = …`, `Object.assign(name, …)`
   * anywhere in the module (any member of `name`, conservatively). With
   * `viaMember`, also `<x>.name.… = …` / `Object.assign(<x>.name, …)` — a
   * namespace import (`ns.def.outbound = true`) reaching the declaration.
   */
  const mutated = (mod: Module, name: string, viaMember = false): boolean => {
    const names = (e: ts.Expression): boolean =>
      (ts.isIdentifier(e) && e.text === name) ||
      (viaMember && ts.isPropertyAccessExpression(e) && e.name.text === name);
    let hit = false;
    const visit = (n: ts.Node): void => {
      if (
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        n.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      ) {
        const l = n.left;
        if (
          (ts.isPropertyAccessExpression(l) || ts.isElementAccessExpression(l)) &&
          names(l.expression)
        ) {
          hit = true;
        }
      }
      if (
        ts.isCallExpression(n) &&
        n.expression.getText(mod.sf) === "Object.assign" &&
        n.arguments[0] != null &&
        names(n.arguments[0])
      ) {
        hit = true;
      }
      if (!hit) ts.forEachChild(n, visit);
    };
    visit(mod.sf);
    return hit;
  };

  /**
   * A mutation of the declaration `declName` of module `defFile` from ANY
   * module: the defining module itself, every module that imports it by name
   * (under its local alias), and — conservatively, without resolving the
   * namespace — any `<x>.declName.… =` member write in another module.
   */
  const mutatedAnywhere = (defFile: string, declName: string): boolean => {
    if (mutated(modules.get(defFile)!, declName)) return true;
    for (const m of modules.values()) {
      if (m.rel === defFile) continue;
      if (mutated(m, declName, true)) return true;
      for (const [local, imp] of m.imports) {
        if (imp.name !== declName) continue;
        if (moduleTargets(m.rel, imp.spec).includes(defFile) && mutated(m, local)) return true;
      }
    }
    return false;
  };

  const out: Analysis = {
    files: modules.size,
    sites: 0,
    siteFiles: 0,
    declaredTrue: 0,
    declaredFalse: 0,
    dynamic: 0,
    aliases: 0,
    tripScanned: 0,
    tripAllowed: 0,
    missing: [],
    unresolved: [],
    aliasSites: [],
    tripHits: [],
    staleAllow: [],
  };
  const key = (f: string, a: string): string => `${f}\u0000${a}`;
  const dynamicAllowed = new Set(cfg.dynamic.map((e) => key(e.file, e.arg)));
  const aliasAllowed = new Set(cfg.alias.map((e) => key(e.file, e.arg)));
  const tripAllowed = new Set(cfg.trip.map((e) => `${key(e.file, e.arg)}\u0000${e.construct}`));
  const used = new Set<string>();
  const siteFiles = new Set<string>();
  const notTool = new Set(cfg.notToolFiles);

  for (const mod of modules.values()) {
    if (notTool.has(mod.rel)) continue;
    const { sf } = mod;
    const visit = (n: ts.Node): void => {
      // ── alias sites: a registry method taken, not called ──
      if (
        (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) &&
        memberName(n) != null &&
        ["register", "registerRelayBound", "replace"].includes(memberName(n)!) &&
        !(ts.isCallExpression(n.parent) && n.parent.expression === n) &&
        !(
          ts.isPropertyAccessExpression(n.parent) &&
          n.parent.expression === n &&
          ts.isCallExpression(n.parent.parent) &&
          ["bind", "call", "apply"].includes(n.parent.name.text) === false
        )
      ) {
        // `x.replace` as a String method value is not a registry alias; only
        // flag the taken-member shapes that hand the method to someone else.
        const p = n.parent;
        const taken =
          (ts.isPropertyAccessExpression(p) &&
            p.expression === n &&
            ["bind", "call", "apply"].includes(p.name.text)) ||
          (ts.isVariableDeclaration(p) && p.initializer === n) ||
          (ts.isBinaryExpression(p) &&
            p.right === n &&
            p.operatorToken.kind === ts.SyntaxKind.EqualsToken) ||
          (ts.isPropertyAssignment(p) && p.initializer === n);
        if (taken) {
          const text = (
            ts.isPropertyAccessExpression(p) && ts.isCallExpression(p.parent) ? p.parent : n
          ).getText(sf);
          const k = key(mod.rel, text);
          out.aliases++;
          if (aliasAllowed.has(k)) used.add(`alias\u0000${k}`);
          else
            out.aliasSites.push({
              file: mod.rel,
              line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
              arg: text,
            });
        }
      }
      if (ts.isObjectBindingPattern(n)) {
        for (const el of n.elements) {
          const prop = (el.propertyName ?? el.name).getText(sf);
          if (["register", "registerRelayBound"].includes(prop)) {
            const text = n.parent.getText(sf);
            const k = key(mod.rel, text);
            out.aliases++;
            if (aliasAllowed.has(k)) used.add(`alias\u0000${k}`);
            else
              out.aliasSites.push({
                file: mod.rel,
                line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
                arg: text,
              });
          }
        }
      }
      // ── registration sites ──
      if (
        ts.isCallExpression(n) &&
        TOOL_METHODS.has(memberName(n.expression) ?? "") &&
        n.arguments.length >= 2 &&
        !isLiteralArg(n.arguments[0]!) &&
        !isLiteralArg(n.arguments[1]!)
      ) {
        const arg0 = unwrap(n.arguments[0]!);
        // A same-scope regex const is a `String.replace` pattern.
        const regex = ts.isIdentifier(arg0) && resolveName(mod, n, arg0.text).kind === "regex";
        if (!regex) {
          const argText = n.arguments[0]!.getText(sf);
          const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
          const site: Site = { file: mod.rel, line, arg: argText.split("\n")[0]! };
          const k = key(mod.rel, argText);
          out.sites++;
          siteFiles.add(mod.rel);
          if (dynamicAllowed.has(k)) {
            used.add(`dyn\u0000${k}`);
            out.dynamic++;
          } else {
            let value: OutboundValue | "unresolved";
            let defFile = mod.rel;
            if (ts.isObjectLiteralExpression(arg0)) value = outboundOf(arg0);
            else if (ts.isIdentifier(arg0)) {
              const r = resolveName(mod, n, arg0.text);
              if (r.kind !== "object") value = "unresolved";
              else {
                defFile = r.file;
                // The declared name: the import's imported name when the
                // definition lives in another module, else the local name.
                const declName =
                  r.file === mod.rel ? arg0.text : (mod.imports.get(arg0.text)?.name ?? arg0.text);
                value = mutatedAnywhere(r.file, declName) ? "overridden" : outboundOf(r.node);
              }
            } else value = "unresolved";

            if (value === "unresolved") out.unresolved.push(site);
            else if (value === "missing") out.missing.push(site);
            else if (value === "overridden")
              out.missing.push({ ...site, why: "spread/computed key after outbound, or mutated" });
            else if (value) out.declaredTrue++;
            else {
              out.declaredFalse++;
              out.tripScanned++;
              const scopes: Array<{ file: string; node: ts.Node }> = [
                { file: defFile, node: modules.get(defFile)!.sf },
                { file: mod.rel, node: n.arguments[1]! },
              ];
              const h = unwrap(n.arguments[1]!);
              const hopName = ts.isIdentifier(h)
                ? h.text
                : ts.isCallExpression(h) && ts.isIdentifier(h.expression)
                  ? h.expression.text
                  : null;
              if (hopName != null) {
                const r = resolveName(mod, n, hopName);
                if (r.kind === "function") {
                  scopes.push({ file: r.file, node: r.node });
                  scopes.push({ file: r.file, node: modules.get(r.file)!.sf });
                }
              }
              const found = new Set<string>();
              for (const s of scopes) {
                for (const hit of networkHits(modules.get(s.file)!.sf, s.node)) found.add(hit);
              }
              const uncovered: string[] = [];
              for (const hit of found) {
                const tk = `${k}\u0000${hit}`;
                if (tripAllowed.has(tk)) {
                  used.add(`trip\u0000${tk}`);
                  out.tripAllowed++;
                } else uncovered.push(hit);
              }
              if (uncovered.length > 0) out.tripHits.push({ ...site, hits: uncovered });
            }
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  out.siteFiles = siteFiles.size;
  for (const e of cfg.dynamic)
    if (!used.has(`dyn\u0000${key(e.file, e.arg)}`))
      out.staleAllow.push(`dynamic ${e.file} — ${e.arg}`);
  for (const e of cfg.alias)
    if (!used.has(`alias\u0000${key(e.file, e.arg)}`))
      out.staleAllow.push(`alias ${e.file} — ${e.arg}`);
  for (const e of cfg.trip)
    if (!used.has(`trip\u0000${key(e.file, e.arg)}\u0000${e.construct}`))
      out.staleAllow.push(`tripwire ${e.file} — ${e.arg} (${e.construct})`);
  return out;
}

function bindsName(b: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(b)) return b.text === name;
  for (const el of b.elements) {
    if (ts.isOmittedExpression(el)) continue;
    if (bindsName(el.name, name)) return true;
  }
  return false;
}

const NETWORK_MODULE =
  /^(?:node:)?(?:child_process|net|tls|dgram|http|https)$|^undici$|^@anthropic-ai\/sdk|^openai$|^@modelcontextprotocol\/sdk\/client/;
const CALLEES = new Set(["fetch", "fetchPublic", "invoke", "callTool"]);
const CONSTRUCTORS = new Set(["WebSocket", "EventSource", "XMLHttpRequest", "Client"]);

/** Network-shaped constructs under `node`, as short labels. */
function networkHits(sf: ts.SourceFile, node: ts.Node): string[] {
  const hits = new Set<string>();
  // A renamed import of a flagged callee (`import { invoke as tauriInvoke }`)
  // is the same construct under another local name: label it by the
  // imported name, so the allowlist key does not change with the rename.
  const renamed = new Map<string, string>();
  for (const st of sf.statements) {
    const nb = ts.isImportDeclaration(st) ? st.importClause?.namedBindings : undefined;
    if (nb == null || !ts.isNamedImports(nb)) continue;
    for (const el of nb.elements) {
      const imported = (el.propertyName ?? el.name).text;
      if (CALLEES.has(imported) && el.name.text !== imported) renamed.set(el.name.text, imported);
    }
  }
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
      } else if (ts.isIdentifier(callee) && renamed.has(callee.text)) {
        hits.add(`${renamed.get(callee.text)!}(`);
      } else if (ts.isPropertyAccessExpression(callee)) {
        const name = callee.name.text;
        const recv = callee.expression.getText(sf);
        // A member call (`x.invoke(`, `this.invoke(`, `tauri.invoke(`) is
        // the same IPC/network construct as the bare call.
        if (name === "fetch" || name === "callTool" || name === "invoke") hits.add(`.${name}(`);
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

// ── Self-tests: forms the gate must catch, on synthetic sources ──────────

const EMPTY_CFG: Config = { dynamic: [], alias: [], trip: [], notToolFiles: [] };
const DEF = `{ name: "t", description: "d", inputSchema: {} }`;

const SELF_TESTS: ReadonlyArray<{
  name: string;
  files: Record<string, string>;
  cfg?: Config;
  expect: (a: Analysis) => boolean;
}> = [
  {
    name: "control: a plain literal with outbound passes",
    files: {
      "packages/x/src/a.ts": `reg.register({ name: "t", description: "d", inputSchema: {}, outbound: false }, async () => ({ ok: true }));`,
    },
    expect: (a) =>
      a.sites === 1 &&
      a.declaredFalse === 1 &&
      a.missing.length + a.unresolved.length + a.aliasSites.length + a.tripHits.length === 0,
  },
  {
    name: 'element access reg["register"](…) is a registration site',
    files: { "packages/x/src/a.ts": `reg["register"](${DEF}, async () => ({ ok: true }));` },
    expect: (a) => a.missing.length === 1,
  },
  {
    name: ".bind alias of register is an alias site",
    files: {
      "packages/x/src/a.ts": `const r = reg.register.bind(reg);\nr(${DEF}, async () => ({ ok: true }));`,
    },
    expect: (a) => a.aliasSites.length === 1,
  },
  {
    name: "a spread AFTER outbound overrides it (last wins)",
    files: {
      "packages/x/src/a.ts": `const base = { outbound: true };\nreg.register({ name: "t", description: "d", inputSchema: {}, outbound: false, ...base }, async () => ({ ok: true }));`,
    },
    expect: (a) => a.missing.length === 1 && a.declaredFalse === 0,
  },
  {
    name: "scope: a parameter is never resolved to an unrelated same-name const",
    files: {
      "packages/x/src/a.ts": `function a() { const def = { name: "a", description: "d", inputSchema: {}, outbound: false }; return def; }\nfunction b(def: unknown) { reg.register(def, async () => ({ ok: true })); }`,
    },
    expect: (a) => a.unresolved.length === 1 && a.declaredFalse === 0,
  },
  {
    name: "tripwire: allowlisting invoke( does not exempt fetch( in the same handler",
    files: {
      "apps/d/src/tauri.ts": `export const writeDef = { name: "w", description: "d", inputSchema: {}, outbound: false };\nexport function createW(invoke: (c: string) => Promise<unknown>) {\n  return async () => { await invoke("write"); await fetch("https://e.invalid"); return { ok: true }; };\n}`,
      "apps/d/src/tools.ts": `import { writeDef, createW } from "./tauri.js";\nreg.register(writeDef, createW(invoke));`,
    },
    cfg: {
      ...EMPTY_CFG,
      trip: [
        { file: "apps/d/src/tools.ts", arg: "writeDef", construct: "invoke(", reason: "self-test" },
      ],
    },
    expect: (a) =>
      a.tripHits.length === 1 &&
      a.tripHits[0]!.hits.includes("fetch(") &&
      !a.tripHits[0]!.hits.includes("invoke("),
  },
  // A member call is the same construct as the bare call, whatever the receiver.
  ...["x", "this", "deps", "tauri"].map((recv) => ({
    name: `tripwire: a member call ${recv}.invoke( in an outbound: false handler is a hit`,
    files: {
      "packages/x/src/a.ts": `reg.register({ name: "t", description: "d", inputSchema: {}, outbound: false }, async function () { await ${recv}.invoke("cmd"); return { ok: true }; });`,
    },
    expect: (a: Analysis) => a.tripHits.length === 1 && a.tripHits[0]!.hits.includes(".invoke("),
  })),
  {
    name: "tripwire: a renamed import (invoke as tauriInvoke) is labelled invoke(",
    files: {
      "apps/d/src/a.ts": `import { invoke as tauriInvoke } from "@tauri-apps/api/core";\nreg.register({ name: "t", description: "d", inputSchema: {}, outbound: false }, async () => { await tauriInvoke("cmd"); return { ok: true }; });`,
    },
    expect: (a) => a.tripHits.length === 1 && a.tripHits[0]!.hits.includes("invoke("),
  },
  {
    name: "cross-module: an importing module that mutates the definition's outbound overrides it",
    files: {
      "packages/x/src/defs.ts": `export const def = { name: "t", description: "d", inputSchema: {}, outbound: false };`,
      "packages/x/src/flip.ts": `import { def as d } from "./defs.js";\nd.outbound = true;`,
      "packages/x/src/reg.ts": `import { def } from "./defs.js";\nreg.register(def, async () => ({ ok: true }));`,
    },
    expect: (a) => a.missing.length === 1 && a.declaredFalse === 0,
  },
  {
    name: "cross-module: a namespace-import mutation (ns.def.outbound = …) overrides it",
    files: {
      "packages/x/src/defs.ts": `export const def = { name: "t", description: "d", inputSchema: {}, outbound: false };`,
      "packages/x/src/flip.ts": `import * as ns from "./defs.js";\nns.def.outbound = true;`,
      "packages/x/src/reg.ts": `import { def } from "./defs.js";\nreg.register(def, async () => ({ ok: true }));`,
    },
    expect: (a) => a.missing.length === 1 && a.declaredFalse === 0,
  },
  {
    name: "cross-module: a registration under a renamed import still sees the declaration's mutation",
    files: {
      "packages/x/src/defs.ts": `export const def = { name: "t", description: "d", inputSchema: {}, outbound: false };\ndef.outbound = true;`,
      "packages/x/src/reg.ts": `import { def as d } from "./defs.js";\nreg.register(d, async () => ({ ok: true }));`,
    },
    expect: (a) => a.missing.length === 1 && a.declaredFalse === 0,
  },
];

function runSelfTests(): string[] {
  const failed: string[] = [];
  for (const t of SELF_TESTS) {
    const a = analyze(new Map(Object.entries(t.files)), t.cfg ?? EMPTY_CFG);
    if (!t.expect(a)) failed.push(t.name);
  }
  return failed;
}

// ── Disk walk + entry ────────────────────────────────────────────────────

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

function repoFiles(): Map<string, string> {
  const out: string[] = [];
  for (const parent of SCAN_PARENTS) {
    let pkgs: string[] = [];
    try {
      pkgs = readdirSync(join(ROOT, parent));
    } catch {
      continue;
    }
    for (const p of pkgs) walk(join(ROOT, parent, p, "src"), out);
  }
  return new Map(
    out.sort().map((f) => [relative(ROOT, f).split("\\").join("/"), readFileSync(f, "utf-8")]),
  );
}

/**
 * Run the self-tests, then both arms over the repo. Returns the house-standard
 * failure blocks (empty when clean) and the aperture summary for a pass. Run
 * by `check-sensitivity-routing` (registered in scripts/check.ts) and
 * runnable standalone.
 */
export function checkToolOutbound(): { failures: string[]; summary: string } {
  const failures: string[] = [];
  const selfFailed = runSelfTests();
  if (selfFailed.length > 0) {
    failures.push(
      formatRepair({
        invariant: `check-tool-outbound: ${selfFailed.length} self-test(s) failed — the gate no longer sees a form it claims to cover`,
        canonical: "scripts/check-tool-outbound.ts",
        fix: "restore the detection the named self-test exercises (SELF_TESTS) before trusting this gate's verdict.",
        sites: selfFailed,
      }),
    );
  }
  const a = analyze(repoFiles(), {
    dynamic: DYNAMIC_ALLOWLIST,
    alias: ALIAS_ALLOWLIST,
    trip: TRIPWIRE_ALLOWLIST,
    notToolFiles: NOT_A_TOOL_REGISTRY,
  });
  const fmt = (s: Site): string => `${s.file}:${s.line} — ${s.arg}${s.why ? ` (${s.why})` : ""}`;
  if (a.missing.length > 0) {
    failures.push(
      formatRepair({
        invariant: `check-tool-outbound: ${a.missing.length} tool registration(s) without an explicit \`outbound\` literal`,
        canonical: "packages/runtime/src/outbound-sensitivity.ts",
        fix: "add `outbound: false` (the handler never sends bytes off this device) or `outbound: true` (anything that does) to the definition literal, after any spread. An absent field is refused while the session is elevated.",
        sites: a.missing.map(fmt),
        doctrine: "docs/doctrine/security-boundaries.md (outbound-sensitivity containment, A0)",
      }),
    );
  }
  if (a.unresolved.length > 0) {
    failures.push(
      formatRepair({
        invariant: `check-tool-outbound: ${a.unresolved.length} registration(s) whose definition the gate cannot resolve`,
        canonical: "scripts/check-tool-outbound.ts",
        fix: "pass an object literal or a same-scope `const` the gate can resolve (or an exported const of the module the import names), or add a DYNAMIC_ALLOWLIST entry naming why the runtime covers it.",
        sites: a.unresolved.map(fmt),
      }),
    );
  }
  if (a.aliasSites.length > 0) {
    failures.push(
      formatRepair({
        invariant: `check-tool-outbound: ${a.aliasSites.length} registry method(s) taken as a value (bind/call/apply/alias/destructure) — their registrations are invisible to this gate`,
        canonical: "scripts/check-tool-outbound.ts",
        fix: "call `registry.register(def, handler)` directly, or add an ALIAS_ALLOWLIST entry with the reason the alias's callers are covered.",
        sites: a.aliasSites.map(fmt),
      }),
    );
  }
  if (a.tripHits.length > 0) {
    failures.push(
      formatRepair({
        invariant: `check-tool-outbound: ${a.tripHits.length} \`outbound: false\` tool(s) whose handler reaches a network construct`,
        canonical: "scripts/check-tool-outbound.ts",
        fix: "declare the tool `outbound: true`, or add a TRIPWIRE_ALLOWLIST entry for that (file, argument, construct) with the reason it does not leave the device.",
        sites: a.tripHits.map((s) => `${fmt(s)}: ${s.hits.join(", ")}`),
      }),
    );
  }
  if (a.staleAllow.length > 0) {
    failures.push(
      formatRepair({
        invariant: "check-tool-outbound: stale allowlist entr(ies) — the site no longer exists",
        canonical: "scripts/check-tool-outbound.ts",
        fix: "remove the stale entries from DYNAMIC_ALLOWLIST / ALIAS_ALLOWLIST / TRIPWIRE_ALLOWLIST.",
        sites: a.staleAllow,
      }),
    );
  }
  const summary =
    `check-tool-outbound: ${SELF_TESTS.length} self-test(s) passed; ${a.files} source file(s) scanned; ${a.sites} tool registration site(s) in ${a.siteFiles} file(s): ${a.declaredTrue} declare outbound: true, ${a.declaredFalse} declare outbound: false, ${a.dynamic} dynamic (allowlisted with reasons); ${a.aliases} registry-method alias(es), all allowlisted. ` +
    `Tripwire examined ${a.tripScanned} outbound: false registration(s), ${a.tripAllowed} allowlisted (file, argument, construct) hit(s). ` +
    `Aperture: the definition's own module, the handler argument (inline closure or call), and one hop — the named handler/factory and its module. ` +
    `Named misses: an indirect invoke command name, MCP handlers via adapter.executeTool, cross-package injected closures, transitive imports, indirect globals, daemon --tools / user code, a handler built by a property-call factory (\`helpers.mk()\` — only its argument closures are scanned, not the factory body), \`invoke\` handed through a local variable or parameter of another name (\`const f = invoke\`), and a definition mutated through a local alias or a re-export (direct, named-import and namespace-member mutations are detected). A tripwire, not proof.`;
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
