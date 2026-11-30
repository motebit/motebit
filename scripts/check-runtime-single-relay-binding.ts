#!/usr/bin/env tsx
/**
 * check-runtime-single-relay-binding — the runtime holds ONE delegation
 * relay binding, and nothing else in its delegation paths holds a relay URL,
 * token source or relay key of its own.
 *
 * The defect this locks behind (design runtime-relay-binding rev 6, part
 * 4a): the relay a runtime delegated to lived in five places that rebound
 * differently — the delegation tools' closures (captured from
 * `enableInteractiveDelegation(config)`) and the credential submitter, the
 * task-query coordinates, the granted-spend coordinates, the tap manager's
 * config, and a capabilities fetcher built over a surface's bootstrap URL —
 * so after a relay switch or a Disconnect some calls still reached the old
 * relay. Now `MotebitRuntime._relayBinding` is the one holder; the managers
 * hold an accessor; every call reads one snapshot. A new holder anywhere in
 * the shape main used re-opens the class without failing any existing test.
 *
 * Rules. "Relay members" are members named syncUrl, relayUrl, baseUrl,
 * discoveryUrl, relayPublicKey, relayPublicKeyHex or authToken, read from a
 * type through the TypeScript checker (so through aliases, Pick<>,
 * intersections and mapped types); a union is read member by member and
 * null / undefined are dropped. Arrays, tuples, records and maps are NOT
 * entered (their element types are not this rule's business), and a type
 * the checker cannot resolve (an import from another package — the program
 * is confined to packages/runtime/src) reads as having no members.
 *
 *   T1 Types: `InteractiveDelegationConfig`, `InvokeCapabilityConfig` (when
 *      declared), `RelayCapabilitiesFetcherConfig`, every constructor
 *      parameter of `InteractiveDelegationManager` / `InvokeCapabilityManager`,
 *      and every parameter of every method of those two classes, carry no
 *      relay member. Method parameters are checked too so that a config type
 *      deleted or renamed cannot make the rule vacuous: main's shape —
 *      `enable(config)` whose closures capture `config.syncUrl` — is caught
 *      under any type name.
 *   T2 Stored values: no class property (including constructor parameter
 *      properties) and no module-level variable in
 *      packages/runtime/src/{motebit-runtime,interactive-delegation,
 *      invoke-capability}.ts has a type with a relay member — except the
 *      binding field `MotebitRuntime._relayBinding` itself.
 *   T3 Removed names: no `.ts`/`.tsx`/`.mts`/`.cts` file in the repository
 *      (tests included; node_modules, build output and dot-directories are
 *      not source) calls `enableInteractiveDelegation`,
 *      `disableInteractiveDelegation` or `enableInvokeCapability` — as
 *      `x.name(…)`, `x["name"](…)` or `name(…)`. Strings and comments that
 *      only mention them do not count.
 *   T4 Presence: both manager classes and their constructors exist, the
 *      binding field exists, and `RelayCapabilitiesFetcherConfig` exists — a
 *      deleted or renamed holder cannot pass by being absent.
 *
 * Part 4b (design runtime-relay-binding 4b rev 10.1 §3.6): the runtime
 * builds and owns every relay-reaching plan-step adapter from the binding,
 * and a carried approval names its relay. Over every non-test product
 * source file under packages/, apps/ and services/ (`__tests__/` and
 * `*.test.*` excluded; scripts/ is tooling and spells these names as data) — `setDelegationAdapter` can only
 * check an adapter's self-reported `relayIdentity`, so these are the real
 * enforcement:
 *   A1 `RelayDelegationAdapter` / `SovereignDelegationAdapter` are not NAMED
 *      outside packages/runtime and packages/planner (which defines them):
 *      no identifier and no string key by those names — so no import or
 *      re-export (aliased or not), destructured or element-access property,
 *      subclass or construction — nor by any alias a runtime/planner file
 *      exports them under (`export { RelayDelegationAdapter as Hop }`).
 *   A2 No function or method DEFINITION named `create*DelegationAdapter`
 *      outside packages/runtime, so `runtime.create…()` call sites pass.
 *   A3 No object literal or class in packages/ (outside packages/runtime
 *      and packages/planner), apps/ or services/ that defines
 *      `delegateStep` — by identifier, string or computed-string key — no
 *      assignment to a property named `delegateStep` (`obj.delegateStep =`,
 *      `X.prototype.delegateStep =`, `obj["delegateStep"] =`), no other
 *      `.delegateStep` member access (a destructuring or `for…of` target
 *      such as `[o.delegateStep] = …`, or a read), and no
 *      string `"delegateStep"` anywhere there (a computed key through a
 *      constant, `defineProperty`, a string index).
 *   A4 `MotebitRuntime.createSovereignDelegationAdapter` takes no URL: no
 *      parameter named *url* and no parameter type with a relay member.
 *   A5 No URL holders for a plan-step adapter outside the runtime: the type
 *      `RelayDelegationConfig` is not named outside packages/runtime, no
 *      object literal there has `syncUrl` with socket hooks, no
 *      `new PlanEngine(…, { delegationAdapter | relay member })`, and
 *      `PlanEngineConfig` (planner) declares no relay member.
 *   A6 Every approval-row writer (`approvalStore.add({...})`) passes the
 *      three relay columns — explicitly, or by spreading
 *      `relayColumnsOf(<chunk>)` — and reads no binding.
 *   A7 Every `invokeLocalTool(…, { humanApproved })` passes
 *      `approvedUnderRelay` and no ToolCall member (`call`, `toolCall`,
 *      `principal`, `moneyCapability`); the runtime's options type carries
 *      `approvedUnderRelay` and none of those.
 *   A8 No `setDelegationAdapter(…)` call on a planner PlanEngine outside
 *      packages/runtime: a receiver the file binds to `PlanEngine` (typed
 *      so, or assigned `new PlanEngine(…)`), a `new PlanEngine(…)` itself,
 *      or one named `planEngine` / `getPlanEngine()`. It would skip the
 *      runtime wrapper's refusal of a relay adapter and its release of the
 *      runtime-owned one. `runtime.setDelegationAdapter(…)` (the wrapper,
 *      used by `delegate --plan` for the sovereign adapter) is allowed.
 *
 * `--root <dir>` runs the same checks against another tree laid out like the
 * repo (the self-test plants broken shapes there).
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { failWithRepair } from "./lib/gate-report.js";

const REPO_ROOT = resolve(new URL(".", import.meta.url).pathname, "..");

const RUNTIME_SRC = "packages/runtime/src";
const RELAY_MEMBERS: ReadonlySet<string> = new Set([
  "syncUrl",
  "relayUrl",
  "baseUrl",
  "discoveryUrl",
  "relayPublicKey",
  "relayPublicKeyHex",
  "authToken",
]);
const STORED_FILES = ["motebit-runtime.ts", "interactive-delegation.ts", "invoke-capability.ts"];
const CONFIG_TYPES: ReadonlyArray<{ file: string; name: string; required: boolean }> = [
  { file: "interactive-delegation.ts", name: "InteractiveDelegationConfig", required: false },
  { file: "invoke-capability.ts", name: "InvokeCapabilityConfig", required: false },
  {
    file: "hardware-attestation-fetcher.ts",
    name: "RelayCapabilitiesFetcherConfig",
    required: true,
  },
];
const MANAGERS: ReadonlyArray<{ file: string; cls: string }> = [
  { file: "interactive-delegation.ts", cls: "InteractiveDelegationManager" },
  { file: "invoke-capability.ts", cls: "InvokeCapabilityManager" },
];
const BINDING_FIELD = { file: "motebit-runtime.ts", cls: "MotebitRuntime", name: "_relayBinding" };
const REMOVED_NAMES: ReadonlySet<string> = new Set([
  "enableInteractiveDelegation",
  "disableInteractiveDelegation",
  "enableInvokeCapability",
]);
const SOURCE_EXT = /\.(?:ts|tsx|mts|cts)$/;
const NOT_SOURCE_DIRS = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  "out",
  "target",
  "src-tauri",
  "playwright-report",
  "test-results",
]);

const BLIND_SPOTS =
  "NOT CAUGHT: (1) a value typed `any` / `unknown`, or typed by another package's type (the type program is confined to packages/runtime/src, so such types read as having no members); " +
  "(2) a holder in any OTHER runtime file, or a relay member under another name; " +
  "(3) a closure that captures a relay from somewhere other than a manager-method parameter (the managers are checked by type, not by data flow); " +
  "(4) a surface that forgets to call unbindRelay on Disconnect — held by the surface tests (apps/{web,desktop}/src/__tests__/relay-binding-switch.test.ts, apps/mobile/src/__tests__/relay-binding-attempt.test.ts); " +
  "(5) a removed-API call assembled at run time (a computed member from parts), and .js sources; " +
  "(6) 4b: a relay plan-step adapter that never names the two classes — a hand-rolled class or object reaching a relay under a key assembled at run time (`'delegate' + 'Step'`, in a literal, a class or an assignment alike), or the classes reached through a value the runtime hands out (`export *` from the planner, a factory returning the class) — a review item, not a gate catch; an approval row written through a store method other than `approvalStore.add`; an `invokeLocalTool` options object passed by reference is reported, never silently read; " +
  "(7) unscanned by the adapter rules: everything outside packages/, apps/ and services/ (scripts/, examples/, root config files), `__tests__/` and `*.test.*` files, `.d.ts` and .js sources (A1–A3, A5–A8), and packages/runtime and packages/planner (A1–A3, A5; packages/runtime only, for A8); " +
  "(8) A8 knows a PlanEngine only by the file's own bindings and the names planEngine / getPlanEngine(): a PlanEngine reached through another name (a parameter typed by an alias or `any`, a value returned by a function named otherwise, a destructured binding) calling setDelegationAdapter is not caught.";

export interface ScanResult {
  violations: string[];
  /** Typed declarations T2 read (properties + module variables). */
  storedChecked: number;
  /** Types and parameters T1 read. */
  typesChecked: number;
  /** Files T3 parsed for removed-name calls. */
  removedNameFiles: number;
  /** Non-test files the adapter rules (A1–A3, A5) parsed. */
  adapterFiles: number;
  /** Approval-row writer calls A6 checked. */
  approvalWriters: number;
  /** `invokeLocalTool(…, { humanApproved })` calls A7 checked. */
  humanApprovedCalls: number;
}

