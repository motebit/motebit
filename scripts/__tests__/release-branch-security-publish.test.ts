/**
 * security-publish from a maintenance release line (design: release-branch
 * security-publish rev 2.1, §1 ref check, §3 dist-tag + dry-run semantics,
 * §4 the other workflows' branch filters).
 *
 * The invariant: main behaves exactly as before; only a ref matching the one
 * anchored rule (`scripts/lib/release-ref.ts`) gains the release-line rules,
 * every other ref is refused, and a registry that does not answer publishes
 * nothing.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import type { PublishablePackage, RegistryAnswer } from "../lib/publish-freshness.js";
import {
  RELEASE_BRANCH_FILTER,
  RELEASE_REF_SOURCE,
  publishRef,
  releaseLine,
  type PublishRef,
} from "../lib/release-ref.js";
import {
  planSecurityPublish,
  publishSteps,
  releasePublishSteps,
  type PackedArtifact,
} from "../lib/security-publish.js";

const ROOT = join(__dirname, "..", "..");
const WF = join(ROOT, ".github", "workflows");

// ── The one rule ─────────────────────────────────────────────────────────────

const ACCEPTED = [
  "refs/heads/main",
  "refs/heads/release/motebit-2.3.x",
  "refs/heads/release/motebit-10.12.x",
];
const REFUSED = [
  "refs/heads/release/motebit-2.3.x/evil",
  "refs/heads/release/motebit-2.3",
  "refs/heads/release/other-2.3.x",
  "refs/heads/release/motebit-2.3.xjunk",
  "refs/heads/release/motebit-2.3.x-evil",
  "refs/heads/release/motebit-2.3.x\n",
  "refs/heads/release/motebit-2.3.x ",
  "refs/heads/release/motebit-2.x.x",
  "refs/heads/release/motebit-.3.x",
  "refs/heads/release/x",
  "refs/heads/xrelease/motebit-2.3.x",
  "refs/heads/release/motebit-2.3.x/refs/heads/main",
  "refs/tags/release/motebit-2.3.x",
  "refs/tags/motebit@2.3.0",
  "refs/pull/7/merge",
  "release/motebit-2.3.x",
  "refs/heads/main/x",
  "refs/heads/mainline",
  "",
];

describe("the release-line rule (scripts/lib/release-ref.ts)", () => {
  it("accepts main and an exact release line, with the line as the branch spells it", () => {
    expect(publishRef("refs/heads/main")).toEqual({ kind: "main" });
    expect(publishRef("refs/heads/release/motebit-2.3.x")).toEqual({
      kind: "release",
      branch: "release/motebit-2.3.x",
      line: { major: "2", minor: "3" },
    });
    expect(releaseLine("release/motebit-10.12.x")).toEqual({ major: "10", minor: "12" });
  });

  it("refuses every near miss: a suffix, a missing .x, another name, trailing junk, a tag, another ref", () => {
    for (const ref of REFUSED) expect(publishRef(ref), JSON.stringify(ref)).toBeNull();
    expect(publishRef(undefined)).toBeNull();
    expect(releaseLine("main")).toBeNull();
  });
});

// ── §1: the workflow's ref check, run as written ─────────────────────────────

interface Step {
  name?: string;
  run?: string;
  if?: string;
}
interface Job {
  if?: string;
  steps?: Step[];
}
const releaseDoc = parse(readFileSync(join(WF, "release.yml"), "utf8")) as {
  jobs: Record<string, Job>;
};
const securityJob = releaseDoc.jobs["security-publish"]!;
const refStep = securityJob.steps!.find(
  (s) => s.name === "The named commit is the dispatched branch's head",
)!;

function runRefCheck(ref: string): number {
  const dir = mkdtempSync(join(tmpdir(), "release-ref-check-"));
  const sha = "a".repeat(40);
  const r = spawnSync("bash", ["-e", "-c", refStep.run!], {
    env: {
      PATH: process.env.PATH,
      GITHUB_REF: ref,
      INPUT_SHA: sha,
      GITHUB_SHA: sha,
      RUNNER_TEMP: dir,
      GITHUB_ENV: join(dir, "env"),
    },
    encoding: "utf8",
  });
  return r.status ?? -1;
}

describe("release.yml security-publish: the ref check (rev 2.1 §1)", () => {
  it("is the job's first step, and its regex is the shared anchored rule", () => {
    expect(securityJob.steps![0]).toBe(refStep);
    expect(refStep.run).toContain(`RELEASE_REF='${RELEASE_REF_SOURCE}'`);
    expect(refStep.run).toMatch(/\[\[ "\$GITHUB_REF" =~ \$RELEASE_REF \]\]/);
  });

  it("run as written, it passes main and a release line and refuses every other ref", () => {
    for (const ref of ACCEPTED) expect(runRefCheck(ref), ref).toBe(0);
    for (const ref of REFUSED) expect(runRefCheck(ref), JSON.stringify(ref)).toBe(1);
  });

  it("still requires the authorized sha to be the dispatched head", () => {
    const r = spawnSync("bash", ["-e", "-c", refStep.run!], {
      env: {
        PATH: process.env.PATH,
        GITHUB_REF: "refs/heads/release/motebit-2.3.x",
        INPUT_SHA: "a".repeat(40),
        GITHUB_SHA: "b".repeat(40),
        RUNNER_TEMP: tmpdir(),
        GITHUB_ENV: join(mkdtempSync(join(tmpdir(), "release-ref-env-")), "env"),
      },
      encoding: "utf8",
    });
    expect(r.status).toBe(1);
  });
});

// ── §4: the other workflows admit exactly main and the release lines ──────────

describe("branch filters: main and the anchored release-line filter, nothing wider (rev 2.1 §4)", () => {
  const wf = (f: string) =>
    parse(readFileSync(join(WF, f), "utf8")) as {
      on: Record<string, { branches?: string[] }>;
      jobs: Record<string, { steps?: { name?: string; env?: Record<string, string> }[] }>;
    };

  it("ci.yml runs on push and pull_request to main and the release lines", () => {
    const ci = wf("ci.yml");
    expect(ci.on.push?.branches).toEqual(["main", RELEASE_BRANCH_FILTER]);
    expect(ci.on.pull_request?.branches).toEqual(["main", RELEASE_BRANCH_FILTER]);
  });

  it("autonomy-tier.yml judges PRs into main and into the release lines", () => {
    expect(wf("autonomy-tier.yml").on.pull_request_target?.branches).toEqual([
      "main",
      RELEASE_BRANCH_FILTER,
    ]);
  });

  it("the filter is the anchored rule in GitHub's glob: no token in it can match '/'", () => {
    expect(RELEASE_BRANCH_FILTER).not.toMatch(/\*|\?|!/);
  });

  it("sibling-audit and changeset diff against the PR's own base, never a hard-coded main", () => {
    const ci = wf("ci.yml");
    const envOf = (job: string, step: string) =>
      ci.jobs[job]!.steps!.find((s) => s.name === step)!.env!;
    const PR_BASE =
      "${{ github.event_name == 'merge_group' && github.event.merge_group.base_sha || format('origin/{0}', github.base_ref) }}";
    expect(envOf("sibling-audit", "Sibling boundary audit").DIFF_BASE).toBe(PR_BASE);
    expect(
      envOf("changeset", "Require a changeset when a published package's source changed")
        .CHANGESET_BASE_REF,
    ).toBe(PR_BASE);
    expect(readFileSync(join(WF, "ci.yml"), "utf8")).not.toMatch(/'origin\/main'/);
  });
});

// ── §3: the plan from a release line ─────────────────────────────────────────

function pkg(name: string, version: string, deps: Record<string, string> = {}): PublishablePackage {
  return { name, version, dir: `pkgs/${name}`, raw: { name, version, dependencies: deps } };
}
const answer = (latest: string, versions: string[] | null): RegistryAnswer => ({
  kind: "published",
  latest,
  versions,
  distTags: { latest },
});

const RELEASE: PublishRef = {
  kind: "release",
  branch: "release/motebit-2.3.x",
  line: { major: "2", minor: "3" },
};
const MAIN: PublishRef = { kind: "main" };

const sec = pkg("@motebit/state-export-client", "0.7.2");
const cliAt = (v: string) => pkg("motebit", v, { "@motebit/state-export-client": "workspace:^" });
const ws = (v = "2.3.1") => [cliAt(v), sec];
/** npm after the train shipped 3.0.0; the dependency's latest moved past the line's pin. */
function registry(
  over: Partial<Record<"motebit" | "@motebit/state-export-client", RegistryAnswer>> = {},
): Map<string, RegistryAnswer> {
  return new Map<string, RegistryAnswer>([
    ["motebit", over.motebit ?? answer("3.0.0", ["2.2.9", "2.3.0", "3.0.0"])],
    [
      "@motebit/state-export-client",
      over["@motebit/state-export-client"] ?? answer("0.8.0", ["0.7.1", "0.7.2", "0.8.0"]),
    ],
  ]);
}
const plan = (
  requested: string[],
  o: { v?: string; reg?: Map<string, RegistryAnswer>; rehearsal?: boolean; ref?: PublishRef } = {},
) =>
  planSecurityPublish(requested, ws(o.v), o.reg ?? registry(), {
    rehearsal: o.rehearsal,
    ref: o.ref ?? RELEASE,
  });
