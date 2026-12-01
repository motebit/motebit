/**
 * The CLI builds a relay sync transport only through its KEYED FACTORY,
 * and the factory builds nothing without the sync encryption key.
 *
 * Until 2026-11-30 a CLI whose identity key did not open (no passphrase,
 * a failed decrypt) still synced: `createRelayEventTransport` fell back to
 * a raw HTTP transport, the REPL's `/sync` pushed conversations and plans
 * through bare `HttpConversationSyncAdapter` / `HttpPlanSyncAdapter`, and
 * the daemon held a relay socket with no command handler. Every event,
 * plan and conversation that process wrote reached the relay in
 * plaintext — the medical memory a sync-encryption arc exists to keep off
 * the relay, sent readable by the one surface nobody was watching.
 *
 * Now a keyless CLI prints "sync paused: unlock the identity to enable
 * encrypted sync" and runs offline. Nothing fails if a new door builds a
 * raw adapter: the push succeeds, the tests pass, and the only thing wrong
 * is that the bytes are readable. So this gate holds the shape:
 *
 *   1. No `new HttpEventStoreAdapter(` / `new HttpPlanSyncAdapter(` /
 *      `new HttpConversationSyncAdapter(` / `new WebSocketEventStoreAdapter(`
 *      in `apps/cli/src` (tests excluded) outside the keyed factory,
 *      `apps/cli/src/relay-sync-socket.ts`.
 *   2. Inside the factory, every such construction sits in an exported
 *      function that returns `null` when `opts.encKey` is absent
 *      (`if (!opts.encKey) return null;`) BEFORE the construction — the
 *      factory's predicate is "encKey present".
 *
 * Aperture: direct `new` expressions of those four class names, comments
 * stripped. NOT caught: a construction through an alias of the class
 * (`const C = HttpPlanSyncAdapter; new C(…)`), a factory in another
 * package that builds one on the CLI's behalf, and a raw transport the
 * relay-client or runtime constructs.
 *
 * Exit 1 on any violation.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { failWithRepair } from "./lib/gate-report.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
const SCAN_ROOT = "apps/cli/src";
const FACTORY = "apps/cli/src/relay-sync-socket.ts";
const CLASSES = [
  "HttpEventStoreAdapter",
  "HttpPlanSyncAdapter",
  "HttpConversationSyncAdapter",
  "WebSocketEventStoreAdapter",
];
const CONSTRUCTION = new RegExp(`\\bnew\\s+(${CLASSES.join("|")})\\s*\\(`, "g");
const PREDICATE = /if\s*\(\s*!\s*opts\.encKey\s*\)\s*return\s+null\s*;/;

function* walk(dir: string): Generator<string> {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries.sort()) {
    if (entry === "__tests__" || entry === "node_modules" || entry === "dist") continue;
    const full = join(dir, entry);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) yield* walk(full);
    else if (/\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry)) yield full;
  }
}

/** Blank comments, keeping offsets, so prose that names a class is not a construction. */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(
      /(^|[^:"'`])\/\/[^\n]*/g,
      (m, lead: string) => lead + " ".repeat(m.length - lead.length),
    );
}

function lineOf(src: string, index: number): number {
  return src.slice(0, index).split("\n").length;
}

function main(): void {
  let scanned = 0;
  let constructions = 0;
  const outside: string[] = [];
  const unguarded: string[] = [];
  for (const file of walk(join(ROOT, SCAN_ROOT))) {
    scanned++;
    const rel = relative(ROOT, file);
    const code = stripComments(readFileSync(file, "utf-8"));
    for (const m of code.matchAll(CONSTRUCTION)) {
      constructions++;
      const site = `${rel}:${lineOf(code, m.index)}: new ${m[1]}(`;
      if (rel !== FACTORY) {
        outside.push(site);
        continue;
      }
      // The enclosing exported function: the last `export function` before
      // the construction. Its body up to the construction must carry the
      // keyed predicate.
      const fnStart = code.lastIndexOf("export function", m.index);
      if (fnStart === -1 || !PREDICATE.test(code.slice(fnStart, m.index))) {
        unguarded.push(site);
      }
    }
  }

  const sites = [
    ...outside.map((s) => `${s} — outside the keyed factory`),
    ...unguarded.map((s) => `${s} — not behind \`if (!opts.encKey) return null;\``),
  ];
  if (sites.length > 0) {
    failWithRepair({
      invariant: `check-cli-keyed-sync: ${sites.length} relay sync transport(s) in apps/cli are built where a missing sync key would not stop them — a keyless CLI would sync in plaintext`,
      canonical: `${FACTORY} — createRelayEventTransport / createRelaySyncSocket / createPlanSyncRemote / createConversationSyncRemote`,
      fix: "Build the transport through the keyed factory in apps/cli/src/relay-sync-socket.ts, passing `encKey`, and handle its `null` (print `SYNC_PAUSED_LINE` and stay offline). A new constructor inside the factory must be an exported function that starts with `if (!opts.encKey) return null;` and wraps the transport in its Encrypted* adapter.",
      sites,
      doctrine:
        "command-reply-and-cli-plaintext-containment design rev 3.1 §6 (d): the keyless CLI builds no sync transport",
    });
  }

  console.log(
    `✓ check-cli-keyed-sync: ${scanned} source file(s) scanned under ${SCAN_ROOT} (tests excluded), comments stripped; ${constructions} construction(s) of ${CLASSES.join(" / ")}, all inside ${FACTORY} and each behind the \`encKey\` predicate. Blind to a construction through an alias of the class or a factory in another package.`,
  );
}

main();
