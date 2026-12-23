/**
 * Gate effectiveness probe — every registered gate must actually fire.
 *
 * The drift-defense system has a subtle failure mode: a check script can sit
 * in `GATES` (scripts/check.ts), run during CI, exit 0 on every run, and
 * appear green — yet check nothing. That happened with `check-memory`, which
 * always exits 0 by design and silently no-ops on CI runners where its
 * user-local target path doesn't exist. Category error: advisory tool in a
 * hard-gate slot.
 *
 * Registry completeness (accounted for or not) doesn't catch this — a
 * misrouted entry looks identical to a correct one. The invariant we need
 * is stronger: *when the invariant a gate claims to defend is violated,
 * the gate must exit non-zero*.
 *
 * This probe runs each gate against a deliberately-broken fixture and
 * asserts it fails with a non-zero exit code. If a gate doesn't fail
 * under a known-bad input, it isn't a gate — it's decoration.
 *
 * ── How probes work ─────────────────────────────────────────────────────
 *
 * Each probe declares a `perturb()` function that:
 *   1. Writes a small known-violating fixture file into the repo.
 *   2. Returns a cleanup function that reverts the perturbation.
 *
 * The probe runner:
 *   1. Applies the perturbation.
 *   2. Runs the gate via `pnpm <script>`.
 *   3. Asserts the gate exited non-zero.
 *   4. Calls cleanup.
 *
 * Cleanup also runs on process exit / signal, so an interrupted probe
 * doesn't leave fixture files behind.
 *
 * ── Adding a new gate ───────────────────────────────────────────────────
 *
 * Add an entry to PROBES with a perturbation that is minimal, distinctive,
 * and reversible. Prefer creating a single fixture file with a clearly-
 * invalid shape over mutating existing code — fixtures are easier to clean
 * up and leave a cleaner git diff if anything goes wrong.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  writeFileSync,
  unlinkSync,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { resolve, dirname, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { failWithRepair, hasRepairInstruction } from "./lib/gate-report.js";
import { acquireGateLock } from "./lib/probe-lock.js";
import { gateArgv, resolveGateFiles } from "./lib/gate-launch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
/**
 * Each gate runs as `tsx <file>` directly (scripts/lib/gate-launch.ts). Probes
 * stay SERIAL: each one rewrites real files in this one working tree, so a
 * gate running beside another probe would read that probe's plant.
 */
const TSX_BIN = resolve(ROOT, "node_modules", ".bin", "tsx");

/** Distinctive prefix — any stray fixture file is easy to find and remove. */
const PROBE_PREFIX = "__gate_probe__";

interface Probe {
  /** Matches the `script` field of an entry in scripts/check.ts GATES. */
  script: string;
  /**
   * Extra args to forward. Must match the GATES entry's `args` so the probe
   * runs the gate in the same mode CI does (e.g. check-specs --strict).
   */
  args?: string[];
  /** What invariant this probe proves the gate enforces. */
  proves: string;
  /** Apply a violation; return a cleanup function that reverts it. */
  perturb: () => () => void;
  /**
   * Predicate: `true` means "the probe's gate has an escape hatch that is
   * currently active, so running the probe would test the escape rather than
   * the detection." When it returns `true`, the probe is skipped with an
   * explicit note — the caller sees `⚠ skipped (escape hatch active)` rather
   * than a silent pass. Used for check-api-surface during a pass where every
   * published package has a pending `major` changeset (the gate's intended
   * design: major changesets authorize API breaks).
   */
  skipWhen?: () => { skip: boolean; reason: string };
}

/**
 * Perturbations currently written to disk: absolute path → the exact bytes the
 * probe wrote. This gate mutates real files in place to inject a known
 * violation, so its verdict is only meaningful if those bytes are still on disk
 * when the gate runs. If something external (a concurrent build / typecheck /
 * formatter / a second invocation) rewrites a probe target mid-run, the gate
 * sees content it didn't inject and a "pass" means nothing — it would otherwise
 * be misreported as "the gate failed to catch a known violation." This registry
 * lets the runner detect that race and abort with an honest message instead.
 */
const activePerturbations = new Map<string, string>();

/**
 * Probe targets whose on-disk bytes no longer match what the probe wrote —
 * i.e. clobbered out from under the run. Empty in the normal isolated case.
 */
export function findClobberedPerturbations(): string[] {
  const clobbered: string[] = [];
  for (const [absolute, expected] of activePerturbations) {
    let actual: string | null = null;
    try {
      actual = readFileSync(absolute, "utf-8");
    } catch {
      actual = null; // deleted underneath us also counts as clobbered
    }
    if (actual !== expected) clobbered.push(relative(ROOT, absolute));
  }
  return clobbered;
}

/**
 * Write a fixture file and return a cleanup that removes it. If the file
 * already exists (unlikely — prefix guards against this), refuse to
 * clobber.
 */
export function writeFixture(relativePath: string, content: string): () => void {
  const absolute = resolve(ROOT, relativePath);
  if (existsSync(absolute)) {
    throw new Error(
      `probe refused to clobber existing file: ${relativePath}. Is a prior probe not cleaned up?`,
    );
  }
  writeFileSync(absolute, content);
  activePerturbations.set(absolute, content);
  return () => {
    activePerturbations.delete(absolute);
    if (existsSync(absolute)) unlinkSync(absolute);
  };
}

/**
 * Mutate an existing file and return a cleanup that restores the original
 * content. Used when a probe must modify a real config file (e.g. package.json)
 * rather than create a new file.
 */
function mutateFile(relativePath: string, mutate: (src: string) => string): () => void {
  const absolute = resolve(ROOT, relativePath);
  const original = readFileSync(absolute, "utf-8");
  const mutated = mutate(original);
  writeFileSync(absolute, mutated);
  activePerturbations.set(absolute, mutated);
  return () => {
    activePerturbations.delete(absolute);
    writeFileSync(absolute, original);
  };
}

