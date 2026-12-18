#!/usr/bin/env tsx
/**
 * Drift defense: pre-push ⊆ CI — DENY BY DEFAULT.
 *
 * The local pre-push hook (`.husky/pre-push`) is a FAST gate by scope; CI
 * (`.github/workflows/ci.yml`, plus the merge queue) is the authority. That
 * split is safe only while everything the hook runs has a CI counterpart that
 * runs AT LEAST AS WIDE, on every push to main. The trade-off that makes the
 * hook fast — a DEPENDENT's failing test does not block locally — is only
 * acceptable because CI runs `turbo run test:coverage` over EVERY package:
 * unfiltered until 2026-10-05, now as the `test-coverage` shard matrix whose
 * union this gate re-proves is every package with a test:coverage script,
 * each exactly once (shardViolations), under the fail-closed `check` verdict.
 *
 * The first version of this gate (2026-09-30) matched `pnpm …` text with
 * regexes and accepted anything it did not recognise as "not a check"; a
 * review found ten edits that ran a CI-less command from the hook, or
 * weakened the CI counterpart, with the gate still green (a `$_p` alias, an
 * `eval`, a command inside `$( )`, `xargs`, a `continue-on-error`, an `if:`, a
 * `paths:` filter, `|| true`, a narrowed root script …). This version inverts
 * the default: what it does not positively recognise is a violation.
 *
 * The hook side, read by a real POSIX-sh lexer/parser (scripts/lib/posix-sh.ts)
 * that sees every command including those inside `$( … )`:
 *   - every command outside a pinned function is a PURE builtin (`[`, `test`,
 *     `printf`, `echo`, `skip_phase`), an EXACT allowlisted command line, or a
 *     `run_phase` whose command is EXACTLY one of RUN_PHASE_FORMS — and that
 *     `run_phase` is never forked (pipeline, subshell, `$( )`) or
 *     backgrounded, where its `exit` would not abort the push;
 *   - every variable assignment's value is EXACTLY one allowlisted value
 *     (so `$_full_task`, `$_filter_affected`, `$_test_filters` … can only be
 *     what the forms were reviewed with); no env-prefix assignments, no
 *     `${v:=…}`, no `for`/`read` into a variable;
 *   - the functions are pinned by a hash of their canonical token text, each
 *     defined exactly once, at top level; no other function may be defined.
 * The CI side, read with a real YAML parser:
 *   - the workflow runs on `push` to `main` with no path/branch filter and no
 *     `defaults`, and on `merge_group` (checks_requested) so the merge queue's
 *     required checks report; its `env` is exactly the pinned turbo-cache block
 *     (whose two secrets resolve to '' on any event but push / merge_group);
 *     every other `${{ }}` expression and every `if:` references only
 *     CI_EXPRESSION_ALLOWLIST paths (case-insensitive) and calls only
 *     CI_EXPRESSION_FUNCTIONS, deny by default, so no credential context
 *     appears outside that env; no job has `uses:` / `secrets:` /
 *     `permissions:`; top-level `permissions` is exactly `{ contents: read }`;
 *   - for each task key the hook runs, a step whose `run` EXACTLY equals the
 *     allowlisted CI form, with only `name`/`run` keys, in an allowlisted job
 *     whose `if:`/`needs:` chain is exactly the pinned one (and whose needs
 *     run unconditionally); no step in those jobs writes $GITHUB_ENV /
 *     $GITHUB_PATH or uses an action outside the pinned set;
 *   - EVERY step of every counterpart job (check-static, the sharded
 *     test-coverage + its fail-closed `check` verdict job, format, the sharded
 *     gate-effectiveness-shard + gate-self-tests, the fail-closed
 *     gate-effectiveness verdict job, changes) equals CI_JOB_STEPS exactly, in order — an added, removed or
 *     changed step (another checkout `ref:`, a `rm -rf` of the tests, an
 *     `eval`'d $GITHUB_ENV write) is RED until the pinned list is updated;
 *   - EVERY job (pinned or not) whose steps run a base-ref-dependent gate
 *     (BASE_REF_GATES — directly, via `pnpm check`, the gate self-tests or the
 *     effectiveness probes) checks out full history (`fetch-depth: 0`), so
 *     `origin/<base_ref>` / `merge_group.base_sha` resolve (historyViolations;
 *     #1062's first run: shallow self-tests red, shallow probes vacuous);
 *   - the root package.json scripts those forms reach compare by exact value,
 *     and every workspace package's `test:coverage` runs its `test` (plus
 *     coverage), so CI's test:coverage really is a superset of the hook's test.
 * And BY EXECUTION (evaluateTestCache): CI's `turbo run test:coverage` (and the
 * hook's `turbo run test`) must really RUN every suite, never replay a cached
 * pass. A per-package turbo.json (`{"extends":["//"],"tasks":{"test:coverage":
 * {"cache":true,"inputs":["package.json"]}}}`) overrides the root's
 * `cache: false` for that package only — CI then replays a stale green after a
 * test breaks, and no root-turbo.json check sees it. So every package's `test`
 * and `test:coverage` are resolved through `turbo run test test:coverage
 * --dry=json` and must be `cache: false` as RESOLVED, and any non-root
 * turbo.json that configures `test` / `test:coverage` at all is a violation
 * unless PACKAGE_TURBO_TEST_ALLOWLIST names it with a reason.
 *
 * Changing the hook or ci.yml in a way this gate does not know is therefore a
 * red gate whose repair is a deliberate edit to the tables below — the review
 * the pre-push ⊆ CI claim needs, made unskippable.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";
import { cleanEnv } from "./lib/differential-tree.js";
import { failWithRepair } from "./lib/gate-report.js";
import { ShParseError, parseSh, walk, type Program, type Word } from "./lib/posix-sh.js";
import { RELEASE_BRANCH_FILTER } from "./lib/release-ref.js";
import {
  assignShards,
  coveragePackages,
  turboArgs,
  verifyPartition,
} from "./test-coverage-shards.js";
import { RED_VARIANTS, greenFixture, materialize } from "./lib/test-outcomes-fixture.js";
import { verifyOutcomes } from "./verify-test-outcomes.js";

const ROOT = process.cwd();
const HOOK = ".husky/pre-push";
const CI = ".github/workflows/ci.yml";

export type Key =
  | "build"
  | "audit"
  | "check"
  | "test:gates"
  | "check-gates-effective"
  | "typecheck"
  | "lint"
  | "test"
  | "test:coverage"
  | "format";

const ws = (s: string) => s.replace(/\s+/g, " ").trim();

// ---------------------------------------------------------------------------
// Hook tables

/** `run_phase <label> <form>` — the only commands a phase may run. */
export const RUN_PHASE_FORMS: Record<string, Key[]> = {
  "pnpm build": ["build"],
  "pnpm audit --prod --audit-level=high --ignore-registry-errors": ["audit"],
  "pnpm check": ["check"],
  "pnpm test:gates": ["test:gates"],
  "pnpm check-gates-effective": ["check-gates-effective"],
  'pnpm turbo run typecheck lint "$_full_task" $_filter_affected --concurrency="$_concurrency"': [
    "typecheck",
    "lint",
    "test:coverage",
    "test",
  ],
  'pnpm turbo run typecheck lint $_filter_affected --concurrency="$_concurrency"': [
    "typecheck",
    "lint",
  ],
  'pnpm turbo run test --concurrency="$_concurrency"': ["test"],
  'pnpm turbo run test $_test_filters --concurrency="$_concurrency"': ["test"],
  "pnpm format:check": ["format"],
  // The pinned function below: prettier --check over the changed files.
  format_changed: ["format"],
};

/** Commands that cannot run another command and have no effect but output/status. */
const PURE = new Set(["[", "test", "printf", "echo", "skip_phase"]);

/**
 * The env scrub: the FIRST command of the hook body, before any phase. In a
 * linked worktree git exports GIT_DIR=<repo>/.git/worktrees/<name> (+
 * GIT_PREFIX, GIT_EXEC_PATH, GIT_EDITOR) into the hook; a phase that inherits
 * it — a fixture `git` in `pnpm test:gates` — acts on the REAL repository
 * whatever its cwd (2026-09-27 #835, 2026-10-02: core.bare = true and
 * `fixture` commits on the pushing branch). Its PLACEMENT is pinned by
 * envScrubViolations, not only its text: a scrub moved after a phase, into a
 * branch, a subshell or a `$( )` is a scrub that does not cover every phase.
 */
export const ENV_SCRUB = "unset $(env | sed -n 's/^\\(GIT_[A-Za-z0-9_]*\\)=.*/\\1/p')";
/** Every other command line allowed outside a pinned function, exactly. */
const EXACT_COMMANDS = new Set([
  "git symbolic-ref -q HEAD",
  // The GIT_* scrub (ENV_SCRUB) and the two commands of its `$( )`; where it
  // must stand is envScrubViolations' job.
  ENV_SCRUB,
  "env",
  "sed -n 's/^\\(GIT_[A-Za-z0-9_]*\\)=.*/\\1/p'",
  "git merge-base origin/main HEAD",
  "date +%s",
  "wc -l",
  "tr -d ' '",
  "head -n 1",
  // The machine-wide verification lock (#1147): the hook re-runs ITSELF,
  // unchanged, under scripts/lib/verify-lock.ts, so it adds no phase and runs
  // nothing CI does not. Guarded by the re-entry variable it sets.
  '[ -z "$MOTEBIT_VERIFY_LOCK_PID" ]',
  'exec tsx scripts/with-verify-lock.ts pre-push -- sh -e .husky/pre-push "$@"',
]);

/** The hook's top level: the $CI short-circuit, then `if <tag guard>; then <body> fi`. */
const TOP_GUARDS = ['[ -n "$CI" ] && exit 0'];
const TAG_GUARD = "git symbolic-ref -q HEAD >/dev/null 2>&1";

export function envScrubViolations(prog: Program): string[] {
  const where = `${HOOK}: the GIT_* scrub`;
  const fix = `the hook must be \`${TOP_GUARDS.join("")}\` then \`if ${TAG_GUARD}; then\` whose FIRST command is \`${ENV_SCRUB}\` (no else/elif)`;
  const items = prog.items;
  if (items.length !== TOP_GUARDS.length + 1) {
    return [
      `${where}: the top level has ${items.length} item(s), not the CI guard + the tag-guarded body — ${fix}`,
    ];
  }
  for (const [i, g] of TOP_GUARDS.entries()) {
    if (ws(items[i]!.canon) !== g) {
      return [`${where}: top-level item ${i + 1} is \`${ws(items[i]!.canon)}\` — ${fix}`];
    }
  }
  const body = items[TOP_GUARDS.length]!;
  const cmd =
    body.pipelines.length === 1 && body.pipelines[0]!.cmds.length === 1
      ? body.pipelines[0]!.cmds[0]!
      : null;
  if (cmd?.type !== "if" || body.background || body.pipelines[0]!.bang) {
    return [`${where}: the hook body is not a plain top-level \`if\` — ${fix}`];
  }
  if (
    cmd.bodies.length !== 2 ||
    ws(cmd.bodies[0]!.items.map((i) => i.canon).join(" ; ")) !== TAG_GUARD
  ) {
    return [`${where}: the body's \`if\` is not exactly \`if ${TAG_GUARD}; then … fi\` — ${fix}`];
  }
  const first = cmd.bodies[1]!.items[0];
  if (
    first == null ||
    first.background ||
    first.pipelines.length !== 1 ||
    first.pipelines[0]!.bang ||
    first.pipelines[0]!.cmds.length !== 1 ||
    first.pipelines[0]!.cmds[0]!.type !== "simple" ||
    ws(first.canon) !== ENV_SCRUB
  ) {
    return [
      `${where} is not the first command of the hook body (found \`${first ? ws(first.canon) : "(nothing)"}\`) — every phase would inherit a linked worktree's GIT_DIR; ${fix}`,
    ];
  }
  return [];
}

