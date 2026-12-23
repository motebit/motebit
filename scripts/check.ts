/**
 * Meta-check runner — one command that runs every hard-fail drift defense.
 *
 * The monorepo's synchronization invariants are enforced by a collection of
 * small, focused check-* scripts (see CLAUDE.md § "Synchronization
 * invariants are the meta-principle"). Each one owns a specific invariant:
 *
 *   check-deps              — architectural layers, permissive-floor purity, cycles
 *   check-specs             — spec ↔ implementation references
 *   check-service-primitives — services must not inline protocol plumbing
 *   check-app-primitives    — apps must not bypass the product vocabulary
 *
 * Before this runner existed, CI invoked each check individually —
 * meaning a new check that was only added to package.json (but not to
 * ci.yml) would run locally but stay silent in PRs. That is the exact
 * drift shape the checks themselves are designed to prevent.
 *
 * This runner is the single source of truth for which defenses run.
 * CI calls `pnpm check` once; adding a new gate means appending an
 * entry here. Adversarially tested: if any gate fails, this process
 * exits non-zero with a summary of which one(s).
 *
 * Soft/advisory checks are intentionally excluded from this runner:
 *   check-unused (knip)              — soft signal, CI uses continue-on-error
 *   check-sibling-boundaries         — PR-diff scoped, runs separately
 *   check-secrets.sh                 — pre-commit hook, not a CI gate
 *
 * Each exclusion must be named in EXCLUDED_CHECKS below so this runner
 * can assert that every `check-*` script in root package.json is either
 * listed as a gate or explicitly excluded — closing the sibling-drift
 * gap in the drift-defense system itself.
 */

import { spawn, spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireGateLock } from "./lib/probe-lock.js";
import {
  TIMING_HINT_FILE,
  gateArgv,
  longestFirst,
  readTimingHint,
  resolveGateFiles,
} from "./lib/gate-launch.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, "..");
/** Each gate runs as `tsx <file>` directly (scripts/lib/gate-launch.ts). */
const TSX_BIN = resolve(ROOT, "node_modules", ".bin", "tsx");

/**
 * Test-fixture marker used by `check-gates-effective`. Probe files
 * carry this prefix so they're identifiable across the tree.
 */
const PROBE_PREFIX = "__gate_probe__";

/**
 * Drain orphan gate-probe files at the start of every `pnpm check`
 * run. Probe files are deliberately structured to look like
 * violations of source-walking gates (e.g.
 * `check-trust-propagation-primitives`), so a probe that survives an
 * interrupted `check-gates-effective` run will fail an unrelated
 * gate the next time it's run on its own.
 *
 * `check-gates-effective` already calls `drainStalePerturbations` at
 * its own startup, but the orphan window between an interrupted
 * `check-gates-effective` and the next `pnpm check` left the tree
 * dirty for any source-walking gate. This drain closes that window
 * — orphan probes get removed before any gate runs.
 *
 * Quiet on the happy path: only logs when files are found and
 * removed, matching the same pattern the canonical drain in
 * `check-gates-effective` uses.
 */
function drainStaleProbes(): void {
  const result = spawnSync("git", ["ls-files", "--others", "--exclude-standard"], {
    cwd: ROOT,
    encoding: "utf-8",
  });
  if (result.status !== 0) return;
  const orphans = result.stdout
    .split("\n")
    .filter((line) => line.length > 0 && line.includes(PROBE_PREFIX));
  if (orphans.length === 0) return;
  process.stderr.write(
    `\nDetected ${orphans.length} stale gate-probe fixture(s) from a prior interrupted run; draining before checks…\n`,
  );
  for (const f of orphans) {
    try {
      unlinkSync(resolve(ROOT, f));
      process.stderr.write(`  • removed ${f}\n`);
    } catch (err) {
      process.stderr.write(`  • could not remove ${f}: ${String(err)}\n`);
    }
  }
  process.stderr.write("\n");
}

interface Gate {
  name: string;
  /** What this gate defends. Shown when the gate fails so operators see the intent, not just the failure. */
  defends: string;
  /** npm/pnpm script name — must exist in root package.json. */
  script: string;
  /**
   * Extra args passed to the script. Used when a script has a soft default
   * but exposes a strict mode via flag (e.g. check-specs --strict). The gate
   * list is the policy layer; the script is the mechanism.
   */
  args?: string[];
}

/**
 * Explicitly excluded check-* scripts. Anything in root package.json that
 * starts with `check-` and is not in GATES must appear here, with a
 * one-line reason. This defends against the exact drift this runner exists
 * to prevent: a new check-* added to package.json but silently omitted
 * from CI.
 */
const EXCLUDED_CHECKS: Record<string, string> = {
  "check-unused": "soft signal (knip) — CI uses continue-on-error, not a hard gate",
  "check-sibling-boundaries": "PR-diff scoped advisory — runs as a separate CI job",
  "check-gates-effective":
    "meta-probe that runs every GATES entry under a deliberate perturbation — would invoke each gate a second time per PR. Runs as a separate CI job scoped to scripts/* changes.",
  "check-activation-effective":
    "sibling meta-probe for the booted-*-activation suites — reintroduces each suite's severing into the relay source, rebuilds the compiled artifact, and requires the suite to red (a dist rebuild per probe). Far too heavy for the static `pnpm check` pass; runs as the separate activation-effectiveness CI job scoped to relay/* + scripts/* changes.",
  "check-receipt-conformance":
    "cross-impl conformance — needs the packages built (dist) + python/pynacl, so it runs in the python-receipt-verifier-conformance CI job (with REQUIRE_PYTHON=1), not in the static `pnpm check` pass.",
  "check-evidence-provenance-conformance":
    "cross-impl conformance — needs the packages built (dist) + python3 (stdlib only, no pynacl), so it runs in the python-receipt-verifier-conformance CI job (with REQUIRE_PYTHON=1), not in the static `pnpm check` pass.",
  "check-model-catalog-drift":
    "the EXTERNAL drift gate (#475, inventory row #150) — its canonical source is the provider's LIVE models endpoint, so it needs network + ANTHROPIC_API_KEY. Runs weekly from .github/workflows/model-catalog-drift.yml with --require-key (missing secret = red); local runs without the key skip politely.",
  "check-deploy-freshness":
    "the second EXTERNAL drift gate (#551, inventory row #153) — its canonical source is the LIVE Fly fleet, so it needs network + FLY_API_TOKEN. Proves the deployed system is what main says it should be (freshness) and is actually serving (liveness); the static pass can only prove things about the repo. Runs daily from .github/workflows/deploy-freshness.yml with --require-token (missing secret = red); local runs without the token skip politely.",
  "check-image-provenance":
    "the third EXTERNAL drift gate (#722, inventory row #160) — its canonical source is the ghcr.io registry, so it needs network + cosign. Proves the DISTRIBUTED artifact is what the operator docs promise: every tag docs/operator/self-host.md names exists, verifies under the cosign commands those docs publish, and carries SLSA provenance binding it to the commit it claims. Runs daily from .github/workflows/image-provenance.yml with --require-tools (missing cosign = red); local runs without it skip politely. No secret — anonymous pulls and keyless verification need none.",
  "check-publish-freshness":
    "the fourth EXTERNAL drift gate (inventory row #161) — its canonical source is the npm registry, so it needs network. Proves the INSTALLED artifact is what main promises: every public workspace package's `dist-tags.latest` equals the version its manifest declares (the 2026-09-23 incident — token expired Aug 21, six weeks of green Release runs that published nothing). Runs daily from .github/workflows/publish-freshness.yml with --require-registry (unreachable registry = red); local runs without it skip politely. No secret — reading dist-tags needs none.",
};

