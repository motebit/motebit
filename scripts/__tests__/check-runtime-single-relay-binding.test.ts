/**
 * check-runtime-single-relay-binding — real-repo smoke + planted breaks.
 *
 * Each planted case copies the runtime's non-test source and one surface
 * file into a temp tree, applies ONE edit that re-opens the class (a second
 * relay holder, in a shape main used or a near variant), and requires the
 * gate to fail naming it. If a rule is weakened, its planted case stops
 * failing and this goes red. These temp trees are the gate's own test
 * fixtures — the only thing its removed-names rule does not see in the repo.
 *
 * Design: runtime-relay-binding rev 6 §3.5 and section 5 ("Gate: green on
 * the branch, red on each planted shape").
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hasApertureDisclosure, hasRepairInstruction } from "../lib/gate-report.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..", "..");
const SCRIPT = resolve(ROOT, "scripts", "check-runtime-single-relay-binding.ts");
const TSX = resolve(ROOT, "node_modules", ".bin", "tsx");
const RT = "packages/runtime/src";
const SURFACE = "apps/web/src/web-app.ts";
/** Read by the 4b rule A5 (PlanEngineConfig declares no relay member). */
const PLAN_ENGINE = "packages/planner/src/plan-engine.ts";

// Each case type-checks the runtime's files in a fresh process.
vi.setConfig({ testTimeout: 120_000 });

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function run(root?: string) {
  return spawnSync(TSX, [SCRIPT, ...(root !== undefined ? ["--root", root] : [])], {
    encoding: "utf-8",
    cwd: ROOT,
  });
}

type Edit =
  | { file: string; from: string; to: string }
  | { file: string; append: string }
  | { file: string; create: string };

function plantedTree(edits: Edit[]): string {
  const dir = mkdtempSync(join(tmpdir(), "single-relay-binding-gate-"));
  temps.push(dir);
  cpSync(join(ROOT, RT), join(dir, RT), {
    recursive: true,
    filter: (src) => !src.includes("__tests__"),
  });
  mkdirSync(dirname(join(dir, SURFACE)), { recursive: true });
  cpSync(join(ROOT, SURFACE), join(dir, SURFACE));
  mkdirSync(dirname(join(dir, PLAN_ENGINE)), { recursive: true });
  cpSync(join(ROOT, PLAN_ENGINE), join(dir, PLAN_ENGINE));
  for (const e of edits) {
    const abs = join(dir, e.file);
    if ("create" in e) {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, `${e.create}\n`);
      continue;
    }
    const src = readFileSync(abs, "utf-8");
    if ("append" in e) {
      writeFileSync(abs, `${src}\n${e.append}\n`);
      continue;
    }
    const parts = src.split(e.from);
    if (parts.length !== 2) {
      throw new Error(`${e.file}: expected exactly one occurrence of ${JSON.stringify(e.from)}`);
    }
    writeFileSync(abs, parts.join(e.to));
  }
  return dir;
}

function expectFails(edits: Edit[], naming: string | RegExp): void {
  const r = run(plantedTree(edits));
  const out = `${r.stdout}${r.stderr}`;
  expect(r.status, out).toBe(1);
  if (typeof naming === "string") expect(out).toContain(naming);
  else expect(out).toMatch(naming);
  expect(hasRepairInstruction(out).ok, out).toBe(true);
}

const ID = `${RT}/interactive-delegation.ts`;
const IC = `${RT}/invoke-capability.ts`;
const MR = `${RT}/motebit-runtime.ts`;
const HF = `${RT}/hardware-attestation-fetcher.ts`;

