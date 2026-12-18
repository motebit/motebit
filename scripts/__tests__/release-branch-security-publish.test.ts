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
  checkTagReadback,
  planSecurityPublish,
  provenanceProblems,
  publishSteps,
  releasePublishSteps,
  type PackedArtifact,
} from "../lib/security-publish.js";

const ROOT = join(__dirname, "..", "..");
const WF = join(ROOT, ".github", "workflows");
const SHA = "a".repeat(40);
const WF_PATH = ".github/workflows/release.yml";
const SLSA = "https://slsa.dev/provenance/v1";

/** An npm attestations document around one DSSE payload (base64 text). */
function attestationsRaw(payload: string): unknown {
  return {
    attestations: [
      { predicateType: "https://github.com/npm/attestation/tree/main/specs/publish/v0.1" },
      {
        predicateType: SLSA,
        bundle: { dsseEnvelope: { payload, payloadType: "application/vnd.in-toto+json" } },
      },
    ],
  };
}
/** A SLSA v1 in-toto statement as GitHub Actions trusted publishing shapes it. */
function slsa(o: { ref: string; path?: string; commit?: string }): unknown {
  return {
    _type: "https://in-toto.io/Statement/v1",
    predicateType: SLSA,
    predicate: {
      buildDefinition: {
        buildType: "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1",
        externalParameters: {
          workflow: {
            ref: o.ref,
            repository: "https://github.com/motebit/motebit",
            path: o.path ?? WF_PATH,
          },
        },
        resolvedDependencies: [
          {
            uri: `git+https://github.com/motebit/motebit@${o.ref}`,
            digest: { gitCommit: o.commit ?? SHA },
          },
        ],
      },
    },
  };
}
function attestations(statement: unknown): unknown {
  return attestationsRaw(Buffer.from(JSON.stringify(statement)).toString("base64"));
}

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
    expect(refusalsOf(plan(["motebit"], { reg })).join()).toMatch(
      /npm has no released 2\.3\.z version/,
    );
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

// ── Cold review C1: a malformed registry key never decides a publish ─────────