// Order matters: run fastest first so CI fails loudly on the cheapest signal.
const GATES: ReadonlyArray<Gate> = [
  {
    name: "check-deps",
    defends: "architectural layers, permissive-floor purity, cycles, tsconfig refs",
    script: "check-deps",
  },
  {
    name: "check-specs",
    defends: "every spec/*.md is referenced by implementation code",
    script: "check-specs",
    // --strict promotes the script from advisory to hard-fail: exit 1 if any
    // spec has zero references. The doctrine (CLAUDE.md § "Never let divergence
    // persist") makes this invariant right for the project even though the
    // script defaults to advisory for direct invocation.
    args: ["--strict"],
  },
  {
    name: "check-spec-coverage",
    defends:
      "types named in spec Wire format (foundation law) sections are exported from @motebit/protocol; every spec has adopted the wire-vs-storage split (or carries a reasoned NON_WIRE exemption); spec/README.md indexes every spec exactly once under one class, with live links and a matching status from the closed set {Draft, Stable, Deprecated} (shrink-only pending-decision list); it does not judge admission",
    script: "check-spec-coverage",
    // --strict promotes the grace-period warning (unstructured specs) into a
    // hard fail. Flipped on 2026-04-13 after all twelve specs adopted the
    // wire-vs-storage doctrine. The tenth synchronization invariant is now
    // locked at category 2 — a new spec MUST ship with at least one
    // "#### Wire format (foundation law)" subsection or CI fails.
    args: ["--strict"],
  },
  {
    name: "check-spec-tools",
    defends:
      "every MCP tool name declared in a spec/*.md `#### Tools (foundation law)` block is annotated `@spec <id>` on a registered tool, every `@spec` annotation cross-references a spec declaration, every public tool carries one of `@spec` / `@internal` / `@experimental`, and every `@experimental` carries the four-field temporal-sanity contract with a not-past-due `@stabilizes_by` (invariant #47, added 2026-04-24 as the first construct-level enforcement of the protocol-faithfulness invariant family — promise enforcement, not change detection)",
    script: "check-spec-tools",
  },
  {
    name: "check-spec-routes",
    defends:
      "every HTTP route declared in a spec/*.md `#### Routes (foundation law)` block is annotated `@spec <id>` on a registered route, every `@spec` annotation cross-references a spec declaration, every public route carries one of `@spec` / `@internal` / `@experimental`, and every `@experimental` carries the four-field temporal-sanity contract with a not-past-due `@stabilizes_by` (invariant #48, added 2026-04-24 as the second construct-level enforcement in the protocol-faithfulness family — same three-layer pattern as #47 against the larger 155-route surface; closes the protocol-faithfulness invariant family for routes and tools)",
    script: "check-spec-routes",
  },
  {
    name: "check-spec-wire-schemas",
    defends:
      "every wire-format type declared in spec/*.md has a matching <TypeName>Schema export from @motebit/wire-schemas (invariant #23, added 2026-04-18 alongside the wire-schemas publication — completes the spec → TS-type → zod-schema → JSON-Schema chain so third-party implementers can validate without bundling motebit)",
    script: "check-spec-wire-schemas",
  },
  {
    name: "check-wire-schema-usage",
    defends:
      "every inbound wire-format body at services/relay parses through @motebit/wire-schemas — handlers must call <Name>Schema.safeParse(/.parse( on the body, never accept untyped c.req.json() through inline casts (invariant #35, added 2026-04-20 after a principal-engineer audit found four Dispute* wire types and BalanceWaiver still bypassing the schema layer despite commit 1848d2ea adding the parse calls for the other four types — extends the protocol-primitive doctrine to runtime body validation; complements the static three-way pin in invariant #22)",
    script: "check-wire-schema-usage",
  },
  {
    name: "check-wire-schema-parity-bites",
    defends:
      "the wire-schema type-parity check (invariant #22) must BITE, not merely exist. Each packages/wire-schemas/src/*.ts asserts its zod schema and @motebit/protocol type agree via a `_*_TYPE_PARITY` const whose value lines are bare `forward: true` — live, since the alias resolves to `true` only when parity holds, else `never` (and `true` is not assignable to `never`, so tsc fails). The original `forward: true as _ForwardCheck` cast swallowed that `never` (a legal `true as never` assertion), silently re-inerting #22 for the drifted schema — the defect the parity arc closed (docs/parity-inventory.md). This gate forbids re-introducing `true as _Alias` anywhere under packages/wire-schemas/src, making the regression unrepresentable rather than reviewer-dependent (added 2026-06-01).",
    script: "check-wire-schema-parity-bites",
  },
  {
    name: "check-suite-declared",
    defends:
      "every signed wire-format artifact declares a `suite` field naming a @motebit/protocol-registered SuiteId (invariant #10)",
    script: "check-suite-declared",
  },
  {
    name: "check-suite-dispatch",
    defends:
      "every Ed25519 signature primitive call in packages/, apps/, and services/ source (tests and build output excluded) routes through packages/crypto/src/suite-dispatch.ts — direct @noble/ed25519 / @noble/curves ed25519 use AND WebCrypto `subtle.*` with an Ed25519 algorithm, parsed with the TypeScript compiler API; ECDSA/RSA/HMAC/AES/X25519 WebCrypto is not flagged. Current non-dispatcher callers sit on an exact-count WAIVERS table, and a stale waiver fails (invariant #11; scope widened from packages/crypto/src/ only on 2026-04-13, to all of packages/ plus WebCrypto on 2026-10-06)",
    script: "check-suite-dispatch",
  },
  {
    name: "check-dist-smoke",
    defends:
      "every published binary (apps/cli, packages/create-motebit) boots cleanly — catches bundling regressions before publish (invariant #12, added 2026-04-13 after @noble/hashes × @solana/web3.js slipped into apps/cli/dist/)",
    script: "check-dist-smoke",
  },
  {
    name: "check-service-primitives",
    defends: "services must route protocol plumbing through @motebit/mcp-server",
    script: "check-service-primitives",
  },
  {
    name: "check-app-primitives",
    defends: "apps must consume product vocabulary, not protocol primitives",
    script: "check-app-primitives",
  },
  {
    name: "check-affordance-routing",
    defends:
      "UI affordances (chips, buttons, slash commands, scene clicks) must invoke capabilities via `invokeCapability`, never by constructing natural-language prompts routed through the AI loop (invariant #15, added 2026-04-14 after the PR-URL chip showcase exposed the ambiguity of model-mediated routing)",
    script: "check-affordance-routing",
  },
  {
    name: "check-deletion-routes-through-privacy",
    defends:
      "every user-driven memory or conversation delete exits through the privacy-layer choke point (`runtime.privacy.delete{Memory,Conversation}`) so the action is signed (mutable_pruning / consolidation_flush cert), audited, and event-logged with `DeleteRequested` — locks the asymmetry where web/mobile bypassed the privacy layer pre-fix (sovereignty doctrine + retention-policy.md decision 5)",
    script: "check-deletion-routes-through-privacy",
  },
  {
    name: "check-deploy-parity",
    defends: "fly.toml ↔ deploy workflow ↔ .env.example ↔ source env reads",
    script: "check-deploy-parity",
  },
  {
    name: "check-changeset-discipline",
    defends:
      "every changeset has a substantive body (no empty / `auto-generated patch bump` stubs) AND every `major` changeset ships a non-empty `## Migration` section",
    script: "check-changeset-discipline",
  },
  {
    name: "check-deprecation-discipline",
    defends:
      "every `@deprecated` annotation in a *published* package carries the four-field contract (since, removed in, replacement, Reason:) and no `removed in` version is past-due (invariant #39, added 2026-04-24 — the gate candidate the deprecation-lifecycle doctrine named but hadn't shipped; locked in against 19 currently-passing sites; scoped to `version != 0.0.0-private` packages 2026-04-28 when the private sibling gate landed)",
    script: "check-deprecation-discipline",
  },
  {
    name: "check-private-deprecation-shape",
    defends:
      "every `@deprecated` annotation in a *private* (`0.0.0-private`) package drops the semver contract (`since`/`removed in` are theater inside a workspace with no versioning boundary) but keeps the replacement pointer + `Reason:` block (workspace callers still need them) — invariant #59, added 2026-04-28 after the bird's-eye audit caught 9 markers across 4 private packages making promises to nobody (residue from the 2026-04-23 four-field pass made stale by the 2026-04-24 sentinel-version flip on 51 internal packages); sibling to check-deprecation-discipline",
    script: "check-private-deprecation-shape",
  },
  {
    name: "check-credentials-submit-response-shape",
    defends:
      "every client-side caller of `POST /api/v1/agents/:id/credentials/submit` inspects the `{accepted, rejected, errors}` response body, not just `response.ok` — the relay returns HTTP 200 even when it server-side-rejects every credential in the batch (spec/credential-v1.md §23: self-issued, signature-failed, unknown-subject) so a status-only check reports success while the index never accepted anything; invariant #60, added 2026-04-28 after the post-mortem on the 2026-04-25 hardware-attestation revert (commit 63fa2199) found the same anti-pattern reincarnated in `packages/runtime/src/interactive-delegation.ts` post-revert (codifies the `lesson_hardware_attestation_self_issued_dead_drop` detector that the original incident named but never landed as code)",
    script: "check-credentials-submit-response-shape",
  },
  {
    name: "check-admin-route-auth",
    defends:
      "every `/api/v1/admin/*` route registered in `services/relay/src/` is covered by a matching `app.use(\"...\", bearerAuth({ token: apiToken }))` registration in `middleware.ts` — the admin surface's only access control is the master bearer, so a route registered without the matching middleware ships as a wide-open endpoint; invariant #61, added 2026-04-28 after the post-mortem on the same wave that produced #60 found `GET /api/v1/admin/transparency` had been wide open since 2026-04-14 with a JSDoc claim that contradicted reality (`audience-bound at the auth layer (admin:query)`), fixed manually in commit 2560472b — manual audits expire, gates don't",
    script: "check-admin-route-auth",
  },
  {
    name: "check-skill-script-uses-tool-approval",
    defends:
      "every TS file that reads bytes from a skill's quarantined `scripts/` tree, imports `node:child_process`, and calls a spawn primitive (`spawn`/`spawnSync`/`execFile`/`execFileSync`) MUST also call `approvalStore.add(...)` to enroll the invocation in the canonical operator approval queue — same `SqliteApprovalStore` the existing `motebit approvals list/show/approve/deny` surface reads. A parallel approval surface for skill scripts fragments the operator audit trail and breaks fail-closed-at-the-capability-boundary; invariant #69, added 2026-05-02 alongside the skills phase 2 quarantine arc that wired `motebit skills run-script` to this gate",
    script: "check-skill-script-uses-tool-approval",
  },
  {
    name: "check-tsup-uses-emit-decl-only",
    defends:
      "every workspace package whose `scripts.build` invokes `tsup` MUST pin `emitDeclarationOnly: true` in its own `tsconfig.json` `compilerOptions`. `tsconfig.base.json` sets `composite: true` so any package's `tsc -b` walks references and emits per-source `.js` into referenced projects' `outDir` — clobbering tsup's bundle. Caught after `@motebit/crypto@1.2.0` shipped to npm 2026-05-02 with an 8.9 KB unbundled `dist/suite-dispatch.js` (expected ~100 KB tsup bundle); standalone `npm install` failed at import time on `@noble/ed25519`. Hot-fix `1.2.1` pinned the flag in `packages/crypto/tsconfig.json`. Invariant #70, added 2026-05-02",
    script: "check-tsup-uses-emit-decl-only",
  },
  {
    name: "check-deposit-detector-confirmations",
    defends:
      "every CAIP-2 chain id in `USDC_CONTRACTS` (services/relay/src/deposit-detector.ts) has a matching positive-integer entry in `CONFIRMATIONS_BY_CHAIN`. The deposit detector's `confirmations` parameter is the reorg-safety mechanism — the cycle never crosses `currentBlock - confirmations`, so a chain reorg shallower than this depth cannot roll back a credit. Adding a USDC chain without a confirmation depth disables the detector for that chain (short-circuits with `deposit-detector.disabled`); a non-positive value reintroduces the legacy 0-confirmation behavior the gate exists to retire. Invariant #72, added 2026-05-02 alongside the deposit-detector confirmation-horizon refactor that prepares x402 mainnet activation",
    script: "check-deposit-detector-confirmations",
  },
  {
    name: "check-solana-treasury-reconciliation",
    defends:
      '(a) when `services/relay/src/index.ts` wires the P2P payment verifier (the loop that validates the delegator\'s fee-leg transfer to the relay\'s identity-derived Solana treasury wallet — Arc 2 of the off-ramp arc), the same boot path MUST also wire `startSolanaTreasuryReconciliationLoop` so the verified `relay_settlements.platform_fee` accumulation is automatically audited against the treasury wallet\'s onchain USDC balance — and the reverse (an isolated reconciler with no verifier wired is a configuration mistake; the reconciler audits rows the verifier produces); (b) the two treasury-reconciliation source files (`packages/wallet-solana/src/operator-treasury-reconciler.ts`, `services/relay/src/solana-treasury-reconciliation.ts`) MUST NOT contain the non-canonical `"solana:mainnet"`/`"solana:devnet"` string-literal shorthand — the canonical CAIP-2 form per CAIP-30 is `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`/`solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1`, exported as `SOLANA_MAINNET_CAIP2`/`SOLANA_DEVNET_CAIP2` from `@motebit/wallet-solana`; redeclaring the shorthand drifts the `relay_treasury_reconciliations.chain` column off the identifier every other audit table uses for chain joins (credential-anchor + consolidation-receipt schemas). Same paired-presence shape as `check-deposit-detector-confirmations` (#72) on the (a) branch; same canonical-source-of-truth shape as the closed-registry gates on the (b) branch. Both branches probed in `check-gates-effective`; doc-comment mentions of the forbidden form are tolerated so doctrine prose can name what\'s being forbidden. Doctrine: `docs/doctrine/treasury-custody.md` § "Solana p2p-fee reconciliation"; `services/relay/CLAUDE.md` rule 16. Invariant #104, added 2026-05-18 alongside `@motebit/wallet-solana`\'s `OperatorSolanaTreasuryReconciler` primitive landing; the (b) branch caught at review-time before commit and added in the same arc',
    script: "check-solana-treasury-reconciliation",
  },
  {
    name: "check-api-surface",
    defends:
      "@motebit/{protocol,crypto,sdk,verifier} public API must match committed baseline unless a `major` changeset is pending",
    script: "check-api-surface",
  },
  {
    name: "check-cli-surface",
    defends:
      "`motebit` CLI operator-facing surface (subcommand tree + top-level flag set) must match `apps/cli/etc/cli-surface.json` baseline, refreshed in the same PR as the change (a pending changeset never excuses an unwritten baseline — `changeset version` deletes it, #739); a removed/changed surface vs the baseline at the merge-base (never the editable stamp) requires a `motebit: major` changeset added by this change set — an unresolvable merge-base fails closed; the baseline's `motebitMajor` stamp requires a pending `motebit: major` changeset while it is ahead of the package major (invariant #46, added 2026-04-24 to close the rigor asymmetry between the Apache-2.0 protocol floor gated by check-api-surface and the BSL-1.1 `motebit` reference runtime whose 1.0 promise rested on changeset discipline alone until this gate shipped — first cut covers the two load-bearing sub-surfaces; exit codes, `~/.motebit/` layout, relay HTTP routes, and MCP server tool list are follow-up extractors against the same baseline file)",
    script: "check-cli-surface",
  },
  {
    name: "check-docs-tree",
    defends:
      "apps/docs/content/docs/operator/architecture.mdx directory tree mirrors the filesystem and scripts/check-deps.ts LAYER/PERMISSIVE_PACKAGES (invariant #13, added 2026-04-14 after the architecture page was rewritten and 9 packages were previously misplaced across invented tiers)",
    script: "check-docs-tree",
  },
  {
    name: "check-doc-counts",
    defends:
      "every numeric count claim in README.md, CLAUDE.md, and apps/docs/content/docs/operator/architecture.mdx (`N packages`, `N specs`, `N apps`, `N services`) matches the filesystem-derived truth (invariant #45, added 2026-04-24 after a presentation cleanup found three doc surfaces drifted independently — README claimed 36/12, root CLAUDE.md claimed 40/14, the docs site claimed 37/12; actual was 46/19. check-docs-tree validated the directory tree but not the prose counts that sit alongside it; this gate closes the prose-count half of the same invariant)",
    script: "check-doc-counts",
  },
  {
    name: "check-spec-permissive-boundary",
    defends:
      "every backticked callable referenced in spec/*.md is exported from a permissive-floor package (protocol/crypto/sdk) or explicitly waived with a reason (invariant #14, added 2026-04-14 after an external review asked whether protocol-only algorithms could leak into BSL; the probe caught deriveSyncEncryptionKey as a real leak and forced the spec to inline the HKDF recipe; renamed from check-spec-mit-boundary on 2026-04-23 with the Apache-2.0 floor flip)",
    script: "check-spec-permissive-boundary",
  },
  {
    name: "check-privacy-ring",
    defends:
      "every surface app (web/cli/desktop/mobile/spatial) declares and imports @motebit/event-log + @motebit/privacy-layer — the Ring 2 fail-closed privacy substrate the root CLAUDE.md claims as doctrine (invariant #16, added 2026-04-16 after the birds-eye audit caught web/spatial/cli missing one or both declarations)",
    script: "check-privacy-ring",
  },
  {
    name: "check-readme",
    defends:
      "README.md 'What you see:' block advertises the scaffold's first-run output — tool names, MCP port, --direct flag, relay URL — which must match create-motebit's agent template and runtime-factory's DEFAULT_SYNC_URL (invariant #24, added 2026-04-18 after a principal-engineer review found the README making aspirational promises with no gate; extends the self-attesting-system doctrine to the repo's front door)",
    script: "check-readme",
  },
  {
    name: "check-claude-md",
    defends:
      "every per-directory CLAUDE.md and every docs/doctrine/*.md is indexed in root CLAUDE.md (under 'Per-directory doctrine loads lazily' and 'Cross-cutting doctrine (read on demand)' respectively); same canonical-index drift class for both lists, one gate covers both — sub-doctrine is only discoverable through the root index, so an unindexed file is invisible to top-down readers (invariant #25, added 2026-04-18 after a birds-eye review found 6 package CLAUDE.md files silently absent; doctrine-list scope added 2026-04-27 after the cross-cutting-doctrine audit found hardware-attestation.md on disk but missing from the lazy-load index)",
    script: "check-claude-md",
  },
  {
    name: "check-gate-references",
    defends:
      "every `check-*` gate NAME asserted in an always-loaded CLAUDE.md resolves to a runnable gate script that actually exists (name resolution — NOT that the gate runs per-PR; the seven EXCLUDED_CHECKS resolve too, and that narrowing is recorded in the gate's own docblock) — sibling of #25 one aperture over (that gate validates doctrine LINKS resolve; nothing validated gate NAMES). Phantom enforcement is the most expensive drift shape in an agent-read repo: an index that asserts `Gate check-settlement-authority` in the same grammatical form as seven real claims stops an audit rather than failing it, because the reader concludes the invariant is structurally closed. Found 2026-08-04 by a birds-eye review — the named gate was an unshipped Inc-4 aspiration while the money-path invariant it claimed to guard was half-built. Deliberate deferrals stay legal but must be declared in PLANNED_GATES with a reason (the EXCLUDED_CHECKS move applied to claims). Doctrine docs are deliberately out of scope — they are design documents and may name future gates; the index is the surface that says what IS (invariant #151)",
    script: "check-gate-references",
  },
  {
    name: "check-root-workspace-deps",
    defends:
      "every `workspace:*` dependency in the ROOT package.json resolves to a tree the relay Dockerfile actually copies. The relay image is built from a SLICE of the monorepo (root manifest + packages/ + services/relay/), but `pnpm deploy --prod` resolves the workspace from the root manifest that rode along in that slice — so a root dep on any other services/* or apps/* package is unsatisfiable inside the image. Adding `@motebit/research` to root devDeps on 2026-07-31 (for ONE dynamic import in a repo script) took down BOTH the relay deploy and the container-image publish on every run for four days, while main stayed green and production relay sat frozen on the 07-31 build. PR CI never builds the relay image, and check-deploy-parity reasons about what the relay DECLARES, not what the Dockerfile COPIES. Copied trees are parsed from the Dockerfile's COPY lines, so widening the copy set updates the gate automatically (invariant #152)",
    script: "check-root-workspace-deps",
  },
  {
    name: "check-skill-corpus",
    defends:
      "every committed reference skill under `skills/*` carries a body_hash, content_hash, and envelope signature that match what `pnpm --filter @motebit/skills build-reference-skill` would produce — closes the drift class where a contributor edits SKILL.md without re-signing and ships a tampered-looking artifact users would only catch at install time on their machine (added 2026-04-28 alongside spec/skills-v1.md ship)",
    script: "check-skill-corpus",
  },
  {
    name: "check-skill-cli-coverage",
    defends:
      "every public method on `SkillRegistry` (in `@motebit/skills`) is reachable through a `motebit skills <verb>` CLI subcommand — closes the drift class where a registry method ships but isn't wired into dispatch, leaving the registry surface unreachable from the user-facing CLI (added 2026-04-28 alongside spec/skills-v1.md ship)",
    script: "check-skill-cli-coverage",
  },
  {
    name: "check-readme-bin-claims",
    defends:
      "every README.md / CLAUDE.md `npm i -g <pkg>` / `npx <pkg>` invocation targets a workspace package whose package.json ships a `bin` field; defends against code-shaped prose drift after package role changes (invariant #51, full history in docs/drift-defenses.md)",
    script: "check-readme-bin-claims",
  },
  {
    name: "check-docs-cli-claims",
    defends:
      'every backtick-anchored `motebit <subcommand> [<sub>]` invocation in any README.md / CLAUDE.md / docs MDX page resolves to a real dispatch arm at the top level (apps/cli/src/index.ts) and the child level (inline `Xcmd === "Y"` patterns or apps/cli/src/subcommands/<name>.ts `subCmd === "Y"` patterns); defends against fabricated CLI invocations and obsolete flag-vs-subcommand shapes leaking into onboarding pages (invariant #54, full history in docs/drift-defenses.md)',
    script: "check-docs-cli-claims",
  },
  {
    name: "check-docs-slash-claims",
    defends:
      "every backtick-anchored `/<slash-command>` invocation in any README.md / CLAUDE.md / docs MDX page (excluding apps/desktop.mdx and apps/mobile.mdx, which describe surface-native GUI registries) resolves to a real entry in the `COMMANDS` array of apps/cli/src/args.ts; sibling to check-docs-cli-claims, closing the same drift class for the REPL slash-command surface (invariant #55, full history in docs/drift-defenses.md)",
    script: "check-docs-slash-claims",
  },
  {
    name: "check-docs-quickstart-runs",
    defends:
      "the developer Quickstart (apps/docs/content/docs/developer/quickstart.mdx) is EXECUTABLE: the gate extracts the canonical mint→verify TypeScript block and runs it unmodified against the published @motebit/crypto + @motebit/verifier, asserting the documented result (receipt valid + sovereign; a tampered copy rejected). Docs-as-code for the cold-integrator front door — if the snippet a third-party AI agent copies stops compiling, stops running, or stops producing the claimed result, CI fails. Closes the prose-drifts-from-packages class structurally (the 'SHA-256 of the canonical result' ambiguity shipped a real consumer bug before this existed). Requires @motebit packages built first (the check job's build step provides this).",
    script: "check-docs-quickstart-runs",
  },
  {
    name: "check-docs-default-models",
    defends:
      'every default-context Claude model literal in any README.md / CLAUDE.md / docs MDX page (`"default_model": "X"` JSON, `--model X` CLI flag, `Default model: X` / `Examples: ... \\`X\\`` prose) matches the canonical DEFAULT_ANTHROPIC_MODEL in packages/sdk/src/models.ts; defends against the stale-model-literal class that drifted four places after the 2026-04 sonnet-4-5 → sonnet-4-6 bump (invariant #56, full history in docs/drift-defenses.md)',
    script: "check-docs-default-models",
  },
  {
    name: "check-model-picker-canonical",
    defends:
      "every surface's Anthropic model picker, default and alias renders from @motebit/sdk (ANTHROPIC_PICKER / pickerModelForTier / DEFAULT_ANTHROPIC_MODEL in packages/sdk/src/models.ts) — deny-by-default on quoted Claude model-id literals in app surface source outside tests, comments and an argued file+text+why allowlist; defends the #654 class where eight hand-copied picker/default/alias sites staled after Opus 5.5 / Sonnet 5 shipped (invariant #171, full history in docs/drift-defenses.md)",
    script: "check-model-picker-canonical",
  },
  {
    name: "check-public-fee-claims",
    defends:
      'public fee prose stays consistent with the code: every fee-percentage claim on a user-facing surface (README.md, DOCTRINE.md, apps/docs/content MDX, the committed llms.txt/llms-full.txt) matches the canonical percent derived from PLATFORM_FEE_RATE in packages/protocol/src/index.ts (Rule A), and no line conjoins a settlement/P2P context with a fee-exemption phrase ("zero fees", "fee-free", …) since the platform fee applies at EVERY settlement checkpoint — relay AND P2P (Rule B). Defends the "prose-ahead-of-proof" money-path class that produced the #125 stale "P2P = zero fees" claim after Arc 2 shipped the P2P fee leg (invariant #113, full history in docs/drift-defenses.md)',
    script: "check-public-fee-claims",
  },
  {
    name: "check-llms-txt-fresh",
    defends:
      "apps/docs/public/llms.txt and apps/docs/public/llms-full.txt match exactly what scripts/generate-llms-txt.ts would write from current source (docs MDX + DOCTRINE.md + the nine chain documents); same-shape gate as check-api-surface, applied to the LLM-facing surface, closes the freshness drift class where source MDX or a foundational doc was edited without rerunning the generator (invariant #57, full history in docs/drift-defenses.md)",
    script: "check-llms-txt-fresh",
  },
  {
    name: "check-self-knowledge-corpus-fresh",
    defends:
      "packages/self-knowledge/src/corpus-data.ts (the committed BM25 corpus the runtime queries as its own self-description) matches exactly what scripts/build-self-knowledge.ts would generate from the current root self-description docs (README.md, DROPLET.md, THE_SOVEREIGN_INTERIOR.md, THE_METABOLIC_PRINCIPLE.md); same freshness shape as check-llms-txt-fresh, applied to the interior surface — closes the 2026-07-25 latent-drift finding where a source-doc edit without regeneration silently left querySelfKnowledge serving stale self-description (invariant #149, docs/drift-defenses.md)",
    script: "check-self-knowledge-corpus-fresh",
  },
  {
    name: "check-doctrine-format",
    defends:
      "DOCTRINE.md's chain bullets match the canonical format the llms.txt generator parses (`N. **[FILENAME.md](FILENAME.md)** — derives X.`), the chain length matches the expected nine documents, every cited filename exists at the repo root, and no derives-clause is missing sentence punctuation; moves the failure earlier than the build-time throw in scripts/generate-llms-txt.ts so prose-only edits to DOCTRINE.md can't silently break the LLM-surface generation (invariant #58, full history in docs/drift-defenses.md)",
    script: "check-doctrine-format",
  },
  {
    name: "check-doctrine-layer",
    defends:
      "every docs/doctrine/*.md and every DOCTRINE.md chain document declares exactly one layer line directly after its H1 — `> **Layer:** narrative` or `> **Layer:** law (<claim>; <claim>) — enforced by …` (a bare `law` is refused) — and every enforcement a law line names is real: each `check-*` is registered in scripts/check.ts (inside the GATES array literal, commented-out lines ignored, or a hard EXCLUDED_CHECKS job; reasons worded soft/advisory/warn-only/non-blocking/informational are rejected, and so are the scheduled external probes, which never run on a merge) with a runnable source, and each other token is a normal repo-relative path (no leading `/`, no `.`/`..`/empty segment, unchanged by path.posix.normalize) to a regular file that is a test (`*.test.*`/`*.spec.*`; being under `__tests__/` is not enough) or a source file under a package/app/service `src/` — never a `scripts/check-*.ts` path, so a gate cannot be named by file to dodge the registration and advisory checks. A law line's scope is mandatory (law (<claim>; <claim>)) and a law label guarantees exactly the listed claims: every claim has a live proof in the PROOFS exported by scripts/tampers/doctrine-law-labels.ts (imported, never scanned as text) with that doc and claim and a named item from the line, which breaks the claim and turns the item red; a proof for a non-law doc, an unlisted claim or an unnamed item is stale, a command-mode proof must run the item it names, every proof passes a static liveness check (non-empty edits, each `from` occurring exactly once in its file, a vitest proof\'s red test declared in the named file), and the proofs themselves run via `node scripts/tampers/doctrine-law-labels.ts`, not yet in CI, and a gate\'s own check-gates-effective probe does not count (it breaks the gate\'s invariant, not the doc\'s claim). Claims a doc makes beyond its scope are narrative. The RFC normative/informative split applied to doctrine (DOCTRINE.md § \"Two layers\"): the 2026-10-29 doctrine audit found the corpus read uniformly as law while only part of it was enforced, so a reader could not tell a gated claim from a lens; a law line naming a gate that does not exist or does not run is phantom enforcement — the class check-gate-references defends for CLAUDE.md, applied to doctrine. Whether a recorded proof breaks the doc's CENTRAL claim is reviewer judgement; the gate proves the proof exists and the tamper runner proves its item goes red; under-claiming (narrative or a narrower scope) is the safe direction (invariant #178, docs/drift-defenses.md)",
    script: "check-doctrine-layer",
  },
  {
    name: "check-license-doc-sync",
    defends:
      "every workspace package.json declares a SPDX-canonical license (Apache-2.0 or BUSL-1.1) and the permissive-floor membership agrees across LICENSING.md (table + quick reference) and CONTRIBUTING.md; the canonical truth is the package.json license field, the prose surfaces are the siblings (invariant #52, full history in docs/drift-defenses.md)",
    script: "check-license-doc-sync",
  },
  {
    name: "check-liquescent-ontology",
    defends:
      "every doctrine/code/prose surface across the repo (`.md`/`.mdx`/`.ts`/`.tsx`, minus generated `corpus-data.ts`, historical `CHANGELOG.md`, and `readme-as-glass.md` which has its own ontology) is free of Layer 1 ontological glass claims about the motebit body or slab — `glass droplet`, `the motebit is glass`, `made of glass`, `glass body`, `glass sphere`, `glass creature`, `liquid-glass plane`, `Apple-Liquid-Glass`, `glass-droplet trade dress`, `Glass Droplet Creature`. Layer 2 physics-borrowing (LIQUESCENTIA §II.2.3 `a glass droplet in a spectrally uniform medium` as a general physics statement about glass-character optical bodies) is allowlisted by file + exact line text (byte-for-byte, never a line number; each entry must match exactly one line — none (stale) or a verbatim copy fails). Protects the 2026-05-17 correction: body is liquescent (held in the becoming-liquid state where surface tension governs form), glass-physics is borrowed for optical traits only, slab follows by `one body, one material` per motebit-computer.md §291. Initial run after the gate landed surfaced 14 missed `.mdx` and strategy-doc drifts that the prior manual sweep didn't reach — the proof that prose-scope gates earn their cost. Doctrine: DROPLET.md §V, LIQUESCENTIA.md, motebit-computer.md §291; memory [[liquescent-not-glass]] (invariant #102, full history in docs/drift-defenses.md).",
    script: "check-liquescent-ontology",
  },
  {
    name: "check-tsup-define-conventions",
    defends:
      "every `__<NAME>_VERSION__` constant in any `tsup.config.ts` reads from the workspace package name implied by `<NAME>`; catches the misnamed-constant class that produced the create-motebit@1.1.0 scaffold-pin bug where `__VERIFY_VERSION__` actually read from `@motebit/crypto` and was reused to pin `@motebit/sdk` and `motebit` (invariant #53, full history in docs/drift-defenses.md)",
    script: "check-tsup-define-conventions",
  },
  {
    name: "check-scene-primitives",
    defends:
      "SpatialExpression renderers live in @motebit/render-engine, not inline in apps (invariant #26, added 2026-04-19 after CredentialSatelliteRenderer moved from apps/spatial to packages/render-engine so apps/web could consume the same renderer; extends the protocol-primitive doctrine to scene primitives — every surface with a 3D creature consumes one implementation)",
    script: "check-scene-primitives",
  },
  {
    name: "check-retrieval-primitives",
    defends:
      "memory-retrieval ordering (similarity + confidence + recency scoring) lives in @motebit/memory-graph's five recall* lenses, not inline in apps/services/packages (invariant #27, added 2026-04-19 after the semiring-driven retrieval landed deprecating the hand-rolled retrieve() method; extends the protocol-primitive doctrine to retrieval judgment — one graph, five lenses, one algorithm)",
    script: "check-retrieval-primitives",
  },
  {
    name: "check-reputation-primitives",
    defends:
      "reputation scoring (continuous 0-1 score from trust-record + recency decay) lives in @motebit/policy (basic) or @motebit/market (receipt-history composite), not inline in apps or services (invariant #28, added 2026-04-19 after apps/inspector/TrustPanel — then apps/admin — was caught with a reinvented formula that diverged from its claimed @motebit/policy source on the Beta-binomial prior — the surface showed different scores than AI-core computed for the same agent record; extends the protocol-primitive doctrine to reputation judgment)",
    script: "check-reputation-primitives",
  },
  {
    name: "check-notability-primitives",
    defends:
      "notability scoring (weighted combination of decay + graph-isolation + conflict-involvement, used to rank memories for reflection) lives in @motebit/memory-graph (rankNotableMemories + NotabilitySemiring), not inline in apps/services/sibling-packages (invariant #29, added 2026-04-19 when the reflection engine moved from three hand-sorted categories to one algebraic ranking — extends the protocol-primitive doctrine to reflection judgment, second semiring consumer after retrieval proves the pattern beyond routing)",
    script: "check-notability-primitives",
  },
  {
    name: "check-trust-propagation-primitives",
    defends:
      "multi-hop trust propagation across the credential graph (walk issuer→subject edges, product-along-chain × max-across-parallel under TrustSemiring) lives in @motebit/market (propagateTrust + buildTrustGraph), not inline in apps/services/sibling-packages (invariant #30, added 2026-04-19 as the third non-trivial semiring consumer beyond routing + retrieval/notability — locks in the pattern of one primitive, many callers, swappable algebra; prevents divergence between admin UI, AI-core, and market router on the propagated trust of the same agent)",
    script: "check-trust-propagation-primitives",
  },
  {
    name: "check-spec-impl-coverage",
    defends:
      "every Stable protocol spec has ≥1 implementing package declared via `motebit.implements` in package.json (invariant #31, added 2026-04-19 to extend the type-surface guarantees of #9/#14/#23 to runtime-behavior ownership — a Stable spec without a declared implementer is a silent gap between what we ship and what we claim third parties can implement; drafts exempt)",
    script: "check-spec-impl-coverage",
  },
  {
    name: "check-disambiguation-primitives",
    defends:
      "referent disambiguation (picking one candidate from a list by matching a fuzzy user input against a title/name/label field) lives in @motebit/semiring (matchOrAsk + stringSimilaritySignal + disambiguate), not inline in apps/services/sibling-packages (invariant #32, added 2026-04-19 as the fourth non-trivial semiring consumer — completes the endgame map's 'semiring wherever algebra is natural' line item; same drift family as #27/#28/#29/#30)",
    script: "check-disambiguation-primitives",
  },
  {
    name: "check-panel-controllers",
    defends:
      "Sovereign-panel state/fetch layer (credential dedup + revocation batch-check + sovereign balance + sweep-config state machine + credentials/ledger/budget/succession fetching) lives in @motebit/panels, not inline in apps/* / src/ui or src/components (invariant #33, added 2026-04-19 after desktop/web/mobile all migrated to createSovereignController — three surfaces had carried identical state logic expressed in three render substrates; extends the protocol-primitive doctrine to multi-surface panel state)",
    script: "check-panel-controllers",
  },
  {
    name: "check-security-default-wiring",
    defends:
      "a security-boundary default (federation discover-signature strictness today) is wired from its canonical constant through the REAL deployment config in server.ts, never shadowed by a hard-coded literal — the shadow-the-constant incident class that made the #346 sunset a production no-op while its constant-only test stayed green (siblings: #357 dormant keys, #358 lost threading). Single source of truth so flipping the constant governs the shipped relay. Added 2026-07-22.",
    script: "check-security-default-wiring",
  },
  {
    name: "check-routing-transcript-emission",
    defends:
      "every ranked paid hire mints a signed RoutingDecisionTranscript that egresses to the molecule's receipt and is verified by the conformance probe on both rungs — the producer (rankWorkersWithBasis + signRoutingTranscript at the runtime WorkerSelector seam), the GrantedDelegationResult egress field, the research receipt embed, and the probe's integrity+faithfulness assertion are one chain; dropping any link makes the verify-if-present probe silently vacuous (docs/doctrine/routing-decision-transcript.md Inc 3/4, added 2026-07-21 closing the arc: a hire you can prove, not just replay)",
    script: "check-routing-transcript-emission",
  },
  {
    name: "check-consolidation-primitives",
    defends:
      "the four-phase consolidation cycle (orient + gather + consolidate + prune — clusters episodic memories, summarizes them via the LLM, forms semantic memories, tombstones the cluster sources) lives in packages/runtime/src/consolidation-cycle.ts; runtime consumers call runtime.consolidationCycle(); inline reinvention is forbidden (invariant #34, added 2026-04-20 alongside the unification of runHousekeeping + proactiveAction:'reflect' into one cycle — extends the protocol-primitive doctrine to proactive-interior judgment and prevents the third copy of the autoDream-shape loop from emerging in a new shape)",
    script: "check-consolidation-primitives",
  },
  {
    name: "check-tool-modes",
    defends:
      'every ToolDefinition literal declares a `mode: "api" | "ax" | "pixels"` field so the tool registry\'s cost-tier sort lands the AI\'s default choice on the cheapest structured tool that can answer (invariant #36, added 2026-04-22 as the hybrid-engine enforcement — structural bias, not prompt reasoning, keeps the AI from reaching for pixel screenshots when an MCP tool would have answered in 500 tokens; applies to packages/tools/src/builtins and app-level tauri-tools; MCP-imported tools default to api in packages/mcp-client)',
    script: "check-tool-modes",
  },
  {
    name: "check-mode-contract-readers",
    defends:
      "every field of the `EmbodimentModeContract` interface in packages/render-engine/src/spec.ts (driver / observer / source / consent / sensitivity / lifecycleDefaults) has ≥1 runtime reader OR an explicit ALLOWLIST entry with a `deferred until X` reason; closes the doctrine-to-code asymmetry where the contract's six invariants are compile-time enforced (the `satisfies Record<EmbodimentMode, EmbodimentModeContract>` clause prevents field omission per mode) but only `lifecycleDefaults` is actually consumed (slab-controller anomaly check, ebb232dd). The other five fields are typed-but-passive — doctrine in code, not driving behavior. Allowlist entries are visible debt; future PRs eat them down as concrete consumers arrive (invariant #76, added 2026-05-07 as the load-bearing-ness gate paired with EMBODIMENT_MODE_CONTRACTS landing in commit c947ff15).",
    script: "check-mode-contract-readers",
  },
  {
    name: "check-drop-handlers",
    defends:
      "two arms of the drag-drop substrate. (1) Coverage: every `DropPayloadKind` entry in the closed union (`packages/protocol/src/perception.ts`) MUST be either registered in `DropDispatcher`'s constructor (`packages/runtime/src/perception.ts`) OR named on the gate's `ALLOWLIST` with a deferral reason; v1 ships handlers for url/text/image, v1.1-deferred file/artifact sit on the allowlist. (2) Routing: every per-surface file capturing DOM drag-drop events (`document.addEventListener('drop', ...)`, `dataTransfer.getData(...)`, `onDragEnd` etc.) MUST call `runtime.feedPerception(...)`; constructing a prompt string and calling sendMessage is the prompt-backdoor failure mode named in motebit-computer.md §\"Failure modes specific to supervised agency.\" Same agility-as-role pattern as the suite-dispatch / tool-mode / mode-contract-readers gates: closure on the protocol surface + drift gate that asks role questions, not instance questions (invariant #77, added 2026-05-07 as the gesture-ship-companion gate when the v1 drag-drop substrate landed end-to-end across protocol + runtime + web surface).",
    script: "check-drop-handlers",
  },
  {
    name: "check-hardware-attestation-primitives",
    defends:
      'the canonical composer (`composeHardwareAttestationCredential` in @motebit/encryption) and verifier (`verifyHardwareAttestationClaim` in @motebit/crypto) are the only way to build or parse a HardwareAttestationClaim-carrying AgentTrustCredential — inline VC composers (type-tuple ["VerifiableCredential", "AgentTrustCredential"] + `hardware_attestation:` subject) and inline attestation_receipt parsers (.split(\'.\') / base64url decode / P-256 verify) are CI failures (invariant #37, added 2026-04-22 after the CLI+desktop consolidation and ahead of the iOS / Expo mobile surface landing — extends the protocol-primitive doctrine to hardware-attestation judgment, prevents the third inline copy of the VC envelope and the first inline copy of the receipt parser)',
    script: "check-hardware-attestation-primitives",
  },
  {
    name: "check-dom-id-references",
    defends:
      "every `document.getElementById(literal)` / `document.querySelector('#literal')` call in `apps/{desktop,web,admin}/src` resolves against an `id=\"literal\"` declared in the same app's index.html or TS source; waivers live in `scripts/check-dom-id-references.allow.json` with required reason strings (invariant #38, full history in docs/drift-defenses.md)",
    script: "check-dom-id-references",
  },
  {
    name: "check-preset-imports",
    defends:
      'canonical preset identifiers exported from `@motebit/sdk` (APPROVAL_PRESET_CONFIGS, ApprovalPresetConfig, COLOR_PRESETS, RISK_LABELS, DEFAULT_GOVERNANCE_CONFIG, DEFAULT_VOICE_CONFIG, DEFAULT_APPEARANCE_CONFIG) are not locally redeclared in any `apps/*/src` file. Re-export trampolines (`export { X } from "@motebit/sdk"`) are allowed; `const`/`interface`/`type`/`enum` redeclarations are CI failures (invariant #40, added 2026-04-24 after an audit found `apps/mobile/src/mobile-app.ts` had redefined `APPROVAL_PRESET_CONFIGS` with `balanced: { denyAbove: 4 }` while the SDK\'s canonical value was `denyAbove: 3` — same motebit identity, divergent governance posture per surface. Extends the sibling-boundary rule to the developer-contract surface: if it ships from `@motebit/sdk` as public API, no app is allowed to shadow it).',
    script: "check-preset-imports",
  },
  {
    name: "check-chat-tag-stripping",
    defends:
      "every inline `.replace(...)` against an internal-tag / prompt-injection-marker pattern (`<thinking>`, `<memory>`, `<state/>`, `[EXTERNAL_DATA]`, `[MEMORY_DATA]`) in apps or services must be colocated with an import of `stripInternalTags` / `stripPartialActionTag` from `@motebit/ai-core`; inline regex copies are CI failures (invariant #41, full history in docs/drift-defenses.md)",
    script: "check-chat-tag-stripping",
  },
  {
    name: "check-drift-defenses-inventory",
    defends:
      "every hard CI gate registered in `scripts/check.ts` GATES has a corresponding row in the inventory table in `docs/drift-defenses.md`; matches at gate-level (one row per script file is enough) and accepts npm aliases (invariant #44, full history in docs/drift-defenses.md)",
    script: "check-drift-defenses-inventory",
  },
  {
    name: "check-doc-diagrams",
    defends:
      "every `<DiagramFigure cites={[...]}>` entry in apps/docs/content/docs/**/*.mdx resolves to a real file (and a real `## N.` section header for spec/* targets), every committed apps/docs/public/diagrams/*.svg carries populated `<title>` + `<desc>`, and no diagram SVG carries a raw `#hex` color literal (theme-bind enforcement so dark mode tracks). Extends the self-attesting-system doctrine to doc-site visuals — every arrow in a committed diagram cites code or spec by URL-shaped reference, and the gate proves the reference resolves (invariant #49, added 2026-04-26 alongside the four-diagram landing as the diagram-grade analog of #14's permissive-floor citation discipline).",
    script: "check-doc-diagrams",
  },
  {
    name: "check-doc-private-imports",
    defends:
      'any `from "@motebit/<X>"` import in apps/docs/content/docs/**/*.mdx where X is a workspace-private package (`"private": true` in packages/X/package.json) MUST sit inside an explicit `<ReferenceExample>` JSX wrapper. The wrapper component frames the snippet as reference-implementation internal code and links to source on GitHub. Sibling to the changeset config\'s `ignore` list that locks the version-doctrine sentinel (commit fa5fdfeb pinned 51 private packages to 0.0.0-private — only the eleven published packages make stability promises, and private packages have no API surface to claim). This gate is the docs-side enforcement of the same boundary: prevents a developer doc page from showing `import from "@motebit/market"` as if external developers could npm-install it (invariant #50, added 2026-04-26 after the docs.motebit.com audit found three pages — budget-settlement, semiring-routing, mcp-server-via-delegation — leaking 13 private-package imports into the public surface).',
    script: "check-doc-private-imports",
  },
  {
    name: "check-trust-score-display",
    defends:
      "every Agents-panel renderer (apps/desktop/src/ui/agents.ts, apps/web/src/ui/gated-panels.ts, apps/mobile/src/components/AgentsPanel.tsx) reads the `hardware_attestation` field projected onto AgentRecord/DiscoveredAgent AND surfaces the verifier name via `formatHardwarePlatform` from `@motebit/panels` (invariant #64, added 2026-04-29 alongside HA badge ship 3 — closes the doctrine breach documented in `ha_surface_badge_agents_panel_gap` project memory: routing factors HA via `HardwareAttestationSemiring` but the user couldn't see WHICH peer was hardware-attested or by what verifier; ship 1 added panel types + helpers, ship 2 lit up the data flow, ship 3 + this gate lock in the surface render so a fourth surface or a regression on the badge can't reopen the gap).",
    script: "check-trust-score-display",
  },
  {
    name: "check-sensitivity-routing",
    defends:
      'every runtime method that invokes `runTurn` or `runTurnStreaming` in `packages/runtime/src/motebit-runtime.ts` calls `this.assertSensitivityPermitsAiCall()` first (invariant #65, added 2026-04-30 closing the doctrine drift class audited the same day — CLAUDE.md asserts "Medical/financial/secret never reach external AI" but `provider-resolver.ts` had zero sensitivity references and the runtime hardcoded `session_sensitivity: "none"`. The gate throws `SovereignTierRequiredError` before any provider call when session is medical/financial/secret AND provider is not sovereign — fail-closed before any bytes leave the device. Sibling to `CONTEXT_SAFE_SENSITIVITY` in ai-core (filters memory injection); this one closes the request-side gap).',
    script: "check-sensitivity-routing",
  },
  {
    name: "check-sqlite-migration-runner",
    defends:
      "schema-version advancement (`PRAGMA user_version = N`) only happens through `runMigrations` / `runMigrationsAsync` in `@motebit/sqlite-migrations`, never inline at a call site (invariant #66, added 2026-04-30 closing the migration-ladder drift class — three SQLite surfaces (mobile expo-sqlite, desktop Tauri-IPC rusqlite, persistence better-sqlite3 / sql.js) had three independently-evolved ladders with three different version lines, three different error-swallow disciplines, and two of three had no transaction wrapping. The runner is the canonical source of truth; surfaces register `Migration` entries against per-surface registries and the runner advances the pragma. Three legitimate driver-internal pragma sites are allowlisted with reasons: the runner itself, the sql.js driver pragma() implementation, and the desktop async driver shim setUserVersion.",
    script: "check-sqlite-migration-runner",
  },
  {
    name: "check-retention-coverage",
    defends:
      "every runtime-side store with a `sensitivity` column or settlement obligation registers a `RetentionShape` in `RUNTIME_RETENTION_REGISTRY` (`packages/protocol/src/retention-policy.ts`), and every registered store has a matching at-rest schema in at least one runtime-side surface. Bidirectional drift check: stale-registry (registered store with no matching CREATE TABLE) and unregistered-table (CREATE TABLE with `sensitivity` column not in the registry) both fail (invariant #67, added 2026-04-30 closing the meta-version of the original CLAUDE.md gap — \"fail-closed privacy\" claimed retention enforcement existed; today the consolidation cycle's flush phase enforces, but a future schema adding `sensitivity TEXT` without registering would leak past the doctrinal ceiling because the cycle's flush phase doesn't see unregistered stores. Same enforcement pattern as `check-consolidation-primitives` (#34) and `check-suite-declared` (#10).",
    script: "check-retention-coverage",
  },
  {
    name: "check-relay-retention-coverage",
    defends:
      "every entry in the relay's `RETENTION_MANIFEST_CONTENT.stores[]` projection has a matching alias in `RELAY_STORE_TABLE_ALIASES` and a CREATE TABLE in `services/relay/src/`, and every alias has a matching manifest entry plus DDL. Sibling to #67 but scoped to relay-hosted operational ledgers (relay_execution_ledgers, relay_settlements, relay_credential_anchor_batches, relay_revocation_events, relay_disputes) rather than runtime-side stores (invariant #68, added 2026-05-01 with phase 4b-3 commit 5 — `RETENTION_MANIFEST_CONTENT.stores[]` graduated from empty to enumerating five operational ledgers under `append_only_horizon` once the federation co-witness handshake landed; bidirectional gate prevents the symmetric failure modes that #67 prevents on the runtime side: a manifest declaration of an enforcement that doesn't exist, or a future operational ledger that ships a CREATE TABLE without the corresponding manifest projection — operator's transparency claim \"every retention-obligated store is declared\" silently rotting either way).",
    script: "check-relay-retention-coverage",
  },
  {
    name: "check-skills-cross-surface",
    defends:
      "every shipping surface wires a `SkillRegistry` over its platform's storage adapter — web (`apps/web/src/web-app.ts` constructs `new SkillRegistry(...)` over `IdbSkillStorageAdapter`); desktop (`apps/desktop/src/ui/skills.ts` routes through `TauriIpcSkillsPanelAdapter` in production or `InRendererSkillsPanelAdapter` in dev-mode); mobile (`apps/mobile/src/adapters/expo-sqlite.ts` defines `ExpoSqliteSkillStorageAdapter`, ships ahead of the panel UI). Skills are permission-orthogonal procedural knowledge per `spec/skills-v1.md` §1 and belong on every surface; without this gate a surface could ship the panel UI but silently fail to wire the registry, rendering an empty list forever (invariant #73, added 2026-05-04 with the cross-surface skills landing — closes the gap that motivated `feedback_no_separate_pages` for the skills domain specifically: install + lifecycle has to work everywhere or it works nowhere). Tightens for mobile once the panel UI lands; the shipping-dormant adapter is the surface's commitment in the meantime.",
    script: "check-skills-cross-surface",
  },
  {
    name: "check-package-browser-entry",
    defends:
      'no browser-reachable workspace package\'s top-level `src/index.ts` re-exports from a sibling file that eagerly imports `node:*` at module top. Vite dev mode evaluates ES modules eagerly; vite serves browser-externalized `node:*` stubs that throw on property access — destructuring (`import { closeSync } from "node:fs"`) crashes the page at module-evaluation time, before any caller code runs. `"sideEffects": false` only helps production builds. The skills package broke this convention for one commit cycle (Commit 2 of the cross-surface skills arc, 2026-05-04) — `index.ts` re-exported `NodeFsSkillStorageAdapter` from `fs-adapter.ts`, web bundle picked it up via `import { SkillRegistry } from "@motebit/skills"`, the destructure of node:fs threw during bootstrap, and `app.bootstrap()` never ran (HUD chips mounted statically; canvas stayed empty because the renderer\'s animation loop never started). Hot-fix split the entry: bare `@motebit/skills` is browser-safe, `@motebit/skills/node-fs` carries the Node-only adapter. The convention was already established by `@motebit/core-identity`\'s `node.ts` sub-entry and `@motebit/ai-core`\'s explicit comment naming `loadConfig` as direct-file-path-only; skills was the exception. Source-walk reachability rooted at `apps/web/src/**/*.ts` and `apps/desktop/src/**/*.ts` — strips block + line comments before tracing imports so JSDoc examples don\'t count as real reachability. (Invariant #74, added 2026-05-04 alongside the skills hot-fix as the sibling-boundary follow-up.)',
    script: "check-package-browser-entry",
  },
  {
    name: "check-computer-use-dispatcher-parity",
    defends:
      "every `ComputerActionKind` declared in `packages/protocol/src/computer-use.ts` is handled by BOTH `ComputerPlatformDispatcher` producers — desktop Tauri Rust (`apps/desktop/src-tauri/src/computer_use.rs`) and cloud Playwright (`services/browser-sandbox/src/action-executor.ts`) — or carries an explicit ALLOWLIST entry naming the missing producer + a `deferred until X` reason. Two dispatchers implementing the same wire format is the v1 architecture per `spec/computer-use-v1.md` §8.1; the symmetry is load-bearing because a desktop-only kind silently breaking on cloud (or vice versa) would fragment the audit trail at the format boundary. The protocol type union catches missing handlers in TS at compile time but the Rust dispatcher is outside the TS type system, and the Playwright executor's `default: never` arm only fires at runtime — neither catches the inverse direction (one producer adding a kind the other forgot). Symmetric inverse arm: a kind handled by a producer but absent from the protocol fires as an orphan. (Invariant #78, added 2026-05-07 alongside the cloud-browser-sandbox second-producer landing.)",
    script: "check-computer-use-dispatcher-parity",
  },
  {
    name: "check-tool-guard-parity",
    defends:
      "the desktop Rust tool-guard's destructive-command vocabulary (`apps/desktop/src-tauri/src/tool_guard.rs` — `ALWAYS_DESTRUCTIVE` + the `is_destructive_command` pattern-guarded commands) mirrors the canonical `@motebit/tools` shell-exec source (`packages/tools/src/builtins/shell-exec.ts` — `ALWAYS_DESTRUCTIVE` + `DESTRUCTIVE_PATTERNS`) set-for-set, both directions, no allowlist. The desktop app is the strongest-root surface (the runtime-host coordinator) and runs `shell_exec_tool` on raw webview-supplied input; its TS policy gate is bypassable by a direct IPC call, so the Rust tool-guard is the last-line, defense-in-depth wipe guard — a hand-written Rust mirror of the TS source kept in sync only by a comment until now. Add a destructive command to the TS source and forget the Rust mirror and the most-privileged surface silently loses a catastrophic-wipe guard — the same asymmetric Rust↔TS drift `check-computer-use-dispatcher-parity` forbids for the other mirror. Destructive guards must be identical on every platform (a wipe is catastrophic anywhere), so this is strict set-equality with no allowlist. (Invariant #134, added 2026-06-28.)",
    script: "check-tool-guard-parity",
  },
  {
    name: "check-computer-dispatcher-modes",
    defends:
      'every site that registers the `computer` tool must stamp an explicit `embodimentMode` on the registered `ToolDefinition` (or join the `ALLOWLIST` with a `deferred until X` reason). The `computer` tool name is shared across physically distinct dispatchers — cloud-browser (apps/web → CloudBrowserDispatcher, isolated Chromium) is the `virtual_browser` embodiment per `motebit-computer.md` §"Embodiment modes"; OS-drive (apps/desktop → Tauri Rust bridge, real OS) is the `desktop_drive` embodiment. Without the stamp, the runtime\'s `projectSlabForTurn` falls through to `tool-policy.ts`\'s generic `tool_result` floor — sensitivity routing remains honest (`tier-bounded-by-tool` composes), but the embodiment-mode contract silently under-claims and the slab gets the wrong consent boundary, lifecycle defaults, and downstream affordances. The doctrine names this exact failure: "Mode mixed into kind. Don\'t rename `fetch` to `virtual_browser_fetch`. Kind is the fine-grained shape of the content; mode is the coarse-grained embodiment category." The fallback safe-floor in `tool-policy.ts` is intentionally name-keyed and surface-blind — it exists for unknown future callers (e.g. an MCP-imported `computer` tool from a federation peer), not as a dispenser for surfaces that should know their own embodiment. (Invariant added 2026-05-08 alongside the per-dispatcher mode stamping landing — v1.1 of the virtual_browser arc.)',
    script: "check-computer-dispatcher-modes",
  },
  {
    name: "check-doctrine-citations",
    defends:
      "every backtick-delimited path-shaped reference (≥1 `/`, ends in `.ts`/`.tsx`/`.md`/`.json`/`.toml`/`.js`/`.mdx`/`.yml`/`.yaml`) in `docs/doctrine/*.md` resolves to a real file, and every `check-X` reference resolves to a registered drift gate (either `scripts/check-X.ts` or a `check-X` script in root `package.json`). Fourth member of the doc-citation-validation family (`check-readme-bin-claims`, `check-docs-cli-claims`, `check-docs-slash-claims` are siblings), same enforcement shape applied to architectural doctrine. Why: the 2026-05-10 audit found three doctrine docs (settlement-rails, self-attesting-system, agility-as-role) citing paths that had moved during package extraction (`services/relay/src/__tests__/custody-boundary.test.ts` → `packages/settlement-rails/src/__tests__/`) or gate names that never existed (`check-floor-license`, `check-package-license`). Doctrine cites code as proof of structural claims; a stale citation is the doctrine lying about what's enforced. The gate makes doctrine-vs-code coherence self-healing. Allowlist accepts two legitimate classes (`PATH_ALLOWLIST`, `GATE_ALLOWLIST`): anticipated future artifacts (deferred specs/gates the doctrine names ahead of their landing) and historical references (past-tense narration of deleted files); URL paths (`/.well-known/…`) are excluded by regex shape (must not start with `/`). Adding a new entry is intentional: a typo or stale reference belongs in the doctrine fix, not the allowlist.",
    script: "check-doctrine-citations",
  },
  {
    name: "check-doctrine-cited-constants",
    defends:
      "a doctrine doc that cites a pinned render constant with a value must cite the value in the code source of truth (`packages/render-engine/src/creature.ts`). Docs narrate the creature's material as physics-derived, but a cited constant is only true if it matches what the body actually renders. Why: the 2026-07-25 verification pass found DROPLET.md citing `transmission 0.98` — with a whole 'the critical consequence of 0.98 transmission' narrative — while the shipped body renders `transmission: 0.94` (creature.ts, pinned by creature.test.ts's `toBeCloseTo(0.94, 5)`); drifted for months, and a maintenance PR nearly 'fixed' it BACKWARDS by trusting the doc table over the code. The rule this makes structural: docs are never ground truth; the code constant + its test is. The canonical value is READ FROM creature.ts at check time (never hardcoded in the gate), so the gate cannot itself drift. v1 pins `transmission` (the single-value constant that drifted, ~6 doctrine sites); `ior` is deliberately reviewer-caught, not gated — DROPLET cites it as a dual value in one cell ('1.45 (physical) / 1.22 (rendered)') and a fragile regex over the physical-vs-rendered split would silently miss drift (worse than none). Same doc↔code drift class as check-doctrine-citations, one level deeper: that gate validates that a cited symbol/path EXISTS; this validates that a cited numeric constant is CORRECT.",
    script: "check-doctrine-cited-constants",
  },
  {
    name: "check-doctrine-references",
    defends:
      "every backtick-delimited identifier-shaped reference in `docs/doctrine/*.md` (inline prose, not fenced code blocks) — PascalCase with ≥2 capital transitions (`BridgeSettlementRail`), SCREAMING_SNAKE with ≥1 underscore (`SOLANA_MAINNET_CAIP2`), or camelCase with ≥1 later uppercase (`synthesizeClosingFallback`), min length 4 — resolves to a token that appears in the source corpus (`packages/*`, `services/*`, `apps/*`, `scripts/`, `spec/*.md`, plus per-package `CLAUDE.md` files). Sibling of `check-doctrine-citations` one level deeper: that gate validates path-shaped and line-anchored citations; this gate validates symbol-shaped citations. Same drift class — doctrine prose names a code artifact the way the doctrine claims, which fails after a rename or removal. Why: the 2026-05-18 CAIP-2 canonicality catch and the FIN-2015-G001 prose-fossil catch the same arc produced both had the shape 'specific identifier survives local construction but fails verification against the canonical source.' Prior instances were caught by review; this gate makes the catch structural. Out of scope: compound forms (member access, generics, function calls), content equivalence (whether the named symbol still means what the doctrine claims), and identifiers inside fenced code blocks (illustrative snippets are not the prose-fossil surface). Resolution is source-grep — token-presence-as-substring is the right granularity since a renamed symbol's old name vanishes from source the commit it lands. Allowlist accepts four legitimate classes (anticipated future symbols, historical past-tense narration, illustrative teaching prose, external library APIs, naming-convention shorthand) with a reason per entry; adding entries is intentional, a typo or stale identifier belongs in the doctrine fix.",
    script: "check-doctrine-references",
  },
  {
    name: "check-agent-route-auth",
    defends:
      "every `/api/v1/agents/:id/*` route the relay registers is covered by the hoisted agent-route auth middleware (`registerAgentAuthMiddleware`, called in index.ts before ANY agent-subpath route file), never silently open. The 2026-07-07 listing-write vuln was exactly this class: `registerListingsRoutes` registered `POST /api/v1/agents/:id/listing` before the auth middleware, so Hono never wrapped it and an attacker could overwrite any agent's `pay_to_address` (the settlement destination) unauthenticated. The fix hoists the middleware first (ordering-independent coverage); this gate fails if any `registerX` whose file declares an agent route is called before `registerAgentAuthMiddleware`, or if the middleware call is missing. Deliberately-public / self-authenticating routes are the exported `PUBLIC_AGENT_ROUTES` set in `agents.ts` (reviewed, not accidental) — the ONLY exemption path. Adding an agent route: register it after the middleware (automatic if index.ts order is preserved) or, if genuinely public/self-auth, add a `PUBLIC_AGENT_ROUTES` entry with a reason.",
    script: "check-agent-route-auth",
  },
  {
    name: "check-creature-canon",
    defends:
      "the creature canon's consumption topology (docs/doctrine/creature-canon.md): CANONICAL_CAMERA / CANONICAL_PERFORMANCES exist in packages/render-engine/src/spec.ts (the ONLY home for the creature's camera and performance numbers — the doctrine doc deliberately restates no tunable value); every camera-owning render surface (ThreeJSAdapter, apps/mobile's creature-webview WebView scene) consumes CANONICAL_CAMERA instead of re-encoding camera literals — the hand-copied-scene drift class that already produced mobile rendering the same body under ACESFilmic@1.2 while every other surface had moved to Neutral@1.0; and the golden-frame matrix (apps/web/e2e/golden/golden-matrix.ts) covers every CanonicalCameraName and PerformanceName at least once, so a new pose or performance cannot land without visual-regression coverage. The golden harness itself (Playwright `golden` project, SwiftShader, linux-authoritative committed frames, CI e2e job) is the test-enforced sibling — too heavy for pnpm check; this gate is the cheap static half of the canon's two-layer proof contract (invariant #138, added 2026-07-07 with the creature-endgame arc).",
    script: "check-creature-canon",
  },
  {
    name: "check-audience-canonical",
    defends:
      'every `aud: "<literal>"`, `aud === "<literal>"`, `aud !== "<literal>"`, `createSyncToken("<literal>")`, and `createCallerToken("<literal>")` site in `packages/`, `services/`, `apps/` carries a literal that is a member of the closed `TokenAudience` registry in `@motebit/protocol/src/audience.ts` (the canonical membership lives in `ALL_TOKEN_AUDIENCES` — the sibling-alignment check keeps the gate mirror honest, so no count is restated here). Pre-registry, a signing-site typo (`aud: "task:sumbit"`) was a runtime 401 at the verifier — same fail-loud semantics, but the only signal was the wire round-trip; the doctrine in `services/relay/CLAUDE.md` Rule 5 listed six audiences while code used fifteen. Closure pattern, same as `SuiteId` (`check-suite-declared` + `check-suite-dispatch`): closed protocol-level registry + drift gate that asks role questions, not instance questions. Sibling-alignment check verifies `CANONICAL_AUDIENCES` mirrors `ALL_TOKEN_AUDIENCES`; a registry update without a gate update is itself a CI failure. Adding an audience: union entry + named constant + `ALL_TOKEN_AUDIENCES` + `CANONICAL_AUDIENCES` in this gate + doctrine update at `services/relay/CLAUDE.md` Rule 5.',
    script: "check-audience-canonical",
  },
  {
    name: "check-artifact-type-canonical",
    defends:
      'every `artifact_type: "<literal>"`, `artifactType: "<literal>"`, and equality-check site in `packages/`, `services/`, `apps/` carries a literal that is a member of the closed `ContentArtifactType` registry in `@motebit/protocol/src/artifact-type.ts` (12 types today, one per state-export endpoint in `services/relay/src/state-export.ts`). Pre-registry, `artifact_type` on `ContentArtifactManifest` was a free string and the manifest JSDoc carried three example values; a producer-site typo (`artifact_type: "audit_trail"`) was a verifier-side classification miss with no compile-time signal. Same closure pattern as `TokenAudience` (`check-audience-canonical`) and `SuiteId` (`check-suite-declared` + `check-suite-dispatch`). Sibling-alignment check verifies `CANONICAL_ARTIFACT_TYPES` mirrors `ALL_CONTENT_ARTIFACT_TYPES`; a registry update without a gate update is itself a CI failure. Adding a type: union entry + named constant + `ALL_CONTENT_ARTIFACT_TYPES` + `CANONICAL_ARTIFACT_TYPES` in this gate + doctrine update at `docs/doctrine/nist-alignment.md` §8.',
    script: "check-artifact-type-canonical",
  },
  {
    name: "check-state-export-signed",
    defends:
      'every `app.get(...)` registration in `services/relay/src/state-export.ts` MUST call `emitSignedExport(c, "<artifact-type>", body)` before returning so the response carries an outer relay-asserted `ContentArtifactManifest` in the `X-Motebit-Content-Manifest` HTTP header. Closes the doctrine §8 coherency gap (`docs/doctrine/nist-alignment.md`): pre-this-gate, 1 of 12 state-export endpoints was signed while the doctrine claimed "shipped." Sixth closed-registry / structural-lock gate in the state-export-signing series (after `check-suite-declared`, `check-suite-dispatch`, `check-tool-modes`, `check-audience-canonical`, `check-artifact-type-canonical`). The gate also performs a sibling-alignment check that the `emitSignedExport` helper symbol is declared in the file — a rename or extraction without updating the gate would break detection silently. Adding a state-export endpoint requires routing through the helper; new artifact types require a registry append in `packages/protocol/src/artifact-type.ts` (cross-locked by `check-artifact-type-canonical`).',
    script: "check-state-export-signed",
  },
  {
    name: "check-state-export-consumer-verifies",
    defends:
      'every source file in `apps/` or `packages/` that contains a state-export URL template (`/api/v1/{state|memory|audit|goals|plans|conversations|devices|gradient|sync|execution}/${...}`) MUST import from `@motebit/state-export-client` so the producer-signed `X-Motebit-Content-Manifest` header is verified against the response body. Seventh closed-registry / structural-lock gate, completing the producer-consumer-gate triple for the state-export-signing arc (producer #86 `check-state-export-signed`, registry #85 `check-artifact-type-canonical`, consumer this gate). Pre-this-gate, the producer signed but no consumer demanded the signature — invisible truth: a relay that silently stops signing breaks no shipping consumer, and the doctrine\'s "self-attesting" claim collapses into ceremony. The gate scans `apps/*` and `packages/*` source for the template-literal URL shape, excludes the producer (`services/relay/src/state-export.ts`) and the verifier package itself, allowlists declarative references (registry docs in `packages/protocol/src/artifact-type.ts`) and pending-wiring consumers (e.g. `packages/panels/src/sovereign/controller.ts` until its surface adapters wrap the verifier).',
    script: "check-state-export-consumer-verifies",
  },
  {
    name: "check-signed-artifact-verifiers",
    defends:
      'every exported `@motebit/protocol` type carrying a `*signature` field MUST be classified in the gate\'s REGISTRY as `verifier` (a dedicated portable verify* in @motebit/crypto / encryption / state-export-client), `within` (verified inside a named parent verifier), or `gap` (signed but no portable verifier yet — explicit, enumerated debt). Fails when a NEW signed type is added without classification, when a registry entry no longer has a signature field (stale), or when a named verifier is not an export. The self-attesting moat ("a claim is self-attesting only if a third party can verify it") as a structural invariant — generalized from the `GoalExecutionManifest` sign-without-verify gap (signed by replayGoal, spec §6 promised verification, no verifier shipped) found 2026-05-24. Surfaced 11 existing gaps (AgentSettlementAnchor×2, RelayMetadata, VoteRequest, ProposalResponse, 5 migration types, SolvencyProof) as a tracked backlog rather than invisible truth. Closing a gap = build its verifier + flip its classification. Doctrine: `docs/doctrine/self-attesting-system.md`.',
    script: "check-signed-artifact-verifiers",
  },
  {
    name: "check-signed-artifact-consumed-verified",
    defends:
      "the consumer-call complement to #107: every inbound signed `@motebit/protocol` artifact the relay CONSUMES must actually be VERIFIED, not merely schema-parsed. #107 proves a portable verifier exists; this proves it is called. Two rules mirroring #35 (`check-wire-schema-usage`, the schema-parse analog): Rule A — any artifact-verifier named in #107's exported REGISTRY (`verifier`/`within` kinds) that a `services/relay/src/*.ts` file imports from @motebit/crypto|encryption MUST be called in that file (re-exported names are excluded — imported to forward, not consume); Rule B — a required-usage manifest of audited inbound consumers (tasks/agents/federation-callbacks → verifyExecutionReceipt, migration → token+attestation+bundle+balance-waiver+sovereign-binding+relay-metadata, disputes → request+evidence+appeal, federation → witness sign+omission). Generalized from the require-but-not-verify incident (accept-migration schema-validated the CredentialBundle but never called verifyCredentialBundle, and bound the key to nothing — a stolen MigrationToken under a thief's key would have hijacked the victim's motebit_id; fixed 077e40c1). This is the #22→#35 relationship one layer up: schema-parse checks shape, signature-verify checks authenticity. Doctrine: `docs/doctrine/self-attesting-system.md`.",
    script: "check-signed-artifact-consumed-verified",
  },
  {
    name: "check-transparency-onchain-anchored",
    defends:
      'every relay startup file (`services/relay/src/index.ts`) that constructs a `SolanaMemoSubmitter` MUST also call `anchorTransparencyDeclaration` so the operator-transparency declaration\'s hash is committed onchain via the Memo program. Closes the trust-on-first-use (TOFU) "savant gap" on `/.well-known/motebit-transparency.json`: without an onchain anchor, the first fetch trusts HTTPS + DNS + CAs — a DNS hijack or malicious ISP can substitute a different declaration whose self-signature verifies (against the attacker\'s key). With the anchor, a verifier with the relay\'s pinned anchor address (`@motebit/state-export-client::lookupTransparencyAnchor`) cross-checks the declaration hash against a Solana memo at that address — a second channel the network provider cannot tamper with. The gate is narrow on purpose (the relay startup file is the unique trust-anchor surface); Solana submitters constructed elsewhere (tests, scripts) are not forced to anchor. Doctrine: `docs/doctrine/operator-transparency.md` § Stage 2 onchain anchor (lifted forward 2026-05-11, decoupled from the multi-operator wire-format spec); `docs/doctrine/nist-alignment.md` §8 "savant gap closure".',
    script: "check-transparency-onchain-anchored",
  },
  {
    name: "check-transparency-processors-canonical",
    defends:
      'every external hostname the relay/proxy actually contacts at runtime (collected by source-walking `services/{proxy,relay}/src/` for `"https://X/..."` literals, minus motebit-owned hosts) MUST be (a) mapped to a processor name in this gate\'s `HOSTNAME_TO_PROCESSOR` registry, and (b) the processor name MUST appear in `DECLARATION_CONTENT.third_party_processors` in `services/relay/src/transparency.ts` (which backs both `services/relay/PRIVACY.md` and the signed `/.well-known/motebit-transparency.json`). Stale gate-map entries (host in registry but no longer in code) also fire. Closes the services/relay/CLAUDE.md Rule 10 enforcement gap: pre-this-gate, Rule 10 was code-review-only, and the OpenAI + Google proxy routing landed without the declaration moving — drift caught externally by a third-party audit on 2026-05-13, not by any motebit gate. Same closed-registry / structural-lock shape as `check-suite-declared` (#10), `check-audience-canonical` (#83), `check-artifact-type-canonical` (#85), `check-state-export-signed` (#86). Closes the third drift class in the operator-transparency family (alongside #75 transparency-onchain-anchored). Adding a new external host: code adds `fetch(...)`; gate `HOSTNAME_TO_PROCESSOR` adds the mapping; `transparency.ts` adds the processor entry; regenerate `PRIVACY.md` from `renderMarkdown()`. Failure to do any one step breaks the gate.',
    script: "check-transparency-processors-canonical",
  },
  {
    name: "check-publishable-package-metadata",
    defends:
      'every publishable `package.json` (any direct subdirectory of `packages/`, `apps/`, `services/` where `private !== true` AND `version !== "0.0.0-private"`) MUST carry the canonical metadata block sigstore provenance + the npm registry require: `repository.type === "git"`, `repository.url === "https://github.com/motebit/motebit"`, `repository.directory` present AND matching the package\'s path relative to repo root, and a `license` field. Closes the `state-export-client@0.2.0` (2026-05-13) recurrence class: the package shipped under a `minor` Changeset bump without a `repository` block; sigstore provenance refused to attest the publish (`could not resolve provenance metadata`); the release failed mid-pipeline; the fix was applied by hand to one file. Pre-this-gate, the metadata block was a copy-paste convention living in 6+ shipping package.json files with no structural enforcement. Same closed-registry / structural-lock shape as `check-suite-declared` (#10), `check-audience-canonical` (#83), `check-artifact-type-canonical` (#85), `check-state-export-signed` (#86), `check-transparency-processors-canonical` (#92): the gate asks role questions (does this publishable package have the metadata sigstore needs?), not instance questions, and the publishable set is filesystem-derived so new publishable packages pick up enforcement automatically. SPDX validity is a sibling concern (`check-license-doc-sync`); this gate only enforces field presence + the canonical repository pin. Four grouped failure modes: `missing_repository`, `malformed_repository` (wrong type/url or missing directory), `directory_mismatch` (directory value does not match path), `missing_license`. Doctrine: `docs/doctrine/promoting-private-to-public.md`, `docs/doctrine/release-versioning.md`.',
    script: "check-publishable-package-metadata",
  },
  {
    name: "check-slab-chrome-coverage",
    defends:
      'the slab chrome\'s render is `f(controlState × embodimentMode)` (`docs/doctrine/chrome-as-state-render.md` § "The principle"); every surface that mounts a slab dispatcher MUST dispatch against the full matrix shape. Closed-registry / structural-lock pattern (same shape as #144 `check-universal-slash-coverage`, #10 `check-suite-declared`, #83 `check-audience-canonical`, #85 `check-artifact-type-canonical`, #92 `check-transparency-processors-canonical`, #93 `check-publishable-package-metadata`). `SLAB_SURFACES` is the closed inventory of dispatcher-bearing surfaces (web shipped 2026-05-12, mobile + spatial shipped 2026-05-13); `CONTROL_STATES` is the closed `ControlState` union; `DEFERRED_EMBODIMENT_MODES` is the closed list of columns named in the matrix but deferred to PR N. The gate asserts (1) each surface\'s dispatcher file + entry-point exists, (2) every control state appears as a backtick/quote-quoted literal in the dispatcher\'s source (handling, not just declaration — JSDoc-named cells count, matching the doctrine\'s "named in the matrix" contract), (3) every deferred embodiment is referenced. Lifts the doctrine from one-instance-deep (web alone) to generalizable pattern: a future slab surface (desktop, spatial AR-glasses) added to SLAB_SURFACES forces the gate to demand every cell be named in the new dispatcher\'s source. Adversarial probe: rewriting every `paused` literal in `apps/mobile/src/slab-chrome.ts` to `PAUSED_REMOVED` (the structural-erasure drift, where both code and JSDoc forget about the cell) makes the gate flag `control state "paused" not handled in apps/mobile/src/slab-chrome.ts` and exit non-zero; restoring returns the clean `3 surface(s) × 4 control state(s) + 5 deferred embodiment(s)` line. Doctrine: `docs/doctrine/chrome-as-state-render.md` § "Spatial-as-endgame validation" + § "PR 3 scope (spatial)."',
    script: "check-slab-chrome-coverage",
  },
  {
    name: "check-event-type-canonical",
    defends:
      "the three-way structural lock for the `EventType` closed registry: the `EventType` enum (`packages/protocol/src/index.ts`) × `ALL_EVENT_TYPES` (`packages/protocol/src/event-type.ts`) × the gate's own `EVENT_TYPES_REFERENCE` mirror MUST agree exactly on the 59-entry vocabulary. Plus wire-format compliance: every value MUST be snake_case identifier-shaped so JSON serializers round-trip identically across implementations. `EventType` is the event-log substrate's discriminator — every `EventLogEntry` carries an `event_type` field consumed by sync peers, federation participants, audit verifiers, and consolidation cycles. Sixth registered registry per `docs/doctrine/registry-pattern-canonical.md` — the meta-gate's first template-growth proof (`REGISTERED_REGISTRIES` was 5 → 6 in the same arc as this gate's landing, validating the doctrine's claim that adding a sixth registry is mechanical, not new design). The gate does NOT include a per-consumer literal scan because `EventType` is consumed predominantly via `EventType.X` enum-member access (TS catches typos at compile time) and the `event_type` field name is overloaded (e.g. `packages/policy/src/audit.ts` uses it for the audit-chain's separate discriminator) — a broad textual scan would generate false positives. The value-add over TS enforcement is the three-way sibling lock + wire-format compliance: a registry rotation that adds an enum entry without updating `ALL_EVENT_TYPES` would pass `tsc` but break the iteration-array contract every consumer downstream relies on. Same closed-registry / structural-lock shape as `check-suite-declared` (#10), `check-audience-canonical` (#83), `check-artifact-type-canonical` (#85), `check-routing-decision-coverage` (#95), `check-panel-registry-coverage` (#96), `check-sensitivity-canonical` (#97).",
    script: "check-event-type-canonical",
  },
  {
    name: "check-settlement-mode-canonical",
    defends:
      "the three-way structural lock for the `SettlementMode` closed registry: the `SettlementMode` union (`packages/protocol/src/settlement-mode.ts`) × `ALL_SETTLEMENT_MODES` (same file) × the gate's own `SETTLEMENT_MODES_REFERENCE` mirror MUST agree exactly on the 2-entry vocabulary (`relay` for relay-mediated virtual-account settlement, `p2p` for direct onchain settlement). Plus wire-format compliance: every value MUST be lowercase identifier-shaped so JSON serializers round-trip identically across implementations. `SettlementMode` discriminates how money moves for an agent task — relays route on it (`SettlementEligibility.mode`), discovery declares it (`AgentDiscovery.settlement_modes[]`), peer negotiation depends on agreement. Seventh registered registry per `docs/doctrine/registry-pattern-canonical.md` — the second template-growth proof after `EventType` shipped 2026-05-14 (`REGISTERED_REGISTRIES` was 6 → 7 in the same arc as this gate's landing, further validating the doctrine's claim that adding a registry is mechanical at this point). The value-add over TS enforcement is the three-way sibling lock + wire-format compliance: a registry rotation that adds a union arm without updating `ALL_SETTLEMENT_MODES` would pass `tsc` but break the iteration-array contract every consumer downstream relies on. Same closed-registry / structural-lock shape as `check-suite-declared` (#10), `check-audience-canonical` (#83), `check-artifact-type-canonical` (#85), `check-routing-decision-coverage` (#95), `check-panel-registry-coverage` (#96), `check-sensitivity-canonical` (#97), `check-event-type-canonical` (#99).",
    script: "check-settlement-mode-canonical",
  },
  {
    name: "check-eval-kind-canonical",
    defends:
      "the FOUR-way structural lock for the `EvalKind` closed registry (the eleventh registered registry; `docs/doctrine/evals-as-attestations.md`, promoted 2026-07-08 with the Auditor archetype as consumer #1): the `EvalKind` union (`packages/protocol/src/eval-attestation.ts`) × `ALL_EVAL_KINDS` (same file) × `EVAL_KINDS_MIRROR` (`packages/crypto/src/eval-attestation.ts` — crypto keeps zero runtime monorepo deps, so verifyEvalAttestation's fail-closed unknown_eval_kind intake mirrors the registry the way SuiteId values mirror into the dispatch table) × the gate's own `EVAL_KINDS_REFERENCE` MUST agree exactly. PLUS the load-bearing emit-site scan (non-vacuous even at one member): every `eval_kind:` literal in packages/ + services/ production source must be a registry member, so a producer typo fails in CI rather than stranding attestations at a verifier three hops away (__tests__ excluded — negative fixtures legitimately mint non-members). Plus snake_case wire-format compliance. `eval_kind` is the measurement-family discriminator a consumer dispatches on to interpret an EvalAttestation's results[]; unknown kinds fail closed at wire intake. Same closed-registry / structural-lock shape as `check-suite-declared` (#10), `check-settlement-mode-canonical` (#100), `check-memory-source-canonical` (#122).",
    script: "check-eval-kind-canonical",
  },
  {
    name: "check-archetype-slate",
    defends:
      "the three-way structural parity of the archetype slate (docs/doctrine/agent-archetypes.md): scripts/deploy-archetype-slate.ts `SLATE` (what deploys) × scripts/archetype-conformance.ts `ARCHETYPES` (what the daily paid probe checks) × the slate table in apps/docs/content/docs/developer/agent-archetypes.mdx (what the gallery claims) MUST agree on (service, capability, display-name). Drift class: a service added to the deploy ceremony but not the probe is a showcase the conformance run silently stops proving — 'they work' degrades to marketing; a gallery row with no deployed backing is a documented lie; a display-name mismatch breaks the claim-framed Discover rendering; and (fourth check) the declared capability must actually be advertised by services/<name>/src/index.ts — the three declarations agreeing with EACH OTHER is not enough (all three agreed on 'summarize' while the service advertised 'summarize_search', silently un-discovering the deployed slate). Same textual-extraction parity shape as check-computer-use-dispatcher-parity and check-tool-guard-parity. NOT a closed protocol registry (an archetype is curated recipe + self-asserted claim, deliberately never an enum — agent-archetypes.md §2), so no eight-artifact treatment; the three named surfaces are the whole vocabulary.",
    script: "check-archetype-slate",
  },
  {
    name: "check-home-seed-basis",
    defends:
      "the slab home register's derived capability-seed cannot lie (docs/doctrine/motebit-computer.md §home — 'derive the seed; never author it … the N=0 surface cannot lie about what the motebit can do'). Four seams: (1) HOME_CONFIG_KEYS closed-registry lock between apps/web/src/ui/slab-home-model.ts and the gate reference (per-surface UI config vocabulary — deliberately NOT the eight-artifact protocol treatment); (2) live-accessor coupling — buildHomeSeedInputs (apps/web/src/web-app.ts) must answer mind from runtime.isAIReady, relay from the live syncStatus comparison, computer from computerRegistration presence (the check-money-authority textual-anchor style; a key answered by a constant or hand-authored bit is the claimed-vs-enforced hazard); (3) a `recede: <key>` test per key — wired ⇒ its setup affordance is structurally absent (without it a setup chip can rot into a nag or a launchpad into a lie); (4) single-producer scan — deriveHomeSeed is the only HomeTile producer (no `basis:` literals elsewhere in apps/web/src; tests excluded). Drift class: the resting face is the product's first impression and the metabolic principle rendered as UI — a seed that drifts from live state is a brochure wearing a mirror's costume, the exact browser-chrome-costume failure the home-register arc replaced.",
    script: "check-home-seed-basis",
  },
  {
    name: "check-memory-source-canonical",
    defends:
      "the three-way structural lock for the `MemorySource` closed registry — the `MemorySource` union (`packages/protocol/src/memory-source.ts`) × `ALL_MEMORY_SOURCES` (same file) × the gate's own `MEMORY_SOURCES_REFERENCE` mirror MUST agree exactly on the 5-entry provenance vocabulary (`user_stated`, `agent_inferred`, `tool_derived`, `peer_agent`, `consolidation_derived`) — PLUS the two LOAD-BEARING authorship scans (the `check-suite-dispatch` sense, not vacuous registry self-consistency): (a) no `<memory>` tag pattern in `packages/ai-core/src` may carry a `source` attribute — the model can never author its own provenance (the self-escalation channel: an injected turn classifying absorbed web content as user-stated); (b) the MCP server's memory write path may pass ONLY the literal `peer_agent` source and never a caller-derived one — a remote agent can never self-declare a trusted provenance tier. `MemorySource` is the provenance discriminator on every `MemoryFormedPayload` and the input to the `[from:X]` render markers (`MEMORY_SOURCE_MARKERS`, compile-locked via `Record<MemorySource, string>`); it is what makes a web-page-derived memory distinguishable from durable user intent — the persistent-prompt-injection and hallucinated-authority channel the provenance arc closes. Tenth registered registry per `docs/doctrine/registry-pattern-canonical.md`. Wire-format compliance: snake_case identifiers, same convention as `EventType`. Same closed-registry / structural-lock shape as `check-suite-declared` (#10), `check-audience-canonical` (#83), `check-artifact-type-canonical` (#85), `check-sensitivity-canonical` (#97), `check-event-type-canonical` (#99), `check-settlement-mode-canonical` (#100), `check-agent-revocation-reason-canonical`. Doctrine: `docs/doctrine/memory-provenance.md`.",
    script: "check-memory-source-canonical",
  },
  {
    name: "check-identity-authority-writers",
    defends:
      "every door that writes identity authority names the principal that authorizes it. The closed set is the INSERT/UPDATE sites into `agent_registry`, `devices`, `relay_key_successions` and `relay_revoked_credentials` — the rows that decide who an identity IS and whether it may act — and each registered entry states WHO may cause the write and what IN THE REQUEST proves they are that. Generalized from `services/relay/CLAUDE.md` rule 21, which asked the same question of `agent_registry.public_key` writers in prose and therefore could not notice a tenth writer appearing. Drift class, named by three weaknesses closed in one week, all the same shape — authority asserted over a target the request never proves a relationship to: #701 (a key succession recorded under another identity — the route never compared the caller to the identity in the path), #713 (a federation peer re-keying or de-listing any identity — a valid peer signature read as entitlement to speak about the `motebit_id` the event named, when peering is two unauthenticated calls), #719 (any agent revoking any credential — the caller compared to a path segment the caller chooses, never to the credential). None was a logic error inside a function; each was a door cut beside the doors that already had the rule, without the rule. The gate does not and cannot prove a site's authorization is correct — it forces the question to be answered in writing at the moment the door is cut, which is the step all three skipped. An `UPDATE agent_registry` counts only when its SET clause touches an authority column, so a heartbeat refresh is not a finding. Doctrine: `docs/doctrine/memory-never-confers-authority.md` (only signed artifacts authorize) and `docs/doctrine/identity-binding-verification.md`.",
    script: "check-identity-authority-writers",
  },
  {
    name: "check-money-authority",
    defends:
      "the standing-authority invariant — MEMORY NEVER CONFERS AUTHORITY (`docs/doctrine/memory-never-confers-authority.md`). Three ordered assertions: (1) `packages/policy/src/policy-gate.ts` contains the R4 standing-authority block (`profile.risk >= RiskLevel.R4_MONEY && !needsApproval && ctx.verifiedGrant == null` → re-raise approval) AFTER the caller-trust-level switch — ordering is load-bearing because the invariant must subordinate the Trusted bypass and every other approval-lowering adjustment; a refactor that reorders them silently re-opens 'Trusted caller auto-executes money'; (2) the `delegate_to_agent` registration carries an explicit `riskHint` referencing `RiskLevel.R4_MONEY` — without one the risk-model name/description patterns classify the money-capable delegation tool R0_READ (the exact hole the 2026-06-10 memory-architecture audit found: a tool that settles real money over the P2P rail auto-executed as read-class); (3) `verifiedGrant` has a SINGLE audited producer — no file outside `packages/runtime/src/grant-verifier.ts` (and tests) may construct a `verifiedGrant` object value; pass-through threading is permitted, minting is an unverified authority claim. Together: an R4_MONEY tool call auto-executes only on a cryptographically verified standing-delegation grant (verifyStandingDelegation + verifyTokenAgainstGrant + revocation feed), never on recalled memory, trust level, preset, or model output. Same ordered-marker-scan shape as `check-affordance-routing` (#15).",
    script: "check-money-authority",
  },
  {
    name: "check-ceiling-from-grant",
    defends:
      "the ceiling-provenance invariant \u2014 THE ENFORCER'S CEILING COMES ONLY FROM A VERIFIED GRANT (spec/standing-delegation-v1.md \u00a73.3 rule 2; the produced-not-authored discipline applied to money; sibling of check-money-authority, which locks WHO may mint authority \u2014 this locks WHERE the HOW-MUCH comes from). Three assertions: (1) the sanctioned producer exists \u2014 packages/policy/src/grant-blast-radius.ts exports spendCeilingFromGrant (the only wire\u2192enforcer ceiling mapping) and evaluateBlastRadius; (2) the sanctioned composition uses it \u2014 packages/runtime/src/money-meter.ts (the R4 AND-composition: gate-allow \u2227 meter-allow) derives its ceiling via spendCeilingFromGrant(, so every metered autonomous spend enforces the DELEGATOR'S signed spend_ceiling, never runtime config; (3) no unsanctioned enforcement call sites \u2014 outside the enforcer module, the persistent SqliteGrantSpendStore, the meter, and tests, no production file may call evaluateBlastRadius( or .tryConsume( \u2014 an ad-hoc call site is exactly where a config-sourced or hand-built ceiling would slip in; (4) the RAIL seam is bound only through wrapP2pPaymentWithMeter \u2014 late-bound money tools (ToolDefinition.moneyBinding: 'late', e.g. delegate_to_agent whose spend materializes at quote time) are admitted by the loop on grant+meter PRESENCE, so the runtime must never hand the raw SovereignWalletRail payment builder to the delegation manager: the wrapper meters the delegator's TOTAL outflow (net + every fee leg) and refuses the broadcast on deny. A new reviewed composition extends ALLOWED_CALLERS in the gate with justification.",
    script: "check-ceiling-from-grant",
  },
  {
    name: "check-local-tool-gated",
    defends:
      "the surface-authority keystone — a local frontend is NOT an exception to the policy gate (`docs/doctrine/surface-authority-model.md` § 'The keystone invariant'). `MotebitRuntime.invokeLocalTool` (the explicit user-affordance entry point web/desktop tap to run filesystem/shell tools) once called `this.toolRegistry.execute(name, args)` directly with no policy check — the first symptom of the two-authorities drift the keystone forbids (finding h, surfaced by the 2026-06-10 audit; the call already signed a ToolInvocationReceipt AFTER execution, auditing a side-effect the gate never sanctioned). Scoped to the invokeLocalTool method body, the gate asserts: (1) `this.policy.validate(` runs BEFORE `this.toolRegistry.execute(` (the side-effect never fires ahead of the decision); (2) the decision is honored — a hard-deny guard (`!decision.allowed`, blocks regardless of origin) and an approval guard (`decision.requiresApproval`) sit between validate and execute; (3) the money invariant holds — the approval guard references `RiskLevel.R4_MONEY` (R4 never satisfiable by a bare tap, only a verified standing grant clears it) and the tap-satisfies-approval rule keys on `\"user-tap\"` + `classifyTool(` (a genuine deterministic affordance IS the human approval for R0–R3, per `docs/doctrine/surface-determinism.md`). Same ordered-marker-scan shape as `check-money-authority` (#123) and `check-affordance-routing` (#15).",
    script: "check-local-tool-gated",
  },
  {
    name: "check-runtime-host-election",
    defends:
      "the surface-authority keystone at the PROCESS level — one sovereign runtime per machine (`docs/doctrine/daemon-desktop-unification.md`). Two node processes that each `new MotebitRuntime(...)` against the same `~/.motebit` share one identity key + one SQLite file and become two uncoordinated policy/signing/receipt authorities (finding-h as a process race; the four-uncoordinated-runtimes ground truth the arc was commissioned to end). The election (`electRuntimeHost` + surface wrappers `electCliRuntimeHost`/`electDesktopRuntimeHost`) makes the first process the coordinator and every other an attached frontend, so authority is single by construction. The gate scopes to the shared-machine node hosts (`apps/cli/src` + `apps/desktop/src`; per-device web/mobile/spatial and the deployed molecule-runner are out of scope by construction — own device, own storage, no shared socket) and is a closed registry of construction sites, sibling-aligned both directions: every `new MotebitRuntime(` file must be registered (unregistered ⇒ a new entry point skipped the election — the 'no silent new authority' lock), no stale entries, and each `elected` site's named `electionVia` file must reference an election symbol (construction and election deliberately need not co-locate — the REPL constructs in runtime-factory.ts but elects in index.ts; deleting the election call fails here). `delegate.ts` (one-shot `motebit delegate --plan`) is elected coordinator-role for its lifetime — a transient runtime is still a full signing/receipt authority while it lives, so it binds via electCoordinatorRole before the shared DB opens and releases on completion, or refuses honestly when a coordinator is live (closed 2026-06-12; was the 'one-shot subcommands attach' residual registered exempt at gate-landing). Increment 5 of the daemon-desktop unification arc; the gate the doctrine reserved. Invariant #126, added 2026-06-12",
    script: "check-runtime-host-election",
  },
  {
    name: "check-merkle-tree-hash-canonical",
    defends:
      "the `MerkleTreeVersion` closed registry (`packages/protocol/src/merkle-tree-hash.ts`) — the RFC 6962 §2.1 leaf/node domain-separation agility axis (`absent ⇒ merkle-sha256-plain-v1`; `merkle-sha256-rfc6962-v2` applies the `0x00` leaf / `0x01` node tags). Eighth registered registry per `docs/doctrine/registry-pattern-canonical.md`, but UNLIKE the pure three-way-lock registry gates its primary assertion is LOAD-BEARING in the `check-suite-dispatch` sense (`docs/doctrine/merkle-tree-hash-versioning.md` §6 assertion 1, NOT vacuous registry self-consistency): (1) the domain-tag bytes (`new Uint8Array([0x00])` / `[0x01]`) live ONLY in the two allowlisted Merkle primitives (`packages/crypto/src/merkle.ts`, `packages/encryption/src/merkle.ts`) — anywhere else is a hand-rolled Merkle combine/leaf that bypassed the version dispatch, waivable inline with a reason; (2) every registered leaf builder (`computeAgentSettlementLeaf`, `computeCredentialLeaf`, `identityLogLeaf`, the consolidation-anchor leaf) routes its leaf hash through `canonicalLeaf`/`hashLeaf`, or sits on the documented EXCLUSIONS list (the federation-settlement leaf, deferred to PR3+); (3) every member of `ALL_MERKLE_TREE_VERSIONS` has a string-literal dispatch arm in BOTH primitives, so a registry append without a primitive arm — the deploy-verifier-first footgun — fails here, not at a verifier on the wire; (4) a DORMANT Option-A spec-claim arm: a spec MAY declare `tree_hash_version:` + `tree_hash_producer:` and the gate then asserts the named producer emits that version (no spec declares it in PR1 — the first v2 producer ships in PR2). The wire field `tree_hash_version?` rides on `AgentSettlementAnchorProof`, `CredentialAnchorProof`, and `ConsolidationAnchor` (Apache-2.0 `@motebit/protocol`), mirrored in `@motebit/wire-schemas` zod + `spec/schemas/*.json`; verifiers resolve absent ⇒ v1 and REJECT an unknown value fail-closed (`resolveTreeHashVersion`) — never silent-downgrade. Same closed-registry structural-lock shape as `check-suite-declared` (#10), `check-audience-canonical` (#83), `check-settlement-mode-canonical` (#100), but with the `check-suite-dispatch`-shaped no-inline-domain-tag teeth on top. Doctrine: `docs/doctrine/merkle-tree-hash-versioning.md`.",
    script: "check-merkle-tree-hash-canonical",
  },
  {
    name: "check-agent-revocation-reason-canonical",
    defends:
      "the three-way structural lock for the `AgentRevocationReason` closed registry: the `AgentRevocationReason` union (`packages/protocol/src/agent-revocation.ts`) × `ALL_AGENT_REVOCATION_REASONS` (same file) × the gate's own `AGENT_REVOCATION_REASONS_REFERENCE` mirror MUST agree exactly on the 7-entry vocabulary (`operator_test_cleanup`, `spam`, `abuse`, `malware`, `policy_violation`, `dmca`, `reinstated`). Plus wire-format compliance: every value MUST be snake_case identifier-shaped so JSON serializers round-trip identically across implementations. `AgentRevocationReason` is the categorized reason on every signed `AgentRevocationRecord` — the relay's operator-hygiene de-list power made sovereign-verifiable (`docs/doctrine/agents-as-first-person-trust-graph.md`): each revocation/reinstatement is a signed, reasoned, publicly-fetchable record against the pinned relay key, so the reason vocabulary is interop law that third-party feed verifiers must agree on; cross-implementation drift surfaces as an un-parseable reason on a verified moderation record. Ninth registered registry per `docs/doctrine/registry-pattern-canonical.md`. The value-add over TS enforcement is the three-way sibling lock + wire-format compliance: a registry rotation that adds a union arm without updating `ALL_AGENT_REVOCATION_REASONS` would pass `tsc` but break the iteration-array contract the relay's reason validation and feed consumers rely on. Same closed-registry / structural-lock shape as `check-suite-declared` (#10), `check-audience-canonical` (#83), `check-artifact-type-canonical` (#85), `check-routing-decision-coverage` (#95), `check-panel-registry-coverage` (#96), `check-sensitivity-canonical` (#97), `check-event-type-canonical` (#99), `check-settlement-mode-canonical` (#100).",
    script: "check-agent-revocation-reason-canonical",
  },
  {
    name: "check-sigil-renderer-parity",
    defends:
      "the agent-sigil Ring-3 renderer stays byte-identical across the two DOM surfaces that duplicate it — `apps/web/src/identity-sigil-svg.ts` and `apps/desktop/src/ui/agent-sigil.ts` (code region from `export interface SigilSvgOptions` to EOF; only the surface-naming header may differ). The mark is rendered per-surface, never from shared `@motebit/sdk` (params-not-pixels: the SDK emits sigil PARAMS via `deriveAgentSigil`, surfaces emit pixels). Web + desktop are both DOM/Chromium so their renderers are the same SVG-string form, kept as two physical copies; this gate forecloses the textbook synchronization-invariant failure (canonical render drifts, sibling diverges, the SAME agent shows a DIFFERENT mark on web vs desktop → recognition breaks, the whole point of a key-derived face). Mobile (react-native-svg) + spatial (3D) are genuinely different media, NOT siblings. If a third DOM consumer appears, promote a shared DOM-render module and delete this gate. Doctrine: `docs/doctrine/agents-as-first-person-trust-graph.md` §4; root principle `Capability rings` (Ring 3 per-surface render) + the sibling-boundary rule.",
    script: "check-sigil-renderer-parity",
  },
  {
    name: "check-goal-artifact-signing",
    defends:
      'every registered per-surface goal-runner (`apps/web/src/goals-runner.ts`, `apps/desktop/src/goal-scheduler.ts`, `apps/mobile/src/goal-scheduler.ts`) MUST call `runtime.signGoalArtifact(content, { goalId, runId })` so goal-fire artifacts ship as signed `ContentArtifactManifest` per `docs/doctrine/goal-results.md` §"The three categories" and the `receipts-unified.md` commitment that artifacts crossing cryptographic-provenance boundaries carry a manifest. Without this gate, a refactor that drops the call from one surface (or a new surface that adds a goal-fire loop without signing) regresses silently — TypeScript treats `signGoalArtifact` as optional from the runtime\'s perspective. The closed inventory `REGISTERED_GOAL_RUNNERS` lists the canonical fire-loop site per surface; ALLOWLIST documents surfaces that intentionally defer (empty at land — every registered surface signs). The Phase-3 close that wired signing across all three flat surfaces shipped 2026-05-14 (commits 2428248a → 347b8461 → 8b547f3f → 714d7e38); this gate locks the cross-surface invariant the arc established. Same load-bearing shape as `check-drop-handlers` (#77): inventory of registered surfaces × required runtime-API call per surface. Doctrine: `docs/doctrine/goal-results.md`.',
    script: "check-goal-artifact-signing",
  },
  {
    name: "check-closed-registry-canonical",
    defends:
      'the meta-invariant over the family of closed-registry-coverage gates: every entry in `REGISTERED_REGISTRIES` (the closed inventory of interop-law typed vocabularies — `SuiteId`, `TokenAudience`, `ContentArtifactType`, `TaskShape`, `SensitivityLevel`, `EventType`, `SettlementMode`) MUST carry the canonical eight-artifact set: closed-type + frozen-iteration-array (`ALL_X`) + type-guard (`isX`) + test-file exercising both + per-registry coverage gate + gate registration in `scripts/check.ts` + perturbation probe in `scripts/check-gates-effective.ts` + inventory entry in `docs/drift-defenses.md`. Plus one soft check (doctrine-citation: at least one doctrine memo or package CLAUDE.md references the registry by name; warns but does not fail since the inverse direction is already enforced by `check-doctrine-citations`). The meta-gate watches the *family*, not any individual registry — per-registry gates carry domain-specific consumer-coverage enforcement (literal-typo scans, consumer-shape verification, per-(consumer × decision-kind) matrices); this gate locks the structural perimeter that those gates rest on. Two layers of lock: per-registry gates lock the registry; this gate locks the gates. Adding a registry to `REGISTERED_REGISTRIES` is intentional protocol-level work — every entry must satisfy the criteria in `docs/doctrine/registry-pattern-canonical.md` §"When to add a registry" (interop law, multi-consumer, wire-format presence, real drift incident). Same closed-registry / structural-lock shape as the gates it watches, applied one level up. The lattice\'s unit cell, formalized as a CI invariant. Doctrine: `docs/doctrine/registry-pattern-canonical.md`.',
    script: "check-closed-registry-canonical",
  },
  {
    name: "check-sensitivity-canonical",
    defends:
      "the four-way structural lock for the `SensitivityLevel` closed registry (enum in `packages/protocol/src/index.ts` × `ALL_SENSITIVITY_LEVELS` × `SENSITIVITY_RANK` in `packages/protocol/src/sensitivity.ts` × the gate's own `LEVELS_REFERENCE` mirror). The privacy ladder is the most load-bearing closed registry in motebit — every fail-closed privacy decision derives from this 5-tier set; cross-implementation gating must agree on which tier dominates which or the protocol isn't interoperable. Pre-this-gate, `SensitivityLevel` was the only top-tier closed registry without the `ALL_X` + `isX` iteration + guard pair (the registry-gate-family audit on 2026-05-14 surfaced this asymmetry alongside the panels-registry arc landing). The enum is preserved for back-compat with the ~900 pre-existing literal sites; this gate locks the structural perimeter so the debt cannot grow. Per-consumer coverage: a closed inventory of CONSUMERS (the algebra home in `sensitivity.ts`, the runtime egress-write floor `CONTEXT_SAFE_SENSITIVITY` in `packages/runtime/src/motebit-runtime.ts`, the computer-tool sensitivity classifier in `packages/policy-invariants/src/computer-sensitivity.ts`) MUST either enumerate every tier as a literal OR route through the canonical algebra primitives (`rankSensitivity`, `maxSensitivity`, `sensitivityPermits`). The graduation of `policy-invariants/computer-sensitivity.ts` from a fourth-shaped local `LEVEL_RANK` + `higherLevel` table to the protocol algebra shipped in the same arc — the gate's first violation on landing. Same closed-registry / structural-lock shape as `check-suite-declared` (#10), `check-audience-canonical` (#83), `check-artifact-type-canonical` (#85), `check-routing-decision-coverage` (#95), `check-panel-registry-coverage` (#96). Doctrine: `docs/doctrine/retention-policy.md` § \"Sensitivity ceilings as interop law\"; the `Fail-closed privacy` principle in `CLAUDE.md`.",
    script: "check-sensitivity-canonical",
  },
  {
    name: "check-panel-registry-coverage",
    defends:
      "every panel id in `SIDE_RAIL_PANELS` (`packages/panels/src/registry.ts`) has a mount-site on each flat surface (web / desktop / mobile). Closed-registry / structural-lock pattern (same shape as #144 `check-universal-slash-coverage`, #94 `check-slab-chrome-coverage`, #95 `check-routing-decision-coverage`). The registry is the typed source of truth per `docs/doctrine/panel-temporal-registers.md`; a surface that silently drops a panel reopens the per-surface drift window the registry exists to close. Per-(panel × surface) the gate verifies a concrete fingerprint string in a known consumer file — controller initializer (`initSovereignPanels`, `initCapabilities`), controller factory (`createMemoryController`, `createAgentsController`), controller accessor (`getGoalsController`), or React component import (`SovereignPanel`, `CapabilitiesPanel`). Sibling-alignment: `PANEL_MOUNT_SITES` keys mirror `SIDE_RAIL_PANELS` ids exactly — a registry append without gate update fails the gate. Mobile component naming follows the canonical plural registry id (`ConversationsPanel`, not `ConversationPanel`); the canonical-plural rename closed a singular/plural drift on 2026-05-14 in the same arc as this gate's landing. The gate does NOT enforce the mode of opening (HUD button / URL route / state sheet) — that's per-panel design (e.g. web's Capabilities is URL-driven, `/capabilities` route, no HUD button). The structural invariant is mount-site existence, not opening affordance. Doctrine: `docs/doctrine/panel-temporal-registers.md`, `docs/doctrine/panel-presentation-modes.md`, `docs/doctrine/records-vs-acts.md`.",
    script: "check-panel-registry-coverage",
  },
  {
    name: "check-routing-decision-coverage",
    defends:
      'the auto-router\'s protocol primitive `dispatchRouting` (`packages/policy/src/auto-router.ts`) is consumed by a closed inventory of CONSUMERS — surfaces that need to pick a model for a task. Every registered consumer MUST import `dispatchRouting` from `@motebit/policy`, invoke it, AND reference every `RoutingDecision.kind` discriminator value (`route`, `fallback`, `deny`) in source. Closed-registry / structural-lock pattern (same shape as #144 `check-universal-slash-coverage`, #94 `check-slab-chrome-coverage`). PR 1 (2026-05-13) registers motebit-cloud\'s proxy as the first consumer; PR 2 adds BYOK; PR 3 adds on-device — the three-instance-deep endgame validates the matrix-as-primitive doctrine for routing decisions (mirror of chrome-as-state-render\'s web/mobile/spatial rollout). The gate does NOT scan TaskShape literals — the dispatcher\'s exhaustive switch with `never` fallthrough enforces per-shape coverage at compile time; redundant gate would be ceremony. Structural value is the consumer registry: a "rogue" consumer that inlines routing logic without consuming `dispatchRouting` fails the gate. Sibling-alignment: `TASK_SHAPES_REFERENCE` in this gate mirrors `ALL_TASK_SHAPES` from `@motebit/protocol`; a registry append without gate update is itself a CI failure. Adversarial probe: rewriting the `dispatchRouting` import in `services/proxy/src/app/v1/messages/route.ts` to a different identifier breaks both the import check AND the call check; gate flags both and exits non-zero. Doctrine: `docs/doctrine/auto-routing-as-protocol-primitive.md` § "PR 1 scope" + § "Why TaskShape coverage is TypeScript-enforced, not gate-enforced."',
    script: "check-routing-decision-coverage",
  },
  {
    name: "check-execution-ledger-receipts-archived",
    defends:
      'the execution-ledger reconstruction in `services/relay/src/state-export.ts` MUST surface byte-identical inner signed receipts via the v1.1 `signed_receipts` field — sourced from `relay_receipts.receipt_json` (the canonical archive per `services/relay/CLAUDE.md` Rule 11). Closes the operator-trust gap: without the v1.1 wiring, the reconstruction emits only `signature_prefix` (16 chars, display-only) and a verifier cannot independently check inner motebit signatures, so a relay that falsely claims "motebit X did this work" is undetectable. With v1.1, the verifier holds the canonical-JSON bytes the motebit signed and verifies each Ed25519 signature against the named motebit\'s public key. The gate scans `state-export.ts` for three required symbols: `getStoredReceiptJson` (archive accessor), `motebit/execution-ledger@1.1` (version-bumped spec literal), `motebit/execution-ledger@1.0` (graceful-degradation fallback when the archive is empty — testnet, ephemeral deploys). Drift-defense #89, completes the producer-side wiring for cross-relay verification. Doctrine: `spec/execution-ledger-v1.md` §4.3, `docs/doctrine/nist-alignment.md` §8 "inner-receipt verification."',
    script: "check-execution-ledger-receipts-archived",
  },
  {
    name: "check-execution-ledger-inner-receipt-verified",
    defends:
      'the consumer-side recursive verification for v1.1 inner signed receipts MUST stay wired end-to-end. `@motebit/state-export-client::verifyInnerSignedReceipts` exists in `src/inner-receipts.ts` AND is re-exported from `src/index.ts`; `motebit-verify`\'s `content-artifact` subcommand (`packages/verify/src/cli.ts`) imports it AND calls it on every body whose manifest declares `artifact_type === "execution-ledger"`. Completes the producer-consumer-gate triple for inner receipts (producer #89 archives + emits the bytes; this gate ensures consumers RECURSIVELY VERIFY them; #87 / #86 cover the outer state-export envelope). Without this gate, a future refactor that drops the recursive call silently regresses to outer-only verification — the v1.1 wire change becomes inert and the operator-trust gap stays operationally open in shipping tooling. Adversarial-tested: probe removes the `verifyInnerSignedReceipts` import from `packages/verify/src/cli.ts`; gate flags. Doctrine: `spec/execution-ledger-v1.md` §4.3, `docs/doctrine/nist-alignment.md` §8 "Inner-receipt verifier shipped 2026-05-12."',
    script: "check-execution-ledger-inner-receipt-verified",
  },
  {
    name: "check-readme-public-exports",
    defends:
      "every named value export (functions, classes, constants) from a publish-surface package's `src/index.ts` MUST appear as a word in that package's `README.md`. The published packages are motebit's front door on npm — a new export shipped under a `minor` Changeset bump that isn't in the README is invisible to consumers discovering the package on the npm page. Same code-shaped-prose-drift shape as the 2026-05-11 `state-export-client@0.2.0` incident where `verifyInnerSignedReceipts` shipped without README mention. Closed-registry / structural-lock pattern: derive publishables from filesystem (any `packages/*` / `apps/*` / `services/*` not marked `\"private\": true` and not at version `0.0.0-private`), parse `src/index.ts` for named value exports, grep README. Type-only exports skipped. Acknowledged-debt waivers live in `WAIVED_EXPORTS` keyed by package name with a categorical reason — ratchet downward over time; never silently grow. Stale-waiver detection: if a waived export now appears in README, the gate also flags the waiver as removable. Together with `check-api-surface` (type-surface stability), `check-cli-surface` (CLI-surface stability), and `check-audience-canonical`/`check-artifact-type-canonical` (wire-surface stability), this gate locks the fourth axis: npm-consumer-discovery surface. Doctrine: docs/doctrine/promoting-private-to-public.md; `feedback_code_shaped_prose_drift` memory.",
    script: "check-readme-public-exports",
  },
  {
    name: "check-ha-not-a-gate",
    defends:
      "hardware attestation raises the `HardwareAttestationSemiring` score — never admits or rejects (CLAUDE.md `Hardware-rooted identity is additive`; doctrine `docs/doctrine/hardware-attestation.md`). The software-only-identity floor is part of the protocol promise; converting the additive scoring axis into an admission criterion silently excludes software-floor users at the moat layer. Gate forbids four shapes in `services/relay/src` + `packages/{policy,market,runtime}/src`: (1) numeric threshold compares on `attestation_score`, (2) HA-property-chain `score`/`level` threshold compares, (3) exclusionary `.filter(…hardware_attestation…)` calls, (4) `if (…hardware_attestation…)` followed within 3 lines by reject/throw/skip. Waiver `// hardware-attestation: intentional-threshold — <reason>` for legitimate exceptions (one shipping today: `services/relay/src/agents.ts:334` — projection filter for response payload, not routing admission). Same negative-invariant + waiver shape as `check-suite-dispatch` (#11): closed-by-construction with explicit, audited exits.",
    script: "check-ha-not-a-gate",
  },
  {
    name: "check-money-boundary",
    defends:
      "every API-boundary money conversion (dollars float → integer micro/cents) routes through the canonical converter family in `@motebit/protocol/money.ts` (`toMicro` / `fromMicro` / `toCents` / `fromCents`); inline `Math.round(amount * 100|1_000_000|MICRO|CENTS)` outside that one file is a CI failure. Why: prior to this gate, `packages/settlement-rails/src/{stripe,x402}-rail.ts` re-rolled both formulas inline despite `@motebit/virtual-accounts` already exporting `toMicro`. Two siblings, one canonical source — exactly the synchronization-invariants meta-principle shape. Doctrine: CLAUDE.md § Money model. Same closure pattern as cryptosuite agility (#11) and consolidation primitives (#34): one home, one converter family per precision, additive — adding a third precision (RWA, JPY) is a new function in the same file, not a third inline copy.",
    script: "check-money-boundary",
  },
  {
    name: "check-multihop-depth-single-site",
    defends:
      "the multi-hop settlement recursion depth-limit comparison lives in exactly one place — `services/relay/src/multihop-depth.ts`'s `exceedsSettlementDepth`. The relay-mode multi-hop settlement WRITE recurses over nested `delegation_receipts` and its only safety bound is `depth > MAX_SETTLEMENT_DEPTH`; a re-inlined comparison (or magic-number `depth >= 10`) under `services/relay/src` is a CI failure. Why: this write is a deferred residual (services/relay/CLAUDE.md rule 8) that fires only on legacy / non-integration-drivable paths, so it is exactly the code a reviewer skims — a comparison that silently diverges from the recursion it guards re-opens unbounded settlement recursion. The pure predicate is truth-table tested in `multihop-depth.test.ts`; this gate enforces the structural half (single call site) the test cannot. Same single-home shape as `check-money-boundary` (#) and the cryptosuite-dispatch series.",
    script: "check-multihop-depth-single-site",
  },
  {
    name: "check-coverage-config-present",
    defends:
      "coverage-floor governance, fail-closed. (Amendment 1) every test-bearing (`src/__tests__/`) package under `packages/` or `services/`, and every test-bearing app under `apps/` that is published (`private !== true`) or carries a money/identity MEMBERSHIP_TRIGGER in any dependency kind (devDependencies included, since apps bundle), declares a `vitest.config.ts` with explicit `coverage.thresholds` — closing the fail-open that `coverage-graduation` (opt-in) cannot: a package that never declares a config is invisible to every threshold check and can silently regress to 0%. For packages and services the predicate is test-bearing alone (NOT `private !== true`, which in this monorepo's `0.0.0-private` world would miss `panels`/`skills`); `services/` joined when `services/clerk` (the money-execution pole) was found floorless (#546), and apps joined on the same premise failure: the published CLI signs money transactions and had no floor. The gate prints every app's scope verdict and reason. (Denominator) a floored config that bypasses `defineMotebitTest` must declare a `coverage.include` covering its whole `src/`: without it vitest counts only the files the tests import, and a CLI run narrowed to one test file reported 94.7% against a 47% floor. (Floor) every money/identity-path registry member (`scripts/money-identity-path.ts`) declares thresholds ≥ its tier floor (money 90/85/90/90, identity 85/80/85/85) unless carried in `coverage-graduation.json`. The gate caught four pre-existing fail-opens on its first run (panels/skills/state-export-client missing configs; self-knowledge using raw `defineConfig` with no thresholds). Same single-source-of-truth shape as the closed-registry series; `check-money-identity-path-canonical` locks the registry it reads.",
    script: "check-coverage-config-present",
  },
  {
    name: "check-coverage-graduation",
    defends:
      "graduation commitments are kept, fail-closed on the deadline (issue #111). A money/identity-path package whose coverage floor sits below the project's 80% target carries an explicit `target_date` in `coverage-graduation.json` (the ceiling commitment paired with `check-coverage-config-present`'s floor). The report is a soft quarterly conversation BEFORE the date; on or after it, an entry whose live vitest thresholds still do not meet its `target` fails CI. Closes the opt-in fail-open recurring one layer up inside graduation itself — a raise-by date that passes without compliance would otherwise rot silently, the exact shape the money/identity coverage slate exists to forbid. Same hard-on-the-deadline discipline as the registry it complements; the failure condition (`daysUntil(target_date) < 0 && !meetsTarget(live, target)`) is computed per-axis from the live config, not from a hand-maintained snapshot. Probed in `check-gates-effective` (past-date an unmet entry). Doctrine: `docs/doctrine/coverage-graduation.md`.",
    script: "check-coverage-graduation",
  },
  {
    name: "check-money-identity-path-canonical",
    defends:
      "the money/identity-path coverage registry (`scripts/money-identity-path.ts`) is self-consistent — every MEMBERSHIP_TRIGGER is itself a registry member (triggers ⊊ registry) and every registry entry names a real workspace package (no stale entries). The fail-closed membership derivation (Amendment 2 — any `packages/` package whose direct `dependencies`/`peerDependencies` include a trigger must be a registry member, so a new money/attestation primitive cannot dodge a floor) is `packages/`-scoped and UNCONDITIONALLY ENFORCED: the runtime sovereign-rail adapter refactor (PR #114, issue #110) removed the one real over-fire (`@motebit/runtime` consumed `@motebit/wallet-solana` only as a value dep; it now consumes the `SovereignWalletRail` port + `base58Encode` codec from `@motebit/protocol` and declares wallet-solana as a devDep), so membership is derived from the dependency graph with no hand-maintained marker. No WAIVERS escape hatch by design (a per-diff waiver list is the fail-open this gate exists to close).",
    script: "check-money-identity-path-canonical",
  },
  {
    name: "check-typed-truth-perception",
    defends:
      "every typed-truth field the AI branches on (`already_there`, `not_in_control`, `text_appeared`, `slow_load`, `bytes_omitted_reason`, `visual_content_detected` / `blank_page_detected` / `access_denied_detected`) appears in BOTH the AI's `PERCEPTION_DOCTRINE` clause (`packages/ai-core/src/prompt.ts`) AND at least one dispatch source. Closes the doctrine drift class where one half quietly disappears: prompt teaches a field nothing emits (confabulation), or dispatch emits a field the AI doesn't know to read (silent typed truth). Closed-registry shape with bidirectional drift check, same as `check-tool-modes` / `check-mode-contract-readers` / `check-drop-handlers` — adding a typed-truth field MUST update the registry plus both halves. Doctrine: `docs/doctrine/typed-truth-perception.md`; CLAUDE.md root principle `Typed truth on results, prompt for interpretation`. (Invariant #80, added 2026-05-09 with six instances already shipping in production: `already_there` / `slow_load` / `visual_content_detected` / `blank_page_detected` / `access_denied_detected` from the navigate-noop + slow-load slices, `text_appeared` from the type-action truth slice, `bytes_omitted_reason` from the pixel-consent gate, and `not_in_control` from co-browse Slice 1 — the shape is stable enough to mechanize.)",
    script: "check-typed-truth-perception",
  },
  {
    name: "check-self-state-registry",
    defends:
      "every live-self-knowledge facet in the `[Now]` block (`packages/ai-core/src/prompt.ts` `SELF_STATE_RENDERERS`) travels with its full four-part structure: renderer + producer field (`getSessionStateSnapshot` in `packages/runtime/src/motebit-runtime.ts`) + prompt clause + test (`prompt.test.ts`). The `[Now]` block is the BOUNDARY of the motebit's live self-knowledge — the AI is taught to read it and treat anything outside it as unknown. For that discipline to be safe, the boundary must stay complete: a facet rendered with no producer field silently vanishes; a producer field with no prompt clause is ignored; a facet with no test removes silently. Closes the self-state confabulation class (AI claiming live state — 'the browser is open', 'yes, I'm forming memories' — from conversation/training/architecture instead of the typed [Now] truth) at the registry level, so the NEXT facet cannot ship un-grounded. Closed-registry shape with bidirectional drift (renderer-without-registry / registry-without-renderer), same idiom as `check-typed-truth-perception` (#80). Doctrine: `docs/doctrine/typed-truth-perception.md` + `docs/doctrine/runtime-invariants-over-prompt-rules.md` (the prompt teaches WHERE truth lives, not what's true) + `docs/doctrine/registry-pattern-canonical.md`; root principle `Typed truth on results, prompt for interpretation`.",
    script: "check-self-state-registry",
  },
  {
    name: "check-prompt-density",
    defends:
      "the system prompt (`packages/ai-core/src/prompt.ts`) does not silently grow rule-shaped clauses beyond a measured baseline. Each `- ` bullet or `<digit>. ` numbered RULES line is a conformance ask; accumulation contaminates the §4 emergent-interior thesis (`THE_EMERGENT_INTERIOR.md` — pressuring the system prompt corrupts emergence) and turns the prompt into a configuration file disguised as teaching. Smoke-alarm shape (not a per-clause registry): coarse line-count against a baseline, fires on growth, requires intentional bump with doctrine-grade justification in the commit message. Doctrine: `docs/doctrine/runtime-invariants-over-prompt-rules.md` — the five-question audit + periodic prompt-prune discipline. Baseline 62 measured 2026-05-12 after the prompt-prune pass that landed alongside the doctrine memo; growth requires either runtime backing (A-grade) or named teaching justification (B-grade), pruning lowers the floor silently.",
    script: "check-prompt-density",
  },
  {
    name: "check-prompt-budget",
    defends:
      "the assembled system prompt (`packages/ai-core/src/prompt.ts` template-literal content) does not silently grow past `SYSTEM_PROMPT_BUDGET_BYTES`, declared in the same file. Paired with `check-prompt-density` (#81): density catches conformance-shape accumulation (rule-clauses), budget catches absolute-size growth (bytes). A prompt that adds three new bullets within the existing token budget trips density only; a prompt that adds 1,200 tokens of non-bullet prose trips budget only. Both gates needed because both drift modes exist. The constitutional motivation: motebit's `protocol-primacy` doctrine lists on-device inference as a protocol-level property; pluggability is structurally true only if the prompt fits the selected model's context window. Witnessed 2026-05-17: a 40KB system prompt overflowed a 4k-context WebLLM model with `prompt tokens: 8484; context window size: 4096`. Doctrine: `docs/doctrine/intelligence-pluggability-contract.md` — runtime invariants stay constant; prompt + tools + rendered state adapt; honest deny when admission cannot be met. Bumping `SYSTEM_PROMPT_BUDGET_BYTES` is the doctrine moment.",
    script: "check-prompt-budget",
  },
  {
    name: "check-universal-slash-coverage",
    defends:
      "every chat-surface that ships a slash-command registry — web (`apps/web/src/ui/slash-commands.ts`), desktop (`apps/desktop/src/ui/slash-commands.ts`), mobile (`apps/mobile/src/components/SlashAutocomplete.tsx`), CLI (`apps/cli/src/args.ts`) — registers every UNIVERSAL_COMMAND in the gate's registry. Today: `/trust` (canonical 5-dimension trust-accumulation summary computed by cmdTrust) + `/welcome` (onboarding tour naming the three thesis pillars). Closed-registry shape (same as `check-skills-cross-surface` #73 + `check-typed-truth-perception` #80): UNIVERSAL_COMMANDS × SURFACES matrix; adding a universal command MUST update the registry + every surface's slash list. Generalized from a per-command gate to one rule covering N commands — future universal commands cost one registry line, not a new script. Doctrine: `docs/doctrine/runtime-invariants-over-prompt-rules.md` § trust-accumulation visibility arc + onboarding arc. Spatial is intentionally out of scope — AR-glasses prototype has no chat surface and no slash menu.",
    script: "check-universal-slash-coverage",
  },
  {
    name: "check-surface-controller-adoption",
    defends:
      "surface controllers extracted to `@motebit/surface-kit` (state+actions shared across flat surfaces) are consumed from the package by every adopting surface — never re-forked locally. First controller: `McpManager` (was `MobileMcpManager` / `SpatialMcpManager`, identical lifecycle bar storage + naming). Per-(controller × surface) the gate asserts the surface's controller file imports the canonical class from `@motebit/surface-kit` AND stays a thin adapter (line ceiling) so logic cannot creep back in and re-fork. Closed-registry shape: `ADOPTIONS` is the inventory; adding a controller to the package or a surface to its adopters is one entry. Out of scope by intent (documented, not silent): desktop's stdio-superset MCP manager (reconciled in a follow-up) and CLI (no MCP manager). This is the synchronization-invariant defense for the surface-controller-extraction arc — the third leg (code + drift gate + doctrine) per `feedback_legibility_ratio`. Doctrine: the surface-kit extraction closes the per-surface controller-divergence window the audit named.",
    script: "check-surface-controller-adoption",
  },
  {
    name: "check-property-test-floor",
    defends:
      'every package on the safety-critical floor carries property-based / fuzz / mutation test coverage — `fast-check` declared in devDependencies AND at least one `.test.ts` under `src/__tests__/` imports it. The floor is motebit-canonical: proof-composability root (`@motebit/crypto` — `signBySuite`/`verifyBySuite`/`canonicalJson`: round-trip soundness, any-message-or-signature-mutation rejection, wrong-key rejection, JCS key-order independence; every signed artifact flows through here), money path (`@motebit/virtual-accounts` — conservation invariants on the in-memory store; `services/relay` — the SAME conservation invariants against `SqliteAccountStore`, the production store where the 5% fee is actually collected), four hardware-attestation verifiers (`@motebit/crypto-{appattest,android-keystore,webauthn,tpm}` — any single mutation in a verified receipt MUST yield `valid: false`), parser boundaries (`@motebit/skills` — `parseSkillFile` typed-error envelope under arbitrary input bytes), semiring + sensitivity algebra (`@motebit/protocol` — laws across arbitrary weighted-digraph inputs, plus the sensitivity-ladder join-semilattice laws). These boundaries make claims that hand-written tests structurally cannot exhaust; property tests are the empirical backstop. The relay suite is the proof that in-memory property coverage does not transfer for free — it surfaced a real `getTransactions` ordering-stability bug (same-millisecond `created_at` ties returned in arbitrary order, breaking per-row `balance_after` monotonicity) that the virtual-accounts in-memory suite structurally could not reach. Closed-list-with-reason shape (same as `check-skills-cross-surface` #73 and `check-typed-truth-perception` #80): adding a new safety-critical package = one entry in `PACKAGES_REQUIRING_PROPERTY_TESTS` + one properties.test.ts + one fast-check devDependency. Demoting a package from the floor is a doctrine moment — the commit naming WHY the promise no longer holds. Per `feedback_legibility_ratio` memory: every commitment ships in three artifacts (code + drift gate + doctrine); this gate is the third leg paired with the property-suite commits across the eight floor surfaces and the `docs/doctrine/evals-as-attestations.md` § "What ships now" testing-discipline arc.',
    script: "check-property-test-floor",
  },
  {
    name: "check-loops-supervised",
    defends:
      "every relay background loop reports to the LoopSupervisor — no raw `setInterval(` call in `services/relay/src` outside `loop-supervisor.ts` (plus two narrowly-anchored non-loop shapes: deposit-detector's disabled-path no-op handle, index.ts's bounded WS-drain waiter). `setInterval` does not die on a thrown callback, so an unsupervised loop fails invisibly three ways (erroring every tick / hung tick / never started); `superviseInterval` surfaces all three at GET /api/v1/admin/health `loops`. Load-bearing because the anchoring loops produce the on-chain roots behind the `anchored` identity-binding rung and operator transparency — a silently wedged anchor loop is the same failure class as the 2026-05-22 prod incident (receipts silently degraded to integrity-only). Locks Phase 2 of the loop-supervisor arc (relay CLAUDE.md rule 18). Invariant #125, added 2026-06-11",
    script: "check-loops-supervised",
  },
  {
    name: "check-credential-input-autofill",
    defends:
      'every `<input type="password">` in a non-dist `apps/**/*.html` carries the autofill-suppression contract (`autocomplete="off"` + `data-1p-ignore` + `data-lpignore`) so third-party password managers (iCloud Passwords, 1Password, LastPass) neither offer to save these secrets as a motebit.com login nor anchor an AutoFill prompt to them. The credential fields are a local operator PIN, BYOK provider keys, and the recovery seed — none are website logins. Surfaced 2026-05-27: the operator-PIN field sat in a centered overlay hidden only with `opacity:0`, so it stayed laid out at viewport center when closed and carried none of these attrs; iCloud Passwords anchored its "Enable Password AutoFill" bubble dead-center over the creature\'s face on every load. The canonical pattern lived on `#chat-input` but the ~12 credential fields had silently drifted off it — classic sibling-drift. Companion layout invariant (credential overlays hide via `visibility:hidden`/`display:none`, never `opacity:0` alone) is documented at each overlay CSS site, not gated (needs cascade analysis; the attr contract neutralizes the autofill surface regardless).',
    script: "check-credential-input-autofill",
  },
  {
    name: "check-felt-interior-honesty",
    defends:
      "the two structural honesty invariants of the felt-interior binding (docs/doctrine/felt-interior.md, spec/consolidation-mutation-manifest-v1.md). (1) Coverage is never faked: the felt projection (packages/panels/src/memory/felt-consolidation.ts) never hard-codes `mutationsCoveredBySignature: true` — that field is honest only as the value verifyFeltCoverage computes from a cryptographically-verified ConsolidationMutationManifest (signature + receipt linkage + per-mutation content match); a literal true is a fabricated claim that a signed/anchored glyph covers the displayed sentences when it covers only the counts. (2) The owner-local manifest never leaks via sync: while the ConsolidationMutationManifest type exists, services/relay/src/redaction.ts MUST strip `mutation_manifest` from `consolidation_receipt_signed` events — SyncEngine.pushEvents syncs ALL events, and the manifest carries per-node content digests (dictionary-attackable) + sensitivity tiers that must never persist at or forward through the relay (only the counts-only receipt syncs). The third legibility-ratio artifact for felt-interior; caught a real ingress-leak in PR self-review (feedback_synced_event_payload_redaction). Invariant #127, added 2026-06-13",
    script: "check-felt-interior-honesty",
  },
  {
    name: "check-accrual-basis-canonical",
    defends:
      'the two structural honesty invariants of the felt-accumulation leverage register (docs/doctrine/felt-accumulation.md). (1) Produced-not-authored: an AccrualBasis is minted ONLY in the accrual source (@motebit/memory-graph recalledMemoryBasis), from the retrieval it actually performed — never authored by the model. The model-facing loop (packages/ai-core/src) THREADS a produced basis onto the turn result; it must never CONSTRUCT one, so no ai-core file may name an accrual-kind string literal (the construction fingerprint — same authorship rule as a `<memory>` tag carrying no `source=`). A model that could author `recalled_memory` could fabricate a recall that never happened. (2) No inward aggregate: "more capable over time" is felt as the lived FREQUENCY of leverage moments, never a counter/rate/streak/score (the §2 trend turned inward — the sybil-bait the felt family refuses), so AccrualBasis (packages/protocol/src/accrual.ts) and AccrualAttribution (packages/panels/src/memory/accrual-attribution.ts) declare no count/score/rank/rate/streak/total/aggregate/trend/delta/growth field. Plus the three-way registry lock (AccrualKind union × ALL_ACCRUAL_KINDS × gate reference). The Inc-5 lock of the felt-accumulation arc. Invariant #131, added 2026-06-22',
    script: "check-accrual-basis-canonical",
  },
  {
    name: "check-bond-address-binding",
    defends:
      "the load-bearing anti-sybil invariant of the commitment bond (docs/doctrine/commitment-bond.md, spec/bond-v1.md §2): a BondCommitment is valid ONLY if bonded_address == base58btc(bonded_public_key) — the agent's OWN sovereign identity address. Without it one wallet backs unlimited identities (post one bond, claim it backs thousands of fakes) and the bond is anti-nothing. Three arms: (1) BondCommitment (packages/protocol/src/bond.ts) declares both bonded_address and bonded_public_key; (2) the load-bearing scan — verifyBondCommitment's body (packages/crypto/src/artifacts.ts) compares bonded_address against base58btcEncode(...) and returns false on mismatch, fail-closed (the address derivation is re-checked inside the verifier, never trusted from the wire — the check-suite-dispatch sense, not vacuous self-consistency); (3) the law is specced as foundation law so an independent implementer enforces the same rule. Phase 1 of the commitment-bond arc (Inc 1). Invariant #132, added 2026-06-23",
    script: "check-bond-address-binding",
  },
  {
    name: "check-bond-surface-honesty",
    defends:
      "the cardinal surface rule of the commitment bond (docs/doctrine/commitment-bond.md, spec/bond-v1.md §7): a bond is an anti-sybil SIGNAL, never recourse, so no counterparty/operator-facing surface may frame it as secured funds or guaranteed recourse. Phase-1 honesty is load-bearing — a bond gives a wronged party nothing back, so words like secured/guaranteed/escrow/protected/recourse/covered/'your money back' next to bond status would manufacture a confidence the protocol cannot deliver (sibling of check-public-fee-claims on the fee path). Two arms: (A) surface scan — no curated user-facing surface line (packages/panels/src, apps/web|mobile|desktop|operator|spatial) may conjoin a BOND token with a forbidden framing on the same line (vacuous today — bond surfaces are deferred, so the guardrail is in place BEFORE the first surface); (B) doc anchor — spec §7 surface-honesty law + the doctrine human design-review checkpoint must be present, because the word-list is necessary-not-sufficient (it cannot catch a compliant-but-misleading layout, so a recorded human sign-off on any bond surface is required). Phase 1 of the commitment-bond arc (Inc 3). Invariant #133, added 2026-06-23",
    script: "check-bond-surface-honesty",
  },
  {
    name: "check-sync-token-freshness",
    defends:
      "the rotating-token freshness invariant on the web surface (@motebit/panels rule 3 — desktop, web and mobile authenticate to the relay with device tokens minted per request, and the CLI sends a static operator token only to a relay it is bound to (`motebit relay bind-token`, #181); web's are 5-minute JWTs, `createSyncToken()` mints `exp = now + 5min`). Every long-lived HTTP sync adapter constructed in `apps/web/src/**` (`HttpEventStoreAdapter`, `HttpPlanSyncAdapter`, `HttpConversationSyncAdapter`) MUST take `credentialSource` (re-mints per request) — never a static `authToken` string captured once at bootstrap. A polling adapter handed a single 5-min JWT ships an expired `aud:sync` signature on every request past minute 5; the relay reads it as device-not-authorized and 403s, silently wedging cross-device sync for the session. Motivating incident 2026-06-15: HttpConversationSyncAdapter + HttpPlanSyncAdapter were each built with `authToken: token` while their event-store/WS siblings already used a per-request credentialSource — a textbook sibling-boundary miss that landed the fix on two of four sync adapters; the conversation poll 403'd on /sync/:id/conversations after 5 min (confirmed by decoding the live token: iat..exp spanned exactly 300s, the request fired ~60s past exp). WEB-ONLY by construction: the rule (no static `authToken` on the adapter) is narrower than the invariant, and widened to desktop it would false-positive on desktop's one-shot per-call conversation/plan adapters in `syncConversationsE2E`, which take a token minted for that one sync (legitimate: the adapter does not outlive the call); desktop's long-lived catch-up adapter already takes a `credentialSource` (#927), and desktop holds no static relay token (#182). WebSocketEventStoreAdapter is excluded — it carries the distinct valid pattern of a 4.5-min refresh timer that reconstructs with a freshly minted token. Invariant #128, added 2026-06-15",
    script: "check-sync-token-freshness",
  },
  {
    name: "check-browser-surface-buffer-polyfill",
    defends:
      'every Vite browser surface reaching the Solana wallet stack (@motebit/wallet-solana → @solana/web3.js + @solana/spl-token) carries the Buffer polyfill. Those libraries reference Node\'s `Buffer` global at module-eval time; without the polyfill the wallet import throws `Buffer is not defined` at load, kills the module graph, and the surface boots to a blank canvas in the browser — dev AND production. Trigger: an app with BOTH a vite.config.ts (Vite browser surface — excludes the Node CLI and Metro-bundled mobile) AND @motebit/wallet-solana in deps must have all three parts: the `buffer` dep, the vite.config.ts `define: { global: "globalThis" }` + `buffer:` resolve alias, and a runtime `globalThis.Buffer = Buffer` assignment in src/ (imported first). Motivating drift 2026-06-20: apps/web + apps/desktop both shipped the polyfill; apps/spatial reached the same Solana graph but shipped NONE of it, so spatial crashed at load in any browser and nobody noticed (no test loaded it) — a silent sibling-boundary miss found while verifying the felt-interior spatial render. Invariant #129, added 2026-06-20',
    script: "check-browser-surface-buffer-polyfill",
  },
  {
    name: "check-credit-caller-allowlist",
    defends:
      "the permanent structural lock behind the treasury-drain fix: a virtual-account balance may be credited (`creditAccount(` / `.credit(` in `services/relay/src`) ONLY from an allowlist of verified-funding modules (deposit-detector onchain, Stripe checkout/webhook, task/federation settlement, allocation_release net-zero, the account-store wrapper, and free-credit's non-withdrawable grant). The removed self-declared `POST /deposit` route credited spendable+withdrawable balance from a client-supplied amount → self-declare→auto-settled-withdrawal free-money vector; deleting it closed the hole, this gate keeps it closed forever. A NEW credit call site outside the allowlist fails CI, forcing a reviewer to decide: verified funding, or does the credited balance need a withdrawal hold (the free-credit shape — `AccountStore.getUnspentGrantHold`)? Companion to the `/deposit`→404 regression test in virtual-accounts.test.ts. Invariant #135, added 2026-07-02",
    script: "check-credit-caller-allowlist",
  },
  {
    name: "check-token-mint-canonical",
    defends:
      "audience-bound auth tokens are minted through the ONE canonical seam — `mintAudienceToken` (@motebit/crypto), which owns iat/exp/jti assembly — never via raw `createSignedToken(` outside packages/crypto/src/signing.ts (tests exempt: adversarial fixtures need exact payload control). Before the seam, 23 call sites each restated the freshness window and replay nonce — the identity→authz instance of the shadow-the-constant class (one site drifting its TTL or nonce source silently weakens the boundary while every test stays green). One seam means one place where the assembly can be right or wrong. Invariant #147, added 2026-07-23",
    script: "check-token-mint-canonical",
  },
  {
    name: "check-playwright-image-parity",
    defends:
      "every `FROM mcr.microsoft.com/playwright:v<X.Y.Z>-…` stage in a service Dockerfile pins the exact version pnpm-lock.yaml resolves for that service's `playwright-core` — read per importer, so each service is held to its own truth. Playwright resolves the browser build by a revision baked into the client, so a client newer than the image exits 1 at boot; browser-sandbox runs always-on (`auto_stop_machines = false`), so the machine crash-loops past its restart budget and STAYS STOPPED until the next deploy. Bitten 2026-07-25 and 2026-08-22 (#577 moved playwright-core, #584 moved the tags). No CI step builds or boots the container, so both halves stayed individually green — the composition-preserves-enforcement class at the image boundary. #647 made every lockfile change auto-deploy every service, which turns this from hygiene into a prerequisite. Invariant #155, added 2026-09-13",
    script: "check-playwright-image-parity",
  },
  {
    name: "check-worker-no-master-token",
    defends:
      "a worker never holds the relay master token: no `services/*` source outside the relay (browser-sandbox allowlisted — same env NAME, different secret, its own inbound bearer) reads `MOTEBIT_API_TOKEN`, and no worker-side config surface (`MoleculeConfig`, `McpServiceConfig`, `WireServerDepsOptions`) carries an `apiToken` field. Until 2026-09-13 all seven first-party workers presented the relay OPERATOR's master credential as their bearer on register/heartbeat/listing/deregister/key-lookups, so a compromised worker container was a compromised relay — invisible to every test because nothing was wrong except the blast radius. Workers now sign per-audience tokens with their own key (`RelayAuth`) after a public `POST /api/v1/agents/bootstrap`. Same permanent-structural-lock shape as `check-credit-caller-allowlist`. Widened 2026-09-15 to the alias `MOTEBIT_AUTH_TOKEN` and to deploy-script hand-outs (`scripts/deploy-*.ts` writing the operator token into a worker secret map) after the slate script was found still setting the master token on every worker under the alias. Invariant #156, added 2026-09-13",
    script: "check-worker-no-master-token",
  },
  {
    name: "check-relay-frame-origin",
    defends:
      "a file that handles a relay `command_request` frame never reaches `executeCommand` without saying where the command came from — it calls `executeRemoteCommand`, or passes `origin` explicitly. `origin` has to default to `local` (that is what nearly every call site is, and a halt mislabelled `remote` is an untruth in the durable record), but the return view reads the SAME field to decide whether the credential membrane applies, where `local` means disclose. One parameter with two opposite safe defaults is a thing a reader gets wrong, and did: five surfaces forwarded a relay frame with no origin at all, so a command that arrived over the wire answered as if typed on the machine — latent only because none of them wired a run ledger yet. Nothing fails when a surface forgets: the command runs, the answer returns, the tests pass, and the only thing wrong is a membrane that did not close. Same permanent-structural-lock shape as `check-affordance-routing`. Invariant #158, added 2026-09-17",
    script: "check-relay-frame-origin",
  },
  {
    name: "check-registry-never-deleted",
    defends:
      "no relay source runs `DELETE FROM agent_registry` — a departed or long-silent identity is DELISTED (services/relay/src/registry-delist.ts: discovery fields cleared, delisted_at set, key/guardian/settlement kept) and never forgotten. Until 2026-09-24 deregister and the 90-day janitor both deleted the row, and the CLI daemon deregisters on every shutdown, so a routine restart discarded the guardian and the key (#703, the precondition #701 needed). Nothing fails when a door deletes: discover is empty as expected and the tests pass; only the guardian recovery that comes later finds nothing. Same permanent-structural-lock shape as check-relay-frame-origin. Invariant #162, added 2026-09-24",
    script: "check-registry-never-deleted",
  },
  {
    name: "check-audience-route-parity",
    defends:
      "a client mints the audience the relay route it calls verifies, and calls a route that exists. `RELAY_ROUTE_AUDIENCES` in @motebit/protocol names every relay route that accepts a device-signed token and its audience (proven against the relay's own middleware by services/relay/src/__tests__/route-audience-conformance.test.ts); this gate checks every non-test source in apps/, packages/, services/ against it: a relay path literal must resolve (or be a declared public/operator-only route), the audience minted in its scope must be the route's, no client mints an audience no route verifies, no audience-requesting token port gets a closure that ignores the audience, the path-forwarding seams resolve from the table, a direct fetch to a device-token route never goes out bare or with a bearer that falls back to an empty string, and spec/auth-token-v1.md §5 is the table verbatim. #827: sweep-config, balance, pairing, task results, registration, delegation polls, checkout and a proposals route that never existed were all refused on every call, across five surfaces, while every test passed. Nothing fails when a client names the wrong audience except the relay's rejection log. Invariant #163, added 2026-09-26",
    script: "check-audience-route-parity",
  },
  {
    name: "check-mobile-expo-alignment",
    defends:
      "every apps/mobile dependency the installed Expo SDK versions (expo's bundledNativeModules.json) resolves in pnpm-lock.yaml inside the range that SDK names — the `expo install --check` verdict, read from the lockfile and offline so it moves only when the lockfile does. An SDK pins one React Native line and the Metro/Hermes that can parse it; a react-native past the line ships Flow syntax the SDK's hermes-parser cannot read and NO iOS or Android bundle can be built. #844: dependabot moved react-native 0.83.10 → 0.87.0 (plus react and a dozen expo-* modules) under SDK 55 and every check stayed green, because nothing in CI bundles the mobile app; found when a Release build on a phone died at 92% of Metro. Invariant #164, added 2026-09-27",
    script: "check-mobile-expo-alignment",
  },
  {
    name: "check-vercel-ignore-build",
    defends:
      "every vercel.json ignoreCommand is exactly `sh <relative path to scripts/vercel-ignore-build.sh> <args>` with no shell composition, and its args cover what the project builds from: watched paths include the project dir, pnpm-lock.yaml, package.json and every workspace package in the project's transitive `workspace:` closure, or `--turbo-ignore <own package name>`. The script holds the invariant: a PRODUCTION build (VERCEL_ENV=production, a push to main) is never skipped, a preview is skipped only when `git diff --quiet` proves no watched change, and every error builds (Vercel: exit 0 = skip, exit 1 = build). #1012: a proxy security fix merged to main as 42ce27f and Vercel reported `motebit-proxy: Canceled by Ignored Build Step`, so production never got the fix — the inline `git diff` ran from the Root Directory (services/proxy) where its repo-root pathspecs matched nothing, so it skipped every commit. Invariant #168, added 2026-10-01",
    script: "check-vercel-ignore-build",
  },
  {
    name: "check-master-token-carve-outs",
    defends:
      'the relay\'s /api/v1/* master-token catch-all exempts exactly the routes `MASTER_TOKEN_CARVE_OUTS` (services/relay/src/middleware.ts) names — one method and one registered route pattern per entry, matched anchored against the routed path by `isMasterTokenCarveOut` — and no carve-out reaches a route it does not name: every entry is literal, plain-segment and under /api/v1/, names a route the relay registers (no stale carve-out), and shares no concrete path with any registered /api/v1 route of its method that is not itself declared; each door decides its exemption by an ALLOWLIST, not a list of banned tests: the handler opens with exactly the matcher guard `(c.req.method, c.req.path)` → `await next(); return;`, calls only a fixed callee set, reads `c` only as matcher/record/relayRouteAudience arguments, the authorization and correlation headers, `c.set`, or passed whole to a listed recorder, and reaches `next` only through the guard, the listed authenticator (the agent door\'s `authenticateAgentRoute`, whose own exits are its last statement and the exact master-token branch) or bearerAuth — so an alias, a destructuring, element access, another header, a same-file helper or a second `next()` is refused; every relay route registration has a literal path, and any /api/v1 registration on a receiver other than `app` / `*.app` is refused. #855: `startsWith("/api/v1/credentials/verify")` let `POST /api/v1/credentials/verify/reputation` skip the master token and reach `POST /api/v1/credentials/:motebitId/reputation` with the id `verify`, and the unanchored regex carve-outs had the same shape. The sibling door is held to the same rules: the agent-route middleware\'s `PUBLIC_AGENT_ROUTES` (services/relay/src/agents.ts) is a literal method + pattern table decided only by `isPublicAgentRoute(c.req.method, c.req.path)` under the same allowlist, no entry reaching a route it does not name unless its own route is registered first in the same function (Hono serves the first-registered match), and every public entry also a catch-all carve-out; its `endsWith("/solvency-proof")` closure let `GET /api/v1/agents/solvency-proof` and `GET /api/v1/agents/:id/receipts/solvency-proof` be served tokenless. Invariant #165, added 2026-09-27',
    script: "check-master-token-carve-outs",
  },
  {
    name: "check-allocation-money-chokepoint",
    defends:
      "every movement of allocation money (hold, settlement fee / credit / release, federated forward and its return, retry-exhaustion refund, stale sweep, dispute claw-back / worker / delegator legs) goes through ONE function, `moveAllocationMoney` (services/relay/src/allocation-escrow.ts), which reads what the allocation holds inside the caller's transaction, refuses an overdraw or a payee that is not a party of THAT allocation, and stamps the row with the allocation it moved — and the dispute conservation harness drives every kind of it. R1: no call outside the chokepoint passes an allocation-money ledger type (or a non-literal type, or an escrow stamp) to a ledger writer; R2: no SQL outside it inserts into relay_settlements / relay_federation_settlements / relay_allocations / the fee journal, rewrites a forward's lifecycle or amounts or a settlement's amounts, or updates/deletes ledger rows; R3: every call names a literal kind declared in ALLOCATION_MONEY_KINDS; R4: every declared kind maps in the harness's KIND_ACTIONS to an action of its alphabet, and the harness asserts it observed every kind. Four review rounds of the dispute fund path each found a NEW writer outside the harness alphabet (a federated forward counted as moved before delivery, so the exhaustion refund read 0 and retired the allocation holding the delegator's money; a dispute attributed by the task it named; a round-2 refusal nothing retried; a refund that fell back to the worker). Invariant #169, added 2026-10-02",
    script: "check-allocation-money-chokepoint",
  },
  {
    name: "check-docs-script-claims",
    defends:
      "every package script a docs page tells the reader to run exists in the manifest it would run against: `pnpm --filter <pkg> <script>` resolves to a workspace package by name and one of its `scripts`; `pnpm run <script>` resolves against the most recent `cd <workspace-dir>` in the same fenced block (else the repo root); `npm run <script>` resolves against the scripts the create-motebit scaffold generates. The 2026-09-14 docs-vs-code cross-audit (#667) found three of the five app pages OPENING with a command that did not exist or did something other than the sentence claimed — the first command a new contributor types was the least-checked sentence on the site; `check-docs-tree` enforced the directory listing and `check-docs-cli-claims` the CLI subcommands, but nothing tied a documented script to a package.json. Invariant #157, added 2026-09-14",
    script: "check-docs-script-claims",
  },
  {
    name: "check-prepush-subset",
    defends:
      "pre-push ⊆ CI, DENY BY DEFAULT: `.husky/pre-push` is read by a real POSIX-sh lexer/parser (scripts/lib/posix-sh.ts — every command, including inside `$( )`, `$(( ))`, `${ }`); every command outside a pinned function is a pure builtin, an exact allowlisted line, or a `run_phase` whose command is exactly one of RUN_PHASE_FORMS and which is never forked or backgrounded (its `exit` must abort the push); every variable assignment is pinned to exact values (no env prefixes, `${v:=}`, `for`/`read` into a variable); `run_phase`/`skip_phase`/`changed_files`/`format_changed` are pinned by a hash of their canonical token text, defined once, and no other function may be defined. ci.yml is read with a real YAML parser: `on.push` is exactly `{branches:[main, release/motebit-[0-9]+.[0-9]+.x]}` (main and the release lines of scripts/lib/release-ref.ts), no `defaults:`, workflow `env` pinned exactly (its two turbo secrets resolve to '' on every event except a push to main and merge_group); every other `${{ }}` expression in ci.yml, and every `if:`, may reference only the context paths in CI_EXPRESSION_ALLOWLIST (case-insensitive, exactly the set ci.yml uses) and call only CI_EXPRESSION_FUNCTIONS, an unreadable expression is RED, so `secrets` / `github.token` / the whole `github` context / `vars` appear nowhere but that env; keys are read as expressions too and a YAML merge key (`<<`) is RED anywhere; no job (pinned or not) may have `uses:`, `secrets:` or `permissions:` in any letter case; top-level `permissions` is exactly `{contents: read}` (actions still receive that read-only token implicitly). Scope: this keeps a regression from MERGING; a pull_request run executes the PR's own ci.yml, so it does not bind a same-repo PR that edits ci.yml (only the founder, and dependabot, whose runs get a read-only token and Dependabot secrets, can push one; agent PRs come from forks, which get no secrets) — a branch-restricted environment for the secrets is the deferred structural fix; each task key the hook runs has a step whose `run` EXACTLY equals its allowlisted CI form with only name/run keys, in an allowlisted job whose `if:`/`needs:` chain is pinned, with no step writing $GITHUB_ENV/$GITHUB_PATH or using an unpinned action; the root scripts the forms reach compare by exact value and every package's `test:coverage` runs its `test`. On 2026-09-30 the hook became a FAST gate by scope (tests of changed packages only, no coverage) with CI as the authority — safe only while CI runs `turbo run test:coverage` over every package — unfiltered until 2026-10-05, now as the `test-coverage` shard matrix whose union is re-proven to be every package with a test:coverage script, each exactly once, under the fail-closed `check` verdict job, which also runs scripts/verify-test-outcomes.ts — vitest's own per-package results (tests > 0, none failed, no unhandled error, coverage floors met), packages enumerated independently of the shard runner; this gate executes that verifier over a green fixture and every red variant (B1 exit-code zeroing, B2 a skipped package, …). The first (regex) version let 37 of 52 mutation-table edits through (aliases, eval, xargs, `continue-on-error`, `|| true`, `paths:`, pipelines that swallow `exit` …); the table is permanent in scripts/__tests__/prepush-subset-mutants.ts (every mutant RED, every control GREEN). And every ci.yml job — pinned or not — whose steps run a base-ref-dependent gate (check-cli-surface, check-test-outcome-floors: directly, via `pnpm check`, `pnpm test:gates` or the effectiveness probes) must check out full history (`fetch-depth: 0`), or `origin/<base_ref>` / `merge_group.base_sha` never resolve: the gate fails closed on correct code and its probe fires vacuously (#1062's first run, 2026-10-05). Invariant #166, added 2026-09-30, deny-by-default 2026-10-01",
    script: "check-prepush-subset",
  },
  {
    name: "check-test-outcome-floors",
    defends:
      "the committed per-package test floors (`scripts/test-outcome-floors.json`) that the `check` verdict (scripts/verify-test-outcomes.ts) holds every suite to are a RATCHET: every workspace package with a `test:coverage` script has a positive floor (a new package fails closed), none names a package that no longer runs coverage, and no floor is below its merge-base value unless `allowedDecreases` carries `{from, to, reason}` for exactly that decrease (written by `--write-floors --allow-lower \"<reason>\"`, a reviewed line in the diff); an allowance this change adds for no decrease, or whose `to` is not the floor, is stale. Why: every other outcome rule judges the suite a package DECLARES, and a declaration narrows invisibly — apps/cli's test:coverage naming one file ran 11 of 1017 tests, exit 0, nothing skipped, no coverage floor, verifier GREEN (2026-10-05 cold review). The floor is the suite's size held outside its own declaration; this gate keeps the same change from lowering it. Invariant #173, added 2026-10-05",
    script: "check-test-outcome-floors",
  },
  {
    name: "check-turbo-global-deps",
    defends:
      "every repo-root file a workspace package's turbo task reads is a turbo input: turbo.json `globalDependencies` equals the set DISCOVERED from every package's config files (`../` path literals resolving outside every package — tsconfig `extends`, vitest configs importing `vitest.shared.ts`, api-extractor bases, a package script running a root script), the ESLint cascade up to `root: true`, and their transitive imports/extends/named files/declared data reads. Turbo hashes only files inside a package, so before this an edit to `tsconfig.base.json` or `.eslintrc.js` left every task hash unchanged (measured 2026-10-01 on @motebit/protocol) and replayed stale cached typecheck/lint verdicts — which the fast pre-push leans on. An unlisted input, an entry nothing reads, a glob, a root script with an unmodelled fs read, or a cacheable `test` task (source-level reads are out of the discovery aperture) is a violation; that each entry really moves the hash is proven by execution in its test. Invariant #167, added 2026-10-01",
    script: "check-turbo-global-deps",
  },
  {
    name: "check-no-secrets-in-client-bundles",
    defends:
      "a provider credential never reaches a browser, by construction. Bundlers inline public-prefixed env vars (`VITE_*` / `NEXT_PUBLIC_*` / `EXPO_PUBLIC_*`) into shipped JS. Four deployed surfaces are governed deny-by-default by `PUBLIC_BUILD_ENV` (scripts/lib/client-bundle-secrets.ts): web + verify (Vite), mobile (Expo/EAS), docs (Next); each named var has a value validator (https + per-var host allowlist + no userinfo/query/key-in-path; Stripe publishable only; a NODE_ENV enum). BUILD (Vite): the `publicBuildEnvGuard` plugin judges Vite's own resolved config.env + import.meta.env.* defines in configResolved (root/envDir/mode/.env.local, whatever the cwd) and re-checks emitted chunks in generateBundle. (a) STATIC: every name a governed surface's bundler inlines, in source (incl. .mdx) or committed config (app.json, eas.json names + values, next.config, vercel.json, package.json), must be listed for it, and next.config env/publicRuntimeConfig are refused — the whole guard for Expo/Next, which inline only names present in source; elsewhere a credential-shaped name (/KEY|TOKEN|SECRET|PASSWORD|PRIVATE|RPC_URL|API/, any case) is RED unless `PUBLIC_ENV_ALLOWLIST` names file + name + why (stale entries RED). (b) BUILT ARTIFACT: every apps/*/dist (and apps/docs/.next/static) text file is scanned for credential shapes and, in a governed surface, the emitted public env pairs against the same law — RED with file + offset, value redacted (CI re-runs with --require-dist web,verify after pnpm build). (c) WIRING BY EXECUTION: each Vite config is resolved via vite.resolveConfig from the repo cwd with an unlisted var in process.env AND only in a .env file in a separate envDir; RED unless both refuse. Incident 2026-09-30: apps/web read VITE_SOLANA_RPC_URL, its comment told deployers to set a Helius URL there, and `https://mainnet.helius-rpc.com/?api-key=…` shipped in motebit.com/assets/main-*.js; the account was drained to 1M/1M credits and the provider halted every key on it. Browser Solana RPC now goes through services/proxy /v1/solana-rpc (method allowlist, server-held key, per-client + per-/48 + global KV budget). Invariant #170, added 2026-09-30",
    script: "check-no-secrets-in-client-bundles",
  },
  {
    name: "check-fixture-git-env",
    defends:
      "no git child started from scripts/ can act on a repository named by an inherited GIT_* (a hook's GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE; git honours them over cwd — #835, 2026-10-01/02, and three review rounds of spawn shapes a pattern-matcher counted as 'repo root' while a fixture commit landed in the real repo). STRUCTURAL for the gate self-tests: scripts/lib/vitest-scrub-git-env.ts deletes every GIT_* from each vitest worker before any test module loads, so a spawn of ANY syntax inherits a clean env — the gate holds it wired (listed in vitest.config.mts setupFiles, test:gates a plain root `vitest run`, no shadowing root config), its body exactly the import + application of scrubGitEnvInPlace (the canonical isScrubbedGitEnvKey rule cleanEnv reads, in scripts/lib/differential-tree.ts — imported, never copied), and executing it on a probe env leaves exactly what cleanEnv leaves. STATIC, DENY-BY-DEFAULT for every other TS/JS file under scripts/ (TypeScript binder, identifiers resolved to declarations): a git spawn — or one whose command is not statically non-git — is the repo only when its options resolve to `cwd: ROOT` (ROOT itself resolved to this file's repo root) with static git arguments and no -C/--git-dir/--work-tree/clone/init <path>; anything else must pass cleanEnv, trusted by PROVENANCE not name (resolved through the import graph to the differential-tree export, or the registered inlined copy in tamper-runner — INLINED_CLEAN_ENV — which, with the canonical export, is EXECUTED as a canary: no GIT_* may survive); any other cleanEnv is RED; a generic spawn wrapper must scrub itself or be a non-exported function called only with non-git commands. Shell: fixture git after fixture_git_env_scrub. Indirect git (sh -c, fork, execa, pnpm run → git) is not statically examined — covered only structurally inside the gate self-tests. Execution proof: scripts/__tests__/git-env-structural.test.ts. Invariant #172, added 2026-10-01, structural layer 2026-10-04",
    script: "check-fixture-git-env",
  },
  {
    name: "check-service-truth",
    defends:
      'every service\'s role, market exposure and price is stated once and the two hand-written service inventories agree with it. Role/identity/market live in the `motebit` block of each services/<name>/package.json (role ∈ relay | molecule | atom | infrastructure; market ⇒ identity); PRICE is never copied into metadata — it is the literal `LISTING_PRICE = { capabilities, unit_cost, per }` in services/<name>/src/pricing.ts (AST-checked data that cannot read the environment), passed to runMolecule as exactly `pricing: LISTING_PRICE`; the runner alone applies MOTEBIT_UNIT_COST and refuses to boot on a malformed value, and market ⇔ a coded price exists. README.md § Architecture (role bullets + counts) and apps/docs/content/docs/operator/architecture.mdx (services/ tree, § Services table, counts) must name every service exactly once, under its metadata role, with the coded price (`$X/<unit>`, "unpriced" for a 0 default, no price for a non-listing service); counts bound to a role word derive-match; the retired label "glue" is refused. Born 2026-10-05: README said web-search $0.05/request and read-url unpriced, architecture.mdx said $0.003 and $0.002, the code said $0.05 and 0; proxy was "glue" and embed (no identity, no MCP listing) an atom. Aperture: these two docs vs metadata + coded defaults — not deployed listings, prod MOTEBIT_UNIT_COST overrides, or other docs pages. Invariant #173, added 2026-10-05',
    script: "check-service-truth",
  },
  {
    name: "check-identity-authority-inventory",
    defends:
      "the committed identity-authority census (`docs/design/identity-authority-inventory.generated.md`, produced by `scripts/inventory-identity-authority.ts`) matches the code it describes. The census lists every writer of identity-keyed state, the columns it assigns, and the weakest door that reaches it; a new authority writer must surface as a census diff in review even before `check-identity-authority-writers` names it. A stale census is the one way that diff never appears, so it fails with the changed lines and the re-run command. Proves freshness, never completeness — the aperture is the census's SCAN_ROOTS, printed on success. Design: `docs/design/identity-authority-writers.md` §4 item 5 (Inc 0), invariants I1/I2.",
    script: "check-identity-authority-inventory",
  },
  {
    name: "check-codeowners-authority",
    defends:
      "`.github/CODEOWNERS` gates exactly the paths that carry authority — founder review where authority lives, CI-only everywhere else. Agents act as a separate GitHub identity with write access; a ruleset requiring code-owner review is only as good as the file behind it. Two failure shapes: a catch-all `*` rule (every PR, typos included, waits on the owner) and a missing rule (a money or identity door merges on CI alone). NO THIRD REGISTRY — the required set is derived from existing sources of truth: each `MONEY_IDENTITY_PATH` package's non-test `src/` files and `package.json` (`scripts/money-identity-path.ts`), every file `check-identity-authority-writers` registers as a write site into its `AUTHORITY_TABLES` (read by AST), every workspace source file `check-money-authority` reads by path (read by AST), plus CODEOWNERS itself and this gate. Each must be decided by a rule owned by `@hakimlabs` under GitHub semantics (last match wins, directory patterns — `scripts/lib/codeowners.ts`), and no rule may be a catch-all. Hand-chosen authority doors no gate tracks live only in CODEOWNERS with why-comments.",
    script: "check-codeowners-authority",
  },
  {
    name: "check-signed-text-wellformed",
    defends:
      "every signer that signs canonical JSON goes through the guarded canonicalizer `canonicalJsonForSigning` (packages/crypto/src/signing.ts), which refuses — throws `UnpairedSurrogateError` — a body holding an unpaired UTF-16 surrogate in any string value or object key at any depth, embedded child receipts included (no UTF-8 form, spec/execution-ledger-v1.md §11.4); repair stays at the text's source (toWellFormedText / truncateWellFormed), verifiers keep `canonicalJson` so old receipts still verify. AST scan of packages/, services/, apps/ for every call of ed25519Sign / signBySuite / an imported `sign` alias: the enclosing function must call the guard or hand it to a bytes helper; unguarded canonicalJson/canonicalSha256 bytes, or bytes untraceable from the signing function, are RED unless a documented non-JCS signer (JWT payload, identity-file YAML) or a count-pinned OUTSIDE_LANE debt (money-record signers, relay, runtime ledger digests, identity-file guardian attestation). The static companion of the payment-receipt well-formed-text harness (docs/design/payment-receipt-wellformed-stop-condition.md §3, rule 3). Invariant #176, added 2026-10-11",
    script: "check-signed-text-wellformed",
  },
  {
    name: "check-third-party-tx-signing",
    defends:
      "no code signs, or hands to a signer, a Solana transaction or message DECODED from external bytes, nor signs or broadcasts raw bytes decoded from a network value, outside a module in VALIDATOR_MODULES (EMPTY by design). Born 2026-11-14: packages/wallet-solana/src/jupiter.ts deserialized a swap transaction returned by Jupiter's HTTP API, signed it with the identity keypair and broadcast it, inspecting nothing; the swaps now refuse (`refuseJupiterSwap`). TypeScript-AST taint scan of packages/, services/, apps/ (tests excluded): values decoded by VersionedTransaction/VersionedMessage/MessageV0 `.deserialize`, Transaction/Message `.from`, `Transaction.populate` or the @solana/kit decoders (through import, `const`, `require`, member and destructured aliases, functions that return them, callbacks and object fields) may be read but never reach `tx.sign/partialSign/addSignature`, a wallet/web3.js/kit transaction signer (incl. modifyAndSignTransactions, signAndSendTransactions), a raw byte signer (nacl, sodium crypto_sign_detached, …) in the decoding function, or any function — destructured parameters and anonymous default exports included — whose parameter reaches a transaction signer; network values (fetch, .json(), .arrayBuffer(), …) decoded to bytes (Buffer.from(v, 'base64'|'hex'), base64/bs58 decode, a binary body) may not reach a byte signer, a transaction signer or sendRawTransaction in the same function. NOT CAUGHT, printed on every pass: a transaction built locally from third-party-supplied instructions (Jupiter /swap-instructions JSON → new TransactionInstruction → new Transaction().add(ix).sign) is indistinguishable from a local build and passes; also computed members, re-bound methods, taint carried by mutation or class fields, raw bytes crossing a function boundary, non-fetch network sources, .js sources. Invariant #179, added 2026-11-14",
    script: "check-third-party-tx-signing",
  },
  {
    name: "check-molecule-spend-containment",
    defends:
      "a first-party molecule's wallet rails sign only for ONE constant, and that constant is devnet USDC — so no env or secret configuration of a runMolecule process yields a signed mainnet-USDC transfer, and lifting that is a reviewed edit, never a refactor's side effect. Born 2026-11-14: Clerk (DRY_RUN=0 + a funded wallet) and Research (an RPC URL + a deposit) could be armed to spend mainnet USDC by configuration alone, under a self-issued grant verified against an empty revocation set, and the earnings sweep was a third signer in every molecule. TypeScript-AST scan (tests excluded) of packages/wallet-solana/src/constants.ts, packages/molecule-runner/src and every services/<svc>/src that imports @motebit/molecule-runner: (1) USDC_MINT_DEVNET / USDC_MINT_MAINNET are the pinned mints; (2) MOLECULE_SPENDABLE_MINTS is declared once, as Object.freeze([USDC_MINT_DEVNET]) with that name imported from @motebit/wallet-solana, never reassigned and never bound a second time (no parameter / destructured / import shadow), and assertMoleculeRailContained and createMoleculeWalletRail are each exactly one top-level function declaration that nothing rebinds; (3) every createSolanaWalletRail( in the runner passes `spendableMints: MOLECULE_SPENDABLE_MINTS` with no spread after it, and the runner constructs no rail or adapter another way; (4) defaultCreateMoneyRuntime (money-execution rail) and runMolecule (earnings-sweep rail) obtain their rails from createMoleculeWalletRail( and call assertMoleculeRailContained( on the rail they hold on THE RAIL the preceding statement declares — a bare assertMoleculeRailContained(x, …); statement directly after const x = createSolanaWalletRail({…}) (the factory) or const x = <override> ?? createMoleculeWalletRail({…}) (a holder), naming that x, outside any try; every declaration that obtains a rail any other way than a direct createMoleculeWalletRail(…) call must be checked by its own name, and the override it reads (walletOverride, createSweepWallet) may be mentioned nowhere else in the function. NOT counted: a check that is the single statement of an if, inside a ternary or a logical operator, in a try, on a different rail or expression, or separated from the declaration. COUNTED whatever guards it: a check in a BLOCK that also holds the declaration (the sweep check legitimately sits inside the if block that runs only when a sweep is configured) — the gate does not follow that guard; (5) no molecule service names a rail constructor, an RPC adapter or the runner's rail overrides — as an identifier or as a string equal to the name (quoted or computed key, element access) — or imports @motebit/wallet-solana / @solana/web3.js. NOT CAUGHT, printed on every pass: aliases / re-exports under another name, a forbidden name assembled at run time, control flow the gate does not follow (the guard of a block holding a counted check, a return or throw inside the rail-building statement), data flow beyond the checked name (the gate does not prove the rail later handed to the runtime IS the checked variable), the opaque runtime an injected createMoneyRuntime test adapter returns (the runner cannot inspect it; rule 5 keeps it out of services), a transfer signed with no wallet rail at all, and the ENFORCEMENT itself (the rail and adapter refusals and the runtime's early return are proven by tests and scripts/tampers/molecule-spend-containment.ts). Invariant #180, added 2026-11-14",
    script: "check-molecule-spend-containment",
  },
  {
    name: "check-cli-operator-token-reader",
    defends:
      "the `motebit` CLI reads the relay operator (master) token in ONE module (apps/cli/src/relay-operator-token.ts), which returns it only for the relay URL it is bound to (`motebit relay bind-token`) — so a new direct read of `--sync-token` / MOTEBIT_API_TOKEN / MOTEBIT_SYNC_TOKEN cannot send relay A's master token to relay B again. Born 2026-11-19: the token names no relay, ten read sites paired it with whatever URL the invocation resolved, and every one of them was green. Four rules over non-test apps/cli/src: no source named outside the module and args.ts (identifier or string, comments excepted); `bindOperatorToken` named by one handler; `resolveRelayApiToken` and the `@motebit/relay` import confined to subcommands/relay.ts. States its blind spot (a whole-config pass-through) on every pass",
    script: "check-cli-operator-token-reader",
  },
  {
    name: "check-desktop-no-operator-token",
    defends:
      "the desktop app holds no relay operator (master) token: no desktop source reads the key-store slot `sync_master_token` and no desktop request carries the token, so it cannot be sent to whatever relay URL is current (a Connect-typed URL, a URL the CLI wrote into the shared config.json). Desktop authenticates to every relay as the device, with tokens minted from its own key; operator work is the CLI's. Scans every non-test file under apps/desktop/src and apps/desktop/src-tauri/src (TypeScript by AST, Rust with comments stripped, anything else as raw text): no identifier and no string, template or regex contains `master` in any case (comments excepted; no exemption list), and no production file imports from __tests__/. NOT CAUGHT, printed on every pass: a key built at run time from fragments (held by the shared key-store stand-in apps/desktop/src/__tests__/operator-slot-guard.ts, which fails any test that reads the slot), a read from inside a package through the injected key-store adapter (none exists), build output. Invariant #182, added 2026-11-20",
    script: "check-desktop-no-operator-token",
  },
  {
    name: "check-runtime-single-relay-binding",
    defends:
      "the runtime holds ONE delegation relay binding (MotebitRuntime._relayBinding), and no delegation manager, config, property or module variable holds a relay URL, token source or relay key of its own — so a relay switch or Disconnect cannot leave a delegation call on the previous relay. Born 2026-11-22 (design runtime-relay-binding rev 6, part 4a): the relay lived in five holders that rebound differently (the tools' closures captured from enableInteractiveDelegation(config) and the credential submitter, the task-query coordinates, the granted-spend coordinates, the tap manager's config, a capabilities fetcher over a surface's bootstrap URL). Type-checked over packages/runtime/src only: (T1) InteractiveDelegationConfig, InvokeCapabilityConfig (if declared), RelayCapabilitiesFetcherConfig and every constructor and method parameter of InteractiveDelegationManager / InvokeCapabilityManager carry no member named syncUrl / relayUrl / baseUrl / discoveryUrl / relayPublicKey / relayPublicKeyHex / authToken (through aliases, Pick<>, unions, nullables; arrays, records and maps not entered); (T2) no class property or module variable in motebit-runtime / interactive-delegation / invoke-capability has such a type, except _relayBinding; (T3) no .ts/.tsx file repo-wide, tests included, calls enableInteractiveDelegation / disableInteractiveDelegation / enableInvokeCapability; (T4) both managers, their constructors, the binding field and the fetcher config exist. NOT CAUGHT, printed on every pass: any/unknown or another package's types, holders in other runtime files, closure capture not through a manager-method parameter, a surface that forgets unbindRelay (held by the surface tests), run-time-assembled names. Invariant #183, added 2026-11-22",
    script: "check-runtime-single-relay-binding",
  },
  {
    name: "check-cli-keyed-sync",
    defends:
      "a CLI with no sync key builds no relay sync transport: every `HttpEventStoreAdapter`, `HttpPlanSyncAdapter`, `HttpConversationSyncAdapter` and `WebSocketEventStoreAdapter` in apps/cli/src is constructed inside the keyed factory (apps/cli/src/relay-sync-socket.ts), in an exported function that returns null when `opts.encKey` is absent. Until 2026-11-30 a keyless CLI (no passphrase, a failed decrypt) fell back to raw transports at seven sites — the event transport, plan sync, the REPL's event remote, the delegate push, the daemon's HTTP fallback and socket, serve, and the REPL's /sync — so everything it wrote reached the relay in plaintext. Now it prints `sync paused: unlock the identity to enable encrypted sync` and runs offline, and the daemon holds no socket. Nothing fails when a new door builds a raw adapter: the push succeeds and the tests pass. Invariant #184, added 2026-11-30",
    script: "check-cli-keyed-sync",
  },
  {
    name: "check-peer-memory-write-chokepoint",
    defends:
      'a remote or peer caller\'s memory write has ONE door, MotebitRuntime.storePeerMemory (fixed peer governance floor, PERSISTENT only, hard-coded peer_agent, reason-free refusal value): mcp-server holds no graph-mutating name, exactly four peer-write definitions exist (three call storePeerMemory, the attached forwarder calls client.act("peer_memory_store")), the "peer_agent" literal appears only in storePeerMemory / turnMemorySource / the registry declarations, and every formMemory / consolidateAndForm / formMemoriesFromCandidates / supersedeMemoryByNodeId use outside memory-graph sits under an exact-count file#enclosingDeclaration allowlist (TypeScript AST). Born from #956: the service path wrote a stranger\'s motebit_remember content into the owner\'s graph with no governor (an AWS key or an injection stored at 0.7). Invariant #185, added 2026-12-22',
    script: "check-peer-memory-write-chokepoint",
  },
];

