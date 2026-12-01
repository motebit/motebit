/**
 * Deployment parity check.
 *
 * Enforces six invariants across services that ship to production:
 *
 *   1. services/<svc>/fly.toml → .github/workflows/deploy-<app>.yml
 *      If a service declares a fly.toml with `app = "motebit-<name>"`, the
 *      matching deploy workflow must exist. Otherwise the service has no
 *      automated deploy path — drift visible only when operators notice
 *      stale production.
 *
 *   2. services/<svc>/fly.toml → services/<svc>/.env.example
 *      If the service is deployed, operators must be able to bring it up
 *      locally. .env.example is the canonical "which env vars does this
 *      service expect" document. Missing it = silent deploy-time bug for
 *      the next person who touches the service.
 *
 *   3. Every var named in .env.example must be read by service source
 *      (or, for a service that depends on @motebit/molecule-runner, by the
 *      runner's source — it reads MOTEBIT_UNIT_COST on the service's behalf).
 *      Catches stale .env.example files that reference env vars the
 *      service stopped reading (the exact shape of the web-search drift
 *      that motivated this gate: MOTEBIT_IDENTITY_PATH and
 *      MOTEBIT_PRIVATE_KEY_HEX survived in .env.example for months after
 *      the service migrated to bootstrapAndEmitIdentity).
 *
 *   4. Fly-deployed service that depends on @motebit/persistence must
 *      declare better-sqlite3 as a direct dependency.
 *      `@motebit/persistence` lists better-sqlite3 in optionalDependencies.
 *      `pnpm --filter <svc> deploy --prod` follows the service's own
 *      package.json — transitive optionalDependencies of workspace packages
 *      get dropped. Without a direct declaration, the native binding never
 *      ships and the service cannot open its database: since the
 *      fail-closed open (shared-database integrity, increment 0) there is no
 *      file-backed sql.js fallback, so `openMotebitDatabase` and
 *      `createMotebitDatabase` both refuse with a `native_unavailable`
 *      DatabaseOpenError and the service fails at boot. (Before that change
 *      the drop silently degraded the service to sql.js: WAL no-op,
 *      full-file rewrites — see drift-defenses #42.) Any fly-deployed
 *      relay-shaped service consumes this.
 *
 *   5. Every env var read in service source must appear in .env.example
 *      (symmetric inverse of rule 3). Catches the structural seed-coupling
 *      class where a relay-side env var (e.g. `FEATURED_SKILL_SUBMITTERS`)
 *      gates production behavior but operators have no in-repo signal that
 *      it exists, so deployment-rotation goes silently out of sync with
 *      whatever signing identity the published artifacts assume. Closes the
 *      direction `check-deploy-parity` already enforces in rule 3 from the
 *      other side: rule 3 catches stale-doc, rule 5 catches undocumented-read.
 *
 *   6. Fly-deployed service whose Dockerfile runs `pnpm … deploy` must
 *      `COPY packages/` into the build stage.
 *      The shared root pnpm-lock.yaml references workspace packages
 *      (`@motebit/wallet-solana@workspace:*`, etc.) regardless of which
 *      service is being built. pnpm's `deploy` step resolves the whole
 *      workspace graph against that lockfile, so the workspace packages
 *      must be present on disk — even for a service with no direct
 *      `@motebit/*` deps. A Dockerfile that copies only its own service dir
 *      resolves an empty workspace and dies with
 *      ERR_PNPM_WORKSPACE_PKG_NOT_FOUND at deploy time. This is the exact
 *      drift that took the embed service's deploy red: every sibling
 *      (summarize, read-url, research, web-search, code-review) copies
 *      packages/; embed had drifted to copying only services/embed/, and
 *      the break stayed latent until a lockfile regeneration re-triggered
 *      the deploy. Same `pnpm deploy` fragility family as rule 4.
 *
 * Services without a fly.toml are not deployed and are skipped entirely
 * (e.g. services/proxy ships via Vercel edge — a different deploy
 * pipeline, not a gap).
 *
 * Exit 1 on any violation.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");

interface Violation {
  service: string;
  detail: string;
}

/** Extract the fly app name from a fly.toml. Returns null if absent/malformed. */
function flyAppName(flyTomlPath: string): string | null {
  if (!existsSync(flyTomlPath)) return null;
  const src = readFileSync(flyTomlPath, "utf-8");
  const match = src.match(/^\s*app\s*=\s*["']([^"']+)["']/m);
  return match ? match[1] : null;
}

