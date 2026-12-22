/**
 * consent.ts's scope statement, enforced (#1296 review).
 *
 * Scans every non-test source file under apps/cli/src for stdin reads
 * (`createInterface(`, `.question(`, a call of `askQuestion(`) and y/n
 * consent markers (a `[y/N]` or `(y/n)` prompt, an answer compared to "y",
 * a `/^y(es)?$/` test). The census must equal the table below, and every
 * file in it must be named in consent.ts — guarded or out of scope. A sixth
 * y/n read, or a new stdin reader, changes a count and fails here until it
 * is guarded (consentReadable / askQuestion) and added to consent.ts.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..");

const READ = /createInterface\(|\.question\(|(?<!function )askQuestion\(/;
const YES_NO = /\[y\/N\]|\(y\/n\)|===\s*"y"|\/\^y\(es\)\?\$\//i;

type Scope = "guarded" | "out of scope";
interface Census {
  reads: number;
  yesNo: number;
}

/** The accounted-for census: [file, stdin reads, y/n markers, scope]. */
const EXPECTED: ReadonlyArray<[string, number, number, Scope]> = [
  ["attached-repl.ts", 1, 2, "guarded"],
  ["identity.ts", 1, 0, "out of scope"],
  ["stream.ts", 1, 2, "guarded"],
  ["subcommands/attest.ts", 1, 0, "out of scope"],
  ["subcommands/export.ts", 1, 0, "out of scope"],
  ["subcommands/migrate.ts", 2, 2, "guarded"],
  ["subcommands/restore.ts", 2, 0, "out of scope"],
  ["subcommands/rotate.ts", 1, 0, "out of scope"],
  ["subcommands/seed.ts", 2, 1, "guarded"],
  // One guarded y/n read plus the out-of-scope unlock passphrase.
  ["subcommands/skills.ts", 3, 2, "guarded"],
  ["subcommands/sync.ts", 2, 2, "guarded"],
];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== "__tests__") out.push(...sourceFiles(p));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts")) {
      out.push(p);
    }
  }
  return out;
}

function census(): Map<string, Census> {
  const found = new Map<string, Census>();
  for (const file of sourceFiles(SRC)) {
    let reads = 0;
    let yesNo = 0;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      const t = line.trim();
      if (t.startsWith("*") || t.startsWith("//") || t.startsWith("/*")) continue;
      if (READ.test(t)) reads++;
      if (YES_NO.test(t)) yesNo++;
    }
    if (reads > 0 || yesNo > 0) {
      found.set(relative(SRC, file).split("\\").join("/"), { reads, yesNo });
    }
  }
  return found;
}

describe("consent.ts's scope is enforced, not just written down (#1296 review)", () => {
  it("every stdin read and y/n prompt in apps/cli/src is one consent.ts accounts for", () => {
    const found = [...census()]
      .map(([file, c]) => `${file} reads=${c.reads} yes_no=${c.yesNo}`)
      .sort();
    const expected = EXPECTED.map(([f, r, y]) => `${f} reads=${r} yes_no=${y}`).sort();
    expect(found).toEqual(expected);
  });

  it("consent.ts names every file in the census", () => {
    const scope = readFileSync(join(SRC, "consent.ts"), "utf8");
    for (const [file] of EXPECTED) expect(scope).toContain(file);
  });

  it("a file holding a y/n marker is a guarded one", () => {
    for (const [file, , yesNo, scope] of EXPECTED) {
      if (yesNo > 0) expect(`${file}: ${scope}`).toBe(`${file}: guarded`);
    }
  });
});
