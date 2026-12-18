#!/usr/bin/env tsx
/**
 * security-publish — the three steps release.yml's `security-publish` job runs
 * around `npm publish`. See `scripts/lib/security-publish.ts` for what makes a
 * list publishable.
 *
 *   plan    PACKAGES (env) → <out>/plan.json, or exit 1 with every refusal.
 *           GITHUB_REF must be refs/heads/main or a release line
 *           (scripts/lib/release-ref.ts); a release line plans by its own
 *           rules (scripts/lib/security-publish.ts) and prints the dist-tag.
 *   pack    <out>/plan.json → one tarball per package + <out>/artifacts.json
 *           (name, version, tarball, sha512 integrity). Refuses a tarball whose
 *           manifest is not the planned name@version or still says `workspace:`.
 *   publish <out>/artifacts.json → `npm publish` each tarball in order with
 *           provenance; DRY_RUN=true adds `--dry-run` and skips a version npm
 *           already has (npm refuses that even in a dry run). Writes
 *           <out>/publish.md for the run summary. From a release line it
 *           first asks the registry again, recomputes the dist-tag, passes
 *           `--tag <tag>`, skips (dry run) by membership in npm's versions,
 *           and publishes nothing when the registry does not answer.
 *   ahead   → `count=<n>` in $GITHUB_OUTPUT: public packages on main ahead of
 *           npm. Exit 1 if the registry does not answer for every package.
 *   first-publish
 *           → exit 1 if npm has never seen a public package on main, or does
 *           not answer for every package. train-publish runs it before
 *           anything publishes.
 *   verify  <out>/artifacts.json → polls the registry until each version is
 *           served with EXACTLY the integrity that was packed and carries a
 *           provenance attestation whose SLSA claims name this build
 *           (workflow.ref == $GITHUB_REF, workflow.path == release.yml,
 *           gitCommit == INPUT_SHA; fail closed), then installs them all into
 *           an empty project and runs `npm audit signatures`. From a release
 *           line it then reads npm's dist-tags back (fresh) and fails if
 *           `latest` moved when it should not have, or the chosen tag never
 *           arrives.
 *
 * Inputs arrive through the environment, never through the command line the
 * workflow assembles, so a dispatch input cannot become shell.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  askRegistry,
  publishablePackages,
  workspaceGlobs,
  type RegistryAnswer,
} from "./lib/publish-freshness.js";
import {
  firstPublishes,
  packagesAhead,
  parsePackageList,
  planSecurityPublish,
  publishSteps,
  provenanceProblems,
  checkTagReadback,
  registryQuestions,
  releasePublishSteps,
  type PackedArtifact,
  type PlannedPackage,
  type PublishStep,
} from "./lib/security-publish.js";
import { publishRef, RELEASE_REF_SOURCE, type PublishRef } from "./lib/release-ref.js";

const REPO_ROOT = resolve(new URL(".", import.meta.url).pathname, "..");
const REGISTRY = "https://registry.npmjs.org";
/** The workflow file npm trusts (motebit/motebit + this file + environment npm-publish). */
const WORKFLOW_PATH = ".github/workflows/release.yml";
/** verify's registry polls: this many reads, this far apart (about 300 s in all). */
const POLL_ATTEMPTS = 100;
const POLL_MS = Number(process.env.SECURITY_PUBLISH_POLL_MS ?? "3000");

function fail(lines: string[]): never {
  for (const line of lines) console.error(`  ✗ ${line}`);
  process.exit(1);
}

function outDir(): string {
  const dir = process.argv[3];
  if (!dir)
    fail(["usage: security-publish.ts <plan|pack|ahead|first-publish|publish|verify> <out-dir>"]);
  mkdirSync(dir, { recursive: true });
  return resolve(dir);
}

/**
 * The dispatched ref: main, or a release line (`./lib/release-ref.ts`, the one
 * anchored rule). Every other ref exits 1 before anything is asked or done.
 */
function dispatchedRef(): PublishRef {
  const ref = publishRef(process.env.GITHUB_REF);
  if (ref === null)
    fail([
      `GITHUB_REF ${JSON.stringify(process.env.GITHUB_REF ?? "")} is neither refs/heads/main nor a release line (${RELEASE_REF_SOURCE}); refusing`,
    ]);
  return ref;
}