/** `exit` is allowed only as the $CI short-circuit. */
const EXIT_AND_OR = new Set(['[ -n "$CI" ] && exit 0']);

/**
 * Every variable the hook assigns outside a pinned function, and the only
 * values (whitespace-collapsed source text) it may be given. Pinning every
 * assignment — not only the ones a form names — closes the transitive path
 * (`_test_filters` ← `_changed_pkg_dirs` ← `_all_changed` / `_ws_roots`).
 */
export const ASSIGNMENTS: Record<string, string[]> = {
  _gauntlet_t0: ["$(date +%s)"],
  _scope_ok: ["1", ""],
  _all_changed: ["$(changed_files)"],
  _filter_affected: ["'--filter=...[origin/main]'", ""],
  _pkg_scope_ok: ["", "1"],
  _changed_pkg_dirs: [
    "",
    ws(`$(printf '%s\\n' "$_all_changed" | sed -E -n "s#^(($_ws_roots)/[^/]+)/.*#\\\\1#p" |
      sort -u | while IFS= read -r _d; do if [ -f "$_d/package.json" ]; then printf '%s\\n' "$_d"; fi; done)`),
  ],
  _ws_roots: [
    ws(
      `$(sed -E -n 's#^[[:space:]]*-[[:space:]]*["'\\'']?([A-Za-z0-9_.-]+)/\\*["'\\'']?[[:space:]]*$#\\1#p'     pnpm-workspace.yaml 2>/dev/null | paste -sd'|' -)`,
    ),
  ],
  _ws_unmapped: [
    ws(
      String.raw`$(grep -vE '^[[:space:]]*(#.*)?$|^packages:[[:space:]]*$|^[[:space:]]*-[[:space:]]*["'\'']?[A-Za-z0-9_.-]+/\*["'\'']?[[:space:]]*$' pnpm-workspace.yaml 2>/dev/null || true)`,
    ),
  ],
  // Every changed path outside a workspace package, minus the explicit scoped
  // allowlist (docs/**/*.md, .changeset/*.md) — non-empty ⇒ tests run unfiltered.
  _unscoped_paths: [
    "",
    ws(
      String.raw`$(printf '%s\n' "$_all_changed" | grep -vE '^(docs/.+\.md|\.changeset/[^/]+\.md)$' |
      while IFS= read -r _p; do
        _pd=$(printf '%s\n' "$_p" | sed -E -n "s#^(($_ws_roots)/[^/]+)/.*#\\1#p")
        if [ -n "$_p" ] && { [ -z "$_pd" ] || [ ! -f "$_pd/package.json" ]; }; then printf '%s\n' "$_p"; fi
      done)`,
    ),
  ],
  _deps_changed: ["$(changed_files pnpm-lock.yaml)"],
  _scripts_changed: [
    "$(changed_files scripts/ coverage-graduation.json examples/interop/ .github/workflows/)",
  ],
  _concurrency: ["${MOTEBIT_PREPUSH_CONCURRENCY:-2}"],
  _full_task: ["test:coverage", "test"],
  _test_filters: [`$(printf '%s\\n' "$_changed_pkg_dirs" | sed 's#^#--filter=./#')`],
  _n_changed: [`$(printf '%s\\n' "$_changed_pkg_dirs" | wc -l | tr -d ' ')`],
  _n_reach: [
    ws(
      `$(pnpm ls -r --depth -1 --parseable $(printf '%s\\n' "$_changed_pkg_dirs" | sed 's#.*#--filter=...{./&}#') 2>/dev/null | wc -l | tr -d ' ')`,
    ),
  ],
  _fmt_exts: ["'ts|tsx|js|jsx|json|md'"],
  _fmt_config_changed: [
    ws(
      String.raw`$(printf '%s\n' "$_all_changed" | grep -E '(^|/)(\.prettierrc[^/]*|prettier\.config\.[^/]*|\.prettierignore|\.editorconfig|\.gitignore|package\.json|package\.yaml|pnpm-lock\.yaml)$' || true)`,
    ),
  ],
  _fmt_files: [`$(printf '%s\\n' "$_all_changed" | grep -E "\\.($_fmt_exts)\\$" || true)`],
};

/**
 * sha256 of each function's canonical token text (comments and layout
 * removed). A changed body is a deliberate re-review: run_phase's `exit` is
 * what makes a failing phase abort the push, changed_files decides scope,
 * format_changed runs prettier, scope_script_readers (2026-10-28) moves
 * changed scripts/ paths out of `_unscoped_paths` and adds the packages that
 * read them (scripts/lib/prepush-script-readers.ts) to `_changed_pkg_dirs` —
 * the two pinned assignments it overrides are reviewed with its hash. It only
 * narrows WHICH tests the hook's `turbo run test` runs; CI runs every suite.
 */
export const PINNED_FUNCTIONS: Record<string, string> = {
  run_phase: "91e637577b02ae44",
  skip_phase: "f3194ff4fb1a93f9",
  changed_files: "2d6237cb53d2691a",
  format_changed: "620fef7d17b67873",
  scope_script_readers: "a9ce51a1db6bbc47",
};

/**
 * Pinned functions the hook calls as a plain command (not as a run_phase
 * form): changed_files (in `$( )`, literal paths only) and
 * scope_script_readers (no arguments; it sets hook variables, so a forked
 * call only loses its narrowing — the scripts/ paths stay unscoped).
 */
const DIRECT_CALL_FUNCTIONS = new Set(["changed_files", "scope_script_readers"]);

export const canonHash = (canon: string) =>
  createHash("sha256").update(ws(canon)).digest("hex").slice(0, 16);

// ---------------------------------------------------------------------------
// CI tables

interface CiForm {
  job: string;
  run: string;
}
/** The shard runner the pinned root `test:coverage:shard` script launches. */
export const SHARD_RUNNER = "scripts/test-coverage-shards.ts";
/** The test:coverage counterpart: one leg of the sharded suite. */
const SHARD_RUN =
  "pnpm test:coverage:shard --shard ${{ matrix.shard }} --manifest coverage/test-coverage-shard.json";

/**
 * The outcome verifier the `check` verdict job runs over the downloaded shard
 * artifacts. It reads vitest's own results and imports nothing from
 * SHARD_RUNNER, so the proof that every suite ran and passed no longer rests
 * on the runner's exit code or its package list (outcomeVerifierViolations).
 */
export const OUTCOME_VERIFIER = "scripts/verify-test-outcomes.ts";
const OUTCOME_ARTIFACTS = "/tmp/coverage-shards";

/** The CI counterpart of each task key: a step whose `run` is exactly this. */
export const CI_FORMS: Record<Key, CiForm> = {
  build: { job: "check-static", run: "pnpm build" },
  audit: {
    job: "check-static",
    run: "pnpm audit --prod --audit-level=high --ignore-registry-errors",
  },
  check: { job: "check-static", run: "pnpm check" },
  typecheck: { job: "check-static", run: "pnpm typecheck" },
  lint: { job: "check-static", run: "pnpm lint" },
  // test:coverage runs every suite AND the thresholds — a superset of `test`.
  // Sharded (2026-10-05): the union of the matrix legs is every package with a
  // test:coverage script, each exactly once — the pinned strategy below must
  // list every shard 1/N..N/N, and evaluateCi re-proves the partition
  // scripts/test-coverage-shards.ts computes for that N (shardViolations).
  test: { job: "test-coverage", run: SHARD_RUN },
  "test:coverage": { job: "test-coverage", run: SHARD_RUN },
  format: { job: "format", run: "pnpm format:check" },
  "test:gates": { job: "gate-self-tests", run: "pnpm test:gates" },
  // Sharded: the union of the matrix legs is the full probe set — the pinned
  // strategy below must list every shard 1/N..N/N (matrixIsCompleteShardList),
  // check-gates-effective re-proves the partition in every leg, and the
  // `gate-effectiveness` job verifies the legs' manifests cover every probe.
  "check-gates-effective": {
    job: "gate-effectiveness-shard",
    run: "pnpm check-gates-effective --shard ${{ matrix.shard }} --manifest /tmp/gate-shard.json",
  },
};

/** Each job a counterpart may live in, with its exact `if:` / `needs:`. */
export const CI_JOBS: Record<
  string,
  { if?: string; needs?: string | string[]; strategy?: Record<string, unknown> }
> = {
  "check-static": {},
  "test-coverage": {
    strategy: { "fail-fast": false, matrix: { shard: ["1/3", "2/3", "3/3"] } },
  },
  // The required-check verdict: runs whatever the legs concluded and fails
  // closed on a cancelled / skipped / failed one (its pinned steps below).
  check: {
    needs: ["check-static", "test-coverage"],
    if: "always()",
  },
  format: {},
  "gate-effectiveness-shard": {
    needs: "changes",
    if: "github.event_name == 'push' ||\nneeds.changes.outputs.scripts == 'true'\n",
    strategy: { "fail-fast": false, matrix: { shard: ["1/4", "2/4", "3/4", "4/4"] } },
  },
  "gate-self-tests": {
    needs: "changes",
    if: "github.event_name == 'push' ||\nneeds.changes.outputs.scripts == 'true'\n",
  },
  // The verdict job: runs whatever the shards concluded and fails closed on a
  // cancelled / skipped / failed leg (its pinned steps below).
  "gate-effectiveness": {
    needs: ["changes", "gate-effectiveness-shard", "gate-self-tests"],
    if: "always()",
  },
  changes: {},
};

/**
 * A sharded counterpart is a superset of the hook's unsharded run only if its
 * matrix lists EVERY shard exactly once: `["1/N", …, "N/N"]`, in order, and
 * fail-fast is off (a failing leg must not cancel the others into "cancelled").
 */
export function matrixIsCompleteShardList(strategy: unknown): boolean {
  const st = strategy as { "fail-fast"?: unknown; matrix?: { shard?: unknown } } | undefined;
  const list = st?.matrix?.shard;
  if (st?.["fail-fast"] !== false || !Array.isArray(list) || list.length < 1) return false;
  return list.every((v, i) => v === `${i + 1}/${list.length}`);
}
/**
 * The sharded test:coverage counterpart runs every suite the unfiltered
 * `turbo run test:coverage` did only if, for the pinned N, the assignment
 * scripts/test-coverage-shards.ts computes puts EVERY package with a
 * test:coverage script in exactly one shard, and `turboArgs` — the args the
 * runner is meant to launch — is the old unfiltered form plus exactly one
 * `--filter=./<dir>` per package of that shard. That `turboArgs` is what the
 * runner ACTUALLY launches, unaltered, and that its exit status is turbo's, is
 * not provable from these values: shardRunnerViolations proves it by executing
 * the runner.
 */
export function shardViolations(
  strategy: unknown,
  packageScripts: Record<string, Record<string, string>>,
): string[] {
  if (!matrixIsCompleteShardList(strategy)) return []; // reported by the job rules
  const n = (strategy as { matrix: { shard: string[] } }).matrix.shard.length;
  const pkgs = coveragePackages(packageScripts);
  const a = assignShards(pkgs, n);
  if (a.violations.length > 0) return a.violations.map((v) => `${CI} test-coverage shards: ${v}`);
  const v = verifyPartition(pkgs, a.shards).map((x) => `${CI} test-coverage shards: ${x}`);
  a.shards.forEach((dirs, i) => {
    const got = turboArgs(dirs);
    const want = ["run", "test:coverage", "--concurrency=4", ...dirs.map((d) => `--filter=./${d}`)];
    if (JSON.stringify(got) !== JSON.stringify(want))
      v.push(
        `${CI} test-coverage shard ${i + 1}/${n} runs \`turbo ${got.join(" ")}\`, not the unfiltered form filtered to its packages (\`turbo ${want.join(" ")}\`)`,
      );
  });
  return v;
}