/** Parse `.env.example` and return the set of env var names declared. */
function parseEnvExample(path: string): Set<string> {
  const src = readFileSync(path, "utf-8");
  const names = new Set<string>();
  for (const line of src.split("\n")) {
    // Skip comments and blanks. Match KEY=value (value may be empty).
    const match = /^([A-Z][A-Z0-9_]*)\s*=/.exec(line.trim());
    if (match) names.add(match[1]);
  }
  return names;
}

/**
 * Return all env var names read in a service's source.
 *
 * Recognizes four shapes:
 *   - process.env.FOO
 *   - process.env["FOO"]
 *   - parseBoolEnv("FOO", ...) / parseIntEnv / parseFloatEnv / parseUsdMicroEnv (services/relay/src/env.ts helpers)
 *   - env.FOO / env["FOO"] — the INJECTED env source in a pure config builder
 *     (relay-config.ts `buildRelayConfigFromEnv(env, …)`). The builder reads
 *     the env through a parameter (default process.env) so effective config is
 *     unit-testable; the reads are real, just one indirection removed from
 *     `process.env`. SCREAMING_SNAKE-constrained so `env.foo`/`obj.envX` don't
 *     match.
 *
 * If a service introduces a new env-reading helper, extend the regex — the
 * gate's correctness depends on knowing every shape. Better to false-positive
 * (flag a stale var) than false-negative (let a real stale var pass).
 */
/** The runner every molecule service boots through (its env reads count for rule 3). */
const RUNNER_SRC = resolve(ROOT, "packages", "molecule-runner", "src");

function runsOnMoleculeRunner(serviceDir: string): boolean {
  const pkgPath = join(serviceDir, "package.json");
  if (!existsSync(pkgPath)) return false;
  const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
    dependencies?: Record<string, string>;
  };
  return pkg.dependencies?.["@motebit/molecule-runner"] != null;
}