describe("check-runtime-single-relay-binding", () => {
  it("passes on the repo and states what it read", () => {
    const r = run();
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    expect(r.stdout).toContain("check-runtime-single-relay-binding");
    expect(r.stdout).toMatch(/T2 read \d+ typed declaration/);
    expect(r.stdout).toMatch(/T3 scanned \d+ /);
    expect(r.stdout).toContain("NOT CAUGHT");
    expect(hasApertureDisclosure(r.stdout).ok).toBe(true);
  });

  it("passes on an unedited copy (the planted tree itself is sound)", () => {
    const r = run(plantedTree([]));
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
  });

  it("T1: a config type regaining syncUrl", () => {
    expectFails(
      [
        {
          file: ID,
          from: "export interface InteractiveDelegationConfig {",
          to: "export interface InteractiveDelegationConfig {\n  syncUrl: string;",
        },
      ],
      "T1: `InteractiveDelegationConfig` has relay member(s) syncUrl",
    );
  });

  it("T1: the fetcher config regaining baseUrl", () => {
    expectFails(
      [
        {
          file: HF,
          from: "export interface RelayCapabilitiesFetcherConfig {",
          to: "export interface RelayCapabilitiesFetcherConfig {\n  readonly baseUrl?: string;",
        },
      ],
      "T1: `RelayCapabilitiesFetcherConfig` has relay member(s) baseUrl",
    );
  });

  it("T1: main's enable(config) shape under a new type name (a method parameter)", () => {
    expectFails(
      [
        {
          file: ID,
          from: "  unregister(): void {",
          to: "  adopt(relay: { syncUrl: string; authToken: () => Promise<string> }): void {\n    void relay;\n  }\n\n  unregister(): void {",
        },
      ],
      /T1: InteractiveDelegationManager method adopt parameter `relay` has relay member\(s\) syncUrl, authToken/,
    );
  });

  it("T1: a manager constructor taking a relay config again", () => {
    expectFails(
      [
        {
          file: IC,
          from: "    private readonly getBinding: RelayBindingSource,\n  ) {}",
          to: "    private readonly getBinding: RelayBindingSource,\n    private readonly config?: { relayPublicKey: string },\n  ) {}",
        },
      ],
      /T1: InvokeCapabilityManager constructor parameter `config` has relay member\(s\) relayPublicKey/,
    );
  });

  it('T2: a Pick<SubmitAndPollParams, "syncUrl"> class field', () => {
    expectFails(
      [
        {
          file: ID,
          from: "export class InteractiveDelegationManager {",
          to: 'export class InteractiveDelegationManager {\n  private lastRelay: Pick<import("./relay-delegation.js").SubmitAndPollParams, "syncUrl"> | null = null;',
        },
      ],
      /T2: InteractiveDelegationManager property `lastRelay` holds relay member\(s\) syncUrl/,
    );
  });

  it("T2: a module `let` holding a config", () => {
    expectFails(
      [
        {
          file: IC,
          append:
            "// planted\nexport let lastTapRelay: { syncUrl: string; authToken: () => Promise<string> } | undefined;",
        },
      ],
      /T2: module variable `lastTapRelay` holds relay member\(s\) syncUrl, authToken/,
    );
  });

  it("T2: a second runtime field holding the binding's type (main's granted-spend coordinates)", () => {
    expectFails(
      [
        {
          file: MR,
          from: "  private _relayGeneration = 0;",
          to: '  private _relayGeneration = 0;\n  private _grantedSpend: Pick<RelayBinding, "syncUrl" | "relayPublicKey"> | null = null;',
        },
      ],
      /T2: MotebitRuntime property `_grantedSpend` holds relay member\(s\) syncUrl, relayPublicKey/,
    );
  });

  it("T2: an array of relay-shaped elements is NOT entered (the mcpConfigs exclusion by traversal)", () => {
    const r = run(
      plantedTree([
        {
          file: MR,
          from: "  private _relayGeneration = 0;",
          to: "  private _relayGeneration = 0;\n  private _plantedServers: Array<{ authToken: string }> = [];",
        },
      ]),
    );
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
  });

  it("T3: a removed-API call in a surface", () => {
    expectFails(
      [
        {
          file: SURFACE,
          append:
            "export function __planted(r: { enableInvokeCapability(c: unknown): void }): void {\n  r.enableInvokeCapability({});\n}",
        },
      ],
      /apps\/web\/src\/web-app\.ts:\d+ — T3: calls the removed `enableInvokeCapability`/,
    );
  });

  it("T3: a removed-API call through an element access", () => {
    expectFails(
      [
        {
          file: SURFACE,
          append:
            'export function __planted(r: Record<string, () => void>): void {\n  r["disableInteractiveDelegation"]!();\n}',
        },
      ],
      "T3: calls the removed `disableInteractiveDelegation`",
    );
  });

  it("T3: a string that only names a removed API is not a call", () => {
    const r = run(
      plantedTree([
        {
          file: SURFACE,
          append: 'export const __note = "enableInteractiveDelegation was removed";',
        },
      ]),
    );
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
  });

  it("T4: a manager class renamed away", () => {
    expectFails(
      [
        {
          file: IC,
          from: "export class InvokeCapabilityManager {",
          to: "export class TapManager {",
        },
      ],
      "class `InvokeCapabilityManager` is missing (T4 presence)",
    );
  });

  it("T4: the binding field renamed (it is then an ordinary holder)", () => {
    expectFails(
      [
        {
          file: MR,
          from: "  private _relayBinding: RelayBindingSnapshot | null = null;",
          to: "  private _relayBindingRenamed: RelayBindingSnapshot | null = null;",
        },
      ],
      /T2: MotebitRuntime property `_relayBindingRenamed` holds relay member\(s\)/,
    );
  });
});