export interface ShardRunnerResult {
  violations: string[];
  /** Runner processes actually executed (0 only when the assignment is already reported broken). */
  launches: number;
}
const shardRunnerMemo = new Map<string, ShardRunnerResult>();

/**
 * Proves by EXECUTION what a CI shard leg launches and the exit it returns —
 * not by reading the runner's source. In a throwaway workspace mirroring
 * `inp.packageScripts`, with `inp.shardRunner` as scripts/test-coverage-shards.ts
 * and `node_modules/.bin/turbo` a stub that records its argv and exits with a
 * chosen status, it runs the pinned root `test:coverage:shard` command with
 * the CI step's arguments, once per shard of the pinned matrix with the stub
 * exiting 1, and once more with the stub exiting 0. Each run must have
 * launched turbo exactly once with the literal unfiltered form filtered to that
 * shard (computed here, not by the runner), written that shard's manifest, and
 * exited with the stub's status: a runner that swallows a failure, adds a flag
 * (`--dry`, a narrower filter), or launches nothing is RED.
 */
export function shardRunnerViolations(inp: Inputs, root: string = ROOT): ShardRunnerResult {
  const cmd = inp.rootScripts["test:coverage:shard"];
  if (cmd !== ROOT_SCRIPTS["test:coverage:shard"])
    return {
      violations: [
        `package.json test:coverage:shard is ${JSON.stringify(cmd ?? null)}, not ${JSON.stringify(ROOT_SCRIPTS["test:coverage:shard"])} — the shard runner this gate executes is not the one CI launches`,
      ],
      launches: 0,
    };
  const shards = (CI_JOBS["test-coverage"]!.strategy as { matrix: { shard: string[] } }).matrix
    .shard;
  const n = shards.length;
  const pkgs = coveragePackages(inp.packageScripts);
  const a = assignShards(pkgs, n);
  if (a.violations.length > 0) return { violations: [], launches: 0 }; // reported by shardViolations
  const key = canonHash(JSON.stringify([inp.shardRunner, inp.packageScripts, cmd, n]));
  const hit = shardRunnerMemo.get(key);
  if (hit) return hit;

  const dir = realpathSync(mkdtempSync(join(tmpdir(), "prepush-shard-runner-")));
  const violations: string[] = [];
  let launches = 0;
  try {
    const bases = [...new Set(Object.keys(inp.packageScripts).map((k) => k.split("/")[0]!))];
    writeFileSync(
      join(dir, "pnpm-workspace.yaml"),
      `packages:\n${bases.map((b) => `  - "${b}/*"\n`).join("")}`,
    );
    for (const [pkg, scripts] of Object.entries(inp.packageScripts)) {
      mkdirSync(join(dir, pkg), { recursive: true });
      writeFileSync(join(dir, pkg, "package.json"), JSON.stringify({ name: pkg, scripts }));
    }
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, SHARD_RUNNER), inp.shardRunner);
    symlinkSync(join(root, "scripts", "lib"), join(dir, "scripts", "lib"));
    mkdirSync(join(dir, "node_modules", ".bin"), { recursive: true });
    for (const m of ["yaml", "tsx"])
      symlinkSync(realpathSync(join(root, "node_modules", m)), join(dir, "node_modules", m));
    symlinkSync(
      join(root, "node_modules", ".bin", "tsx"),
      join(dir, "node_modules", ".bin", "tsx"),
    );
    const argvFile = join(dir, "turbo-argv");
    writeFileSync(
      join(dir, "node_modules", ".bin", "turbo"),
      `#!/bin/sh\nprintf '%s\\0' "$@" >> "$PREPUSH_STUB_ARGV"\nprintf '\\n' >> "$PREPUSH_STUB_ARGV"\nexit "$PREPUSH_STUB_EXIT"\n`,
      { mode: 0o755 },
    );
    const runs = [
      ...shards.map((sh, i) => ({ sh, i, exit: 1 })),
      { sh: shards[n - 1]!, i: n - 1, exit: 0 },
    ];
    for (const { sh, i, exit } of runs) {
      const manifest = join(dir, `manifest-${i}-${exit}.json`);
      rmSync(argvFile, { force: true });
      const r = spawnSync("sh", ["-c", `${cmd} --shard ${sh} --manifest ${manifest}`], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, PREPUSH_STUB_ARGV: argvFile, PREPUSH_STUB_EXIT: String(exit) },
      });
      launches++;
      const where = `${SHARD_RUNNER} --shard ${sh} (stub turbo exiting ${exit})`;
      const dirs = a.shards[i]!;
      const want = [
        "run",
        "test:coverage",
        "--concurrency=4",
        ...dirs.map((d) => `--filter=./${d}`),
      ];
      const calls = existsSync(argvFile)
        ? readFileSync(argvFile, "utf8")
            .split("\n")
            .filter((l) => l !== "")
            .map((l) => l.split("\0").slice(0, -1))
        : [];
      if (calls.length !== 1)
        violations.push(
          `${where} launched turbo ${calls.length} time(s), not exactly once — ${(r.stderr ?? "").trim().split("\n").slice(-3).join(" / ")}`,
        );
      else if (JSON.stringify(calls[0]) !== JSON.stringify(want))
        violations.push(
          `${where} launched \`turbo ${calls[0]!.join(" ")}\`, not \`turbo ${want.join(" ")}\` — the shard would run narrower than (or none of) its suites`,
        );
      if (r.status !== exit)
        violations.push(
          `${where} exited ${r.status ?? `by signal ${r.signal}`}, not turbo's ${exit} — a shard's verdict must be its tests' verdict`,
        );
      let got: unknown = null;
      try {
        got = (JSON.parse(readFileSync(manifest, "utf8")) as { packages?: unknown }).packages;
      } catch {
        got = null;
      }
      if (JSON.stringify(got) !== JSON.stringify(dirs))
        violations.push(
          `${where} wrote manifest packages ${JSON.stringify(got)}, not its shard's ${dirs.length} package(s)`,
        );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const res = { violations, launches };
  shardRunnerMemo.set(key, res);
  return res;
}

/**
 * Proves by EXECUTION that the `check` job's outcome verifier is a verdict:
 * the pinned root `test:outcomes:verify` command, run over a fixture
 * workspace + shard artifacts (scripts/lib/test-outcomes-fixture.ts), exits 0
 * on the GREEN fixture and non-zero on EVERY red variant — the artifacts B1
 * (exit code zeroed), the GITHUB_JOB return-0 runner, B2 (enumeration skips a
 * package), a deleted results file, flipped numFailedTests, zero tests, an
 * unhandled error, coverage or a per-glob floor below threshold, a duplicate,
 * a foreign or a copied results file leave behind. And the verifier, through
 * every local import, never imports SHARD_RUNNER: what it is judged against
 * is not the runner's to shrink.
 */