interface Result {
  gate: Gate;
  ok: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
}

/**
 * Run one gate as a child process and buffer its output. Buffering
 * (instead of inheriting stdio) is what makes parallel execution
 * readable: interleaved stdout from N gates would be chaos; instead we
 * capture each gate's output and flush it atomically after the gate
 * completes, preserving the sequential look of the single-gate era.
 */
function runGateAsync(gate: Gate, file: string): Promise<Result> {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    // What `pnpm --silent run <script> [-- args]` ran, minus the pnpm → npx
    // launch chain: the same file, argv and inherited env, from the repo root.
    const child = spawn(TSX_BIN, gateArgv(file, gate.args), {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf-8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf-8");
    });
    child.on("close", (code) => {
      const durationMs = Date.now() - started;
      const ok = code === 0;
      resolvePromise({ gate, ok, durationMs, stdout, stderr });
    });
    child.on("error", () => {
      const durationMs = Date.now() - started;
      resolvePromise({ gate, ok: false, durationMs, stdout, stderr });
    });
  });
}

/**
 * Bounded-concurrency runner — caps parallel gate processes at `limit`
 * so a 29-gate sweep on a 4-core CI runner doesn't thrash. Preserves the
 * input order in the returned results so the summary reads predictably.
 * Flushes each gate's captured output as it completes (not strictly in
 * order — operators see "X gate just finished" feedback; the final
 * summary is what's ordered).
 *
 * Launch order is longest-first from the committed timing hint
 * (`scripts/gate-timing-hint.json`; a gate with no hint starts first), so the
 * slowest gates don't start last and set the wall time alone. Order only —
 * it never changes which gates run or how they are judged.
 */
