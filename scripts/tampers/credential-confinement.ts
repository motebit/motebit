/**
 * Tamper checks for "a deploy, release, provider or mobile credential is
 * reachable only from a job in its main-only environment" (design:
 * release-branch authority boundary rev 3 + 3.1, §I5, F1/F4/F6).
 *
 * Sites: every consumer job's `environment:` (6 FLY jobs + deploy-web +
 * deploy-proxy in `deploy`; the three model-key jobs, release.yml `release`
 * and release-train in `automation`; release-mobile in `mobile-release`); the
 * removed workflow-level RELEASE_APP_ID (F6); the fail-closed App mint — no
 * continue-on-error, no skip-if, a guard step, no GITHUB_TOKEN fallback (F4);
 * and train-publish (npm-publish) minting no App token (F1).
 *
 * Each entry reverts one of these and must turn
 * scripts/__tests__/workflow-credential-confinement.test.ts red.
 *
 *   node scripts/tampers/credential-confinement.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TEST = "scripts/__tests__/workflow-credential-confinement.test.ts";
const RED = "credential confinement over the real workflows no workflow breaks a confinement rule";
const WF = (f: string) => `.github/workflows/${f}`;

const dropEnv = (file: string, env: string): TamperEntry => ({
  name: `${file}: consumer job loses environment: ${env}`,
  edits: [{ file: WF(file), from: `    environment: ${env}\n`, to: "" }],
  test: TEST,
  red: RED,
});

const TAMPERS: TamperEntry[] = [
  dropEnv("deploy-sync.yml", "deploy"),
  dropEnv("deploy-sync-staging.yml", "deploy"),
  dropEnv("deploy-archetype-staging.yml", "deploy"),
  dropEnv("deploy-browser-sandbox.yml", "deploy"),
  dropEnv("deploy-embed.yml", "deploy"),
  dropEnv("deploy-freshness.yml", "deploy"),
  dropEnv("deploy-web.yml", "deploy"),
  dropEnv("deploy-proxy.yml", "deploy"),
  dropEnv("provider-probe.yml", "automation"),
  dropEnv("model-catalog-drift.yml", "automation"),
  dropEnv("intelligence-parity-bench.yml", "automation"),
  dropEnv("release-mobile.yml", "mobile-release"),
  dropEnv("release.yml", "automation"),
  dropEnv("release-train.yml", "automation"),
  {
    name: "release.yml: workflow-level RELEASE_APP_ID restored (F6)",
    edits: [
      {
        file: WF("release.yml"),
        from: "  TURBO_REMOTE_CACHE_SIGNATURE_KEY: ${{ secrets.TURBO_REMOTE_CACHE_SIGNATURE_KEY }}\n",
        to: "  TURBO_REMOTE_CACHE_SIGNATURE_KEY: ${{ secrets.TURBO_REMOTE_CACHE_SIGNATURE_KEY }}\n  RELEASE_APP_ID: ${{ secrets.APP_ID }}\n",
      },
    ],
    test: TEST,
    red: RED,
  },
  {
    name: "release-train.yml: workflow-level RELEASE_APP_ID restored (F6)",
    edits: [
      {
        file: WF("release-train.yml"),
        from: "permissions:\n  contents: read\n",
        to: "env:\n  RELEASE_APP_ID: ${{ secrets.APP_ID }}\n\npermissions:\n  contents: read\n",
      },
    ],
    test: TEST,
    red: RED,
  },
  {
    name: "release.yml: App mint regains continue-on-error (F4)",
    edits: [
      {
        file: WF("release.yml"),
        from: "        id: app-token\n        uses:",
        to: "        id: app-token\n        continue-on-error: true\n        uses:",
      },
    ],
    test: TEST,
    red: RED,
  },
  {
    name: "release-train.yml: App mint regains its skip-if (F4)",
    edits: [
      {
        file: WF("release-train.yml"),
        from: "        id: app-token\n        uses:",
        to: "        id: app-token\n        if: env.RELEASE_APP_ID != ''\n        uses:",
      },
    ],
    test: TEST,
    red: RED,
  },
  {
    name: "release.yml: the fail-closed guard step removed (F4)",
    edits: [
      {
        file: WF("release.yml"),
        from: "        if: env.RELEASE_APP_ID == ''\n",
        to: "        if: false\n",
      },
    ],
    test: TEST,
    red: RED,
  },
  {
    name: "release.yml: Version Packages token falls back to GITHUB_TOKEN again (F4)",
    edits: [
      {
        file: WF("release.yml"),
        from: "          GITHUB_TOKEN: ${{ steps.app-token.outputs.token }}\n",
        to: "          GITHUB_TOKEN: ${{ steps.app-token.outputs.token || secrets.GITHUB_TOKEN }}\n",
      },
    ],
    test: TEST,
    red: RED,
  },
  {
    name: "release-train.yml: merge token falls back to GITHUB_TOKEN again (F4)",
    edits: [
      {
        file: WF("release-train.yml"),
        from: "          GH_TOKEN: ${{ steps.app-token.outputs.token }}\n",
        to: "          GH_TOKEN: ${{ steps.app-token.outputs.token || secrets.GITHUB_TOKEN }}\n",
      },
    ],
    test: TEST,
    red: RED,
  },
  {
    name: "release.yml: train-publish mints the App token again (F1)",
    edits: [
      {
        file: WF("release.yml"),
        from: "    steps:\n      # No GitHub App token in this job:",
        to:
          "    steps:\n      - name: Generate GitHub App token\n        id: app-token\n" +
          "        uses: actions/create-github-app-token@bcd2ba49218906704ab6c1aa796996da409d3eb1 # v3\n" +
          "        with:\n          app-id: ${{ secrets.APP_ID }}\n          private-key: ${{ secrets.APP_PRIVATE_KEY }}\n" +
          "      # No GitHub App token in this job:",
      },
    ],
    test: TEST,
    red: RED,
  },
];

void runTampers(TAMPERS, { root: ROOT });
