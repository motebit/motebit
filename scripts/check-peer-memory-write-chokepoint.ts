#!/usr/bin/env tsx
/**
 * check-peer-memory-write-chokepoint — a remote or peer caller's memory write
 * has ONE door, and every raw graph write is a reviewed, allowlisted site.
 *
 * #956: the service path (`wireServerDeps`) wrote a remote caller's
 * `motebit_remember` content straight into the owner's graph with
 * `runtime.memory.formMemory`, skipping the memory governor — a stranger's
 * AWS key or prompt injection was stored at confidence 0.7. The fix is one
 * primitive, `MotebitRuntime.storePeerMemory` (fixed peer floor, PERSISTENT
 * only, hard-coded `peer_agent`, refusal returned as a value). This gate keeps
 * it the only door. TypeScript AST (`ts.createSourceFile` + `forEachChild`),
 * modelled on check-credit-caller-allowlist / check-allocation-money-chokepoint.
 *
 * Scan set: every `.ts` / `.tsx` / `.mts` / `.cts` file under `packages/`,
 * `apps/` and `services/`, minus tests (`__tests__/`, `*.test.*`,
 * `*.spec.*`), `*.d.ts`, and the `node_modules/`, `dist/` and dot-directories
 * (`.next/`, `.turbo/`, …: generated). Directories are walked with lstat and
 * symlinks are never followed.
 *
 *   Rule 1  mcp-server holds no graph write. In non-test
 *           `packages/mcp-server/src`, no identifier (outside a type position)
 *           and no string literal is a graph-mutating name: formMemory,
 *           consolidateAndForm, supersedeMemoryByNodeId, link, saveNode,
 *           pinMemory, deleteMemory. Member access, bracket access,
 *           destructuring and aliasing are all identifiers or literals.
 *   Rule 2  Exactly four peer-write definitions exist: a `storeMemory`
 *           property assignment, shorthand property, method, or `X.storeMemory
 *           = …` / `X["storeMemory"] = …` assignment; or a `case` /
 *           `===`/`==` arm on the act kind `"memory_store"` /
 *           `"peer_memory_store"`. (Interface and type members are not
 *           definitions.) Three must call `storePeerMemory(…)`; the attached
 *           forwarder must call `client.act("peer_memory_store", …)`; none may
 *           name a Rule-1 or Rule-4 identifier.
 *   Rule 3  The `"peer_agent"` literal appears only inside `storePeerMemory`,
 *           inside `turnMemorySource` (packages/ai-core/src/memory-provenance.ts),
 *           and in the registry declarations (packages/protocol/src/memory-source.ts,
 *           packages/wire-schemas/src/{consolidation-mutation-manifest,memory-events}.ts).
 *           A cheap tripwire for a new peer write that stamps the literal; it
 *           does NOT catch a raw write with another source — Rule 4 does.
 *   Rule 4  Graph-write chokepoint. Every occurrence of formMemory,
 *           consolidateAndForm, formMemoriesFromCandidates or
 *           supersedeMemoryByNodeId — an Identifier in any non-type position
 *           (call, `.call`/`.bind`/`.apply` receiver, element access,
 *           destructuring, import specifier, shorthand property) or a string /
 *           no-substitution template literal with that text in ANY position —
 *           outside packages/memory-graph/src sits under an ALLOWLIST key
 *           `file#enclosingDeclaration` with an EXACT count. Type positions
 *           exempt: the name of a MethodSignature / PropertySignature, an
 *           identifier inside a TypeReference / TypeQuery / IndexedAccessType,
 *           and an ExpressionWithTypeArguments under a HeritageClause.
 *
 * Usage: tsx scripts/check-peer-memory-write-chokepoint.ts   # exit 1 on violation
 * Doctrine: docs/doctrine/memory-provenance.md § "Failure modes, named" — Peer writes (#956);
 * docs/doctrine/composition-preserves-enforcement.md (reduce the seams).
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";
import { formatRepair } from "./lib/gate-report.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const ROOTS = ["packages", "apps", "services"];
const EXTENSIONS = [".ts", ".tsx", ".mts", ".cts"];

const MCP_SERVER_SRC = "packages/mcp-server/src/";
const MEMORY_GRAPH_SRC = "packages/memory-graph/src/";

/** Rule 1: graph-mutating names mcp-server may not hold. */
const RULE1_NAMES = new Set([
  "formMemory",
  "consolidateAndForm",
  "supersedeMemoryByNodeId",
  "link",
  "saveNode",
  "pinMemory",
  "deleteMemory",
]);
/** Rule 4: graph-write names whose every use is allowlisted. */
const RULE4_NAMES = new Set([
  "formMemory",
  "consolidateAndForm",
  "formMemoriesFromCandidates",
  "supersedeMemoryByNodeId",
]);
/** Rule 2: names forbidden inside a peer-write definition. */
const DEFINITION_FORBIDDEN = new Set([...RULE1_NAMES, ...RULE4_NAMES]);
const ACT_KINDS = new Set(["memory_store", "peer_memory_store"]);
const EXPECTED_DEFINITIONS = 4;