export function outcomeVerifierViolations(
  inp: Inputs,
  root: string = ROOT,
): { violations: string[]; runs: number } {
  const cmd = inp.rootScripts["test:outcomes:verify"];
  if (cmd !== ROOT_SCRIPTS["test:outcomes:verify"])
    return {
      violations: [
        `package.json test:outcomes:verify is ${JSON.stringify(cmd ?? null)}, not ${JSON.stringify(ROOT_SCRIPTS["test:outcomes:verify"])} — the verifier this gate executes is not the one CI's check job runs`,
      ],
      runs: 0,
    };
  const violations: string[] = [];
  const seen = new Set<string>();
  const visit = (rel: string) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const src = readFileSync(join(root, rel), "utf8");
    for (const m of src.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)) {
      const spec = m[1]!;
      if (/test-coverage-shards/.test(spec))
        violations.push(
          `${rel} imports ${spec} — the outcome verifier must not depend on the shard runner it judges`,
        );
      else if (spec.startsWith("."))
        visit(join(rel, "..", spec.replace(/\.js$/, ".ts")).replace(/\\/g, "/"));
    }
  };
  visit(OUTCOME_VERIFIER);

  const cases: { id: string; red: boolean }[] = [
    { id: "green", red: false },
    ...Object.keys(RED_VARIANTS).map((id) => ({ id, red: true })),
  ];
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "prepush-outcomes-")));
  let runs = 0;
  try {
    const paths = cases.map(({ id }) => {
      const f = greenFixture();
      try {
        if (id !== "green") RED_VARIANTS[id]!.mutate(f);
      } catch (err) {
        violations.push(
          `RED fixture ${id} cannot be derived from the GREEN fixture (${err instanceof Error ? err.message : String(err)}) — scripts/lib/test-outcomes-fixture.ts`,
        );
      }
      return materialize(f, join(dir, id));
    });
    // The exact CI command, as a process, on the GREEN fixture and on B1 (its
    // exit code is the verdict the check job reads) …
    const cli = ["green", "B1-exitcode-zeroed"];
    const script = cli
      .map((id) => {
        const p = paths[cases.findIndex((c) => c.id === id)]!;
        return `${cmd} --artifacts '${p.artifacts}' --root '${p.root}' >/dev/null 2>&1; echo "${id}=$?"`;
      })
      .join("\n");
    const r = spawnSync("sh", ["-c", script], { cwd: root, encoding: "utf8" });
    const status = new Map(
      (r.stdout ?? "")
        .split("\n")
        .map((l) => /^([\w-]+)=(\d+)$/.exec(l))
        .filter((m): m is RegExpExecArray => m !== null)
        .map((m) => [m[1]!, Number(m[2])]),
    );
    // … and the same verifier function, in-process, on every case.
    cases.forEach(({ id }, i) => {
      if (!cli.includes(id))
        status.set(
          id,
          verifyOutcomes(paths[i]!.root, paths[i]!.artifacts).violations.length > 0 ? 1 : 0,
        );
    });
    for (const { id, red } of cases) {
      const st = status.get(id);
      if (st === undefined) {
        violations.push(
          `${OUTCOME_VERIFIER}: case ${id} never ran — ${(r.stderr ?? "").trim().slice(-300)}`,
        );
        continue;
      }
      runs++;
      if (red && st === 0)
        violations.push(
          `${OUTCOME_VERIFIER} exited 0 on RED fixture ${id} (${RED_VARIANTS[id]!.what}) — the check job would pass a run whose suites did not all run and pass`,
        );
      if (!red && st !== 0)
        violations.push(
          `${OUTCOME_VERIFIER} exited ${st} on the GREEN fixture — a correct sharded run would fail the check job`,
        );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return { violations, runs };
}

/**
 * EVERY step of every counterpart job, exactly (name, uses, with, run, if,
 * env, continue-on-error, id — the whole step object, in order). Deny by
 * default (2026-10-01 cold review, B1): a step inserted before a counterpart
 * can check out another sha, delete the tests, or write $GITHUB_ENV through
 * an `eval` no regex sees — and the counterpart's own `run` still matches.
 * So any added, removed, reordered or changed step is RED; the repair is a
 * deliberate edit to this list, reviewed against the pre-push ⊆ CI claim.
 */
export const CI_JOB_STEPS: Record<string, Step[]> = {
  "check-static": [
    {
      // Full history so check-cli-surface can resolve the merge-base; it
      // checks out the same commit, so it cannot change what a counterpart tests.
      uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
      with: {
        "fetch-depth": 0,
      },
    },
    {
      uses: "pnpm/action-setup@0977fd99725f1db4007ccb2928dbb4e90d06cc86",
    },
    {
      uses: "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020",
      with: {
        "node-version": "22",
        cache: "pnpm",
      },
    },
    {
      name: "Install dependencies",
      run: "pnpm install --frozen-lockfile",
    },
    {
      name: "Audit",
      run: "pnpm audit --prod --audit-level=high --ignore-registry-errors",
    },
    {
      name: "Build",
      run: "pnpm build",
    },
    {
      name: "Drift defenses (deps, specs, service/app primitives, API surface, changeset discipline)",
      run: "pnpm check",
    },
    {
      // Read-only scan of the bundles the Build step emitted (#170); it
      // writes nothing, so it cannot change what a later counterpart tests.
      name: "No provider credentials in built client bundles",
      run: "pnpm check-no-secrets-in-client-bundles --require-dist web,verify",
    },
    {
      name: "Typecheck",
      run: "pnpm typecheck",
    },
    {
      name: "Lint",
      run: "pnpm lint",
    },
    {
      name: "Publish-integrity (publint + attw on every published package)",
      run: "pnpm lint:pack",
    },
    {
      name: "Dead code detection",
      if: "always()",
      "continue-on-error": true,
      run: "pnpm run check-unused",
    },
    {
      name: "Upload build artifacts for E2E",
      uses: "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
      with: {
        name: "web-build",
        path: "apps/web/dist/",
        "retention-days": 1,
      },
    },
  ],
  "test-coverage": [
    {
      uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    },
    {
      // Writes the shard's own start stamp (scripts/verify-test-outcomes.ts
      // SHARD_STAMP_FILE) before install/build/tests; touches nothing a
      // counterpart reads.
      name: "Stamp this shard's start",
      run: 'mkdir -p coverage\necho "{\\"startedAt\\": $(date +%s%3N)}" > coverage/shard-started-at.json\n',
    },
    {
      uses: "pnpm/action-setup@0977fd99725f1db4007ccb2928dbb4e90d06cc86",
    },
    {
      uses: "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020",
      with: {
        "node-version": "22",
        cache: "pnpm",
      },
    },
    {
      name: "Install dependencies",
      run: "pnpm install --frozen-lockfile",
    },
    {
      name: "Build",
      run: "pnpm build",
    },
    {
      name: "Test with coverage (this shard)",
      run: SHARD_RUN,
    },
    {
      name: "Coverage summary",
      if: "always()",
      run: 'node scripts/coverage-summary.mjs >> "$GITHUB_STEP_SUMMARY"',
    },
    {
      name: "Upload coverage reports",
      if: "always()",
      uses: "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
      with: {
        name: "coverage-shard-${{ strategy.job-index }}",
        path: "coverage/\npackages/*/coverage/\napps/*/coverage/\nservices/*/coverage/\n",
        "retention-days": 14,
      },
    },
  ],
  check: [
    {
      name: "Fail closed unless the static job and every shard succeeded",
      env: {
        STATIC: "${{ needs.check-static.result }}",
        TESTS: "${{ needs.test-coverage.result }}",
      },
      run: 'echo "check-static=$STATIC test-coverage=$TESTS"\nif [ "$STATIC" != "success" ] || [ "$TESTS" != "success" ]; then\n  echo "::error::check-static \'$STATIC\', test-coverage \'$TESTS\' — a cancelled, skipped or failed leg is not a pass"\n  exit 1\nfi\n',
    },
    {
      uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    },
    {
      uses: "pnpm/action-setup@0977fd99725f1db4007ccb2928dbb4e90d06cc86",
    },
    {
      uses: "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020",
      with: {
        "node-version": "22",
        cache: "pnpm",
      },
    },
    {
      name: "Install dependencies",
      run: "pnpm install --frozen-lockfile",
    },
    {
      name: "Download the shards' coverage",
      uses: "actions/download-artifact@95815c38cf2ff2164869cbab79da8d1f422bc89e",
      with: {
        pattern: "coverage-shard-*",
        path: "/tmp/coverage-shards",
      },
    },
    {
      name: "Prove the shards ran every suite exactly once",
      run: "pnpm test:coverage:shard --verify-manifests /tmp/coverage-shards",
    },
    {
      name: "Prove every suite passed, from vitest's own results",
      run: `pnpm test:outcomes:verify --artifacts ${OUTCOME_ARTIFACTS}`,
    },
    {
      name: "Merge the shards' coverage",
      run: 'for d in /tmp/coverage-shards/*/; do cp -R "$d". .; done\n',
    },
    {
      name: "Coverage summary",
      run: 'node scripts/coverage-summary.mjs >> "$GITHUB_STEP_SUMMARY"',
    },
    {
      name: "Upload coverage reports",
      uses: "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
      with: {
        name: "coverage-reports",
        path: "packages/*/coverage/\napps/*/coverage/\nservices/*/coverage/\n",
        "retention-days": 14,
      },
    },
  ],
  format: [
    {
      uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    },
    {
      uses: "pnpm/action-setup@0977fd99725f1db4007ccb2928dbb4e90d06cc86",
    },
    {
      uses: "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020",
      with: {
        "node-version": "22",
        cache: "pnpm",
      },
    },
    {
      name: "Install dependencies",
      run: "pnpm install --frozen-lockfile",
    },
    {
      name: "Check formatting",
      run: "pnpm format:check",
    },
  ],
  "gate-effectiveness-shard": [
    {
      // Full history: required by historyViolations (the shard probes run
      // the base-ref-dependent gates); same commit, so it changes nothing a
      // counterpart tests.
      uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
      with: {
        "fetch-depth": 0,
      },
    },
    {
      uses: "pnpm/action-setup@0977fd99725f1db4007ccb2928dbb4e90d06cc86",
    },
    {
      uses: "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020",
      with: {
        "node-version": "22",
        cache: "pnpm",
      },
    },
    {
      name: "Install dependencies",
      run: "pnpm install --frozen-lockfile",
    },
    {
      name: "Build",
      run: "pnpm build",
    },
    {
      name: "Prove every gate in this shard actually fires",
      run: "pnpm check-gates-effective --shard ${{ matrix.shard }} --manifest /tmp/gate-shard.json",
    },
    {
      name: "Upload the shard manifest",
      uses: "actions/upload-artifact@043fb46d1a93c77aae656e7c1c64a875d1fc6a0a",
      with: {
        name: "gate-shard-${{ strategy.job-index }}",
        path: "/tmp/gate-shard.json",
        "if-no-files-found": "error",
        "retention-days": 1,
      },
    },
  ],
  "gate-self-tests": [
    {
      // Full history: required by historyViolations (the self-tests run
      // check-test-outcome-floors over the real repo).
      uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
      with: {
        "fetch-depth": 0,
      },
    },
    {
      uses: "pnpm/action-setup@0977fd99725f1db4007ccb2928dbb4e90d06cc86",
    },
    {
      uses: "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020",
      with: {
        "node-version": "22",
        cache: "pnpm",
      },
    },
    {
      name: "Install dependencies",
      run: "pnpm install --frozen-lockfile",
    },
    {
      name: "Build",
      run: "pnpm build",
    },
    {
      name: "Run gate self-tests (scripts/__tests__)",
      run: "pnpm test:gates",
    },
  ],
  "gate-effectiveness": [
    {
      id: "decide",
      name: "Fail closed unless every shard and the self-tests completed",
      env: {
        EVENT: "${{ github.event_name }}",
        SCRIPTS: "${{ needs.changes.outputs.scripts }}",
        CHANGES: "${{ needs.changes.result }}",
        SHARDS: "${{ needs.gate-effectiveness-shard.result }}",
        SELF_TESTS: "${{ needs.gate-self-tests.result }}",
      },
      run: 'echo "changes=$CHANGES shards=$SHARDS self-tests=$SELF_TESTS (event=$EVENT scripts=$SCRIPTS)"\nif [ "$CHANGES" != "success" ]; then\n  echo "::error::the changes job concluded \'$CHANGES\' — whether the gate proof was required is unknown, so it is not proven"\n  exit 1\nfi\nif [ "$EVENT" != "push" ] && [ "$SCRIPTS" != "true" ]; then\n  if [ "$SHARDS" = "skipped" ] && [ "$SELF_TESTS" = "skipped" ]; then\n    echo "No gate input changed on this PR: the gate proof is not required."\n    echo "required=false" >> "$GITHUB_OUTPUT"\n    exit 0\n  fi\nfi\nif [ "$SHARDS" != "success" ] || [ "$SELF_TESTS" != "success" ]; then\n  echo "::error::gate-effectiveness shards \'$SHARDS\', self-tests \'$SELF_TESTS\' — a cancelled, skipped or failed proof is not a proof"\n  exit 1\nfi\necho "required=true" >> "$GITHUB_OUTPUT"\n',
    },
    {
      if: "steps.decide.outputs.required == 'true'",
      uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    },
    {
      if: "steps.decide.outputs.required == 'true'",
      uses: "pnpm/action-setup@0977fd99725f1db4007ccb2928dbb4e90d06cc86",
    },
    {
      if: "steps.decide.outputs.required == 'true'",
      uses: "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020",
      with: {
        "node-version": "22",
        cache: "pnpm",
      },
    },
    {
      if: "steps.decide.outputs.required == 'true'",
      name: "Install dependencies",
      run: "pnpm install --frozen-lockfile",
    },
    {
      if: "steps.decide.outputs.required == 'true'",
      name: "Download the shard manifests",
      uses: "actions/download-artifact@95815c38cf2ff2164869cbab79da8d1f422bc89e",
      with: {
        pattern: "gate-shard-*",
        path: "/tmp/gate-shards",
      },
    },
    {
      if: "steps.decide.outputs.required == 'true'",
      name: "Prove the shards ran every probe exactly once",
      run: "pnpm check-gates-effective --verify-shards /tmp/gate-shards",
    },
  ],
  changes: [
    {
      uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
      with: {
        "fetch-depth": 0,
      },
    },
    {
      id: "filter",
      name: "Detect scripts/ and services/relay/ changes vs base",
      run: 'scripts=false\nrelay=false\n# The diff base: the PR\'s base branch, or — in the merge queue — the\n# group\'s parent commit (main, or the queue entry ahead of it), so\n# the group\'s own changes decide, exactly as the PR\'s did.\nbase=""\nif [ "${{ github.event_name }}" = "pull_request" ]; then\n  base="origin/${{ github.base_ref }}"\nelif [ "${{ github.event_name }}" = "merge_group" ]; then\n  base="${{ github.event.merge_group.base_sha }}"\nfi\nif [ -n "$base" ]; then\n  changed=$(git diff --name-only "$base...HEAD")\n  # Probes read repo data outside scripts/ (coverage-graduation.json\n  # is the live example: #589 moved a date there, the probe keyed on\n  # that literal went vacuous, and gate-effectiveness never ran on\n  # the PR because scripts/ was untouched — main went red on push).\n  # A change to a gate INPUT must trigger the same proof as a change\n  # to the gate.\n  # examples/interop/ is a gate input too: the APS vector and the pins\n  # in INTEROP.md are read by scripts/__tests__/interop-aps-vector.test.ts.\n  # .github/workflows/ is a gate input too: the workflow pin tests in\n  # scripts/__tests__ parse these files, and check-prepush-subset\n  # pins ci.yml itself. ONE filter on purpose, so a workflow-only\n  # change (a dependabot github-actions bump included) triggers the\n  # full proof on pull_request and merge_group: gate-self-tests,\n  # the gate-effectiveness shards AND activation-effectiveness. The\n  # cost is accepted.\n  if echo "$changed" | grep -qE \'^scripts/|^coverage-graduation\\.json$|^examples/interop/|^\\.github/workflows/\'; then\n    scripts=true\n  fi\n  # activation-effectiveness must fire on a relay refactor (the exact\n  # regression it guards: a source change making a booted suite go\n  # vacuous), not only on gate edits.\n  if echo "$changed" | grep -qE \'^services/relay/\'; then\n    relay=true\n  fi\nfi\necho "scripts=$scripts" >> "$GITHUB_OUTPUT"\necho "relay=$relay" >> "$GITHUB_OUTPUT"\necho "scripts/ touched vs \'$base\': $scripts; services/relay/ touched: $relay"\n',
    },
  ],
};
/**
 * Gates that judge a change against its BASE: they resolve the merge-base of
 * HEAD with the event's base (`resolveBaseRef` in check-cli-surface.ts — the
 * merge queue's `merge_group.base_sha`, a PR's `origin/<base_ref>`, else
 * `origin/main`) and fail closed when it does not resolve. On a shallow
 * checkout it never does: the gate goes red on correct code, and an
 * effectiveness probe of it "fires" for the wrong reason (#1062's first run:
 * gate-self-tests red, every probe shard vacuously green).
 */
export const BASE_REF_GATES = ["check-cli-surface", "check-test-outcome-floors"] as const;

/**
 * Step `run` shapes that execute a BASE_REF_GATE, and why. Matched against
 * every step of EVERY job in ci.yml — not only the pinned counterparts — so a
 * new job that runs one is covered the moment it appears.
 */
export const BASE_REF_RUNNERS: { pattern: RegExp; why: string }[] = [
  {
    pattern: new RegExp(`\\b(?:${BASE_REF_GATES.join("|")})\\b`),
    why: "names a base-ref-dependent gate",
  },
  {
    pattern: /\bpnpm (?:run )?check(?=\s|$)/m,
    why: "`pnpm check` runs every gate in scripts/check.ts, the base-ref-dependent ones included",
  },
  {
    pattern: /\bpnpm (?:run )?test:gates\b/,
    why: "`pnpm test:gates` runs the gate self-tests, which run check-test-outcome-floors over the real repo",
  },
  {
    pattern: /\bcheck-gates-effective\b(?![^\n]*--verify-shards)/,
    why: "check-gates-effective runs every gate's probe (a --verify-shards run reads manifests only)",
  },
];

/**
 * Every job in ci.yml that runs a BASE_REF_GATE must check out FULL history
 * (`fetch-depth: 0` on every checkout step): only then do `origin/<base_ref>`
 * and `merge_group.base_sha` resolve to commits with a merge-base. Semantic,
 * not a pin — editing CI_JOB_STEPS to drop the fetch-depth keeps this RED.
 */
export function historyViolations(jobs: Record<string, Job>): {
  violations: string[];
  jobs: string[];
} {
  const violations: string[] = [];
  const runs: string[] = [];
  for (const [name, job] of Object.entries(jobs)) {
    const steps = job.steps ?? [];
    const why = BASE_REF_RUNNERS.find((r) =>
      steps.some((s) => typeof s.run === "string" && r.pattern.test(s.run)),
    )?.why;
    if (!why) continue;
    runs.push(name);
    const checkouts = steps.filter(
      (s) => typeof s.uses === "string" && s.uses.startsWith("actions/checkout@"),
    );
    if (checkouts.length === 0)
      violations.push(
        `${CI} job \`${name}\` runs a base-ref-dependent gate (${why}) but has no actions/checkout step with \`fetch-depth: 0\``,
      );
    for (const c of checkouts) {
      const depth = (c.with as Record<string, unknown> | undefined)?.["fetch-depth"];
      if (depth !== 0)
        violations.push(
          `${CI} job \`${name}\` runs a base-ref-dependent gate (${why}) on a checkout with fetch-depth ${JSON.stringify(depth ?? null)} — ${BASE_REF_GATES.join(" / ")} resolve the merge-base with origin/<base_ref> or merge_group.base_sha and fail closed on a shallow clone (a probe of them then "fires" for the wrong reason); give that checkout \`with: { fetch-depth: 0 }\``,
        );
    }
  }
  return { violations, jobs: runs };
}

const JOB_KEYS = new Set(["runs-on", "timeout-minutes", "steps", "needs", "if", "outputs"]);
const STEP_ACTIONS = [
  "actions/checkout@",
  "pnpm/action-setup@",
  "actions/setup-node@",
  "actions/upload-artifact@",
  "actions/download-artifact@",
];
const WORKFLOW_KEYS = new Set(["name", "on", "concurrency", "permissions", "env", "jobs"]);
/** ci.yml's exact `on.push`: main and the release-line filter (scripts/lib/release-ref.ts). */
export const CI_PUSH_TRIGGER = { branches: ["main", RELEASE_BRANCH_FILTER] };
/**
 * The turbo remote-cache block. The two secrets are granted to an ALLOWLIST of
 * events (a push to refs/heads/main, merge_group: code that already passed the
 * one-approval ruleset) and resolve to '' on every other event, `pull_request`
 * and a push to a release line (CI_PUSH_TRIGGER) included: a release line's
 * build never writes the cache main restores.
 * PR-head code (install lifecycle scripts, tests) runs in these jobs and could
 * otherwise read the token and upload artifacts a later main / merge-queue
 * build restores. turbo treats an empty TURBO_TOKEN as "Remote caching
 * disabled" (fork PRs have always run that way: a fork gets '' for a secret).
 * Scope of the claim: a pull_request run executes the PR's OWN ci.yml, so
 * this pin does not bind a same-repo PR that edits ci.yml (only the founder,
 * and dependabot, whose runs get a read-only token and Dependabot secrets,
 * can push one); it keeps that edit from merging. The structural fix, the
 * secrets in a branch-restricted environment, is deferred.
 */
export const WORKFLOW_ENV: Record<string, string> = {
  TURBO_TOKEN:
    "${{ ((github.event_name == 'push' && github.ref == 'refs/heads/main') || github.event_name == 'merge_group') && secrets.TURBO_TOKEN || '' }}",
  TURBO_TEAM: "${{ vars.TURBO_TEAM }}",
  TURBO_REMOTE_CACHE_SIGNATURE_KEY:
    "${{ ((github.event_name == 'push' && github.ref == 'refs/heads/main') || github.event_name == 'merge_group') && secrets.TURBO_REMOTE_CACHE_SIGNATURE_KEY || '' }}",
};
/**
 * The GITHUB_TOKEN's whole authority in ci.yml. No CI job calls the GitHub API,
 * pushes, comments, or reads another run's artifacts, so read access to the
 * repository contents (checkout) is all any job needs. Any other value (another
 * scope, `write`, `read-all`, `write-all`, or absent, i.e. the repo default) is
 * RED, and a job-level `permissions:` is RED on every job, pinned or not.
 */
export const WORKFLOW_PERMISSIONS: Record<string, string> = { contents: "read" };

/** Job keys refused on EVERY ci.yml job (pinned or not): a reusable-workflow call and its secrets. */
export const CI_FORBIDDEN_JOB_KEYS = ["uses", "secrets"] as const;

/**
 * DENY BY DEFAULT over GitHub expressions. Every `${{ … }}` in ci.yml — in any
 * key or value outside the pinned workflow `env` (compared exactly above), and
 * every `if:` (which GitHub evaluates as an expression even without `${{ }}`)
 * — may reference ONLY these context paths (compared lowercased: GitHub's
 * contexts are case-insensitive, so `Secrets.X` / `GITHUB.TOKEN` are the same
 * reference) and call only CI_EXPRESSION_FUNCTIONS. Anything else is RED:
 * `secrets` in any case, `github.token`, bare `github` / `toJSON(github)`,
 * `vars`, `env`, an index `x['y']`, a filter `x.*`, an unparseable or
 * unterminated expression. An entry no expression uses is RED too, so the list
 * stays exactly what ci.yml reads. Value: where ci.yml uses it.
 */
export const CI_EXPRESSION_ALLOWLIST: Record<string, string> = {
  "github.workflow": "concurrency.group",
  "github.ref": "concurrency.group",
  "github.event_name":
    "job if: of gate-effectiveness-shard, gate-self-tests, activation-effectiveness, github-action-smoke, sibling-audit, changeset; changes filter run; env EVENT (gate-effectiveness), DIFF_BASE (github-action-smoke, desktop-rust, sibling-audit), CHANGESET_BASE_REF",
  "github.base_ref":
    "changes filter run; env DIFF_BASE (github-action-smoke, desktop-rust, sibling-audit), CHANGESET_BASE_REF",
  "github.event.merge_group.base_sha":
    "changes filter run; env DIFF_BASE (github-action-smoke, desktop-rust, sibling-audit), CHANGESET_BASE_REF",
  // A commit SHA (the push's previous tip), not a credential.
  "github.event.before": "desktop-rust env DIFF_BASE (the push-to-main diff base)",
  "matrix.shard": "test-coverage + gate-effectiveness-shard step run",
  "strategy.job-index": "test-coverage + gate-effectiveness-shard upload `with.name`",
  "runner.temp": "github-action-smoke `with.path`",
  "needs.changes.outputs.scripts":
    "job if: of gate-effectiveness-shard, gate-self-tests, activation-effectiveness; gate-effectiveness env SCRIPTS",
  "needs.changes.outputs.relay": "activation-effectiveness job if:",
  "needs.changes.result": "gate-effectiveness env CHANGES",
  "needs.check-static.result": "check env STATIC",
  "needs.test-coverage.result": "check env TESTS",
  "needs.gate-effectiveness-shard.result": "gate-effectiveness env SHARDS",
  "needs.gate-self-tests.result": "gate-effectiveness env SELF_TESTS",
  "steps.filter.outputs.scripts": "changes job `outputs.scripts`",
  "steps.filter.outputs.relay": "changes job `outputs.relay`",
  "steps.scope.outputs.run": "github-action-smoke + desktop-rust step if:",
  "steps.decide.outputs.required": "gate-effectiveness step if:",
  "steps.gen.outputs.motebit_id": "github-action-smoke env WANT_ID",
  "steps.gen.outputs.public_key": "github-action-smoke env WANT_PK",
  "steps.action.outputs.valid": "github-action-smoke env VALID",
  "steps.action.outputs.motebit-id": "github-action-smoke env GOT_ID",
  "steps.action.outputs.public-key": "github-action-smoke env GOT_PK",
  "steps.tampered.outcome": "github-action-smoke env OUTCOME",
  "steps.tampered.outputs.valid": "github-action-smoke env VALID (tampered run)",
};
export const CI_EXPRESSION_FUNCTIONS: Record<string, string> = {
  always:
    "if: of the check + gate-effectiveness jobs; steps of check-static, test-coverage, python-conformance, python-receipt-verifier-conformance",
  success: "steps of python-conformance, python-receipt-verifier-conformance",
  failure: "e2e screenshot-upload step",
  format:
    "env DIFF_BASE of github-action-smoke + desktop-rust + sibling-audit, CHANGESET_BASE_REF (`format('origin/{0}', github.base_ref)`)",
  // A hash of files in the checkout (the cargo cache key); reads no context.
  hashfiles:
    "desktop-rust cache `with.key` (`hashFiles('apps/desktop/src-tauri/Cargo.lock')`); e2e apt cache `with.key` (`hashFiles('pnpm-lock.yaml')`)",
};

/**
 * Read one GitHub expression conservatively: string literals dropped, then a
 * sticky tokenizer that knows only paths (`a.b-c.d`), numbers, true/false/null,
 * `== != && || ! < > <= >= ( )`. Anything it does not recognise is an error,
 * never skipped.
 */
export function readExpression(
  expr: string,
): { refs: string[]; fns: string[] } | { error: string } {
  let s = "";
  for (let i = 0; i < expr.length;) {
    if (expr[i] !== "'") {
      s += expr[i++];
      continue;
    }
    let j = i + 1;
    for (;;) {
      if (j >= expr.length) return { error: "unterminated string literal" };
      if (expr[j] === "'") {
        if (expr[j + 1] === "'") {
          j += 2;
          continue;
        }
        break;
      }
      j++;
    }
    s += " 0 ";
    i = j + 1;
  }
  const refs: string[] = [];
  const fns: string[] = [];
  const tok =
    /\s+|==|!=|&&|\|\||<=|>=|[!()<>,]|\d+(?:\.\d+)?|([A-Za-z_][A-Za-z0-9_-]*(?:\s*\.\s*[A-Za-z_][A-Za-z0-9_-]*)*)(\s*\()?/y;
  let at = 0;
  while (at < s.length) {
    tok.lastIndex = at;
    const m = tok.exec(s);
    if (!m)
      return { error: `\`${s.slice(at, at + 12)}\` is outside the reviewed expression grammar` };
    at = tok.lastIndex;
    const path = m[1]?.replace(/\s+/g, "").toLowerCase();
    if (path === undefined) continue;
    if (m[2] !== undefined) fns.push(path);
    else if (!["true", "false", "null"].includes(path)) refs.push(path);
  }
  return { refs, fns };
}

/** Every expression in a parsed ci.yml, judged against the allowlists (see CI_EXPRESSION_ALLOWLIST). */
export function ciExpressionViolations(
  wf: Record<string, unknown>,
  stats: { expressions: number } = { expressions: 0 },
): string[] {
  const out: string[] = [];
  const used = new Set<string>();
  const judge = (expr: string, where: string): void => {
    stats.expressions++;
    const r = readExpression(expr);
    if ("error" in r) {
      out.push(
        `${CI} \`${where}\` has an expression the gate cannot read (${r.error}): \`${expr.trim()}\` — rewrite it with plain context paths, string literals and == != && || ! ( ), or extend readExpression in scripts/check-prepush-subset.ts deliberately`,
      );
      return;
    }
    for (const f of r.fns) {
      if (CI_EXPRESSION_FUNCTIONS[f] === undefined)
        out.push(
          `${CI} \`${where}\` calls \`${f}()\`, not one of ${Object.keys(CI_EXPRESSION_FUNCTIONS).join(", ")} — remove it (\`toJSON(github)\` / \`toJSON(secrets)\` serialise credentials), or add it to CI_EXPRESSION_FUNCTIONS in scripts/check-prepush-subset.ts with where it is used`,
        );
      else used.add(`${f}()`);
    }
    for (const ref of r.refs) {
      if (CI_EXPRESSION_ALLOWLIST[ref] === undefined)
        out.push(
          `${CI} \`${where}\` references \`${ref}\`, which is not in CI_EXPRESSION_ALLOWLIST — a credential (\`secrets\`, \`github.token\`, the whole \`github\` context) may enter ci.yml only through the pinned workflow \`env:\` (WORKFLOW_ENV), whose event allowlist withholds it from pull_request runs; remove the reference, or, for a non-credential field, add it to CI_EXPRESSION_ALLOWLIST in scripts/check-prepush-subset.ts with where it is used`,
        );
      else used.add(ref);
    }
  };
  const text = (s: string, where: string, isIf: boolean): void => {
    const exprs = [...s.matchAll(/\$\{\{([\s\S]*?)\}\}/g)];
    for (const m of exprs) judge(m[1]!, where);
    if (s.replace(/\$\{\{[\s\S]*?\}\}/g, "").includes("${{"))
      out.push(`${CI} \`${where}\` has an unterminated \`\${{\` — close it, or remove it`);
    if (isIf && exprs.length === 0) judge(s, where);
  };
  const walk = (v: unknown, where: string, key: string): void => {
    if (typeof v === "string") text(v, where, key.toLowerCase() === "if");
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${where}[${i}]`, ""));
    else if (v && typeof v === "object")
      for (const [k, x] of Object.entries(v)) {
        const at = where ? `${where}.${k}` : k;
        if (k === "<<")
          out.push(
            `${CI} \`${at}\` is a YAML merge key — the gate's parser does not expand it, so what it merges (a \`permissions:\`, \`uses:\`, \`secrets:\`, an expression) would be judged as a nested map, not as the keys GitHub may read; write the keys out in place`,
          );
        text(k, `${at} (key)`, false);
        walk(x, at, k);
      }
  };
  for (const [k, v] of Object.entries(wf)) if (k !== "env") walk(v, k, k);
  for (const name of [
    ...Object.keys(CI_EXPRESSION_ALLOWLIST),
    ...Object.keys(CI_EXPRESSION_FUNCTIONS).map((f) => `${f}()`),
  ])
    if (!used.has(name))
      out.push(
        `${CI} no expression uses \`${name}\` any more — remove it from CI_EXPRESSION_ALLOWLIST / CI_EXPRESSION_FUNCTIONS in scripts/check-prepush-subset.ts (the allowlist is exactly what ci.yml reads)`,
      );
  return out;
}