const refusalsOf = (p: ReturnType<typeof plan>): string[] => (p.ok ? [] : p.refusals);

describe("planSecurityPublish from a release line (rev 2.1 §1.3, §3)", () => {
  it("accepts the next version in the line, records the line's highest, and tags it legacy-2-3 under a newer latest", () => {
    expect(plan(["motebit"])).toEqual({
      ok: true,
      packages: [
        {
          name: "motebit",
          version: "2.3.1",
          dir: "pkgs/motebit",
          previous: "2.3.0",
          tag: "legacy-2-3",
        },
      ],
    });
  });

  it("tags latest when the version is above npm's latest", () => {
    const reg = registry({ motebit: answer("2.3.0", ["2.2.9", "2.3.0"]) });
    expect(plan(["motebit"], { reg })).toMatchObject({ ok: true, packages: [{ tag: "latest" }] });
  });

  it("refuses a version npm already has", () => {
    const reg = registry({ motebit: answer("3.0.0", ["2.3.0", "2.3.1", "3.0.0"]) });
    expect(refusalsOf(plan(["motebit"], { reg }))).toEqual([
      "motebit@2.3.1 is already on npm; a version is published once",
    ]);
  });

  it("refuses a version not above the highest npm has in its line", () => {
    const reg = registry({ motebit: answer("3.0.0", ["2.3.0", "2.3.2", "3.0.0"]) });
    expect(refusalsOf(plan(["motebit"], { reg }))[0]).toMatch(
      /motebit@2\.3\.1 is not above the highest version npm has in its line \(2\.3\.2\)/,
    );
  });

  it("refuses a version outside the branch's line, and a line npm has nothing in", () => {
    expect(refusalsOf(plan(["motebit"], { v: "2.2.10" }))[0]).toMatch(
      /motebit@2\.2\.10 is not in release\/motebit-2\.3\.x's line \(2\.3\.z\)/,
    );
    expect(refusalsOf(plan(["motebit"], { v: "3.0.1" }))[0]).toMatch(/not in .*'s line/);
    const reg = registry({ motebit: answer("3.0.0", ["2.2.9", "3.0.0"]) });
    expect(refusalsOf(plan(["motebit"], { reg })).join()).toMatch(/npm has no 2\.3\.z version/);
  });

  it("refuses any package list but exactly motebit", () => {
    for (const list of [
      [],
      ["motebit", "motebit"],
      ["@motebit/state-export-client", "motebit"],
      ["@motebit/crypto"],
      ["Motebit"],
    ])
      expect(refusalsOf(plan(list)).join(), JSON.stringify(list)).toMatch(
        /from release\/motebit-2\.3\.x the package list must be exactly `motebit`/,
      );
  });

  it("the dependency check is 'the pinned version is published', not 'is latest'", () => {
    // 0.7.2 is on npm but is not its latest (0.8.0): the line accepts it, main would not.
    expect(plan(["motebit"]).ok).toBe(true);
    const notPublished = registry({
      "@motebit/state-export-client": answer("0.8.0", ["0.7.1", "0.8.0"]),
    });
    expect(refusalsOf(plan(["motebit"], { reg: notPublished }))).toEqual([
      "motebit depends on @motebit/state-export-client@0.7.2, which npm has not got (not among its versions); a release line publishes only `motebit`",
    ]);
    const noList = registry({ "@motebit/state-export-client": answer("0.7.2", null) });
    expect(refusalsOf(plan(["motebit"], { reg: noList })).join()).toMatch(/lists no versions/);
    const down = registry({ "@motebit/state-export-client": { kind: "unreachable", detail: "x" } });
    expect(refusalsOf(plan(["motebit"], { reg: down })).join()).toMatch(
      /which npm has not got \(unreachable\)/,
    );
  });

  it("fails closed when the registry does not answer cleanly for motebit", () => {
    for (const a of [
      { kind: "unreachable", detail: "HTTP 503" } as RegistryAnswer,
      { kind: "absent" } as RegistryAnswer,
      answer("3.0.0", null),
    ])
      expect(plan(["motebit"], { reg: registry({ motebit: a }) }).ok, a.kind).toBe(false);
    expect(plan(["motebit"], { reg: new Map() }).ok).toBe(false);
  });

  it("a rehearsal accepts a version equal to the line's highest, even under a newer latest; every other refusal holds", () => {
    expect(plan(["motebit"], { v: "2.3.0", rehearsal: true })).toEqual({
      ok: true,
      packages: [
        {
          name: "motebit",
          version: "2.3.0",
          dir: "pkgs/motebit",
          previous: "2.3.0",
          tag: "legacy-2-3",
        },
      ],
    });
    // A real run at the same version is refused.
    expect(plan(["motebit"], { v: "2.3.0" }).ok).toBe(false);
    // Below the line's highest, outside the line, or the wrong list: refused in a rehearsal too.
    const reg = registry({ motebit: answer("3.0.0", ["2.3.0", "2.3.2", "3.0.0"]) });
    expect(plan(["motebit"], { v: "2.3.1", rehearsal: true, reg }).ok).toBe(false);
    expect(plan(["motebit"], { v: "2.2.9", rehearsal: true }).ok).toBe(false);
    expect(plan(["motebit", "@motebit/state-export-client"], { rehearsal: true }).ok).toBe(false);
  });
});

describe("planSecurityPublish from main is unchanged (rev 2.1 F3)", () => {
  it("still compares with latest: a version below latest is refused, and no tag is set (npm's default, latest)", () => {
    const reg = registry({
      motebit: answer("3.0.0", ["2.3.0", "3.0.0"]),
      "@motebit/state-export-client": answer("0.7.2", ["0.7.2"]),
    });
    expect(refusalsOf(plan(["motebit"], { ref: MAIN, reg }))[0]).toMatch(
      /not ahead of the registry \(latest 3\.0\.0\)/,
    );
    const ahead = registry({
      motebit: answer("2.3.0", ["2.3.0"]),
      "@motebit/state-export-client": answer("0.7.2", ["0.7.2"]),
    });
    expect(plan(["motebit"], { ref: MAIN, reg: ahead })).toEqual({
      ok: true,
      packages: [{ name: "motebit", version: "2.3.1", dir: "pkgs/motebit", previous: "2.3.0" }],
    });
  });

  it("still requires an unlisted dependency to be npm's latest, and needs no versions list", () => {
    const reg = registry({ motebit: answer("2.3.0", null) });
    expect(refusalsOf(plan(["motebit"], { ref: MAIN, reg }))[0]).toMatch(
      /is not listed and is not the registry's latest \(0\.8\.0\)/,
    );
  });

  it("is the default when no ref is given", () => {
    const reg = registry({
      motebit: answer("2.3.0", null),
      "@motebit/state-export-client": answer("0.7.2", null),
    });
    expect(planSecurityPublish(["motebit"], ws(), reg)).toEqual(
      planSecurityPublish(["motebit"], ws(), reg, { ref: MAIN }),
    );
    expect(planSecurityPublish(["motebit"], ws(), reg).ok).toBe(true);
  });
});

// ── §3: the publish step from a release line ─────────────────────────────────

const art = (version: string, previous = "2.3.0"): PackedArtifact => ({
  name: "motebit",
  version,
  previous,
  tarball: "/out/motebit.tgz",
  integrity: "sha512-x",
});
const line = { major: "2", minor: "3" };
const BASE = ["publish", "/out/motebit.tgz", "--provenance", "--access", "public"];

describe("releasePublishSteps: the tag recomputed immediately before publishing (rev 2.1 §3)", () => {
  it("a new version publishes with --tag legacy-2-3 under a newer latest, --tag latest above it", () => {
    expect(releasePublishSteps([art("2.3.1")], false, line, registry())).toEqual({
      ok: true,
      steps: [
        {
          kind: "publish",
          name: "motebit",
          version: "2.3.1",
          tag: "legacy-2-3",
          args: [...BASE, "--tag", "legacy-2-3"],
        },
      ],
    });
    const before = registry({ motebit: answer("2.3.0", ["2.3.0"]) });
    expect(releasePublishSteps([art("2.3.1")], false, line, before)).toMatchObject({
      ok: true,
      steps: [{ args: [...BASE, "--tag", "latest"], tag: "latest" }],
    });
  });

  it("the tag comes from the registry now, never from the plan: 3.0.0 shipped while the run waited", () => {
    // The plan saw latest 2.3.0 (tag latest); by publish time the train shipped 3.0.0.
    const planned = plan(["motebit"], { reg: registry({ motebit: answer("2.3.0", ["2.3.0"]) }) });
    expect(planned).toMatchObject({ ok: true, packages: [{ tag: "latest" }] });
    expect(releasePublishSteps([art("2.3.1")], false, line, registry())).toMatchObject({
      ok: true,
      steps: [{ tag: "legacy-2-3" }],
    });
  });

  it("a dry run skips any version npm has (by membership, not by latest) and dry-runs a new one with its tag", () => {
    expect(releasePublishSteps([art("2.3.0")], true, line, registry())).toMatchObject({
      ok: true,
      steps: [{ kind: "skip", name: "motebit", version: "2.3.0", tag: "legacy-2-3" }],
    });
    // Main's rule would not have skipped it (2.3.0 is not npm's latest).
    expect(publishSteps([art("2.3.0", "3.0.0")], true)[0]!.kind).toBe("publish");
    expect(releasePublishSteps([art("2.3.1")], true, line, registry())).toEqual({
      ok: true,
      steps: [
        {
          kind: "publish",
          name: "motebit",
          version: "2.3.1",
          tag: "legacy-2-3",
          args: [...BASE, "--tag", "legacy-2-3", "--dry-run"],
        },
      ],
    });
  });

  it("a real run refuses a version npm already has, and one no longer above the line", () => {
    expect(releasePublishSteps([art("2.3.0")], false, line, registry()).ok).toBe(false);
    const moved = registry({ motebit: answer("3.0.0", ["2.3.0", "2.3.2", "3.0.0"]) });
    for (const dry of [false, true])
      expect(releasePublishSteps([art("2.3.1")], dry, line, moved)).toEqual({
        ok: false,
        refusals: ["motebit@2.3.1 is not above the highest version npm has in its line (2.3.2)"],
      });
  });

  it("the registry does not answer: nothing publishes (fail closed), real run or dry run", () => {
    for (const a of [
      { kind: "unreachable", detail: "HTTP 503" } as RegistryAnswer,
      { kind: "absent" } as RegistryAnswer,
      answer("3.0.0", null),
    ])
      for (const dry of [false, true]) {
        const r = releasePublishSteps([art("2.3.1")], dry, line, registry({ motebit: a }));
        expect(r.ok, `${a.kind} dry=${dry}`).toBe(false);
      }
    expect(releasePublishSteps([art("2.3.1")], false, line, new Map()).ok).toBe(false);
  });

  it("main's publish steps are unchanged: no --tag, skip only at the plan's previous", () => {
    expect(publishSteps([art("2.3.1")], false)).toEqual([
      { kind: "publish", name: "motebit", version: "2.3.1", args: BASE },
    ]);
  });
});

// ── The CLI: the recompute runs in the publish step, before npm ──────────────

describe("security-publish.ts from a release line, end to end (stubbed registry and npm)", () => {
  function run(
    mode: "plan" | "publish",
    o: { ref: string; status: number; dryRun: boolean; doc?: unknown },
  ): { status: number | null; stderr: string; stdout: string; npm: string | null } {
    const dir = mkdtempSync(join(tmpdir(), "release-publish-"));
    const out = join(dir, "out");
    mkdirSync(out);
    writeFileSync(join(out, "artifacts.json"), JSON.stringify([art("2.3.1")]));
    const stub = join(dir, "fetch-stub.mjs");
    const doc = o.doc ?? {
      "dist-tags": { latest: "3.0.0" },
      versions: { "2.3.0": {}, "3.0.0": {} },
    };
    writeFileSync(
      stub,
      `globalThis.fetch = async () => new Response(${JSON.stringify(JSON.stringify(doc))}, { status: ${o.status} });\n`,
    );
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const npmLog = join(dir, "npm.log");
    writeFileSync(join(bin, "npm"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${npmLog}'\n`);
    chmodSync(join(bin, "npm"), 0o755);
    const r = spawnSync(
      join(ROOT, "node_modules/.bin/tsx"),
      ["--import", stub, join(ROOT, "scripts/security-publish.ts"), mode, out],
      {
        cwd: ROOT,
        encoding: "utf-8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          GITHUB_REF: o.ref,
          DRY_RUN: o.dryRun ? "true" : "false",
          PACKAGES: "motebit",
        },
      },
    );
    return {
      status: r.status,
      stderr: r.stderr,
      stdout: r.stdout,
      npm: existsSync(npmLog) ? readFileSync(npmLog, "utf8") : null,
    };
  }

  it("publish recomputes the tag from the registry and runs npm publish --dry-run --tag legacy-2-3", () => {
    const r = run("publish", {
      ref: "refs/heads/release/motebit-2.3.x",
      status: 200,
      dryRun: true,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.npm).toMatch(
      /^publish \S+motebit\.tgz --provenance --access public --tag legacy-2-3 --dry-run\n$/,
    );
  });

  it("publish with a silent registry exits 1 and never runs npm", () => {
    for (const dryRun of [false, true]) {
      const r = run("publish", { ref: "refs/heads/release/motebit-2.3.x", status: 503, dryRun });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("nothing was published");
      expect(r.npm).toBeNull();
    }
  });

  it("plan and publish refuse a ref that is neither main nor a release line, before asking anything", () => {
    for (const mode of ["plan", "publish"] as const)
      for (const ref of ["refs/heads/release/motebit-2.3.x/evil", "refs/tags/motebit@2.3.0", ""]) {
        const r = run(mode, { ref, status: 200, dryRun: true });
        expect(r.status, `${mode} ${ref}`).toBe(1);
        expect(r.stderr).toMatch(/is neither refs\/heads\/main nor a release line/);
        expect(r.npm).toBeNull();
      }
  });
});