function envVarsReadInSource(serviceDir: string): Set<string> {
  const names = new Set<string>();
  const directEnv = /process\.env(?:\.([A-Z][A-Z0-9_]*)|\[["']([A-Z][A-Z0-9_]*)["']\])/g;
  const helperEnv = /\bparse(?:Bool|Int|Float|UsdMicro)Env\s*\(\s*["']([A-Z][A-Z0-9_]*)["']/g;
  const injectedEnv = /\benv(?:\.([A-Z][A-Z0-9_]*)|\[["']([A-Z][A-Z0-9_]*)["']\])/g;

  function walk(dir: string): void {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const p = join(dir, entry);
      const st = readdirSafe(p);
      if (st === "dir") {
        if (entry === "__tests__" || entry === "node_modules" || entry === "dist") continue;
        walk(p);
      } else if (st === "file" && (entry.endsWith(".ts") || entry.endsWith(".tsx"))) {
        const src = readFileSync(p, "utf-8");
        let m: RegExpExecArray | null;
        directEnv.lastIndex = 0;
        while ((m = directEnv.exec(src)) !== null) {
          names.add(m[1] ?? m[2]);
        }
        helperEnv.lastIndex = 0;
        while ((m = helperEnv.exec(src)) !== null) {
          names.add(m[1]);
        }
        injectedEnv.lastIndex = 0;
        while ((m = injectedEnv.exec(src)) !== null) {
          names.add(m[1] ?? m[2]);
        }
      }
    }
  }
  function readdirSafe(p: string): "dir" | "file" | null {
    try {
      return readdirSync(p).length >= 0 ? "dir" : null;
    } catch {
      // Not a directory — probably a file. Cheap existence probe.
      return existsSync(p) ? "file" : null;
    }
  }

  walk(serviceDir);
  return names;
}

function listServices(): string[] {
  const servicesDir = resolve(ROOT, "services");
  return readdirSync(servicesDir).filter((entry) => {
    const p = join(servicesDir, entry);
    try {
      return readdirSync(p).length >= 0;
    } catch {
      return false;
    }
  });
}

function main(): void {
  const violations: Violation[] = [];
  const workflowsDir = resolve(ROOT, ".github/workflows");
  const workflows = new Set(readdirSync(workflowsDir));

  for (const svc of listServices()) {
    const serviceDir = resolve(ROOT, "services", svc);
    const flyToml = join(serviceDir, "fly.toml");
    const appName = flyAppName(flyToml);

    // Service does not deploy to Fly — out of scope (e.g. proxy → Vercel).
    if (!appName) continue;

    // Invariant 1: deploy workflow exists.
    // Convention: workflow name derives from the fly app short-name
    // (fly-app minus the "motebit-" prefix), not the directory. Most
    // services match both (directory "web-search" → app "motebit-web-search"
    // → workflow "deploy-web-search.yml"), but the sync relay is historically
    // deployed as "motebit-sync" from services/relay, and that shape is preserved.
    const shortName = appName.replace(/^motebit-/, "");
    const expectedWorkflow = `deploy-${shortName}.yml`;
    if (!workflows.has(expectedWorkflow)) {
      violations.push({
        service: svc,
        detail: `missing .github/workflows/${expectedWorkflow} — fly.toml declares app "${appName}" but no CI deploy workflow exists`,
      });
    }

    // Invariant 2: .env.example exists.
    const envExample = join(serviceDir, ".env.example");
    if (!existsSync(envExample)) {
      violations.push({
        service: svc,
        detail: `missing ${relative(ROOT, envExample)} — deployed services must document expected env vars for local bootstrap`,
      });
      continue; // Can't check invariant 3 without the file.
    }

    // Invariant 3: every var in .env.example is actually read.
    const declared = parseEnvExample(envExample);
    const read = envVarsReadInSource(join(serviceDir, "src"));
    // A molecule's process also runs @motebit/molecule-runner, which owns some
    // operator env on the service's behalf (MOTEBIT_UNIT_COST: the listing
    // price override, read and validated by the runner alone so a service's
    // price module cannot read the env — check-service-truth, R5). Such a var
    // documented in the service's .env.example is live, not stale. Rule 5
    // stays service-src-only: the runner's other knobs are not every
    // molecule's to document.
    const readAtRuntime = runsOnMoleculeRunner(serviceDir)
      ? new Set([...read, ...envVarsReadInSource(RUNNER_SRC)])
      : read;
    for (const name of declared) {
      if (!readAtRuntime.has(name)) {
        violations.push({
          service: svc,
          detail: `${relative(ROOT, envExample)} declares "${name}" but nothing in src${readAtRuntime !== read ? " (or the @motebit/molecule-runner it runs on)" : ""} reads process.env.${name} — stale doc`,
        });
      }
    }

    // Invariant 5: every env var read in src is declared in .env.example.
    // Symmetric inverse of #3. Catches the seed-coupling class where a
    // service reads an env var (e.g. `FEATURED_SKILL_SUBMITTERS`) that
    // gates production behavior, but operators have no in-repo signal it
    // exists. Deployment-time rotation silently desyncs from whatever
    // signing identity / external state the published artifacts assume.
    for (const name of read) {
      if (!declared.has(name)) {
        violations.push({
          service: svc,
          detail: `services/${svc}/src reads process.env.${name} but ${relative(ROOT, envExample)} doesn't declare it — operators won't know to set this when deploying or rotating; document the var with its rotation-coupling notes alongside the existing entries`,
        });
      }
    }

    // Invariant 4: persistence consumers must declare better-sqlite3 directly.
    // `@motebit/persistence` keeps better-sqlite3 in optionalDependencies; a
    // database FILE never falls back to sql.js (only `:memory:` may), so a
    // service without the native binding refuses to open its database at
    // boot. Fly-deployed services need the native binding to ship.
    // `pnpm deploy --prod` follows the service's direct
    // deps; transitive optional-of-workspace-dep drops. Direct declaration
    // is the single mechanism that guarantees the binding reaches the
    // runtime image.
    //
    // The trigger set includes @motebit/molecule-runner: every molecule
    // service opens a Motebit database through the runner's persistence
    // dependency, so the transitive drop hits them identically — the
    // 2026-07-08 archetype-arc review found all five marketplace services
    // exposed this way while only the relay (direct persistence dep) was
    // covered.
    const pkgJsonPath = join(serviceDir, "package.json");
    if (existsSync(pkgJsonPath)) {
      const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf-8")) as {
        dependencies?: Record<string, string>;
      };
      const deps = pkg.dependencies ?? {};
      const persistenceCarriers = ["@motebit/persistence", "@motebit/molecule-runner"];
      const carrier = persistenceCarriers.find((c) => c in deps);
      if (carrier != null && !("better-sqlite3" in deps)) {
        violations.push({
          service: svc,
          detail: `${relative(ROOT, pkgJsonPath)} depends on ${carrier} (a @motebit/persistence carrier) but does not declare "better-sqlite3" directly — \`pnpm deploy --prod\` will drop the native binding (it's an optionalDependency of persistence) and the service will refuse to open its database at boot (DatabaseOpenError native_unavailable — a database file never falls back to sql.js). Add \`"better-sqlite3": "^12.0.0"\` to this service's dependencies`,
        });
      }
    }

    // Invariant 6: Dockerfile workspace-context parity.
    // A service whose Dockerfile runs `pnpm … deploy` flattens its prod
    // closure against the shared root lockfile, which references workspace
    // packages (`@motebit/*@workspace:*`). pnpm resolves the whole workspace
    // graph, so packages/ must be on disk in the build stage or deploy dies
    // with ERR_PNPM_WORKSPACE_PKG_NOT_FOUND — even for a service with no
    // direct @motebit/* deps. (`package.json` matches `package` but not
    // `packages/`, so the COPY check won't false-pass on the manifest copy.)
    const dockerfile = join(serviceDir, "Dockerfile");
    if (existsSync(dockerfile)) {
      const df = readFileSync(dockerfile, "utf-8");
      const usesPnpmDeploy = /\bpnpm\b[^\n]*\bdeploy\b/m.test(df);
      const copiesPackages = /^\s*COPY\b[^\n]*\bpackages\//m.test(df);
      if (usesPnpmDeploy && !copiesPackages) {
        violations.push({
          service: svc,
          detail: `services/${svc}/Dockerfile runs \`pnpm … deploy\` but never copies packages/ into the build stage. The shared pnpm-lock.yaml references workspace packages (e.g. @motebit/wallet-solana@workspace:*), so \`pnpm deploy\` resolves an empty workspace and fails with ERR_PNPM_WORKSPACE_PKG_NOT_FOUND. Every sibling fly service copies packages/; add \`COPY packages/ packages/\` before the service COPY`,
        });
      }
    }
  }

  if (violations.length === 0) {
    console.log(
      `Deploy parity check passed — fly.toml ↔ deploy workflow ↔ .env.example ↔ source all aligned`,
    );
    return;
  }

  console.error(`Deploy parity violations (${violations.length}):\n`);
  let current = "";
  for (const v of violations) {
    if (v.service !== current) {
      current = v.service;
      console.error(`  [${v.service}]`);
    }
    console.error(`    ${v.detail}`);
  }
  console.error(
    "\nFix, by violation kind:\n" +
      "  • missing workflow — add the named .github/workflows/deploy-<app>.yml (mirror an existing\n" +
      "    deploy workflow), or rename services/<svc>/fly.toml's `app` to match an existing one.\n" +
      "  • stale doc — remove the dead var from services/<svc>/.env.example (nothing in src reads it),\n" +
      "    or restore the source read if it was dropped by mistake.\n" +
      "  • undocumented read — document the var in services/<svc>/.env.example with its rotation notes,\n" +
      "    alongside the existing entries.\n" +
      "\nDoctrine: a service that deploys must be deployable (workflow exists), bootstrappable (.env.example exists), and honestly documented (no stale env vars).",
  );
  process.exit(1);
}

main();