/** Root package.json scripts the forms reach, by exact value. */
export const ROOT_SCRIPTS: Record<string, string> = {
  build: "turbo run build",
  check: "npx tsx scripts/check.ts",
  typecheck: "turbo run typecheck",
  lint: "turbo run lint",
  "format:check": 'prettier --check "**/*.{ts,tsx,js,jsx,json,md}"',
  "test:gates": "vitest run --dir scripts/__tests__ --testTimeout=30000 --hookTimeout=30000",
  "check-gates-effective": "npx tsx scripts/check-gates-effective.ts",
  "test:coverage:shard": "npx tsx scripts/test-coverage-shards.ts",
  "test:outcomes:verify": "npx tsx scripts/verify-test-outcomes.ts",
};

// ---------------------------------------------------------------------------
// Evaluation

export interface Inputs {
  hook: string;
  ci: string;
  rootScripts: Record<string, string>;
  /** dir → { test, test:coverage } for every workspace package. */
  packageScripts: Record<string, Record<string, string>>;
  /** Source text of the shard runner the pinned `test:coverage:shard` script launches. */
  shardRunner: string;
}

export interface Evaluation {
  violations: string[];
  keys: Key[];
  commands: number;
  phases: number;
}

const varRefs = (s: string) => [...s.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]!);