describe("a release line reads only strict SemVer from the registry (cold review C1)", () => {
  // The exploit: "2.3.junk" compares as NaN; were it the line's top, 2.3.1 would
  // publish below 2.3.5. Any malformed key refuses the whole answer.
  const withKeys = (keys: string[], latest = "3.0.0") =>
    registry({ motebit: answer(latest, keys) });
  const BAD = "2.3.junk";
  const cases: [string, string[]][] = [
    ["first", [BAD, "2.3.0", "2.3.5", "3.0.0"]],
    ["middle", ["2.3.0", BAD, "2.3.5", "3.0.0"]],
    ["last", ["2.3.0", "2.3.5", "3.0.0", BAD]],
  ];

  it("a malformed version key first, in the middle or last refuses the plan and the publish step", () => {
    for (const [where, keys] of cases) {
      expect(refusalsOf(plan(["motebit"], { reg: withKeys(keys) })).join(), where).toMatch(
        /version key\(s\) "2\.3\.junk" not strict SemVer/,
      );
      for (const dry of [false, true])
        expect(releasePublishSteps([art("2.3.1")], dry, line, withKeys(keys)).ok, where).toBe(
          false,
        );
    }
    for (const bad of ["02.3.0", "2.3", "2.3.0.1", "v2.3.0", "2.3.0-", "2.3.0-01", ""])
      expect(plan(["motebit"], { reg: withKeys(["2.3.0", bad]) }).ok, bad).toBe(false);
  });

  it("a malformed dist-tags.latest refuses", () => {
    for (const latest of ["3.x", "latest", "3.0", "NaN"]) {
      const reg = withKeys(["2.3.0", "3.0.0"], latest);
      expect(refusalsOf(plan(["motebit"], { reg })).join(), latest).toMatch(
        /dist-tags\.latest .* is not strict SemVer/,
      );
      expect(releasePublishSteps([art("2.3.1")], false, line, reg).ok, latest).toBe(false);
    }
  });

  it("control: the same documents without the malformed key: 2.3.1 is refused below 2.3.5, 2.3.6 is accepted", () => {
    const reg = withKeys(["2.3.0", "2.3.5", "3.0.0", "3.1.0-rc.1", "2.3.5+build.7"]);
    expect(refusalsOf(plan(["motebit"], { reg })).join()).toMatch(
      /not above the highest version npm has in its line \(2\.3\.5/,
    );
    expect(plan(["motebit"], { reg, v: "2.3.6" }).ok).toBe(true);
    expect(releasePublishSteps([art("2.3.1")], false, line, reg).ok).toBe(false);
    expect(releasePublishSteps([art("2.3.6")], false, line, reg).ok).toBe(true);
  });
});

describe("the tag never trusts a lagging dist-tags.latest (cold review P1(a))", () => {
  it("latest only above the highest NON-pre-release npm has in any line, and above dist-tags.latest", () => {
    // A cached document whose latest still says 2.3.0 although 3.0.0 is listed.
    const lagging = registry({ motebit: answer("2.3.0", ["2.3.0", "3.0.0"]) });
    expect(releasePublishSteps([art("2.3.1")], false, line, lagging)).toMatchObject({
      ok: true,
      steps: [{ tag: "legacy-2-3" }],
    });
    expect(plan(["motebit"], { reg: lagging })).toMatchObject({
      ok: true,
      packages: [{ tag: "legacy-2-3" }],
    });
    // A pre-release of the next major does not take latest away from the line.
    const rc = registry({ motebit: answer("2.3.0", ["2.3.0", "3.0.0-rc.1"]) });
    expect(releasePublishSteps([art("2.3.1")], false, line, rc)).toMatchObject({
      ok: true,
      steps: [{ tag: "latest" }],
    });
  });
});

describe("a line of only pre-releases is not a published line (cold review item 3)", () => {
  it("refuses a line whose only versions are pre-releases, in the plan and the publish step", () => {
    const reg = registry({ motebit: answer("3.0.0", ["2.3.0-rc.1", "2.3.0-rc.2", "3.0.0"]) });
    expect(refusalsOf(plan(["motebit"], { reg, v: "2.3.0" })).join()).toMatch(
      /npm has no released 2\.3\.z version \(pre-releases do not count\)/,
    );
    expect(plan(["motebit"], { reg, v: "2.3.0", rehearsal: true }).ok).toBe(false);
    for (const dry of [false, true])
      expect(releasePublishSteps([art("2.3.0")], dry, line, reg).ok).toBe(false);
    // Control: one released version in the line makes it patchable.
    const released = registry({
      motebit: answer("3.0.0", ["2.3.0-rc.1", "2.3.0", "3.0.0"]),
    });
    expect(plan(["motebit"], { reg: released }).ok).toBe(true);
  });
});

describe("checkTagReadback (cold review P1(c))", () => {
  it("never ok on a read-back the publish step would refuse: no versions, ours missing, or a key outside strict SemVer (delta review)", () => {
    for (const tag of ["latest", "legacy-2-3"]) {
      const tags = { latest: tag === "latest" ? "2.3.1" : "3.0.0", "legacy-2-3": "2.3.1" };
      for (const versions of [
        null,
        [],
        ["2.3.0"],
        ["2.3.1", "v3.0.0"],
        ["2.3.1", "3.0.0.1"],
        ["2.3.1", "2.3"],
        ["2.3.1", "03.0.0"],
      ])
        expect(
          checkTagReadback("2.3.1", tag, tags, versions).state,
          `${tag} ${JSON.stringify(versions)}`,
        ).toBe("pending");
      // Control: the same tags over a clean list that includes ours.
      expect(checkTagReadback("2.3.1", tag, tags, ["2.3.0", "2.3.1"]).state, tag).toBe("ok");
    }
  });

  it("latest: wrong at once for a released version above ours in the same major, ordered numerically (delta review)", () => {
    expect(checkTagReadback("2.3.1", "latest", { latest: "2.3.1" }, ["2.3.1", "2.4.0"]).state).toBe(
      "wrong",
    );
    expect(
      checkTagReadback("2.9.6", "latest", { latest: "2.9.6" }, ["2.9.6", "2.10.0"]).state,
    ).toBe("wrong");
    // Control: only lower versions (2.9.6 is below 2.10.1 numerically, not as text).
    expect(
      checkTagReadback("2.10.1", "latest", { latest: "2.10.1" }, ["2.9.6", "2.10.0", "2.10.1"]),
    ).toEqual({ state: "ok" });
  });

  const V = ["2.3.0", "2.3.1", "3.0.0"];
  const LINE_ONLY = ["2.2.9", "2.3.0", "2.3.1", "3.0.0-rc.1"];
  it("legacy: ok when the tag is ours and latest is not; wrong at once when latest moved to us; pending otherwise", () => {
    expect(
      checkTagReadback("2.3.1", "legacy-2-3", { latest: "3.0.0", "legacy-2-3": "2.3.1" }, V),
    ).toEqual({ state: "ok" });
    expect(
      checkTagReadback("2.3.1", "legacy-2-3", { latest: "2.3.1", "legacy-2-3": "2.3.1" }, V).state,
    ).toBe("wrong");
    expect(checkTagReadback("2.3.1", "legacy-2-3", { latest: "3.0.0" }, V).state).toBe("pending");
  });

  it("latest: ok only when latest is ours, pending (then a failure) when it never becomes ours", () => {
    expect(checkTagReadback("2.3.1", "latest", { latest: "2.3.1" }, LINE_ONLY)).toEqual({
      state: "ok",
    });
    expect(checkTagReadback("2.3.1", "latest", { latest: "2.3.0" }, LINE_ONLY).state).toBe(
      "pending",
    );
    expect(checkTagReadback("2.3.1", "latest", {}, LINE_ONLY).state).toBe("pending");
    expect(checkTagReadback("2.3.1", "latest", { latest: "2.3.1" }, null).state).toBe("pending");
  });

  it("latest: wrong at once when npm has a released version above ours, even if npm did what the step asked (round-2 C-1)", () => {
    // The probe: npm moved latest to 2.3.1 as asked, but 3.0.0 is published.
    expect(checkTagReadback("2.3.1", "latest", { latest: "2.3.1", next: "3.0.0" }, V)).toEqual({
      state: "wrong",
      reason: "published under latest, but npm has the released 3.0.0 above 2.3.1",
    });
    // Build metadata does not make a pre-release (SemVer §10; cleanAnswer accepts it too).
    expect(checkTagReadback("2.3.1", "latest", { latest: "2.3.1" }, ["2.3.1", "3.0.0+b"])).toEqual({
      state: "wrong",
      reason: "published under latest, but npm has the released 3.0.0+b above 2.3.1",
    });
    // A pre-release above ours is not a release: still ok.
    expect(checkTagReadback("2.3.1", "latest", { latest: "2.3.1" }, LINE_ONLY).state).toBe("ok");
  });
});

describe("provenanceProblems (design rev 2.1 §8, L1)", () => {
  const want = { ref: "refs/heads/release/motebit-2.3.x", path: WF_PATH, commit: SHA };

  it("passes when the SLSA statement names the ref, the workflow file and the commit", () => {
    expect(provenanceProblems(attestations(slsa({ ref: want.ref })), want)).toEqual([]);
  });

  it("fails on each mismatched field", () => {
    expect(provenanceProblems(attestations(slsa({ ref: "refs/heads/main" })), want).join()).toMatch(
      /workflow\.ref is "refs\/heads\/main"/,
    );
    expect(
      provenanceProblems(attestations(slsa({ ref: want.ref, path: "x.yml" })), want).join(),
    ).toMatch(/workflow\.path is "x\.yml"/);
    expect(
      provenanceProblems(
        attestations(slsa({ ref: want.ref, commit: "c".repeat(40) })),
        want,
      ).join(),
    ).toMatch(/gitCommit is "c+"/);
  });

  it("fails closed on a missing field, an unreadable payload, or not exactly one SLSA attestation", () => {
    const stmt = (s: unknown) => attestationsRaw(Buffer.from(JSON.stringify(s)).toString("base64"));
    expect(provenanceProblems(stmt({ predicateType: SLSA }), want).length).toBe(3);
    expect(provenanceProblems(attestationsRaw("%%%not base64 json"), want)).toEqual([
      "the SLSA attestation's payload is not base64 JSON",
    ]);
    expect(provenanceProblems({ attestations: [] }, want).join()).toMatch(/found 0/);
    const one = attestations(slsa({ ref: want.ref })) as { attestations: unknown[] };
    expect(
      provenanceProblems({ attestations: [...one.attestations, ...one.attestations] }, want).join(),
    ).toMatch(/found 2/);
    expect(provenanceProblems(null, want)).not.toEqual([]);
    expect(provenanceProblems({}, want)).not.toEqual([]);
  });
});

// ── The CLI: the recompute runs in the publish step, before npm ──────────────

describe("security-publish.ts from a release line, end to end (stubbed registry and npm)", () => {
  function run(
    mode: "plan" | "publish" | "verify",
    o: {
      ref: string;
      status: number;
      dryRun: boolean;
      doc?: unknown;
      /** The attestations body: an object (served as JSON) or raw text. */
      attestations?: unknown;
      /** Attestation reads that fail first (alternating 503 and a thrown network error). */
      attestationFailures?: number;
      tags?: { name: string; version: string; tag: string }[];
      inputSha?: string;
    },
  ): {
    status: number | null;
    stderr: string;
    stdout: string;
    npm: string | null;
    requests: { url: string; headers: Record<string, string> }[];
  } {
    const dir = mkdtempSync(join(tmpdir(), "release-publish-"));
    const out = join(dir, "out");
    mkdirSync(out);
    writeFileSync(join(out, "artifacts.json"), JSON.stringify([art("2.3.1")]));
    if (o.tags) writeFileSync(join(out, "tags.json"), JSON.stringify(o.tags));
    const stub = join(dir, "fetch-stub.mjs");
    const reqLog = join(dir, "requests.jsonl");
    const doc = o.doc ?? {
      "dist-tags": { latest: "3.0.0" },
      versions: { "2.3.0": {}, "3.0.0": {} },
    };
    writeFileSync(
      stub,
      [
        `import { appendFileSync } from "node:fs";`,
        `let attestationCalls = 0;`,
        `globalThis.fetch = async (url, init = {}) => {`,
        `  appendFileSync(${JSON.stringify(reqLog)}, JSON.stringify({ url: String(url), headers: init.headers ?? {} }) + "\\n");`,
        `  if (String(url).includes("/-/npm/v1/attestations/")) {`,
        `    attestationCalls++;`,
        `    if (attestationCalls <= ${o.attestationFailures ?? 0}) {`,
        `      if (attestationCalls % 2 === 0) throw new Error("socket hang up");`,
        `      return new Response("upstream", { status: 503 });`,
        `    }`,
        `    return new Response(${JSON.stringify(typeof o.attestations === "string" ? o.attestations : JSON.stringify(o.attestations ?? {}))}, { status: 200 });`,
        `  }`,
        `  return new Response(${JSON.stringify(JSON.stringify(doc))}, { status: ${o.status} });`,
        `};`,
        "",
      ].join("\n"),
    );
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const npmLog = join(dir, "npm.log");
    const distFile = join(dir, "dist.json");
    writeFileSync(
      distFile,
      JSON.stringify({
        integrity: "sha512-x",
        attestations: {
          url: "https://registry.npmjs.org/-/npm/v1/attestations/motebit@2.3.1",
          provenance: { predicateType: "https://slsa.dev/provenance/v1" },
        },
      }),
    );
    writeFileSync(
      join(bin, "npm"),
      `#!/bin/sh\nprintf '%s\\n' "$*" >> '${npmLog}'\nif [ "$1" = view ]; then cat '${distFile}'; fi\n`,
    );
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
          INPUT_SHA: o.inputSha ?? SHA,
          SECURITY_PUBLISH_POLL_MS: "1",
        },
      },
    );
    return {
      status: r.status,
      stderr: r.stderr,
      stdout: r.stdout,
      npm: existsSync(npmLog) ? readFileSync(npmLog, "utf8") : null,
      requests: existsSync(reqLog)
        ? readFileSync(reqLog, "utf8")
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l) as { url: string; headers: Record<string, string> })
        : [],
    };
  }

  const RELEASE_REF = "refs/heads/release/motebit-2.3.x";

  it("the publish step's recompute bypasses caches: the full document, no-cache, a URL no cache has seen", () => {
    const a = run("publish", { ref: RELEASE_REF, status: 200, dryRun: true });
    const b = run("publish", { ref: RELEASE_REF, status: 200, dryRun: true });
    expect(a.status, a.stderr).toBe(0);
    expect(a.requests).toHaveLength(1);
    const [req] = a.requests;
    expect(req!.url).toMatch(/^https:\/\/registry\.npmjs\.org\/motebit\?motebit-fresh=\S+$/);
    expect(req!.headers).toEqual({
      accept: "application/json",
      "cache-control": "no-cache",
      pragma: "no-cache",
    });
    expect(b.requests[0]!.url).not.toBe(req!.url);
  });

  it("the tag from a cached document whose latest lags a just-published 3.0.0 is still legacy-2-3", () => {
    const stale = { "dist-tags": { latest: "2.3.0" }, versions: { "2.3.0": {}, "3.0.0": {} } };
    const r = run("publish", { ref: RELEASE_REF, status: 200, dryRun: true, doc: stale });
    expect(r.status, r.stderr).toBe(0);
    expect(r.npm).toMatch(/--tag legacy-2-3 --dry-run\n$/);
  });

  const LEGACY = [{ name: "motebit", version: "2.3.1", tag: "legacy-2-3" }];
  const LATEST = [{ name: "motebit", version: "2.3.1", tag: "latest" }];
  const tagsDoc = (distTags: Record<string, string>) => ({
    "dist-tags": distTags,
    versions: { "2.3.0": {}, "2.3.1": {}, "3.0.0": {} },
  });
  const good = (ref = RELEASE_REF) => attestations(slsa({ ref }));

  it("verify reads the dist-tags back: the legacy tag holds and latest did not move → passes", () => {
    const r = run("verify", {
      ref: RELEASE_REF,
      status: 200,
      dryRun: false,
      tags: LEGACY,
      doc: tagsDoc({ latest: "3.0.0", "legacy-2-3": "2.3.1" }),
      attestations: good(),
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("motebit@2.3.1 is dist-tag legacy-2-3 on npm, as chosen");
  });

  it("verify fails loudly when latest moved to the version it published under legacy-2-3", () => {
    const r = run("verify", {
      ref: RELEASE_REF,
      status: 200,
      dryRun: false,
      tags: LEGACY,
      doc: tagsDoc({ latest: "2.3.1", "legacy-2-3": "2.3.1" }),
      attestations: good(),
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("published under legacy-2-3, but dist-tags.latest moved to 2.3.1");
    // At once, on the first read: wrong is never pending.
    expect(r.stderr).not.toMatch(/after 100 reads/);
    expect(r.requests.filter((q) => q.url.includes("motebit-fresh="))).toHaveLength(1);
  });

  it("verify fails when the version published under latest never becomes latest (vice versa)", () => {
    const r = run("verify", {
      ref: RELEASE_REF,
      status: 200,
      dryRun: false,
      tags: LATEST,
      // No release above 2.3.1 (the line is still the newest): only latest never arrives.
      doc: { "dist-tags": { latest: "2.3.0" }, versions: { "2.3.0": {}, "2.3.1": {} } },
      attestations: good(),
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/dist-tags\.latest is "2\.3\.0", not 2\.3\.1 after 100 reads/);
  });

  it("verify fails at once when a latest publish sits below a released version npm has (round-2 C-1)", () => {
    const r = run("verify", {
      ref: RELEASE_REF,
      status: 200,
      dryRun: false,
      tags: LATEST,
      doc: tagsDoc({ latest: "2.3.1", next: "3.0.0" }),
      attestations: good(),
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      "published under latest, but npm has the released 3.0.0 above 2.3.1",
    );
    expect(r.requests.filter((q) => q.url.includes("motebit-fresh="))).toHaveLength(1);
  });

  it("verify fails closed on provenance that does not name this ref, workflow file and commit; passes when it does, on main too", () => {
    for (const [what, attest, ref] of [
      ["ref", attestations(slsa({ ref: "refs/heads/main" })), RELEASE_REF],
      [
        "path",
        attestations(slsa({ ref: RELEASE_REF, path: ".github/workflows/other.yml" })),
        RELEASE_REF,
      ],
      ["commit", attestations(slsa({ ref: RELEASE_REF, commit: "b".repeat(40) })), RELEASE_REF],
      ["none", { attestations: [] }, RELEASE_REF],
      ["main ref", attestations(slsa({ ref: RELEASE_REF })), "refs/heads/main"],
    ] as const) {
      const r = run("verify", {
        ref,
        status: 200,
        dryRun: false,
        tags: LEGACY,
        doc: tagsDoc({ latest: "3.0.0", "legacy-2-3": "2.3.1" }),
        attestations: attest,
      });
      expect(r.status, what).toBe(1);
      expect(r.stderr, what).toMatch(/provenance: /);
      expect(r.npm ?? "", what).not.toMatch(/audit signatures/);
    }
    const main = run("verify", {
      ref: "refs/heads/main",
      status: 200,
      dryRun: false,
      attestations: attestations(slsa({ ref: "refs/heads/main" })),
    });
    expect(main.status, main.stderr).toBe(0);
    expect(main.npm).toMatch(/audit signatures/);
  });

  // Round-2 P-1: the attestation can lag the publish; main's verify must not go red on a blip.
  const MAIN = "refs/heads/main";
  const attestationReads = (r: { requests: { url: string }[] }) =>
    r.requests.filter((q) => q.url.includes("/-/npm/v1/attestations/")).length;

  it("verify polls the attestations: transient 5xx / network failures, then the right claims → passes", () => {
    const r = run("verify", {
      ref: MAIN,
      status: 200,
      dryRun: false,
      attestations: attestations(slsa({ ref: MAIN })),
      attestationFailures: 5,
    });
    expect(r.status, r.stderr).toBe(0);
    expect(attestationReads(r)).toBe(6);
    expect(r.npm).toMatch(/audit signatures/);
  });

  it("verify fails closed when the attestations never answer, only after the bound", () => {
    const r = run("verify", {
      ref: MAIN,
      status: 200,
      dryRun: false,
      attestations: attestations(slsa({ ref: MAIN })),
      attestationFailures: 1000,
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/attestations unreadable after 100 reads/);
    expect(attestationReads(r)).toBe(100);
    expect(r.npm ?? "").not.toMatch(/audit signatures/);
  });

  it("verify fails at once on mismatched claims or a body that is not JSON (no retry)", () => {
    for (const [what, body] of [
      ["mismatch", attestations(slsa({ ref: RELEASE_REF }))],
      ["garbage", "<html>not json</html>"],
    ] as const) {
      const r = run("verify", { ref: MAIN, status: 200, dryRun: false, attestations: body });
      expect(r.status, what).toBe(1);
      expect(r.stderr, what).toMatch(/provenance: /);
      expect(attestationReads(r), what).toBe(1);
    }
  });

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