/** Rule 3 allowances. */
const PEER_AGENT_FILES = new Set([
  "packages/protocol/src/memory-source.ts",
  "packages/wire-schemas/src/consolidation-mutation-manifest.ts",
  "packages/wire-schemas/src/memory-events.ts",
]);
const PEER_AGENT_KEYS = new Set([
  "packages/runtime/src/motebit-runtime.ts#storePeerMemory",
  "packages/ai-core/src/memory-provenance.ts#turnMemorySource",
]);

/**
 * Rule 4 allowlist: every reviewed graph-write site, `file#enclosingDeclaration`
 * → exact occurrence count. Adding a key is a security decision: say whose
 * words the write carries and which governance it ran under.
 */
const ALLOWLIST: ReadonlyArray<{ key: string; count: number; why: string }> = [
  {
    key: "packages/runtime/src/motebit-runtime.ts#storePeerMemory",
    count: 1,
    why: "THE peer write (#956): fixed peer floor, PERSISTENT only, hard-coded peer_agent",
  },
  {
    key: "packages/runtime/src/motebit-runtime.ts#formDeferredMemories",
    count: 1,
    why: "deferred turn formation: the loop's governed candidates, mode decided by the turn (#943)",
  },
  {
    key: "packages/runtime/src/motebit-runtime.ts#<module>",
    count: 1,
    why: "import specifier of formMemoriesFromCandidates (used only in formDeferredMemories)",
  },
  {
    key: "packages/ai-core/src/loop.ts#runTurnStreaming",
    count: 1,
    why: "inline turn formation: governor-evaluated candidates, provenance from turnMemorySource",
  },
  {
    key: "packages/ai-core/src/loop.ts#<module>",
    count: 1,
    why: "import specifier of formMemoriesFromCandidates (used only in runTurnStreaming)",
  },
  {
    key: "packages/runtime/src/consolidation-cycle.ts#consolidatePhase",
    count: 2,
    why: "consolidation cycle (proactive interior): consolidation_derived merges of existing nodes",
  },
  {
    key: "packages/reflection/src/engine.ts#persistHighSignalInsights",
    count: 1,
    why: "owner write: reflection insights from the owner's own interior",
  },
  {
    key: "apps/cli/src/scheduler.ts#persistReflectionMemories",
    count: 1,
    why: "owner write: scheduler reflection",
  },
  {
    key: "apps/cli/src/scheduler.ts#formGoalOutcomeMemory",
    count: 1,
    why: "owner write: the outcome of the owner's own goal",
  },
  {
    key: "apps/desktop/src/memory-commands.ts#formMemoryDirect",
    count: 1,
    why: "owner write: the desktop owner's own memory panel",
  },
  {
    key: "apps/cli/src/runtime-factory.ts#supersedeMemory",
    count: 1,
    why: "owner act: the memory tool's supersede, under the turn's own provenance",
  },
  {
    key: "apps/desktop/src/desktop-tools.ts#supersedeMemory",
    count: 1,
    why: "owner act: the memory tool's supersede, under the turn's own provenance",
  },
  {
    key: "apps/mobile/src/mobile-app.ts#supersedeMemory",
    count: 1,
    why: "owner act: the memory tool's supersede, under the turn's own provenance",
  },
  {
    key: "apps/web/src/web-app.ts#supersedeMemory",
    count: 1,
    why: "owner act: the memory tool's supersede, under the turn's own provenance",
  },
];

interface Finding {
  rule: string;
  site: string;
}

function walk(dir: string, out: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    if (entry === "__tests__") continue;
    const full = join(dir, entry);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      walk(full, out);
    } else if (
      st.isFile() &&
      EXTENSIONS.some((ext) => entry.endsWith(ext)) &&
      !/\.d\.[cm]?ts$/.test(entry) &&
      !/\.(test|spec)\.[cm]?tsx?$/.test(entry)
    ) {
      out.push(full);
    }
  }
}

