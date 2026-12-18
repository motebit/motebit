/**
 * Tamper checks for security-publish from a maintenance release line (design:
 * release-branch security-publish rev 2.1 §1, §3, §4).
 *
 * Sites: the one anchored rule (scripts/lib/release-ref.ts); release.yml's ref
 * check, its re-read of the dispatched branch, and the main-only train; the
 * release-line plan (package, line, published, highest-in-line, dependency,
 * rehearsal) and the dist-tag + recompute-before-publish (scripts/lib/
 * security-publish.ts, scripts/security-publish.ts); ci.yml's branch filters
 * and PR diff bases; autonomy-tier.yml's filter and the verdict's ancestry
 * base (scripts/autonomy-tier-verdict.ts); check-prepush-subset's push pin.
 *
 * Each entry reverts one guard and must turn the named test red.
 *
 *   node scripts/tampers/release-branch-security-publish.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const T_RELEASE = "scripts/__tests__/release-branch-security-publish.test.ts";
const T_SECURITY = "scripts/__tests__/security-publish.test.ts";
const T_TIER = "scripts/__tests__/autonomy-tier-workflow.test.ts";
const T_PREPUSH = "scripts/__tests__/check-prepush-subset.test.ts";

const REF = "scripts/lib/release-ref.ts";
const LIB = "scripts/lib/security-publish.ts";
const CLI = "scripts/security-publish.ts";
const VERDICT = "scripts/autonomy-tier-verdict.ts";
const GATE = "scripts/check-prepush-subset.ts";
const RELEASE_YML = ".github/workflows/release.yml";
const CI_YML = ".github/workflows/ci.yml";
const TIER_YML = ".github/workflows/autonomy-tier.yml";

const PLAN = "planSecurityPublish from a release line (rev 2.1 §1.3, §3)";
const STEPS = "releasePublishSteps: the tag recomputed immediately before publishing (rev 2.1 §3)";
const E2E_CLI = "security-publish.ts from a release line, end to end (stubbed registry and npm)";
const FILTERS =
  "branch filters: main and the anchored release-line filter, nothing wider (rev 2.1 §4)";
const REF_CHECK = "release.yml security-publish: the ref check (rev 2.1 §1)";
const ANCESTRY =
  "ancestryBase: a PR event's policy descends from its own base, which must be main or a release line";
const TIER_E2E = "the contract script end to end: a PR into a release line";
const PR_BASE = "format('origin/{0}', github.base_ref) }}";

const TAMPERS: TamperEntry[] = [
  // ── The one rule ──
  {
    name: "release-ref: the rule is not anchored at the end (release/motebit-2.3.x/evil passes)",
    edits: [
      {
        file: REF,
        from: "/^release\\/motebit-([0-9]+)\\.([0-9]+)\\.x$/;",
        to: "/^release\\/motebit-([0-9]+)\\.([0-9]+)\\.x/;",
      },
    ],
    test: T_RELEASE,
    red: "the release-line rule (scripts/lib/release-ref.ts) refuses every near miss: a suffix, a missing .x, another name, trailing junk, a tag, another ref",
  },
  // ── §1: release.yml ──
  {
    name: "release.yml: the ref check's regex is not anchored at the end",
    edits: [
      {
        file: RELEASE_YML,
        from: "RELEASE_REF='^refs/heads/release/motebit-[0-9]+\\.[0-9]+\\.x$'",
        to: "RELEASE_REF='^refs/heads/release/motebit-[0-9]+\\.[0-9]+\\.x'",
      },
    ],
    test: T_RELEASE,
    red: `${REF_CHECK} run as written, it passes main and a release line and refuses every other ref`,
  },
  {
    name: "release.yml: the ref check is main-only again (a release line cannot dispatch)",
    edits: [
      {
        file: RELEASE_YML,
        from: 'if [ "$GITHUB_REF" != "refs/heads/main" ] && ! [[ "$GITHUB_REF" =~ $RELEASE_REF ]]; then',
        to: 'if [ "$GITHUB_REF" != "refs/heads/main" ]; then',
      },
    ],
    test: T_RELEASE,
    red: `${REF_CHECK} run as written, it passes main and a release line and refuses every other ref`,
  },
  {
    name: "release.yml: the re-read before publishing hard-codes main",
    edits: [
      {
        file: RELEASE_YML,
        from: 'git ls-remote "https://github.com/$GITHUB_REPOSITORY" "$GITHUB_REF" | cut -f1',
        to: 'git ls-remote "https://github.com/$GITHUB_REPOSITORY" refs/heads/main | cut -f1',
      },
    ],
    test: T_SECURITY,
    red: "publish authority across every workflow security-publish re-reads the dispatched branch's head immediately before publishing",
  },
  {
    name: "release.yml: the release (prepare) job loses its main-only condition",
    edits: [
      {
        file: RELEASE_YML,
        from: "    if: github.event_name == 'push' && github.ref == 'refs/heads/main'\n",
        to: "    if: github.event_name == 'push'\n",
      },
    ],
    test: T_SECURITY,
    red: "publish authority across every workflow the train (release, train-publish) runs only on refs/heads/main, whatever a branch copy's triggers",
  },
  {
    name: "release.yml: train-publish loses its main-only condition",
    edits: [
      {
        file: RELEASE_YML,
        from: "    if: github.ref == 'refs/heads/main' && needs.release.outputs.state",
        to: "    if: needs.release.outputs.state",
      },
    ],
    test: T_SECURITY,
    red: "publish authority across every workflow the train (release, train-publish) runs only on refs/heads/main, whatever a branch copy's triggers",
  },
  // ── §1.3 / §3: the release-line plan ──
  {
    name: "plan: a release ref is planned by main's rules",
    edits: [
      {
        file: LIB,
        from: '  if (ref.kind === "release") return planReleaseLine(requested, workspace, registry, ref, options);\n',
        to: "",
      },
    ],
    test: T_RELEASE,
    red: `${PLAN} accepts the next version in the line, records the line's highest, and tags it legacy-2-3 under a newer latest`,
  },
  {
    name: "plan: the package list need not be exactly motebit",
    edits: [
      {
        file: LIB,
        from: "  if (requested.length !== 1 || requested[0] !== name)\n",
        to: "  if (requested.length === 0)\n",
      },
    ],
    test: T_RELEASE,
    red: `${PLAN} refuses any package list but exactly motebit`,
  },
  {
    name: "plan: the version need not be in the branch's line",
    edits: [
      {
        file: LIB,
        from: "  else if (!pkg.version.startsWith(`${line.major}.${line.minor}.`))\n",
        to: "  else if ((false as boolean) && !pkg.version.startsWith(`${line.major}.${line.minor}.`))\n",
      },
    ],
    test: T_RELEASE,
    red: `${PLAN} refuses a version outside the branch's line, and a line npm has nothing in`,
  },
  {
    name: "plan: an already-published version is not refused as such",
    edits: [
      {
        file: LIB,
        from: "    } else if (clean.versions.includes(pkg.version)) {\n      refusals.push(`${name}@${pkg.version} is already on npm; a version is published once`);\n",
        to: "",
      },
    ],
    test: T_RELEASE,
    red: `${PLAN} refuses a version npm already has`,
  },
  {
    name: "plan: a version below the line's highest is accepted",
    edits: [
      {
        file: LIB,
        from: "    } else if (compareVersions(pkg.version, top) <= 0) {\n      refusals.push(\n        `${name}@${pkg.version} is not above the highest version npm has in its line",
        to: "    } else if ((false as boolean) && compareVersions(pkg.version, top) <= 0) {\n      refusals.push(\n        `${name}@${pkg.version} is not above the highest version npm has in its line",
      },
    ],
    test: T_RELEASE,
    red: `${PLAN} refuses a version not above the highest npm has in its line`,
  },
  {
    name: "plan: the line's dependency check is 'is latest' again",
    edits: [
      {
        file: LIB,
        from: "      !depAnswer.versions.includes(depPkg.version)\n",
        to: "      depAnswer.latest !== depPkg.version\n",
      },
    ],
    test: T_RELEASE,
    red: `${PLAN} the dependency check is 'the pinned version is published', not 'is latest'`,
  },
  {
    name: "plan: a rehearsal no longer accepts the line's highest version",
    edits: [
      {
        file: LIB,
        from: "    } else if (options.rehearsal && compareVersions(pkg.version, top) === 0) {\n",
        to: "    } else if ((false as boolean) && options.rehearsal && compareVersions(pkg.version, top) === 0) {\n",
      },
    ],
    test: T_RELEASE,
    red: `${PLAN} a rehearsal accepts a version equal to the line's highest, even under a newer latest; every other refusal holds`,
  },
  // ── §3: tag + publish ──
  {
    name: "tag: always latest (a 2.3.x publish would move latest backwards)",
    edits: [
      {
        file: LIB,
        from: '  return compareVersions(version, latest) > 0 ? "latest" : legacyTag(line);\n',
        to: '  return "latest";\n',
      },
    ],
    test: T_RELEASE,
    red: `${STEPS} a new version publishes with --tag legacy-2-3 under a newer latest, --tag latest above it`,
  },
  {
    name: "publish: no --tag on the npm publish",
    edits: [
      {
        file: LIB,
        from: '    const args = ["publish", a.tarball, "--provenance", "--access", "public", "--tag", tag];\n',
        to: '    const args = ["publish", a.tarball, "--provenance", "--access", "public"];\n',
      },
    ],
    test: T_RELEASE,
    red: `${STEPS} a new version publishes with --tag legacy-2-3 under a newer latest, --tag latest above it`,
  },
  {
    name: "publish: a dry run skips by comparison with latest, not membership in versions",
    edits: [
      {
        file: LIB,
        from: "    if (clean.versions.includes(a.version)) {\n      if (dryRun)\n",
        to: "    if (a.version === clean.latest) {\n      if (dryRun)\n",
      },
    ],
    test: T_RELEASE,
    red: `${STEPS} a dry run skips any version npm has (by membership, not by latest) and dry-runs a new one with its tag`,
  },
  {
    name: "publish: a registry that does not answer is skipped, not refused (fail open)",
    edits: [
      {
        file: LIB,
        from: "    if (!clean.ok) {\n      refusals.push(clean.reason);\n      continue;\n    }\n    const tag",
        to: "    if (!clean.ok) {\n      continue;\n    }\n    const tag",
      },
    ],
    test: T_RELEASE,
    red: `${STEPS} the registry does not answer: nothing publishes (fail closed), real run or dry run`,
  },
  {
    name: "publish: the line moved since the plan and is not re-checked",
    edits: [
      {
        file: LIB,
        from: "    if (top === null || compareVersions(a.version, top) <= 0) {\n",
        to: "    if ((false as boolean) && (top === null || compareVersions(a.version, top) <= 0)) {\n",
      },
    ],
    test: T_RELEASE,
    red: `${STEPS} a real run refuses a version npm already has, and one no longer above the line`,
  },
  {
    name: "CLI: the publish step does not recompute from the registry (main's steps from a release line)",
    edits: [
      {
        file: CLI,
        from: "    steps = result.steps;\n",
        to: "    steps = publishSteps(artifacts, dryRun);\n",
      },
    ],
    test: T_RELEASE,
    red: `${E2E_CLI} publish recomputes the tag from the registry and runs npm publish --dry-run --tag legacy-2-3`,
  },
  {
    name: "CLI: the dispatched ref is not read (any ref plans and publishes as main)",
    edits: [
      {
        file: CLI,
        from: "  const ref = publishRef(process.env.GITHUB_REF);\n",
        to: '  const ref = publishRef("refs/heads/main");\n',
      },
    ],
    test: T_RELEASE,
    red: `${E2E_CLI} plan and publish refuse a ref that is neither main nor a release line, before asking anything`,
  },
  // ── §4: ci.yml + autonomy-tier ──
  {
    name: "ci.yml: push and pull_request run on main only",
    edits: [
      {
        file: CI_YML,
        from: '  pull_request:\n    branches: [main, "release/motebit-[0-9]+.[0-9]+.x"]\n',
        to: "  pull_request:\n    branches: [main]\n",
      },
    ],
    test: T_RELEASE,
    red: `${FILTERS} ci.yml runs on push and pull_request to main and the release lines`,
  },
  {
    name: "ci.yml: sibling-audit diffs against a hard-coded origin/main",
    edits: [
      {
        file: CI_YML,
        from: `      - name: Sibling boundary audit\n        env:\n          DIFF_BASE: \${{ github.event_name == 'merge_group' && github.event.merge_group.base_sha || ${PR_BASE}\n`,
        to: "      - name: Sibling boundary audit\n        env:\n          DIFF_BASE: ${{ github.event_name == 'merge_group' && github.event.merge_group.base_sha || 'origin/main' }}\n",
      },
    ],
    test: T_RELEASE,
    red: `${FILTERS} sibling-audit and changeset diff against the PR's own base, never a hard-coded main`,
  },
  {
    name: "ci.yml: changeset diffs against a hard-coded origin/main",
    edits: [
      {
        file: CI_YML,
        from: `          CHANGESET_BASE_REF: \${{ github.event_name == 'merge_group' && github.event.merge_group.base_sha || ${PR_BASE}\n`,
        to: "          CHANGESET_BASE_REF: ${{ github.event_name == 'merge_group' && github.event.merge_group.base_sha || 'origin/main' }}\n",
      },
    ],
    test: T_RELEASE,
    red: `${FILTERS} sibling-audit and changeset diff against the PR's own base, never a hard-coded main`,
  },
  {
    name: "autonomy-tier.yml: PRs into a release line are not judged",
    edits: [
      {
        file: TIER_YML,
        from: '    branches: [main, "release/motebit-[0-9]+.[0-9]+.x"]\n',
        to: "    branches: [main]\n",
      },
    ],
    test: T_RELEASE,
    red: `${FILTERS} autonomy-tier.yml judges PRs into main and into the release lines`,
  },
  {
    name: "verdict: any release/* base is accepted (release/motebit-2.3.x/evil included)",
    edits: [
      {
        file: VERDICT,
        from: '  if (typeof baseRef === "string" && isReleaseBranch(baseRef)) return `origin/${baseRef}`;\n',
        to: '  if (typeof baseRef === "string" && baseRef.startsWith("release/")) return `origin/${baseRef}`;\n',
      },
    ],
    test: T_TIER,
    red: `${ANCESTRY} main → origin/main; a release line → origin/<that line>; anything else → null (refused)`,
  },
  {
    name: "verdict: ancestry is always checked against origin/main (release-line PRs always fail)",
    edits: [
      {
        file: VERDICT,
        from: "  const ancestry = ANCESTRY_CHECKED_EVENTS.has(eventName) ? ancestryBase(baseRef) : null;\n",
        to: '  const ancestry = ANCESTRY_CHECKED_EVENTS.has(eventName) ? ancestryBase("main") : null;\n',
      },
    ],
    test: T_TIER,
    red: `${TIER_E2E} release base: the release line's own policy commit is accepted, checked against origin/<release line>`,
    only: true,
  },
  {
    name: "verdict: the base itself is not checked (a disallowed base with a true ancestry passes)",
    edits: [
      {
        file: VERDICT,
        from: "    (allowedBase === null || p.ancestry_base !== allowedBase)\n",
        to: "    (false as boolean)\n",
      },
    ],
    test: T_TIER,
    red: `${ANCESTRY} provenance fails for a disallowed base, even when the ancestry it reports is true`,
  },
  // ── check-prepush-subset's push pin ──
  {
    name: "check-prepush-subset: the push pin accepts any filter that includes main",
    edits: [
      {
        file: GATE,
        from: "  if (JSON.stringify(on?.push) !== JSON.stringify(CI_PUSH_TRIGGER)) {\n",
        to: '  if (!JSON.stringify(on?.push ?? null).includes("\\"main\\"")) {\n',
      },
    ],
    test: T_PREPUSH,
    red: "mutation table — every mutant RED S26c: ci: push widened from the anchored release-line filter to every release/** branch",
    only: true,
  },
];

void runTampers(TAMPERS, { root: ROOT });