function relayMembersOf(type: ts.Type, checker: ts.TypeChecker): string[] {
  const flags = type.flags;
  if (
    flags &
    (ts.TypeFlags.Null |
      ts.TypeFlags.Undefined |
      ts.TypeFlags.Void |
      ts.TypeFlags.Any |
      ts.TypeFlags.Unknown |
      ts.TypeFlags.Never)
  ) {
    return [];
  }
  if (type.isUnion()) {
    return [...new Set(type.types.flatMap((t) => relayMembersOf(t, checker)))];
  }
  if (checker.isArrayType(type) || checker.isTupleType(type)) return [];
  return checker
    .getPropertiesOfType(type)
    .map((p) => p.getName())
    .filter((n) => RELAY_MEMBERS.has(n));
}

/** A program over the runtime's files only; other packages read as unresolved. */
function runtimeProgram(root: string): ts.Program {
  const srcDir = join(root, RUNTIME_SRC);
  const libDir = dirname(ts.getDefaultLibFilePath({}));
  const inScope = (f: string): boolean => {
    const abs = resolve(f);
    return abs.startsWith(resolve(srcDir) + "/") || abs.startsWith(libDir + "/");
  };
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    types: [],
    lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
  };
  const host = ts.createCompilerHost(options, true);
  const fileExists = host.fileExists.bind(host);
  const readFile = host.readFile.bind(host);
  const getSourceFile = host.getSourceFile.bind(host);
  host.fileExists = (f) => inScope(f) && fileExists(f);
  host.readFile = (f) => (inScope(f) ? readFile(f) : undefined);
  host.getSourceFile = (f, lang, onError, create) =>
    inScope(f) ? getSourceFile(f, lang, onError, create) : undefined;
  host.directoryExists = (d) => existsSync(d);
  const roots = [...STORED_FILES, "hardware-attestation-fetcher.ts"]
    .map((f) => join(srcDir, f))
    .filter((f) => existsSync(f));
  return ts.createProgram(roots, options, host);
}

