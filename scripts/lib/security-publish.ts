/**
 * security-publish — the plan check behind release.yml's manually dispatched
 * `security-publish` job.
 *
 * That job publishes an exact, founder-named list of packages at the versions
 * the authorized commit carries, through the same trusted-publisher identity
 * (motebit/motebit + release.yml, environment `npm-publish`) as the train, and
 * nothing else. This module decides whether a requested list is publishable;
 * it is pure so every refusal is testable without a registry.
 *
 * A list is publishable only when ALL hold:
 *   - it names each package once, and each is a public workspace package;
 *   - each version is a plain release (no pre-release, no build metadata);
 *   - the registry already has the package and its `latest` is strictly older
 *     than the manifest (a security patch is never a first publish, a re-publish,
 *     or a downgrade);
 *   - a listed package's listed workspace dependencies come before it (publish
 *     order is dependency order);
 *   - a listed package's UNLISTED public workspace dependencies are current on
 *     the registry, so nothing published references a version npm has not got.
 *
 * Any registry answer other than a clean one (unreachable, unparseable) refuses.
 *
 * A REHEARSAL (a dry run only) also accepts a version equal to the registry's
 * `latest`, so the whole job can be exercised on main before a fix's version
 * bumps are public. Every other rule holds.
 *
 * From a RELEASE LINE (`release/motebit-<major>.<minor>.x`, the one rule in
 * `./release-ref.ts`; design: release-branch security-publish rev 2.1, §1 and
 * §3) the rules above that compare with `latest` are replaced, and only there:
 *   - the list is exactly `motebit`, at a plain `<major>.<minor>.z` of the
 *     branch's own line;
 *   - npm has not got that version, and it is above every version npm has in
 *     its `major.minor` line (a line with nothing published is refused);
 *   - an unlisted public workspace dependency's pinned version is one npm has
 *     (not necessarily its `latest`: the line is older than main);
 *   - the dist-tag is `latest` when the version is above npm's `latest`, else
 *     `legacy-<major>-<minor>` (founder decision D4), recomputed by the
 *     publish step immediately before `npm publish` (`releasePublishSteps`);
 *   - a rehearsal also accepts a version equal to the highest npm has in the
 *     line, and the publish step skips any version npm already has.
 * Main is unchanged: the same plan, no `--tag` (npm's default, `latest`).
 */
import {
  compareVersions,
  type PublishablePackage,
  type RegistryAnswer,
} from "./publish-freshness.js";
import { legacyTag, type PublishRef, type ReleaseLine } from "./release-ref.js";

export interface PlannedPackage {
  name: string;
  version: string;
  dir: string;
  /**
   * The registry's `latest` before this publish (main), or the highest version
   * npm has in the release line (release line).
   */
  previous: string;
  /** The dist-tag the plan computed; set only from a release line (main publishes to npm's default). */
  tag?: string;
}

export type Plan = { ok: true; packages: PlannedPackage[] } | { ok: false; refusals: string[] };

const DEP_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies"] as const;
const PLAIN_RELEASE = /^\d+\.\d+\.\d+$/;

