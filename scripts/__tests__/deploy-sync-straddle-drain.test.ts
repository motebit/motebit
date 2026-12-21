/**
 * deploy-sync straddle drain — the #923 PR 3a drain gate (design rev 7.1
 * §4.6, founder decision B "drain before deploy"), read from the REAL
 * workflow and driven end to end through the REAL drain script with a fake
 * `flyctl`.
 *
 * Shape (the `autonomy-tier-workflow.test.ts` pattern, reading the YAML):
 *   - the drain step exists in the `deploy` job (FLY_API_TOKEN is confined to
 *     that job's environment, `workflow-credential-confinement.test.ts`), runs
 *     the drain script, and comes BEFORE "Deploy to Fly.io";
 *   - it can never be skipped by a failure (no `continue-on-error`, no `if`);
 *   - `deploy.timeout-minutes` covers the drain bound plus BOTH deploy-step
 *     timeouts (the deploy and its one stall retry);
 *   - the override is a `workflow_dispatch` input with a reason input.
 *
 * Behaviour (the script, with `FLYCTL` pointed at a fake): clear proceeds;
 * a count that drains proceeds; entries that stay are listed by id and state
 * and fail; and every census failure — flyctl exit, no JSON, a JSON line that
 * is not a census — FAILS CLOSED. The override needs workflow_dispatch and a
 * non-blank reason, and records it in the step summary.
 *
 * Bounded attempts (run 50609618937: a memory-starved machine hung the SSH
 * call until the step timeout killed the job with no output): a census that
 * outlives STRADDLE_ATTEMPT_SECONDS fails closed with a "timed out" reason.
 * After every attempt, timed out or not, nothing the fake started in its
 * process group is still alive (a child that ignores TERM, a child left in
 * the background after a clear census), and no temp file is left. A process
 * that leaves the group (setsid) is not covered, and not tested.
 *
 * Remote text: flyctl's stderr is shown on a failure (never on success).
 * It, a rejected census line and stuck task ids reach the log stripped of
 * ANSI and control characters, with every `##[` rewritten to `# #[` and each
 * line prefixed "  | ": no remote line starts with `::` or carries `##[`.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WORKFLOW = join(ROOT, ".github", "workflows", "deploy-sync.yml");
const SCRIPT = join(ROOT, "services", "relay", "scripts", "straddle-drain.sh");
const DRAIN_STEP = "Drain unpinned priced tasks before deploy (#923)";

interface Step {
  name?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  "continue-on-error"?: boolean;
  "timeout-minutes"?: number;
}
interface Job {
  environment?: string;
  "timeout-minutes"?: number;
  steps: Step[];
}
const wf = parse(readFileSync(WORKFLOW, "utf-8")) as {
  on: { workflow_dispatch?: { inputs?: Record<string, { type?: string }> } };
  jobs: Record<string, Job>;
};
const deploy = wf.jobs.deploy!;
const stepIndex = (name: string): number => deploy.steps.findIndex((s) => s.name === name);
const drain = deploy.steps[stepIndex(DRAIN_STEP)];
const scriptText = readFileSync(SCRIPT, "utf-8");

/** The script's default for an env-overridable number (`VAR="${NAME:-N}"`). */
const scriptDefault = (name: string): number => {
  const m = new RegExp(`\\$\\{${name}:-(\\d+)\\}`).exec(scriptText);
  if (m == null) throw new Error(`no default for ${name} in the drain script`);
  return Number(m[1]);
};