// ── Part 4b (design runtime-relay-binding 4b rev 10.1 §3.6) ──────────────

function expectPasses(edits: Edit[]): void {
  const r = run(plantedTree(edits));
  expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
}

describe("check-runtime-single-relay-binding 4b: only the runtime builds a relay plan-step adapter", () => {
  it("states the 4b aperture on the repo", () => {
    const r = run();
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    expect(r.stdout).toMatch(/A1–A3\/A5 parsed \d+ non-test product file/);
    expect(r.stdout).toMatch(/A6 checked [1-9]\d* approval-row writer/);
    expect(r.stdout).toMatch(/A7 checked [1-9]\d* invokeLocalTool/);
  });

  it("A1: a surface constructing RelayDelegationAdapter", () => {
    expectFails(
      [
        {
          file: SURFACE,
          append: "export const __planted = new RelayDelegationAdapter({} as never);",
        },
      ],
      /apps\/web\/src\/web-app\.ts:\d+ — A1: names `RelayDelegationAdapter` outside packages\/runtime/,
    );
  });

  it("A1: through an import alias", () => {
    expectFails(
      [
        {
          file: SURFACE,
          append:
            'import { RelayDelegationAdapter as PlantedAdapter } from "@motebit/runtime";\nexport const __planted = new PlantedAdapter({} as never);',
        },
      ],
      "A1: names `RelayDelegationAdapter` outside packages/runtime",
    );
  });

  it("A1: a surface constructing SovereignDelegationAdapter", () => {
    expectFails(
      [
        {
          file: SURFACE,
          append: "export const __planted = new ns.SovereignDelegationAdapter({} as never);",
        },
      ],
      "A1: names `SovereignDelegationAdapter` outside packages/runtime",
    );
  });

  it("A2: a create*DelegationAdapter definition outside the runtime; a runtime.create…() call passes", () => {
    expectFails(
      [{ file: SURFACE, append: "export function createHttpPollingDelegationAdapter(): void {}" }],
      "A2: defines `createHttpPollingDelegationAdapter` outside packages/runtime",
    );
    expectFails(
      [{ file: SURFACE, append: "export const createPlantedDelegationAdapter = () => null;" }],
      "A2: defines `createPlantedDelegationAdapter`",
    );
    expectPasses([
      {
        file: SURFACE,
        append:
          "export function __planted(rt: { createPollingDelegationAdapter(): unknown }): unknown {\n  return rt.createPollingDelegationAdapter();\n}",
      },
    ]);
  });

  it("A3: a hand-built delegateStep object in apps/", () => {
    expectFails(
      [
        {
          file: SURFACE,
          append:
            "export const __planted = { relayIdentity: null, delegateStep: async () => { throw new Error(); } };",
        },
      ],
      /apps\/web\/src\/web-app\.ts:\d+ — A3: a hand-built plan-step adapter \(defines `delegateStep`\)/,
    );
  });

  it("A3: a hand-built adapter class in apps/", () => {
    expectFails(
      [
        {
          file: SURFACE,
          append: "export class __Planted {\n  async delegateStep(): Promise<void> {}\n}",
        },
      ],
      "A3: a hand-built plan-step adapter",
    );
  });

  it("A4: createSovereignDelegationAdapter taking a URL again", () => {
    expectFails(
      [
        {
          file: MR,
          from: "  createSovereignDelegationAdapter(opts?: {",
          to: "  createSovereignDelegationAdapter(discoveryUrl: string, opts?: {",
        },
      ],
      /A4: `createSovereignDelegationAdapter` parameter `discoveryUrl` names a relay/,
    );
  });

  it("A4: createSovereignDelegationAdapter taking a relay member in its options", () => {
    expectFails(
      [
        {
          file: MR,
          from: "  createSovereignDelegationAdapter(opts?: {\n",
          to: "  createSovereignDelegationAdapter(opts?: {\n    syncUrl?: string;\n",
        },
      ],
      /A4: `createSovereignDelegationAdapter` parameter `opts` names a relay \(syncUrl\)/,
    );
  });

  it("A5: RelayDelegationConfig named in a surface", () => {
    expectFails(
      [{ file: SURFACE, append: "export let __planted: RelayDelegationConfig | null = null;" }],
      "A5: names `RelayDelegationConfig` outside packages/runtime",
    );
  });

  it("A5: an adapter-config literal (syncUrl + socket hooks) in a surface", () => {
    expectFails(
      [
        {
          file: SURFACE,
          append:
            'export const __planted = { syncUrl: "https://x.invalid", sendRaw: () => {}, motebitId: "m" };',
        },
      ],
      "A5: a relay plan-step adapter config (syncUrl + socket hooks)",
    );
  });

  it("A5: new PlanEngine given a delegation adapter outside the runtime", () => {
    expectFails(
      [
        {
          file: SURFACE,
          append:
            "export const __planted = (s: never, a: never) => new PlanEngine(s, { delegationAdapter: a });",
        },
      ],
      "A5: `new PlanEngine` outside packages/runtime given delegationAdapter",
    );
  });

  it("A5: PlanEngineConfig regaining a relay member", () => {
    expectFails(
      [
        {
          file: PLAN_ENGINE,
          from: "export interface PlanEngineConfig {",
          to: "export interface PlanEngineConfig {\n  syncUrl?: string;",
        },
      ],
      /A5: `PlanEngineConfig` has relay member syncUrl/,
    );
  });

  it("A6: an approval-row writer without the relay columns; one spreading relayColumnsOf(chunk) passes", () => {
    expectFails(
      [
        {
          file: SURFACE,
          append:
            'export function __planted(db: { approvalStore: { add(r: unknown): void } }): void {\n  db.approvalStore.add({ approval_id: "a", relay_pin_key: null });\n}',
        },
      ],
      /A6: an approval-row writer without the relay column\(s\) relay_public_key, relay_bound/,
    );
    expectPasses([
      {
        file: SURFACE,
        append:
          'declare function relayColumnsOf(c: unknown): object;\nexport function __planted(db: { approvalStore: { add(r: unknown): void } }, chunk: unknown): void {\n  db.approvalStore.add({ approval_id: "a", ...relayColumnsOf(chunk) });\n}',
      },
    ]);
  });

  it("A6: an approval-row writer reading the binding", () => {
    expectFails(
      [
        {
          file: SURFACE,
          append:
            'export function __planted(db: { approvalStore: { add(r: unknown): void } }, rt: { getRelayIdentity(): { pinKey: string } | null }): void {\n  db.approvalStore.add({ approval_id: "a", relay_pin_key: rt.getRelayIdentity()?.pinKey ?? null, relay_public_key: null, relay_bound: true });\n}',
        },
      ],
      "A6: an approval-row writer reads the binding",
    );
  });

  it("A7: invokeLocalTool with humanApproved and no approvedUnderRelay", () => {
    expectFails(
      [
        {
          file: SURFACE,
          append:
            'export function __planted(rt: { invokeLocalTool(n: string, a: object, o: object): unknown }): unknown {\n  return rt.invokeLocalTool("delegate_to_agent", {}, { humanApproved: true });\n}',
        },
      ],
      "A7: `invokeLocalTool` with `humanApproved` and no `approvedUnderRelay`",
    );
  });

  it("A7: invokeLocalTool given a caller-built ToolCall", () => {
    expectFails(
      [
        {
          file: SURFACE,
          append:
            'export function __planted(rt: { invokeLocalTool(n: string, a: object, o: object): unknown }, c: never): unknown {\n  return rt.invokeLocalTool("x", {}, { humanApproved: true, approvedUnderRelay: c, call: c });\n}',
        },
      ],
      "A7: `invokeLocalTool` given call",
    );
  });

  it("A7: the runtime's invokeLocalTool options regaining a ToolCall member", () => {
    expectFails(
      [
        {
          file: MR,
          from: "    options: {\n      invocationOrigin?: IntentOrigin;",
          to: "    options: {\n      call?: unknown;\n      invocationOrigin?: IntentOrigin;",
        },
      ],
      /A7: `invokeLocalTool` options carry call/,
    );
  });
});

