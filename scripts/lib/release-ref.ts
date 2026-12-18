/**
 * release-ref — THE one definition of a maintenance release line's branch name
 * (design: release-branch security-publish rev 2.1, §1.3 and §4).
 *
 * A release line is a branch named exactly `release/motebit-<major>.<minor>.x`.
 * The pattern is anchored at both ends, so `release/motebit-2.3.x/evil`,
 * `release/motebit-2.3`, `release/other-2.3.x` and anything with trailing text
 * are not release lines. Every reader of the rule imports it from here:
 *
 *   - `scripts/security-publish.ts` (which refs may dispatch a security
 *     publish, and which line a release ref may publish into);
 *   - `scripts/autonomy-tier-verdict.ts` (which PR bases the policy commit's
 *     ancestry is checked against);
 *   - `scripts/check-prepush-subset.ts` (ci.yml's push filter);
 *   - the workflow pin tests, which hold the copies GitHub needs in YAML (the
 *     branch filters, the bash regex in release.yml's ref check) equal to
 *     the constants below.
 *
 * `main` is never a release line; callers that accept main say so themselves.
 */

/** The anchored rule, as a branch name (no `refs/heads/` prefix). */
export const RELEASE_BRANCH_PATTERN = /^release\/motebit-([0-9]+)\.([0-9]+)\.x$/;

/** The same rule as POSIX ERE source text (what bash `=~` and the docs print). */
export const RELEASE_BRANCH_SOURCE = "^release/motebit-[0-9]+\\.[0-9]+\\.x$";

/** The same rule over a full ref (`refs/heads/…`), as ERE source text. */
export const RELEASE_REF_SOURCE = "^refs/heads/release/motebit-[0-9]+\\.[0-9]+\\.x$";

/**
 * The same rule as a GitHub Actions branch filter (glob: `[0-9]+` is one or
 * more digits, `.` is literal, and no glob token here matches `/`).
 */
export const RELEASE_BRANCH_FILTER = "release/motebit-[0-9]+.[0-9]+.x";

/** One maintenance line, as its branch name spells it. */
export interface ReleaseLine {
  /** The decimal major exactly as the branch spells it. */
  major: string;
  /** The decimal minor exactly as the branch spells it. */
  minor: string;
}

/** The line a branch name names, or null when it is not exactly a release line. */
export function releaseLine(branch: string): ReleaseLine | null {
  if (typeof branch !== "string") return null;
  const m = RELEASE_BRANCH_PATTERN.exec(branch);
  return m ? { major: m[1]!, minor: m[2]! } : null;
}

export function isReleaseBranch(branch: string): boolean {
  return releaseLine(branch) !== null;
}

/** Which kind of ref a security publish was dispatched from; null for every other ref. */
export type PublishRef = { kind: "main" } | { kind: "release"; line: ReleaseLine; branch: string };

/**
 * Classify a full git ref (`$GITHUB_REF`): `refs/heads/main`, or
 * `refs/heads/<a release line>`. Everything else — a tag, a pull ref, another
 * branch, a near-miss of the release pattern — is null (refused).
 */
export function publishRef(ref: string | undefined): PublishRef | null {
  if (ref === "refs/heads/main") return { kind: "main" };
  if (typeof ref !== "string" || !ref.startsWith("refs/heads/")) return null;
  const branch = ref.slice("refs/heads/".length);
  const line = releaseLine(branch);
  return line ? { kind: "release", line, branch } : null;
}

/** The npm dist-tag a superseded line publishes under (founder decision D4). */
export function legacyTag(line: ReleaseLine): string {
  return `legacy-${line.major}-${line.minor}`;
}