describe("deploy-sync.yml: the #923 drain step (shape)", () => {
  it("the drain step is in the deploy job, before Deploy to Fly.io, and runs the drain script", () => {
    expect(drain, "drain step present in the deploy job").toBeDefined();
    expect(stepIndex(DRAIN_STEP)).toBeGreaterThanOrEqual(0);
    expect(stepIndex("Deploy to Fly.io")).toBeGreaterThan(stepIndex(DRAIN_STEP));
    expect(stepIndex("Retry the deploy once after a stall")).toBeGreaterThan(stepIndex(DRAIN_STEP));
    expect(drain!.run?.trim()).toBe("bash services/relay/scripts/straddle-drain.sh");
    expect(drain!.env?.FLY_API_TOKEN).toBe("${{ secrets.FLY_API_TOKEN }}");
    expect(drain!.env?.FLY_APP).toBe("motebit-sync");
    expect(deploy.environment).toBe("deploy");
    // Not in the gate job (it holds no Fly credential).
    for (const s of wf.jobs.gate!.steps) expect(s.run ?? "").not.toContain("straddle");
  });

  it("the drain step fails closed: no continue-on-error, no condition that could skip it", () => {
    expect(drain!["continue-on-error"]).toBeUndefined();
    expect(drain!.if).toBeUndefined();
    expect(scriptText).not.toMatch(/^set -e/m); // exit codes are handled explicitly, never swallowed by a pipe
    expect(scriptText).toContain("set -uo pipefail");
  });

  it("the census runs over SSH by ABSOLUTE path on the prod app", () => {
    expect(scriptText).toContain('CENSUS_CMD="node /app/dist/scripts/straddle-census.js"');
    expect(scriptText).toContain('"${FLYCTL}" ssh console -a "${APP}" -C "${CENSUS_CMD}"');
    expect(scriptText).toContain('APP="${FLY_APP:-motebit-sync}"');
  });

  it("deploy.timeout-minutes covers the drain bound plus both deploy-step timeouts", () => {
    const boundMinutes = scriptDefault("STRADDLE_DRAIN_SECONDS") / 60;
    expect(boundMinutes).toBe(15); // TTL 10 min + one 60 s cleanup tick + margin
    expect(scriptDefault("STRADDLE_POLL_SECONDS")).toBe(60);
    const drainTimeout = drain!["timeout-minutes"]!;
    expect(drainTimeout, "the step outlives its own drain bound").toBeGreaterThan(boundMinutes);
    const deployStep = deploy.steps[stepIndex("Deploy to Fly.io")]!["timeout-minutes"]!;
    const retryStep =
      deploy.steps[stepIndex("Retry the deploy once after a stall")]!["timeout-minutes"]!;
    expect(deploy["timeout-minutes"]).toBeGreaterThanOrEqual(drainTimeout + deployStep + retryStep);
    expect(deploy["timeout-minutes"]).toBe(50);
  });

  it("every census attempt is bounded, and the last one ends before the step timeout", () => {
    const stepSeconds = drain!["timeout-minutes"]! * 60;
    const attempt = scriptDefault("STRADDLE_ATTEMPT_SECONDS");
    const wall = scriptDefault("STRADDLE_WALL_SECONDS");
    const bound = scriptDefault("STRADDLE_DRAIN_SECONDS");
    const poll = scriptDefault("STRADDLE_POLL_SECONDS");
    const grace = Number(/^KILL_GRACE=(\d+)$/m.exec(scriptText)?.[1]);
    expect(attempt).toBe(120);
    expect(grace).toBeGreaterThan(0);
    // The latest a census can start is BOUND + POLL; it still gets time.
    expect(wall - (bound + poll)).toBeGreaterThanOrEqual(30);
    // Every attempt (including its kill grace) ends before the step does.
    expect(wall + grace).toBeLessThan(stepSeconds);
    expect(attempt).toBeLessThanOrEqual(wall);
  });

  it("the override is a workflow_dispatch input with a reason, passed by env (never interpolated into the script)", () => {
    const inputs = wf.on.workflow_dispatch?.inputs ?? {};
    expect(inputs.skip_straddle_drain?.type).toBe("boolean");
    expect(inputs.skip_straddle_drain_reason?.type).toBe("string");
    expect(drain!.env?.SKIP_STRADDLE_DRAIN).toBe("${{ inputs.skip_straddle_drain }}");
    expect(drain!.env?.SKIP_STRADDLE_DRAIN_REASON).toBe("${{ inputs.skip_straddle_drain_reason }}");
    expect(drain!.env?.EVENT_NAME).toBe("${{ github.event_name }}");
    expect(drain!.run ?? "").not.toContain("${{");
  });
});

// ---------------------------------------------------------------------------
// Behaviour: the real script, a fake flyctl
// ---------------------------------------------------------------------------