async function plan(out: string): Promise<void> {
  const ref = dispatchedRef();
  const requested = parsePackageList(process.env.PACKAGES ?? "");
  const workspace = publishablePackages(REPO_ROOT, workspaceGlobs(REPO_ROOT));
  const registry = new Map<string, RegistryAnswer>();
  for (const name of registryQuestions(requested, workspace))
    registry.set(name, await askRegistry(REGISTRY, name, fetch));
  const rehearsal = process.env.DRY_RUN === "true";
  if (rehearsal)
    console.log(
      ref.kind === "main"
        ? "Dry run: a version equal to the registry's latest is accepted."
        : `Dry run: a version equal to the highest npm has in ${ref.line.major}.${ref.line.minor}.z is accepted.`,
    );
  const result = planSecurityPublish(requested, workspace, registry, { rehearsal, ref });
  if (!result.ok) {
    console.error(`Refusing to publish ${requested.join(" ") || "(nothing)"}:`);
    fail(result.refusals);
  }
  for (const p of result.packages)
    console.log(
      `  ✓ ${p.name} ${p.previous} → ${p.version}${p.tag === undefined ? "" : ` (dist-tag ${p.tag}, recomputed before publishing)`}`,
    );
  writeFileSync(join(out, "plan.json"), JSON.stringify(result.packages, null, 2));
}

async function firstPublish(): Promise<void> {
  const workspace = publishablePackages(REPO_ROOT, workspaceGlobs(REPO_ROOT));
  const registry = new Map<string, RegistryAnswer>();
  for (const p of workspace) registry.set(p.name, await askRegistry(REGISTRY, p.name, fetch));
  const unseen = firstPublishes(workspace, registry);
  if (unseen === null)
    fail([
      "the registry did not answer for every public package; refusing to guess whether one is a first publish",
    ]);
  if (unseen.length > 0)
    fail([
      ...unseen.map((name) => `${name} has never been published to npm`),
      "npm cannot trust a publisher for a name it has not got, so its trusted publish here would fail while its dependents publish",
      "Fix: the owner publishes each one by hand from a clean checkout of main (`pnpm publish --access public --no-git-checks` in its package directory, after a build; pnpm, not npm, rewrites workspace: dependencies),",
      "then adds its Trusted Publisher entry at npmjs.com (motebit/motebit, release.yml, environment npm-publish), then re-runs this run",
    ]);
  console.log(
    `  ✓ npm has seen all ${workspace.length} public package(s); no first publish in this train.`,
  );
}

async function ahead(): Promise<void> {
  const workspace = publishablePackages(REPO_ROOT, workspaceGlobs(REPO_ROOT));
  const registry = new Map<string, RegistryAnswer>();
  for (const p of workspace) registry.set(p.name, await askRegistry(REGISTRY, p.name, fetch));
  const list = packagesAhead(workspace, registry);
  if (list === null)
    fail([
      "the registry did not answer for every public package; refusing to guess whether anything is unpublished",
    ]);
  for (const entry of list) console.log(`  ↑ ${entry}`);
  console.log(`${list.length} public package(s) ahead of npm.`);
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `count=${list.length}\n`);
}

function pack(out: string): void {
  const planned = JSON.parse(readFileSync(join(out, "plan.json"), "utf8")) as PlannedPackage[];
  const artifacts: PackedArtifact[] = [];
  const problems: string[] = [];
  for (const p of planned) {
    const dest = join(out, "tarballs", p.name.replace("/", "__"));
    mkdirSync(dest, { recursive: true });
    execFileSync("pnpm", ["pack", "--pack-destination", dest], {
      cwd: join(REPO_ROOT, p.dir),
      stdio: ["ignore", "inherit", "inherit"],
    });
    const files = readdirSync(dest).filter((f) => f.endsWith(".tgz"));
    if (files.length !== 1) {
      problems.push(`${p.name}: expected one tarball, found ${files.length}`);
      continue;
    }
    const tarball = join(dest, files[0]!);
    const manifestText = execFileSync("tar", ["-xzOf", tarball, "package/package.json"], {
      encoding: "utf8",
    });
    const manifest = JSON.parse(manifestText) as { name?: string; version?: string };
    if (manifest.name !== p.name || manifest.version !== p.version)
      problems.push(
        `${p.name}: the tarball says ${manifest.name}@${manifest.version}, the plan says ${p.version}`,
      );
    if (manifestText.includes("workspace:"))
      problems.push(`${p.name}: the packed manifest still contains a workspace: range`);
    const integrity = `sha512-${createHash("sha512").update(readFileSync(tarball)).digest("base64")}`;
    console.log(`  ✓ ${p.name}@${p.version} ${integrity}`);
    artifacts.push({ name: p.name, version: p.version, tarball, integrity, previous: p.previous });
  }
  if (problems.length > 0) fail(problems);
  writeFileSync(join(out, "artifacts.json"), JSON.stringify(artifacts, null, 2));
}