async function runGatesConcurrent(
  gates: ReadonlyArray<Gate>,
  files: ReadonlyMap<string, string>,
  limit: number,
): Promise<Result[]> {
  const results: Result[] = new Array(gates.length);
  const order = longestFirst(
    gates.map((g) => g.name),
    readTimingHint(ROOT),
  );
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (true) {
      const k = nextIndex++;
      if (k >= order.length) return;
      const i = order[k]!;
      const gate = gates[i]!;
      const result = await runGateAsync(gate, files.get(gate.script)!);
      results[i] = result;
      // Flush the gate's output atomically so parallel gates don't
      // interleave mid-line. Stderr-before-stdout matches the
      // single-gate era's ordering (description printed first, then
      // the check's ✓/✗ line).
      if (result.stderr) process.stderr.write(result.stderr);
      if (result.stdout) process.stdout.write(result.stdout);
    }
  }

  const workers = Array.from({ length: Math.max(1, Math.min(limit, gates.length)) }, worker);
  await Promise.all(workers);
  return results;
}

/**
 * Assert every `check-*` script in root package.json is either a gate or
 * explicitly excluded. Catches the drift where a new defense is added
 * to package.json but forgotten here (and therefore in CI).
 */
function assertRegistryCompleteness(): void {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, "package.json"), "utf-8")) as {
    scripts: Record<string, string>;
  };
  const declared = new Set(Object.keys(pkg.scripts).filter((k) => k.startsWith("check-")));
  const accounted = new Set<string>([
    ...GATES.map((g) => g.script),
    ...Object.keys(EXCLUDED_CHECKS),
  ]);

  const unaccounted = [...declared].filter((c) => !accounted.has(c));
  if (unaccounted.length > 0) {
    process.stderr.write(
      `\nerror: ${unaccounted.length} check-* script(s) in package.json are neither registered as gates nor explicitly excluded:\n`,
    );
    for (const script of unaccounted) {
      process.stderr.write(`  - ${script}\n`);
    }
    process.stderr.write(
      `\nAdd each to GATES (if hard-fail CI) or to EXCLUDED_CHECKS with a reason (if soft/context-scoped).\n`,
    );
    process.exit(2);
  }
}