interface Reply {
  stdout?: string;
  stderr?: string;
  exit?: number;
  /** Seconds the fake sleeps (in a child process) before answering. */
  sleep?: number;
  /** The fake (and so its sleeping child) ignores SIGTERM: only KILL stops it. */
  ignoreTerm?: boolean;
  /** The fake does NOT ignore SIGTERM, but waits on a child that does. */
  childIgnoresTerm?: boolean;
  /** The fake answers at once and leaves a `sleep 30` running in the background. */
  leaveChild?: boolean;
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/**
 * Run the drain script against a fake `flyctl` that answers each call with
 * the next reply (the last one repeats) and records its argv.
 */
function runDrain(replies: Reply[], env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "straddle-drain-"));
  dirs.push(dir);
  // The script's TMPDIR, to prove it leaves nothing behind.
  const scratch = join(dir, "tmp");
  mkdirSync(scratch);
  replies.forEach((r, i) => {
    writeFileSync(join(dir, `out.${i + 1}`), r.stdout ?? "");
    writeFileSync(join(dir, `err.${i + 1}`), r.stderr ?? "");
    writeFileSync(join(dir, `exit.${i + 1}`), String(r.exit ?? 0));
    writeFileSync(join(dir, `sleep.${i + 1}`), String(r.sleep ?? 0));
    if (r.ignoreTerm === true) writeFileSync(join(dir, `ignoreterm.${i + 1}`), "");
    if (r.childIgnoresTerm === true) writeFileSync(join(dir, `childterm.${i + 1}`), "");
    if (r.leaveChild === true) writeFileSync(join(dir, `leavechild.${i + 1}`), "");
  });
  const fake = join(dir, "flyctl");
  writeFileSync(
    fake,
    [
      "#!/usr/bin/env bash",
      `d='${dir}'`,
      'n=$(( $(cat "$d/count" 2>/dev/null || echo 0) + 1 ))',
      'echo "$n" > "$d/count"',
      'printf "%s\\n" "$*" >> "$d/argv"',
      `last=${replies.length}`,
      'i=$n; [ "$i" -gt "$last" ] && i=$last',
      'echo "$$" >> "$d/pids"',
      'if [ -e "$d/ignoreterm.$i" ]; then trap "" TERM; fi',
      's=$(cat "$d/sleep.$i")',
      'if [ "$s" != 0 ]; then sleep "$s" & echo "$!" >> "$d/pids"; wait; fi',
      `if [ -e "$d/childterm.$i" ]; then bash -c 'trap "" TERM; sleep 30' & echo "$!" >> "$d/pids"; wait; fi`,
      'if [ -e "$d/leavechild.$i" ]; then sleep 30 & echo "$!" >> "$d/pids"; fi',
      'cat "$d/err.$i" >&2',
      'cat "$d/out.$i"',
      'exit "$(cat "$d/exit.$i")"',
      "",
    ].join("\n"),
  );
  chmodSync(fake, 0o755);
  const summary = join(dir, "summary.md");
  writeFileSync(summary, "");
  const started = Date.now();
  const res = spawnSync("bash", [SCRIPT], {
    encoding: "utf-8",
    timeout: 60_000,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      TMPDIR: scratch,
      FLYCTL: fake,
      STRADDLE_POLL_SECONDS: "0",
      STRADDLE_DRAIN_SECONDS: "0",
      EVENT_NAME: "push",
      GITHUB_STEP_SUMMARY: summary,
      ...env,
    },
  });
  const read = (f: string): string => {
    try {
      return readFileSync(join(dir, f), "utf-8");
    } catch {
      return "";
    }
  };
  const pids = read("pids")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map(Number);
  return {
    code: res.status,
    seconds: (Date.now() - started) / 1000,
    leftover: readdirSync(scratch),
    alive: stillAlive(pids),
    out: `${res.stdout}${res.stderr}`,
    calls: Number(read("count") || "0"),
    argv: read("argv"),
    summary: read("summary.md"),
  };
}

/**
 * The pids still alive after up to 2 s (a killed process is reaped by init a
 * moment after the KILL; an orphan the fix missed sleeps for 30 s).
 */
function stillAlive(pids: number[]): number[] {
  const until = Date.now() + 2_000;
  let alive = pids.filter(isAlive);
  while (alive.length > 0 && Date.now() < until) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    alive = alive.filter(isAlive);
  }
  return alive;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const census = (blocking: Array<{ task_id: string; state: string }>, extra = {}) =>
  JSON.stringify({
    db_path: "/data/motebit.db",
    total_rows: 7,
    blocking_count: blocking.length,
    blocking,
    ...extra,
  });