function findClass(sf: ts.SourceFile, name: string): ts.ClassDeclaration | undefined {
  let found: ts.ClassDeclaration | undefined;
  const visit = (n: ts.Node): void => {
    if (ts.isClassDeclaration(n) && n.name?.text === name) found = n;
    else ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

function findTypeDecl(
  sf: ts.SourceFile,
  name: string,
): ts.InterfaceDeclaration | ts.TypeAliasDeclaration | undefined {
  for (const s of sf.statements) {
    if ((ts.isInterfaceDeclaration(s) || ts.isTypeAliasDeclaration(s)) && s.name.text === name) {
      return s;
    }
  }
  return undefined;
}

function checkTypesAndStored(
  root: string,
  violations: string[],
): { types: number; stored: number } {
  const program = runtimeProgram(root);
  const checker = program.getTypeChecker();
  const at = (sf: ts.SourceFile, n: ts.Node): string =>
    `${relative(root, sf.fileName).split("\\").join("/")}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
  const srcFile = (f: string): ts.SourceFile | undefined =>
    program.getSourceFile(join(root, RUNTIME_SRC, f));
  let types = 0;
  let stored = 0;

  // ── T1 named config types, T4 presence of the fetcher config ──
  for (const c of CONFIG_TYPES) {
    const sf = srcFile(c.file);
    const decl = sf ? findTypeDecl(sf, c.name) : undefined;
    if (sf == null || decl == null) {
      if (c.required) {
        violations.push(`${RUNTIME_SRC}/${c.file} — \`${c.name}\` is missing (T4 presence)`);
      }
      continue;
    }
    types++;
    const found = relayMembersOf(checker.getTypeAtLocation(decl.name), checker);
    if (found.length > 0) {
      violations.push(
        `${at(sf, decl)} — T1: \`${c.name}\` has relay member(s) ${found.join(", ")}`,
      );
    }
  }

  // ── T1 manager constructors + method parameters, T4 presence ──
  for (const m of MANAGERS) {
    const sf = srcFile(m.file);
    const cls = sf ? findClass(sf, m.cls) : undefined;
    if (sf == null || cls == null) {
      violations.push(`${RUNTIME_SRC}/${m.file} — class \`${m.cls}\` is missing (T4 presence)`);
      continue;
    }
    if (!cls.members.some(ts.isConstructorDeclaration)) {
      violations.push(`${at(sf, cls)} — \`${m.cls}\` has no constructor (T4 presence)`);
    }
    for (const member of cls.members) {
      if (
        !ts.isConstructorDeclaration(member) &&
        !ts.isMethodDeclaration(member) &&
        !ts.isSetAccessorDeclaration(member)
      ) {
        continue;
      }
      const what = ts.isConstructorDeclaration(member)
        ? "constructor"
        : `method ${member.name.getText(sf)}`;
      for (const p of member.parameters) {
        types++;
        const found = relayMembersOf(checker.getTypeAtLocation(p), checker);
        if (found.length > 0) {
          violations.push(
            `${at(sf, p)} — T1: ${m.cls} ${what} parameter \`${p.name.getText(sf)}\` has relay member(s) ${found.join(", ")}`,
          );
        }
      }
    }
  }

  // ── T2 stored values, T4 presence of the binding field ──
  let bindingFieldSeen = false;
  for (const f of STORED_FILES) {
    const sf = srcFile(f);
    if (sf == null) {
      violations.push(`${RUNTIME_SRC}/${f} — missing (T2 cannot read it)`);
      continue;
    }
    const checkDecl = (owner: string, name: string, node: ts.Node, typeNode: ts.Node): void => {
      stored++;
      if (f === BINDING_FIELD.file && owner === BINDING_FIELD.cls && name === BINDING_FIELD.name) {
        bindingFieldSeen = true;
        return;
      }
      const found = relayMembersOf(checker.getTypeAtLocation(typeNode), checker);
      if (found.length > 0) {
        violations.push(
          `${at(sf, node)} — T2: ${owner === "" ? "module variable" : `${owner} property`} \`${name}\` holds relay member(s) ${found.join(", ")}`,
        );
      }
    };
    const visit = (n: ts.Node): void => {
      if (ts.isClassDeclaration(n) || ts.isClassExpression(n)) {
        const owner = n.name?.text ?? "<anonymous class>";
        for (const member of n.members) {
          if (ts.isPropertyDeclaration(member)) {
            checkDecl(owner, member.name.getText(sf), member, member.name);
          } else if (ts.isConstructorDeclaration(member)) {
            for (const p of member.parameters) {
              const isProperty =
                (ts.getCombinedModifierFlags(p) & ts.ModifierFlags.ParameterPropertyModifier) !== 0;
              if (isProperty) checkDecl(owner, p.name.getText(sf), p, p);
            }
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    for (const s of sf.statements) {
      if (!ts.isVariableStatement(s)) continue;
      for (const d of s.declarationList.declarations) {
        checkDecl("", d.name.getText(sf), d, d.name);
      }
    }
  }
  if (!bindingFieldSeen) {
    violations.push(
      `${RUNTIME_SRC}/${BINDING_FIELD.file} — \`${BINDING_FIELD.cls}.${BINDING_FIELD.name}\`, the one binding field, is missing (T4 presence)`,
    );
  }
  return { types, stored };
}

function walkSources(dir: string, out: string[]): void {
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return;
  }
  for (const name of names) {
    if (name.startsWith(".") || NOT_SOURCE_DIRS.has(name)) continue;
    const abs = join(dir, name);
    let st;
    try {
      st = statSync(abs);
    } catch {
      continue;
    }
    if (st.isDirectory()) walkSources(abs, out);
    else if (SOURCE_EXT.test(name) && !name.endsWith(".d.ts")) out.push(abs);
  }
}

function checkRemovedNames(root: string, files: readonly string[], violations: string[]): number {
  for (const abs of files) {
    const text = readFileSync(abs, "utf-8");
    // Cheap pre-filter: a file that never spells a removed name cannot call it.
    if (![...REMOVED_NAMES].some((n) => text.includes(n))) continue;
    const kind = abs.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true, kind);
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        // `x.name!()`, `(x.name)()`, `(x.name as F)()` call the same member.
        let e: ts.Expression = n.expression;
        while (
          ts.isNonNullExpression(e) ||
          ts.isParenthesizedExpression(e) ||
          ts.isAsExpression(e) ||
          ts.isSatisfiesExpression(e)
        ) {
          e = e.expression;
        }
        let called: string | undefined;
        if (ts.isIdentifier(e)) called = e.text;
        else if (ts.isPropertyAccessExpression(e)) called = e.name.text;
        else if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression)) {
          called = e.argumentExpression.text;
        }
        if (called !== undefined && REMOVED_NAMES.has(called)) {
          const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
          violations.push(
            `${relative(root, abs).split("\\").join("/")}:${line} — T3: calls the removed \`${called}\``,
          );
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return files.length;
}

// ── 4b: the plan-step adapter and the carried approval ──────────────────
//
// Design runtime-relay-binding 4b rev 10.1 §3.6. The runtime builds and owns
// every relay-reaching plan-step adapter from the binding; a carried approval
// names its relay. `setDelegationAdapter` can only check an adapter's
// self-reported `relayIdentity`, so these rules are the real enforcement.

/** Classes whose construction reaches a relay (the adapter rules). */
const RELAY_ADAPTER_CLASSES: ReadonlySet<string> = new Set([
  "RelayDelegationAdapter",
  "SovereignDelegationAdapter",
]);
/** A function or method DEFINITION by this name builds a relay plan-step adapter. */
const ADAPTER_FACTORY_NAME = /^create\w*DelegationAdapter$/;
/** Where the adapter rules allow construction/definition (the runtime; planner defines the classes). */
const ADAPTER_HOME_DIRS = ["packages/runtime/", "packages/planner/"];
/** Where the adapter and carried-approval rules (A1–A3, A5–A8) look: product source. */
const PRODUCT_DIRS = ["packages/", "apps/", "services/"];
/**
 * Hand-built `delegateStep` objects are forbidden in every product dir
 * except the adapter homes (`ADAPTER_HOME_DIRS`): the planner defines the
 * adapter classes, and the runtime builds them.
 */
const HAND_BUILT_DIRS = PRODUCT_DIRS;
/** Where a planner `PlanEngine.setDelegationAdapter` call is allowed (A8): the runtime's wrapper. */
const SET_ADAPTER_HOME = "packages/runtime/";
/** Receiver names that are a planner PlanEngine by convention (A8), beyond the file's own bindings. */
const PLAN_ENGINE_RECEIVERS: ReadonlySet<string> = new Set(["planEngine", "getPlanEngine"]);
const PLAN_ENGINE_FILE = "packages/planner/src/plan-engine.ts";
/** The three relay columns every approval-row writer passes. */
const APPROVAL_RELAY_COLUMNS = ["relay_pin_key", "relay_public_key", "relay_bound"];
/** A spread that copies the relay columns from the pause's chunk. */
const RELAY_COLUMNS_FROM_CHUNK = /^relayColumnsOf\(/;
/** A ToolCall carries authority; `invokeLocalTool` must never take one (§2). */
const TOOL_CALL_MEMBERS: ReadonlySet<string> = new Set([
  "call",
  "toolCall",
  "principal",
  "moneyCapability",
]);

export interface AdapterScanCounts {
  /** Files the adapter rules (A1–A3, A5) parsed. */
  adapterFiles: number;
  /** Approval-row writer calls (A6) checked. */
  approvalWriters: number;
  /** `invokeLocalTool(…, { humanApproved })` calls (A7) checked. */
  humanApprovedCalls: number;
}

function isTestPath(rel: string): boolean {
  return rel.includes("/__tests__/") || /\.test\.[cm]?tsx?$/.test(rel);
}

/** The property names an object literal declares, and the text of each spread. */
function literalKeys(
  lit: ts.ObjectLiteralExpression,
  sf: ts.SourceFile,
): {
  keys: Set<string>;
  spreads: string[];
} {
  const keys = new Set<string>();
  const spreads: string[] = [];
  for (const p of lit.properties) {
    if (ts.isSpreadAssignment(p)) {
      spreads.push(p.expression.getText(sf));
      // `...(cond ? { k: v } : {})` declares k as well.
      let e: ts.Expression = p.expression;
      while (ts.isParenthesizedExpression(e)) e = e.expression;
      if (ts.isConditionalExpression(e)) {
        for (const branch of [e.whenTrue, e.whenFalse]) {
          let b: ts.Expression = branch;
          while (ts.isParenthesizedExpression(b)) b = b.expression;
          if (ts.isObjectLiteralExpression(b)) {
            for (const k of literalKeys(b, sf).keys) keys.add(k);
          }
        }
      }
      continue;
    }
    const name = p.name;
    if (name == null) continue;
    if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) keys.add(name.text);
  }
  return { keys, spreads };
}

function unwrap(e: ts.Expression): ts.Expression {
  while (
    ts.isNonNullExpression(e) ||
    ts.isParenthesizedExpression(e) ||
    ts.isAsExpression(e) ||
    ts.isSatisfiesExpression(e)
  ) {
    e = e.expression;
  }
  return e;
}

/** The name a call or `new` targets: `X`, `a.X`, `a["X"]`. */
function calleeName(e: ts.Expression): string | undefined {
  const u = unwrap(e);
  if (ts.isIdentifier(u)) return u.text;
  if (ts.isPropertyAccessExpression(u)) return u.name.text;
  if (ts.isElementAccessExpression(u) && ts.isStringLiteralLike(u.argumentExpression)) {
    return u.argumentExpression.text;
  }
  return undefined;
}

/** A property / member key as text: an identifier, a string, or a computed string literal. */
function memberKeyOf(name: ts.PropertyName | ts.BindingName | undefined): string | undefined {
  if (name == null) return undefined;
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name)) return name.text;
  if (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) return name.text;
  if (ts.isNumericLiteral(name)) return name.text;
  if (ts.isComputedPropertyName(name)) {
    const e = unwrap(name.expression);
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  }
  return undefined;
}