function scriptKind(file: string): ts.ScriptKind {
  return file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
}

/** Name text of a declaration name / property name, or null when computed. */
function nameText(n: ts.Node | undefined): string | null {
  if (n === undefined) return null;
  if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) return n.text;
  if (ts.isStringLiteralLike(n) || ts.isNumericLiteral(n)) return n.text;
  return null;
}

/** The left-hand name a function is assigned to by `a.b = () => …` / `a["b"] = …` / `b = …`. */
function assignedName(left: ts.Expression): string | null {
  if (ts.isPropertyAccessExpression(left)) return left.name.text;
  if (ts.isElementAccessExpression(left) && ts.isStringLiteralLike(left.argumentExpression)) {
    return left.argumentExpression.text;
  }
  if (ts.isIdentifier(left)) return left.text;
  return null;
}

/** The enclosing declaration name (v6 L1), or `<module>`. */
function enclosingDeclaration(node: ts.Node): string {
  for (let n: ts.Node | undefined = node.parent; n !== undefined; n = n.parent) {
    if (ts.isFunctionDeclaration(n) && n.name) return n.name.text;
    if (ts.isMethodDeclaration(n)) {
      const t = nameText(n.name);
      if (t !== null) return t;
    }
    if (ts.isConstructorDeclaration(n)) return "constructor";
    if (ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n)) {
      const t = nameText(n.name);
      if (t !== null) return t;
    }
    if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) {
      const p = n.parent;
      if (ts.isVariableDeclaration(p) && p.initializer === n) {
        const t = nameText(p.name);
        if (t !== null) return t;
      }
      if (ts.isPropertyAssignment(p) && p.initializer === n) {
        const t = nameText(p.name);
        if (t !== null) return t;
      }
      if (ts.isPropertyDeclaration(p) && p.initializer === n) {
        const t = nameText(p.name);
        if (t !== null) return t;
      }
      if (
        ts.isBinaryExpression(p) &&
        p.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        p.right === n
      ) {
        const t = assignedName(p.left);
        if (t !== null) return t;
      }
      // An unnamed callback: keep climbing.
    }
  }
  return "<module>";
}

/** Is this identifier in an exempt type position (v6 L3)? */
function inTypePosition(id: ts.Identifier): boolean {
  const p = id.parent;
  if ((ts.isMethodSignature(p) || ts.isPropertySignature(p)) && p.name === id) return true;
  for (let n: ts.Node | undefined = p; n !== undefined; n = n.parent) {
    if (ts.isTypeReferenceNode(n) || ts.isTypeQueryNode(n) || ts.isIndexedAccessTypeNode(n)) {
      return true;
    }
    if (ts.isExpressionWithTypeArguments(n) && n.parent && ts.isHeritageClause(n.parent)) {
      return true;
    }
    if (ts.isStatement(n) || ts.isSourceFile(n)) break;
  }
  return false;
}

/** Every occurrence of a name in `names` inside `root` (identifiers outside type positions, any literal). */
function occurrences(
  root: ts.Node,
  names: ReadonlySet<string>,
): Array<{ node: ts.Node; name: string }> {
  const out: Array<{ node: ts.Node; name: string }> = [];
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && names.has(n.text) && !inTypePosition(n)) {
      out.push({ node: n, name: n.text });
    } else if (
      (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) &&
      names.has(n.text)
    ) {
      out.push({ node: n, name: n.text });
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return out;
}

function calleeName(call: ts.CallExpression): string | null {
  const e = call.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  if (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression)) {
    return e.argumentExpression.text;
  }
  return null;
}

function containsCall(root: ts.Node, pred: (c: ts.CallExpression) => boolean): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(n) && pred(n)) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(root);
  return found;
}

const isStorePeerMemoryCall = (c: ts.CallExpression): boolean =>
  calleeName(c) === "storePeerMemory";

const isForwarderCall = (c: ts.CallExpression): boolean =>
  ts.isPropertyAccessExpression(c.expression) &&
  c.expression.name.text === "act" &&
  ts.isIdentifier(c.expression.expression) &&
  c.expression.expression.text === "client" &&
  c.arguments.length >= 1 &&
  ts.isStringLiteralLike(c.arguments[0]!) &&
  c.arguments[0].text === "peer_memory_store";