async function publish(out: string): Promise<void> {
  const ref = dispatchedRef();
  const artifacts = JSON.parse(
    readFileSync(join(out, "artifacts.json"), "utf8"),
  ) as PackedArtifact[];
  const dryRun = process.env.DRY_RUN === "true";
  let steps: PublishStep[];
  if (ref.kind === "main") {
    steps = publishSteps(artifacts, dryRun);
  } else {
    // Recompute the tag (and what npm already has) from the registry NOW,
    // immediately before publishing; no clean answer, no publish.
    // A fresh read (full document, no-cache, a URL no cache has seen): a
    // cached answer that missed a just-published major must not pick the tag.
    const registry = new Map<string, RegistryAnswer>();
    for (const a of artifacts)
      registry.set(a.name, await askRegistry(REGISTRY, a.name, fetch, 20_000, { fresh: true }));
    const result = releasePublishSteps(artifacts, dryRun, ref.line, registry);
    if (!result.ok) {
      console.error("Refusing to publish (nothing was published):");
      fail(result.refusals);
    }
    steps = result.steps;
  }
  const lines: string[] = [];
  const tagged: { name: string; version: string; tag: string }[] = [];
  for (const step of steps) {
    const tag = step.tag === undefined ? "" : ` (dist-tag ${step.tag})`;
    if (step.kind === "skip") {
      console.log(`  - skipped ${step.reason}${tag}`);
      lines.push(`- \`${step.name}@${step.version}\` skipped: already on npm${tag}`);
      continue;
    }
    if (step.tag !== undefined) {
      console.log(`  → ${step.name}@${step.version} with --tag ${step.tag}`);
      // Recorded before the publish, so verify reads back exactly this tag.
      tagged.push({ name: step.name, version: step.version, tag: step.tag });
      writeFileSync(join(out, "tags.json"), JSON.stringify(tagged, null, 2));
    }
    execFileSync("npm", step.args, { stdio: "inherit" });
    lines.push(
      `- \`${step.name}@${step.version}\` ${dryRun ? "dry run passed" : "published"}${tag}`,
    );
  }
  if (dryRun)
    lines.push(
      "",
      "A dry run proves the plan, build, tests and pack. It uploads nothing, so the OIDC publish and the provenance attestation are proven only by a real publish.",
    );
  writeFileSync(join(out, "publish.md"), `${lines.join("\n")}\n`);
}

function npmDist(
  name: string,
  version: string,
): { integrity?: string; provenance: boolean; attestationsUrl?: string } | null {
  try {
    const out = execFileSync("npm", ["view", `${name}@${version}`, "dist", "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const dist = JSON.parse(out) as {
      integrity?: string;
      attestations?: { url?: string; provenance?: { predicateType?: string } };
    };
    return {
      integrity: dist.integrity,
      provenance: !!dist.attestations?.provenance?.predicateType,
      attestationsUrl: dist.attestations?.url,
    };
  } catch {
    return null;
  }
}

/** The provenance claims an attestation must make (rev 2.1 §8, L1); fail closed on any gap. */
async function provenanceClaimProblems(
  a: PackedArtifact,
  attestationsUrl: string | undefined,
): Promise<string[]> {
  const ref = process.env.GITHUB_REF;
  const commit = process.env.INPUT_SHA;
  if (!ref || !commit) return [`${a.name}@${a.version}: GITHUB_REF or INPUT_SHA is unset`];
  if (!attestationsUrl) return [`${a.name}@${a.version}: the registry names no attestations url`];
  // Polled like the integrity check: a transient error or a non-2xx (the
  // attestation can lag the publish) is retried up to the bound, then fails
  // closed. A 2xx answer is judged at once: a body that is not JSON, or
  // claims that do not name this build, fail immediately.
  let last = "never asked";
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, POLL_MS));
    let res: Response;
    try {
      res = await fetch(attestationsUrl, { signal: AbortSignal.timeout(20_000) });
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
      continue;
    }
    if (!res.ok) {
      last = `HTTP ${res.status}`;
      continue;
    }
    let doc: unknown;
    try {
      doc = JSON.parse(await res.text());
    } catch {
      return [`${a.name}@${a.version} provenance: the attestations document is not JSON`];
    }
    return provenanceProblems(doc, { ref, path: WORKFLOW_PATH, commit }).map(
      (p) => `${a.name}@${a.version} provenance: ${p}`,
    );
  }
  return [
    `${a.name}@${a.version} provenance: attestations unreadable after ${POLL_ATTEMPTS} reads (${last})`,
  ];
}