// ── 4b F3: the adapter classes are not NAMED outside the runtime ─────────

describe("check-runtime-single-relay-binding 4b F3: no alias, subclass or computed key escapes", () => {
  it("A1: a subclass of RelayDelegationAdapter", () => {
    expectFails(
      [{ file: SURFACE, append: "export class __Planted extends RelayDelegationAdapter {}" }],
      "A1: names `RelayDelegationAdapter` outside packages/runtime",
    );
  });

  it("A1: a subclass of SovereignDelegationAdapter", () => {
    expectFails(
      [{ file: SURFACE, append: "export class __Planted extends SovereignDelegationAdapter {}" }],
      "A1: names `SovereignDelegationAdapter` outside packages/runtime",
    );
  });

  it("A1: a destructured dynamic-import alias", () => {
    expectFails(
      [
        {
          file: SURFACE,
          append:
            'export async function __planted(): Promise<unknown> {\n  const { RelayDelegationAdapter: R } = await import("@motebit/runtime");\n  return new R({} as never);\n}',
        },
      ],
      "A1: names `RelayDelegationAdapter` outside packages/runtime",
    );
  });

  it("A1: a string-keyed destructure or element access", () => {
    expectFails(
      [
        {
          file: SURFACE,
          append:
            'export async function __planted(): Promise<unknown> {\n  const m = (await import("@motebit/runtime")) as Record<string, new (c: never) => unknown>;\n  return new m["SovereignDelegationAdapter"]!({} as never);\n}',
        },
      ],
      "A1: names `SovereignDelegationAdapter` outside packages/runtime",
    );
  });

  it("A1: a re-export alias in one surface file, constructed in another", () => {
    expectFails(
      [
        {
          file: "apps/web/src/planted-hop.ts",
          create: 'export { RelayDelegationAdapter as Hop } from "@motebit/runtime";',
        },
        {
          file: SURFACE,
          append:
            'import { Hop } from "./planted-hop.js";\nexport const __planted = new Hop({} as never);',
        },
      ],
      /apps\/web\/src\/planted-hop\.ts:\d+ — A1: names `RelayDelegationAdapter`/,
    );
  });

  it("A1: an alias the runtime itself exports, used in a surface", () => {
    expectFails(
      [
        {
          file: `${RT}/index.ts`,
          append: 'export { RelayDelegationAdapter as Hop } from "@motebit/planner";',
        },
        { file: SURFACE, append: "export const __planted = new Hop({} as never);" },
      ],
      /apps\/web\/src\/web-app\.ts:\d+ — A1: names `Hop` \(the runtime\/planner export of `RelayDelegationAdapter`\)/,
    );
  });

  it('A3: a computed ["delegateStep"] key', () => {
    expectFails(
      [
        {
          file: SURFACE,
          append:
            'export const __planted = { relayIdentity: null, ["delegateStep"]: async () => undefined };',
        },
      ],
      "A3: a hand-built plan-step adapter (defines `delegateStep`)",
    );
  });

  it('A3: a string-literal "delegateStep" key', () => {
    expectFails(
      [
        {
          file: SURFACE,
          append:
            'export const __planted = { relayIdentity: null, "delegateStep": async () => undefined };',
        },
      ],
      "A3: a hand-built plan-step adapter (defines `delegateStep`)",
    );
  });

  it("A3: the key through a constant", () => {
    expectFails(
      [
        {
          file: SURFACE,
          append:
            'const __k = "delegateStep";\nexport const __planted = { relayIdentity: null, [__k]: async () => undefined };',
        },
      ],
      'A3: spells the plan-step adapter key `"delegateStep"`',
    );
  });
});