/** A peer-write definition: its site and the body that must route through the chokepoint. */
interface Definition {
  site: string;
  body: ts.Node;
}

function definitionsIn(sf: ts.SourceFile, rel: string, line: (n: ts.Node) => number): Definition[] {
  const defs: Definition[] = [];
  const add = (n: ts.Node, body: ts.Node, what: string): void => {
    defs.push({ site: `${rel}:${line(n)} (${what})`, body });
  };
  const isActKind = (e: ts.Node): boolean => ts.isStringLiteralLike(e) && ACT_KINDS.has(e.text);
  const visit = (n: ts.Node): void => {
    if (ts.isPropertyAssignment(n) && nameText(n.name) === "storeMemory") {
      add(n, n.initializer, "storeMemory: property");
    } else if (ts.isShorthandPropertyAssignment(n) && n.name.text === "storeMemory") {
      add(n, n, "{ storeMemory } shorthand");
    } else if (ts.isMethodDeclaration(n) && nameText(n.name) === "storeMemory") {
      add(n, n.body ?? n, "storeMemory() method");
    } else if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      (ts.isPropertyAccessExpression(n.left) || ts.isElementAccessExpression(n.left)) &&
      assignedName(n.left) === "storeMemory"
    ) {
      add(n, n.right, "X.storeMemory = assignment");
    } else if (ts.isCaseClause(n) && isActKind(n.expression)) {
      add(n, n, `case "${(n.expression as ts.StringLiteral).text}"`);
    } else if (
      ts.isBinaryExpression(n) &&
      (n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
        n.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken) &&
      (isActKind(n.left) || isActKind(n.right))
    ) {
      const p = n.parent;
      const body = ts.isIfStatement(p) && p.expression === n ? p.thenStatement : n;
      add(n, body, "act-kind comparison");
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return defs;
}

function main(): void {
  const files: string[] = [];
  for (const root of ROOTS) walk(join(REPO_ROOT, root), files);
  files.sort();

  const findings: Finding[] = [];
  const keyCounts = new Map<string, number>();
  const keySites = new Map<string, string[]>();
  const definitions: Array<{ site: string; kind: "writer" | "forwarder" | "neither" }> = [];
  let mcpServerFiles = 0;
  let peerAgentLiterals = 0;

  for (const file of files) {
    const rel = relative(REPO_ROOT, file).split("\\").join("/");
    const sf = ts.createSourceFile(
      file,
      readFileSync(file, "utf-8"),
      ts.ScriptTarget.Latest,
      true,
      scriptKind(file),
    );
    const line = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const text = (n: ts.Node): string =>
      (n.parent ?? n).getText(sf).replace(/\s+/g, " ").slice(0, 90);

    // Rule 1
    if (rel.startsWith(MCP_SERVER_SRC)) {
      mcpServerFiles++;
      for (const o of occurrences(sf, RULE1_NAMES)) {
        findings.push({
          rule: "R1",
          site: `${rel}:${line(o.node)} — graph-mutating name \`${o.name}\` in mcp-server: ${text(o.node)}`,
        });
      }
    }

    // Rule 4
    if (!rel.startsWith(MEMORY_GRAPH_SRC)) {
      for (const o of occurrences(sf, RULE4_NAMES)) {
        const key = `${rel}#${enclosingDeclaration(o.node)}`;
        keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
        const sites = keySites.get(key) ?? [];
        sites.push(`${rel}:${line(o.node)} \`${o.name}\`: ${text(o.node)}`);
        keySites.set(key, sites);
      }
    }

    // Rule 2
    for (const def of definitionsIn(sf, rel, line)) {
      const writer = containsCall(def.body, isStorePeerMemoryCall);
      const forwarder = containsCall(def.body, isForwarderCall);
      const forbidden = occurrences(def.body, DEFINITION_FORBIDDEN);
      for (const o of forbidden) {
        findings.push({
          rule: "R2",
          site: `${def.site} — a peer-write definition names \`${o.name}\` (line ${line(o.node)}): it must hold no graph write of its own`,
        });
      }
      definitions.push({
        site: def.site,
        kind: writer ? "writer" : forwarder ? "forwarder" : "neither",
      });
    }

    // Rule 3
    if (!PEER_AGENT_FILES.has(rel)) {
      const visit = (n: ts.Node): void => {
        if (
          (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) &&
          n.text === "peer_agent"
        ) {
          peerAgentLiterals++;
          const key = `${rel}#${enclosingDeclaration(n)}`;
          if (!PEER_AGENT_KEYS.has(key)) {
            findings.push({
              rule: "R3",
              site: `${rel}:${line(n)} — the "peer_agent" literal outside storePeerMemory / turnMemorySource (${key})`,
            });
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
  }

  // Rule 2 totals
  if (definitions.length !== EXPECTED_DEFINITIONS) {
    findings.push({
      rule: "R2",
      site: `expected exactly ${EXPECTED_DEFINITIONS} peer-write definitions (service.ts, daemon.ts in-process + attached forwarder, attached-surface.ts peer_memory_store arm) — found ${definitions.length}: ${definitions.map((d) => d.site).join("; ")}`,
    });
  }
  for (const d of definitions) {
    if (d.kind === "neither") {
      findings.push({
        rule: "R2",
        site: `${d.site} — neither calls \`storePeerMemory(\` nor forwards with \`client.act("peer_memory_store", …)\``,
      });
    }
  }
  const writers = definitions.filter((d) => d.kind === "writer").length;
  const forwarders = definitions.filter((d) => d.kind === "forwarder").length;
  if (definitions.length === EXPECTED_DEFINITIONS && (writers !== 3 || forwarders !== 1)) {
    findings.push({
      rule: "R2",
      site: `expected 3 definitions calling storePeerMemory and 1 attached forwarder — found ${writers} and ${forwarders}`,
    });
  }

  // Rule 4 totals
  const allowed = new Map(ALLOWLIST.map((a) => [a.key, a.count]));
  for (const [key, count] of keyCounts) {
    const want = allowed.get(key);
    if (want === undefined) {
      findings.push({
        rule: "R4",
        site: `${key} — graph write outside the allowlist (${count}): ${(keySites.get(key) ?? []).join(" | ")}`,
      });
    } else if (want !== count) {
      findings.push({
        rule: "R4",
        site: `${key} — ${count} graph-write occurrence(s), allowlisted for exactly ${want}: ${(keySites.get(key) ?? []).join(" | ")}`,
      });
    }
  }
  for (const a of ALLOWLIST) {
    if (!keyCounts.has(a.key)) {
      findings.push({
        rule: "R4",
        site: `${a.key} — allowlisted but no longer present: remove the stale ALLOWLIST entry`,
      });
    }
  }

  const exts = EXTENSIONS.join("/");
  console.log(
    `check-peer-memory-write-chokepoint: ${files.length} non-test ${exts} source file(s) parsed under ` +
      `packages/, apps/, services/ (${mcpServerFiles} in packages/mcp-server/src); ` +
      `${definitions.length} peer-write definition(s) (${writers} via storePeerMemory, ${forwarders} attached forwarder); ` +
      `${[...keyCounts.values()].reduce((a, b) => a + b, 0)} graph-write occurrence(s) across ${keyCounts.size} key(s) ` +
      `against ${ALLOWLIST.length} allowlisted key(s); ${peerAgentLiterals} "peer_agent" literal(s) outside the registry files.`,
  );

  if (findings.length === 0) {
    console.log(
      "✓ Every peer memory write goes through MotebitRuntime.storePeerMemory, and every raw graph write is allowlisted.",
    );
    return;
  }
  process.stderr.write(
    formatRepair({
      invariant: `${findings.length} peer-memory-write chokepoint violation(s) — a remote or peer caller's memory must be written only by MotebitRuntime.storePeerMemory (#956)`,
      sites: findings.map((f) => `[${f.rule}] ${f.site}`),
      canonical:
        "packages/runtime/src/motebit-runtime.ts (storePeerMemory) + scripts/check-peer-memory-write-chokepoint.ts (ALLOWLIST)",
      fix:
        "Route a peer/remote memory write through `runtime.storePeerMemory(content, sensitivity, embed)` " +
        '(attached frontends: `client.act("peer_memory_store", …)`) and remove the raw graph write. ' +
        "A new OWNER write that is genuinely not a peer's words: add its `file#enclosingDeclaration` key " +
        "to ALLOWLIST with the exact count and a one-line justification — that edit is the review. " +
        "Never add a key for code that writes another principal's words.",
      doctrine:
        "docs/doctrine/memory-provenance.md (peer writes, #956) + docs/doctrine/composition-preserves-enforcement.md",
    }),
  );
  process.exit(1);
}

main();
