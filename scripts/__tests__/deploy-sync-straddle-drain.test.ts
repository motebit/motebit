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
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  exit?: number;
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
  replies.forEach((r, i) => {
    writeFileSync(join(dir, `out.${i + 1}`), r.stdout ?? "");
    writeFileSync(join(dir, `exit.${i + 1}`), String(r.exit ?? 0));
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
      'cat "$d/out.$i"',
      'exit "$(cat "$d/exit.$i")"',
      "",
    ].join("\n"),
  );
  chmodSync(fake, 0o755);
  const summary = join(dir, "summary.md");
  writeFileSync(summary, "");
  const res = spawnSync("bash", [SCRIPT], {
    encoding: "utf-8",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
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
  return {
    code: res.status,
    out: `${res.stdout}${res.stderr}`,
    calls: Number(read("count") || "0"),
    argv: read("argv"),
    summary: read("summary.md"),
  };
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

  it("with no override inputs (a push), the drain runs", () => {
    const r = runDrain([{ stdout: census([]) }], {
      SKIP_STRADDLE_DRAIN: "",
      SKIP_STRADDLE_DRAIN_REASON: "",
    });
    expect(r.code).toBe(0);
    expect(r.calls).toBe(1);
  });
});