describe("check-runtime-single-relay-binding 4b r2: A3 covers packages/; A8 a PlanEngine's setDelegationAdapter", () => {
  const FOO = "packages/foo/src/index.ts";

  it("A3: a hand-built delegateStep object literal in packages/foo", () => {
    expectFails(
      [
        {
          file: FOO,
          create:
            "export const __planted = { relayIdentity: null, delegateStep: async () => { throw new Error(); } };",
        },
      ],
      /packages\/foo\/src\/index\.ts:\d+ — A3: a hand-built plan-step adapter \(defines `delegateStep`\) in packages\//,
    );
  });

  it("A3: an adapter assembled by obj.delegateStep = … in apps/", () => {
    expectFails(
      [
        {
          file: SURFACE,
          append:
            "export const __planted: Record<string, unknown> = { relayIdentity: null };\n__planted.delegateStep = async () => undefined;",
        },
      ],
      /apps\/web\/src\/web-app\.ts:\d+ — A3: a hand-built plan-step adapter \(assigns `delegateStep`\) in apps\//,
    );
  });

  it("A3: an adapter assembled by X.prototype.delegateStep = … in apps/", () => {
    expectFails(
      [
        {
          file: SURFACE,
          append:
            "function __Planted(): void {}\n(__Planted.prototype as Record<string, unknown>).delegateStep = async () => undefined;\nvoid __Planted;",
        },
      ],
      "A3: a hand-built plan-step adapter (assigns `delegateStep`) in apps/",
    );
  });

  for (const [label, code] of [
    ["an array destructuring target", "[__o.delegateStep] = [async () => undefined];"],
    ["an object destructuring target", "({ x: __o.delegateStep } = { x: async () => undefined });"],
    ["a for…of target", "for (__o.delegateStep of [async () => undefined]) void 0;"],
  ] as const) {
    it(`A3: delegateStep as ${label} in apps/`, () => {
      expectFails(
        [
          {
            file: SURFACE,
            append: `const __o: Record<string, unknown> = { relayIdentity: null };\n${code}\nvoid __o;`,
          },
        ],
        "A3: names the plan-step adapter member `.delegateStep` in apps/",
      );
    });
  }

  it("A3: packages/planner, packages/runtime and test files in packages/ are not scanned", () => {
    const literal =
      "export const __planted = { relayIdentity: null, delegateStep: async () => undefined };";
    expectPasses([
      { file: "packages/planner/src/__planted.ts", create: literal },
      { file: `${RT}/__planted.ts`, create: literal },
      { file: "packages/foo/src/__tests__/a.ts", create: literal },
      { file: "packages/foo/src/a.test.ts", create: literal },
    ]);
  });

  it("A8: a planner PlanEngine's setDelegationAdapter called outside packages/runtime", () => {
    expectFails(
      [
        {
          file: SURFACE,
          append:
            "class __Planted {\n  private engine: PlanEngine | null = null;\n  wire(a: never): void {\n    this.engine!.setDelegationAdapter(a);\n  }\n}\nvoid __Planted;",
        },
      ],
      /apps\/web\/src\/web-app\.ts:\d+ — A8: calls a planner PlanEngine's `setDelegationAdapter` \(`engine`\) outside packages\/runtime/,
    );
    expectFails(
      [
        {
          file: FOO,
          create:
            'import { PlanEngine } from "@motebit/planner";\nexport function __planted(a: never): void {\n  const e = new PlanEngine({} as never);\n  e.setDelegationAdapter(a);\n}',
        },
      ],
      /packages\/foo\/src\/index\.ts:\d+ — A8: calls a planner PlanEngine's `setDelegationAdapter` \(`e`\)/,
    );
    expectFails(
      [
        {
          file: SURFACE,
          append:
            "export function __planted(rt: { planEngine: { setDelegationAdapter(a: unknown): void } }): void {\n  rt.planEngine.setDelegationAdapter(undefined);\n}",
        },
      ],
      "A8: calls a planner PlanEngine's `setDelegationAdapter` (`planEngine`)",
    );
  });

  it("A8: the runtime wrapper (runtime.setDelegationAdapter) passes", () => {
    expectPasses([
      {
        file: SURFACE,
        append:
          "export function __planted(runtime: { setDelegationAdapter(a: unknown): void }): void {\n  runtime.setDelegationAdapter(undefined);\n}",
      },
    ]);
  });
});