/**
 * The names under which the adapter classes leave the runtime and planner:
 * the class names themselves plus every alias a home file exports them
 * under (`export { RelayDelegationAdapter as Hop }`), each mapped to its class.
 */
function adapterExportNames(root: string, files: readonly string[]): Map<string, string> {
  const names = new Map<string, string>([...RELAY_ADAPTER_CLASSES].map((c) => [c, c]));
  for (const abs of files) {
    const rel = relative(root, abs).split("\\").join("/");
    if (!ADAPTER_HOME_DIRS.some((d) => rel.startsWith(d)) || isTestPath(rel)) continue;
    const text = readFileSync(abs, "utf-8");
    if (![...RELAY_ADAPTER_CLASSES].some((c) => text.includes(c))) continue;
    const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true);
    for (const st of sf.statements) {
      if (!ts.isExportDeclaration(st) || st.exportClause == null) continue;
      if (!ts.isNamedExports(st.exportClause)) continue;
      for (const el of st.exportClause.elements) {
        const local = (el.propertyName ?? el.name).text;
        if (RELAY_ADAPTER_CLASSES.has(local)) names.set(el.name.text, local);
      }
    }
  }
  return names;
}

/** True when a type node names `PlanEngine` anywhere (`PlanEngine | null`, `planner.PlanEngine`). */
function typeNamesPlanEngine(t: ts.TypeNode | undefined): boolean {
  if (t == null) return false;
  let found = false;
  const walk = (n: ts.Node): void => {
    if (found) return;
    if (ts.isTypeReferenceNode(n)) {
      const tn = n.typeName;
      const last = ts.isQualifiedName(tn) ? tn.right.text : tn.text;
      if (last === "PlanEngine") {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(t);
  return found;
}

/**
 * The names a file binds to a planner PlanEngine (A8): a variable,
 * property or parameter typed `PlanEngine`, or one assigned `new PlanEngine(…)`.
 */
function planEngineNamesOf(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>(PLAN_ENGINE_RECEIVERS);
  const isNewPlanEngine = (e: ts.Expression | undefined): boolean =>
    e != null &&
    ts.isNewExpression(unwrap(e)) &&
    calleeName((unwrap(e) as ts.NewExpression).expression) === "PlanEngine";
  const walk = (n: ts.Node): void => {
    if (
      (ts.isVariableDeclaration(n) || ts.isPropertyDeclaration(n) || ts.isParameter(n)) &&
      (ts.isIdentifier(n.name) || ts.isPrivateIdentifier(n.name)) &&
      (typeNamesPlanEngine(n.type) || isNewPlanEngine(n.initializer))
    ) {
      names.add(n.name.text);
    }
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      isNewPlanEngine(n.right)
    ) {
      const target = calleeName(n.left);
      if (target !== undefined) names.add(target);
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return names;
}

/** The name a call's receiver goes by: `x`, `a.x`, `a["x"]`, `x()`, or `new PlanEngine(…)`. */
function receiverName(e: ts.Expression): string | undefined {
  const u = unwrap(e);
  if (ts.isNewExpression(u)) return calleeName(u.expression);
  if (ts.isCallExpression(u)) return calleeName(u.expression);
  return calleeName(u);
}

function checkAdapterDoors(
  root: string,
  files: readonly string[],
  violations: string[],
): AdapterScanCounts {
  const forbiddenNames = adapterExportNames(root, files);
  let adapterFiles = 0;
  let approvalWriters = 0;
  let humanApprovedCalls = 0;
  const KEYWORDS = [
    ...forbiddenNames.keys(),
    "DelegationAdapter",
    "delegateStep",
    "PlanEngine",
    "approvalStore",
    "invokeLocalTool",
    "RelayDelegationConfig",
    "sendRaw",
  ];
  for (const abs of files) {
    const rel = relative(root, abs).split("\\").join("/");
    if (isTestPath(rel) || rel.endsWith(".d.ts")) continue;
    // Product source only: repo tooling (scripts/, the gate and its tamper
    // catalogs) spells these names as data.
    if (!PRODUCT_DIRS.some((d) => rel.startsWith(d))) continue;
    const text = readFileSync(abs, "utf-8");
    if (!KEYWORDS.some((k) => text.includes(k))) continue;
    const inAdapterHome = ADAPTER_HOME_DIRS.some((d) => rel.startsWith(d));
    const inHandBuiltScope = !inAdapterHome && HAND_BUILT_DIRS.some((d) => rel.startsWith(d));
    const inSetAdapterScope = !rel.startsWith(SET_ADAPTER_HOME);
    adapterFiles++;
    const kind = abs.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true, kind);
    const planEngineNames = inSetAdapterScope ? planEngineNamesOf(sf) : new Set<string>();
    const lineOf = (n: ts.Node): number =>
      sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const where = (n: ts.Node): string => `${rel}:${lineOf(n)}`;

    const visit = (n: ts.Node): void => {
      // A1: the adapter classes are not NAMED outside the runtime at all —
      // no import or re-export (aliased or not), no destructured or
      // element-access property, no subclass, no construction. Forbidding
      // the name beats chasing aliases (design 4b §3.6).
      if (!inAdapterHome) {
        let named: string | undefined;
        if (ts.isIdentifier(n) && forbiddenNames.has(n.text)) named = n.text;
        else if (
          (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) &&
          forbiddenNames.has(n.text)
        ) {
          named = n.text;
        }
        if (named !== undefined) {
          const cls = forbiddenNames.get(named)!;
          violations.push(
            `${where(n)} — A1: names \`${named}\`${named !== cls ? ` (the runtime/planner export of \`${cls}\`)` : ""} outside packages/runtime (an import, re-export, alias, subclass or construction of a relay plan-step adapter; pass transport hooks as \`bindRelay({ planSteps })\`; the runtime builds the adapter)`,
          );
        }
      }
      // A2: defining a create*DelegationAdapter outside the runtime.
      if (!inAdapterHome) {
        let defName: string | undefined;
        if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name != null) {
          defName = n.name.getText(sf);
        } else if (
          ts.isVariableDeclaration(n) &&
          ts.isIdentifier(n.name) &&
          n.initializer != null &&
          (ts.isArrowFunction(unwrap(n.initializer)) ||
            ts.isFunctionExpression(unwrap(n.initializer)))
        ) {
          defName = n.name.text;
        } else if (
          ts.isPropertyAssignment(n) &&
          (ts.isArrowFunction(unwrap(n.initializer)) ||
            ts.isFunctionExpression(unwrap(n.initializer)))
        ) {
          defName = n.name.getText(sf);
        }
        if (defName !== undefined && ADAPTER_FACTORY_NAME.test(defName)) {
          violations.push(
            `${where(n)} — A2: defines \`${defName}\` outside packages/runtime (only the runtime builds a relay plan-step adapter; call \`runtime.createPollingDelegationAdapter()\`)`,
          );
        }
      }
      // A3: a hand-built adapter (an object literal or class defining delegateStep).
      if (inHandBuiltScope) {
        let members: ReadonlyArray<ts.ObjectLiteralElementLike | ts.ClassElement> = [];
        if (ts.isObjectLiteralExpression(n)) members = n.properties;
        else if (ts.isClassDeclaration(n) || ts.isClassExpression(n)) members = n.members;
        const member = members.find((m) => memberKeyOf(m.name) === "delegateStep");
        if (member != null) {
          violations.push(
            `${where(member)} — A3: a hand-built plan-step adapter (defines \`delegateStep\`) in ${rel.split("/")[0]}/`,
          );
        }
      }
      // A3: an adapter assembled by assignment — `obj.delegateStep = …`,
      // `X.prototype.delegateStep = …`, `obj["delegateStep"] = …` (any
      // assignment operator).
      if (
        inHandBuiltScope &&
        ts.isBinaryExpression(n) &&
        n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        n.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      ) {
        const target = unwrap(n.left);
        const key = ts.isPropertyAccessExpression(target)
          ? target.name.text
          : ts.isElementAccessExpression(target) &&
              ts.isStringLiteralLike(target.argumentExpression)
            ? target.argumentExpression.text
            : undefined;
        if (key === "delegateStep") {
          violations.push(
            `${where(n)} — A3: a hand-built plan-step adapter (assigns \`delegateStep\`) in ${rel.split("/")[0]}/`,
          );
        }
      }
      // A3: any other `.delegateStep` member access — a destructuring or
      // `for…of` target (`[o.delegateStep] = …`, `({ x: o.delegateStep } =
      // …)`, `for (o.delegateStep of …)`) or a read that drives an adapter by
      // hand. Product code outside the adapter homes has no reason to touch it.
      if (
        inHandBuiltScope &&
        ts.isPropertyAccessExpression(n) &&
        n.name.text === "delegateStep" &&
        !(
          ts.isBinaryExpression(n.parent) &&
          n.parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
          n.parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
          unwrap(n.parent.left) === n
        )
      ) {
        violations.push(
          `${where(n)} — A3: names the plan-step adapter member \`.delegateStep\` in ${rel.split("/")[0]}/ (a hand-built or hand-driven adapter; a destructuring or for…of target assigns it)`,
        );
      }
      // A8: a planner PlanEngine's setDelegationAdapter called outside the
      // runtime — it skips the runtime wrapper's refusal of a relay adapter
      // and its release of the runtime-owned one. `runtime.setDelegationAdapter`
      // (the wrapper; delegate --plan's sovereign adapter) is allowed.
      if (
        inSetAdapterScope &&
        ts.isCallExpression(n) &&
        calleeName(n.expression) === "setDelegationAdapter"
      ) {
        const callee = unwrap(n.expression);
        const recv =
          ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)
            ? receiverName(callee.expression)
            : undefined;
        if (recv !== undefined && planEngineNames.has(recv)) {
          violations.push(
            `${where(n)} — A8: calls a planner PlanEngine's \`setDelegationAdapter\` (\`${recv}\`) outside packages/runtime (call \`runtime.setDelegationAdapter\` for a non-relay adapter, or \`bindRelay({ planSteps })\` for a relay one)`,
          );
        }
      }
      // A3: the key spelled as a string anywhere in product source outside
      // the adapter homes (a computed key through a constant,
      // `defineProperty`, a string index).
      if (
        inHandBuiltScope &&
        (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) &&
        n.text === "delegateStep"
      ) {
        violations.push(
          `${where(n)} — A3: spells the plan-step adapter key \`"delegateStep"\` in ${rel.split("/")[0]}/ (a hand-built adapter by a computed or string key)`,
        );
      }
      // A5: a RelayDelegationConfig-shaped literal, or the type named, outside the runtime.
      if (!inAdapterHome) {
        if (ts.isTypeReferenceNode(n) && n.typeName.getText(sf) === "RelayDelegationConfig") {
          violations.push(
            `${where(n)} — A5: names \`RelayDelegationConfig\` outside packages/runtime (a relay URL/token holder for a plan-step adapter)`,
          );
        }
        if (ts.isObjectLiteralExpression(n)) {
          const { keys } = literalKeys(n, sf);
          if (keys.has("syncUrl") && (keys.has("sendRaw") || keys.has("onCustomMessage"))) {
            violations.push(
              `${where(n)} — A5: a relay plan-step adapter config (syncUrl + socket hooks) outside packages/runtime`,
            );
          }
        }
        if (ts.isNewExpression(n) && calleeName(n.expression) === "PlanEngine") {
          const cfg = n.arguments?.[1];
          if (cfg != null && ts.isObjectLiteralExpression(unwrap(cfg))) {
            const { keys } = literalKeys(unwrap(cfg) as ts.ObjectLiteralExpression, sf);
            const held = [...keys].filter((k) => k === "delegationAdapter" || RELAY_MEMBERS.has(k));
            if (held.length > 0) {
              violations.push(
                `${where(n)} — A5: \`new PlanEngine\` outside packages/runtime given ${held.join(", ")} (a plan-step adapter or relay held outside the runtime)`,
              );
            }
          }
        }
      }
      // A6: every approval-row writer passes the relay columns.
      if (ts.isCallExpression(n)) {
        const callee = unwrap(n.expression);
        if (
          ts.isPropertyAccessExpression(callee) &&
          callee.name.text === "add" &&
          calleeName(callee.expression) === "approvalStore"
        ) {
          approvalWriters++;
          const arg = n.arguments[0] != null ? unwrap(n.arguments[0]) : undefined;
          if (arg == null || !ts.isObjectLiteralExpression(arg)) {
            violations.push(
              `${where(n)} — A6: an approval-row writer whose row is not an inline object literal (the relay columns cannot be read here)`,
            );
          } else {
            const { keys, spreads } = literalKeys(arg, sf);
            const fromChunk = spreads.some((s) => RELAY_COLUMNS_FROM_CHUNK.test(s));
            const missing = APPROVAL_RELAY_COLUMNS.filter((c) => !keys.has(c));
            if (!fromChunk && missing.length > 0) {
              violations.push(
                `${where(n)} — A6: an approval-row writer without the relay column(s) ${missing.join(", ")} (copy them from the approval_request chunk with \`...relayColumnsOf(chunk)\`, or pass nulls for a row that is never drained)`,
              );
            }
            const t = arg.getText(sf);
            if (/getRelayIdentity|getDelegationRelay|_relayBinding/.test(t)) {
              violations.push(
                `${where(n)} — A6: an approval-row writer reads the binding (the relay columns come from the chunk stamped at the pause)`,
              );
            }
          }
        }
        // A7: invokeLocalTool(…, { humanApproved }) passes approvedUnderRelay, never a ToolCall.
        if (calleeName(n.expression) === "invokeLocalTool" && n.arguments.length >= 3) {
          const opts = unwrap(n.arguments[2]!);
          if (ts.isObjectLiteralExpression(opts)) {
            const { keys } = literalKeys(opts, sf);
            if (keys.has("humanApproved")) {
              humanApprovedCalls++;
              if (!keys.has("approvedUnderRelay")) {
                violations.push(
                  `${where(n)} — A7: \`invokeLocalTool\` with \`humanApproved\` and no \`approvedUnderRelay\` (pass the relay the approval was decided under)`,
                );
              }
            }
            const tc = [...keys].filter((k) => TOOL_CALL_MEMBERS.has(k));
            if (tc.length > 0) {
              violations.push(
                `${where(n)} — A7: \`invokeLocalTool\` given ${tc.join(", ")} (a caller-built ToolCall asserts its own authority; pass \`approvedUnderRelay\`)`,
              );
            }
          } else if (!ts.isIdentifier(opts) || opts.text !== "undefined") {
            violations.push(
              `${where(n)} — A7: \`invokeLocalTool\` options not an inline object literal (unreadable here)`,
            );
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  // A5 (type): PlanEngineConfig declares no relay member.
  const pePath = join(root, PLAN_ENGINE_FILE);
  if (!existsSync(pePath)) {
    violations.push(`${PLAN_ENGINE_FILE} — missing (A5 cannot read PlanEngineConfig)`);
  } else {
    const sf = ts.createSourceFile(
      pePath,
      readFileSync(pePath, "utf-8"),
      ts.ScriptTarget.Latest,
      true,
    );
    const decl = findTypeDecl(sf, "PlanEngineConfig");
    if (decl == null || !ts.isInterfaceDeclaration(decl)) {
      violations.push(
        `${PLAN_ENGINE_FILE} — \`PlanEngineConfig\` interface is missing (A5 presence)`,
      );
    } else {
      for (const m of decl.members) {
        const name = m.name?.getText(sf);
        if (name !== undefined && RELAY_MEMBERS.has(name)) {
          violations.push(
            `${PLAN_ENGINE_FILE}:${sf.getLineAndCharacterOfPosition(m.getStart(sf)).line + 1} — A5: \`PlanEngineConfig\` has relay member ${name}`,
          );
        }
      }
    }
  }
  return { adapterFiles, approvalWriters, humanApprovedCalls };
}

/**
 * A4 and A7 (signatures), by the type checker over the runtime program:
 * `createSovereignDelegationAdapter` takes no URL (no parameter named *url*,
 * no parameter type with a relay member), and `invokeLocalTool`'s options
 * carry no ToolCall member. Presence of both methods is required.
 */
function checkRuntimeSignatures(root: string, violations: string[]): void {
  const program = runtimeProgram(root);
  const checker = program.getTypeChecker();
  const sf = program.getSourceFile(join(root, RUNTIME_SRC, "motebit-runtime.ts"));
  const cls = sf ? findClass(sf, "MotebitRuntime") : undefined;
  if (sf == null || cls == null) {
    violations.push(
      `${RUNTIME_SRC}/motebit-runtime.ts — class \`MotebitRuntime\` is missing (A4 presence)`,
    );
    return;
  }
  const method = (name: string): ts.MethodDeclaration | undefined =>
    cls.members.find(
      (m): m is ts.MethodDeclaration => ts.isMethodDeclaration(m) && m.name.getText(sf) === name,
    );
  const at = (n: ts.Node): string =>
    `${RUNTIME_SRC}/motebit-runtime.ts:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;

  const sov = method("createSovereignDelegationAdapter");
  if (sov == null) {
    violations.push(
      `${RUNTIME_SRC}/motebit-runtime.ts — \`createSovereignDelegationAdapter\` is missing (A4 presence)`,
    );
  } else {
    for (const p of sov.parameters) {
      const pname = p.name.getText(sf);
      const members = relayMembersOf(checker.getTypeAtLocation(p), checker);
      if (/url/i.test(pname) || members.length > 0) {
        violations.push(
          `${at(p)} — A4: \`createSovereignDelegationAdapter\` parameter \`${pname}\` names a relay${members.length > 0 ? ` (${members.join(", ")})` : ""} (it derives its relay from the binding)`,
        );
      }
    }
  }

  const ilt = method("invokeLocalTool");
  if (ilt == null) {
    violations.push(
      `${RUNTIME_SRC}/motebit-runtime.ts — \`invokeLocalTool\` is missing (A7 presence)`,
    );
  } else {
    const opts = ilt.parameters[2];
    if (opts == null) {
      violations.push(
        `${at(ilt)} — A7: \`invokeLocalTool\` has no options parameter (approvedUnderRelay is gone)`,
      );
    } else {
      const props = checker
        .getPropertiesOfType(checker.getTypeAtLocation(opts))
        .map((s) => s.getName());
      const tc = props.filter((n) => TOOL_CALL_MEMBERS.has(n));
      if (tc.length > 0) {
        violations.push(
          `${at(opts)} — A7: \`invokeLocalTool\` options carry ${tc.join(", ")} (a caller-built ToolCall; take \`approvedUnderRelay\` and build the call inside the runtime)`,
        );
      }
      if (!props.includes("approvedUnderRelay")) {
        violations.push(
          `${at(opts)} — A7: \`invokeLocalTool\` options lack \`approvedUnderRelay\``,
        );
      }
    }
  }
}

export function scan(root: string): ScanResult {
  const violations: string[] = [];
  const { types, stored } = checkTypesAndStored(root, violations);
  const files: string[] = [];
  walkSources(root, files);
  const removedNameFiles = checkRemovedNames(root, files, violations);
  const adapter = checkAdapterDoors(root, files, violations);
  checkRuntimeSignatures(root, violations);
  return {
    violations,
    storedChecked: stored,
    typesChecked: types,
    removedNameFiles,
    ...adapter,
  };
}

function main(): void {
  const i = process.argv.indexOf("--root");
  const root =
    i >= 0 && process.argv[i + 1] !== undefined ? resolve(process.argv[i + 1]!) : REPO_ROOT;
  const r = scan(root);
  if (r.violations.length > 0) {
    failWithRepair({
      invariant: `${r.violations.length} finding(s): the runtime holds ONE delegation relay binding; no manager, config, property or module variable holds a relay URL, token source or relay key of its own; only the runtime builds a relay-reaching plan-step adapter; a carried approval names its relay`,
      canonical:
        "packages/runtime/src/relay-binding.ts (RelayBinding, RelayBindingSnapshot) + MotebitRuntime.bindRelay / unbindRelay / _relayBinding; packages/runtime/src/plan-step-adapter.ts (PlanStepTransport, PlanStepAdapterOwner)",
      fix: "read the relay per call from the binding snapshot (`getBinding()` in a manager, `this._relayBinding` in the runtime) at the call's start and pass it down to relay-delegation.ts functions; never store a relay URL, token source or key in a config, property or module variable; replace a removed enable/disable call with `runtime.bindRelay({ syncUrl, authToken, relayPublicKey?, tools, invokeCapability })` / `runtime.unbindRelay()`. For a plan-step adapter (A1–A3, A5): pass the surface's transport hooks as `bindRelay({ ..., planSteps: { sendRaw, onCustomMessage, fetch? } })` or call `runtime.createPollingDelegationAdapter()`; never construct one. For A4: derive the relay from the binding inside the factory. For A6: copy the relay columns from the approval_request chunk (`...relayColumnsOf(chunk)`), or pass `relay_pin_key: null, relay_public_key: null, relay_bound: false` for a row that is never drained. For A7: pass `approvedUnderRelay` (from the row), never a ToolCall",
      sites: r.violations,
      doctrine:
        "design runtime-relay-binding rev 6 §3.5 and 4b rev 10.1 §3.6; docs/doctrine/composition-preserves-enforcement.md (one holder, so a switch cannot leave a call on the old relay)",
    });
  }
  process.stdout.write(
    `✓ check-runtime-single-relay-binding: T1 read ${r.typesChecked} type(s)/parameter(s) (the named configs + every constructor and method parameter of InteractiveDelegationManager and InvokeCapabilityManager); ` +
      `T2 read ${r.storedChecked} typed declaration(s) in ${RUNTIME_SRC}/{${STORED_FILES.join(",")}} (one exempt: ${BINDING_FIELD.cls}.${BINDING_FIELD.name}); ` +
      `T3 scanned ${r.removedNameFiles} .ts/.tsx/.mts/.cts file(s) repo-wide (tests included; node_modules, build output and dot-directories excluded) for calls to ${[...REMOVED_NAMES].join(", ")}; T4 presence held; ` +
      `A1–A3/A5 parsed ${r.adapterFiles} non-test product file(s) (packages/, apps/, services/) of those ${r.removedNameFiles} that name an adapter keyword (any naming of the two adapter classes or a runtime/planner alias of them, create*DelegationAdapter definitions, hand-built delegateStep by any key in packages/ (outside runtime and planner), apps/ and services/, RelayDelegationConfig / PlanEngine config holders); A4 read createSovereignDelegationAdapter's parameters; A6 checked ${r.approvalWriters} approval-row writer(s); A7 checked ${r.humanApprovedCalls} invokeLocalTool(…, { humanApproved }) call(s) and the runtime's options type; A8 read every setDelegationAdapter call in those files outside packages/runtime.\n  ${BLIND_SPOTS}\n`,
  );
}

main();
