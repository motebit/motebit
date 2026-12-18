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

/** The highest version npm has in `line` (`<major>.<minor>.*`, pre-releases included), or null. */
export function highestInLine(versions: readonly string[], line: ReleaseLine): string | null {
  const prefix = `${line.major}.${line.minor}.`;
  let top: string | null = null;
  for (const v of versions)
    if (v.startsWith(prefix) && (top === null || compareVersions(v, top) > 0)) top = v;
  return top;
}

/**
 * The dist-tag a release-line version publishes under: `latest` when it is
 * above npm's `latest` (the line is still the newest), else
 * `legacy-<major>-<minor>` (D4). Never chosen by the operator.
 */
export function releaseTag(version: string, latest: string, line: ReleaseLine): string {
  return compareVersions(version, latest) > 0 ? "latest" : legacyTag(line);
}

type CleanAnswer =
  { ok: true; latest: string; versions: readonly string[] } | { ok: false; reason: string };

/** The clean answer a release-line rule needs, or the refusal (fail closed). */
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
  return { ok: true, latest: answer.latest, versions: answer.versions };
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
  if (!PLAIN_RELEASE.test(pkg.version))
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
    if (top === null) {
      refusals.push(
        `${name}: npm has no ${line.major}.${line.minor}.z version, so ${branch} is not a published line to patch`,
      );
    } else if (options.rehearsal && compareVersions(pkg.version, top) === 0) {
      previous = top;
    } else if (clean.versions.includes(pkg.version)) {
      refusals.push(`${name}@${pkg.version} is already on npm; a version is published once`);
    } else if (compareVersions(pkg.version, top) <= 0) {
      refusals.push(
        `${name}@${pkg.version} is not above the highest version npm has in its line (${top}); a downgrade within the line`,
      );
    } else {
      previous = top;
    }
    tag = releaseTag(pkg.version, clean.latest, line);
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
    const tag = releaseTag(a.version, clean.latest, line);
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
    const top = highestInLine(clean.versions, line);
    if (top === null || compareVersions(a.version, top) <= 0) {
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