export const PROBES: ReadonlyArray<Probe> = [
  {
    script: "check-doctrine-cited-constants",
    proves:
      "flags a doctrine doc citing a render constant that disagrees with creature.ts — here LIQUESCENTIA's transmission drifting off the code value (the 2026-07-25 DROPLET 0.98-vs-code-0.94 drift, whose wrong-direction 'fix' nearly merged)",
    perturb: () =>
      mutateFile("LIQUESCENTIA.md", (src) =>
        src.replace("Transmission at 0.94", "Transmission at 0.97"),
      ),
  },
  {
    script: "check-security-default-wiring",
    proves:
      "flags the relay config builder re-shadowing the federation discover-signature default with a hard-coded literal instead of the canonical DEFAULT_REQUIRE_DISCOVER_SIGNATURE constant (the #346 sunset-inert-in-prod regression)",
    perturb: () =>
      mutateFile("services/relay/src/relay-config.ts", (src) =>
        src.replace("DEFAULT_REQUIRE_DISCOVER_SIGNATURE,\n    env,", "false,\n    env,"),
      ),
  },
  {
    script: "check-routing-transcript-emission",
    proves:
      "flags the runtime WorkerSelector seam quietly dropping the produced-basis emitter (a refactor back to bare selectWorker stops minting transcripts and turns the probe's verify-if-present assertion silently vacuous)",
    perturb: () =>
      // Rename the call so the seam no longer routes through the emitter.
      // The gate scans textually; cleanup restores verbatim.
      mutateFile("packages/runtime/src/motebit-runtime.ts", (src) =>
        src.split("rankWorkersWithBasis(").join("rankWorkersWithBasisPROBE("),
      ),
  },
  {
    script: "check-surface-controller-adoption",
    proves:
      "flags a surface that re-forks an extracted controller locally while keeping the canonical import as decoration — here, the mobile MCP-manager adapter extending a local fork, with `McpManager` still imported from `@motebit/surface-kit` and named only in a type position (`typeof McpManager`). The gate must resolve references through the type checker, not match their text (#805)",
    perturb: () =>
      // Keep the import; swap the superclass for a local fork; leave the
      // canonical name in an erased position. Two lines, well under the
      // adapter's 60-line ceiling, so only the reference rule can catch it.
      // The gate reads the syntax tree (no build needed); cleanup restores
      // verbatim.
      mutateFile("apps/mobile/src/mcp-manager.ts", (src) => {
        const anchor = "export class MobileMcpManager extends McpManager {";
        if (!src.includes(anchor)) {
          throw new Error(`probe anchor not found in apps/mobile/src/mcp-manager.ts: ${anchor}`);
        }
        return src.replace(
          anchor,
          "class McpManagerFork { constructor(_deps: unknown) {} }\n" +
            "type _KeepCanonical = typeof McpManager;\n" +
            "export class MobileMcpManager extends McpManagerFork {",
        );
      }),
  },
  {
    script: "check-felt-interior-honesty",
    proves:
      "flags the owner-local consolidation mutation manifest no longer being stripped on relay sync ingress — the felt-interior privacy invariant (SyncEngine pushes ALL events; a sensitive event-payload field must be in redactSensitiveEvents). The `_PROBE` rename evades the word-boundary regex, so the gate sees redaction.ts no longer handling `mutation_manifest`.",
    perturb: () =>
      mutateFile("services/relay/src/redaction.ts", (src) =>
        src.split("mutation_manifest").join("mutation_manifest_PROBE"),
      ),
  },
  {
    script: "check-felt-interior-honesty",
    proves:
      'flags the OTHER arm — the projection minting a `verified` evidence VALUE (only the verifier may). Injecting `status: "verified",` into projectFeltConsolidation\'s region is the false-causal regression the discriminated evidence + resolver boundary exist to prevent.',
    perturb: () =>
      mutateFile("packages/panels/src/memory/felt-consolidation.ts", (src) =>
        src.replace(
          "const candidates: FeltCandidate[] = [];",
          'const candidates: FeltCandidate[] = [];\n  const _probe = { status: "verified", mutations: [] };\n  void _probe;',
        ),
      ),
  },
  {
    script: "check-accrual-basis-canonical",
    proves:
      'flags the produced-not-authored arm — an accrual-kind literal appearing in the model-facing loop (ai-core), the construction fingerprint that means the loop is minting a basis instead of threading one from the memory-graph accrual source. Injecting `"recalled_memory"` at the production site simulates a refactor that fabricates leverage from model output.',
    perturb: () =>
      mutateFile("packages/ai-core/src/loop.ts", (src) =>
        src.replace(
          "const recalledBasis = recalledMemoryBasis(queryEmbedding, relevantMemories);",
          'const recalledBasis = recalledMemoryBasis(queryEmbedding, relevantMemories);\n  const _probe = "recalled_memory";\n  void _probe;',
        ),
      ),
  },
  {
    script: "check-accrual-basis-canonical",
    proves:
      "flags the no-inward-aggregate arm — adding a `score` field to AccrualBasis re-introduces the gameable aggregate (a climbing leverage score) the felt family refuses. The gate scans the AccrualBasis interface body for any count/score/rate/streak field.",
    perturb: () =>
      mutateFile("packages/protocol/src/accrual.ts", (src) =>
        src.replace(
          "readonly sensitivity: SensitivityLevel;",
          "readonly sensitivity: SensitivityLevel;\n  readonly score: number;",
        ),
      ),
  },
  {
    script: "check-bond-address-binding",
    proves:
      "flags the load-bearing arm — removing the anti-sybil address-binding check from `verifyBondCommitment`. Replacing the `bonded_address !== base58btcEncode(...)` rejection with a no-op simulates a refactor that drops the binding, silently letting one wallet back unlimited identities. The gate scans the verifier body for the fail-closed comparison.",
    perturb: () =>
      mutateFile("packages/crypto/src/artifacts.ts", (src) =>
        src.replace(
          "if (commitment.bonded_address !== base58btcEncode(bondedKey)) return false;",
          "/* probe: binding check removed */",
        ),
      ),
  },
  {
    script: "check-bond-surface-honesty",
    proves:
      "flags the doc-anchor arm — removing the §7 'Surface honesty' interop law from spec/bond-v1.md. Phase-1 honesty (a bond is a signal, never recourse) is load-bearing; deleting the spec law that forbids secured/guaranteed/recourse framing simulates the rule being silently dropped. The gate also scans every user-facing surface for a bond token conjoined with a forbidden framing.",
    perturb: () =>
      mutateFile("spec/bond-v1.md", (src) =>
        src.replace("## 7. Surface honesty", "## 7. (removed)"),
      ),
  },
  {
    script: "check-sync-token-freshness",
    proves:
      "flags a web HTTP sync adapter regressed back to a static `authToken` (no `credentialSource`) — the exact 2026-06-15 staleness bug where a polling adapter handed a single 5-min JWT 403'd every relay request past minute 5. The fixture constructs `new HttpConversationSyncAdapter({ … authToken })` in apps/web/src, which the gate scans textually (no typecheck needed).",
    perturb: () =>
      writeFixture(
        `apps/web/src/${PROBE_PREFIX}stale_sync.ts`,
        'const x = new HttpConversationSyncAdapter({ baseUrl: "u", motebitId: "m", authToken: t });\nvoid x;\n',
      ),
  },
  {
    script: "check-browser-surface-buffer-polyfill",
    proves:
      "flags a Vite browser surface reaching @motebit/wallet-solana that lost the Buffer polyfill — the exact 2026-06-20 silent drift where apps/spatial shipped no polyfill and crashed at load in every browser. The fixture removes the `buffer` dependency from apps/spatial/package.json (one of the three required parts), which the gate detects by parsing the manifest.",
    perturb: () =>
      mutateFile("apps/spatial/package.json", (src) =>
        src.replace(/\s*"buffer":\s*"\^6\.0\.3",/, ""),
      ),
  },
  {
    script: "check-multihop-depth-single-site",
    proves:
      "flags a re-inlined settlement depth-limit comparison outside the canonical multihop-depth.ts (the recursion-safety invariant: the depth bound lives in exactly one place)",
    perturb: () =>
      writeFixture(
        `services/relay/src/${PROBE_PREFIX}reinlined_depth.ts`,
        // A re-inlined depth comparison in a non-test relay file. Numeric form so
        // the fixture needs no imports — the gate scans textually, not by typecheck.
        `export function probe(depth: number): boolean {\n  return depth > 10;\n}\n`,
      ),
  },
  {
    script: "check-coverage-config-present",
    proves:
      "flags a money/identity registry member whose declared coverage thresholds fall below its tier floor",
    perturb: () =>
      // Drop treasury-reconciliation's declared statements below the money floor
      // (90). The gate checks the DECLARED threshold against the floor, so no test
      // run is needed; cleanup restores the config verbatim.
      //
      // Matched by FIELD, never by value. This probe previously replaced the
      // literal `"statements: 90"`, and went vacuous the moment that package was
      // ratcheted 90 -> 100 (its measured coverage was already 100 on all four
      // axes): the replace matched nothing, the perturbation was a no-op, and the
      // gate honestly exited 0.
      //
      // That is the THIRD time a probe in this file has been coupled to a value
      // that legitimately moved — see the two prior forms recorded on the
      // check-coverage-graduation probe directly below. A threshold is supposed
      // to ratchet upward; a probe that breaks when it does is asserting the
      // opposite of the policy it defends.
      mutateFile("packages/treasury-reconciliation/vitest.config.ts", (src) =>
        src.replace(/statements:\s*\d+(?:\.\d+)?/, "statements: 50"),
      ),
  },
  {
    script: "check-coverage-graduation",
    proves:
      "flags a graduation commitment whose target_date has passed while its live coverage thresholds still fall short of the target — the raise-by promise rotting silently past its deadline",
    perturb: () =>
      // INJECT a synthetic broken commitment: an extra entry, past its
      // target_date, whose target sits above ANY possible live threshold
      // (101 on every axis; vitest thresholds top out at 100). The deadline
      // gate must fire on it: past target_date + target unmet. Cleanup
      // restores the manifest verbatim.
      //
      // Injected, never selected from the real entries. Three prior forms of
      // this probe went vacuous, each coupled to manifest data that
      // legitimately moved:
      //
      //   1. It back-dated core-identity by name, and proved nothing once
      //      that package graduated (2026-08-13) — entry present, targets met.
      //   2. It rewrote the shared literal "2026-09-30", and proved nothing
      //      once #589 re-baselined the ONLY still-gapped entry (verify) to
      //      2026-11-30 — the literal then matched only graduated records, so
      //      main went red on the push after the PR (the PR itself did not
      //      touch scripts/, so gate-effectiveness never ran on it).
      //   3. It back-dated whichever entries still had a gap, and had nothing
      //      to back-date once verify graduated (2026-10-31) and every entry
      //      met its target. Graduating every commitment is the policy
      //      SUCCEEDING; a probe that breaks when it does asserts the opposite
      //      of the policy it defends.
      //
      // The synthetic entry reuses a REAL package and its vitest config, so
      // the gate reads real live thresholds exactly as it does for every
      // entry: preferably one already in the manifest (a config the gate is
      // known to parse); when the manifest is empty, @motebit/crypto, which
      // is on the identity path by definition. Its `current` copies the
      // borrowed entry's so the probe adds no DRIFT noise of its own (in the
      // empty-manifest fallback the gate prints one DRIFT line, which never
      // affects its exit code).
      mutateFile("coverage-graduation.json", (src) => {
        type Axes = Record<"statements" | "branches" | "functions" | "lines", number>;
        type Entry = {
          package: string;
          vitest_config: string;
          current: Axes;
          target: Axes;
          target_date: string;
          rationale: string;
        };
        const manifest = JSON.parse(src) as { packages: Entry[] };
        const unreachable: Axes = { statements: 101, branches: 101, functions: 101, lines: 101 };
        const borrowed: Pick<Entry, "package" | "vitest_config" | "current"> = manifest
          .packages[0] ?? {
          package: "@motebit/crypto",
          vitest_config: "packages/crypto/vitest.config.ts",
          current: unreachable,
        };
        if (!existsSync(resolve(ROOT, borrowed.vitest_config))) {
          throw new Error(
            `check-coverage-graduation probe: borrowed vitest config ${borrowed.vitest_config} ` +
              "does not exist — point the probe's fallback at a real package's vitest.config.ts.",
          );
        }
        manifest.packages.push({
          package: borrowed.package,
          vitest_config: borrowed.vitest_config,
          current: { ...borrowed.current },
          target: unreachable,
          target_date: "2020-01-01",
          rationale: "check-gates-effective synthetic probe entry (restored after the run).",
        });
        return `${JSON.stringify(manifest, null, 2)}\n`;
      }),
  },
  {
    script: "check-money-identity-path-canonical",
    proves:
      "flags a stale registry entry (a member naming no real workspace package); the Amendment-2 fail-closed membership derivation is now unconditionally enforced too (issue #110 closed)",
    perturb: () =>
      // Inject a bogus member into the registry Map. The integrity check fails
      // because it names no real workspace package. Cleanup restores verbatim.
      mutateFile("scripts/money-identity-path.ts", (src) =>
        src.replace("new Map([", 'new Map([\n  ["@motebit/__gate_probe_stale__", "money"],'),
      ),
  },
  {
    script: "check-property-test-floor",
    proves:
      "flags a safety-critical-floor package whose package.json no longer declares the fast-check devDependency (the property-based / fuzz / mutation discipline regressed)",
    perturb: () =>
      // Strip fast-check from a listed floor package's devDependencies. The gate
      // requires every PACKAGES_REQUIRING_PROPERTY_TESTS entry to declare it AND
      // import it from a test; removing the devDep trips condition (a). Cleanup
      // restores the original package.json verbatim (formatting included).
      mutateFile("packages/virtual-accounts/package.json", (src) => {
        const pkg = JSON.parse(src) as { devDependencies?: Record<string, string> };
        if (pkg.devDependencies) delete pkg.devDependencies["fast-check"];
        return JSON.stringify(pkg, null, 2) + "\n";
      }),
  },
  {
    script: "check-wire-schema-parity-bites",
    proves:
      "flags a re-introduced cast on a parity value line that swallows the `never` a drifted parity check resolves to, re-inerting drift invariant #22 — here the LINE-SPLIT form (`true as\\n  _Alias`) that a naive single-line regex would miss",
    perturb: () =>
      // Re-add the forbidden cast in its line-split form — the variant a
      // line-by-line scan misses. The gate normalizes whitespace, so it must
      // still fire. No typecheck needed; cleanup restores verbatim.
      mutateFile("packages/wire-schemas/src/route-score.ts", (src) =>
        src.replace("forward: true,", "forward: true as\n    _ForwardCheck,"),
      ),
  },
  {
    script: "check-self-state-registry",
    proves:
      "flags a SELF_STATE_RENDERERS key with no matching SELF_STATE_FACETS entry (renderer-without-registry) — the drift where a new [Now]-block self-state facet ships without its registry entry, so its producer field / prompt clause / test are never enforced and it can confabulate un-grounded",
    perturb: () =>
      // Rename the `memory` renderer key so it no longer matches its registry
      // entry. Fires BOTH arms of the bidirectional check: `memory_..renamed`
      // is renderer-without-registry, and the now-orphaned `memory` registry
      // entry is registry-without-renderer. Textual scan only — no typecheck;
      // cleanup restores prompt.ts verbatim.
      mutateFile("packages/ai-core/src/prompt.ts", (src) =>
        src.replace('key: "memory",', `key: "memory_${PROBE_PREFIX}renamed",`),
      ),
  },
  {
    script: "check-service-primitives",
    proves: "flags a forbidden @motebit/encryption import inside a service",
    perturb: () =>
      writeFixture(
        `services/code-review/src/${PROBE_PREFIX}forbidden_import.ts`,
        // A forbidden package import. The gate scans service src/ recursively
        // and treats any non-test file's @motebit/encryption import as a
        // violation.
        `import { verifySignedToken } from "@motebit/encryption";\nvoid verifySignedToken;\n`,
      ),
  },
  {
    script: "check-app-primitives",
    proves: "flags a forbidden @motebit/protocol import inside an app",
    perturb: () =>
      writeFixture(
        `apps/inspector/src/${PROBE_PREFIX}forbidden_import.ts`,
        // Apps must consume the product vocabulary (@motebit/sdk), not the
        // protocol primitive directly.
        `import type { MotebitId } from "@motebit/protocol";\nexport type _Probe = MotebitId;\n`,
      ),
  },
  {
    script: "check-signed-artifact-verifiers",
    proves:
      "flags a new signed @motebit/protocol type (an exported type carrying a signature field) that is not classified in the verifier REGISTRY — i.e. a signed artifact added without a verifier-or-tracked-gap decision",
    perturb: () =>
      writeFixture(
        `packages/protocol/src/${PROBE_PREFIX}signed_artifact.ts`,
        // An exported signed artifact absent from the gate's REGISTRY. The
        // gate discovers any protocol type with a *signature field and
        // requires it be classified (verifier / within / gap); an unknown
        // one trips the "not classified" failure.
        [
          `// Probe fixture — an unregistered signed protocol artifact.`,
          `export interface ProbeUnregisteredSignedArtifact {`,
          `  motebit_id: string;`,
          `  signature: string;`,
          `}`,
          ``,
        ].join("\n"),
      ),
  },
  {
    script: "check-signed-artifact-consumed-verified",
    proves:
      "flags a relay inbound consumer that imports a signed-artifact verifier but loses the call — the require-but-not-verify incident (accept-migration imported-but-never-called verifyCredentialBundle, 2026-05-24). Renames the call so the import remains but no call site exists; Rule B (manifest-missing-call) fires.",
    perturb: () =>
      mutateFile("services/relay/src/migration.ts", (src) =>
        // The import line is `  verifyCredentialBundle,` (no paren) so only the
        // call `verifyCredentialBundle(` is renamed — import stays, call vanishes.
        src.replace(/verifyCredentialBundle\(/, "__probe_dropped_verifyCredentialBundle("),
      ),
  },
  {
    script: "check-affordance-routing",
    proves:
      "flags a UI handler that routes a capability-named prompt through handleSend (surface-determinism anti-pattern)",
    perturb: () =>
      writeFixture(
        `apps/web/src/ui/${PROBE_PREFIX}affordance_violation.ts`,
        // The gate forbids constructing a capability-naming prompt and
        // routing it through the AI loop. A surface affordance must call
        // `invokeCapability(name, args)` directly — see
        // `docs/doctrine/surface-determinism.md`.
        [
          `declare function handleSend(text: string): void;`,
          `export function onClick(url: string): void {`,
          `  handleSend(\`Delegate this review to a remote agent (required_capabilities: ["review_pr"]). PR: \${url}\`);`,
          `}`,
          ``,
        ].join("\n"),
      ),
  },
  {
    script: "check-deletion-routes-through-privacy",
    proves:
      "flags a UI memory-delete that bypasses the privacy layer's signed-cert path (sovereignty doctrine + retention-policy decision 5)",
    perturb: () =>
      writeFixture(
        `apps/web/src/ui/${PROBE_PREFIX}delete_bypass.ts`,
        // The gate forbids `<receiver>.memory.deleteMemory(` outside the
        // canonical implementation sites. Every user-driven memory delete
        // must exit through `runtime.privacy.deleteMemory(nodeId, "user_request")`
        // so the action is signed (mutable_pruning cert), audited, and
        // event-logged with `DeleteRequested`.
        [
          `declare const runtime: { memory: { deleteMemory: (id: string) => Promise<void> } };`,
          `export async function onClick(nodeId: string): Promise<void> {`,
          `  await runtime.memory.deleteMemory(nodeId);`,
          `}`,
          ``,
        ].join("\n"),
      ),
  },
  {
    script: "check-deploy-parity",
    proves: "flags an env var in .env.example that no source reads (rule 3)",
    perturb: () =>
      mutateFile(
        "services/code-review/.env.example",
        // Append an obviously-unused env var. The gate's env-name regex is
        // /^[A-Z][A-Z0-9_]*\s*=/ (conventional shell env vars) — so the name
        // MUST start with a capital letter or the line is ignored entirely,
        // which means no "stale declared var" violation would fire.
        // Distinctive middle-token for easy grep-and-grep-out if something
        // goes wrong.
        (src) => `${src}\nGATE_PROBE_UNUSED_VAR=never_read\n`,
      ),
  },
  {
    script: "check-deploy-parity",
    proves:
      "flags an env var read in service src that .env.example doesn't declare (rule 5 — the seed-coupling drift class)",
    perturb: () =>
      // Strip FEATURED_SKILL_SUBMITTERS from services/relay/.env.example.
      // services/relay/src/index.ts reads `process.env.FEATURED_SKILL_SUBMITTERS`
      // (the relay's skill-registry seed-coupling env var per memory
      // `skills_registry_seed_coupling`); rule 5 requires the read be
      // documented. Matches a multi-line block (header comment + blank
      // line + var declaration) so cleanup is unambiguous.
      mutateFile("services/relay/.env.example", (src) =>
        src.replace(
          /# COUPLED to the publishing identity[\s\S]*?FEATURED_SKILL_SUBMITTERS=\n?/,
          "",
        ),
      ),
  },
  {
    script: "check-deps",
    proves: "flags tsconfig references out of sync with package.json deps",
    perturb: () =>
      mutateFile(
        "packages/mcp-server/tsconfig.json",
        // Drop the @motebit/sdk tsconfig reference while keeping the
        // dependency in package.json. check-deps' "tsconfig references must
        // match production deps" rule should fire.
        (src) => src.replace(/\{\s*"path":\s*"\.\.\/sdk"\s*\},?\s*/, ""),
      ),
  },
  {
    script: "check-specs",
    // --strict flips check-specs from advisory to hard-fail. This must match
    // the `args` in the corresponding GATES entry (scripts/check.ts) — probe
    // and CI must run the gate in the same mode, or we're proving the wrong
    // thing. The category error we're defending against is: a soft-exit-0
    // script sitting in GATES pretending to be a gate.
    args: ["--strict"],
    proves: "flags a spec file that has zero implementation references (under --strict)",
    perturb: () =>
      writeFixture(
        `spec/${PROBE_PREFIX}orphan-v1.md`,
        // A spec file with a plausible schema identifier but no matching
        // implementation references anywhere in the tree.
        `# motebit/${PROBE_PREFIX}orphan@1.0\n\nOrphan spec — no implementation references.\n`,
      ),
  },
  {
    script: "check-changeset-discipline",
    proves: "flags a `major` changeset that lacks a non-empty ## Migration section",
    perturb: () =>
      writeFixture(
        // The gate reads .changeset/*.md, skipping README.md and CHANGELOG.md
        // only — our prefixed fixture is picked up like any pending changeset.
        `.changeset/${PROBE_PREFIX}major-no-migration.md`,
        // Frontmatter declares a `major` bump on a tracked published package.
        // Body contains nothing that looks like a ## Migration section, so the
        // gate's "every major must teach upgraders" invariant is violated.
        `---\n"@motebit/protocol": major\n---\n\nProbe-only major bump with no migration guide.\n`,
      ),
  },
  {
    script: "check-changeset-discipline",
    proves: "flags a changeset that mixes ignored and published package bumps",
    perturb: () =>
      writeFixture(
        // Same .changeset/*.md scan path as the major-bump probe above. This
        // probe asserts the third invariant the gate added 2026-04-30: a
        // single changeset must not bump an ignored package
        // (e.g. @motebit/runtime) alongside a published one (e.g. motebit).
        // The release CLI rejects mixed bumps at publish time; without this
        // probe the local gate could regress and we wouldn't know until the
        // Release workflow went red on the next ship.
        `.changeset/${PROBE_PREFIX}mixed-ignored-published.md`,
        `---\n"@motebit/runtime": patch\n"motebit": patch\n---\n\nProbe-only mixed changeset bumping both an ignored and a published package.\n`,
      ),
  },
  {
    script: "check-spec-coverage",
    // --strict is the gate's production mode (scripts/check.ts GATES). Probe
    // must match or we'd be proving the wrong mode.
    args: ["--strict"],
    proves:
      "flags a spec whose Wire format block names a type that @motebit/protocol does not export",
    perturb: () =>
      writeFixture(
        // A fixture spec with a `#### Wire format (foundation law)` block under
        // a `### X.Y — TypeName` heading whose identifier (`ProbeOnlyNonExported`)
        // does not appear in packages/protocol. The probe relies on the gate's
        // regex: the section heading declares the type; check-spec-coverage
        // asserts the protocol package exports it.
        `spec/${PROBE_PREFIX}coverage-v1.md`,
        `# motebit/${PROBE_PREFIX}coverage@1.0

## 1. ProbeArtifact

### 1.1 — ProbeOnlyNonExportedSymbol

#### Wire format (foundation law)

Probe-only artifact — \`ProbeOnlyNonExportedSymbol\` is not exported from \`@motebit/protocol\` by design so \`check-spec-coverage\` fails on this file.
`,
      ),
  },
  {
    script: "check-spec-wire-schemas",
    proves:
      "flags a spec wire-format type that has no matching <TypeName>Schema export from @motebit/wire-schemas (and no entry in WAIVERS)",
    perturb: () =>
      writeFixture(
        // Fixture spec with a `#### Wire format (foundation law)` block that
        // declares a type name (`ProbeOnlyUnschematizedType`) which has no
        // matching `ProbeOnlyUnschematizedTypeSchema` export in
        // @motebit/wire-schemas and no entry in the WAIVERS table.
        // check-spec-wire-schemas extracts the type name via the section
        // heading regex and asserts the schema-or-waiver pairing — the gate
        // fails because neither side exists.
        `spec/${PROBE_PREFIX}wire-schemas-v1.md`,
        `# motebit/${PROBE_PREFIX}wire-schemas@1.0

## 1. ProbeArtifact

### 1.1 — ProbeOnlyUnschematizedType

#### Wire format (foundation law)

Probe-only artifact — \`ProbeOnlyUnschematizedType\` has no matching schema in \`@motebit/wire-schemas\` and no entry in the gate's WAIVERS table by design, so \`check-spec-wire-schemas\` fails on this file.
`,
      ),
  },
  {
    script: "check-suite-declared",
    proves: "flags a Wire format block that declares `signature` but no `suite` field",
    perturb: () =>
      writeFixture(
        // A signed wire-format artifact in pseudo-TypeScript inside a code
        // block — the gate detects `signature` / `suite` field declarations in
        // both markdown tables and code blocks. By declaring `signature`
        // without `suite`, the gate's invariant-#11 rule fires.
        `spec/${PROBE_PREFIX}suite-declared-v1.md`,
        `# motebit/${PROBE_PREFIX}suite-declared@1.0

## 1. ProbeArtifact

#### Wire format (foundation law)

\`\`\`
ProbeArtifact {
  probe_id:   string      // arbitrary
  signature:  string      // signed but no suite — drift gate should catch this
}
\`\`\`
`,
      ),
  },
  {
    script: "check-suite-dispatch",
    proves:
      'flags an Ed25519 verify through WebCrypto (`crypto.subtle.verify({ name: "Ed25519" }, …)`) outside packages/crypto/src/suite-dispatch.ts — before, the gate matched only noble calls and scanned only part of packages/, so a WebCrypto Ed25519 caller in packages/runtime stayed green. The algorithm argument is resolved on the AST; ECDSA/RSA WebCrypto (hardware leaves) is not flagged. writeFixture-and-delete (no real file mutated).',
    perturb: () =>
      writeFixture(
        `packages/runtime/src/${PROBE_PREFIX}webcrypto_ed25519.ts`,
        'export async function probe(key: CryptoKey, sig: Uint8Array, data: Uint8Array): Promise<boolean> {\n  return crypto.subtle.verify({ name: "Ed25519" }, key, sig as BufferSource, data as BufferSource);\n}\n',
      ),
  },
  {
    script: "check-suite-dispatch",
    proves:
      'flags a NAMED @noble/ed25519 import used outside the dispatcher in a package the old scope never read (packages/runtime) — `import { verifyAsync } from "@noble/ed25519"`. writeFixture-and-delete (no real file mutated).',
    perturb: () =>
      writeFixture(
        `packages/runtime/src/${PROBE_PREFIX}noble_ed25519.ts`,
        'import { verifyAsync } from "@noble/ed25519";\nexport const probe = (sig: Uint8Array, msg: Uint8Array, pub: Uint8Array): Promise<boolean> =>\n  verifyAsync(sig, msg, pub);\n',
      ),
  },
  {
    script: "check-suite-dispatch",
    proves:
      "flags a direct @noble/ed25519 primitive call outside packages/crypto/src/suite-dispatch.ts (scope: packages/, apps/, services/)",
    perturb: () =>
      writeFixture(
        // Any .ts under packages/crypto/src/ (outside suite-dispatch.ts) that
        // contains the forbidden pattern `ed.verifyAsync` is a violation.
        // Use a non-top-level directory so it's picked up by the recursive
        // walk — `scan-dir/__probe.ts` would also work, but a top-level file
        // mirrors the way a real drift would appear in code review.
        `packages/crypto/src/${PROBE_PREFIX}primitive-leak.ts`,
        `// Probe-only file that leaks a primitive verify call.
// If check-suite-dispatch is working, it refuses to accept this file.
declare const ed: { verifyAsync(a: Uint8Array, b: Uint8Array, c: Uint8Array): Promise<boolean> };
declare const sig: Uint8Array;
declare const msg: Uint8Array;
declare const pub: Uint8Array;
export async function probeLeak(): Promise<boolean> {
  return ed.verifyAsync(sig, msg, pub);
}
`,
      ),
  },
  {
    script: "check-dist-smoke",
    proves:
      "flags a dist binary that fails to boot (bundling regression class: CJS-in-ESM, missing exports subpath, wrong runtime dep version)",
    perturb: () =>
      // Swap the CLI's real dist entry with a known-crashing one.
      // `process.exit(2)` is deterministic and distinct from the
      // accepted exit code (0) — the gate should flag exit 2 as a
      // non-match and fail. Cleanup restores the original dist on the
      // next tick so subsequent probes and tests see the real binary.
      mutateFile(
        "apps/cli/dist/index.js",
        () =>
          `#!/usr/bin/env node\nconsole.error("${PROBE_PREFIX}intentional crash for dist-smoke probe");\nprocess.exit(2);\n`,
      ),
  },
  {
    script: "check-api-surface",
    // Same no-rebuild shape as the protocol probe below: mutate the committed
    // baseline, leave dist/ untouched, so api-extractor's extracted surface
    // diverges. Requires packages/verifier/dist (pnpm build).
    proves:
      "tracks the pinned @motebit/verifier surface the first-party consumer codes against (docs/doctrine/agency-proof-integration.md) — before, verifier was absent from TRACKED, so adding a required parameter to `formatHuman` stayed green. Probe makes the committed verifier baseline's formatHuman signature diverge from the extracted surface; the gate must fire. byte-identical restoration via mutateFile.",
    perturb: () =>
      mutateFile("packages/verifier/etc/verifier.api.md", (src) =>
        src.replace(
          "export function formatHuman(result: VerifyResultWithBinding): string;",
          "export function formatHuman(result: VerifyResultWithBinding, extra: string): string;",
        ),
      ),
    skipWhen: () => scanChangesetsForMajor("@motebit/verifier"),
  },
  {
    script: "check-api-surface",
    // Requires packages/{protocol,crypto,sdk}/dist to exist so api-extractor
    // can read the .d.ts and produce etc/temp/*.api.md to diff against the
    // (mutated) baseline. Pre-push and the CI gate-effectiveness job run
    // `pnpm build` before this probe for exactly that reason — without dist/,
    // api-extractor errors on missing input and the probe would "pass" for
    // the wrong reason (non-zero exit without actually proving drift
    // detection).
    proves: "flags a committed baseline that diverges from the extracted API surface",
    perturb: () =>
      mutateFile(
        // Mutating the baseline (not the source) gives us a deterministic
        // divergence without a rebuild: dist/ is unchanged, so extractor
        // produces the current surface in etc/temp/, which now differs from
        // the doctored baseline. Assumes no pending `major` changeset for
        // @motebit/protocol — otherwise the gate would accept the diff as
        // declared-breaking and exit 0 (see check-api-surface.ts escape
        // hatch). If a real major is ever pending while this probe runs,
        // we skip the probe (see skipWhen below) rather than test the wrong
        // thing; returning ok=true on a skipped probe would be a false
        // positive ("gate is effective" when we proved nothing).
        "packages/protocol/etc/protocol.api.md",
        (src) => `// ${PROBE_PREFIX}injected drift marker\n${src}`,
      ),
    skipWhen: () => scanChangesetsForMajor("@motebit/protocol"),
  },
  {
    script: "check-docs-tree",
    proves:
      "flags an architecture.mdx package whose [Ln] layer tag diverges from scripts/check-deps.ts LAYER map",
    perturb: () =>
      // Mutate the `protocol` row's layer tag from [L0 · Apache-2.0] to
      // [L3 · Apache-2.0]. check-deps.ts pins @motebit/protocol at L0;
      // the probe makes the tree lie about the layer. The gate should
      // emit "protocol tagged L3 but check-deps.ts says L0" and exit 1.
      // A layer swap beats a package rename here — no filesystem
      // entries invented, no cross-section side effects, cleanup
      // restores byte-identical.
      mutateFile("apps/docs/content/docs/operator/architecture.mdx", (src) =>
        src.replace(
          "├── protocol/              [L0 · Apache-2.0]",
          "├── protocol/              [L3 · Apache-2.0]",
        ),
      ),
  },
  {
    script: "check-spec-permissive-boundary",
    proves:
      "flags a backticked callable in spec/*.md whose identifier is not exported from a permissive-floor package and not explicitly waived",
    perturb: () =>
      // Drop a fake camelCase callable reference into an existing spec. The
      // probe scans backticked `fooBar(...)` patterns, skips snake_case and
      // all-lowercase (SQL DDL + math notation), then asserts each remaining
      // identifier is either permissive-floor-exported or listed in
      // WAIVED_CALLABLES. A novel camelCase name like `probeOnlyBslSymbol`
      // satisfies neither and should flip the gate to exit 1 with a specific
      // diagnostic.
      writeFixture(
        `spec/${PROBE_PREFIX}bsl-leak-v1.md`,
        // Minimal spec-shaped fixture. The gate reads spec/*.md — any .md
        // file here is in scope. Body mentions a callable that only BSL
        // could plausibly own, and that no current spec has waived.
        `# motebit/${PROBE_PREFIX}bsl-leak@1.0\n\n` +
          `Probe-only spec. The call \`probeOnlyBslSymbol(arg)\` must trip check-spec-permissive-boundary.\n`,
      ),
  },
  {
    script: "check-privacy-ring",
    proves:
      "flags a surface app whose package.json drops one of the Ring 2 privacy-substrate packages (@motebit/event-log or @motebit/privacy-layer)",
    perturb: () =>
      // Remove `@motebit/event-log` from apps/web/package.json. The gate scans
      // each surface's deps + devDeps and asserts both Ring 2 packages are
      // declared; dropping one should emit a "missing-dep" finding and exit 1.
      // Web is the probe target — a fresh declaration hygienically matches the
      // other four surfaces. mutateFile restores byte-identical on cleanup.
      mutateFile("apps/web/package.json", (src) =>
        src.replace(/\s+"@motebit\/event-log":\s*"workspace:\*",/, ""),
      ),
  },
  {
    script: "check-readme",
    proves:
      "flags a README 'What you see:' block claim that disagrees with create-motebit / the CLI source-of-truth (here: the relay-registration line's tool count ↔ the scaffold's tools)",
    perturb: () =>
      // Rewrite the README's `Discovery: registered with relay (<n> tools)`
      // count to one the scaffold cannot produce. The gate's claim-4
      // assertion compares <n> with the number of tools create-motebit's
      // agent template writes (and the line with its emitter in
      // apps/cli/src/relay-registration.ts) — under the perturbation the
      // count disagrees and the gate fires.
      mutateFile("README.md", (src) =>
        src.replace(
          /^Discovery: registered with relay \(\d+ tools\)/m,
          "Discovery: registered with relay (999 tools)",
        ),
      ),
  },
  {
    script: "check-claude-md",
    proves:
      "flags a sub-CLAUDE.md file that exists on disk but is not referenced from root CLAUDE.md's per-directory doctrine index",
    perturb: () =>
      // Strip the `packages/protocol/CLAUDE.md` line out of root CLAUDE.md's
      // "Per-directory doctrine loads lazily" index. The file still exists on
      // disk; the index entry is gone. Direction 1 of the gate (every disk
      // CLAUDE.md must be referenced from root) should fire on the now-orphan
      // sub-doctrine. mutateFile restores byte-identical on cleanup.
      mutateFile("CLAUDE.md", (src) =>
        src.replace(/^- \[`packages\/protocol\/CLAUDE\.md`\][^\n]*\n/m, ""),
      ),
  },
  {
    script: "check-claude-md",
    proves:
      "flags a root index entry that balloons past the per-entry character cap — the always-loaded index drifting from a one-line hook into a mini-essay, paid as redundant tokens every session",
    perturb: () =>
      // Append distinctive padding to the evidence-provenance doctrine entry,
      // pushing it past the 800-char cap while leaving its link target intact.
      // The length arm should fire. mutateFile restores byte-identical on
      // cleanup; the `PROBE-ONLY` marker is trivially greppable if cleanup fails.
      mutateFile("CLAUDE.md", (src) =>
        src.replace(
          /^- \[`docs\/doctrine\/evidence-provenance\.md`\][^\n]*/m,
          (line) => `${line} PROBE-ONLY length-cap perturbation ${"x".repeat(260)}`,
        ),
      ),
  },
  {
    script: "check-gate-references",
    proves:
      "flags a `check-*` gate NAME asserted in an always-loaded CLAUDE.md that resolves to no gate on disk — the phantom-enforcement class, where the index claims an invariant is guarded and nothing guards it",
    perturb: () =>
      // Append an index line asserting a gate that does not exist, in the same
      // grammatical form the real claims use. The gate should fire on the
      // unresolvable name.
      //
      // The injected line MUST carry the `PROBE_PREFIX + "injected"` needle:
      // root CLAUDE.md is TRACKED, and `drainStalePerturbations` recovers a
      // tracked file only when an added line contains that needle. Without it,
      // a SIGKILL mid-probe would leave a phantom-gate assertion appended to
      // the one file that loads into every subsequent session — precisely the
      // poison this gate exists to prevent, written by its own probe.
      // "Greppable by a human" is the recovery model the drain replaced.
      mutateFile(
        "CLAUDE.md",
        (src) =>
          `${src}\n- ${PROBE_PREFIX}injected phantom entry. Gate check-probe-nonexistent-gate\n`,
      ),
  },
  {
    script: "check-root-workspace-deps",
    proves:
      "flags a root package.json `workspace:*` dependency pointing outside the trees the relay Dockerfile copies — the shape that froze production relay for four days while main stayed green",
    perturb: () =>
      // Reintroduce the exact 2026-07-31 defect: a root devDependency on
      // @motebit/research, which lives at services/research/ and is therefore
      // absent from the relay image slice. The gate should name the package,
      // its resolved directory, and the copied trees.
      mutateFile("package.json", (src) =>
        src.replace(
          /(\n\s*)"@motebit\/runtime": "workspace:\*",/,
          '$1"@motebit/research": "workspace:*",$1"@motebit/runtime": "workspace:*",',
        ),
      ),
  },
  {
    script: "check-prepush-subset",
    proves:
      "flags a pre-push phase with no CI counterpart — here the hook growing a `turbo run test:e2e` phase this gate cannot map to any CI step, the shape where a push is blocked locally for a reason CI never enforces",
    perturb: () =>
      // Insert a phase before the build. The line carries the drain needle so
      // an interrupted run is recovered from the tracked hook.
      mutateFile(".husky/pre-push", (src) =>
        src.replace(
          '  run_phase "build" pnpm build\n',
          `  run_phase "${PROBE_PREFIX}injected e2e" pnpm turbo run test:e2e\n  run_phase "build" pnpm build\n`,
        ),
      ),
  },
  {
    script: "check-prepush-subset",
    proves:
      "flags CI's sharded `test-coverage` leg narrowed to one fixed shard instead of its matrix value — the change that would make a dependent's failing test (skipped by the fast pre-push by design) CI-invisible too, i.e. untested anywhere",
    perturb: () =>
      mutateFile(".github/workflows/ci.yml", (src) =>
        src.replace(
          "run: pnpm test:coverage:shard --shard ${{ matrix.shard }} --manifest coverage/test-coverage-shard.json\n",
          `run: pnpm test:coverage:shard --shard 1/3 --manifest coverage/test-coverage-shard.json # ${PROBE_PREFIX}injected\n`,
        ),
      ),
  },
  {
    script: "check-prepush-subset",
    proves:
      "flags the `check` job's outcome verifier accepting a shard run where one package's vitest results file is missing — here the GREEN fixture's services/relay uploads no vitest-results.json, so the verifier must refuse it and the gate's green-fixture case goes RED",
    perturb: () =>
      mutateFile("scripts/lib/test-outcomes-fixture.ts", (src) =>
        src.replace(
          `"coverage-shard-0": { "services/relay": passingReport("services/relay") },`,
          `"coverage-shard-0": { "services/relay": { ...passingReport("services/relay"), results: null } }, // ${PROBE_PREFIX}injected`,
        ),
      ),
  },
  {
    script: "check-prepush-subset",
    proves:
      "flags the `check` job's outcome verifier accepting vitest results that report a failed test — here the GREEN fixture's numFailedTests flipped to 1 for every package, whatever any runner's exit code said",
    perturb: () =>
      mutateFile("scripts/lib/test-outcomes-fixture.ts", (src) =>
        src.replace(
          "      numFailedTests: 0,\n",
          `      numFailedTests: 1, // ${PROBE_PREFIX}injected\n`,
        ),
      ),
  },
  {
    script: "check-prepush-subset",
    proves:
      "flags the `check` job's outcome verifier accepting vitest results where every test was skipped — the `-t nomatch` shape (exit 0, success true, numTotalTests > 0, numPassedTests 0); here the GREEN fixture's numPassedTests set to 0 for every package, which a verifier counting numTotalTests alone passes",
    perturb: () =>
      mutateFile("scripts/lib/test-outcomes-fixture.ts", (src) =>
        src.replace(
          "      numPassedTests: 7,\n",
          `      numPassedTests: 0, // ${PROBE_PREFIX}injected\n`,
        ),
      ),
  },
  {
    script: "check-prepush-subset",
    proves:
      "flags a package with a test:coverage script that no CI shard runs — here packages/protocol losing its weight in scripts/test-coverage-shards.ts, so the computed assignment has nowhere to put it and CI's sharded suite would silently stop being every suite",
    perturb: () =>
      mutateFile("scripts/test-coverage-shards.ts", (src) =>
        src.replace(
          /\n  "packages\/protocol": \d+,\n/,
          `\n  // ${PROBE_PREFIX}injected: packages/protocol weight dropped\n`,
        ),
      ),
  },
  {
    script: "check-prepush-subset",
    proves:
      "flags ci.yml's GITHUB_TOKEN grant widened past the pinned `permissions: { contents: read }` — here `contents: write` plus an extra `pull-requests: write` scope, which would let PR-head code in any CI job push or comment",
    perturb: () =>
      mutateFile(".github/workflows/ci.yml", (src) =>
        src.replace(
          "\npermissions:\n  contents: read\n",
          `\npermissions:\n  contents: write # ${PROBE_PREFIX}injected\n  pull-requests: write\n`,
        ),
      ),
  },
  {
    script: "check-prepush-subset",
    proves:
      "flags a ci.yml job declaring its own `permissions:` — a job-level grant replaces the pinned top-level one for that job, so the pin would no longer be the whole authority. Perturbs `sibling-audit`, an UNPINNED job, so only the every-job permissions rule can catch it (on a counterpart job the job-key allowlist would fire anyway)",
    perturb: () =>
      mutateFile(".github/workflows/ci.yml", (src) =>
        src.replace(
          "  sibling-audit:\n",
          `  sibling-audit:\n    permissions: # ${PROBE_PREFIX}injected\n      contents: write\n`,
        ),
      ),
  },
  {
    script: "check-prepush-subset",
    proves:
      "flags a ci.yml expression outside the reviewed context allowlist — here `${{ secrets.TURBO_TOKEN }}` (a bare context reference, no function call, so only the context-path allowlist can catch it) in an unpinned job's step env, bypassing the event allowlist of the pinned workflow env",
    perturb: () =>
      mutateFile(".github/workflows/ci.yml", (src) =>
        src.replace(
          "      - name: Sibling boundary audit\n        env:\n          DIFF_BASE: ${{ github.event_name == 'merge_group' && github.event.merge_group.base_sha || format('origin/{0}', github.base_ref) }}\n",
          `      - name: Sibling boundary audit\n        env:\n          DIFF_BASE: \${{ github.event_name == 'merge_group' && github.event.merge_group.base_sha || format('origin/{0}', github.base_ref) }}\n          CTX: \${{ secrets.TURBO_TOKEN }} # ${PROBE_PREFIX}injected\n`,
        ),
      ),
  },
  {
    script: "check-prepush-subset",
    proves:
      "flags a ci.yml job calling a reusable workflow with `secrets: inherit` — every repo secret handed to it on every event, pull_request included",
    perturb: () =>
      mutateFile(".github/workflows/ci.yml", (src) =>
        src.replace(
          "\n  format:\n",
          `\n  reuse: # ${PROBE_PREFIX}injected\n    uses: ./.github/workflows/x.yml\n    secrets: inherit\n\n  format:\n`,
        ),
      ),
  },
  {
    script: "check-prepush-subset",
    proves:
      "flags the Turbo remote-cache token reaching `pull_request` CI again — TURBO_TOKEN back to a bare `${{ secrets.TURBO_TOKEN }}`, so PR-head code could upload cache artifacts a later main / merge-queue build restores",
    perturb: () =>
      mutateFile(".github/workflows/ci.yml", (src) =>
        src.replace(
          /\n  TURBO_TOKEN: .*\n/,
          `\n  TURBO_TOKEN: \${{ secrets.TURBO_TOKEN }} # ${PROBE_PREFIX}injected\n`,
        ),
      ),
  },
  {
    script: "check-prepush-subset",
    proves:
      "flags a CI counterpart that can no longer fail — `continue-on-error: true` on the `test:coverage` step (a shape the first, regex version of the gate let through): a counterpart step carries only name/run",
    perturb: () =>
      mutateFile(".github/workflows/ci.yml", (src) =>
        src.replace(
          "run: pnpm test:coverage:shard --shard ${{ matrix.shard }} --manifest coverage/test-coverage-shard.json\n",
          `run: pnpm test:coverage:shard --shard \${{ matrix.shard }} --manifest coverage/test-coverage-shard.json\n        continue-on-error: true # ${PROBE_PREFIX}injected\n`,
        ),
      ),
  },
  {
    script: "check-prepush-subset",
    proves:
      "flags a per-package turbo.json that re-enables caching for `test:coverage` (final cold review: CI's `turbo run test:coverage` then replays a stale pass after a test breaks, while every root-turbo.json check stays green) — resolved by `turbo --dry=json`, not read from the root file",
    perturb: () =>
      // A NEW untracked file whose name cannot carry the prefix (turbo reads
      // only `turbo.json`), so the drain needle rides in its content — the
      // drain removes an untracked file carrying it.
      writeFixture(
        "services/embed/turbo.json",
        `{"$schema":"https://turbo.build/schema.json#${PROBE_PREFIX}injected","extends":["//"],"tasks":{"test:coverage":{"dependsOn":[],"cache":true,"inputs":["package.json"]}}}\n`,
      ),
  },
  {
    script: "check-prepush-subset",
    proves:
      "flags the `check` job's outcome verifier accepting a suite that passed FEWER tests than its committed floor — here the GREEN fixture's apps/cli narrowed to 1 passing test (the single-file `test:coverage` shape: exit 0, success true, nothing skipped, and the fixture's coverage summary left untouched), which every rule but the test floor passes",
    perturb: () =>
      mutateFile("scripts/lib/test-outcomes-fixture.ts", (src) =>
        src.replace(
          `"apps/cli": passingReport("apps/cli"),`,
          `"apps/cli": { ...passingReport("apps/cli"), results: { ...passingReport("apps/cli").results, numTotalTests: 1, numPassedTests: 1 } }, // ${PROBE_PREFIX}injected`,
        ),
      ),
  },
  {
    script: "check-test-outcome-floors",
    proves:
      "flags a committed test floor lowered below its baseline with no allowedDecreases entry — here apps/cli's floor in scripts/test-outcome-floors.json dropped by one, the edit that would let a narrowed apps/cli suite pass the `check` verdict",
    perturb: () =>
      // JSON has no comments: the drain needle rides in an extra top-level
      // key the floors reader ignores.
      mutateFile("scripts/test-outcome-floors.json", (src) =>
        src
          .replace(/("apps\/cli": )(\d+)/, (_m, k: string, n: string) => `${k}${Number(n) - 1}`)
          .replace("{\n", `{\n  "${PROBE_PREFIX}injected": true,\n`),
      ),
  },
  {
    script: "check-turbo-global-deps",
    proves:
      "flags a root file packages read that turbo.json does not declare — here `tsconfig.base.json` dropped from globalDependencies, the shape where an edit to it replays every package's stale cached typecheck",
    perturb: () =>
      // Swap the entry for a needle-carrying one on the same line (JSON has no
      // comments; the drain recovers a tracked file by that needle).
      mutateFile("turbo.json", (src) =>
        src.replace('"tsconfig.base.json"', `"${PROBE_PREFIX}injected-dropped-tsconfig.base.json"`),
      ),
  },
  {
    script: "check-readme-bin-claims",
    proves:
      "flags an `npm i -g @motebit/<pkg>` invocation in any README.md / CLAUDE.md naming a workspace package whose package.json has no `bin` field",
    perturb: () =>
      // Write a probe README that tells the reader to globally-install
      // `@motebit/protocol` — a real workspace package with no `bin`
      // field. The gate should fire because the prose promises a binary
      // the package doesn't ship. Same shape as the verifier↔verify
      // 2026-04-09 swap that produced the original incident.
      writeFixture(
        `apps/web/src/${PROBE_PREFIX}README.md`,
        `# Probe README\n\nInstall: \`npm i -g @motebit/protocol\` and you will have a binary that does not exist.\n`,
      ),
  },
  {
    script: "check-credential-input-autofill",
    proves:
      'flags a `<input type="password">` in apps/**/*.html that is missing the autofill-suppression contract (autocomplete="off" + data-1p-ignore + data-lpignore) — the leak that let iCloud Passwords anchor over the creature\'s face',
    perturb: () =>
      // Write a probe HTML with a bare password input carrying none of the
      // three suppression attributes. The gate scans apps/**/*.html and should
      // fire, listing the field as missing all three. writeFixture cleans up.
      writeFixture(
        `apps/web/${PROBE_PREFIX}credential.html`,
        `<input type="password" id="probe" placeholder="probe" />\n`,
      ),
  },
  {
    script: "check-docs-cli-claims",
    proves:
      'flags a backtick-anchored `motebit <subcommand>` invocation in any in-scope doc whose subcommand has no `if (subcommand === "X")` arm in apps/cli/src/index.ts (the original incident: `motebit pair` in get-your-agent.mdx after the pairing protocol shipped only on desktop/mobile)',
    perturb: () =>
      // Write a probe README that tells the reader to run `motebit pair` —
      // the exact 2026-04-26 fabricated invocation. The CLI dispatcher has
      // no `pair` arm, so the gate should fire with `pair is not a CLI
      // subcommand`. writeFixture cleans the file up after the probe.
      writeFixture(
        `apps/web/src/${PROBE_PREFIX}README.md`,
        `# Probe README\n\nRun: \`motebit pair\` to invoke a subcommand that does not exist.\n`,
      ),
  },
  {
    script: "check-docs-slash-claims",
    proves:
      'flags a backtick-anchored `/<slash-command>` invocation in any in-scope doc whose word has no `{ usage: "/X…" }` entry in apps/cli/src/args.ts COMMANDS array',
    perturb: () =>
      // Write a probe README invoking `/fakeslash` — a slash command that
      // is not in the registry. The gate should fire with `/fakeslash is
      // not in the COMMANDS array`. writeFixture cleans the file up
      // after the probe.
      writeFixture(
        `apps/web/src/${PROBE_PREFIX}README.md`,
        `# Probe README\n\nType \`/fakeslash\` to invoke a slash command that does not exist.\n`,
      ),
  },
  {
    script: "check-docs-quickstart-runs",
    proves:
      "flags a Quickstart snippet that runs but no longer produces the documented result — here the EXACT historical bug: computing result_hash over the JSON-quoted result (the canonicalSha256-of-a-string trap) instead of the raw string, so under strictHashBinding the receipt verifies `valid: false` and the gate's required `valid: true` line is absent. The receipt-is-a-signed-lie failure the executable gate exists to catch",
    perturb: () =>
      // Mutate the canonical Quickstart's result_hash to hash JSON.stringify(result)
      // (adds quotes → result_hash !== SHA-256(result)) — the literal recipe bug
      // that shipped to a cold integrator. The snippet still runs, but strict
      // verification now fails, so the gate no longer sees "valid: true" and fires.
      // Only the result_hash call is targeted (encode(result)), not prompt_hash
      // (encode(prompt)). mutateFile restores quickstart.mdx verbatim.
      mutateFile("apps/docs/content/docs/developer/quickstart.mdx", (src) =>
        src.replace(
          "await hash(new TextEncoder().encode(result))",
          "await hash(new TextEncoder().encode(JSON.stringify(result)))",
        ),
      ),
  },
  {
    script: "check-docs-default-models",
    proves:
      "flags a stale Claude default-model literal in any in-scope doc — the exact 2026-04-27 incident where docs pinned `claude-sonnet-4-5-20250929` after the production default in apps/cli/src/args.ts moved to `claude-sonnet-4-6`",
    perturb: () =>
      // Write a probe README pinning the previous Sonnet model in a
      // default-context shape (`default_model: "claude-sonnet-4-5-20250929"`).
      // The gate should fire with `stale: claude-sonnet-4-5-...; canonical:
      // claude-sonnet-4-6`. writeFixture cleans the file up after the probe.
      writeFixture(
        `apps/web/src/${PROBE_PREFIX}README.md`,
        `# Probe README\n\nSet \`default_model: "claude-sonnet-4-5-20250929"\` to pin the previous default.\n`,
      ),
  },
  // check-model-picker-canonical — one probe per evasion row the #654 cold
  // review found exiting 0 against the first (context-pattern) version. Each
  // is a fixture the deny-by-default token scan must see. Ids assembled from
  // pieces that never spell "claude" beside a quote are out of the scan's
  // reach by design and are proven by the per-surface settings tests.
  ...(
    [
      [
        "concatenation across lines",
        "apps/web/src/ui/__P__concat.ts",
        'export const M =\n  "claude-" +\n  "sonnet-5";\n',
      ],
      [
        "template literal",
        "apps/web/src/ui/__P__tpl.ts",
        "export const m = (t: string) => `claude-${t}`;\n",
      ],
      [
        "array.join",
        "apps/web/src/ui/__P__join.ts",
        'export const M = ["claude", "sonnet", "5"].join("-");\n',
      ],
      [
        "UPPERCASE id",
        "apps/web/src/ui/__P__upper.ts",
        'export const M = "CLAUDE-SONNET-5".toLowerCase();\n',
      ],
      [
        "legacy id shape",
        "apps/web/src/ui/__P__legacy.ts",
        'export const M = "claude-3-5-sonnet-20241022";\n',
      ],
      [
        "unquoted HTML attribute",
        "apps/web/src/ui/__P__attr.html",
        "<option value=claude-sonnet-5>Sonnet</option>\n",
      ],
      ["HTML text content", "apps/web/src/ui/__P__text.html", "<option>claude-sonnet-5</option>\n"],
      [
        "apps/*/public/*.html",
        "apps/web/public/__P__.html",
        '<option value="claude-opus-4-7">Opus</option>\n',
      ],
      [".mjs under src", "apps/web/src/ui/__P__.mjs", 'export const M = "claude-opus-4-7";\n'],
      [".json under src", "apps/web/src/ui/__P__.json", '{ "model": "claude-opus-4-7" }\n'],
      [".ts at an app root", "apps/web/__P__root.ts", 'export const M = "claude-opus-4-7";\n'],
      [".mdx docs", "apps/docs/content/docs/__P__.mdx", "Pick `claude-opus-4-7` for depth.\n"],
      [
        'id after " // " in a string',
        "apps/web/src/ui/__P__slash.ts",
        'export const M = "see // claude-opus-4-7";\n',
      ],
      // #654 cold review R2 item 5: encodings that spell the id without the
      // bytes sitting on one physical line.
      [
        "string continuation (line ending in a backslash)",
        "apps/web/src/ui/__P__cont.ts",
        'export const M = "claude-\\\nsonnet-5";\n',
      ],
      ["\\u escape", "apps/web/src/ui/__P__uesc.ts", 'export const M = "\\u0063laude-sonnet-5";\n'],
      ["\\x escape", "apps/web/src/ui/__P__xesc.ts", 'export const M = "\\x63laude-opus-4-7";\n'],
      [
        "HTML numeric entity",
        "apps/web/src/ui/__P__ent.html",
        '<option value="&#99;laude-opus-4-7">Opus</option>\n',
      ],
      // #654 cold review R3: zero-padded escapes and `;`-free numeric refs.
      [
        "zero-padded \\u{} escape",
        "apps/web/src/ui/__P__upad.ts",
        'export const M = "\\u{0000063}laude-sonnet-5";\n',
      ],
      [
        "zero-padded decimal entity",
        "apps/web/src/ui/__P__dpad.html",
        '<option value="&#0000000099;laude-sonnet-5">S</option>\n',
      ],
      [
        "zero-padded hex entity",
        "apps/web/src/ui/__P__xpad.html",
        '<option value="&#x00000063;laude-sonnet-5">S</option>\n',
      ],
      [
        "decimal entity without ;",
        "apps/web/src/ui/__P__nosemi.html",
        '<option value="&#99laude-sonnet-5">S</option>\n',
      ],
      [
        "hyphen entity without ;",
        "apps/web/src/ui/__P__hyph.html",
        '<option value="claude&#45sonnet-5">S</option>\n',
      ],
      // #654 lane split: identity escapes (a backslash before a char with no
      // escape meaning — node and tsc --strict read `\-` as `-`) and legacy
      // octal escapes (sloppy-mode .js / inline <script>).
      [
        "identity escape",
        "apps/web/src/ui/__P__ident.ts",
        'export const M = "claude\\-opus-5-5";\n',
      ],
      ["legacy octal escape", "apps/web/src/ui/__P__octal.js", 'var M = "\\143laude-opus-5-5";\n'],
    ] as const
  ).map(([row, file, body]): Probe => ({
    script: "check-model-picker-canonical",
    proves: `flags a hand-copied Claude model id smuggled past the first version via ${row} (#654 cold review C4 evasion row) — deny-by-default token scan over every apps/ file`,
    perturb: () => writeFixture(file.replace("__P__", PROBE_PREFIX), body),
  })),
  {
    script: "check-model-picker-canonical",
    proves:
      "an allowlist exemption is per (file, exact token), never per line — appending a stale picker id to a line that carries an allowlisted test-fixture id still fires (#654 cold review C4: the line-substring allowlist passed this)",
    perturb: () =>
      mutateFile("apps/cli/src/__tests__/bare-command-routing.test.ts", (src) =>
        src.replace(
          'detectShellInvocation("motebit --model=claude-opus-5")).toContain(TEACH);',
          'detectShellInvocation("motebit --model=claude-opus-5")).toContain(TEACH); const STALE = "claude-opus-4-7";',
        ),
      ),
  },
  {
    script: "check-model-picker-canonical",
    proves:
      "docs picker arm: the docs pages + llms*.txt follow ANTHROPIC_PICKER — moving the strongest row to `claude-fable-5-1` while the docs still name `claude-opus-5-5` fires (#654 cold review of 27814cf: this mutation left every gate green while the allowlist claimed the docs were kept in sync)",
    perturb: () =>
      mutateFile("packages/sdk/src/models.ts", (src) =>
        src.replace('{ id: "claude-opus-5-5", label', '{ id: "claude-fable-5-1", label'),
      ),
  },
  {
    script: "check-model-picker-canonical",
    proves:
      "flags a hand-copied Anthropic model option list in app surface source — the exact #654 incident where web's BYOK <select> offered Opus 4.7 / Sonnet 4.6 after Opus 5.5 / Sonnet 5 shipped, because the list was typed into index.html instead of rendered from @motebit/sdk ANTHROPIC_PICKER",
    perturb: () =>
      writeFixture(
        `apps/web/src/ui/${PROBE_PREFIX}picker.ts`,
        `export const OPTIONS = \`<option value="claude-opus-4-7">Claude Opus 4.7 — most capable</option>\n<option value="claude-sonnet-4-6" selected>Claude Sonnet 4.6 — recommended</option>\`;\n`,
      ),
  },
  {
    script: "check-public-fee-claims",
    proves:
      "flags a public surface claiming a fee-free settlement — the exact 2026-05-30 #125 incident where README/docs/llms said P2P settlement charges 'zero fees' after Arc 2 shipped the 5% P2P fee leg. Rule B fires on a line conjoining a settlement/P2P context with a fee-exemption phrase.",
    perturb: () =>
      // The gate scans apps/docs/content MDX (among README/DOCTRINE/llms). Drop
      // a fixture page replaying the verbatim pre-#125 stale claim — a P2P
      // settlement context plus "zero fees". writeFixture cleans it up.
      writeFixture(
        `apps/docs/content/${PROBE_PREFIX}fee-claim.mdx`,
        `# Probe\n\nP2P: delegator sends USDC directly to the worker's wallet when trust is high enough — zero fees, relay records the audit trail.\n`,
      ),
  },
  {
    script: "check-license-doc-sync",
    proves:
      "flags a permissive-package directory present in the canonical license-field-derived set but missing from CONTRIBUTING.md's § License permissive-floor list",
    perturb: () =>
      // Drop `packages/crypto-android-keystore/` from CONTRIBUTING.md's
      // permissive-floor inline list — the exact 2026-04-26 drift the
      // gate was built to catch. The package's package.json declares
      // license: "Apache-2.0" so the canonical set still contains it;
      // the prose siblings should match. Direction: missing-from-prose
      // fires `missing entry: packages/crypto-android-keystore`.
      mutateFile("CONTRIBUTING.md", (src) =>
        src.replace("`packages/crypto-android-keystore/`, ", ""),
      ),
  },
  {
    script: "check-liquescent-ontology",
    proves:
      "flags an ontological `glass droplet` claim in any in-scope doc/code — the Layer 1 ontology drift the 2026-05-17 correction protects against (body is liquescent, not glass; optics borrowed only). Same drift class as pass 2's audit findings before pass 3's inversion.",
    perturb: () =>
      // Write a probe README containing the exact Layer 1 ontology
      // phrase the gate forbids — `glass droplet` referring to the
      // motebit. The gate should fire with the canonical violation
      // message naming the body as liquescent, not glass. writeFixture
      // cleans up after the probe.
      writeFixture(
        `apps/web/src/${PROBE_PREFIX}README.md`,
        `# Probe README\n\nThe motebit is a glass droplet that breathes.\n`,
      ),
  },
  {
    script: "check-tsup-define-conventions",
    proves:
      "flags a `__<NAME>_VERSION__` constant in any tsup.config.ts whose value reads from a package name that doesn't match the constant name — the exact misnamed-constant pattern that produced the create-motebit@1.1.0 scaffold-pin bug",
    perturb: () =>
      // Re-introduce the original bug shape: change __SDK_VERSION__ to
      // read from "@motebit/crypto" instead of "@motebit/sdk". The gate
      // should fire with: expected the value to reference "@motebit/sdk".
      // mutateFile restores byte-identical on cleanup.
      mutateFile("packages/create-motebit/tsup.config.ts", (src) =>
        src.replace(
          'readPkgVersion("@motebit/sdk")',
          'readPkgVersion("@motebit/crypto-DELIBERATE-PROBE")',
        ),
      ),
  },
  {
    script: "check-scene-primitives",
    proves:
      "flags an inline scene primitive in an app — imports `three` AND registers a SpatialExpression kind outside @motebit/render-engine",
    perturb: () =>
      // The gate's two-condition heuristic: a file under apps/*/src/ that
      // both imports `three` AND calls registerSpatialDataModule is an
      // inline scene primitive and should have moved to render-engine.
      // This fixture satisfies both conditions.
      writeFixture(
        `apps/web/src/${PROBE_PREFIX}inline_scene_primitive.ts`,
        `import * as THREE from "three";\nimport { registerSpatialDataModule } from "@motebit/render-engine";\nconst _probe = new THREE.Group();\nvoid _probe;\nregisterSpatialDataModule({ kind: "satellite", name: "__probe__" });\n`,
      ),
  },
  {
    script: "check-retrieval-primitives",
    proves:
      "flags inline retrieval scoring — similarity + confidence + sort in one file outside @motebit/memory-graph",
    perturb: () =>
      // Three-predicate heuristic: similarity, confidence, sort/rerank
      // all present. This fixture reinvents memory ranking inline — the
      // exact drift the gate exists to catch.
      writeFixture(
        `apps/web/src/${PROBE_PREFIX}inline_retrieval_scoring.ts`,
        `interface Node { similarity: number; confidence: number }\nexport function rankInline(nodes: Node[]): Node[] {\n  return nodes\n    .map((n) => ({ ...n, score: n.similarity * 0.6 + n.confidence * 0.4 }))\n    .sort((a, b) => b.score - a.score);\n}\n`,
      ),
  },
  {
    script: "check-reputation-primitives",
    proves:
      "flags inline reputation scoring — Math.exp(-…) decay + interaction_count/volumeScore without importing the canonical computeReputationScore",
    perturb: () =>
      // Fixture matches the three-condition heuristic: decay signature +
      // volume sub-score + no canonical import. Exactly the shape
      // apps/inspector/TrustPanel (then apps/admin) had before the fix
      // that precipitated this gate.
      writeFixture(
        `apps/web/src/${PROBE_PREFIX}inline_reputation.ts`,
        `export function reputationProbe(r: { interaction_count: number; last_seen_at: number }): number {\n  const volumeScore = Math.min(r.interaction_count / 50, 1.0);\n  const recency = Math.exp(-(Date.now() - r.last_seen_at) / 1000);\n  return (volumeScore + recency) / 2;\n}\n`,
      ),
  },
  {
    script: "check-notability-primitives",
    proves:
      "flags inline notability scoring — computeDecayedConfidence + two-of-{edgeCount, isolated, orphan, ConflictsWith} without importing the canonical rankNotableMemories",
    perturb: () =>
      // Fixture matches the heuristic: decay-math + two isolation signals
      // + no canonical import. Exactly the shape the reflection engine's
      // buildAuditSummary carried before the notability primitive landed.
      writeFixture(
        `apps/web/src/${PROBE_PREFIX}inline_notability.ts`,
        `import { computeDecayedConfidence } from "@motebit/memory-graph";\nimport type { MemoryNode, MemoryEdge } from "@motebit/sdk";\nimport { RelationType } from "@motebit/sdk";\nexport function notabilityProbe(node: MemoryNode, edges: MemoryEdge[]): number {\n  const edgeCount = edges.filter((e) => e.source_id === node.node_id).length;\n  const isolated = edgeCount === 0;\n  const hasConflict = edges.some((e) => e.relation_type === RelationType.ConflictsWith);\n  const decayed = computeDecayedConfidence(node.confidence, node.half_life, Date.now() - node.created_at);\n  return (isolated ? decayed : 0) + (hasConflict ? decayed : 0);\n}\n`,
      ),
  },
  {
    script: "check-trust-propagation-primitives",
    proves:
      "flags inline trust propagation — credential-vocabulary + issuerTrust × weight aggregation over a loop of credentials without importing the canonical propagateTrust",
    perturb: () =>
      // Fixture matches the three-condition heuristic: credential-graph
      // vocabulary (≥2 of credentialSubject/issuer/VC_TYPE_REPUTATION/did:key),
      // getIssuerTrust × weight in an aggregation loop, and no canonical
      // import. This is the shape a caller would write if they tried to
      // implement multi-hop trust lookup themselves instead of asking
      // the market package for it.
      writeFixture(
        `apps/web/src/${PROBE_PREFIX}inline_trust_propagation.ts`,
        `interface Cred { issuer: string; credentialSubject: { id: string; success_rate: number } }\nexport function aggregate(credentials: Cred[], getIssuerTrust: (did: string) => number): Map<string, number> {\n  const out = new Map<string, number>();\n  for (const vc of credentials) {\n    const issuerTrust = getIssuerTrust(vc.issuer);\n    const weight = vc.credentialSubject.success_rate;\n    const score = issuerTrust * weight;\n    const prev = out.get(vc.credentialSubject.id) ?? 0;\n    if (score > prev) out.set(vc.credentialSubject.id, score);\n  }\n  return out;\n}\n`,
      ),
  },
  {
    script: "check-spec-impl-coverage",
    proves:
      "flags a new Stable spec that no package declares via motebit.implements (uncovered-spec violation)",
    perturb: () =>
      // Fixture: a minimally-valid Stable spec that no package has
      // declared in its motebit.implements array. The gate's second
      // invariant (every Stable spec has ≥1 declarer) should fire.
      writeFixture(
        `spec/${PROBE_PREFIX}uncovered-v1.md`,
        `# motebit/probe-uncovered@1.0\n\n**Status:** Stable  \n**Version:** 1.0\n\nProbe fixture for check-spec-impl-coverage — intentionally uncovered.\n`,
      ),
  },
  {
    script: "check-disambiguation-primitives",
    proves:
      "flags an inline `.find(c => c.title.toLowerCase().includes(keyword))` referent pick without importing matchOrAsk",
    perturb: () =>
      // Fixture matches the ADHOC_PICK signature: a find-based lookup
      // using .toLowerCase() + .includes() against a title field. This
      // is the exact shape voice-commands.ts carried before the
      // disambiguation primitive landed.
      writeFixture(
        `apps/web/src/${PROBE_PREFIX}inline_disambiguation.ts`,
        `interface Conv { id: string; title: string }\nexport function pick(convs: Conv[], keyword: string): Conv | undefined {\n  return convs.find((c) => c.title.toLowerCase().includes(keyword.toLowerCase()));\n}\n`,
      ),
  },
  {
    script: "check-panel-controllers",
    proves:
      "flags a sovereign-panel surface file that fetches relay endpoints directly without importing @motebit/panels",
    perturb: () =>
      // Fixture: a file under apps/web/src/ui/ with `sovereign` in its name
      // that touches a relay sovereign endpoint but has zero @motebit/panels
      // import. This is precisely the drift the gate exists to prevent —
      // someone re-implementing the credential-fetch path inline after the
      // controller extraction.
      writeFixture(
        `apps/web/src/ui/${PROBE_PREFIX}sovereign-rogue.ts`,
        `// Probe-only file — reimplements the sovereign fetch path inline.
export async function fetchCredsInline(id: string): Promise<unknown> {
  const res = await fetch(\`https://relay.test/api/v1/agents/\${id}/credentials\`);
  return res.json();
}
`,
      ),
  },
  {
    script: "check-wire-schema-usage",
    proves:
      "flags a manifest-listed inbound wire handler that drops its wire-schemas import — mutates services/relay/src/agents.ts to remove the @motebit/wire-schemas import statement, which Rule B (manifest-missing-import) catches",
    perturb: () =>
      // Strip the @motebit/wire-schemas import line(s) from agents.ts.
      // The gate's manifest requires ExecutionReceiptSchema in agents.ts;
      // removing the import means the file no longer satisfies the
      // requirement and Rule B fires. Rule A would also fire if a call
      // remained without an import, but Rule B is the doctrine-load-bearing
      // rule (it catches handlers that bypass the schema entirely).
      mutateFile("services/relay/src/agents.ts", (src) =>
        src.replace(
          /import\s*\{[^}]*\}\s*from\s*["']@motebit\/wire-schemas["'];?\n/g,
          "/* check-gates-effective probe — wire-schemas import removed */\n",
        ),
      ),
  },
  {
    script: "check-consolidation-primitives",
    proves:
      "flags inline consolidation cycle — clusterBySimilarity + LLM summarization + formMemory + deleteMemory in one file without importing the canonical runConsolidationCycle",
    perturb: () =>
      // Fixture matches the four-condition heuristic: clusterBySimilarity
      // call + summariz keyword + formMemory + deleteMemory. This is the
      // exact shape that diverged into housekeeping.ts vs the reflection
      // engine before the cycle unification — the gate exists so the third
      // copy can never land.
      writeFixture(
        `apps/web/src/${PROBE_PREFIX}inline_consolidation.ts`,
        `import { clusterBySimilarity } from "@motebit/memory-graph";\nimport type { MemoryNode } from "@motebit/sdk";\nexport async function rogueConsolidate(\n  nodes: MemoryNode[],\n  memory: { formMemory: (...a: unknown[]) => Promise<unknown>; deleteMemory: (id: string) => Promise<void> },\n): Promise<void> {\n  const clusters = clusterBySimilarity(nodes, 0.6);\n  for (const cluster of clusters) {\n    if (cluster.length < 2) continue;\n    // pretend to summarize via an LLM here\n    const summary = "summarize: " + cluster.map((n) => n.content).join(" / ");\n    await memory.formMemory({ content: summary }, [], 0);\n    for (const n of cluster) await memory.deleteMemory(n.node_id);\n  }\n}\n`,
      ),
  },
  {
    script: "check-tool-modes",
    proves:
      "flags a ToolDefinition literal in packages/tools/src/builtins that lacks the `mode:` field — writing a fixture file with a complete definition minus the mode tag must trip the gate",
    perturb: () =>
      // Fixture: a ToolDefinition literal without a `mode` field. This
      // is the exact shape the gate exists to prevent — a new builtin
      // shipping without a cost-tier tag, which would sort to the
      // bottom of the registry and silently nullify the hybrid-engine
      // preference.
      writeFixture(
        `packages/tools/src/builtins/${PROBE_PREFIX}untagged_tool.ts`,
        `import type { ToolDefinition } from "@motebit/sdk";\nexport const untaggedProbeDefinition: ToolDefinition = {\n  name: "untagged_probe",\n  description: "Probe fixture — intentionally missing mode tag.",\n  inputSchema: { type: "object", properties: {} },\n};\n`,
      ),
  },
  {
    script: "check-spec-tools",
    proves:
      "flags a public ToolDefinition under packages/tools/src/builtins that carries none of @spec / @internal / @experimental — the unclassified rule (rule c) is the load-bearing case because it catches a new tool shipping without any classification, which is the exact debt the gate exists to surface",
    perturb: () =>
      // Fixture: a builtin ToolDefinition literal with `mode:` and `name:` but
      // no preceding @spec/@internal/@experimental annotation. The gate's
      // pending-annotation TTL fires nothing for this declaration, so the
      // tool name lands in the `unclassified` bucket and the gate exits 1.
      writeFixture(
        `packages/tools/src/builtins/${PROBE_PREFIX}unclassified_tool.ts`,
        `import type { ToolDefinition } from "@motebit/sdk";\nexport const unclassifiedProbeDefinition: ToolDefinition = {\n  name: "unclassified_probe",\n  mode: "api",\n  description: "Probe fixture — intentionally missing classification annotation.",\n  inputSchema: { type: "object", properties: {} },\n};\n`,
      ),
  },
  {
    script: "check-spec-routes",
    proves:
      "flags a public Hono route registration under services/relay/src that carries none of @spec / @internal / @experimental — the unclassified rule (rule c) is the load-bearing case because it catches a new route shipping without any classification, which is the exact debt the gate exists to surface",
    perturb: () =>
      // Fixture: a TS file under services/relay/src/ that registers a Hono
      // route with no preceding annotation. The gate's pending-annotation
      // TTL fires nothing for this declaration, so the route lands in the
      // `unclassified` bucket and the gate exits 1.
      writeFixture(
        `services/relay/src/${PROBE_PREFIX}unclassified_route.ts`,
        `import type { Hono } from "hono";\nexport function registerProbeRoute(app: Hono): void {\n  app.get("/__probe__/unclassified", (c) => c.text("probe"));\n}\n`,
      ),
  },
  {
    script: "check-hardware-attestation-primitives",
    proves:
      "flags an inline `AgentTrustCredential` VC composer — file contains the literal type-tuple + a `hardware_attestation:` subject assignment but does not import `composeHardwareAttestationCredential`",
    perturb: () =>
      // Fixture: a file under apps/web/src/ that composes the VC envelope
      // inline — literal `type: ["VerifiableCredential", "AgentTrustCredential"]`
      // tuple plus `hardware_attestation:` in a `credentialSubject` literal.
      // This is the exact drift shape the gate exists to prevent (the third
      // inline copy after CLI and desktop). No import of the canonical
      // composer means Rule A fires.
      writeFixture(
        `apps/web/src/${PROBE_PREFIX}inline_ha_composer.ts`,
        `// Probe-only fixture — inline composition of a hardware-attestation VC.
export function rogueCompose(issuerDid: string, identityHex: string): unknown {
  return {
    "@context": ["https://www.w3.org/ns/credentials/v2"],
    type: ["VerifiableCredential", "AgentTrustCredential"],
    issuer: issuerDid,
    validFrom: new Date().toISOString(),
    credentialSubject: {
      id: issuerDid,
      identity_public_key: identityHex,
      hardware_attestation: { platform: "software", key_exported: false },
      attested_at: Date.now(),
    },
  };
}
`,
      ),
  },
  {
    script: "check-dom-id-references",
    proves:
      "flags a `document.getElementById(\"...\")` call in a surface app's src tree whose id argument is not declared in the same app's index.html or TS source — the exact shape the 2026-03-17 rotate-key drift had",
    perturb: () =>
      // Fixture: a TS file in apps/desktop/src querying an id that
      // doesn't exist anywhere else in the repo. The random-ish suffix
      // on the id ensures it can't accidentally coincide with a real
      // declared id — the gate should flag it unambiguously.
      writeFixture(
        `apps/desktop/src/${PROBE_PREFIX}dom_id_drift.ts`,
        `// Probe-only fixture — queries an id that isn't declared anywhere.
export function rogueLookup(): HTMLElement | null {
  return document.getElementById("__gate_probe__nonexistent_id_xqz7k");
}
`,
      ),
  },
  {
    script: "check-deprecation-discipline",
    proves:
      "flags a `@deprecated` annotation that lacks a replacement pointer and a `Reason:` block — violates two of the four-field contract rules the deprecation-lifecycle doctrine mandates",
    perturb: () =>
      // Fixture: a packages/sdk source file (published, version != 0.0.0-private)
      // with a `@deprecated` annotation that has since + removed in but no
      // replacement pointer and no Reason: block. The gate should fire with
      // both violations named.
      writeFixture(
        `packages/sdk/src/${PROBE_PREFIX}deprecation_drift.ts`,
        `/**
 * @deprecated since 1.0.0, removed in 1.1.0.
 */
export const __probeOnlyDeprecationDrift = 1;
`,
      ),
  },
  {
    script: "check-private-deprecation-shape",
    proves:
      "flags a `@deprecated` annotation in a `0.0.0-private` package that carries `since X.Y.Z` and `removed in X.Y.Z` — semver fields are theater inside a workspace with no versioning boundary; the private path requires only a replacement pointer + Reason",
    perturb: () =>
      // Fixture: a packages/runtime source file (version "0.0.0-private")
      // with a four-field `@deprecated` annotation. Should trip the
      // no-semver rule on both `since` and `removed in`. Replacement
      // pointer + Reason are present so the only violations are the
      // two semver fields.
      writeFixture(
        `packages/runtime/src/${PROBE_PREFIX}private_deprecation_shape.ts`,
        `/**
 * @deprecated since 1.0.0, removed in 2.0.0. Use \`newProbeShape\` instead.
 *
 * Reason: probe-only fixture for the private-deprecation-shape gate.
 */
export const __probeOnlyPrivateDeprecation = 1;
`,
      ),
  },
  {
    script: "check-credentials-submit-response-shape",
    proves:
      "flags a client-side fetch(`/credentials/submit`) caller that checks only `response.ok` and never inspects the `{accepted, rejected, errors}` response body — the relay returns HTTP 200 even when it server-side-rejects every credential per spec/credential-v1.md §23",
    perturb: () =>
      // Fixture: a packages/runtime src file that POSTs to /credentials/submit
      // and checks only resp.ok. The gate should fire because neither
      // `accepted` nor `rejected` appears in the file. Probe shape mirrors
      // the actual reverted bug (commit 63fa2199) and the post-revert
      // reincarnation in interactive-delegation.ts.
      writeFixture(
        `packages/runtime/src/${PROBE_PREFIX}credentials_submit_response.ts`,
        `export async function __probeOnlyBadSubmit(syncUrl: string, motebitId: string, vc: unknown): Promise<boolean> {
  const resp = await fetch(\`\${syncUrl}/api/v1/agents/\${motebitId}/credentials/submit\`, {
    method: "POST",
    body: JSON.stringify({ credentials: [vc] }),
  });
  return resp.ok;
}
`,
      ),
  },
  {
    script: "check-agent-route-auth",
    proves:
      "flags an agent-route auth gap: removing the registerAgentAuthMiddleware call from index.ts leaves every /api/v1/agents/:id/* route uncovered — the exact shape of the 2026-07-07 listing-write vuln (a route registered into the middleware gap). The gate must exit non-zero with the missing-middleware repair.",
    perturb: () =>
      // Rename the middleware call token in index.ts so the gate sees no
      // registerAgentAuthMiddleware install (mwCall === -1). Textual scan;
      // cleanup restores verbatim, no build needed.
      mutateFile("services/relay/src/index.ts", (src) =>
        src.replace(
          "registerAgentAuthMiddleware({",
          "registerAgentAuthMiddleware_PROBE_DISABLED({",
        ),
      ),
  },
  {
    script: "check-creature-canon",
    proves:
      "flags a surface that re-encodes the canonical creature camera as literals instead of consuming CANONICAL_CAMERA — the hand-copied-scene drift class that produced mobile's tone-mapping divergence. Swapping the webview's canon consumption back to the pre-canon position literal must exit non-zero with the replace-the-literal repair.",
    perturb: () =>
      // Reintroduce the pre-canon camera literal in mobile's WebView scene.
      // The MotebitRE.CANONICAL_CAMERA token stays present (the pose const
      // above survives), so the gate's literal check is what bites —
      // textual scan, cleanup restores verbatim, no build needed.
      mutateFile("apps/mobile/src/creature-webview.ts", (src) =>
        src.replace(
          "camera.position.set(...pose.position);",
          "camera.position.set(0, 0.02, 0.85);",
        ),
      ),
  },
  {
    script: "check-admin-route-auth",
    proves:
      'flags an `/api/v1/admin/*` route registered in services/relay/src/ that has no matching `app.use("...", bearerAuth(...))` registration in middleware.ts — the route would ship wide open, same shape as the /api/v1/admin/transparency seam fixed manually in 2560472b',
    perturb: () =>
      // Fixture: a services/relay/src file that registers a fresh admin
      // route. The gate runs after this is dropped in; middleware.ts has
      // no entry for `/api/v1/admin/__effective_probe`, so the gate must
      // exit non-zero with the missing-coverage message.
      writeFixture(
        `services/relay/src/${PROBE_PREFIX}admin_unauth_route.ts`,
        `import type { Hono } from "hono";

export function __probeOnlyRegisterAdminUnauth(app: Hono): void {
  app.get("/api/v1/admin/__effective_probe", (c) => c.json({ probe: true }));
}
`,
      ),
  },
  {
    script: "check-skill-script-uses-tool-approval",
    proves:
      "flags a TS file that reads bytes from a skill's quarantined `scripts/` tree, imports `node:child_process`, and calls a spawn primitive — but never calls `approvalStore.add(...)` to enroll the invocation in the canonical operator approval queue",
    perturb: () =>
      // Fixture: a packages/runtime src file that walks `record.files["scripts/X"]`
      // bytes through `child_process.spawn(...)` without ever creating an
      // approval-store row. This is the parallel-approval-surface anti-pattern
      // the skills phase 2 quarantine memo names; the gate must catch it.
      writeFixture(
        `packages/runtime/src/${PROBE_PREFIX}skill_script_unapproved.ts`,
        `import { spawn } from "node:child_process";

interface ProbeRecord { files: Record<string, Uint8Array> }

export function __probeRunScriptDirectly(record: ProbeRecord, scriptName: string): void {
  const bytes = record.files["scripts/" + scriptName];
  if (!bytes) return;
  // Bypassing the canonical approval store entirely — this is the
  // anti-pattern the gate exists to catch.
  spawn("sh", ["-c", "cat", String(bytes.length)]);
}
`,
      ),
  },
  {
    script: "check-tsup-uses-emit-decl-only",
    proves:
      "flags a workspace package whose `scripts.build` invokes tsup but whose own tsconfig.json does not pin `emitDeclarationOnly: true` — the exact shape that shipped a broken @motebit/crypto@1.2.0 to npm",
    perturb: () =>
      // Strip the `"emitDeclarationOnly": true,` line from packages/crypto/tsconfig.json
      // (the canonical tsup user). The gate reads each tsup-using package's own
      // tsconfig literally — extends chains aren't resolved — so removing the
      // explicit pin must surface as a violation. The regex matches the line
      // including its trailing comma + newline; mutateFile restores byte-identical
      // on cleanup.
      mutateFile("packages/crypto/tsconfig.json", (src) =>
        src.replace(/\s+"emitDeclarationOnly":\s*true,?/, ""),
      ),
  },
  {
    script: "check-deposit-detector-confirmations",
    proves:
      "flags a CAIP-2 chain in USDC_CONTRACTS that has no matching CONFIRMATIONS_BY_CHAIN entry — the silent-omission shape that disables the detector for the chain",
    perturb: () =>
      // Strip the eip155:8453 (Base mainnet) entry from CONFIRMATIONS_BY_CHAIN
      // while leaving it in USDC_CONTRACTS. The gate must surface the parity
      // mismatch — adding a chain to one map without the other is the
      // canonical drift the gate exists to catch. mutateFile restores
      // byte-identical on cleanup.
      mutateFile("services/relay/src/deposit-detector.ts", (src) =>
        src.replace(/^\s*"eip155:8453":\s*12,\n/m, ""),
      ),
  },
  {
    script: "check-solana-treasury-reconciliation",
    proves:
      "flags removal of `startSolanaTreasuryReconciliationLoop` from the relay's boot path while `startP2pVerifierLoop` is still wired — Arc 2 P2P fee legs would accumulate in the treasury wallet with no automated reconciliation",
    perturb: () =>
      // Disable the startSolanaTreasuryReconciliationLoop CALL in the
      // relay's index.ts while leaving startP2pVerifierLoop in place.
      // The gate (which matches `\bstartSolanaTreasuryReconciliationLoop\s*\(`)
      // must surface the missing-reconciler asymmetry. We rename the call
      // identifier rather than regex-stripping the whole `({...})` argument
      // block — the argument object now contains nested braces (the
      // `...(usdcMint ? { usdcMint } : {})` spread, matching the
      // operatorSolanaTransfer site), so a `\{[^}]*\}` matcher stops at the
      // first inner `}` and silently no-ops. Identifier-rename is formatting
      // agnostic; mutateFile restores byte-identical on cleanup.
      mutateFile("services/relay/src/index.ts", (src) =>
        src.replace(
          /startSolanaTreasuryReconciliationLoop\(\{/,
          "startSolanaTreasuryReconciliationLoopDISABLED({",
        ),
      ),
  },
  {
    script: "check-solana-treasury-reconciliation",
    proves:
      'flags a non-canonical `"solana:mainnet"` CAIP-2 string literal in the treasury-reconciliation source files — drifts the `relay_treasury_reconciliations.chain` column off the CAIP-30 identifier used by every other audit table',
    perturb: () =>
      // Replace the canonical SOLANA_MAINNET_CAIP2 reference with the
      // shorthand string literal. The gate must surface this as a
      // literal-shorthand violation. mutateFile restores
      // byte-identical on cleanup.
      mutateFile("packages/wallet-solana/src/operator-treasury-reconciler.ts", (src) =>
        src.replace(
          "SOLANA_TREASURY_DEFAULT_CHAIN = SOLANA_MAINNET_CAIP2;",
          'SOLANA_TREASURY_DEFAULT_CHAIN = "solana:mainnet";',
        ),
      ),
  },
  {
    script: "check-loops-supervised",
    proves:
      "flags a raw setInterval() call reintroduced in services/relay/src — the pre-supervisor invisible-failure shape (a loop erroring every tick, hung, or never started, with nothing surfaced at admin/health)",
    perturb: () =>
      // Reintroduce a raw background-loop setInterval in a migrated module.
      // The gate (which matches setInterval call sites outside
      // loop-supervisor.ts and the two narrow allowlist anchors) must flag
      // it. mutateFile restores byte-identical on cleanup.
      mutateFile("services/relay/src/horizon.ts", (src) =>
        src.replace(
          "  return superviseInterval(",
          "  const _unsupervised = setInterval(() => {}, 60_000);\n  return superviseInterval(",
        ),
      ),
  },
  {
    script: "check-preset-imports",
    proves:
      "flags a surface-app declaration that shadows an @motebit/sdk canonical preset identifier (APPROVAL_PRESET_CONFIGS, COLOR_PRESETS, RISK_LABELS, …)",
    perturb: () =>
      // Fixture: an apps/inspector src file that redeclares APPROVAL_PRESET_CONFIGS
      // locally. The gate scans apps/*/src for top-level
      // const/let/interface/type/enum declarations whose name matches any
      // canonical SDK preset identifier; a re-export trampoline would be
      // accepted, a bare declaration is a violation.
      writeFixture(
        `apps/inspector/src/${PROBE_PREFIX}preset_shadow.ts`,
        `export const APPROVAL_PRESET_CONFIGS = { drifted: { requireApprovalAbove: 99, denyAbove: 100 } };\n`,
      ),
  },
  {
    script: "check-chat-tag-stripping",
    proves:
      "flags a surface file with an inline `.replace(/<thinking>/…)` stripping pass that doesn't import `stripInternalTags` / `stripPartialActionTag` from @motebit/ai-core",
    perturb: () =>
      // Fixture: an apps/inspector src file that strips the <thinking> tag inline
      // (the runtime-emitted narration token the canonical primitive owns)
      // without importing the primitive. The gate should fire because the
      // file has a .replace against a stripping token AND no canonical import.
      writeFixture(
        `apps/inspector/src/${PROBE_PREFIX}tag_strip_drift.ts`,
        `export function clean(text: string): string {\n  return text.replace(/<thinking>[\\s\\S]*?<\\/thinking>/g, "");\n}\n`,
      ),
  },
  {
    script: "check-drift-defenses-inventory",
    proves:
      "flags a GATES entry in scripts/check.ts that has no corresponding row in docs/drift-defenses.md's inventory table",
    perturb: () =>
      // Perturbation: delete the inventory row for check-scene-primitives.
      // Chose this gate because it's referenced in exactly ONE line of the
      // document (its own inventory row — no incident-history prose, no
      // cross-reference from another invariant's row). Deleting that one
      // line leaves the gate registered in scripts/check.ts GATES but
      // entirely absent from docs/drift-defenses.md — the exact drift
      // shape the meta-gate defends against. mutateFile restores the
      // file byte-identical on cleanup.
      //
      // If scene-primitives ever gains a second inventory reference
      // (e.g. cross-linked from another row), pick a different single-
      // mention gate — check-tool-modes is the current alternate. The
      // probe wants a surgical perturbation that nothing else masks.
      mutateFile("docs/drift-defenses.md", (src) =>
        src.replace(
          /^\|\s+\d+\s+\|[^|]*\|[^|]*`check-scene-primitives\.ts`[^|]*\|[^|]*\|\s*\n/m,
          "",
        ),
      ),
  },
  {
    script: "check-cli-surface",
    proves:
      "flags a divergence between the motebit CLI operator-ergonomic surface (subcommands / flags / exit codes / on-disk paths) and apps/cli/etc/cli-surface.json baseline",
    // No skipWhen: since the #739 fix a pending `motebit: major` changeset no
    // longer excuses an unwritten baseline, so drift bites unconditionally.
    perturb: () =>
      // Comment out the `voice` flag declaration in args.ts. Extract pulls
      // every `name: { type: ... }` entry; once `voice` is hidden behind
      // `//`, the regex no longer matches, the extracted set drops the
      // flag, and the gate emits `flag-removed: --voice` against the
      // baseline. mutateFile restores byte-identical on cleanup. Choosing
      // `voice` over higher-traffic flags keeps the perturbation surgical:
      // single-line declaration, no comma-juggling, no semantic side
      // effects in CLI arg parsing during the brief window the file is
      // mutated (the gate is a static read).
      mutateFile("apps/cli/src/args.ts", (src) =>
        src.replace(
          /^(\s+)voice: \{ type: "boolean", default: false \},$/m,
          '$1// voice: { type: "boolean", default: false },',
        ),
      ),
  },
  {
    script: "check-doc-counts",
    proves:
      "flags a numeric count claim in README.md / CLAUDE.md / architecture.mdx that disagrees with the filesystem (packages/specs/apps/services)",
    perturb: () =>
      // Lower the README architecture banner's package count by ten —
      // exactly the drift shape this gate was built for
      // (the 2026-04-24 incident found three doc surfaces drifted to
      // 36/40/37 against an actual filesystem; same shape resurfaced
      // 2026-04-26 when crypto-android-keystore landed and four doc
      // surfaces stayed pinned at "46 packages"). Distinctive enough
      // that grep-and-revert is trivial if cleanup ever fails. Other
      // count claims (specs, the second package mention) stay correct,
      // so only the perturbed line should appear in the gate's
      // findings — proves the gate is per-line precise, not just a
      // pass/fail of the whole doc. By PREDICATE (whatever the banner
      // says, minus ten), not a literal: a literal went stale each time a
      // package landed (last on 2026-11-02, @motebit/crypto-openpgp).
      mutateFile("README.md", (src) => {
        const banner = /\*\*(\d+) packages across 7 architectural layers/;
        if (!banner.test(src)) throw new Error("README.md has no architecture banner");
        return src.replace(
          banner,
          (_m, n: string) => `**${Number(n) - 10} packages across 7 architectural layers`,
        );
      }),
  },
  {
    script: "check-doc-diagrams",
    proves:
      "flags a `<DiagramFigure>` cite that names a `## N.` section number not present in the cited spec/*.md — the exact rot shape the gate exists for: spec restructure renumbers headers, the diagram cite quietly 404s",
    perturb: () =>
      // Mutate one of the live cites in operator/architecture.mdx — flip
      // the receipt-chain cite from §11 (real, present in
      // execution-ledger-v1.md) to §99 (does not exist). The gate's
      // section-existence check fires on the spec/ branch and exits 1.
      // Surgical: a single-character replacement, byte-identical
      // restoration on cleanup.
      mutateFile("apps/docs/content/docs/operator/architecture.mdx", (src) =>
        src.replace(
          'label: "execution-ledger §11", file: "spec/execution-ledger-v1.md", section: 11',
          'label: "execution-ledger §11", file: "spec/execution-ledger-v1.md", section: 99',
        ),
      ),
  },
  {
    script: "check-doc-private-imports",
    proves:
      'flags a `from "@motebit/<private>"` import in docs MDX that is NOT wrapped in `<ReferenceExample>` — exactly the doctrine drift the gate exists for: a developer doc page leaking an unimportable private package as if it were public npm surface',
    perturb: () =>
      // Drop a fixture MDX file containing a top-level `from
      // "@motebit/market"` import outside any wrapper. Distinctive
      // filename so cleanup can find and remove it cleanly. The
      // gate's import scanner picks it up as a violation.
      writeFixture(
        `apps/docs/content/docs/developer/${PROBE_PREFIX}private_import_violation.mdx`,
        [
          "---",
          "title: Probe fixture",
          "description: Probe fixture — intentional unwrapped private-package import.",
          "---",
          "",
          "```typescript",
          'import { allocateBudget } from "@motebit/market";',
          "```",
          "",
        ].join("\n"),
      ),
  },
  {
    script: "check-llms-txt-fresh",
    proves:
      "flags llms.txt drifted from generator output — appending a stale line to the committed artifact makes the freshness gate's byte-comparison fail",
    perturb: () =>
      // Mutate the committed llms.txt by appending a marker that the
      // generator would never produce. The gate regenerates in-process
      // and compares byte-for-byte; the appended line forces a delta.
      mutateFile(
        "apps/docs/public/llms.txt",
        (src) => `${src}\n<!-- ${PROBE_PREFIX}stale_line — drift gate probe -->\n`,
      ),
  },
  {
    script: "check-self-knowledge-corpus-fresh",
    proves:
      "flags a self-knowledge corpus drifted from its source docs — appending a marker the generator would never produce to the committed corpus-data.ts makes the freshness gate's byte-comparison fail",
    perturb: () =>
      // The gate regenerates in-process (prettier-formatted, byte-stable)
      // and compares byte-for-byte; an appended comment forces a delta.
      mutateFile(
        "packages/self-knowledge/src/corpus-data.ts",
        (src) => `${src}// ${PROBE_PREFIX}stale_corpus — drift gate probe\n`,
      ),
  },
  {
    script: "check-doctrine-format",
    proves:
      "flags DOCTRINE.md chain bullet whose canonical bold-link format is broken — dropping the `**` markers reduces the parser's match count below the expected nine and the gate fires",
    perturb: () =>
      // Drop the `**…**` bold markers from the first chain bullet.
      // The parser regex requires the bold link, so removing it
      // drops parsed-chain-length from 9 to 8 and the
      // EXPECTED_CHAIN_LENGTH check fires. Reversed cleanly by
      // mutateFile's restore.
      mutateFile("DOCTRINE.md", (src) =>
        src.replace(/^1\. \*\*\[([^\]]+)\]\(([^)]+)\)\*\* — /m, "1. [$1]($2) — "),
      ),
  },
  {
    script: "check-doctrine-layer",
    proves:
      "flags a doctrine law line that names a gate which is not registered in scripts/check.ts — the phantom-enforcement shape, where a doc reads as enforced law while the gate it cites does not exist or never runs",
    perturb: () =>
      // Swap the registered gate on registry-pattern-canonical.md's layer line
      // for a name no GATES / EXCLUDED_CHECKS entry carries. The line stays
      // well-formed, so only the registration check can fire.
      mutateFile("docs/doctrine/registry-pattern-canonical.md", (src) =>
        src.replace(
          /^(> \*\*Layer:\*\* law \([^)]*\) — enforced by )`check-closed-registry-canonical`/m,
          "$1`check-gate-probe-phantom-enforcement`",
        ),
      ),
  },
  {
    script: "check-skill-corpus",
    proves:
      "flags a committed reference skill whose SKILL.md body bytes have drifted away from the body_hash committed in skill-envelope.json (the exact pre-push incident this gate caught when prettier reformatted SKILL.md after signing)",
    perturb: () =>
      // Append a stray byte to the reference SKILL.md body so its SHA-256
      // diverges from the envelope's committed body_hash. The signed
      // envelope has not been re-derived, so the gate should fire on the
      // body_hash mismatch. mutateFile's restore reverses it byte-for-byte.
      mutateFile("skills/git-commit-motebit-style/SKILL.md", (src) => src + "\n# probe drift\n"),
  },
  {
    script: "check-skill-cli-coverage",
    proves:
      'flags a public method on SkillRegistry that has no matching `skillsCmd === "<verb>"` dispatch arm in apps/cli/src/index.ts — the drift class where a registry method ships unreachable from the CLI',
    perturb: () =>
      // Add a fake public method to the SkillRegistry class. The CLI's
      // skills dispatch block has no arm for it, so the gate's
      // method↔verb crosscheck should fire. mutateFile's restore
      // reverses cleanly.
      mutateFile("packages/skills/src/registry.ts", (src) =>
        src.replace(
          /  async verify\(/,
          "  async fooBar(): Promise<void> { return; }\n\n  async verify(",
        ),
      ),
  },
  {
    script: "check-trust-score-display",
    proves:
      "flags an Agents-panel renderer that no longer surfaces the verifier name via `formatHardwarePlatform` — the doctrine breach where the runtime ranks peers on hardware attestation but the user can't see WHICH verifier attested the peer",
    perturb: () =>
      // Strip the formatHardwarePlatform import + use from the desktop
      // renderer. The gate's per-arm check (field reference AND
      // verifier-formatter import) should fire on the missing helper.
      // mutateFile's restore reverses cleanly.
      mutateFile("apps/desktop/src/ui/agents.ts", (src) =>
        src.replace(/\bformatHardwarePlatform\b/g, "_disabledFormatHardwarePlatform"),
      ),
  },
  {
    script: "check-trust-score-display",
    proves:
      "flags an Agents-panel renderer that no longer surfaces the latency readout via `formatLatency` — same doctrine breach class as the HA arm: latency factors into peer ranking via `agent-graph.ts` but the user can't see the avg/p95 the runtime ranks against",
    perturb: () =>
      // Strip the formatLatency import + use from the web renderer.
      // Per-arm symmetry with the HA probe above; using a different
      // surface so a regression in only one renderer's wiring still
      // gets caught. mutateFile's restore reverses cleanly.
      mutateFile("apps/web/src/ui/gated-panels.ts", (src) =>
        src.replace(/\bformatLatency\b/g, "_disabledFormatLatency"),
      ),
  },
  {
    script: "check-sensitivity-routing",
    proves:
      "flags a runtime AI-call entry that skips the sensitivity gate AND a user-facing surface that drops the `/sensitivity` affordance — both shapes of the doctrine breach where bytes leak (gate skipped at the runtime) or the gate is unreachable (affordance missing on a surface)",
    perturb: () =>
      // Strip the canonical runtime setter from one surface's slash
      // dispatch. The affordance arm fires because the file no longer
      // routes through `runtime.setSessionSensitivity` — sensitivity
      // case present but disconnected from the runtime API is exactly
      // the "decorative affordance" failure mode the gate's surface
      // arm exists to catch. mutateFile's restore reverses cleanly.
      mutateFile("apps/cli/src/slash-commands.ts", (src) =>
        src.replace(/runtime\.setSessionSensitivity\b/g, "runtime._disabledSetSessionSensitivity"),
      ),
  },
  {
    script: "check-sqlite-migration-runner",
    proves:
      "flags an inline `PRAGMA user_version = N` write outside the canonical migration runner — the exact drift class the gate exists to prevent (independent inline ladders divergent from `@motebit/sqlite-migrations`)",
    perturb: () =>
      // Inject an inline pragma write into the runtime's SDK index — a
      // file that today contains no migration code at all, so the
      // injected line is unambiguously the violation. The gate scans
      // packages/, apps/, services/ for `user_version = (digit|$|?|`)`
      // outside the allowlisted runner / driver-internal sites; this
      // injection should fire on the next scan. mutateFile restores
      // byte-identical on cleanup.
      mutateFile("packages/sdk/src/index.ts", (src) =>
        src.replace(
          /(\/\/ === Relation Types)/,
          'const __probe_user_version = "PRAGMA user_version = 999";\nvoid __probe_user_version;\n\n$1',
        ),
      ),
  },
  {
    script: "check-retention-coverage",
    proves:
      "flags a runtime-side CREATE TABLE with a `sensitivity` column whose table name is not in `RUNTIME_RETENTION_REGISTRY` — the unregistered-table drift class (a sensitivity-classified store the cycle's flush phase doesn't see, leaking past the doctrinal ceiling)",
    perturb: () =>
      // Inject a fake CREATE TABLE with a `sensitivity` column into the
      // persistence at-rest schema. The table name `__probe_unregistered`
      // doesn't appear in RUNTIME_RETENTION_REGISTRY or
      // STORE_TABLE_ALIASES, so the gate's reverse drift check fires on
      // the next scan. mutateFile restores byte-identical on cleanup.
      mutateFile("packages/persistence/src/index.ts", (src) =>
        src.replace(
          /(CREATE TABLE IF NOT EXISTS conversation_messages \()/,
          "CREATE TABLE IF NOT EXISTS __probe_unregistered (\n  id TEXT PRIMARY KEY,\n  sensitivity TEXT\n);\n\n$1",
        ),
      ),
  },
  {
    script: "check-retention-coverage",
    proves:
      "fires on a sensitivity-bearing CREATE TABLE written as a SEMICOLON-LESS template-literal statement — the input shape the prior `)\\s*;` body terminator was structurally blind to (the persistence/mobile migration registries write SQL as `\\`CREATE TABLE … )\\`` template literals with no statement-terminating semicolon, so the blind parser matched NOTHING in them). The sibling probe above injects a `;`-terminated CREATE, which the blind parser still caught — so it alone could not detect this regression. Guards the blindness class: a drift-gate parser that assumes a statement terminator a sibling input shape doesn't carry.",
    perturb: () =>
      // Inject a `;`-LESS template-literal CREATE TABLE (the shape the
      // migration registries actually use) for an unregistered
      // sensitivity-bearing table into a scanned migration file. A `)\s*;`
      // parser never matches it — the SQL `)` is followed by a backtick, not
      // a semicolon — so the gate would NOT fire; the balanced-paren parser
      // does. mutateFile restores byte-identical on cleanup.
      mutateFile("packages/persistence/src/migrations-registry.ts", (src) =>
        src.replace(
          "export const PERSISTENCE_MIGRATIONS",
          "const __GATE_PROBE_TEMPLATE_SQL = `CREATE TABLE IF NOT EXISTS __probe_unregistered_template (\n  id TEXT PRIMARY KEY,\n  sensitivity TEXT\n)`;\nvoid __GATE_PROBE_TEMPLATE_SQL;\nexport const PERSISTENCE_MIGRATIONS",
        ),
      ),
  },
  {
    script: "check-relay-retention-coverage",
    proves:
      "flags a `RETENTION_MANIFEST_CONTENT.stores[]` entry whose `store_id` has no matching alias in `RELAY_STORE_TABLE_ALIASES` — the missing-alias drift class (a manifest declaration of an enforcement that doesn't exist, the operator's transparency claim silently rotting). Sibling to check-retention-coverage's probe but scoped to the relay-side manifest projection rather than the runtime-side registry.",
    perturb: () =>
      // Inject an orphan manifest store entry into OPERATIONAL_LEDGER_STORES
      // in retention-manifest.ts. The store_id `__probe_orphan_store`
      // doesn't appear in RELAY_STORE_TABLE_ALIASES, so the gate's
      // forward-direction `missing-alias` check fires on the next scan.
      // mutateFile restores byte-identical on cleanup.
      mutateFile("services/relay/src/retention-manifest.ts", (src) =>
        src.replace(
          /(const OPERATIONAL_LEDGER_STORES: RetentionStoreDeclaration\[\] = \[)/,
          `$1
  {
    store_id: "__probe_orphan_store",
    store_name: "Probe orphan store (gate-effectiveness probe)",
    shape: {
      kind: "append_only_horizon",
      horizon_advance_period_days: 1,
      witness_required: false,
    },
  },`,
        ),
      ),
  },
  {
    script: "check-skills-cross-surface",
    proves:
      "flags a surface (web) that drops its `SkillRegistry` construction. The gate would let a future contributor delete the registry wiring while leaving the panel UI in place — silently rendering an empty panel forever. Probe rewrites `new SkillRegistry(` to a no-op token so the regex no longer matches, confirming the gate fires on the missing wiring.",
    perturb: () =>
      mutateFile("apps/web/src/web-app.ts", (src) =>
        src.replace(/new SkillRegistry\(/g, "/* probe */ Object.create(null) as SkillRegistry; (("),
      ),
  },
  {
    script: "check-package-browser-entry",
    proves:
      'flags a workspace package whose top-level `src/index.ts` re-exports a sibling that imports `node:*` at module top — the exact shape of the skills bug fixed in commit 18e978a0. Probe restores the pre-fix `export ... from "./fs-adapter.js"` line in `packages/skills/src/index.ts`, recreating the bomb the gate exists to prevent.',
    perturb: () =>
      mutateFile(
        "packages/skills/src/index.ts",
        (src) =>
          // Append the pre-fix re-export at the end of the file. The
          // gate inspects only `src/index.ts` directly; appending an
          // `export ... from "./fs-adapter.js"` line is the minimal
          // probe shape and matches the structural pattern the gate
          // catches without needing to undo the comment block.
          `${src}\nexport { NodeFsSkillStorageAdapter } from "./fs-adapter.js";\n`,
      ),
  },
  {
    script: "check-mode-contract-readers",
    proves:
      "flags a contract field whose sole runtime reader disappears. `lifecycleDefaults` is the one EmbodimentModeContract field with a real reader today (the SlabController anomaly check at slab-controller.ts:436); the other five fields sit on the ALLOWLIST. Stripping the reader by renaming `contract.lifecycleDefaults` → `contract._disabledLifecycleDefaults` makes lifecycleDefaults unreaderable AND not allowlisted, firing the gate's `missing-reader` arm. The symmetric `stale-allowlist` arm (an allowlisted field that gains a reader) is exercised by the gate's own development tests; one perturbation per gate is the registry convention.",
    perturb: () =>
      mutateFile("packages/runtime/src/slab-controller.ts", (src) =>
        src.replace(/contract\.lifecycleDefaults\b/g, "contract._disabledLifecycleDefaults"),
      ),
  },
  {
    script: "check-drop-handlers",
    proves:
      "flags a per-surface drop handler that captures DataTransfer events without routing through `runtime.feedPerception(...)` — exactly the prompt-backdoor failure mode the gate's routing arm exists to catch. Stripping `feedPerception(` from the web surface's drop module (apps/web/src/ui/drop.ts) leaves the file's drag-event listeners intact while removing the canonical typed-input call, simulating a refactor that quietly downgraded the gesture into a prompt-construction path. The coverage arm (DropPayloadKind without a registered handler) is symmetric and exercised in the gate's own development tests.",
    perturb: () =>
      mutateFile("apps/web/src/ui/drop.ts", (src) =>
        src.replace(/runtime\.feedPerception\b/g, "runtime._disabledFeedPerception"),
      ),
  },
  {
    script: "check-computer-use-dispatcher-parity",
    proves:
      'flags a `ComputerActionKind` declared in `@motebit/protocol` but missing from one of the two dispatcher producers. Renaming `case "screenshot":` → `case "_disabled_screenshot":` in the cloud Playwright executor (services/browser-sandbox/src/action-executor.ts) makes the kind disappear from the TS coverage set, firing the gate\'s missing-from-ts arm. The desktop Tauri Rust dispatcher still handles it, the protocol still declares it — exactly the asymmetric-drift failure the gate exists to catch. The orphan arm (handled-by-producer-but-not-in-protocol) is symmetric and tested in the gate\'s own development cycle.',
    perturb: () =>
      mutateFile("services/browser-sandbox/src/action-executor.ts", (src) =>
        src.replace(/case "screenshot":/g, 'case "_disabled_screenshot":'),
      ),
  },
  {
    script: "check-tool-guard-parity",
    proves:
      "flags a destructive command present in the canonical TS source but missing from the desktop Rust tool-guard mirror. Adding `wipefs: (args) => true,` to `DESTRUCTIVE_PATTERNS` in packages/tools/src/builtins/shell-exec.ts introduces a pattern-guarded command the Rust `is_destructive_command` does not handle, firing the gate's in-TS-not-Rust arm — exactly the asymmetric Rust↔TS wipe-guard drift the gate exists to catch on the strongest-root surface. The symmetric in-Rust-not-TS arm and the ALWAYS_DESTRUCTIVE-set arm are exercised the same way during the gate's own development.",
    perturb: () =>
      mutateFile("packages/tools/src/builtins/shell-exec.ts", (src) =>
        src.replace(/(\n {2}chown: \(args\))/, "\n  wipefs: (args) => true,$1"),
      ),
  },
  {
    script: "check-computer-dispatcher-modes",
    proves:
      'flags a `computer` tool registration site that fails to stamp an explicit `embodimentMode`. Renaming the field name `embodimentMode:` → `embodimentModeDisabled:` in apps/web/src/computer-tool.ts breaks the literal extraction the gate uses (`embodimentMode:\\s*"<value>"`), so the gate sees the cloud-browser registration as unstamped and fires. The desktop registration still has the field, so the failure is asymmetric — exactly the per-dispatcher-mode-stamping drift the gate exists to catch (v1.1 of the virtual_browser arc).',
    perturb: () =>
      mutateFile("apps/web/src/computer-tool.ts", (src) =>
        // /g — the file has two `embodimentMode: "virtual_browser"`
        // occurrences (one in the registration site, one in the
        // closeAndEmit helper added by v1.5 wiring). Renaming only the
        // first leaves the gate's first-match regex satisfied. Both
        // must go.
        src.replace(
          /embodimentMode:\s*"virtual_browser"/g,
          'embodimentModeDisabled: "virtual_browser"',
        ),
      ),
  },
  {
    script: "check-typed-truth-perception",
    proves:
      "flags a registered typed-truth field whose prompt clause has been removed from `packages/ai-core/src/prompt.ts`. The gate scans for each field's `promptText` in the prompt source AND for each field's literal name in at least one dispatch source; removing one half (the prompt clause) trips the bidirectional drift check and proves the doctrine pair (prompt teaches reading + dispatch enforces structurally) cannot be silently severed.",
    perturb: () =>
      mutateFile("packages/ai-core/src/prompt.ts", (src) =>
        // Replace every occurrence of `already_there` so neither the
        // PERCEPTION_DOCTRINE clause nor any other reference satisfies
        // the gate's promptText match. The field is still emitted by
        // services/browser-sandbox (the dispatch half), so the
        // failure is asymmetric — exactly the prompt-clause-silently-
        // removed drift the gate exists to catch.
        src.replace(/already_there/g, "removed_for_probe"),
      ),
  },
  {
    script: "check-typed-truth-perception",
    proves:
      "flags a dishonesty-persistent registry entry whose runtime intercept rule has been removed from DISHONESTY_RULES in `packages/ai-core/src/dishonest-closing.ts`. The gate's Half-3 sync invariant — every `class: \"dishonesty-persistent\"` field MUST appear in DISHONESTY_RULES — closes the next-sibling-sweep drift class mechanically (you can't quietly forget to extend the runtime intercept when adding a new persistent dishonesty field; gate fires).",
    perturb: () =>
      mutateFile("packages/ai-core/src/dishonest-closing.ts", (src) =>
        // Mangle the field name in the navigation_triggered DISHONESTY_RULES
        // entry so the gate's regex parser can't find it; the registry entry
        // is class: dishonesty-persistent so Half-3 must fire. Distinctive
        // suffix for unambiguous cleanup.
        src.replace(
          /field:\s*"navigation_triggered"/,
          'field: "navigation_triggered_REMOVED_FOR_PROBE"',
        ),
      ),
  },
  {
    script: "check-money-boundary",
    proves:
      "flags an inline `Math.round(amount * 1_000_000)` outside the canonical `packages/protocol/src/money.ts` — the converter formula is a primitive, not a snippet, and a sibling-rolled copy is the drift class the gate exists to catch.",
    perturb: () =>
      // Drop a settlement-rails-shaped file with the inline formula
      // and a money-shaped variable name (`amount`) so the gate's
      // money-token filter catches it. Out-of-canonical-home means
      // the gate must exit non-zero.
      writeFixture(
        `packages/settlement-rails/src/${PROBE_PREFIX}inline-converter.ts`,
        `// Probe-only file that re-rolls the toMicro formula inline.
// If check-money-boundary is working, it refuses to accept this file.
export function probeConvert(amount: number): number {
  return Math.round(amount * 1_000_000);
}
`,
      ),
  },
  {
    script: "check-money-boundary",
    proves:
      "flags an inline `Math.round(net / (1 - rate))` P2P gross/fee formula outside `money.ts` — the same primitive-not-a-snippet rule, now covering `computeP2pFeeMicro`; a re-rolled copy at the relay validator or the delegator client is the one-micro drift that rejects every proof.",
    perturb: () =>
      // A file that re-rolls the P2P fee gross formula inline with a
      // money-shaped variable (`feeAmount`). The gate must exit non-zero.
      writeFixture(
        `services/relay/src/${PROBE_PREFIX}inline-p2p-fee.ts`,
        `// Probe-only file that re-rolls the computeP2pFeeMicro formula inline.
// If check-money-boundary is working, it refuses to accept this file.
export function probeFee(feeAmountMicro: number, rate: number): number {
  return Math.round(feeAmountMicro / (1 - rate)) - feeAmountMicro;
}
`,
      ),
  },
  {
    script: "check-ha-not-a-gate",
    proves:
      "flags a hardware-attestation threshold compare in routing/scoring/policy/runtime — `attestation_score < N` converts the additive scoring axis into an admission criterion, silently excluding the software-only-identity floor. Negative invariant + waiver mechanism per `docs/doctrine/hardware-attestation.md`.",
    perturb: () =>
      // Drop a market-scoped file with the canonical numeric-threshold
      // shape (`attestation_score [<>] N`). Scope hits packages/market/src
      // (one of the gate's scan roots); no waiver comment present.
      writeFixture(
        `packages/market/src/${PROBE_PREFIX}admission-gate.ts`,
        `// Probe-only file that admission-gates on attestation_score.
// If check-ha-not-a-gate is working, it refuses to accept this file.
interface PeerProfile { readonly hardware_attestation_aggregate?: { readonly attestation_score: number } }
export function probeAdmit(peer: PeerProfile): boolean {
  if (peer.hardware_attestation_aggregate!.attestation_score < 0.5) return false;
  return true;
}
`,
      ),
  },
  {
    script: "check-doctrine-citations",
    proves:
      "flags a doctrine doc that cites a non-existent gate (`check-X`), a missing path-shaped reference, OR a line-anchored citation (`file.ts:LINE`) whose line is outside the file's current range. The drift class the gate exists to catch — doctrine prose that lies about what code/gates exist after a rename, package extraction, hypothetical name, or file edit that moved the cited line past EOF. Same shape as `check-readme-bin-claims` / `check-docs-cli-claims` / `check-docs-slash-claims`, fourth member of the doc-citation-validation family.",
    perturb: () =>
      writeFixture(
        `docs/doctrine/${PROBE_PREFIX}stale-citation.md`,
        `# Probe-only doctrine doc

Cites \`packages/nonexistent/__probe.ts\` which does not exist.
Also cites \`check-imaginary-gate\` which is not a real drift gate.
Also cites \`packages/protocol/src/index.ts:999999\` which is well past the file's EOF.

If check-doctrine-citations is working, all three references fail the gate.
`,
      ),
  },
  {
    script: "check-doctrine-references",
    proves:
      "flags a doctrine doc that cites an identifier-shaped backticked symbol that doesn't appear anywhere in the source corpus (packages/*, services/*, apps/*, scripts/, spec/*.md, per-package CLAUDE.md). The drift class the gate exists to catch — a stale PascalCase type, SCREAMING_SNAKE constant, or camelCase function name surviving in doctrine prose after the code symbol it names was renamed or removed. Sibling of `check-doctrine-citations` one level deeper (path-shaped vs symbol-shaped). Closes the prose-fossil class the 2026-05-18 CAIP-2 canonicality catch and the FIN-2015-G001 prose-fossil catch were instances of.",
    perturb: () =>
      writeFixture(
        `docs/doctrine/${PROBE_PREFIX}stale-symbol.md`,
        `# Probe-only doctrine doc

Cites a fake type \`XyzNonExistentProbeReconciler\` and a fake constant
\`XYZ_NONEXISTENT_PROBE_CONSTANT\` and a fake function \`probeXyzNonExistent\`,
none of which appear in the source corpus.

If check-doctrine-references is working, all three references fail the gate.
`,
      ),
  },
  {
    script: "check-audience-canonical",
    proves:
      'flags an audience literal that is not a member of the closed `TokenAudience` registry. Same drift class the registry exists to catch — a typo at a signing site (`aud: "task:sumbit"`) that pre-registry was a runtime 401 at the verifier.',
    perturb: () =>
      // Drop a relay-scoped file with a canonical-shaped signing-site
      // literal that is NOT in ALL_TOKEN_AUDIENCES. Scope hits
      // services/relay/src (one of the gate's roots); the literal is
      // close enough to a real audience to read like a typo.
      writeFixture(
        `services/relay/src/${PROBE_PREFIX}unknown-audience.ts`,
        `// Probe-only file that mints a token with an unknown audience.
// If check-audience-canonical is working, it refuses to accept this file.
declare function fakeSign(payload: { aud: string }): Promise<string>;
export async function probeMint(): Promise<string> {
  return fakeSign({ aud: "task:sumbit" });
}
`,
      ),
  },
  {
    script: "check-artifact-type-canonical",
    proves:
      'flags an artifact-type literal that is not a member of the closed `ContentArtifactType` registry. Same drift class the registry exists to catch — a typo at a producer site (`artifact_type: "audit_trail"`) that pre-registry was a verifier-side classification miss with no compile-time signal.',
    perturb: () =>
      // Drop a relay-scoped file with a canonical-shaped producer-site
      // literal that is NOT in ALL_CONTENT_ARTIFACT_TYPES. Scope hits
      // services/relay/src (one of the gate's roots); the literal is
      // close enough to a real type to read like a typo.
      writeFixture(
        `services/relay/src/${PROBE_PREFIX}unknown-artifact-type.ts`,
        `// Probe-only file that builds a manifest with an unknown artifact type.
// If check-artifact-type-canonical is working, it refuses to accept this file.
declare function fakeManifest(payload: { artifact_type: string }): Promise<string>;
export async function probeMint(): Promise<string> {
  return fakeManifest({ artifact_type: "audit_trail" });
}
`,
      ),
  },
  {
    script: "check-state-export-signed",
    proves:
      "flags an `app.get(...)` registration in `services/relay/src/state-export.ts` whose handler returns without calling `emitSignedExport(...)`. Drift class: the doctrine §8 coherency gap where state-export endpoints emit unsigned bodies while the doctrine claims signed-by-default.",
    perturb: () =>
      // Inject a synthetic app.get registration just after the helper
      // declaration in state-export.ts. The gate scans the file
      // directly and rejects any app.get whose body lacks the canonical
      // emit-path call. mutateFile restores the original on cleanup.
      mutateFile(`services/relay/src/state-export.ts`, (src) => {
        const probe = `
  // PROBE: synthetic unsigned route — check-state-export-signed must
  // reject this. Reverted by the gate-effective harness on cleanup.
  app.get("/api/v1/__probe-unsigned", (c) => c.json({ probe: true }));
`;
        // Anchor just after the helper's closing brace so the probe
        // sits inside registerStateExportRoutes alongside the real
        // handlers. Anchor string is unique enough to be stable.
        const anchor = `  // --- State vector snapshot ---`;
        const idx = src.indexOf(anchor);
        if (idx === -1) throw new Error("probe anchor missing in state-export.ts");
        return src.slice(0, idx) + probe + "\n" + src.slice(idx);
      }),
  },
  {
    script: "check-state-export-signed",
    proves:
      "flags a state read served via a NON-GET verb (here app.post) that emits no signed manifest — the verb-scope widening (2026-05-30). Pre-widening the gate scanned only app.get, so a read smuggled in under POST/PUT/ALL escaped; this probe injects an unsigned app.post and asserts the widened scan now catches it. (The sibling probe above proves the original app.get path.)",
    perturb: () =>
      mutateFile(`services/relay/src/state-export.ts`, (src) => {
        const probe = `
  // PROBE: synthetic unsigned NON-GET read — the verb-widened
  // check-state-export-signed must reject this. Reverted on cleanup.
  app.post("/api/v1/__probe-unsigned-post", (c) => c.json({ probe: true }));
`;
        const anchor = `  // --- State vector snapshot ---`;
        const idx = src.indexOf(anchor);
        if (idx === -1) throw new Error("probe anchor missing in state-export.ts");
        return src.slice(0, idx) + probe + "\n" + src.slice(idx);
      }),
  },
  {
    script: "check-signed-artifact-consumed-verified",
    proves:
      "flags a relay file importing an artifact-verifier from @motebit/state-export-client without calling it — the import-scope widening (2026-05-30). verifyTransparencyDeclaration is a #107 REGISTRY verifier exported by state-export-client; pre-widening Rule A's import scan (crypto|encryption only) was blind to it, so an import-without-call escaped. This probe imports it without a call and asserts Rule A now fires.",
    perturb: () =>
      writeFixture(
        `services/relay/src/${PROBE_PREFIX}consumed_verified_seclient.ts`,
        // Imports a state-export-client artifact-verifier but never calls it.
        // `void X;` references the symbol (no paren) so it is NOT a call site.
        `import { verifyTransparencyDeclaration } from "@motebit/state-export-client";\nvoid verifyTransparencyDeclaration;\n`,
      ),
  },
  {
    script: "check-signed-artifact-verifiers",
    proves:
      "flags an unclassified signed type defined in a VERIFICATION PACKAGE (here packages/crypto/src) — the discovery-scope widening (2026-05-30). Pre-widening the gate discovered only packages/protocol/src, so a signed artifact authored in crypto/encryption/state-export-client was unregisterable and untracked (the IdentityLogAnchorRecord/ContentArtifactManifest class). This probe drops an unregistered signed type into crypto/src and asserts the widened discovery now demands a classification. (The sibling protocol/src probe above proves the original scope.)",
    perturb: () =>
      writeFixture(
        `packages/crypto/src/${PROBE_PREFIX}signed_artifact.ts`,
        [
          `// Probe fixture — an unregistered signed artifact in a verification package.`,
          `export interface ProbeUnregisteredCryptoSignedArtifact {`,
          `  motebit_id: string;`,
          `  signature: string;`,
          `}`,
          ``,
        ].join("\n"),
      ),
  },
  {
    script: "check-state-export-consumer-verifies",
    proves:
      "flags a source file in `apps/` or `packages/` that contains a state-export URL template without importing `@motebit/state-export-client`. Drift class: a consumer fetches a state-export endpoint and discards the producer-signed manifest — invisible truth on the consumer side that the producer-side drift gate cannot catch.",
    perturb: () =>
      // Drop a probe file with a state-export URL template and a fetch
      // call that does NOT route through the verifier package.
      // Located under apps/ to land in one of the gate's scan roots.
      writeFixture(
        `apps/inspector/src/${PROBE_PREFIX}unverified-consumer.ts`,
        `// Probe-only file: fetches a state-export endpoint without
// importing @motebit/state-export-client. The gate must reject.
declare const motebitId: string;
export async function probeFetch(): Promise<unknown> {
  const res = await fetch(\`/api/v1/audit/\${motebitId}\`);
  return res.json();
}
`,
      ),
  },
  {
    script: "check-transparency-onchain-anchored",
    proves:
      "flags a relay startup that constructs a `SolanaMemoSubmitter` without wiring the transparency anchor (`startTransparencyAnchorLoop` or `anchorTransparencyDeclaration`). Drift class: the TOFU/savant gap — the producer-signed declaration goes unanchored, leaving a network-layer trust hole the verifier cannot close from the consumer side.",
    perturb: () =>
      // Mutate services/relay/src/index.ts to remove the transparency
      // anchor wiring while keeping createSolanaMemoSubmitter intact. The
      // gate must reject the file because the submitter is wired but the
      // anchor is not. index.ts wires the anchor via the supervised
      // startTransparencyAnchorLoop call — strip that (and any direct
      // anchor call) so both needles are absent.
      mutateFile(`services/relay/src/index.ts`, (src) => {
        return src.replace(
          /startTransparencyAnchorLoop|anchorTransparencyDeclaration/g,
          "probe_anchor_removed",
        );
      }),
  },
  {
    script: "check-transparency-processors-canonical",
    proves:
      "flags an external hostname the relay/proxy contacts at runtime that's NOT mapped to a disclosed processor in the gate's HOSTNAME_TO_PROCESSOR registry. Drift class: services/relay/CLAUDE.md Rule 10 violation — code adds a `fetch(\"https://X/...\")` to a scanned source tree without the corresponding processor entry in DECLARATION_CONTENT, so PRIVACY.md silently lies about who motebit shares data with. Same shape that landed the OpenAI + Google omission externally caught by ChatGPT audit on 2026-05-13. Probe appends a URL-literal const naming an unmapped host to a stable scanned file; the gate's URL pattern must match it and the undeclared-host arm must fire. byte-identical restoration on cleanup.",
    perturb: () =>
      // Append a URL literal referencing an unmapped external host to
      // a stable scanned file. The gate scans .ts files under
      // services/proxy/src and services/relay/src for "https://X/..."
      // literals; "probe.example.com" is in neither HOSTNAME_TO_PROCESSOR
      // nor MOTEBIT_OWNED_HOSTS, so the gate must fire the undeclared_host
      // finding.
      mutateFile(
        `services/relay/src/push-adapter.ts`,
        (src) =>
          `${src}\n// ${PROBE_PREFIX}transparency_processors_probe\nconst ${PROBE_PREFIX}transparency_processors_url = "https://probe.example.com/api/x";\nvoid ${PROBE_PREFIX}transparency_processors_url;\n`,
      ),
  },
  {
    script: "check-publishable-package-metadata",
    proves:
      "flags a publishable `package.json` whose `repository` block has been dropped — exactly the `@motebit/state-export-client@0.2.0` (2026-05-13) shape that sigstore provenance rejected mid-publish (`could not resolve provenance metadata`). Drift class: the canonical metadata block is a copy-paste convention; without structural enforcement, the next package introduced (or the next editor refactor that nukes the block) fails the same way at the same point in the release pipeline. Probe removes the entire `repository` block from `packages/verifier/package.json` (small, stable publishable target with a hand-edit-safe layout); the gate must flag `missing_repository`. byte-identical restoration on cleanup via mutateFile.",
    perturb: () =>
      // Strip the `repository` block from packages/verifier/package.json
      // while preserving every other field. The block is structured
      // `"repository": { … },` followed by a newline; the regex matches
      // from the opening quote through the closing brace + trailing
      // comma + the line-ending whitespace so the surrounding fields
      // stay valid JSON. mutateFile restores byte-identical on cleanup.
      mutateFile(`packages/verifier/package.json`, (src) =>
        src.replace(/\s*"repository":\s*\{[^}]*\},\n/, "\n"),
      ),
  },
  {
    script: "check-publishable-package-metadata",
    proves:
      'flags a publishable package whose `files` allowlist omits its own CHANGELOG.md, so the tarball ships with no changelog (found 2026-10-17 on all 12 published packages). Probe removes the "CHANGELOG.md" entry from packages/verifier/package.json; the gate must flag `changelog_not_shipped`. byte-identical restoration on cleanup via mutateFile.',
    perturb: () =>
      mutateFile(`packages/verifier/package.json`, (src) => src.replace(/\s*"CHANGELOG\.md",/, "")),
  },
  {
    script: "check-slab-chrome-coverage",
    proves:
      'flags a slab-chrome dispatcher silently regressing to a partial-matrix shape. Drift class: the doctrine line `chrome-as-state-render.md` § \'each register is an information shape, not a UI component\' is satisfied by every cell of the (controlState × embodimentMode) matrix being NAMED in the dispatcher\'s source — code literal or JSDoc, doctrine accepts either. A refactor that drops a `case "paused":` AND the corresponding doctrine-comment reference would regress the matrix to 3-of-4 states with no compile-time signal; the gate catches the structural-erasure shape. Probe rewrites every `paused` literal in `apps/mobile/src/slab-chrome.ts` to `PAUSED_REMOVED`; the gate must surface `control state "paused" not handled`. byte-identical restoration on cleanup via mutateFile.',
    perturb: () =>
      // Remove every `paused` literal from the mobile dispatcher. The
      // gate scans for state-name literals in backtick/quote-quoted
      // form; rewriting every occurrence to a non-matching token
      // strips the structural mention and forces the missing-state
      // failure mode without altering compilation semantics
      // (TypeScript won't fail since `paused` is a string-literal in
      // the source, not a type member name in this file).
      mutateFile(`apps/mobile/src/slab-chrome.ts`, (src) =>
        src.replace(/paused/g, "PAUSED_REMOVED"),
      ),
  },
  {
    script: "check-routing-decision-coverage",
    proves:
      "flags an auto-router CONSUMER silently inlining routing logic instead of dispatching through the protocol primitive. Drift class: a future PR that 'optimizes' the proxy's auto-routing by reverting to inline TASK_MODEL_MAP lookup without consuming `dispatchRouting` from @motebit/policy regresses the protocol-first / matrix-as-primitive commitment. The gate catches the missing import + missing call structurally. Probe renames the `dispatchRouting` import (and its call sites) in `services/proxy/src/app/v1/messages/route.ts`; gate must surface the missing-import and missing-entry-call violations. byte-identical restoration on cleanup via mutateFile.",
    perturb: () =>
      // Rename the dispatchRouting import + call sites in the proxy's
      // auto-routing path. The gate's import regex looks for
      // `dispatchRouting` in `from "@motebit/policy"` context;
      // rewriting the identifier strips both the import and the call
      // sites at once, triggering BOTH the missing-import and
      // missing-entry-call violations the gate is designed to catch.
      mutateFile(`services/proxy/src/app/v1/messages/route.ts`, (src) =>
        src.replace(/dispatchRouting/g, "routingFnDisabled"),
      ),
  },
  {
    script: "check-event-type-canonical",
    proves:
      'flags the EventType three-way lock breaking — a value added to the enum without updating ALL_EVENT_TYPES, or vice versa. Drift class: the registry rotation that passes `tsc` but breaks the iteration-array contract; the most common failure mode for closed registries with split enum + array homes. Probe rewrites every `"memory_formed"` literal in `packages/protocol/src/event-type.ts` to `"memory_formd"` (typo); gate must surface the sibling-alignment violation (enum has `memory_formed` but ALL_EVENT_TYPES no longer contains it). byte-identical restoration on cleanup via mutateFile.',
    perturb: () =>
      // Corrupt one value in ALL_EVENT_TYPES so it no longer matches
      // the enum. The gate's three-way sibling-alignment block flags
      // the mismatch.
      mutateFile(`packages/protocol/src/event-type.ts`, (src) =>
        src.replace(/"memory_formed"/g, '"memory_formd"'),
      ),
  },
  {
    script: "check-settlement-mode-canonical",
    proves:
      'flags the SettlementMode three-way lock breaking — a value rotated in `ALL_SETTLEMENT_MODES` (or in the gate\'s reference, or in the union) without updating the siblings. Drift class: same shape as the EventType probe, but the union AND array live in the same file (`packages/protocol/src/settlement-mode.ts`), so the probe must target only the array entry (not the union arm) — `"relay",` matches only the array because the union form uses ` | `. Probe rewrites the comma-bearing array entry; gate must surface the sibling-alignment violation (union has `relay` but ALL_SETTLEMENT_MODES contains `realy` instead). byte-identical restoration on cleanup via mutateFile.',
    perturb: () =>
      // Corrupt one value in ALL_SETTLEMENT_MODES so it no longer
      // matches the union. The trailing comma `,` distinguishes the
      // array entry from the union arm (the union uses ` | ` after
      // each literal).
      mutateFile(`packages/protocol/src/settlement-mode.ts`, (src) =>
        src.replace(/"relay",/g, '"realy",'),
      ),
  },
  {
    script: "check-eval-kind-canonical",
    proves:
      "flags the EvalKind four-way lock breaking — the crypto-side EVAL_KINDS_MIRROR rotated without the protocol registry (or vice versa). The mirror exists because crypto keeps zero runtime monorepo deps, so verifyEvalAttestation's fail-closed intake cannot import ALL_EVAL_KINDS; the gate is what keeps the duplication honest. Probe corrupts the mirror's single member; the gate must surface the four-way alignment violation. byte-identical restoration via mutateFile.",
    perturb: () =>
      mutateFile(`packages/crypto/src/eval-attestation.ts`, (src) =>
        src.replace(
          'EVAL_KINDS_MIRROR: readonly string[] = Object.freeze(["verification_audit"])',
          'EVAL_KINDS_MIRROR: readonly string[] = Object.freeze(["verification_audlt"])',
        ),
      ),
  },
  {
    script: "check-archetype-slate",
    proves:
      "flags the archetype slate drifting across its three declaration surfaces — a display name changed in the conformance probe without the docs gallery (or a service dropped from one surface). Probe corrupts the Auditor's displayName in ARCHETYPES; the gate must surface the display-name drift against the gallery table. byte-identical restoration via mutateFile.",
    perturb: () =>
      mutateFile(`scripts/archetype-conformance.ts`, (src) =>
        src.replace('displayName: "The Auditor"', 'displayName: "The Auditer"'),
      ),
  },
  {
    script: "check-home-seed-basis",
    proves:
      "flags the home seed's live-accessor coupling breaking — the assembly site answering a config key from something other than its named live accessor (a cached boolean, a constant, a hand-authored bit). Probe rewrites the `relay` key's live syncStatus comparison to a constant true; assertion 2 must fire. byte-identical restoration via mutateFile.",
    perturb: () =>
      mutateFile(`apps/web/src/web-app.ts`, (src) =>
        src.replace('relay: this._syncStatus === "connected",', "relay: true,"),
      ),
  },
  {
    script: "check-identity-authority-writers",
    proves:
      "flags a new door that writes identity authority without naming its principal — the shape of #701, #713 and #719, each of which cut a write beside the doors that already had the rule, without the rule. Probe reintroduces the #713 door verbatim: an UPDATE of agent_registry.public_key inside the federation revocation ingest, where the only thing 'authorizing' it is a peer signature over a payload that does not cover the key and a peering handshake that takes no authorization at all. The UNREGISTERED branch must fire and name federation.ts. Chosen because it is the actual defect that shipped, not a synthetic one — the perturbation is selected by the PREDICATE the gate enforces (an unregistered write into a listed table), never by a literal copied from the registry. byte-identical restoration via mutateFile.",
    perturb: () =>
      mutateFile(`services/relay/src/federation.ts`, (src) =>
        src.replace(
          '      case "credential_revoked": {',
          '      case "credential_revoked": {\n        db.prepare("UPDATE agent_registry SET public_key = ? WHERE motebit_id = ?").run(event.new_public_key, event.motebit_id);',
        ),
      ),
  },
  {
    script: "check-identity-authority-writers",
    proves:
      "flags an identity-row writer that reads its owner around `unwrapBound` — #846 v4 makes BoundIdentity a runtime capability (an ES-private-field object only identity-binding.ts constructs), and a forgery throws only because every registered writer reads its owner through `unwrapBound`, the private-brand check. A writer that casts `owner` to a string instead accepts any forged value (the #860 review's six forgeries all reach it). Probe rewrites setSubscriptionStatus's `unwrapBound(owner)` into `owner as unknown as string`; the OWNER READ AROUND arm must fire. byte-identical restoration via mutateFile.",
    perturb: () =>
      mutateFile(`services/relay/src/subscriptions.ts`, (src) =>
        src.replace("  const id = unwrapBound(owner);", "  const id = owner as unknown as string;"),
      ),
  },
  {
    script: "check-identity-authority-writers",
    proves:
      "flags an upsert that re-files through a QUOTED identity column — the #860 review's V1: `\"motebit_id\" = excluded.motebit_id` in the bond upsert's DO UPDATE SET passed v3's bare-name regex, and in real SQLite moves another identity's bond row to the inserter. The SET-target reader normalizes quoting; REFILE (upsert) must fire. byte-identical restoration via mutateFile.",
    perturb: () =>
      mutateFile(`services/relay/src/bond-store.ts`, (src) =>
        src.replace(
          "       bonded_address    = excluded.bonded_address,\n",
          '       bonded_address    = excluded.bonded_address,\n       "motebit_id" = excluded.motebit_id,\n',
        ),
      ),
  },
  {
    script: "check-identity-authority-writers",
    proves:
      "flags an upsert that re-files through a ROW-VALUE target — the #860 review's V2: `(motebit_id, bonded_address) = (excluded.motebit_id, excluded.bonded_address)` passed v3 because the item did not START with the column name. The reader parses row-value targets; REFILE (upsert) must fire. byte-identical restoration via mutateFile.",
    perturb: () =>
      mutateFile(`services/relay/src/bond-store.ts`, (src) =>
        src.replace(
          "       bonded_address    = excluded.bonded_address,\n",
          "       (motebit_id, bonded_address) = (excluded.motebit_id, excluded.bonded_address),\n",
        ),
      ),
  },
  {
    script: "check-identity-authority-writers",
    proves:
      "flags an upsert whose owner scope is weakened by OR — the #860 review's V3: `WHERE t.motebit_id = excluded.motebit_id OR t.backing_state != 'backed'` still CONTAINED the owner conjunct, which is all v3 looked for, and updates another identity's row whenever the disjunct holds. The WHERE must be a pure conjunction; OWNER SCOPE WEAKENED must fire. byte-identical restoration via mutateFile.",
    perturb: () =>
      mutateFile(`services/relay/src/bond-store.ts`, (src) =>
        src.replace(
          "     WHERE relay_bond_commitments.motebit_id = excluded.motebit_id`,",
          "     WHERE relay_bond_commitments.motebit_id = excluded.motebit_id OR relay_bond_commitments.backing_state != 'backed'`,",
        ),
      ),
  },
  {
    script: "check-identity-authority-writers",
    proves:
      "flags the BoundIdentity minting path escaping its module — the capability is unforgeable only while the constructor's key is module-private. Probe exports MINT_KEY from identity-binding.ts (any module could then construct a BoundIdentity for any identity); PRIVATE MINT EXPORTED must fire. byte-identical restoration via mutateFile.",
    perturb: () =>
      mutateFile(`services/relay/src/identity-binding.ts`, (src) =>
        src.replace("const MINT_KEY: unique symbol", "export const MINT_KEY: unique symbol"),
      ),
  },
  {
    script: "check-identity-authority-writers",
    proves:
      "flags an upsert that re-files another identity's row — the #853 review's second bypass: `ON CONFLICT(conversation_id) DO UPDATE SET motebit_id = excluded.motebit_id` is an UPDATE the UPDATE regex never saw, so a push naming another identity's conversation_id moved that row to the pusher. The upsert arm must fire (REFILE). Probe adds the assignment to the sync conversation upsert in data-sync.ts. byte-identical restoration via mutateFile.",
    perturb: () =>
      mutateFile(`services/relay/src/data-sync.ts`, (src) =>
        src.replace(
          "ON CONFLICT(conversation_id) DO UPDATE SET\n",
          "ON CONFLICT(conversation_id) DO UPDATE SET\n         motebit_id = excluded.motebit_id,\n",
        ),
      ),
  },
  {
    script: "check-money-authority",
    proves:
      "flags the R4 standing-authority block disappearing from policy-gate.ts — the invariant that an R4_MONEY tool call never auto-executes without a verified standing-delegation grant. Drift class: a refactor that deletes or inverts the grant check (or reorders it ahead of the trust-level switch) silently re-opens 'Trusted caller auto-executes money'. Probe inverts the null-check (`== null` → `!= null`) so the gate's ordered marker regex no longer matches; assertion 1 must fire. byte-identical restoration via mutateFile.",
    perturb: () =>
      mutateFile(`packages/policy/src/policy-gate.ts`, (src) =>
        src.replace(/ctx\.verifiedGrant == null/g, "ctx.verifiedGrant != null"),
      ),
  },
  {
    script: "check-money-authority",
    proves:
      "flags the R4 standing-authority block NEUTRALIZED in place — `if (false && profile.risk >= RiskLevel.R4_MONEY && !needsApproval && ctx.verifiedGrant == null)`. The condition text is still present, so the old substring marker stayed green while a grantless R4 call under a permissive band auto-executed money; assertion 1 now matches the whole statement (`if (` + condition + `{ needsApproval = true; }`) and must fire. byte-identical restoration via mutateFile.",
    perturb: () =>
      mutateFile(`packages/policy/src/policy-gate.ts`, (src) =>
        src.replace(
          "if (profile.risk >= RiskLevel.R4_MONEY && !needsApproval && ctx.verifiedGrant == null) {",
          "if (false && profile.risk >= RiskLevel.R4_MONEY && !needsApproval && ctx.verifiedGrant == null) {",
        ),
      ),
  },
  {
    script: "check-money-authority",
    proves:
      "flags an ASSIGNMENT-form verifiedGrant producer outside the audited producer — `ctx.verifiedGrant = { grant_id, verified_at }`. The old scan matched only the object-literal property form (`verifiedGrant: {`), so minting authority by assignment stayed green; assertion 3 must fire. writeFixture-and-delete (no real file mutated).",
    perturb: () =>
      writeFixture(
        `packages/runtime/src/${PROBE_PREFIX}grant_assign.ts`,
        'export function probe(ctx: { verifiedGrant?: unknown }): void {\n  ctx.verifiedGrant = { grant_id: "g", verified_at: 0 };\n}\n',
      ),
  },
  {
    script: "check-ceiling-from-grant",
    proves:
      "flags an unsanctioned blast-radius enforcement call site — the drift class where a new consumer calls evaluateBlastRadius/tryConsume directly with a config-sourced or hand-built ceiling instead of routing through createMoneyMeter (whose ceiling provably comes from the verified grant's signed spend_ceiling via spendCeilingFromGrant — spec/standing-delegation-v1.md §3.3 rule 2). Probe plants a production file under packages/runtime/src that calls evaluateBlastRadius with an inline literal ceiling; assertion 3 must fire with the route-through-createMoneyMeter repair. writeFixture-and-delete (no real file mutated).",
    perturb: () =>
      writeFixture(
        `packages/runtime/src/${PROBE_PREFIX}ceiling_bypass.ts`,
        'import { evaluateBlastRadius, freshGrantSpendState } from "@motebit/policy";\nexport const probe = () =>\n  evaluateBlastRadius({ lifetime_limit_micro: 1 }, freshGrantSpendState("g", 0), { amount_micro: 1, counterparty: "x" }, 0, 0);\n',
      ),
  },
  {
    script: "check-local-tool-gated",
    proves:
      "flags the invokeLocalTool policy-gate bypass reopening — the surface-authority keystone that a local-tool affordance routes through the same gate as the AI loop (finding h). Drift class: a refactor that drops the `this.policy.validate(` call (or moves the tool execution ahead of it) silently restores the direct `toolRegistry.execute` bypass that signed a receipt for an ungated side-effect. Probe neutralizes the validate call inside motebit-runtime.ts (`this.policy.validate(` → `this.policy.__novalidate(`) so the method-scoped marker scan no longer finds it; assertion 1 must fire. byte-identical restoration via mutateFile.",
    perturb: () =>
      mutateFile(`packages/runtime/src/motebit-runtime.ts`, (src) =>
        src.replace("this.policy.validate(toolDef", "this.policy.__novalidate(toolDef"),
      ),
  },
  {
    script: "check-runtime-host-election",
    proves:
      "flags a NEW shared-machine runtime construction site that skips the election — the regression the daemon-desktop unification arc forbids (a second `new MotebitRuntime(` entry point under apps/cli or apps/desktop becomes a second uncoordinated authority over one identity key + one SQLite). Probe plants an unregistered construction file under `apps/cli/src`; the gate's closed-registry scan must surface it as `not a registered construction site` (the 'no silent new authority' lock). The sibling regression — deleting the election call from a registered site's electionVia file — is the gate's other arm, verified during development. writeFixture-and-delete (no real file mutated).",
    perturb: () =>
      writeFixture(
        `apps/cli/src/${PROBE_PREFIX}runtime_construct.ts`,
        "export const probe = () => new MotebitRuntime({} as never, {} as never);\n",
      ),
  },
  {
    script: "check-memory-source-canonical",
    proves:
      'flags the MemorySource three-way lock breaking — a value rotated in `ALL_MEMORY_SOURCES` without updating the union (or the gate\'s reference). Drift class: single-file registry, same shape as the SettlementMode probe — union AND array live in `packages/protocol/src/memory-source.ts`, so the probe targets the comma-bearing array entry (`"user_stated",`); the union arm uses leading `| ` with no trailing comma and the MEMORY_SOURCE_MARKERS key form is unquoted (`user_stated:`), so neither is touched. Gate must surface the sibling-alignment violation. byte-identical restoration on cleanup via mutateFile.',
    perturb: () =>
      // Corrupt one value in ALL_MEMORY_SOURCES so it no longer matches
      // the union. The quoted, comma-bearing form matches only the
      // frozen-array entry.
      mutateFile(`packages/protocol/src/memory-source.ts`, (src) =>
        src.replace(/"user_stated",/g, '"user_statd",'),
      ),
  },
  {
    script: "check-memory-source-canonical",
    proves:
      "flags a foreign principal's turn forming owner provenance (#893) — scan (c), the load-bearing assertion beyond the registry lock: `turnMemorySource` must return `peer_agent` for a foreign turn as its FIRST return, so a customer's `motebit_task` can never surface in the owner's recall as `[from:user]`. Probe deletes the resolver's foreign line (`if (facts.foreignPrincipal === true) return \"peer_agent\";`); the first return becomes the `tool_derived` branch and the gate must surface the resolver-order violation. byte-identical restoration on cleanup via mutateFile.",
    perturb: () =>
      mutateFile(`packages/ai-core/src/memory-provenance.ts`, (src) =>
        src.replace(/^\s*if \(facts\.foreignPrincipal === true\) return "peer_agent";\n/m, ""),
      ),
  },
  {
    script: "check-memory-source-canonical",
    proves:
      "flags a foreign principal's turn reading the owner's conversation (#904, #943 round 9) — scan (d)(ii), the per-turn view: `ConversationManager.forTurn(principal)` must hand a FOREIGN principal the inert `FOREIGN_TURN_CONVERSATION`, so a caller's `motebit_query` is built without the owner's history and writes none of it. Probe deletes that line, so a foreign turn gets the owner's live view; the gate must surface the per-turn-view violation. byte-identical restoration on cleanup via mutateFile.",
    perturb: () =>
      mutateFile(`packages/runtime/src/conversation.ts`, (src) =>
        src.replace("    if (principal.foreign) return FOREIGN_TURN_CONVERSATION;\n", ""),
      ),
  },
  {
    script: "check-memory-source-canonical",
    proves:
      "flags a runtime-wide \"foreign turn in flight\" mark (#943 round 9) — scan (e)(ii-h), the call-path law: foreign-ness travels on the call path (`TurnPrincipal` / `ToolCall`), never as runtime state a shared backend reads — the flaw that gave the OWNER's own concurrent calls (a completion, a recall tap) the stranger's refusal while a customer's task ran. Probe re-introduces the removed `_foreignTurn` field on the runtime; the gate must surface the ambient-mark violation. byte-identical restoration on cleanup via mutateFile.",
    perturb: () =>
      mutateFile(`packages/runtime/src/motebit-runtime.ts`, (src) =>
        src.replace(
          "  private _turnReceiptKey: symbol | null = null;\n",
          "  private _foreignTurn = false;\n  private _turnReceiptKey: symbol | null = null;\n",
        ),
      ),
  },
  {
    script: "check-memory-source-canonical",
    proves:
      "flags a foreign principal's turn recalling the owner's memories (#943) — scan (e)(i), the loop's one recall chokepoint: `runTurnStreaming` must call `recallOwnerInterior` only as `foreign ? foreignTurnRecall() : await recallOwnerInterior(…)`. Probe replaces the guard with `false`, so every turn recalls; the gate must surface the recall-chokepoint violation. byte-identical restoration on cleanup via mutateFile.",
    perturb: () =>
      mutateFile(`packages/ai-core/src/loop.ts`, (src) =>
        src.replace(
          "const interior: OwnerInteriorRecall = foreign",
          "const interior: OwnerInteriorRecall = false",
        ),
      ),
  },
  {
    script: "check-memory-source-canonical",
    proves:
      "flags a server-side read of the owner's memories served to a non-owner (#943) — scan (f)(i): every MCP tool/resource handler that calls a memory read must open with `const principal = this.ownerPrincipal(extra); if (principal === null) …refuse`. Probe replaces `motebit_recall`'s owner check with a constant owner verdict; the gate must surface the missing-owner-check violation. byte-identical restoration on cleanup via mutateFile.",
    perturb: () =>
      mutateFile(`packages/mcp-server/src/index.ts`, (src) =>
        src.replace(
          "const principal = this.ownerPrincipal(extra);\n          if (principal === null) {",
          'const principal = "owner" as const;\n          if (principal === null) {',
        ),
      ),
  },
  {
    script: "check-memory-source-canonical",
    proves:
      "flags a turn sink reaching the owner's delegation-receipt record (#943) — scan (g)(iv): the owner's record (`drainOwner`) is read only by its one owner-only accessor, so a customer's task receipt can never embed the owner's hires. Probe is the cold reviewer's own injection: the sendMessageStreaming sink also drains the owner record into the task's receipts; the gate must surface the owner-record-read violation (the tests caught it before; the gate stayed green). byte-identical restoration on cleanup via mutateFile.",
    perturb: () =>
      mutateFile(`packages/runtime/src/motebit-runtime.ts`, (src) =>
        src.replace(
          "      this._turnReceiptScope.sink = options.onDelegationReceipts;",
          "      const sink = options.onDelegationReceipts;\n      this._turnReceiptScope.sink = (r) => sink([...r, ...this.turnReceipts.drainOwner()]);",
        ),
      ),
  },
  {
    script: "check-memory-source-canonical",
    proves:
      "flags a surface merging owner-connected MCP tools straight into the runtime's tool registry (#943 round 5) — scan (g)(vii): the CLI REPL connected `mcp_servers` into its own registry and merged it into the runtime registry, so the tools were never `localOnly` and a foreign turn / attached `motebit serve` reached them. Probe reintroduces a pre-merge into the runtime registry in apps/cli/src/index.ts; the gate must surface the runtime-registry-merge violation. byte-identical restoration on cleanup via mutateFile.",
    perturb: () =>
      mutateFile(`apps/cli/src/index.ts`, (src) =>
        src.replace(
          "mcpAdapters = wired.adapters;",
          "mcpAdapters = wired.adapters;\n      runtime.getToolRegistry().merge(toolRegistry);",
        ),
      ),
  },
  // ── #956: the peer-memory write chokepoint. Every probe is ADDITIVE —
  // it adds a site and never replaces an existing one, so a green run
  // means the gate saw the new site, not that an old one vanished.
  {
    script: "check-peer-memory-write-chokepoint",
    proves:
      "(a) flags a NEW raw service-style write — `runtime.memory.formMemory(...)` in packages/mcp-server/src, the #956 shape (a stranger's motebit_remember content written with no governor). Rule 1 (mcp-server holds no graph write) and Rule 4 (unallowlisted graph write) must fire. writeFixture-and-delete.",
    perturb: () =>
      writeFixture(
        `packages/mcp-server/src/${PROBE_PREFIX}raw_peer_write.ts`,
        'export const probe = (runtime: any, c: string) =>\n  runtime.memory.formMemory({ content: c, confidence: 0.7, sensitivity: "none" }, []);\n',
      ),
  },
  {
    script: "check-peer-memory-write-chokepoint",
    proves:
      "(b) flags a peer-write definition that calls storePeerMemory AND a raw formMemory — the attached `peer_memory_store` arm gains a raw write beside its governed one (the definition count stays four, so only the forbidden-name rule and Rule 4 can catch it). byte-identical restoration on cleanup via mutateFile.",
    perturb: () =>
      mutateFile("packages/runtime/src/attached-surface.ts", (src) =>
        src.replace(
          '      const content = reqString(kind, params, "content");\n',
          '      const content = reqString(kind, params, "content");\n      await runtime.memory.formMemory({ content, confidence: 0.7, sensitivity: SensitivityLevel.None, source: "user_stated" }, []);\n',
        ),
      ),
  },
  {
    script: "check-peer-memory-write-chokepoint",
    proves:
      '(c) flags a RENAMED peer write that stamps the `"peer_agent"` literal (no `storeMemory` name, no graph-write identifier) — Rule 3, the literal tripwire. writeFixture-and-delete.',
    perturb: () =>
      writeFixture(
        `apps/cli/src/${PROBE_PREFIX}renamed_peer_write.ts`,
        'export const probe = { rememberForPeer: (sink: { write(x: unknown): void }, c: string) => sink.write({ content: c, source: "peer_agent" }) };\n',
      ),
  },
  {
    script: "check-peer-memory-write-chokepoint",
    proves:
      '(d) flags a graph write by BRACKET access — `runtime.memory["formMemory"](...)` — which no identifier scan sees; Rule 4 counts the string literal. writeFixture-and-delete.',
    perturb: () =>
      writeFixture(
        `packages/runtime/src/${PROBE_PREFIX}bracket_write.ts`,
        'export const probe = (runtime: any) => runtime.memory["formMemory"]({}, []);\n',
      ),
  },
  {
    script: "check-peer-memory-write-chokepoint",
    proves:
      "(e) flags a FIFTH `storeMemory` definition written as method shorthand with a return-type annotation that bypasses storePeerMemory — Rule 2's exact count and its routes-through-the-chokepoint check. writeFixture-and-delete.",
    perturb: () =>
      writeFixture(
        `apps/cli/src/${PROBE_PREFIX}method_store.ts`,
        "export const probe = {\n  async storeMemory(c: string): Promise<{ ok: true; node_id: string }> {\n    return { ok: true, node_id: c };\n  },\n};\n",
      ),
  },
  {
    script: "check-peer-memory-write-chokepoint",
    proves:
      "(f) flags a FIFTH `storeMemory` definition as a SHORTHAND property inside a multi-line object list — Rule 2's exact count. writeFixture-and-delete.",
    perturb: () =>
      writeFixture(
        `apps/cli/src/${PROBE_PREFIX}shorthand_store.ts`,
        "const listTools = () => [];\nconst storeMemory = async (c: string) => ({ ok: true as const, node_id: c });\nconst getState = () => ({});\nexport const probe = {\n  listTools,\n  storeMemory,\n  getState,\n};\n",
      ),
  },
  {
    script: "check-peer-memory-write-chokepoint",
    proves:
      "(g) flags an unallowlisted `.formMemory(` in apps/cli that stamps `turnMemorySource(...)` — no `peer_agent` literal and no storeMemory name, so only Rule 4's allowlist can catch it (the Rule-3 bypass case). writeFixture-and-delete.",
    perturb: () =>
      writeFixture(
        `apps/cli/src/${PROBE_PREFIX}turn_source_write.ts`,
        'import { turnMemorySource } from "@motebit/ai-core";\nexport async function probe(rt: any, c: string) {\n  return rt.memory.formMemory({ content: c, confidence: 0.7, sensitivity: "none", source: turnMemorySource({ foreignPrincipal: true, toolCallsSucceeded: 0 }) }, []);\n}\n',
      ),
  },
  {
    script: "check-peer-memory-write-chokepoint",
    proves:
      "(h) flags a THIRD raw write inside an allowlisted function — `consolidatePhase` is allowlisted for exactly 2; Rule 4's exact count must refuse a third. byte-identical restoration on cleanup via mutateFile.",
    perturb: () =>
      mutateFile("packages/runtime/src/consolidation-cycle.ts", (src) =>
        src.replace(
          "  const consolidationProvider = deps.getConsolidationProvider?.() ?? null;\n",
          "  const consolidationProvider = deps.getConsolidationProvider?.() ?? null;\n  if (ctx.signal.aborted) await deps.memory.formMemory({} as never, []);\n",
        ),
      ),
  },
  {
    script: "check-peer-memory-write-chokepoint",
    proves:
      "(i) flags `formMemoriesFromCandidates` imported and called from apps/cli — the batch formation entry point is a graph write too (Rule 4 name set). writeFixture-and-delete.",
    perturb: () =>
      writeFixture(
        `apps/cli/src/${PROBE_PREFIX}batch_write.ts`,
        'import { formMemoriesFromCandidates } from "@motebit/memory-graph";\nexport const probe = (d: any) => formMemoriesFromCandidates(d, [], []);\n',
      ),
  },
  {
    script: "check-peer-memory-write-chokepoint",
    proves:
      "(j) flags a graph write through `.formMemory.call(...)` — the identifier sits under a `.call` receiver, not a direct call. writeFixture-and-delete.",
    perturb: () =>
      writeFixture(
        `packages/runtime/src/${PROBE_PREFIX}call_write.ts`,
        "export const probe = (rt: any, c: unknown) => rt.memory.formMemory.call(rt.memory, c, []);\n",
      ),
  },
  {
    script: "check-peer-memory-write-chokepoint",
    proves:
      "(k) flags a raw graph write in a `.tsx` file — the scan covers .ts/.tsx/.mts/.cts, not .ts alone. writeFixture-and-delete.",
    perturb: () =>
      writeFixture(
        `apps/web/src/${PROBE_PREFIX}tsx_write.tsx`,
        "export const Probe = (props: { rt: any }) => {\n  void props.rt.memory.formMemory({}, []);\n  return <div />;\n};\n",
      ),
  },
  {
    script: "check-peer-memory-write-chokepoint",
    proves:
      "(l) flags a peer-write definition that calls storePeerMemory and then `supersedeMemoryByNodeId` — the supersede write is in the forbidden union (Rule 1 ∪ Rule 4) and the Rule-4 name set (v6 M1). The attached arm gains the call; the definition count stays four. byte-identical restoration on cleanup via mutateFile.",
    perturb: () =>
      mutateFile("packages/runtime/src/attached-surface.ts", (src) =>
        src.replace(
          '      const content = reqString(kind, params, "content");\n',
          '      const content = reqString(kind, params, "content");\n      await runtime.memory.supersedeMemoryByNodeId("n", content, [], undefined as never);\n',
        ),
      ),
  },
  {
    script: "check-peer-memory-write-chokepoint",
    proves:
      '(m) flags a graph write whose name is laundered through a const — `const k = "formMemory" as const; runtime.memory[k](...)` — no identifier and no bracket literal at the call; Rule 4 counts the string literal wherever it sits (v6 L2). writeFixture-and-delete.',
    perturb: () =>
      writeFixture(
        `packages/runtime/src/${PROBE_PREFIX}const_key_write.ts`,
        'const k = "formMemory" as const;\nexport const probe = (runtime: any) => runtime.memory[k]({}, []);\n',
      ),
  },
  {
    script: "check-agent-revocation-reason-canonical",
    proves:
      'flags the AgentRevocationReason three-way lock breaking — a value rotated in `ALL_AGENT_REVOCATION_REASONS` without updating the union (or gate reference). Drift class: same shape as the SettlementMode probe — union AND array share one file (`packages/protocol/src/agent-revocation.ts`), so the probe targets the comma-bearing array entry (`"spam",`) which matches only the array (the union form uses ` | `). Gate must surface the sibling-alignment violation (union has `spam` but ALL_AGENT_REVOCATION_REASONS contains `spamm` instead). byte-identical restoration on cleanup via mutateFile.',
    perturb: () =>
      mutateFile(`packages/protocol/src/agent-revocation.ts`, (src) =>
        src.replace(/"spam",/g, '"spamm",'),
      ),
  },
  {
    script: "check-sigil-renderer-parity",
    proves:
      "flags the web + desktop + mobile agent-sigil renderers drifting — the same agent rendering a DIFFERENT mark per surface. Probe rewrites a geometry constant (`nodeR = size * 0.058` → `size * 0.07`, the node radius) in the desktop copy only; the gate must surface the code-region divergence against the canonical web copy. byte-identical restoration on cleanup via mutateFile.",
    perturb: () =>
      mutateFile(`apps/desktop/src/ui/agent-sigil.ts`, (src) =>
        src.replace("const nodeR = size * 0.058;", "const nodeR = size * 0.07;"),
      ),
  },
  {
    script: "check-merkle-tree-hash-canonical",
    proves:
      "flags an inline RFC 6962 domain-separation tag byte outside the two allowlisted Merkle primitives — the LOAD-BEARING assertion (`check-suite-dispatch` shape, NOT vacuous registry self-consistency): the `0x00` leaf / `0x01` node tag may live ONLY in `packages/crypto/src/merkle.ts` + `packages/encryption/src/merkle.ts`, so a second hand-rolled Merkle combine/leaf that silently ships RFC-6962-minus-§2.1 hashing is caught. Drift class: a new anchor consumer copy-pastes the tag-prepend idiom instead of routing through `canonicalLeaf`/`verifyMerkleInclusion`. Probe appends a `new Uint8Array([0x01])` line to a non-allowlisted source file; the gate's tag-localization scan must surface it. byte-identical restoration on cleanup via mutateFile.",
    perturb: () =>
      // Append a stray domain-tag byte to a non-allowlisted leaf-builder file.
      // The gate scans every `packages/**/src` `.ts` (minus the two primitives)
      // for `new Uint8Array([0x0{0,1}])` and must flag this line.
      mutateFile(
        "packages/crypto/src/credential-anchor.ts",
        (src) => `${src}\nconst __probe_domain_tag = new Uint8Array([0x01]);\n`,
      ),
  },
  {
    script: "check-signed-text-wellformed",
    proves:
      "flags a receipt signer that signs `canonicalJson` bytes past the guarded canonicalizer — the bypass that let review rounds 1–4 find one malformed-text field at a time (docs/design/payment-receipt-wellformed-stop-condition.md §3). Probe reverts `signExecutionReceipt`'s `canonicalJsonForSigning(body)` to `canonicalJson(body)`; the gate's AST scan must name signExecutionReceipt. byte-identical restoration on cleanup via mutateFile.",
    perturb: () =>
      mutateFile("packages/crypto/src/artifacts.ts", (src) =>
        src.replace(
          "const canonical = canonicalJsonForSigning(body);",
          "const canonical = canonicalJson(body);",
        ),
      ),
  },
  {
    script: "check-third-party-tx-signing",
    proves:
      "flags the Jupiter shape — a Solana transaction deserialized from bytes a third party built, then signed with the identity keypair (packages/wallet-solana/src/jupiter.ts before 2026-11-14). Probe appends to the wallet's sweep module a function that does `VersionedTransaction.deserialize(bytes)` then `tx.sign([keypair])`; the gate's taint scan must name it. byte-identical restoration on cleanup via mutateFile.",
    perturb: () =>
      mutateFile(
        "packages/wallet-solana/src/sweep.ts",
        (src) =>
          `${src}\nexport function __probeSignForeignTx(bytes: Uint8Array, keypair: never): void {\n  const tx = VersionedTransaction.deserialize(bytes);\n  tx.sign([keypair]);\n}\n`,
      ),
  },
  {
    script: "check-molecule-spend-containment",
    proves:
      "flags the allowlist a first-party molecule's rails sign for being widened to include mainnet USDC — the one-line edit that would let a deployed Clerk or Research sign a mainnet transfer under configuration alone. Probe rewrites the runner's `MOLECULE_SPENDABLE_MINTS = Object.freeze([USDC_MINT_DEVNET])` to also list the mainnet mint; the gate's AST check of the constant's initializer must name it. byte-identical restoration on cleanup via mutateFile.",
    perturb: () =>
      mutateFile("packages/molecule-runner/src/index.ts", (src) =>
        src.replace(
          "Object.freeze([USDC_MINT_DEVNET])",
          'Object.freeze([USDC_MINT_DEVNET, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"])',
        ),
      ),
  },
  {
    script: "check-cli-operator-token-reader",
    proves:
      "flags a second reader of the relay operator token under apps/cli/src — the one-line edit that would let a CLI command send the token to whatever relay URL it resolved, with no test of the existing sites going red. Probe appends a direct read of the `api` variable to a subcommand file that never held one.",
    perturb: () =>
      mutateFile(
        "apps/cli/src/subcommands/discover.ts",
        (src) =>
          `${src}\nexport const __probeOperatorToken = (): string | undefined =>\n  process.env["MOTEBIT_API_TOKEN"];\n`,
      ),
  },
  {
    script: "check-desktop-no-operator-token",
    proves:
      "flags a desktop source that names the relay operator token again — the one-line edit that would put a static relay master credential back into a desktop request sent to whatever relay URL is current, including through main.ts, which no test can import. Probe appends a read of the `sync_master_token` key-store slot to the desktop config loader.",
    perturb: () =>
      mutateFile(
        "apps/desktop/src/ui/config.ts",
        (src) =>
          `${src}\nexport const __probeOperatorSlot = (invoke: (c: string, a: object) => Promise<unknown>) =>\n  invoke("keyring_get", { key: "sync_master_token" });\n`,
      ),
  },
  {
    script: "check-runtime-single-relay-binding",
    proves:
      "flags a second relay holder in the runtime's delegation paths — the one-field edit (main's granted-spend coordinates) that would let a relay switch or Disconnect leave a call on the previous relay while every existing test stays green. Probe adds a relay-shaped property to the tap manager.",
    perturb: () =>
      mutateFile("packages/runtime/src/invoke-capability.ts", (src) =>
        src.replace(
          "export class InvokeCapabilityManager {",
          "export class InvokeCapabilityManager {\n  private __probeRelay: { syncUrl: string } | null = null;",
        ),
      ),
  },
  {
    script: "check-cli-keyed-sync",
    proves:
      "flags a raw relay sync transport built in the CLI outside the keyed factory — the 2026-11-30 class where a keyless CLI synced events, plans and conversations to the relay in plaintext through bare adapters. Drops a fixture under apps/cli/src that constructs a raw `WebSocketEventStoreAdapter`; the gate names it as outside the keyed factory.",
    perturb: () =>
      writeFixture(
        `apps/cli/src/${PROBE_PREFIX}raw_socket.ts`,
        [
          "// Probe fixture — a relay socket built with no sync key.",
          'import { WebSocketEventStoreAdapter } from "@motebit/sync-engine";',
          'export const raw = new WebSocketEventStoreAdapter({ url: "ws://x", motebitId: "m" });',
          "",
        ].join("\n"),
      ),
  },
  {
    script: "check-goal-artifact-signing",
    proves:
      "flags a per-surface goal-runner that has stopped calling `runtime.signGoalArtifact` — the silent regression that would let goal-fire artifacts persist without a signed `ContentArtifactManifest` envelope. The drift class: a refactor that renames or removes the signing call on one surface (`apps/web/src/goal-scheduler.ts`, `apps/desktop/src/goal-scheduler.ts`, or `apps/mobile/src/goal-scheduler.ts`) passes typecheck because `signGoalArtifact` is optional from the runtime's perspective; the gate is the only catch. Probe rewrites `signGoalArtifact(` to `signGoalArtifactDisabled(` on the web surface; the gate's identifier scan must surface the missing-call violation.",
    perturb: () =>
      // Rename the signing call on web so the literal scan fails. The
      // gate's contains-check looks for `signGoalArtifact(` so the
      // disabled-suffix mutation breaks the match while leaving every
      // sibling surface untouched.
      mutateFile("apps/web/src/goal-scheduler.ts", (src) =>
        src.replace(/signGoalArtifact\(/g, "signGoalArtifactDisabled("),
      ),
  },
  {
    script: "check-closed-registry-canonical",
    proves:
      "flags a registered closed registry silently losing one of its canonical eight artifacts — the meta-invariant over the lattice's unit cell. Drift class: a refactor that drops `isSensitivityLevel` (or `ALL_X` or any other artifact) for one registry regresses the structural completeness of the family without any compile-time signal. Probe rewrites every `isSensitivityLevel` occurrence in `packages/protocol/src/sensitivity.ts` to `isSensitivityLevelDisabled`; the meta-gate must surface `missing_guard_export` for SensitivityLevel. byte-identical restoration on cleanup via mutateFile.",
    perturb: () =>
      // Rename the isSensitivityLevel guard's export in
      // packages/protocol/src/sensitivity.ts. The meta-gate's
      // guard-presence check scans for `export function isX(` in the
      // tooling file; rewriting the identifier strips the export and
      // trips `missing_guard_export`. TypeScript compilation isn't
      // affected at this layer (the gate runs against source text).
      mutateFile(`packages/protocol/src/sensitivity.ts`, (src) =>
        src.replace(/isSensitivityLevel/g, "isSensitivityLevelDisabled"),
      ),
  },
  {
    script: "check-sensitivity-canonical",
    proves:
      'flags the privacy ladder silently regressing — either a sibling-alignment break between the enum + ALL_SENSITIVITY_LEVELS + SENSITIVITY_RANK trio, or a registered consumer dropping a tier reference. Drift class: the most load-bearing closed registry in motebit is the privacy ladder; pre-2026-05-14 it had no `ALL_X` + `isX` + coverage-gate triple (the asymmetry the registry-gate-family audit surfaced). Probe rewrites every `"financial"` literal in `packages/protocol/src/sensitivity.ts` to `"financialish"`; gate must surface the sibling-alignment violation (`level "financial" not found in sensitivity.ts`). byte-identical restoration on cleanup via mutateFile.',
    perturb: () =>
      // Strip the `financial` literal from the protocol's sensitivity
      // file. The gate's sibling-alignment block scans for each
      // LEVELS_REFERENCE entry as a string literal in sensitivity.ts
      // (which holds both ALL_SENSITIVITY_LEVELS and SENSITIVITY_RANK);
      // rewriting `"financial"` to a non-matching token trips the
      // sibling-alignment violation. TypeScript compilation isn't
      // affected (the literal is a string, not a type member).
      mutateFile(`packages/protocol/src/sensitivity.ts`, (src) =>
        src.replace(/"financial"/g, '"financialish"'),
      ),
  },
  {
    script: "check-panel-registry-coverage",
    proves:
      'flags a panel silently dropped from a surface — the registry-binds-renderer invariant. Drift class: a refactor that removes a panel\'s mount-site from one surface (say, mobile drops `AgentsPanel` from `App.tsx`) while the registry keeps `agents` in `SIDE_RAIL_PANELS` regresses the one-pass-delivery commitment without any compile-time signal. The gate catches the missing fingerprint structurally. Probe rewrites every `AgentsPanel` occurrence in `apps/mobile/src/App.tsx` to `AgentsPanelDisabled`; the gate must surface `does not contain fingerprint "AgentsPanel"` for the mobile mount-site. byte-identical restoration on cleanup via mutateFile.',
    perturb: () =>
      // Rename the AgentsPanel component import + JSX in App.tsx. The
      // gate scans for the literal "AgentsPanel" in the mount-site
      // file; rewriting it to a non-matching identifier strips the
      // mount-site fingerprint, triggering the missing-fingerprint
      // violation. TypeScript compilation isn't affected (the gate
      // runs against source text, not the type system).
      mutateFile(`apps/mobile/src/App.tsx`, (src) =>
        src.replace(/AgentsPanel/g, "AgentsPanelDisabled"),
      ),
  },
  {
    script: "check-execution-ledger-receipts-archived",
    proves:
      "flags the execution-ledger reconstruction silently regressing back to v1.0 summary-only semantics. Drift class: the operator-trust gap — without `signed_receipts` sourced from the byte-identical archive, verifiers cannot check inner motebit signatures and the relay's word becomes the trust floor.",
    perturb: () =>
      // Remove the v1.1 spec literal from state-export.ts; the gate
      // must reject the file because the v1.1 path is the closure of
      // the operator-trust gap.
      mutateFile(`services/relay/src/state-export.ts`, (src) =>
        src.replace(/motebit\/execution-ledger@1\.1/g, "motebit/execution-ledger@probe-removed"),
      ),
  },
  {
    script: "check-execution-ledger-inner-receipt-verified",
    proves:
      "flags the consumer-side recursive verification silently regressing to outer-only checks. Drift class: the v1.1 wire change becomes inert at the operator-facing CLI surface; producer ships bytes that no consumer recursively verifies. Same shadow-dependency shape as the producer-only signing pattern the session has been closing.",
    perturb: () =>
      // Remove the import of verifyInnerSignedReceipts from the CLI;
      // the gate must flag the regression because the consumer-side
      // wiring is broken even though the primitive itself still exists.
      mutateFile(`packages/verify/src/cli.ts`, (src) =>
        src.replace(/\bverifyInnerSignedReceipts\b/g, "probe_inner_verifier_removed"),
      ),
  },
  {
    script: "check-readme-public-exports",
    proves:
      "flags a publish-surface package shipping a new public-named export from src/index.ts without README mention. Exactly the 2026-05-11 state-export-client@0.2.0 incident class — `verifyInnerSignedReceipts` shipped under a `minor` Changeset bump but the README was unchanged, so the new function was invisible to npm-page visitors. Probe appends a uniquely-named fixture export to `packages/verifier/src/index.ts`; the gate must catch it because the identifier appears in no README. byte-identical restoration on cleanup.",
    perturb: () =>
      // Append a uniquely-named export to a small publish-surface package
      // (verifier — currently 0 missing exports per the gate). The export
      // identifier is novel enough that it's guaranteed not to appear in
      // README.md, so the gate must flag it.
      mutateFile(
        `packages/verifier/src/index.ts`,
        (src) => `${src}\nexport const ${PROBE_PREFIX}readme_drift_probe = "probe-only";\n`,
      ),
  },
  {
    script: "check-prompt-density",
    proves:
      "flags growth of rule-shaped clauses in `packages/ai-core/src/prompt.ts` beyond the measured baseline. Each `- ` bullet or `<digit>. ` numbered RULES line is a conformance ask; accumulation contaminates the §4 emergent-interior thesis. Smoke-alarm shape: coarse line-count against BASELINE, fires on growth without an intentional bump. Probe appends a synthetic `- ` bullet to the prompt; the gate must catch the +1 against baseline. byte-identical restoration on cleanup. Doctrine: `docs/doctrine/runtime-invariants-over-prompt-rules.md`.",
    perturb: () =>
      mutateFile(
        `packages/ai-core/src/prompt.ts`,
        (src) =>
          `${src}\n// ${PROBE_PREFIX}prompt_density_probe\n- Synthetic bullet that grows the prompt past baseline (probe-only).\n`,
      ),
  },
  {
    script: "check-prompt-budget",
    proves:
      "flags absolute byte growth of template-literal content in `packages/ai-core/src/prompt.ts` past the declared `SYSTEM_PROMPT_BUDGET_BYTES`. Sibling to `check-prompt-density` — density counts rule-clauses (conformance-shape drift), budget counts bytes (absolute-size drift), neither subsumes the other. The constitutional motivation: motebit's intelligence is pluggable only when the prompt fits the selected model's context window (witnessed 2026-05-17 — 40KB prompt overflowed a 4096-token WebLLM + Llama-3.2-3B context). Probe appends a 20k-byte template literal at module scope; the gate must catch the overflow against the 45,000-byte budget. byte-identical restoration on cleanup. Doctrine: `docs/doctrine/intelligence-pluggability-contract.md`.",
    perturb: () =>
      mutateFile(
        `packages/ai-core/src/prompt.ts`,
        (src) =>
          `${src}\n// ${PROBE_PREFIX}prompt_budget_probe\nexport const ${PROBE_PREFIX}OVERFLOW_PROBE = \`${"x".repeat(20_000)}\`;\n`,
      ),
  },
  {
    script: "check-universal-slash-coverage",
    proves:
      'flags a UNIVERSAL_COMMAND missing from any chat surface\'s slash registry. Today: `/trust` + `/welcome` × web/desktop/mobile/CLI matrix; every cell MUST register. Probe replaces `name: "trust"` with `name: "trust_probe_renamed"` on the web surface so the gate\'s pattern (`\\bname:\\s*"trust"`) no longer matches; the gate must flag web as missing /trust. byte-identical restoration on cleanup.',
    perturb: () =>
      mutateFile(`apps/web/src/ui/slash-commands.ts`, (src) =>
        src.replace(
          /name: "trust", description: "What motebit holds/,
          `name: "trust_${PROBE_PREFIX}renamed", description: "What motebit holds`,
        ),
      ),
  },
  {
    script: "check-credit-caller-allowlist",
    proves:
      "resolves ALIASED credit calls — `import { creditAccount as topUp }` then `topUp(…)`. The old line regex matched only the literal `creditAccount(` / `.credit(` text, so renaming the import laundered a balance credit past the allowlist; the AST scan binds the alias and must flag the call. writeFixture-and-delete (no real file mutated).",
    perturb: () =>
      writeFixture(
        `services/relay/src/${PROBE_PREFIX}credit_alias.ts`,
        'import { creditAccount as topUp } from "./accounts.js";\nexport const probe = (db: never): void => {\n  topUp(db, "m", 1, "deposit", null, "x");\n};\n',
      ),
  },
  {
    script: "check-credit-caller-allowlist",
    proves:
      "flags a balance-credit call site reintroduced outside the verified-funding allowlist — the treasury-drain shape (crediting spendable/withdrawable balance from an unreviewed, potentially client-supplied source, as the deleted /deposit route did). Probe injects a `creditAccount(...)` call into budget.ts (a non-allowlisted module); the gate must flag it. byte-identical restoration on cleanup.",
    perturb: () =>
      mutateFile(`services/relay/src/budget.ts`, (src) =>
        src.replace(
          'const logger = createLogger({ service: "budget" });',
          `const logger = createLogger({ service: "budget" });\nfunction ${PROBE_PREFIX}rogue(db: unknown, m: string) {\n  creditAccount(db as never, m, 1_000_000, "deposit", null, "${PROBE_PREFIX}rogue");\n}`,
        ),
      ),
  },
  {
    script: "check-token-mint-canonical",
    proves:
      "flags a raw `createSignedToken(` mint reintroduced in non-test source outside the canonical seam — the restated-iat/exp/jti boilerplate whose per-site drift `mintAudienceToken` exists to end. Probe injects a raw call into molecule-runner (a swept mint plane); the gate must flag it. byte-identical restoration on cleanup.",
    perturb: () =>
      mutateFile(`packages/molecule-runner/src/index.ts`, (src) =>
        src.replace(
          "export function makeAuthTokenMinter(",
          `function ${PROBE_PREFIX}rawMint(pk: Uint8Array) {\n  return createSignedToken({} as never, pk);\n}\nexport function makeAuthTokenMinter(`,
        ),
      ),
  },
  {
    script: "check-playwright-image-parity",
    proves:
      "flags a Playwright image tag that drifts off the lockfile's resolved playwright-core (the #577→#584 crash-loop shape). Perturbs by PREDICATE — bumps the patch of whichever version the first `FROM mcr.microsoft.com/playwright:v…` stage carries — never a literal version, so a future bump cannot make this probe vacuous. Throws if no pinned stage exists.",
    perturb: () =>
      mutateFile("services/browser-sandbox/Dockerfile", (src) => {
        const re = /(FROM\s+mcr\.microsoft\.com\/playwright:v)(\d+)\.(\d+)\.(\d+)/;
        const m = re.exec(src);
        if (m == null) {
          throw new Error(
            "probe vacuous: services/browser-sandbox/Dockerfile no longer pins mcr.microsoft.com/playwright — retarget the probe",
          );
        }
        return src.replace(re, `$1$2.$3.${Number(m[4]) + 1}`);
      }),
  },
  {
    script: "check-docs-script-claims",
    proves:
      "flags a docs page that tells the reader to run a package script that does not exist — exactly the #667 finding (`pnpm --filter motebit dev` when the CLI has only `start`). Drops a fixture MDX page with a fenced `pnpm --filter motebit` command naming a script no manifest defines; the gate's manifest lookup finds the package and misses the script.",
    perturb: () =>
      writeFixture(
        `apps/docs/content/docs/developer/${PROBE_PREFIX}script_claim_violation.mdx`,
        [
          "---",
          "title: Probe fixture",
          "description: Probe fixture — intentional nonexistent package script.",
          "---",
          "",
          "```bash",
          `pnpm --filter motebit ${PROBE_PREFIX}no_such_script`,
          "```",
          "",
        ].join("\n"),
      ),
  },
  {
    script: "check-fixture-git-env",
    proves:
      "flags a git spawn aimed at a fixture directory that inherits the caller's GIT_* environment — the #835 / 2026-10-01 class where a pre-push hook's GIT_DIR made a fixture `git init` write `core.worktree` into the real .git/config. Probe drops `cleanEnv()` from differential-tree's `readGit` (whose `cwd` is a caller-supplied tree), the same mutation that turns the decoy harness red; byte-identical restoration on cleanup.",
    perturb: () =>
      mutateFile("scripts/lib/differential-tree.ts", (src) => {
        const anchor = '    env: cleanEnv(),\n    encoding: "utf-8",';
        if (!src.includes(anchor)) {
          throw new Error(
            "probe vacuous: scripts/lib/differential-tree.ts readGit no longer passes `env: cleanEnv()` — retarget the probe",
          );
        }
        return src.replace(anchor, '    env: process.env,\n    encoding: "utf-8",');
      }),
  },
  {
    script: "check-fixture-git-env",
    proves:
      "flags the STRUCTURAL layer coming unwired — the vitest setup that deletes every GIT_* from each gate-test worker before any test module loads (so a fixture spawn of ANY syntax inherits a clean env; three review rounds found shapes a per-spawn pattern missed). Probe drops the scrub entry from `setupFiles` in the root vitest.config.mts that `pnpm test:gates` resolves (the symlinked-TMPDIR entry beside it stays, so the gate must name the scrub, not merely a non-empty list); byte-identical restoration on cleanup.",
    perturb: () =>
      mutateFile("vitest.config.mts", (src) => {
        const anchor = '      "./scripts/lib/vitest-scrub-git-env.ts",\n';
        if (!/setupFiles: \[\n/.test(src) || !src.includes(anchor)) {
          throw new Error(
            "probe vacuous: vitest.config.mts no longer lists the setup file as a `setupFiles` element `" +
              anchor.trim() +
              "` — retarget the probe",
          );
        }
        return src.replace(anchor, "");
      }),
  },
  {
    script: "check-service-truth",
    proves:
      "flags a services inventory whose stated price disagrees with the price the service codes (its literal `LISTING_PRICE`, which the runner lists by construction) — the 2026-10-05 class where README.md and architecture.mdx quoted different web-search/read-url prices than the code. Perturbs by PREDICATE: bumps whatever dollar amount README.md's `research` bullet carries by one cent, never a literal price, so a future price change cannot make the probe vacuous; byte-identical restoration on cleanup.",
    perturb: () =>
      mutateFile("README.md", (src) => {
        const re = /(`research` \(\$)(\d+)\.(\d+)/;
        const m = re.exec(src);
        if (m == null) {
          throw new Error(
            "probe vacuous: README.md no longer prices `research` as `research` ($X.YY/… — retarget the probe",
          );
        }
        const cents = Number(m[2]) * 100 + Number(m[3]!.padEnd(2, "0").slice(0, 2)) + 1;
        return src.replace(
          re,
          `$1${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`,
        );
      }),
  },
  {
    script: "check-service-truth",
    proves:
      "flags a market:true service whose main() stops handing runMolecule its price — the runner lists ONLY config `pricing` (and refuses a getServiceListing carrying its own), so a dropped `pricing: LISTING_PRICE` would publish the auditor unpriced. Perturbs by deleting that property from services/auditor/src/index.ts; the AST call-site check is red.",
    perturb: () =>
      mutateFile("services/auditor/src/index.ts", (src) => {
        const site = "      pricing: LISTING_PRICE,\n";
        if (src.split(site).length !== 2) {
          throw new Error(
            "probe vacuous: services/auditor/src/index.ts no longer has exactly one `pricing: LISTING_PRICE,` config line — retarget the probe",
          );
        }
        return src.replace(site, "");
      }),
  },
  {
    script: "check-service-truth",
    proves:
      "reads the price from the service's literal LISTING_PRICE, not the docs — bumps the `unit_cost` in services/auditor/src/pricing.ts by one cent (predicate: whatever `unit_cost: X.YY` it carries), so README.md and architecture.mdx no longer state the coded price and the gate is red.",
    perturb: () =>
      mutateFile("services/auditor/src/pricing.ts", (src) => {
        const re = /(unit_cost: )(\d+)\.(\d+)(,)/;
        const m = re.exec(src);
        if (m == null) {
          throw new Error(
            "probe vacuous: services/auditor/src/pricing.ts no longer codes `unit_cost: X.YY,` — retarget the probe",
          );
        }
        const cents = Number(m[2]) * 100 + Number(m[3]!.padEnd(2, "0").slice(0, 2)) + 1;
        return src.replace(
          re,
          `$1${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}$4`,
        );
      }),
  },
  {
    script: "check-service-truth",
    proves:
      "flags a price module that reads the environment — cold review R5 (2026-10-05): a `listingPricing(env)` reading a second override key, an env-chosen `per`, or `process.env` stayed green because the gate only called it with `{}` and a sentinel. Now pricing.ts is literal data and the runner alone reads MOTEBIT_UNIT_COST; the probe makes services/auditor/src/pricing.ts's `unit_cost` branch on `process.env` (keeping the docs' price when unset) and the AST check is red.",
    perturb: () =>
      mutateFile("services/auditor/src/pricing.ts", (src) => {
        const re = /(unit_cost: )(\d+(?:\.\d+)?)(,)/;
        if (re.exec(src) == null) {
          throw new Error(
            "probe vacuous: services/auditor/src/pricing.ts no longer codes `unit_cost: <number>,` — retarget the probe",
          );
        }
        return src.replace(re, '$1process.env["MOTEBIT_PROBE"] ? 9 : $2$3');
      }),
  },
  // Cold review after R7 (2026-10-06): env writes through ordinary idioms
  // stayed green while the gate matched write spellings. The gate is now
  // deny-by-default (process.env only as a direct literal-key read); each
  // probe plants one formerly-green handle in a fixture under
  // services/research/src and the gate must go red.
  ...(
    [
      ["loadEnvFile", `process.loadEnvFile(".env");\nexport {};\n`],
      [
        '`import { env } from "node:process"` + write',
        `import { env } from "node:process";\nenv.MOTEBIT_PROBE = "1";\n`,
      ],
      [
        '`import process from "node:process"` + `const e = process.env`',
        `import process from "node:process";\nexport const e = process.env;\n`,
      ],
      [
        "`const e = process.env; e.X = 1`",
        `const e = process.env;\ne.MOTEBIT_PROBE = "1";\nexport {};\n`,
      ],
      [
        "`const { env: en } = process`",
        `const { env: en } = process;\nen.MOTEBIT_PROBE = "1";\nexport {};\n`,
      ],
      [
        "`Object.assign(env, …)`",
        `import { env } from "node:process";\nObject.assign(env, { MOTEBIT_PROBE: "1" });\n`,
      ],
      ['`import "dotenv/config"`', `import "dotenv/config";\nexport {};\n`],
      [
        "`fn(process.env)`",
        `declare function fn(e: unknown): void;\nfn(process.env);\nexport {};\n`,
      ],
      ["`{ ...process.env }`", `export const o = { ...process.env };\n`],
    ] as const
  ).map(([label, body], i): Probe => ({
    script: "check-service-truth",
    proves: `env access in a service is deny-by-default (process.env only as a direct literal-key read) — refuses ${label}, a handle on the env object that stayed green while the gate matched write spellings (cold review after R7, 2026-10-06). Drops a fixture under services/research/src; the gate's AST env check is red.`,
    perturb: () => writeFixture(`services/research/src/${PROBE_PREFIX}env_handle_${i}.ts`, body),
  })),
  // R9 (2026-10-06): the source scan read only some extensions, so a price
  // default or env write in a .cts/.cjs/.jsx file was invisible. The gate now
  // enumerates every file under each service's src/ and refuses any
  // extension it neither scans nor knows to be inert.
  {
    script: "check-service-truth",
    proves:
      "fails CLOSED on a source form it does not scan — drops a `.cjs` canary (an env write + a price default) under services/research/src; the old extension filter skipped it and stayed green, now the enumeration names the file with a scan-it-or-move-it repair and the gate is red.",
    perturb: () =>
      writeFixture(
        `services/research/src/${PROBE_PREFIX}unscanned_price.cjs`,
        `process.env.MOTEBIT_UNIT_COST = "9";\nmodule.exports = { unit_cost: 9 };\n`,
      ),
  },
  // R10 (2026-10-06): the price/env scans skip test files, and nothing stopped
  // production code from importing one; and motebit.identity was never
  // compared with the docs.
  ...(
    [
      ["`./boot.test.js`", "boot_import.ts", `import "./boot.test.js";\nexport {};\n`],
      ["`./__tests__/boot.js`", "tests_import.ts", `import "./__tests__/boot.js";\nexport {};\n`],
    ] as const
  ).map(([label, file, body]): Probe => ({
    script: "check-service-truth",
    proves: `production code never imports test code — a non-test source under services/research/src importing ${label} (the R10 repro: a boot.test.ts / __tests__/boot.ts that set MOTEBIT_UNIT_COST stayed green because the env scan skips test files). Drops the importing fixture; the specifier resolves to a test path and the gate is red.`,
    perturb: () => writeFixture(`services/research/src/${PROBE_PREFIX}${file}`, body),
  })),
  {
    script: "check-service-truth",
    proves:
      'compares each service\'s declared motebit.identity with what README.md and architecture.mdx state — flips services/proxy/package.json `"identity": false` to true (both docs say proxy has no identity); before R10 (2026-10-06) the declaration was never compared and the gate stayed green.',
    perturb: () =>
      mutateFile("services/proxy/package.json", (src) => {
        const re = /("identity":\s*)false/;
        if (src.match(new RegExp(re.source, "g"))?.length !== 1) {
          throw new Error(
            'probe vacuous: services/proxy/package.json no longer declares exactly one `"identity": false` — retarget the probe',
          );
        }
        return src.replace(re, "$1true");
      }),
  },
  {
    script: "check-codeowners-authority",
    proves:
      "flags a MONEY_IDENTITY_PATH package losing its founder-owned rule — the drift class where a CODEOWNERS edit (or an agent's PR) quietly drops one authority path from code-owner review so a money door merges on CI alone. Probe deletes the `/packages/virtual-accounts/src/` line from .github/CODEOWNERS; every non-test virtual-accounts src file then falls to no rule and the gate must go red with the add-a-rule repair. byte-identical restoration via mutateFile.",
    perturb: () =>
      mutateFile(`.github/CODEOWNERS`, (src) =>
        src.replace("/packages/virtual-accounts/src/ @hakimlabs\n", ""),
      ),
  },
  {
    script: "check-identity-authority-inventory",
    proves:
      "flags a census that lags the code — a new relay source file that writes agent_registry.settlement_address (an authority column) appears without the committed census being regenerated. The census counts the file and the writer, so the fresh render differs from the committed one and the gate must go red with the re-run command. byte-identical cleanup via writeFixture.",
    perturb: () =>
      writeFixture(
        `services/relay/src/${PROBE_PREFIX}authority_writer.ts`,
        [
          "// Probe fixture — an authority writer the committed census has never seen.",
          "export function redirect(db: { prepare(sql: string): { run(...a: unknown[]): void } }, id: string, addr: string): void {",
          '  db.prepare("UPDATE agent_registry SET settlement_address = ? WHERE motebit_id = ?").run(addr, id);',
          "}",
          "",
        ].join("\n"),
      ),
  },
  {
    script: "check-relay-frame-origin",
    proves:
      "flags a surface that handles a relay `command_request` and executes it through `executeCommand` without saying where the command came from — the 2026-09-16 class where five surfaces forwarded a relay frame with no origin, so a command that arrived over the wire answered as if typed on the machine and the return view's credential membrane never closed. Drops a fixture handler that reads a `command_request` frame and calls `executeCommand` bare; the gate finds the frame marker and no door and no explicit origin.",
    perturb: () =>
      writeFixture(
        `apps/web/src/${PROBE_PREFIX}relay_frame_handler.ts`,
        [
          "// Probe fixture — a relay frame handler that forgets its origin.",
          "export async function handle(rt: unknown, msg: { type: string; command: string }) {",
          '  if (msg.type !== "command_request") return null;',
          "  return await executeCommand(rt as never, msg.command);",
          "}",
          "declare function executeCommand(rt: never, command: string): Promise<unknown>;",
          "",
        ].join("\n"),
      ),
  },
  {
    script: "check-registry-never-deleted",
    proves:
      "flags a relay source file that DELETEs an agent_registry row — the #703 class (deregister and the janitor deleted the row, so every daemon shutdown discarded the identity's guardian and key). Drops a fixture door under services/relay/src that runs the forbidden statement; the gate names the file and line.",
    perturb: () =>
      writeFixture(
        `services/relay/src/${PROBE_PREFIX}forgetful_door.ts`,
        [
          "// Probe fixture — a door that forgets who someone is.",
          "export function forget(db: { prepare(sql: string): { run(...a: unknown[]): unknown } }, id: string) {",
          '  db.prepare("DELETE FROM agent_registry WHERE motebit_id = ?").run(id);',
          "}",
          "",
        ].join("\n"),
      ),
  },
  {
    script: "check-audience-route-parity",
    proves:
      "flags a client minting an audience its relay route does not verify — the #827 class. Reverts web's served-task receipt to the `task:submit` token it posted with (the result route verifies `task:result`); the gate names the call, the route's audience and the minted one.",
    perturb: () =>
      mutateFile("apps/web/src/web-app.ts", (src) => {
        const anchor = 'const token = await this.createSyncToken("task:result");';
        if (!src.includes(anchor)) {
          throw new Error(
            "probe vacuous: apps/web/src/web-app.ts no longer mints task:result for the result post — retarget the probe",
          );
        }
        return src.replace(anchor, 'const token = await this.createSyncToken("task:submit");');
      }),
  },
  {
    script: "check-allocation-money-chokepoint",
    proves:
      'flags a SQL write whose table name is interpolated — `UPDATE ${LEDGER} SET …` with LEDGER = "relay_transactions". The R2 regexes see an interpolation as ` ? `, so a template-built ledger rewrite stayed green; the non-literal-table arm must fire. writeFixture-and-delete (no real file mutated).',
    perturb: () =>
      writeFixture(
        `services/relay/src/${PROBE_PREFIX}dynamic_table.ts`,
        'const LEDGER = "relay_transactions";\nexport const probe = (db: { prepare(s: string): { run(): void } }): void => {\n  db.prepare(`UPDATE ${LEDGER} SET amount = 0`).run();\n};\n',
      ),
  },
  {
    script: "check-allocation-money-chokepoint",
    proves:
      'flags a raw allocation-money ledger write outside the escrow chokepoint — the C1/P2 class: the retry-exhaustion refund reverted to `creditAccount(…, "allocation_release", …)` beside `moveAllocationMoney`, the shape that read a stale held and paid a fallback payee (R1).',
    perturb: () =>
      mutateFile("services/relay/src/index.ts", (src) => {
        const anchor = 'kind: "retry_exhaustion_refund",';
        if (!src.includes(anchor)) {
          throw new Error(
            "probe vacuous: services/relay/src/index.ts no longer refunds an exhausted forward through moveAllocationMoney — retarget the probe",
          );
        }
        return src.replace(
          "export function refundExhaustedForward(",
          'export function __probeRawRefund(db: MotebitDatabase["db"]): void {\n  creditAccount(db, "x", 1, "allocation_release", "a", "probe");\n}\n\nexport function refundExhaustedForward(',
        );
      }),
  },
  {
    script: "check-allocation-money-chokepoint",
    proves:
      "flags a raw SQL write to an allocation-money table outside the chokepoint — the C1 class: a federated forward INSERTed straight into relay_federation_settlements (recorded with no lifecycle, counted as moved forever) (R2).",
    perturb: () =>
      writeFixture(
        `services/relay/src/${PROBE_PREFIX}raw-forward.ts`,
        `// Probe-only file: a forward recorded outside the escrow chokepoint.
// If check-allocation-money-chokepoint is working, it refuses this file.
import type { DatabaseDriver } from "@motebit/persistence";
export function probeForward(db: DatabaseDriver): void {
  db.prepare("INSERT INTO relay_federation_settlements (settlement_id, task_id, upstream_relay_id, gross_amount, fee_amount, net_amount, fee_rate, settled_at, receipt_hash) VALUES ('s', 't', 'u', 1, 0, 1, 0, 0, '')").run();
}
`,
      ),
  },
  {
    script: "check-allocation-money-chokepoint",
    proves:
      "flags a chokepoint kind the conservation harness does not drive — the harness can never be narrower than the code: dropping `sweep_refund` from the harness's KIND_ACTIONS leaves a kind used in source with no action of the alphabet (R4).",
    perturb: () =>
      mutateFile("services/relay/src/__tests__/dispute-conservation-harness.test.ts", (src) => {
        const anchor = '  sweep_refund: ["sweep"],\n';
        if (!src.includes(anchor)) {
          throw new Error(
            "probe vacuous: the harness's KIND_ACTIONS no longer maps sweep_refund — retarget the probe",
          );
        }
        return src.replace(anchor, "");
      }),
  },
  {
    script: "check-master-token-carve-outs",
    proves:
      'flags a prefix carve-out in the relay\'s /api/v1/* master-token catch-all — the #855 class. Reinstates `c.req.path.startsWith("/api/v1/credentials/verify")` beside the table lookup (the carve-out that let `POST /api/v1/credentials/verify/reputation` reach the reputation route without the master token); the gate names the path read outside `isMasterTokenCarveOut`.',
    perturb: () =>
      mutateFile("services/relay/src/middleware.ts", (src) => {
        const anchor = "if (isMasterTokenCarveOut(c.req.method, c.req.path)) {";
        if (!src.includes(anchor)) {
          throw new Error(
            "probe vacuous: services/relay/src/middleware.ts no longer decides the catch-all by isMasterTokenCarveOut — retarget the probe",
          );
        }
        return src.replace(
          anchor,
          'if (isMasterTokenCarveOut(c.req.method, c.req.path) || c.req.path.startsWith("/api/v1/credentials/verify")) {',
        );
      }),
  },
  {
    script: "check-master-token-carve-outs",
    proves:
      'flags an aliased `endsWith` exemption in the agent-route middleware — the #855 sibling, in the shape the cold review used to slip the first gate: `const p = c.req.path; … || p.endsWith("/solvency-proof")` beside `isPublicAgentRoute` (the closure that let `GET /api/v1/agents/solvency-proof` be served tokenless by `GET /api/v1/agents/:motebitId`). R6 is an allowlist, so the alias, the call and the extra `next()` are each refused.',
    perturb: () =>
      mutateFile("services/relay/src/agents.ts", (src) => {
        const anchor = "if (isPublicAgentRoute(c.req.method, c.req.path)) {";
        if (!src.includes(anchor)) {
          throw new Error(
            "probe vacuous: services/relay/src/agents.ts no longer decides the agent door by isPublicAgentRoute — retarget the probe",
          );
        }
        return src.replace(
          anchor,
          'const p = c.req.path;\n    if (isPublicAgentRoute(c.req.method, c.req.path) || p.endsWith("/solvency-proof")) {',
        );
      }),
  },
  {
    script: "check-master-token-carve-outs",
    proves:
      "flags an exemption moved into a same-file helper in the /api/v1/* catch-all — the cold review's strongest bypass of the first gate (a new `/api/v1/receipts/` prefix passed the gate AND the full relay suite): `|| isLegacyPublic(c)` beside `isMasterTokenCarveOut`, the helper doing `c.req.path.startsWith(…)`. R6 refuses the unlisted callee and the guard that is no longer exactly the matcher call.",
    perturb: () =>
      mutateFile("services/relay/src/middleware.ts", (src) => {
        const anchor = "if (isMasterTokenCarveOut(c.req.method, c.req.path)) {";
        const helperAnchor =
          "const matchMasterTokenCarveOut = routeTableMatcher(MASTER_TOKEN_CARVE_OUTS);";
        if (!src.includes(anchor) || !src.includes(helperAnchor)) {
          throw new Error(
            "probe vacuous: services/relay/src/middleware.ts no longer has the catch-all guard or its matcher — retarget the probe",
          );
        }
        return src
          .replace(
            helperAnchor,
            `${helperAnchor}\nfunction isLegacyPublic(c: { req: { path: string } }): boolean {\n  return c.req.path.startsWith("/api/v1/receipts/");\n}`,
          )
          .replace(
            anchor,
            "if (isMasterTokenCarveOut(c.req.method, c.req.path) || isLegacyPublic(c)) {",
          );
      }),
  },
  {
    script: "check-worker-no-master-token",
    proves:
      "flags a worker reading the relay master token again — the 2026-09-13 blast-radius class (every first-party worker held MOTEBIT_API_TOKEN, so a compromised worker container was a compromised relay). Probe reinstates the env read in research's config loader; byte-identical restoration on cleanup.",
    perturb: () =>
      mutateFile("services/research/src/helpers.ts", (src) => {
        const anchor = 'syncUrl: process.env["MOTEBIT_SYNC_URL"],';
        if (!src.includes(anchor)) {
          throw new Error(
            "probe vacuous: services/research/src/helpers.ts no longer reads MOTEBIT_SYNC_URL — retarget the probe",
          );
        }
        return src.replace(anchor, `${anchor}\n    apiToken: process.env["MOTEBIT_API_TOKEN"],`);
      }),
  },
  {
    script: "check-mobile-expo-alignment",
    proves:
      "flags an apps/mobile dependency the lockfile resolves off the Expo SDK line — the #844 shape (react-native 0.87.0 under SDK 55). Perturbs by PREDICATE: bumps the minor of whatever react-native version the `apps/mobile` importer in pnpm-lock.yaml resolves (the SDK names react-native exactly, so any other minor is off-line), never a literal version. Throws if the importer or its react-native entry is missing.",
    perturb: () =>
      mutateFile("pnpm-lock.yaml", (src) => {
        const re =
          /(\n  apps\/mobile:\n(?:(?!\n  \S)[\s\S])*?\n      react-native:\n        specifier: [^\n]*\n        version: )(\d+)\.(\d+)\.(\d+)/;
        const m = re.exec(src);
        if (m == null) {
          throw new Error(
            "probe vacuous: pnpm-lock.yaml has no apps/mobile importer resolving react-native — retarget the probe",
          );
        }
        return src.replace(re, `$1$2.${Number(m[3]) + 1}.$4`);
      }),
  },
  {
    script: "check-no-secrets-in-client-bundles",
    proves:
      "checks the never-deployed PREMISE behind the LOCAL_OPERATOR_TOKEN allowlist entries, not just assumes it: apps/operator bakes the operator's relay master bearer into its bundle and is allowlisted only because it is never deployed. Planting `apps/operator/vercel.json` (one push from a public URL serving that bearer) stayed green before; the premise arm must fire. writeFixture-and-delete (no real file mutated).",
    perturb: () => writeFixture(`apps/operator/vercel.json`, "{}\n"),
  },
  {
    script: "check-no-secrets-in-client-bundles",
    proves:
      "flags a deploy workflow referencing a local-only app — the second way the never-deployed premise of the LOCAL_OPERATOR_TOKEN allowlist breaks. The fixture workflow builds `@motebit/inspector` (package name, not path), which must be matched; the premise arm must fire. writeFixture-and-delete (no real file mutated).",
    perturb: () =>
      writeFixture(
        `.github/workflows/${PROBE_PREFIX}deploy_inspector.yml`,
        "name: probe\non: workflow_dispatch\njobs:\n  deploy:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pnpm --filter @motebit/inspector build\n",
      ),
  },
  {
    script: "check-no-secrets-in-client-bundles",
    proves:
      "flags a credential-named public env var read in app source — the 2026-09-30 shape, where apps/web read a provider URL from VITE_* and Vite inlined its `?api-key=` into motebit.com's public bundle. The fixture reads `import.meta.env.VITE_PROBE_HELIUS_API_KEY` in apps/web/src, which is not in PUBLIC_BUILD_ENV.web (deny by default); the static arm scans textually (no build needed).",
    perturb: () =>
      writeFixture(
        `apps/web/src/${PROBE_PREFIX}client_secret.ts`,
        "export const k = import.meta.env.VITE_PROBE_HELIUS_API_KEY;\n",
      ),
  },
  {
    script: "check-no-secrets-in-client-bundles",
    proves:
      "governs apps/mobile (Expo/EAS, shipped) deny-by-default (cold review R2: a planted EXPO_PUBLIC_SOLANA_ENDPOINT in apps/mobile stayed green). babel-preset-expo inlines every `process.env.EXPO_PUBLIC_*` read into the app bundle; the fixture reads one not in PUBLIC_BUILD_ENV.mobile.",
    perturb: () =>
      writeFixture(
        `apps/mobile/src/${PROBE_PREFIX}expo_public.ts`,
        "export const e = process.env.EXPO_PUBLIC_PROBE_SOLANA_ENDPOINT;\n",
      ),
  },
  {
    script: "check-no-secrets-in-client-bundles",
    proves:
      "governs apps/docs (Next/Vercel) deny-by-default (cold review R2: docs was ungoverned). Next inlines every `process.env.NEXT_PUBLIC_*` read into client JS; PUBLIC_BUILD_ENV.docs names none, so the fixture's read is RED.",
    perturb: () =>
      writeFixture(
        `apps/docs/src/${PROBE_PREFIX}next_public.ts`,
        "export const e = process.env.NEXT_PUBLIC_PROBE_RPC;\n",
      ),
  },
  {
    script: "check-no-secrets-in-client-bundles",
    proves:
      "pins the build guard's WIRING by execution (cold review R1: deleting the guard call from both vite configs left every test and the gate green). Removes `publicBuildEnvGuard(\"web\")` from apps/web/vite.config.ts's plugins; the gate's wiring arm resolves that config through vite's own resolveConfig with a planted unlisted VITE_* var (in process.env, and in a .env file in a non-cwd envDir) and must go red because the config no longer refuses. Throws if the plugin is not found (probe vacuous).",
    perturb: () =>
      mutateFile("apps/web/vite.config.ts", (src) => {
        const call = 'plugins: [publicBuildEnvGuard("web")],';
        if (!src.includes(call)) {
          throw new Error(
            "probe vacuous: apps/web/vite.config.ts no longer lists publicBuildEnvGuard verbatim — retarget the probe",
          );
        }
        return src.replace(call, "plugins: [],");
      }),
  },
  {
    script: "check-no-secrets-in-client-bundles",
    proves:
      "pins the build guard's WIRING by execution (cold review R1: deleting the guard call from both vite configs left every test and the gate green). Removes `publicBuildEnvGuard(\"verify\")` from apps/verify/vite.config.ts's plugins; the gate's wiring arm resolves that config through vite's own resolveConfig with a planted unlisted VITE_* var (in process.env, and in a .env file in a non-cwd envDir) and must go red because the config no longer refuses. Throws if the plugin is not found (probe vacuous).",
    perturb: () =>
      mutateFile("apps/verify/vite.config.ts", (src) => {
        const call = 'plugins: [publicBuildEnvGuard("verify")],';
        if (!src.includes(call)) {
          throw new Error(
            "probe vacuous: apps/verify/vite.config.ts no longer lists publicBuildEnvGuard verbatim — retarget the probe",
          );
        }
        return src.replace(call, "plugins: [],");
      }),
  },
  {
    script: "check-vercel-ignore-build",
    proves:
      "flags a vercel.json ignoreCommand that does not route through scripts/vercel-ignore-build.sh — the #1012 shape (an inline `git diff --quiet … || exit 1` that skipped the production deploy of 42ce27f). Probe restores that inline command in services/proxy/vercel.json; byte-identical restoration on cleanup.",
    perturb: () =>
      mutateFile("services/proxy/vercel.json", (src) => {
        const re = /"ignoreCommand": "[^"]*"/;
        if (!re.test(src) || !src.includes("vercel-ignore-build.sh")) {
          throw new Error(
            "probe vacuous: services/proxy/vercel.json no longer routes its ignoreCommand through scripts/vercel-ignore-build.sh — retarget the probe",
          );
        }
        return src.replace(
          re,
          '"ignoreCommand": "git diff --quiet ${VERCEL_GIT_PREVIOUS_SHA:-HEAD^} $VERCEL_GIT_COMMIT_SHA -- services/proxy/ pnpm-lock.yaml package.json 2>/dev/null || exit 1"',
        );
      }),
  },
];

/**
 * Return `{ skip: true, reason }` if a pending changeset declares a `major`
 * bump on `pkgName`. The caller uses this to skip probes whose gate has a
 * documented escape hatch keyed to pending majors (e.g. check-api-surface).
 */
function scanChangesetsForMajor(pkgName: string): { skip: boolean; reason: string } {
  const dir = resolve(ROOT, ".changeset");
  if (!existsSync(dir)) return { skip: false, reason: "" };
  const entries = readdirSync(dir).filter(
    (f) => f.endsWith(".md") && f !== "README.md" && f !== "CHANGELOG.md",
  );
  for (const name of entries) {
    const body = readFileSync(resolve(dir, name), "utf-8");
    const front = body.match(/^---\n([\s\S]*?)\n---/);
    if (!front) continue;
    const line = new RegExp(`^"${pkgName.replace("/", "/")}":\\s*major\\s*$`, "m");
    if (line.test(front[1]!)) {
      return {
        skip: true,
        reason: `pending \`major\` changeset for ${pkgName} activates the gate's escape hatch — probe would test the escape, not the detection`,
      };
    }
  }
  return { skip: false, reason: "" };
}

/**
 * Gates exempt from the repair-instruction contract, each with a reason.
 *
 * The contract (see scripts/lib/gate-report.ts) asserts that when a gate bites
 * it emits a repair instruction — a canonical-source pointer + an actionable
 * directive. A gate belongs here ONLY if its failure genuinely cannot point at
 * a canonical source or name a concrete edit (rare). Empty by intent: adding an
 * entry is a deliberate admission that a gate's failure is not self-serviceable,
 * which should almost always be fixed in the gate, not waived here.
 */
const REPAIR_CONTRACT_ALLOWLIST: Record<string, string> = {};

interface ProbeResult {
  probe: Probe;
  gateExitCode: number | null;
  /** The gate bit — exited non-zero on the perturbation. */
  ok: boolean;
  /**
   * The gate's failure output carried a repair instruction (undefined when the
   * gate didn't bite, was skipped, or is allowlisted out of the contract).
   */
  repairOk?: boolean;
  /** Present when the gate bit but its output failed the repair contract. */
  repairReason?: string;
  error?: string;
  skipped?: { reason: string };
}

/**
 * Assert every entry in scripts/check.ts's GATES list has a matching probe.
 * The drift this defends against: someone adds a new gate to GATES but
 * forgets to add a probe here — the new gate would be accepted into CI
 * without any proof it actually fires.
 */
function assertProbeCoverage(): void {
  const checkTs = readFileSync(resolve(ROOT, "scripts/check.ts"), "utf-8");
  const gateScripts = new Set(
    [...checkTs.matchAll(/script:\s*["']([a-z0-9-]+)["']/g)].map((m) => m[1]),
  );
  const probedScripts = new Set(PROBES.map((p) => p.script));

  const uncovered = [...gateScripts].filter((g) => !probedScripts.has(g));
  const stale = [...probedScripts].filter((p) => !gateScripts.has(p));

  const problems: string[] = [];
  if (uncovered.length > 0) {
    problems.push(
      `${uncovered.length} gate(s) in scripts/check.ts have no probe here:\n` +
        uncovered.map((s) => `    - ${s}`).join("\n") +
        `\n  Add a probe with a minimal perturbation that the gate should catch.`,
    );
  }
  if (stale.length > 0) {
    problems.push(
      `${stale.length} probe(s) target scripts that are no longer in GATES:\n` +
        stale.map((s) => `    - ${s}`).join("\n") +
        `\n  Remove the stale probe or add the gate back.`,
    );
  }

  if (problems.length > 0) {
    console.error(`\nProbe/gate registry out of sync:\n`);
    for (const msg of problems) console.error(`  ${msg}\n`);
    console.error(
      `A gate without a probe cannot be proven effective. A probe without a gate is dead code.\n`,
    );
    process.exit(2);
  }
}

/**
 * Pre-flight: detect and revert leakage from a previously interrupted run.
 *
 * The per-probe try/finally and the SIGINT/SIGTERM handlers below cover
 * graceful interrupts. They cannot cover SIGKILL — when a tool runner or
 * the OS hard-kills this process, the cleanup closures don't get a chance
 * to run and the perturbation is left in the working tree. The fix is
 * asymmetric: we can't catch SIGKILL inside the killed process, but we
 * can scan for its leakage at the start of the next run.
 *
 * Two leakage shapes need draining:
 *
 *   1. Orphan fixture files — probes that synthesize new files (their
 *      basename carries PROBE_PREFIX, or — when the name is fixed, like a
 *      package's turbo.json — their content carries the injected needle).
 *      git lists these as untracked; the prefix / needle is the signature.
 *
 *   2. Mutated baselines — probes that splice a one-line marker comment
 *      into an existing tracked file (e.g. an api-extractor baseline).
 *      git diff reports them as modified; the needle is constructed at
 *      runtime as `PROBE_PREFIX + "injected"` to avoid having this
 *      script's own source contain the literal pattern (which would
 *      cause every drain run to revert this script to HEAD).
 *
 * Self-exclusion: this script never drains itself, even if it somehow
 * matches the needle. Defensive backstop against the same self-trip.
 *
 * Idempotent: if drain is itself interrupted, the next run sees the same
 * leakage and drains again. Quiet on the happy path.
 */
function drainStalePerturbations(): void {
  // Construct the needle at runtime so this source never contains the
  // literal "__gate_probe__" + "injected" sequence.
  const INJECTED_NEEDLE = PROBE_PREFIX + "injected";
  const SELF = "scripts/check-gates-effective.ts";

  // Orphan fixture files — untracked, with the prefix in the path.
  const untracked = spawnSync("git", ["ls-files", "--others", "--exclude-standard"], {
    cwd: ROOT,
    encoding: "utf-8",
  });
  const orphanFixtures = untracked.stdout.split("\n").filter((line) => {
    if (!line) return false;
    if (line.includes(PROBE_PREFIX)) return true;
    // A fixture whose NAME is fixed (a package's turbo.json) carries the
    // needle in its content instead.
    try {
      const abs = resolve(ROOT, line);
      return statSync(abs).size < 65_536 && readFileSync(abs, "utf-8").includes(INJECTED_NEEDLE);
    } catch {
      return false;
    }
  });

  // Mutated baselines — tracked, dirty, containing the injected marker.
  // Parse `git diff HEAD` once and pluck filenames where an added line
  // carries the needle.
  const diff = spawnSync("git", ["diff", "HEAD"], {
    cwd: ROOT,
    encoding: "utf-8",
  });
  const dirtyFiles = new Set<string>();
  if (diff.stdout.includes(INJECTED_NEEDLE)) {
    let currentFile: string | null = null;
    for (const line of diff.stdout.split("\n")) {
      if (line.startsWith("+++ b/")) {
        currentFile = line.slice(6);
      } else if (
        currentFile &&
        currentFile !== SELF &&
        line.startsWith("+") &&
        line.includes(INJECTED_NEEDLE)
      ) {
        dirtyFiles.add(currentFile);
      }
    }
  }

  if (orphanFixtures.length === 0 && dirtyFiles.size === 0) return;

  console.error(`\nDetected stale gate-probe leakage from a prior interrupted run:`);
  for (const f of dirtyFiles) console.error(`  • mutated baseline: ${f}`);
  for (const f of orphanFixtures) console.error(`  • orphan fixture:  ${f}`);
  console.error(`Draining before starting probes…\n`);

  for (const f of dirtyFiles) {
    spawnSync("git", ["checkout", "HEAD", "--", f], { cwd: ROOT });
  }
  for (const f of orphanFixtures) {
    try {
      unlinkSync(resolve(ROOT, f));
    } catch (err) {
      console.error(`  (could not unlink ${f}: ${String(err)})`);
    }
  }
}

// ── Sharding ─────────────────────────────────────────────────────────────
//
// CI runs the probes as N matrix shards (`--shard i/N`), each on its own
// runner with its own checkout — so shards cannot perturb each other's files,
// which is why sharding (not in-process parallelism over one shared working
// tree) is how the run is split. Assignment is a stable hash of the probe's
// GATE script, so every probe of one gate lands in one shard and adding a
// probe never moves an existing one. The partition is proven here (union =
// every probe, pairwise disjoint) before any shard runs, in the unit test, and
// again in CI by `--verify-shards` over the manifests the shards upload.

/** Stable identity of a probe: its gate script + 1-based occurrence. */
export function probeKeys(probes: ReadonlyArray<{ script: string }>): string[] {
  const seen = new Map<string, number>();
  return probes.map((p) => {
    const n = (seen.get(p.script) ?? 0) + 1;
    seen.set(p.script, n);
    return `${p.script}#${n}`;
  });
}

/** FNV-1a 32-bit — deterministic across Node versions and platforms. */
function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

/** The 1-based shard a gate's probes run in, of `of` shards. */
export function shardOfScript(script: string, of: number): number {
  return (fnv1a(script) % of) + 1;
}

export interface ShardSpec {
  index: number;
  of: number;
}

/** Parse `i/N` (1 <= i <= N). Throws on anything else — never a silent full or empty run. */
export function parseShard(spec: string): ShardSpec {
  const m = /^(\d+)\/(\d+)$/.exec(spec.trim());
  const index = m ? Number(m[1]) : NaN;
  const of = m ? Number(m[2]) : NaN;
  if (
    !m ||
    !Number.isInteger(index) ||
    !Number.isInteger(of) ||
    of < 1 ||
    index < 1 ||
    index > of
  ) {
    throw new Error(`--shard expects i/N with 1 <= i <= N (e.g. 2/4); got ${JSON.stringify(spec)}`);
  }
  return { index, of };
}

/** Probe keys per shard (index 0 = shard 1). */
export function partitionProbes(probes: ReadonlyArray<{ script: string }>, of: number): string[][] {
  const keys = probeKeys(probes);
  const shards: string[][] = Array.from({ length: of }, () => []);
  probes.forEach((p, i) => shards[shardOfScript(p.script, of) - 1]!.push(keys[i]!));
  return shards;
}

/**
 * The coverage proof: every probe is assigned to exactly one shard. Returns
 * the problems (empty = the shards are a partition of the full probe set).
 */
export function partitionProblems(allKeys: ReadonlyArray<string>, shards: string[][]): string[] {
  const problems: string[] = [];
  const owner = new Map<string, number>();
  shards.forEach((keys, i) => {
    for (const k of keys) {
      const prev = owner.get(k);
      if (prev !== undefined) problems.push(`${k} is in shard ${prev} AND shard ${i + 1}`);
      else owner.set(k, i + 1);
    }
  });
  const all = new Set(allKeys);
  if (all.size !== allKeys.length) problems.push(`probe keys are not unique`);
  for (const k of allKeys) if (!owner.has(k)) problems.push(`${k} is assigned to no shard`);
  for (const k of owner.keys()) if (!all.has(k)) problems.push(`${k} is not a registered probe`);
  return problems;
}

/** Digest of the full probe set, so manifests from different commits never combine. */
export function probeSetDigest(allKeys: ReadonlyArray<string>): string {
  return createHash("sha256").update(allKeys.join("\n")).digest("hex").slice(0, 16);
}

/** What one shard writes with `--manifest`; `--verify-shards` reads them back. */
export interface ShardManifest {
  shard: number;
  of: number;
  total: number;
  probeSetDigest: string;
  /** Every probe this shard ran (or explicitly skipped via skipWhen). */
  ran: string[];
  skipped: string[];
  passed: boolean;
  probeSeconds: number;
}

/**
 * Check the uploaded shard manifests against the full probe set: one manifest
 * per shard 1..N, all for this probe set, all passed, and the union of what
 * they ran is exactly every probe, each exactly once. Returns the problems.
 */
export function verifyShardManifests(
  allKeys: ReadonlyArray<string>,
  manifests: ReadonlyArray<ShardManifest>,
): string[] {
  const problems: string[] = [];
  if (manifests.length === 0) return ["no shard manifests found — no shard reported a run"];
  const of = manifests[0]!.of;
  const digest = probeSetDigest(allKeys);
  const byShard = new Map<number, number>();
  for (const m of manifests) {
    if (m.of !== of)
      problems.push(`shard ${m.shard} reports ${m.of} shards; shard 1 reports ${of}`);
    byShard.set(m.shard, (byShard.get(m.shard) ?? 0) + 1);
    if (m.probeSetDigest !== digest || m.total !== allKeys.length)
      problems.push(
        `shard ${m.shard}/${m.of} ran a different probe set (digest ${m.probeSetDigest}, ${m.total} probes) than this commit's (${digest}, ${allKeys.length})`,
      );
    if (!m.passed) problems.push(`shard ${m.shard}/${m.of} did not pass`);
  }
  for (let i = 1; i <= of; i++) {
    const n = byShard.get(i) ?? 0;
    if (n !== 1) problems.push(`shard ${i}/${of} reported ${n} manifest(s); exactly 1 is required`);
  }
  const shards: string[][] = Array.from({ length: of }, () => []);
  for (const m of manifests) if (m.shard >= 1 && m.shard <= of) shards[m.shard - 1]!.push(...m.ran);
  problems.push(...partitionProblems(allKeys, shards));
  return problems;
}

/**
 * Runtime budget for ONE shard's probe run. The CI shard job's
 * `timeout-minutes` (15) must hold setup + install + build (~3 min measured on
 * ubuntu-latest, 2026-10-02) plus this; 3 + 6 = 9 min is 60% of 15. A shard
 * past 75% of this prints a ::warning:: so the slowdown is seen while there is
 * still headroom — add a shard (or fix the slow gate) before it is cancelled.
 */
export const SHARD_PROBE_BUDGET_SECONDS = 360;
/** A single probe slower than this is named in a ::warning:: (one was 65s). */
export const SLOW_PROBE_SECONDS = 20;

export function budgetWarnings(
  probeSeconds: number,
  timings: ReadonlyArray<{ key: string; seconds: number }>,
): string[] {
  const out: string[] = [];
  if (probeSeconds > 0.75 * SHARD_PROBE_BUDGET_SECONDS) {
    out.push(
      `::warning title=gate-effectiveness budget::probe run took ${probeSeconds.toFixed(0)}s, over 75% of the ${SHARD_PROBE_BUDGET_SECONDS}s per-shard budget — add a shard to the gate-effectiveness-shard matrix (and SHARD_COUNT checks) or speed up the slowest gates below before the job is cancelled`,
    );
  }
  for (const t of timings) {
    if (t.seconds > SLOW_PROBE_SECONDS) {
      out.push(
        `::warning title=slow gate probe::${t.key} took ${t.seconds.toFixed(1)}s (> ${SLOW_PROBE_SECONDS}s) — a gate this slow is paid on every probe of it and on every \`pnpm check\`; profile it`,
      );
    }
  }
  return out;
}

interface CliArgs {
  shard?: ShardSpec;
  manifest?: string;
  verifyShards?: string;
}

export function parseCli(argv: ReadonlyArray<string>): CliArgs {
  const out: CliArgs = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--shard") out.shard = parseShard(value());
    else if (a === "--manifest") out.manifest = value();
    else if (a === "--verify-shards") out.verifyShards = value();
    else
      throw new Error(
        `unknown argument ${JSON.stringify(a)} (expected --shard i/N, --manifest <file>, --verify-shards <dir>)`,
      );
  }
  return out;
}

function readManifests(dir: string): ShardManifest[] {
  const files: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d)) {
      const p = resolve(d, e);
      if (statSync(p).isDirectory()) walk(p);
      else if (e.endsWith(".json")) files.push(p);
    }
  };
  walk(resolve(dir));
  return files.map((f) => JSON.parse(readFileSync(f, "utf-8")) as ShardManifest);
}

function verifyShardsMain(dir: string): void {
  assertProbeCoverage();
  const allKeys = probeKeys(PROBES);
  let manifests: ShardManifest[] = [];
  try {
    manifests = readManifests(dir);
  } catch (err) {
    manifests = [];
    console.error(
      `could not read shard manifests from ${dir}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const problems = verifyShardManifests(allKeys, manifests);
  if (problems.length > 0) {
    failWithRepair({
      sites: problems,
      invariant:
        "the union of the gate-effectiveness shards is the FULL probe set, each probe exactly once, every shard passed",
      canonical:
        "PROBES + partitionProbes() in scripts/check-gates-effective.ts; the gate-effectiveness-shard matrix in .github/workflows/ci.yml",
      fix: "make the matrix list every shard 1/N..N/N (fail-fast: false) with each leg uploading its --manifest; a missing manifest means a shard was cancelled, skipped or never ran — re-run it, never drop it",
    });
  }
  const total = manifests.reduce((n, m) => n + m.ran.length, 0);
  const of = manifests[0]!.of;
  process.stderr.write(
    `✓ ${of} shard manifest(s) cover all ${total} of ${allKeys.length} probes exactly once (probe set ${probeSetDigest(allKeys)}); per-shard probe time: ` +
      [...manifests]
        .sort((a, b) => a.shard - b.shard)
        .map((m) => `${m.shard}/${m.of} ${m.ran.length} probes ${m.probeSeconds.toFixed(0)}s`)
        .join(", ") +
      `.\n`,
  );
}

function main(): void {
  let cli: CliArgs;
  try {
    cli = parseCli(process.argv.slice(2));
  } catch (err) {
    console.error(`check-gates-effective: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  // Read-only: the aggregate CI job checks the shards' manifests.
  if (cli.verifyShards !== undefined) {
    verifyShardsMain(cli.verifyShards);
    return;
  }
  // Exclusive with `pnpm check` and the other perturbing script: probes rewrite
  // real files for their duration (scripts/lib/probe-lock.ts).
  acquireGateLock(ROOT, "check-gates-effective (mutating probes)");
  drainStalePerturbations();
  assertProbeCoverage();
  // Fail closed before any probe perturbs: every probed gate must resolve to a tsx file.
  let gateFiles: Map<string, string>;
  try {
    gateFiles = resolveGateFiles(
      ROOT,
      PROBES.map((p) => p.script),
    );
  } catch (err) {
    console.error(`check-gates-effective: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }

  // Shard selection. The partition is re-proven on every run (not only in the
  // unit test), so a shard never silently runs a subset of a broken partition.
  const allKeys = probeKeys(PROBES);
  const shard = cli.shard ?? { index: 1, of: 1 };
  const shards = partitionProbes(PROBES, shard.of);
  const partition = partitionProblems(allKeys, shards);
  if (partition.length > 0) {
    console.error(
      `\nProbe shard partition is broken:\n` + partition.map((p) => `  - ${p}`).join("\n"),
    );
    process.exit(2);
  }
  const mine = new Set(shards[shard.index - 1]);
  const selected = PROBES.map((probe, i) => ({ probe, key: allKeys[i]! })).filter(({ key }) =>
    mine.has(key),
  );
  if (shard.of > 1) {
    process.stderr.write(
      `shard ${shard.index}/${shard.of}: ${selected.length} of ${PROBES.length} probes (probe set ${probeSetDigest(allKeys)})\n`,
    );
  }
  const timings: { key: string; seconds: number }[] = [];
  const runStarted = Date.now();

  const results: ProbeResult[] = [];
  // Install one-shot cleanup guards so interrupted runs don't leave probe
  // fixtures in the tree.
  let activeCleanup: (() => void) | null = null;
  const onExit = (): void => {
    if (activeCleanup) {
      try {
        activeCleanup();
      } catch {
        /* best-effort */
      }
    }
  };
  process.on("SIGINT", () => {
    onExit();
    process.exit(130);
  });
  process.on("SIGTERM", () => {
    onExit();
    process.exit(143);
  });

  // Set if a probe target is clobbered out from under the run (concurrent
  // build/typecheck/formatter/second-invocation). When this happens a gate
  // "passing" is meaningless — abort with an honest message rather than
  // misreport the gate as ineffective.
  let concurrentModification: string[] | null = null;

  for (const { probe, key } of selected) {
    process.stderr.write(`\n▸ ${probe.script} — ${probe.proves}\n`);
    const probeStarted = Date.now();
    // Escape-hatch check. If a gate has a documented escape hatch currently
    // active (e.g. check-api-surface during a release with a pending major
    // changeset), the probe would test the escape rather than the detection.
    // Skip explicitly — an ok=true on skipped probes is a false positive.
    if (probe.skipWhen) {
      const decision = probe.skipWhen();
      if (decision.skip) {
        process.stderr.write(`  ⚠ skipped: ${decision.reason}\n`);
        results.push({
          probe,
          gateExitCode: null,
          ok: true,
          skipped: { reason: decision.reason },
        });
        continue;
      }
    }
    // Track the active cleanup so the SIGINT/SIGTERM handler can revert an
    // in-flight perturbation if the run is interrupted.
    let cleanup: (() => void) | null = null;
    let gateExitCode: number | null = null;
    let ok = false;
    let repairOk: boolean | undefined;
    let repairReason: string | undefined;
    let error: string | undefined;
    try {
      cleanup = probe.perturb();
      activeCleanup = cleanup;
      // What `pnpm --silent run <script> [-- args]` ran, minus the pnpm → npx
      // launch chain: the same file, argv and inherited env, from the repo root.
      const result = spawnSync(TSX_BIN, gateArgv(gateFiles.get(probe.script)!, probe.args), {
        cwd: ROOT,
        stdio: "pipe",
        encoding: "utf-8",
      });
      gateExitCode = result.status;
      ok = gateExitCode !== null && gateExitCode !== 0;
      // A gate "passing" (exit 0) is only meaningful if the perturbation was
      // actually on disk when the gate read it. If it was clobbered mid-run,
      // the apparent pass is an artifact of a non-isolated environment, not a
      // dead gate — distinguish the two before we accuse the gate.
      if (!ok) {
        const clobbered = findClobberedPerturbations();
        if (clobbered.length > 0) concurrentModification = clobbered;
      } else {
        // The gate bit. Now assert it told the reader HOW to fix it — the
        // repair-instruction contract. A gate that catches a violation but
        // emits only "N problem(s)" makes the reader the parser; the contract
        // requires a canonical-source pointer + an actionable directive. Run
        // against the gate's REAL, probe-induced failure output, so this
        // enforces the outcome (what's emitted) without dictating mechanism.
        if (REPAIR_CONTRACT_ALLOWLIST[probe.script]) {
          repairOk = true;
        } else {
          const captured = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
          const verdict = hasRepairInstruction(captured);
          repairOk = verdict.ok;
          repairReason = verdict.reason;
        }
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      if (cleanup) {
        try {
          cleanup();
        } catch (err) {
          console.error(`  cleanup failed: ${String(err)}`);
        }
      }
      activeCleanup = null;
    }
    results.push({ probe, gateExitCode, ok, repairOk, repairReason, error });
    timings.push({ key, seconds: (Date.now() - probeStarted) / 1000 });
    if (concurrentModification) break; // tree is unstable — remaining probes are unreliable too
  }

  if (concurrentModification) {
    process.stderr.write(
      `\n⚠ Concurrent modification detected — probe target(s) changed underneath the run:\n` +
        concurrentModification.map((p) => `    ${p}`).join("\n") +
        `\n\ncheck-gates-effective mutates files in place to inject probes, so it MUST run in isolation. ` +
        `Something rewrote a probe target mid-run (a concurrent build, typecheck, formatter, or a second ` +
        `invocation). This is NOT a gate failure — re-run it alone.\n`,
    );
    process.exit(2);
  }

  // Summary
  process.stderr.write("\n─── Gate effectiveness summary ───\n");
  let didNotBite = false;
  let noRepair = false;
  let skippedCount = 0;
  const noRepairGates: string[] = [];
  for (const { probe, gateExitCode, ok, repairOk, repairReason, error, skipped } of results) {
    if (skipped) {
      process.stderr.write(`  ⚠ ${probe.script.padEnd(32)} skipped — ${skipped.reason}\n`);
      skippedCount++;
      continue;
    }
    // Two independent requirements: the gate must BITE (exit non-zero), and
    // when it bites it must emit a REPAIR INSTRUCTION. A gate that bites but
    // can't tell the reader how to fix it is still a failure of this meta-gate.
    const passed = ok && repairOk !== false;
    const status = passed ? "✓" : "✗";
    const detail = error
      ? `error: ${error}`
      : !ok
        ? `gate exited ${gateExitCode} — did NOT catch the perturbation`
        : repairOk === false
          ? `caught it, but emitted NO repair instruction — ${repairReason}`
          : `gate exited ${gateExitCode} (non-zero) + emitted a repair instruction`;
    process.stderr.write(`  ${status} ${probe.script.padEnd(32)} ${detail}\n`);
    if (!ok) didNotBite = true;
    else if (repairOk === false) {
      noRepair = true;
      noRepairGates.push(probe.script);
    }
  }

  if (didNotBite) {
    process.stderr.write(
      `\nOne or more gates failed to catch a known violation. Either the gate is wrong, the probe is wrong, or the gate is decoration masquerading as defense.\n`,
    );
    process.exit(1);
  }

  if (noRepair) {
    process.stderr.write(
      `\nOne or more gates caught the violation but did not emit a repair instruction:\n` +
        noRepairGates.map((g) => `    - ${g}`).join("\n") +
        `\n\nEvery gate failure must name the canonical source AND the concrete fix, so an agent or human ` +
        `can close the loop from the failure text alone (the agentic-era invariant). Fix the gate's failure ` +
        `output — the easiest path is to route it through \`failWithRepair({ invariant, canonical, fix })\` ` +
        `from scripts/lib/gate-report.ts. Contract + doctrine: docs/doctrine/gate-repair-instructions.md.\n`,
    );
    process.exit(1);
  }

  const probeSeconds = (Date.now() - runStarted) / 1000;
  const slowest = [...timings].sort((a, b) => b.seconds - a.seconds).slice(0, 5);
  process.stderr.write(
    `\nProbe run: ${probeSeconds.toFixed(1)}s for ${selected.length} probe(s); slowest: ` +
      slowest.map((t) => `${t.key} ${t.seconds.toFixed(1)}s`).join(", ") +
      `\n`,
  );
  for (const w of budgetWarnings(shard.of > 1 ? probeSeconds : 0, timings)) {
    process.stdout.write(`${w}\n`);
  }

  if (cli.manifest !== undefined) {
    const manifest: ShardManifest = {
      shard: shard.index,
      of: shard.of,
      total: PROBES.length,
      probeSetDigest: probeSetDigest(allKeys),
      ran: selected.map(({ key }) => key),
      skipped: selected
        .filter(({ probe }) => results.find((r) => r.probe === probe)?.skipped)
        .map(({ key }) => key),
      passed: true,
      probeSeconds,
    };
    writeFileSync(resolve(cli.manifest), `${JSON.stringify(manifest, null, 2)}\n`);
  }

  const provenCount = selected.length - skippedCount;
  const skipNote = skippedCount > 0 ? ` (${skippedCount} skipped — see ⚠ above)` : "";
  const scope =
    shard.of > 1 ? ` [shard ${shard.index}/${shard.of} of ${PROBES.length} probes]` : "";
  process.stderr.write(
    `\n${provenCount} of ${selected.length} gates proven effective${scope} — each bites AND emits a repair instruction${skipNote}.\n`,
  );
}

// Run only when invoked directly (pnpm check-gates-effective / tsx). Guarded so
// the module can be imported by its own unit test without executing all probes.
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main();
}