export function evaluateHook(hook: string): {
  violations: string[];
  keys: Set<Key>;
  commands: number;
  phases: number;
} {
  const violations: string[] = [];
  const keys = new Set<Key>();
  const at = (line: number) => `${HOOK}:${line}`;
  let prog;
  try {
    prog = parseSh(hook);
  } catch (err) {
    const msg = err instanceof ShParseError ? err.message : String(err);
    return {
      violations: [
        `${HOOK} does not parse as the POSIX sh this gate reads (${msg}) — a construct it cannot read is denied`,
      ],
      keys,
      commands: 0,
      phases: 0,
    };
  }
  violations.push(...envScrubViolations(prog));
  let commands = 0;
  let phases = 0;
  const defined = new Map<string, number>();
  const assigned = new Set<string>();
  const formVars = new Set<string>();
  const pinnedFn = (fn: string | null) => fn != null && fn in PINNED_FUNCTIONS;

  const checkParams = (w: Word, line: number) => {
    for (const p of w.params) {
      if (/^[A-Za-z_][A-Za-z0-9_]*:?[=?]/.test(p)) {
        violations.push(
          `${at(line)} \`\${${p}}\` assigns a variable inside an expansion — every assignment must be a plain, allowlisted \`NAME=value\``,
        );
      }
    }
  };

  walk(prog, {
    func(def, ctx) {
      defined.set(def.name, (defined.get(def.name) ?? 0) + 1);
      if (!(def.name in PINNED_FUNCTIONS)) {
        violations.push(
          `${at(def.line)} defines function \`${def.name}\`, which is not one of the pinned functions (${Object.keys(PINNED_FUNCTIONS).join(", ")})`,
        );
      } else if (ctx.func != null) {
        violations.push(
          `${at(def.line)} defines \`${def.name}\` inside \`${ctx.func}\` — pinned functions are defined once, at top level`,
        );
      } else if (canonHash(def.canon) !== PINNED_FUNCTIONS[def.name]) {
        violations.push(
          `${at(def.line)} function \`${def.name}\` changed (canonical hash ${canonHash(def.canon)}, pinned ${PINNED_FUNCTIONS[def.name] || "(none)"}): review that it still aborts/scopes/formats as before, then update PINNED_FUNCTIONS. Canonical body: ${ws(def.canon)}`,
        );
      }
    },
    compound(cmd, ctx) {
      if (pinnedFn(ctx.func)) return;
      if (cmd.type === "for") {
        violations.push(
          `${at(cmd.line)} \`for ${cmd.forVar} in …\` assigns a variable outside the allowlist — every assignment must be a plain, allowlisted \`NAME=value\``,
        );
      }
    },
    word(w, ctx, role) {
      if (pinnedFn(ctx.func)) return false;
      checkParams(w, w.line);
      // An allowlisted assignment's value is pinned exactly — its inner
      // commands are part of that pin, not re-checked one by one.
      if (role === "assign") return false;
      return true;
    },
    simple(cmd, ctx) {
      if (pinnedFn(ctx.func)) return;
      commands++;
      for (const a of cmd.assigns) {
        const eq = a.raw.indexOf("=");
        const name = a.raw.slice(0, eq);
        const value = ws(a.raw.slice(eq + 1));
        assigned.add(name);
        if (cmd.words.length > 0) {
          violations.push(
            `${at(cmd.line)} \`${a.raw} ${cmd.words[0]!.raw} …\` sets an environment variable for one command — not allowed (it can change what the command does)`,
          );
          continue;
        }
        const allowed = ASSIGNMENTS[name];
        if (!allowed) {
          violations.push(`${at(cmd.line)} assigns \`${name}\`, which is not in ASSIGNMENTS`);
        } else if (!allowed.map(ws).includes(value)) {
          violations.push(
            `${at(cmd.line)} assigns \`${name}=${value}\`; allowed values: ${allowed.map((v) => `\`${v}\``).join(", ")}`,
          );
        }
      }
      if (cmd.words.length === 0) return;
      const head = cmd.words[0]!.raw;
      const text = ws(cmd.words.map((w) => w.raw).join(" "));
      if (!/^[A-Za-z0-9_[.:+-]+$/.test(head) || head === ".") {
        violations.push(
          `${at(cmd.line)} runs \`${text}\` — the command word must be a literal name (no \`$var\`, quotes or path tricks)`,
        );
        return;
      }
      if (head === "run_phase") {
        phases++;
        if (ctx.func != null || ctx.forked || ctx.background || ctx.cmdsub) {
          violations.push(
            `${at(cmd.line)} \`run_phase\` runs ${ctx.func ? `inside function \`${ctx.func}\`` : "in a pipeline, subshell, command substitution or background job"} — its \`exit\` on failure would not abort the push`,
          );
        }
        const form = ws(
          cmd.words
            .slice(2)
            .map((w) => w.raw)
            .join(" "),
        );
        const k = RUN_PHASE_FORMS[form];
        if (cmd.words.length < 3 || !k) {
          violations.push(
            `${at(cmd.line)} \`run_phase\` runs \`${form}\`, which is not one of RUN_PHASE_FORMS — map it to its CI counterpart deliberately`,
          );
          return;
        }
        for (const key of k) keys.add(key);
        for (const v of varRefs(form)) formVars.add(v);
        return;
      }
      if (head === "exit") {
        if (ctx.func != null || !EXIT_AND_OR.has(ws(ctx.andOr))) {
          violations.push(
            `${at(cmd.line)} \`${ws(ctx.andOr)}\` — \`exit\` is allowed only as \`${[...EXIT_AND_OR].join("")}\``,
          );
        }
        return;
      }
      if (PURE.has(head)) return;
      if (head in PINNED_FUNCTIONS && !DIRECT_CALL_FUNCTIONS.has(head)) {
        violations.push(
          `${at(cmd.line)} calls \`${head}\` directly — a pinned phase function runs only as a run_phase form`,
        );
        return;
      }
      if (head === "changed_files") {
        if (cmd.words.slice(1).some((w) => /[$`]/.test(w.raw))) {
          violations.push(`${at(cmd.line)} \`${text}\` — changed_files takes literal paths only`);
        }
        return;
      }
      if (head === "scope_script_readers") {
        if (cmd.words.length !== 1) {
          violations.push(`${at(cmd.line)} \`${text}\` — scope_script_readers takes no arguments`);
        }
        return;
      }
      if (!EXACT_COMMANDS.has(text)) {
        violations.push(
          `${at(cmd.line)} runs \`${text}\`, which is neither a pure builtin, an EXACT_COMMANDS line, nor a run_phase form — deny by default`,
        );
      }
    },
  });

  for (const name of Object.keys(PINNED_FUNCTIONS)) {
    const n = defined.get(name) ?? 0;
    if (n !== 1)
      violations.push(
        `${HOOK} defines \`${name}\` ${n} time(s) — a pinned function is defined exactly once (else \`${name}\` resolves to a PATH command or a later redefinition)`,
      );
  }
  for (const v of formVars) {
    if (!assigned.has(v))
      violations.push(
        `${HOOK} run_phase forms read \`$${v}\` but the hook never assigns it — it would come from the environment`,
      );
  }
  return { violations, keys, commands, phases };
}