/** Split the dispatch input: names separated by whitespace or commas. */
export function parsePackageList(input: string): string[] {
  return input
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function workspaceDeps(pkg: PublishablePackage, publicNames: ReadonlySet<string>): string[] {
  const out = new Set<string>();
  for (const field of DEP_FIELDS) {
    const deps = pkg.raw[field];
    if (deps === null || typeof deps !== "object") continue;
    for (const [name, spec] of Object.entries(deps as Record<string, unknown>)) {
      if (typeof spec === "string" && spec.startsWith("workspace:") && publicNames.has(name))
        out.add(name);
    }
  }
  return [...out].sort();
}

export function planSecurityPublish(
  requested: readonly string[],
  workspace: readonly PublishablePackage[],
  registry: ReadonlyMap<string, RegistryAnswer>,
  options: { rehearsal?: boolean; ref?: PublishRef } = {},
): Plan {
  const ref: PublishRef = options.ref ?? { kind: "main" };
  if (ref.kind === "release") return planReleaseLine(requested, workspace, registry, ref, options);
  const refusals: string[] = [];
  const byName = new Map(workspace.map((p) => [p.name, p]));
  const publicNames = new Set(byName.keys());

  if (requested.length === 0) refusals.push("the package list is empty");
  const seen = new Set<string>();
  for (const name of requested) {
    if (seen.has(name)) refusals.push(`${name} is listed twice`);
    seen.add(name);
  }

  const planned: PlannedPackage[] = [];
  requested.forEach((name, index) => {
    const pkg = byName.get(name);
    if (!pkg) {
      refusals.push(`${name} is not a public workspace package`);
      return;
    }
    if (!PLAIN_RELEASE.test(pkg.version))
      refusals.push(`${name}@${pkg.version} is not a plain x.y.z release`);

    const answer = registry.get(name);
    let previous = "";
    if (!answer || answer.kind === "unreachable") {
      refusals.push(
        `${name}: the registry did not answer cleanly (${answer?.kind === "unreachable" ? answer.detail : "not asked"})`,
      );
    } else if (answer.kind === "absent") {
      refusals.push(`${name} has never been published; a first publish is not a security patch`);
    } else if (options.rehearsal && compareVersions(answer.latest, pkg.version) === 0) {
      previous = answer.latest;
    } else if (compareVersions(answer.latest, pkg.version) >= 0) {
      refusals.push(
        `${name}@${pkg.version} is not ahead of the registry (latest ${answer.latest}); nothing to publish, or a downgrade`,
      );
    } else {
      previous = answer.latest;
    }

    for (const dep of workspaceDeps(pkg, publicNames)) {
      const depIndex = requested.indexOf(dep);
      if (depIndex === -1) {
        const depPkg = byName.get(dep)!;
        const depAnswer = registry.get(dep);
        if (depAnswer?.kind !== "published" || depAnswer.latest !== depPkg.version)
          refusals.push(
            `${name} depends on ${dep}@${depPkg.version}, which is not listed and is not the registry's latest (${depAnswer?.kind === "published" ? depAnswer.latest : (depAnswer?.kind ?? "not asked")}); list it, before ${name}`,
          );
      } else if (depIndex > index) {
        refusals.push(`${name} depends on ${dep}, so ${dep} must be listed before it`);
      }
    }

    planned.push({ name, version: pkg.version, dir: pkg.dir, previous });
  });

  return refusals.length > 0 ? { ok: false, refusals } : { ok: true, packages: planned };
}

/** The one package a release line may publish. */
export const RELEASE_LINE_PACKAGE = "motebit";

/**
 * Strict SemVer 2.0.0 (semver.org's own regular expression): numeric
 * identifiers without leading zeros, dot-separated pre-release and build
 * identifiers. A release line reads the registry's version keys and
 * `dist-tags.latest` only through this: `compareVersions` gives NaN for a
 * non-numeric core (`2.3.junk`), and a NaN comparison must never decide a
 * publish, so any key outside this grammar refuses the whole answer.
 */
export const STRICT_SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

/** A strict SemVer version with no pre-release and no build metadata. */
/**
 * A strict SemVer version that is not a pre-release. Build metadata does not
 * make a version a pre-release (SemVer §10: it does not affect precedence, so
 * `3.0.0+b` ranks as 3.0.0), and `cleanAnswer` accepts it as well-formed, so
 * it counts as released here too: the two readers agree on the grammar.
 */
function isRelease(v: string): boolean {
  const m = STRICT_SEMVER.exec(v);
  return m !== null && m[4] === undefined;
}

/** Every version npm has in `line` (`<major>.<minor>.*`). */
function inLine(versions: readonly string[], line: ReleaseLine): string[] {
  const prefix = `${line.major}.${line.minor}.`;
  return versions.filter((v) => v.startsWith(prefix));
}

/** The highest of `versions` (each strict SemVer, checked by `cleanAnswer`), or null. */
function highest(versions: readonly string[]): string | null {
  let top: string | null = null;
  for (const v of versions) if (top === null || compareVersions(v, top) > 0) top = v;
  return top;
}

/** The highest version npm has in `line` (`<major>.<minor>.*`, pre-releases included), or null. */
export function highestInLine(versions: readonly string[], line: ReleaseLine): string | null {
  return highest(inLine(versions, line));
}

/**
 * The dist-tag a release-line version publishes under: `latest` only when it
 * is above BOTH npm's `dist-tags.latest` and the highest non-pre-release npm
 * has in any line (so a document whose `latest` lags a just-published major
 * still yields legacy), else `legacy-<major>-<minor>` (D4). Never chosen by
 * the operator. Positive guard: a comparison that is not > 0 (NaN included)
 * is legacy.
 */
export function releaseTag(
  version: string,
  answer: { latest: string; versions: readonly string[] },
  line: ReleaseLine,
): string {
  const topRelease = highest(answer.versions.filter(isRelease));
  const aboveLatest = compareVersions(version, answer.latest) > 0;
  const aboveAll = topRelease === null || compareVersions(version, topRelease) > 0;
  return aboveLatest && aboveAll ? "latest" : legacyTag(line);
}

type CleanAnswer =
  { ok: true; latest: string; versions: readonly string[] } | { ok: false; reason: string };

/**
 * The clean answer a release-line rule needs, or the refusal (fail closed): a
 * published document that lists its versions, with `dist-tags.latest` and
 * EVERY version key strict SemVer.
 */
function cleanAnswer(name: string, answer: RegistryAnswer | undefined): CleanAnswer {
  if (!answer || answer.kind === "unreachable")
    return {
      ok: false,
      reason: `${name}: the registry did not answer cleanly (${answer?.kind === "unreachable" ? answer.detail : "not asked"})`,
    };
  if (answer.kind === "absent")
    return {
      ok: false,
      reason: `${name} has never been published; a first publish is not a security patch`,
    };
  if (answer.versions === null)
    return {
      ok: false,
      reason: `${name}: the registry did not answer cleanly (the document lists no versions)`,
    };
  if (!STRICT_SEMVER.test(answer.latest))
    return {
      ok: false,
      reason: `${name}: the registry did not answer cleanly (dist-tags.latest ${JSON.stringify(answer.latest)} is not strict SemVer)`,
    };
  const bad = answer.versions.filter((v) => !STRICT_SEMVER.test(v));
  if (bad.length > 0)
    return {
      ok: false,
      reason: `${name}: the registry did not answer cleanly (version key(s) ${bad.map((v) => JSON.stringify(v)).join(", ")} not strict SemVer)`,
    };
  return { ok: true, latest: answer.latest, versions: answer.versions };
}

/**
 * Why a clean answer's line cannot be patched, or null: the line must already
 * hold a non-pre-release version (a line of only pre-releases was never
 * released, so it is not a line to patch).
 */
function lineRefusal(
  name: string,
  versions: readonly string[],
  line: ReleaseLine,
  branch: string,
): string | null {
  return inLine(versions, line).some(isRelease)
    ? null
    : `${name}: npm has no released ${line.major}.${line.minor}.z version (pre-releases do not count), so ${branch} is not a published line to patch`;
}

function planReleaseLine(
  requested: readonly string[],
  workspace: readonly PublishablePackage[],
  registry: ReadonlyMap<string, RegistryAnswer>,
  ref: Extract<PublishRef, { kind: "release" }>,
  options: { rehearsal?: boolean },
): Plan {
  const { line, branch } = ref;
  const name = RELEASE_LINE_PACKAGE;
  if (requested.length !== 1 || requested[0] !== name)
    return {
      ok: false,
      refusals: [
        `from ${branch} the package list must be exactly \`${name}\` (got ${requested.length === 0 ? "nothing" : requested.join(" ")})`,
      ],
    };
  const byName = new Map(workspace.map((p) => [p.name, p]));
  const publicNames = new Set(byName.keys());
  const pkg = byName.get(name);
  if (!pkg) return { ok: false, refusals: [`${name} is not a public workspace package`] };

  const refusals: string[] = [];
  if (!PLAIN_RELEASE.test(pkg.version) || !isRelease(pkg.version))
    refusals.push(`${name}@${pkg.version} is not a plain x.y.z release`);
  else if (!pkg.version.startsWith(`${line.major}.${line.minor}.`))
    refusals.push(
      `${name}@${pkg.version} is not in ${branch}'s line (${line.major}.${line.minor}.z)`,
    );

  let previous = "";
  let tag: string | undefined;
  const clean = cleanAnswer(name, registry.get(name));
  if (!clean.ok) refusals.push(clean.reason);
  else {
    const top = highestInLine(clean.versions, line);
    const noLine = lineRefusal(name, clean.versions, line, branch);
    // Positive guards only: each acceptance needs its own comparison to hold
    // (=== 0 for a rehearsal, > 0 for a new version); NaN accepts nothing.
    const cmp = top === null ? NaN : compareVersions(pkg.version, top);
    if (noLine !== null || top === null) {
      refusals.push(noLine ?? `${name}: npm has no ${line.major}.${line.minor}.z version`);
    } else if (options.rehearsal && cmp === 0) {
      previous = top;
    } else if (clean.versions.includes(pkg.version)) {
      refusals.push(`${name}@${pkg.version} is already on npm; a version is published once`);
    } else if (cmp > 0) {
      previous = top;
    } else {
      refusals.push(
        `${name}@${pkg.version} is not above the highest version npm has in its line (${top}); a downgrade within the line`,
      );
    }
    tag = releaseTag(pkg.version, clean, line);
  }

  // Every public workspace dependency is unlisted here (the list is exactly
  // `motebit`): its pinned version must be one npm has.
  for (const dep of workspaceDeps(pkg, publicNames)) {
    const depPkg = byName.get(dep)!;
    const depAnswer = registry.get(dep);
    if (
      depAnswer?.kind !== "published" ||
      depAnswer.versions === null ||
      !depAnswer.versions.includes(depPkg.version)
    )
      refusals.push(
        `${name} depends on ${dep}@${depPkg.version}, which npm has not got (${depAnswer?.kind === "published" ? (depAnswer.versions === null ? "the document lists no versions" : "not among its versions") : (depAnswer?.kind ?? "not asked")}); a release line publishes only \`${name}\``,
      );
  }

  if (refusals.length > 0) return { ok: false, refusals };
  return { ok: true, packages: [{ name, version: pkg.version, dir: pkg.dir, previous, tag }] };
}

/** Every public workspace dependency of the listed packages, for asking the registry once. */
export function registryQuestions(
  requested: readonly string[],
  workspace: readonly PublishablePackage[],
): string[] {
  const byName = new Map(workspace.map((p) => [p.name, p]));
  const publicNames = new Set(byName.keys());
  const names = new Set<string>(requested);
  for (const name of requested) {
    const pkg = byName.get(name);
    if (pkg) for (const dep of workspaceDeps(pkg, publicNames)) names.add(dep);
  }
  return [...names].sort();
}

/**
 * The public packages whose manifest is ahead of npm (behind on the registry,
 * or never published), or `null` when the registry did not answer for one:
 * the caller must then fail, never read silence as "nothing to publish".
 */
export function packagesAhead(
  workspace: readonly PublishablePackage[],
  registry: ReadonlyMap<string, RegistryAnswer>,
): string[] | null {
  const ahead: string[] = [];
  for (const pkg of workspace) {
    const answer = registry.get(pkg.name);
    if (!answer || answer.kind === "unreachable") return null;
    if (answer.kind === "absent" || compareVersions(answer.latest, pkg.version) < 0)
      ahead.push(`${pkg.name}@${pkg.version}`);
  }
  return ahead;
}

/**
 * The public packages on main that npm has never seen, or `null` when the
 * registry did not answer for one. The train refuses to publish while this is
 * non-empty: npm cannot trust a publisher for a name it has not got, so a
 * never-seen package's OIDC publish fails while the train publishes its
 * dependents anyway, referencing a version npm will not serve. A first publish
 * is an owner act, by hand, followed by the package's Trusted Publisher entry.
 */
export function firstPublishes(
  workspace: readonly PublishablePackage[],
  registry: ReadonlyMap<string, RegistryAnswer>,
): string[] | null {
  const unseen: string[] = [];
  for (const pkg of workspace) {
    const answer = registry.get(pkg.name);
    if (!answer || answer.kind === "unreachable") return null;
    if (answer.kind === "absent") unseen.push(pkg.name);
  }
  return unseen;
}

export interface PackedArtifact {
  name: string;
  version: string;
  tarball: string;
  integrity: string;
  /** The plan's `previous` (main: npm's `latest` when the plan was made). */
  previous: string;
}

export type PublishStep =
  | { kind: "publish"; name: string; version: string; args: string[]; tag?: string }
  | { kind: "skip"; name: string; version: string; reason: string; tag?: string };

/**
 * What the Publish step does with each packed artifact, in order. A real run
 * publishes every one. A dry run passes `--dry-run`, except for a version the
 * registry already has: npm refuses even a dry run over a published version,
 * so a rehearsal names it and moves on. A dry run uploads nothing, so it
 * proves neither the OIDC publish nor the provenance attestation; only a real
 * publish does.
 */
export function publishSteps(artifacts: readonly PackedArtifact[], dryRun: boolean): PublishStep[] {
  return artifacts.map((a) => {
    if (dryRun && a.version === a.previous)
      return {
        kind: "skip",
        name: a.name,
        version: a.version,
        reason: `${a.name}@${a.version} is already on npm; npm refuses even a dry run over a published version`,
      };
    const args = ["publish", a.tarball, "--provenance", "--access", "public"];
    if (dryRun) args.push("--dry-run");
    return { kind: "publish", name: a.name, version: a.version, args };
  });
}

/**
 * What the Publish step does from a RELEASE LINE, recomputed from a registry
 * answer fetched immediately before `npm publish` (rev 2.1 §3): the train may
 * publish a newer major while this run waits for approval, so the tag is never
 * taken from the plan. An artifact whose answer is not clean refuses the whole
 * step, so nothing publishes (fail closed). A real run refuses a version npm
 * already has; a dry run skips it, by membership in `versions`, never by
 * comparison with `latest`. Every step carries `--tag <tag>`.
 */
export function releasePublishSteps(
  artifacts: readonly PackedArtifact[],
  dryRun: boolean,
  line: ReleaseLine,
  registry: ReadonlyMap<string, RegistryAnswer>,
): { ok: true; steps: PublishStep[] } | { ok: false; refusals: string[] } {
  const refusals: string[] = [];
  const steps: PublishStep[] = [];
  for (const a of artifacts) {
    const clean = cleanAnswer(a.name, registry.get(a.name));
    if (!clean.ok) {
      refusals.push(clean.reason);
      continue;
    }
    const noLine = lineRefusal(a.name, clean.versions, line, `${line.major}.${line.minor}.x`);
    if (noLine !== null) {
      refusals.push(noLine);
      continue;
    }
    const tag = releaseTag(a.version, clean, line);
    if (clean.versions.includes(a.version)) {
      if (dryRun)
        steps.push({
          kind: "skip",
          name: a.name,
          version: a.version,
          tag,
          reason: `${a.name}@${a.version} is already on npm; npm refuses even a dry run over a published version`,
        });
      else refusals.push(`${a.name}@${a.version} is already on npm; a version is published once`);
      continue;
    }
    // The line may have moved since the plan (another publish while this run
    // waited for approval): the version must still be above all of it.
    // Positive guard: only cmp > 0 publishes (NaN, equal or below refuses).
    const top = highestInLine(clean.versions, line);
    if (!(top !== null && compareVersions(a.version, top) > 0)) {
      refusals.push(
        `${a.name}@${a.version} is not above the highest version npm has in its line (${top ?? "none"})`,
      );
      continue;
    }
    const args = ["publish", a.tarball, "--provenance", "--access", "public", "--tag", tag];
    if (dryRun) args.push("--dry-run");
    steps.push({ kind: "publish", name: a.name, version: a.version, args, tag });
  }
  return refusals.length > 0 ? { ok: false, refusals } : { ok: true, steps };
}

/** What a read-back of npm's dist-tags says about a release-line publish. */
export type TagReadback =
  | { state: "ok" }
  /** Not there yet (the registry may lag): poll again, and fail if it never arrives. */
  | { state: "pending"; reason: string }
  /** Wrong for good: fail now. */
  | { state: "wrong"; reason: string };

/**
 * After a real publish from a release line, npm's dist-tags must say what the
 * publish step chose (cold review P1(c)): published under `latest`, then
 * `latest` is the new version; published under `legacy-<maj>-<min>`, then
 * that tag is the new version and `latest` is NOT (a 2.3.x that took
 * `latest` over a 3.x is wrong at once, never pending).
 */
export function checkTagReadback(
  version: string,
  tag: string,
  distTags: Readonly<Record<string, string>>,
  versions: readonly string[] | null,
): TagReadback {
  // Wrong whatever else the document says: a legacy publish that took latest.
  if (tag !== "latest" && distTags.latest === version)
    return {
      state: "wrong",
      reason: `published under ${tag}, but dist-tags.latest moved to ${version}`,
    };
  // Never ok on a document the publish step would have refused: it must list
  // its versions, every key strict SemVer (cleanAnswer's grammar), and ours
  // among them. Such a read is not yet evidence, so it is pending (and a
  // failure if it never becomes clean).
  if (versions === null)
    return { state: "pending", reason: "the read-back document lists no versions" };
  const malformed = versions.filter((v) => !STRICT_SEMVER.test(v));
  if (malformed.length > 0)
    return {
      state: "pending",
      reason: `the read-back lists version key(s) ${malformed.map((v) => JSON.stringify(v)).join(", ")} that are not strict SemVer`,
    };
  if (!versions.includes(version))
    return { state: "pending", reason: `the read-back's versions do not yet include ${version}` };
  if (tag === "latest") {
    // Not only "npm did what the step asked": the choice itself must still be
    // right. A released version above ours (a 3.0.0 the recompute missed)
    // means `latest` now points backwards. Read directly, never via
    // releaseTag (after the publish it always says legacy).
    const above = versions.filter((v) => isRelease(v) && compareVersions(v, version) > 0);
    if (above.length > 0)
      return {
        state: "wrong",
        reason: `published under latest, but npm has the released ${above.join(", ")} above ${version}`,
      };
  }
  if (tag === "latest")
    return distTags.latest === version
      ? { state: "ok" }
      : {
          state: "pending",
          reason: `published under latest, but dist-tags.latest is ${JSON.stringify(distTags.latest ?? null)}, not ${version}`,
        };
  return distTags[tag] === version
    ? { state: "ok" }
    : {
        state: "pending",
        reason: `dist-tags.${tag} is ${JSON.stringify(distTags[tag] ?? null)}, not ${version}`,
      };
}

/** The SLSA provenance predicate npm attaches to a trusted publish. */
export const SLSA_PROVENANCE_V1 = "https://slsa.dev/provenance/v1";

/** The build a provenance attestation must name (design rev 2.1 §8, L1). */
export interface ExpectedProvenance {
  /** `$GITHUB_REF`: refs/heads/main, or refs/heads/<release line>. */
  ref: string;
  /** The workflow file npm trusts. */
  path: string;
  /** `INPUT_SHA`: the authorized commit. */
  commit: string;
}

/**
 * Every way npm's attestations document (`GET dist.attestations.url`) fails
 * to name the expected build, or [] when it names it. The SLSA v1 statement
 * (a DSSE envelope with a base64 in-toto payload) must say
 * `buildDefinition.externalParameters.workflow.ref == ref`, `.path == path`,
 * and its source dependency's `digest.gitCommit == commit`. Missing fields,
 * an unreadable payload, or no / more than one SLSA v1 attestation fail
 * closed. This reads the claims; their signatures are checked by
 * `npm audit signatures` in the same verify step.
 */
export function provenanceProblems(doc: unknown, expected: ExpectedProvenance): string[] {
  const list = (doc as { attestations?: unknown } | null)?.attestations;
  if (!Array.isArray(list)) return ["the attestations document has no attestations list"];
  const slsa = list.filter(
    (a) => (a as { predicateType?: unknown } | null)?.predicateType === SLSA_PROVENANCE_V1,
  );
  if (slsa.length !== 1)
    return [`expected exactly one ${SLSA_PROVENANCE_V1} attestation, found ${slsa.length}`];
  const payload = (slsa[0] as { bundle?: { dsseEnvelope?: { payload?: unknown } } }).bundle
    ?.dsseEnvelope?.payload;
  if (typeof payload !== "string") return ["the SLSA attestation carries no DSSE payload"];
  let statement: {
    predicateType?: unknown;
    predicate?: {
      buildDefinition?: {
        externalParameters?: { workflow?: { ref?: unknown; path?: unknown } };
        resolvedDependencies?: { digest?: { gitCommit?: unknown } }[];
      };
    };
  };
  try {
    statement = JSON.parse(Buffer.from(payload, "base64").toString("utf8")) as typeof statement;
  } catch {
    return ["the SLSA attestation's payload is not base64 JSON"];
  }
  if (statement === null || typeof statement !== "object")
    return ["the SLSA attestation's payload is not a statement"];
  const problems: string[] = [];
  if (statement.predicateType !== SLSA_PROVENANCE_V1)
    problems.push(`the statement's predicateType is ${JSON.stringify(statement.predicateType)}`);
  const def = statement.predicate?.buildDefinition;
  const wf = def?.externalParameters?.workflow;
  if (wf?.ref !== expected.ref)
    problems.push(`workflow.ref is ${JSON.stringify(wf?.ref ?? null)}, not ${expected.ref}`);
  if (wf?.path !== expected.path)
    problems.push(`workflow.path is ${JSON.stringify(wf?.path ?? null)}, not ${expected.path}`);
  const deps = def?.resolvedDependencies;
  const commit = Array.isArray(deps) ? deps[0]?.digest?.gitCommit : undefined;
  if (commit !== expected.commit)
    problems.push(`gitCommit is ${JSON.stringify(commit ?? null)}, not ${expected.commit}`);
  return problems;
}