async function main(): Promise<void> {
  // Exclusive with the effectiveness probes: they mutate real files while
  // they run, and a gate reading one mid-probe reports a planted violation
  // as real (scripts/lib/probe-lock.ts). Released on exit.
  acquireGateLock(ROOT, "pnpm check");
  // Drain any orphan gate-probe files before running production
  // gates. See `drainStaleProbes` for why this lives here and not
  // only in `check-gates-effective`.
  drainStaleProbes();
  assertRegistryCompleteness();
  // Fail closed before any gate runs: every gate must resolve to a tsx file.
  const files = resolveGateFiles(
    ROOT,
    GATES.map((g) => g.script),
  );

  // Concurrency ceiling — match the runner's reported parallelism but
  // cap at 8 so a big-ci-box doesn't spawn 32 tsx processes that
  // contend for disk I/O.
  const limit = Math.min(8, availableParallelism());
  const results = await runGatesConcurrent(GATES, files, limit);
  const failed = results.some((r) => !r.ok);

  if (process.argv.includes("--write-timing-hint")) {
    const hint = Object.fromEntries(results.map((r) => [r.gate.name, r.durationMs]));
    writeFileSync(resolve(ROOT, TIMING_HINT_FILE), `${JSON.stringify(hint, null, 2)}\n`);
  }

  // Summary
  process.stderr.write("\n─── Drift defense summary ───\n");
  for (const { gate, ok, durationMs } of results) {
    const status = ok ? "✓" : "✗";
    process.stderr.write(`  ${status} ${gate.name.padEnd(30)} ${durationMs}ms\n`);
  }

  if (failed) {
    const failures = results.filter((r) => !r.ok);
    process.stderr.write(`\n─── ${failures.length} drift defense(s) failed ───\n`);
    for (const { gate } of failures) {
      // Print the intent (defends) the JSDoc promised is "shown when the gate
      // fails" — it wasn't, until now. The repair instruction (canonical source
      // + the exact fix) is in the gate's own output flushed above; every gate
      // is held to emitting one by check-gates-effective's repair-instruction
      // contract (scripts/lib/gate-report.ts).
      process.stderr.write(`\n  ✗ ${gate.name}\n    defends: ${gate.defends}\n`);
    }
    process.stderr.write(
      `\nEach failing gate printed a repair instruction above — the canonical source and the ` +
        `exact fix. Scroll up to that gate's own ✗ output.\n`,
    );
    process.exit(1);
  }

  process.stderr.write(`\nAll ${GATES.length} drift defenses passed.\n`);
}

main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  process.stderr.write(`\ncheck runner crashed: ${msg}\n`);
  process.exit(2);
});