interface Step {
  [k: string]: unknown;
}
interface Job {
  [k: string]: unknown;
  steps?: Step[];
}

export function evaluateCi(
  ci: string,
  keys: Set<Key>,
  rootScripts: Record<string, string>,
  packageScripts: Record<string, Record<string, string>>,
): string[] {
  const violations: string[] = [];
  let wf: Record<string, unknown>;
  try {
    wf = parseYaml(ci) as Record<string, unknown>;
  } catch (err) {
    return [`${CI} does not parse as YAML: ${err instanceof Error ? err.message : String(err)}`];
  }
  for (const k of Object.keys(wf)) {
    if (!WORKFLOW_KEYS.has(k))
      violations.push(
        `${CI} top-level \`${k}:\` is not allowed (only ${[...WORKFLOW_KEYS].join(", ")}) — e.g. \`defaults:\` changes every run step`,
      );
  }
  const on = wf.on as Record<string, unknown> | undefined;
  // Every push to main, and to each maintenance release line (the one anchored
  // rule, scripts/lib/release-ref.ts; design: release-branch security-publish
  // rev 2.1 §4), with no other filter.
  if (JSON.stringify(on?.push) !== JSON.stringify(CI_PUSH_TRIGGER)) {
    violations.push(
      `${CI} \`on.push\` must be exactly ${JSON.stringify(CI_PUSH_TRIGGER)} (every push to main and to a release line, no paths/branches filter beyond that); got ${JSON.stringify(on?.push)}`,
    );
  }
  // The merge queue is the other half of "CI is the authority": its required
  // checks report only if the workflow runs on `merge_group`, or the queue
  // waits forever (docs/ops/merge-queue.md).
  if (JSON.stringify(on?.merge_group) !== JSON.stringify({ types: ["checks_requested"] })) {
    violations.push(
      `${CI} \`on.merge_group\` must be exactly \`{ types: [checks_requested] }\` (the merge queue's required checks run on it — see docs/ops/merge-queue.md); got ${JSON.stringify(on?.merge_group)}`,
    );
  }
  if (JSON.stringify(wf.env ?? null) !== JSON.stringify(WORKFLOW_ENV)) {
    violations.push(
      `${CI} workflow \`env:\` must be exactly the pinned turbo remote-cache block ${JSON.stringify(WORKFLOW_ENV)}; got ${JSON.stringify(wf.env)}`,
    );
  }
  if (JSON.stringify(wf.permissions ?? null) !== JSON.stringify(WORKFLOW_PERMISSIONS)) {
    violations.push(
      `${CI} workflow \`permissions:\` must be exactly ${JSON.stringify(WORKFLOW_PERMISSIONS)}; got ${JSON.stringify(wf.permissions ?? null)} — no CI job calls the GitHub API, pushes, comments or reads another run's artifacts, so set the top-level block to \`permissions: { contents: read }\` and nothing else; a job that truly needs more belongs in its own workflow with its own reviewed grant (then change WORKFLOW_PERMISSIONS in scripts/check-prepush-subset.ts deliberately)`,
    );
  }
  violations.push(...ciExpressionViolations(wf));
  const jobs = (wf.jobs ?? {}) as Record<string, Job>;
  for (const [name, job] of Object.entries(jobs)) {
    if (!job || typeof job !== "object") continue;
    // Compared case-insensitively: `Permissions:` / `Uses:` / `Secrets:` are refused too.
    for (const k of Object.keys(job)) {
      const lower = k.toLowerCase();
      if (lower === "permissions")
        violations.push(
          `${CI} job \`${name}\` declares its own \`${k}:\` ${JSON.stringify(job[k])} — a job-level grant replaces the pinned top-level ${JSON.stringify(WORKFLOW_PERMISSIONS)} for that job; remove it (a job that needs more belongs in its own workflow with its own reviewed grant)`,
        );
      if ((CI_FORBIDDEN_JOB_KEYS as readonly string[]).includes(lower))
        violations.push(
          `${CI} job \`${name}\` has \`${k}:\` ${JSON.stringify(job[k])} — a job-level \`uses:\` calls a reusable workflow and \`secrets:\` (incl. \`secrets: inherit\`) hands it the repo's secrets, on every event this workflow runs on, pull_request included; remove it (work that needs secrets belongs in its own workflow that never runs PR-head code)`,
        );
    }
  }
  const chainOk = (name: string, seen = new Set<string>()): boolean => {
    const job = jobs[name];
    const spec = CI_JOBS[name];
    if (!job || !spec || seen.has(name)) return false;
    const needs = spec.needs == null ? [] : Array.isArray(spec.needs) ? spec.needs : [spec.needs];
    return (
      job.if === spec.if &&
      JSON.stringify(job.needs ?? null) === JSON.stringify(spec.needs ?? null) &&
      needs.every((n) => chainOk(n, new Set([...seen, name])))
    );
  };
  const jobOk = new Map<string, boolean>();
  for (const name of Object.keys(CI_JOBS)) {
    const job = jobs[name];
    if (!job) {
      violations.push(`${CI} has no \`${name}\` job (an allowlisted counterpart job)`);
      jobOk.set(name, false);
      continue;
    }
    let ok = true;
    const spec0 = CI_JOBS[name]!;
    if (spec0.strategy !== undefined) {
      if (JSON.stringify(job.strategy ?? null) !== JSON.stringify(spec0.strategy)) {
        violations.push(
          `${CI} job \`${name}\` must have exactly \`strategy: ${JSON.stringify(spec0.strategy)}\`; got ${JSON.stringify(job.strategy ?? null)} — a narrowed matrix runs a subset of the probes the hook runs; to add a shard, append it here and in ci.yml together`,
        );
        ok = false;
      }
      if (!matrixIsCompleteShardList(job.strategy)) {
        violations.push(
          `${CI} job \`${name}\` matrix must list every shard exactly once, in order ("1/N" … "N/N"), with fail-fast: false; got ${JSON.stringify(job.strategy ?? null)}`,
        );
        ok = false;
      }
    }
    for (const k of Object.keys(job)) {
      if (k === "strategy" && spec0.strategy !== undefined) continue;
      if (k.toLowerCase() === "permissions") {
        ok = false; // reported once, for every job, by the permissions loop above
        continue;
      }
      if (!JOB_KEYS.has(k)) {
        violations.push(
          `${CI} job \`${name}\` has \`${k}:\` — not allowed on a counterpart job (only ${[...JOB_KEYS].join(", ")})`,
        );
        ok = false;
      }
    }
    if (!chainOk(name)) {
      const spec = CI_JOBS[name]!;
      violations.push(
        `${CI} job \`${name}\` must have exactly \`if: ${JSON.stringify(spec.if ?? null)}\` and \`needs: ${JSON.stringify(spec.needs ?? null)}\` (and so must its needs, recursively); got if=${JSON.stringify(job.if ?? null)} needs=${JSON.stringify(job.needs ?? null)}`,
      );
      ok = false;
    }
    for (const [i, step] of (job.steps ?? []).entries()) {
      const run = typeof step.run === "string" ? step.run : "";
      if (/GITHUB_ENV|GITHUB_PATH/.test(run)) {
        violations.push(
          `${CI} job \`${name}\` step ${i + 1} writes $GITHUB_ENV/$GITHUB_PATH — it can change every later step, including a counterpart`,
        );
        ok = false;
      }
      if (
        typeof step.uses === "string" &&
        !STEP_ACTIONS.some((a) => (step.uses as string).startsWith(a))
      ) {
        violations.push(
          `${CI} job \`${name}\` step ${i + 1} uses \`${step.uses}\`, not one of the pinned actions (${STEP_ACTIONS.join(", ")})`,
        );
        ok = false;
      }
    }
    jobOk.set(name, ok);
  }

  const canon = (v: unknown): string =>
    JSON.stringify(v, (_k, x: unknown) =>
      x && typeof x === "object" && !Array.isArray(x)
        ? Object.fromEntries(
            Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
          )
        : x,
    );
  for (const [name, pinned] of Object.entries(CI_JOB_STEPS)) {
    const actual = jobs[name]?.steps ?? [];
    const n = Math.max(actual.length, pinned.length);
    let drifted = false;
    for (let i = 0; i < n; i++) {
      const a = actual[i];
      const want = pinned[i];
      if (canon(a ?? null) === canon(want ?? null)) continue;
      drifted = true;
      violations.push(
        `${CI} job \`${name}\` step ${i + 1} ${a == null ? "was REMOVED" : want == null ? "was ADDED" : "CHANGED"} vs the pinned list: expected ${canon(want ?? null)}, got ${canon(a ?? null)} — every step of a counterpart job is pinned; if the edit is deliberate, review that no step before a counterpart can change what it tests, then update CI_JOB_STEPS in scripts/check-prepush-subset.ts`,
      );
      break; // the first drift is the actionable one; later indexes shift with it
    }
    if (drifted) jobOk.set(name, false);
  }

  violations.push(...historyViolations(jobs).violations);

  const sharded = shardViolations(jobs["test-coverage"]?.strategy, packageScripts);
  if (sharded.length > 0) {
    violations.push(...sharded);
    jobOk.set("test-coverage", false);
  }

  for (const key of [...keys].sort()) {
    const form = CI_FORMS[key];
    const steps = jobs[form.job]?.steps ?? [];
    const hit = steps.find((s) => typeof s.run === "string" && s.run.trim() === form.run);
    if (!hit) {
      violations.push(
        `the hook runs ${key}, but ${CI} job \`${form.job}\` has no step whose run is exactly \`${form.run}\``,
      );
      continue;
    }
    const extra = Object.keys(hit).filter((k) => k !== "name" && k !== "run");
    if (extra.length > 0) {
      violations.push(
        `${CI} job \`${form.job}\` step \`${form.run}\` (the ${key} counterpart) has ${extra.map((k) => `\`${k}:\``).join(", ")} — a counterpart step carries only name/run (an if:, continue-on-error:, working-directory:, shell: or env: can each make it not run, not fail, or run something else)`,
      );
    }
    if (jobOk.get(form.job) === false) {
      violations.push(
        `the ${key} counterpart sits in job \`${form.job}\`, which fails the job rules above`,
      );
    }
  }

  for (const [script, value] of Object.entries(ROOT_SCRIPTS)) {
    if (rootScripts[script] !== value) {
      violations.push(
        `package.json script "${script}" must be exactly ${JSON.stringify(value)} (a hook form or CI counterpart reaches it); got ${JSON.stringify(rootScripts[script] ?? null)}`,
      );
    }
  }
  for (const [dir, s] of Object.entries(packageScripts)) {
    const test = s.test;
    if (test == null) continue;
    const expected = `${test.replace(/ --passWithNoTests\b/, "")} --coverage`;
    if (s["test:coverage"] !== expected) {
      violations.push(
        `${dir}/package.json "test:coverage" must be its "test" plus --coverage (${JSON.stringify(expected)}) so CI's test:coverage runs every test the hook's \`test\` does; got ${JSON.stringify(s["test:coverage"] ?? null)}`,
      );
    }
  }
  return violations;
}