describe("straddle-drain.sh (behaviour, fake flyctl)", () => {
  it("a clear census proceeds after one call, with the census command it was given", () => {
    const r = runDrain([{ stdout: `Connecting to fdaa::3...\n${census([])}\n` }]);
    expect(r.code).toBe(0);
    expect(r.calls).toBe(1);
    expect(r.argv.trim()).toBe(
      "ssh console -a motebit-sync -C node /app/dist/scripts/straddle-census.js",
    );
    expect(r.summary).toContain("straddle drain: clear");
  });

  it("a count that drains proceeds once it reads zero", () => {
    const r = runDrain(
      [
        { stdout: census([{ task_id: "t1", state: "pending" }]) },
        { stdout: census([{ task_id: "t1", state: "pending" }]) },
        { stdout: census([]) },
      ],
      { STRADDLE_DRAIN_SECONDS: "60" },
    );
    expect(r.code).toBe(0);
    expect(r.calls).toBe(3);
  });

  it("entries still counted at the bound are listed as stuck, by id and state, and the step fails", () => {
    const r = runDrain([
      {
        stdout: census([
          { task_id: "t-renew", state: "claimed-renewing" },
          { task_id: "t-ans", state: "answered-unsettled" },
        ]),
      },
    ]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("t-renew claimed-renewing");
    expect(r.out).toContain("t-ans answered-unsettled");
    expect(r.summary).toContain("STUCK");
    expect(r.summary).toContain("t-renew claimed-renewing");
  });

  it.each([
    ["flyctl/SSH exits non-zero", { stdout: census([]), exit: 1 }],
    ["the census prints nothing (it refused)", { stdout: "", exit: 0 }],
    ["no JSON line at all", { stdout: "Error: ssh: handshake failed\n" }],
    ["blocking_count is not a number", { stdout: census([], { blocking_count: "0" }) }],
    [
      "blocking_count disagrees with the list",
      { stdout: census([], { blocking_count: 0, blocking: [{ task_id: "x", state: "pending" }] }) },
    ],
    [
      "a blocking entry without a task id",
      { stdout: census([{ task_id: 1 as unknown as string, state: "pending" }]) },
    ],
    ["total_rows missing", { stdout: JSON.stringify({ blocking_count: 0, blocking: [] }) }],
    ["truncated JSON", { stdout: '{"blocking_count": 0, "blocking": [' }],
    // A blocking census then a clear one: taking either line would be a
    // guess (the last would read "clear"). Exactly one census line or fail.
    [
      "two census JSON lines",
      { stdout: `${census([{ task_id: "t1", state: "pending" }])}\n${census([])}\n` },
    ],
    // A clear census then an ANSI-prefixed blocking one: still two censuses
    // (the line is identified by content, not by a leading `{`).
    [
      "an ANSI-prefixed second census line",
      { stdout: `${census([])}\n\u001b[0m${census([{ task_id: "t1", state: "pending" }])}\n` },
    ],
    // One census line behind a banner on the SAME line: trimmed, it is not one
    // JSON object, so it is not a census.
    ["a banner before the census on one line", { stdout: `Connecting to fdaa::3 ${census([])}\n` }],
    // A clear census then an INDENTED blocking one: still two censuses (a
    // count of `^\{` lines alone would see one, read "clear" and pass).
    [
      "an indented second census JSON line",
      { stdout: `${census([])}\n   ${census([{ task_id: "t1", state: "pending" }])}\n` },
    ],
  ])("fails closed when %s", (_label, reply) => {
    const r = runDrain([reply]);
    expect(r.code).toBe(1);
    expect(r.summary).not.toContain("clear");
  });

  it("a census failure mid-drain fails closed (never read as drained)", () => {
    const r = runDrain(
      [{ stdout: census([{ task_id: "t1", state: "pending" }]) }, { stdout: "", exit: 255 }],
      { STRADDLE_DRAIN_SECONDS: "60" },
    );
    expect(r.code).toBe(1);
    expect(r.calls).toBe(2);
  });

  it("the override skips on workflow_dispatch with a reason, recorded in the summary with a census", () => {
    const r = runDrain([{ stdout: census([{ task_id: "t1", state: "pending" }]) }], {
      EVENT_NAME: "workflow_dispatch",
      SKIP_STRADDLE_DRAIN: "true",
      SKIP_STRADDLE_DRAIN_REASON: "operator resolved t1 by hand",
    });
    expect(r.code).toBe(0);
    expect(r.summary).toContain("SKIPPED");
    expect(r.summary).toContain("operator resolved t1 by hand");
    expect(r.summary).toContain('"task_id":"t1"');
  });

  it("the override without a reason fails", () => {
    const r = runDrain([{ stdout: census([]) }], {
      EVENT_NAME: "workflow_dispatch",
      SKIP_STRADDLE_DRAIN: "true",
      SKIP_STRADDLE_DRAIN_REASON: "   ",
    });
    expect(r.code).toBe(1);
    expect(r.calls).toBe(0);
  });

  it("the override is refused on any event but workflow_dispatch", () => {
    const r = runDrain([{ stdout: census([]) }], {
      EVENT_NAME: "push",
      SKIP_STRADDLE_DRAIN: "true",
      SKIP_STRADDLE_DRAIN_REASON: "because",
    });
    expect(r.code).toBe(1);
    expect(r.calls).toBe(0);
  });

  it("a census that hangs is killed at the attempt bound and fails closed, with the reason, no temp file and no orphan", () => {
    const r = runDrain([{ stdout: census([]), sleep: 30 }], { STRADDLE_ATTEMPT_SECONDS: "1" });
    expect(r.code).toBe(1);
    expect(r.out).toContain("census timed out after 1s (flyctl ssh console to motebit-sync)");
    expect(r.summary).toContain("FAILED");
    expect(r.summary).toContain("census timed out after 1s");
    expect(r.summary).not.toContain("clear");
    expect(r.calls).toBe(1);
    expect(r.seconds).toBeLessThan(15);
    expect(r.leftover).toEqual([]);
    expect(r.alive).toEqual([]);
  });

  it("a census that ignores SIGTERM is killed after the grace, leaving no orphan", () => {
    const r = runDrain([{ stdout: census([]), sleep: 30, ignoreTerm: true }], {
      STRADDLE_ATTEMPT_SECONDS: "1",
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain("census timed out after 1s");
    expect(r.seconds).toBeLessThan(15);
    expect(r.leftover).toEqual([]);
    expect(r.alive).toEqual([]);
  });

  it("a census whose child ignores SIGTERM (flyctl itself does not) leaves no orphan after a timeout", () => {
    const r = runDrain([{ stdout: census([]), childIgnoresTerm: true }], {
      STRADDLE_ATTEMPT_SECONDS: "1",
    });
    expect(r.code).toBe(1);
    expect(r.out).toContain("census timed out after 1s");
    expect(r.seconds).toBeLessThan(15);
    expect(r.leftover).toEqual([]);
    expect(r.alive).toEqual([]);
  });

  it("a clear census that leaves a background child proceeds, and the child does not survive it", () => {
    const r = runDrain([{ stdout: census([]), leaveChild: true }]);
    expect(r.code).toBe(0);
    expect(r.summary).toContain("straddle drain: clear");
    expect(r.leftover).toEqual([]);
    expect(r.alive).toEqual([]);
  });

  it("the attempt bound never runs past the wall", () => {
    const r = runDrain([{ stdout: census([]), sleep: 30 }], {
      STRADDLE_ATTEMPT_SECONDS: "120",
      STRADDLE_WALL_SECONDS: "2",
    });
    expect(r.code).toBe(1);
    // 2 s from the script's start, less at most one clock tick: never 120.
    expect(r.out).toMatch(/census timed out after [12]s /);
    expect(r.seconds).toBeLessThan(15);
    expect(r.alive).toEqual([]);
  });

  it("a flyctl failure prints flyctl's stderr (control characters stripped, never a workflow command)", () => {
    const r = runDrain([
      {
        stderr:
          "Connecting to fdaa::3...\n\u001b[31mError: ssh: unable to connect: machine out of memory\u001b[0m\r\n::error::injected\n",
        exit: 1,
      },
    ]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("census command failed (flyctl ssh console exit 1)");
    expect(r.out).toContain("  | Error: ssh: unable to connect: machine out of memory\n");
    expect(r.out).not.toContain("\u001b");
    expect(r.out).not.toContain("\r");
    expect(r.out).not.toMatch(/^::error::injected/m);
    expect(r.out).toContain("  | ::error::injected");
    expect(r.summary).toContain("census command failed (flyctl ssh console exit 1)");
    expect(r.leftover).toEqual([]);
  });

  it("only the last 20 lines of flyctl's stderr are printed", () => {
    const lines = Array.from({ length: 30 }, (_, i) => `noise line ${i + 1}`).join("\n");
    const r = runDrain([{ stderr: `${lines}\n`, exit: 2 }]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("  | noise line 30");
    expect(r.out).toContain("  | noise line 11\n");
    expect(r.out).not.toContain("noise line 10\n");
  });

  it("a malformed census also shows flyctl's stderr", () => {
    const r = runDrain([{ stdout: "Error: no such file\n", stderr: "remote: node exited 1\n" }]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("  | remote: node exited 1");
  });

  it.each([
    // Not one JSON object: a census line behind remote text on the same line.
    [
      "is not one JSON object",
      "census line is not one JSON object",
      `::error::injected \u001b[31m${census([])}\r\n`,
    ],
    // One JSON object, not a census (total_rows is a string).
    [
      "is not a well-formed census",
      "census output is not a well-formed census",
      `${JSON.stringify({ total_rows: "::error::injected", blocking_count: 0, blocking: [], x: "\u001b[31m\r" })}\n`,
    ],
  ])(
    "a census line that %s reaches the log only stripped and prefixed, never in the summary",
    (_label, reason, stdout) => {
      const r = runDrain([{ stdout }]);
      expect(r.code).toBe(1);
      expect(r.out).toContain(`${reason}\n`);
      expect(r.out).toMatch(/^census line:\n {2}\| /m);
      expect(r.out).not.toMatch(/^::error::injected/m);
      expect(r.out).not.toContain("\u001b");
      expect(r.out).not.toContain("\r");
      expect(r.summary).toContain(reason);
      expect(r.summary).not.toContain("injected");
    },
  );

  it("a stuck task id from the census reaches the log only stripped and prefixed", () => {
    const r = runDrain([
      { stdout: census([{ task_id: "::error::injected\u001b[0m", state: "pending" }]) },
    ]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("  | ::error::injected pending");
    expect(r.out).not.toMatch(/^::error::injected/m);
    expect(r.out).not.toContain("\u001b");
  });

  it.each([
    ["flyctl's stderr", { stderr: "remote ##[error]x ##[add-mask]y\n", exit: 1 }],
    ["a census line", { stdout: `##[error]x ${census([])}\n` }],
    ["a stuck task id", { stdout: census([{ task_id: "##[error]x", state: "pending" }]) }],
  ])("%s never reaches the log with ##[ intact (the runner's legacy commands)", (_label, reply) => {
    const r = runDrain([reply]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("# #[error]x");
    expect(r.out).not.toContain("##[");
  });

  it("stderr noise on a clear census is not printed, and the deploy proceeds", () => {
    const r = runDrain([{ stdout: `${census([])}\n`, stderr: "SECRET-NOISE warning\n" }]);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("SECRET-NOISE");
    expect(r.out).not.toContain("flyctl stderr");
    expect(r.summary).toContain("straddle drain: clear");
    expect(r.leftover).toEqual([]);
  });

  it("the staging replay (connect banner and a node DEP0040 warning on stderr) proceeds", () => {
    const r = runDrain([
      {
        stdout: `{"db_path":"/data/motebit.db","total_rows":3,"blocking_count":0,"blocking":[]}\n`,
        stderr:
          "Connecting to fdaa:0:1234:a7b:1::2... complete\n(node:312) [DEP0040] DeprecationWarning: The `punycode` module is deprecated. Please use a userland alternative instead.\n(Use `node --trace-deprecation ...` to show where the warning was created)\n",
      },
    ]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("attempt 1: blocking_count=0");
    expect(r.out).not.toContain("DEP0040");
    expect(r.summary).toContain("straddle drain: clear");
  });

  it("with no override inputs (a push), the drain runs", () => {
    const r = runDrain([{ stdout: census([]) }], {
      SKIP_STRADDLE_DRAIN: "",
      SKIP_STRADDLE_DRAIN_REASON: "",
    });
    expect(r.code).toBe(0);
    expect(r.calls).toBe(1);
  });
});
