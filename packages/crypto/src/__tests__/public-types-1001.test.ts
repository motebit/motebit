/**
 * #1001: the published types of @motebit/crypto must match runtime behaviour.
 *
 * The package `typecheck` excludes `src/__tests__`, so type assertions in a
 * test file are never compiled. This test compiles the pin fixture
 * (`fixtures/public-types-1001.ts`) with the TypeScript compiler and the
 * package's own tsconfig, then asserts each `#region pin:<name>` has no
 * diagnostic. Reverting any one type fix turns its region's test red.
 */
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { beforeAll, describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..", "..");
const fixture = join(here, "fixtures", "public-types-1001.ts");
const control = join(here, "fixtures", "__control-1001.ts");
const CONTROL_SOURCE = `export const notANumber: number = "a string";\n`;

const PINS = [
  "execution-receipt-suite",
  "execution-receipt-fields",
  "create-presentation",
  "sign-execution-receipt-public-key",
  "sign-tool-invocation-receipt-public-key",
  "sign-computer-session-receipt-public-key",
  "sign-approval-decision-public-key",
] as const;

interface Found {
  line: number;
  text: string;
}

let fixtureDiagnostics: Found[] = [];
let controlDiagnostics: Found[] = [];
let regions = new Map<string, { start: number; end: number }>();

function flatten(d: ts.Diagnostic): Found {
  const line =
    d.file && d.start !== undefined ? d.file.getLineAndCharacterOfPosition(d.start).line + 1 : 0;
  return { line, text: ts.flattenDiagnosticMessageText(d.messageText, "\n") };
}

beforeAll(() => {
  const configPath = join(pkgRoot, "tsconfig.json");
  const read = ts.readConfigFile(configPath, (p) => ts.sys.readFile(p));
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, pkgRoot);
  const options: ts.CompilerOptions = {
    ...parsed.options,
    noEmit: true,
    emitDeclarationOnly: false,
    declaration: false,
    composite: false,
    incremental: false,
  };

  const host = ts.createCompilerHost(options, true);
  const baseGetSourceFile = host.getSourceFile.bind(host);
  const baseFileExists = host.fileExists.bind(host);
  const baseReadFile = host.readFile.bind(host);
  host.fileExists = (f) => f === control || baseFileExists(f);
  host.readFile = (f) => (f === control ? CONTROL_SOURCE : baseReadFile(f));
  host.getSourceFile = (f, lang, onError, create) =>
    f === control
      ? ts.createSourceFile(f, CONTROL_SOURCE, lang, true)
      : baseGetSourceFile(f, lang, onError, create);

  const program = ts.createProgram({ rootNames: [fixture, control], options, host });
  const all = ts.getPreEmitDiagnostics(program);
  fixtureDiagnostics = all.filter((d) => d.file?.fileName === fixture).map(flatten);
  controlDiagnostics = all.filter((d) => d.file?.fileName === control).map(flatten);

  const lines = readFileSync(fixture, "utf8").split("\n");
  regions = new Map();
  let open: { name: string; start: number } | null = null;
  lines.forEach((text, i) => {
    const m = /^\/\/ #region pin:(\S+)/.exec(text);
    if (m) open = { name: m[1]!, start: i + 1 };
    else if (/^\/\/ #endregion/.test(text) && open) {
      regions.set(open.name, { start: open.start, end: i + 1 });
      open = null;
    }
  });
}, 120_000);

function inRegion(name: string): Found[] {
  const r = regions.get(name);
  if (!r) throw new Error(`fixture has no region pin:${name}`);
  return fixtureDiagnostics.filter((d) => d.line >= r.start && d.line <= r.end);
}

describe("public types match runtime (#1001)", () => {
  it("the compiler harness reports a type error when there is one (control)", () => {
    expect(controlDiagnostics.length).toBeGreaterThan(0);
  });

  it("every pin region is present in the fixture", () => {
    expect([...regions.keys()].sort()).toEqual([...PINS].sort());
  });

  it("the fixture has no diagnostic outside the pin regions", () => {
    const outside = fixtureDiagnostics.filter(
      (d) => ![...regions.values()].some((r) => d.line >= r.start && d.line <= r.end),
    );
    expect(outside).toEqual([]);
  });

  it("ExecutionReceipt accepts the suite signExecutionReceipt stamps", () => {
    expect(inRegion("execution-receipt-suite")).toEqual([]);
  });

  it("ExecutionReceipt carries every field of the protocol ExecutionReceipt", () => {
    expect(inRegion("execution-receipt-fields")).toEqual([]);
  });

  it("createPresentation accepts this package's typed credentials", () => {
    expect(inRegion("create-presentation")).toEqual([]);
  });

  it("signExecutionReceipt's return type carries the public_key it embeds", () => {
    expect(inRegion("sign-execution-receipt-public-key")).toEqual([]);
  });

  it("signToolInvocationReceipt's return type carries the public_key it embeds", () => {
    expect(inRegion("sign-tool-invocation-receipt-public-key")).toEqual([]);
  });

  it("signComputerSessionReceipt's return type carries the public_key it embeds", () => {
    expect(inRegion("sign-computer-session-receipt-public-key")).toEqual([]);
  });

  it("signApprovalDecision's return type carries the public_key it embeds", () => {
    expect(inRegion("sign-approval-decision-public-key")).toEqual([]);
  });
});