export function evaluate(inp: Inputs): Evaluation {
  const h = evaluateHook(inp.hook);
  const violations = [
    ...h.violations,
    ...evaluateCi(inp.ci, h.keys, inp.rootScripts, inp.packageScripts),
  ];
  // The hook's changed-file prettier extensions must sit inside CI's glob.
  const hookExts = /_fmt_exts='([^']*)'/.exec(inp.hook)?.[1];
  const ciGlob = /\{([^}]*)\}/.exec(inp.rootScripts["format:check"] ?? "")?.[1] ?? "";
  if (hookExts != null) {
    const ci = new Set(ciGlob.split(","));
    const extra = hookExts.split("|").filter((e) => !ci.has(e));
    if (extra.length > 0)
      violations.push(
        `${HOOK} _fmt_exts checks .${extra.join(", .")} but "format:check" globs only {${ciGlob}}`,
      );
  }
  return { violations, keys: [...h.keys].sort(), commands: h.commands, phases: h.phases };
}

// ---------------------------------------------------------------------------
// Test tasks are never cached — by execution

/** The tasks whose cached replay would make the hook's or CI's suite a no-op. */
const TEST_TASKS = ["test", "test:coverage"] as const;

/**
 * Non-root turbo.json files allowed to configure `test` / `test:coverage`,
 * path → reason. Empty: no package needs it, and any such override is the
 * stale-pass shape until reviewed (the resolved `cache: false` check below
 * still applies to an allowlisted file).
 */
export const PACKAGE_TURBO_TEST_ALLOWLIST: Record<string, string> = {};

export interface DryTask {
  task: string;
  directory: string;
  resolvedTaskDefinition?: { cache?: boolean };
}

export interface TestCacheInputs {
  /** `tasks` of `turbo run test test:coverage --dry=json`, or the error text. */
  dry: DryTask[] | string;
  /** Every non-root turbo.json / turbo.jsonc on disk → its text. */
  turboConfigs: Record<string, string>;
  /** package dir → scripts (as readInputs). */
  packageScripts: Record<string, Record<string, string>>;
}

export function evaluateTestCache(inp: TestCacheInputs): string[] {
  const v: string[] = [];
  for (const [file, text] of Object.entries(inp.turboConfigs)) {
    let tasks: Record<string, unknown> = {};
    try {
      tasks =
        (JSON.parse(text.replace(/^\s*\/\/.*$/gm, "")) as { tasks?: Record<string, unknown> })
          .tasks ?? {};
    } catch {
      v.push(`${file} is not parseable JSON — its task overrides are unknown (fail closed)`);
      continue;
    }
    const hits = Object.keys(tasks).filter((k) =>
      (TEST_TASKS as readonly string[]).includes(k.replace(/^[^#]*#/, "")),
    );
    if (hits.length > 0 && PACKAGE_TURBO_TEST_ALLOWLIST[file] == null)
      v.push(
        `${file} configures ${hits.map((h) => `"${h}"`).join(", ")} — a package-level override of a test task can re-enable caching (CI's test:coverage then replays a stale pass); remove it, or allowlist it with a reason in PACKAGE_TURBO_TEST_ALLOWLIST`,
      );
  }
  if (typeof inp.dry === "string") {
    v.push(
      `\`turbo run test test:coverage --dry=json\` failed — test caching unknown (fail closed): ${inp.dry}`,
    );
    return v;
  }
  const resolved = new Map<string, boolean | undefined>();
  for (const t of inp.dry) {
    if (!(TEST_TASKS as readonly string[]).includes(t.task)) continue;
    resolved.set(`${t.directory}#${t.task}`, t.resolvedTaskDefinition?.cache);
  }
  for (const [key, cache] of resolved)
    if (cache !== false)
      v.push(
        `${key} resolves to cache: ${String(cache)} — a cached test task replays a stale pass after a test breaks; it must resolve to cache: false`,
      );
  // Deny by default: a suite the dry run did not resolve is unverified.
  for (const [dir, scripts] of Object.entries(inp.packageScripts))
    for (const task of TEST_TASKS)
      if (scripts[task] != null && !resolved.has(`${dir}#${task}`))
        v.push(
          `${dir}#${task} is a script but turbo's dry run did not resolve it — its caching is unverified`,
        );
  if (resolved.size === 0) v.push("turbo's dry run resolved no test task at all (fail closed)");
  return v;
}

/**
 * Run a command and return its stdout, unbounded by construction. The dry-run
 * JSON lists every task's inputs and grows with the repo; it passed Node's
 * default 1 MiB pipe `maxBuffer` (ENOBUFS, so the gate failed closed on a
 * healthy repo). stdout and stderr go to files, never an in-memory pipe, so
 * there is no buffer to outgrow. Throws with the exit status and stderr on
 * failure. The child runs with `cleanEnv(env)`: a generic wrapper scrubs every
 * GIT_* itself (check-fixture-git-env), so no caller — `process.env` from a
 * hook included — can aim its command at another repository.
 */
export function runToFile(
  cmd: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): string {
  const dir = mkdtempSync(join(tmpdir(), "prepush-subset-"));
  try {
    const outPath = join(dir, "stdout");
    const errPath = join(dir, "stderr");
    const outFd = openSync(outPath, "w");
    const errFd = openSync(errPath, "w");
    let r: ReturnType<typeof spawnSync>;
    try {
      r = spawnSync(cmd, args, { cwd, env: cleanEnv(env), stdio: ["ignore", outFd, errFd] });
    } finally {
      closeSync(outFd);
      closeSync(errFd);
    }
    if (r.error) throw r.error;
    if (r.status !== 0)
      throw new Error(
        `${cmd} ${args.join(" ")} exited ${String(r.status ?? r.signal)}: ${readFileSync(errPath, "utf8").trim()}`,
      );
    return readFileSync(outPath, "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function readTestCacheInputs(
  root: string,
  packageScripts: Record<string, Record<string, string>>,
): TestCacheInputs {
  // `root` decides the repo, never an inherited GIT_DIR / GIT_WORK_TREE (a
  // hook's environment) — so scrub every GIT_* for both child processes.
  const env = cleanEnv(process.env, { TURBO_TELEMETRY_DISABLED: "1" });
  let dry: DryTask[] | string;
  try {
    const out = runToFile(
      join(root, "node_modules", ".bin", "turbo"),
      ["run", ...TEST_TASKS, "--dry=json"],
      root,
      env,
    );
    dry = (JSON.parse(out.slice(out.indexOf("{"))) as { tasks: DryTask[] }).tasks;
  } catch (err) {
    dry = err instanceof Error ? err.message : String(err);
  }
  // Tracked AND untracked (turbo reads the working tree), every depth.
  const files = execFileSync(
    "git",
    [
      "-c",
      "core.quotePath=false",
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "--",
      "*turbo.json",
      "*turbo.jsonc",
    ],
    { cwd: root, encoding: "utf8", env },
  )
    .split("\n")
    .filter(
      (f) => f && f !== "turbo.json" && /(^|\/)turbo\.jsonc?$/.test(f) && existsSync(join(root, f)),
    );
  const turboConfigs: Record<string, string> = {};
  for (const f of [...new Set(files)]) turboConfigs[f] = readFileSync(join(root, f), "utf8");
  return { dry, turboConfigs, packageScripts };
}

export function readInputs(root: string): Inputs {
  const rootScripts =
    (
      JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
        scripts?: Record<string, string>;
      }
    ).scripts ?? {};
  const packageScripts: Record<string, Record<string, string>> = {};
  const wsYaml = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
  const globs = (parseYaml(wsYaml) as { packages: string[] }).packages;
  for (const g of globs) {
    const base = g.replace(/\/\*$/, "");
    for (const d of readdirSync(join(root, base))) {
      const pj = join(root, base, d, "package.json");
      if (!existsSync(pj)) continue;
      packageScripts[`${base}/${d}`] =
        (JSON.parse(readFileSync(pj, "utf8")) as { scripts?: Record<string, string> }).scripts ??
        {};
    }
  }
  return {
    hook: readFileSync(join(root, HOOK), "utf8"),
    ci: readFileSync(join(root, CI), "utf8"),
    rootScripts,
    packageScripts,
    shardRunner: readFileSync(join(root, SHARD_RUNNER), "utf8"),
  };
}

function main(): void {
  const inp = readInputs(ROOT);
  const { violations, keys, commands, phases } = evaluate(inp);
  const testCache = readTestCacheInputs(ROOT, inp.packageScripts);
  violations.push(...evaluateTestCache(testCache));
  const runner = shardRunnerViolations(inp, ROOT);
  violations.push(...runner.violations);
  const outcomes = outcomeVerifierViolations(inp, ROOT);
  violations.push(...outcomes.violations);
  if (violations.length > 0) {
    failWithRepair({
      invariant:
        "pre-push ⊆ CI, deny by default — every command the local pre-push hook runs is a pure builtin, an exact allowlisted line, or a run_phase form mapped to a CI step that runs at least as wide (exact `run`, only name/run keys, in a job with the pinned if:/needs: chain, in a workflow on every push to main)",
      sites: violations,
      canonical: `${CI} (the authority) and ${HOOK} (the fast subset); turbo.json (test / test:coverage cache: false, resolved per package); the allowlists are RUN_PHASE_FORMS / EXACT_COMMANDS / ASSIGNMENTS / PINNED_FUNCTIONS / CI_FORMS / CI_JOBS / CI_JOB_STEPS / ROOT_SCRIPTS / WORKFLOW_ENV / WORKFLOW_PERMISSIONS / CI_EXPRESSION_ALLOWLIST / CI_EXPRESSION_FUNCTIONS in scripts/check-prepush-subset.ts`,
      fix: "Undo the edit, or — if it is deliberate — add its CI counterpart first and then extend the matching table in scripts/check-prepush-subset.ts (a changed pinned function: review it and paste the printed hash into PINNED_FUNCTIONS). A cached test task: delete the package-level turbo.json test/test:coverage override so the root's cache: false applies.",
      doctrine: "docs/drift-defenses.md",
    });
  }
  const history = historyViolations(
    ((parseYaml(inp.ci) as { jobs?: Record<string, Job> }).jobs ?? {}) as Record<string, Job>,
  );
  const exprStats = { expressions: 0 };
  ciExpressionViolations(parseYaml(inp.ci) as Record<string, unknown>, exprStats);
  console.log(
    `✓ check-prepush-subset (ci.yml authority): top-level permissions exactly ${JSON.stringify(WORKFLOW_PERMISSIONS)}, no job with ${["permissions", ...CI_FORBIDDEN_JOB_KEYS].join("/")}; ${exprStats.expressions} expression(s) in every key, value and if: outside the pinned env read against ${Object.keys(CI_EXPRESSION_ALLOWLIST).length} allowlisted context path(s) + ${Object.keys(CI_EXPRESSION_FUNCTIONS).length} function(s), none outside them.`,
  );
  console.log(
    `✓ check-prepush-subset: ${history.jobs.length} ${CI} job(s) run a base-ref-dependent gate (${BASE_REF_GATES.join(", ")}) [${history.jobs.join(", ")}], each on a full-history checkout; ${commands} hook command(s) read (${phases} run_phase call(s)), the GIT_* scrub first in the hook body → ${keys.length} task(s) [${keys.join(", ")}], each with an exact CI counterpart; ${Object.keys(inp.packageScripts).length} package(s)' test:coverage cover their test; ${typeof testCache.dry === "string" ? 0 : testCache.dry.filter((t) => t.task === "test" || t.task === "test:coverage").length} test task(s) resolved by \`turbo --dry=json\`, all cache: false; ${Object.keys(testCache.turboConfigs).length} non-root turbo.json file(s) scanned; the shard runner executed ${runner.launches} time(s) against a stub turbo — each launched exactly its shard's args and exited with turbo's status; the outcome verifier judged ${outcomes.runs} fixture(s) (2 as the CI command) — green on the green one, red on all ${Object.keys(RED_VARIANTS).length} red ones.`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) main();