async function verify(out: string): Promise<void> {
  const ref = dispatchedRef();
  const artifacts = JSON.parse(
    readFileSync(join(out, "artifacts.json"), "utf8"),
  ) as PackedArtifact[];
  const problems: string[] = [];
  for (const a of artifacts) {
    let dist = null;
    for (let attempt = 0; attempt < 100; attempt++) {
      dist = npmDist(a.name, a.version);
      if (dist?.integrity) break;
      await new Promise((r) => setTimeout(r, POLL_MS));
    }
    if (!dist?.integrity) problems.push(`${a.name}@${a.version} is not served after 300s`);
    else if (dist.integrity !== a.integrity)
      problems.push(
        `${a.name}@${a.version} is served with ${dist.integrity}, but ${a.integrity} was packed`,
      );
    else if (!dist.provenance)
      problems.push(`${a.name}@${a.version} is served without a provenance attestation`);
    else {
      const claims = await provenanceClaimProblems(a, dist.attestationsUrl);
      if (claims.length > 0) problems.push(...claims);
      else
        console.log(
          `  ✓ ${a.name}@${a.version} served as packed, with provenance of ${process.env.GITHUB_REF} @ ${process.env.INPUT_SHA} (${WORKFLOW_PATH})`,
        );
    }
  }
  if (problems.length > 0) fail(problems);

  // A release line: npm's dist-tags must say what the publish step chose
  // (latest moved only when it should have; the legacy tag otherwise).
  if (ref.kind === "release") {
    const tagsFile = join(out, "tags.json");
    if (!existsSync(tagsFile))
      fail(["tags.json is missing: the publish step recorded no dist-tag"]);
    const tagged = JSON.parse(readFileSync(tagsFile, "utf8")) as {
      name: string;
      version: string;
      tag: string;
    }[];
    for (const t of tagged) {
      let last = "the registry never answered";
      let settled = false;
      for (let attempt = 0; attempt < 100 && !settled; attempt++) {
        const answer = await askRegistry(REGISTRY, t.name, fetch, 20_000, { fresh: true });
        if (answer.kind === "published") {
          const r = checkTagReadback(t.version, t.tag, answer.distTags, answer.versions);
          if (r.state === "wrong")
            fail([`${t.name}@${t.version}: ${r.reason}`, "Fix: move npm's dist-tags by hand now"]);
          if (r.state === "ok") settled = true;
          else last = r.reason;
        }
        if (!settled) await new Promise((r) => setTimeout(r, POLL_MS));
      }
      if (!settled) fail([`${t.name}@${t.version}: ${last} after 100 reads`]);
      console.log(`  ✓ ${t.name}@${t.version} is dist-tag ${t.tag} on npm, as chosen`);
    }
  }

  const project = mkdtempSync(join(tmpdir(), "security-publish-verify-"));
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "verify", private: true }));
  execFileSync(
    "npm",
    [
      "install",
      "--no-audit",
      "--no-fund",
      "--ignore-scripts",
      ...artifacts.map((a) => `${a.name}@${a.version}`),
    ],
    { cwd: project, stdio: "inherit" },
  );
  execFileSync("npm", ["audit", "signatures"], { cwd: project, stdio: "inherit" });
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  const out = outDir();
  if (mode === "plan") await plan(out);
  else if (mode === "pack") pack(out);
  else if (mode === "ahead") await ahead();
  else if (mode === "first-publish") await firstPublish();
  else if (mode === "publish") await publish(out);
  else if (mode === "verify") await verify(out);
  else
    fail([
      `unknown mode ${mode ?? "(none)"}; expected plan, pack, ahead, first-publish, publish or verify`,
    ]);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
