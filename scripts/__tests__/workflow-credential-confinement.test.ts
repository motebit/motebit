/**
 * workflow-credential-confinement — a deploy, release, provider or mobile
 * credential is reachable only from a job that declares the environment it
 * belongs to.
 *
 * The defect class: these credentials were repo-level secrets, and the jobs
 * that read them declared no environment, so workflow code pushed to ANY ref
 * could read them (design: release-branch authority boundary rev 3 + 3.1,
 * §I1/§I5, F1/F4/F5/F6). Moving a secret into an environment whose
 * deployment policy admits only `main` closes that door only when every
 * consumer declares the environment — a consumer that does not simply reads
 * an empty value. This test is the code half of that move; the environments
 * and their branch policies are GitHub settings this repo cannot read.
 *
 * Rules, over the REAL .github/workflows/*.yml:
 *   (1) every `secrets.<NAME>` for a listed name sits inside a job whose
 *       `environment:` is in that name's allowed set (ALLOWED below);
 *   (2) no workflow-level key (top-level `env:`, or anything else outside
 *       `jobs:`) references a listed name — workflow env reaches every job;
 *   (3) a job in `environment: npm-publish` references no `secrets.` other
 *       than GITHUB_TOKEN (npm publishes by OIDC; that environment holds none).
 *       Aperture: this reads the job's OWN text only. A workflow-level `env:`
 *       the job inherits is not covered by this rule (a LISTED name there is
 *       refused by rule (2); an unlisted one is not) — today release.yml's TURBO_TOKEN /
 *       TURBO_REMOTE_CACHE_SIGNATURE_KEY reach train-publish that way
 *       (unlisted per F5; security-publish blanks them in its own env);
 *   (4) every `actions/create-github-app-token` step is fail-closed: no
 *       `continue-on-error`, no `if:` that could skip it, its job has no
 *       `continue-on-error`, a step before it fails the job with a repair
 *       message when RELEASE_APP_ID (job-level) is empty, and no expression
 *       falls back from its token (`steps.<id>.outputs.token || …`).
 *
 * Fails closed on what it cannot decide offline: an environment name built
 * from an expression, a dynamic secrets read (`secrets[…]`, `toJSON(secrets)`),
 * and `secrets: inherit`. TURBO_* are deliberately NOT listed (F5): ci.yml's
 * and release.yml's workflow-level TURBO blocks are pinned by
 * check-prepush-subset's WORKFLOW_ENV and stay as they are.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WF_DIR = join(ROOT, ".github", "workflows");

const MODEL_KEYS = [
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GOOGLE_API_KEY",
  "GROQ_API_KEY",
  "DEEPSEEK_API_KEY",
] as const;

/** Listed secret → the environments a job reading it may declare. */
const ALLOWED: Record<string, readonly string[]> = {
  FLY_API_TOKEN: ["production", "deploy"],
  APP_ID: ["automation"],
  APP_PRIVATE_KEY: ["automation"],
  EXPO_TOKEN: ["mobile-release"],
  ...Object.fromEntries(MODEL_KEYS.map((k) => [k, ["automation"]])),
};
/** Every VERCEL_* name (today TOKEN, ORG_ID, PROJECT_ID, WEB_PROJECT_ID) belongs in `deploy`. */
function allowedFor(name: string): readonly string[] | undefined {
  if (name.startsWith("VERCEL_")) return ["deploy"];
  return ALLOWED[name];
}

const SECRET_REF = /\bsecrets\s*\.\s*([A-Za-z_][A-Za-z0-9_]*)/gi;
const DYNAMIC_SECRETS = /\bsecrets\s*\[|toJSON\(\s*secrets\s*\)/i;
const APP_TOKEN_ACTION = /^actions\/create-github-app-token@/;

type Yaml = Record<string, unknown>;

/** Every string under `node` (keys and values), with its path. */
function strings(node: unknown, path: string, out: { path: string; text: string }[] = []) {
  if (typeof node === "string") out.push({ path, text: node });
  else if (Array.isArray(node)) node.forEach((v, i) => strings(v, `${path}[${i}]`, out));
  else if (node !== null && typeof node === "object")
    for (const [k, v] of Object.entries(node as Yaml)) {
      out.push({ path: `${path}.${k} (key)`, text: k });
      strings(v, `${path}.${k}`, out);
    }
  return out;
}

function refs(text: string): string[] {
  return [...text.matchAll(SECRET_REF)].map((m) => (m[1] as string).toUpperCase());
}

function envNameOf(job: Yaml): string | null {
  const e = job.environment;
  if (e === undefined || e === null) return null;
  const n = typeof e === "string" ? e : (e as Yaml).name;
  return typeof n === "string" ? n : JSON.stringify(n);
}

interface Finding {
  /** file#job → listed secret names it reads */
  consumers: Map<string, Set<string>>;
  violations: string[];
}

/** Read workflow sources ({ file: yaml text }) and return every breach, each with its repair. */
function confinement(sources: Record<string, string>): Finding {
  const violations: string[] = [];
  const consumers = new Map<string, Set<string>>();
  for (const [file, text] of Object.entries(sources)) {
    const doc = (parse(text) ?? {}) as Yaml;
    const jobs = (doc.jobs ?? {}) as Record<string, Yaml>;

    // (2) nothing outside `jobs:` may name a listed secret.
    for (const [key, value] of Object.entries(doc)) {
      if (key === "jobs") continue;
      for (const s of strings(value, key))
        for (const name of refs(s.text))
          if (allowedFor(name))
            violations.push(
              `${file}: workflow-level \`${s.path}\` references secrets.${name}; workflow env ` +
                `reaches every job on every ref. Move it into the env of the one job that uses it, ` +
                `and give that job \`environment: ${allowedFor(name)!.join("|")}\`.`,
            );
    }

    for (const [id, job] of Object.entries(jobs)) {
      const where = `${file}#${id}`;
      const rawEnv = envNameOf(job);
      const env = rawEnv?.toLowerCase() ?? null;
      const all = strings(job, `jobs.${id}`);

      if (all.some((s) => DYNAMIC_SECRETS.test(s.text)))
        violations.push(
          `${where}: reads secrets dynamically (\`secrets[…]\` or \`toJSON(secrets)\`), so which ` +
            `credentials it reaches cannot be decided offline. Name each secret literally.`,
        );
      if (typeof job.secrets === "string" && job.secrets.toLowerCase() === "inherit")
        violations.push(
          `${where}: \`secrets: inherit\` hands every repo secret to the callee. Pass only the ` +
            `secrets the callee needs, by name.`,
        );

      const names = new Set<string>();
      for (const s of all) for (const name of refs(s.text)) names.add(name);

      for (const name of names) {
        const allowed = allowedFor(name);
        if (!allowed) continue;
        consumers.set(where, (consumers.get(where) ?? new Set()).add(name));
        if (rawEnv !== null && rawEnv.includes("${{")) {
          violations.push(
            `${where}: reads secrets.${name} under environment "${rawEnv}", an expression this ` +
              `test cannot decide. Name the environment literally (${allowed.join("|")}).`,
          );
        } else if (env === null || !allowed.includes(env)) {
          violations.push(
            `${where}: reads secrets.${name} in ${env === null ? "no environment" : `environment "${env}"`}; ` +
              `it must be in ${allowed.map((a) => `\`environment: ${a}\``).join(" or ")}, whose ` +
              `deployment policy admits only main.`,
          );
        }
      }

      // (3) the publishing environment holds no secret but GITHUB_TOKEN.
      if (env === "npm-publish")
        for (const name of names)
          if (name !== "GITHUB_TOKEN")
            violations.push(
              `${where}: is in environment npm-publish and reads secrets.${name}. npm publishes by ` +
                `OIDC; that job may use only secrets.GITHUB_TOKEN. Move the work that needs ` +
                `${name} to a job outside npm-publish.`,
            );

      // (4) the App-token mint is fail-closed.
      const steps = (Array.isArray(job.steps) ? job.steps : []) as Yaml[];
      steps.forEach((step, i) => {
        if (typeof step.uses !== "string" || !APP_TOKEN_ACTION.test(step.uses)) return;
        const at = `${where} step ${i} (${String(step.name ?? step.uses)})`;
        if ("continue-on-error" in step)
          violations.push(
            `${at}: the GitHub App token step has \`continue-on-error\`, so a failed mint goes on ` +
              `with an empty token. Remove it.`,
          );
        if ("if" in step)
          violations.push(
            `${at}: the GitHub App token step has \`if: ${String(step.if)}\`, so it can be skipped ` +
              `and the job goes on without the App. Remove the \`if\`; fail in a guard step instead.`,
          );
        if ("continue-on-error" in job)
          violations.push(
            `${where}: a job that mints the App token has \`continue-on-error\`. Remove it.`,
          );
        if ((job.env as Yaml | undefined)?.RELEASE_APP_ID !== "${{ secrets.APP_ID }}")
          violations.push(
            `${where}: mints the App token without a job-level \`RELEASE_APP_ID: \${{ secrets.APP_ID }}\`. ` +
              `Declare it in the job's env (never workflow-level).`,
          );
        const guarded = steps
          .slice(0, i)
          .some(
            (g) =>
              /\benv\.RELEASE_APP_ID\s*==\s*''/.test(String(g.if ?? "")) &&
              /::error\b/.test(String(g.run ?? "")) &&
              /\bexit 1\b/.test(String(g.run ?? "")) &&
              !("continue-on-error" in g),
          );
        if (!guarded)
          violations.push(
            `${at}: no earlier step fails the job when RELEASE_APP_ID is empty. Add one with ` +
              `\`if: env.RELEASE_APP_ID == ''\` that prints a \`::error\` repair message and \`exit 1\`.`,
          );
        if (typeof step.id === "string") {
          const fallback = new RegExp(
            `steps\\.${step.id.replace(/[-]/g, "\\-")}\\.outputs\\.token\\s*\\|\\|`,
          );
          for (const s of all)
            if (fallback.test(s.text))
              violations.push(
                `${where}: \`${s.path}\` falls back from the App token (\`steps.${step.id}.outputs.token || …\`). ` +
                  `Use the App token alone; the guard step already fails the job without it.`,
              );
        }
      });
    }
  }
  return { consumers, violations };
}

const FILES = readdirSync(WF_DIR)
  .filter((f) => /\.ya?ml$/.test(f))
  .sort();
const REAL = confinement(
  Object.fromEntries(FILES.map((f) => [f, readFileSync(join(WF_DIR, f), "utf8")])),
);

describe("credential confinement over the real workflows", () => {
  it("reads every workflow and finds the consumers it should (aperture)", () => {
    expect(FILES.length).toBeGreaterThanOrEqual(20);
    const seen = new Set([...REAL.consumers.values()].flatMap((s) => [...s]));
    for (const name of [
      "FLY_API_TOKEN",
      "VERCEL_TOKEN",
      "VERCEL_ORG_ID",
      "VERCEL_PROJECT_ID",
      "VERCEL_WEB_PROJECT_ID",
      "APP_ID",
      "APP_PRIVATE_KEY",
      "EXPO_TOKEN",
      ...MODEL_KEYS,
    ])
      expect(seen, name).toContain(name);
    const fly = [...REAL.consumers].filter(([, s]) => s.has("FLY_API_TOKEN")).map(([j]) => j);
    // 7 molecule deploys (production) + 6 others (deploy).
    expect(fly.length).toBeGreaterThanOrEqual(13);
    expect([...REAL.consumers.keys()]).toEqual(
      expect.arrayContaining([
        "deploy-sync.yml#deploy",
        "deploy-web.yml#deploy",
        "deploy-proxy.yml#deploy",
        "provider-probe.yml#probe",
        "model-catalog-drift.yml#drift",
        "intelligence-parity-bench.yml#bench",
        "release-mobile.yml#build-mobile",
        "release.yml#release",
        "release-train.yml#merge-version-packages-pr",
      ]),
    );
  });

  it("no workflow breaks a confinement rule", () => {
    expect(REAL.violations).toEqual([]);
  });

  it("the App key is read only by the two jobs that author on the App's behalf", () => {
    const app = [...REAL.consumers]
      .filter(([, s]) => s.has("APP_ID") || s.has("APP_PRIVATE_KEY"))
      .map(([j]) => j)
      .sort();
    expect(app).toEqual(["release-train.yml#merge-version-packages-pr", "release.yml#release"]);
  });
});

describe("each rule bites (synthetic workflows)", () => {
  const v = (body: string) => confinement({ "w.yml": `on: push\n${body}` }).violations;
  const job = (env: string, line: string) =>
    `jobs:\n  j:\n    runs-on: x\n${env ? `    environment: ${env}\n` : ""}    steps:\n      - run: echo\n        env:\n          X: ${line}\n`;

  it("(1) a listed secret in no environment, or the wrong one, is refused; the right one passes", () => {
    expect(v(job("", "${{ secrets.FLY_API_TOKEN }}"))[0]).toMatch(
      /w\.yml#j: reads secrets\.FLY_API_TOKEN in no environment/,
    );
    expect(v(job("automation", "${{ secrets.FLY_API_TOKEN }}"))).toHaveLength(1);
    expect(v(job("deploy", "${{ secrets.FLY_API_TOKEN }}"))).toEqual([]);
    expect(v(job("production", "${{ secrets.FLY_API_TOKEN }}"))).toEqual([]);
    expect(v(job("production", "${{ secrets.VERCEL_TOKEN }}"))).toHaveLength(1);
    expect(v(job("deploy", "${{ secrets.VERCEL_SOMETHING_NEW }}"))).toEqual([]);
    expect(v(job("deploy", "${{ secrets.ANTHROPIC_API_KEY }}"))).toHaveLength(1);
    expect(v(job("automation", "${{ secrets.GROQ_API_KEY }}"))).toEqual([]);
    expect(v(job("automation", "${{ secrets.EXPO_TOKEN }}"))).toHaveLength(1);
    expect(v(job("mobile-release", "${{ secrets.EXPO_TOKEN }}"))).toEqual([]);
    expect(v(job("", "${{ secrets.TURBO_TOKEN }}"))).toEqual([]);
  });

  it("(1) names and environments compare case-insensitively; the object form is read", () => {
    expect(v(job("", "${{ secrets.fly_api_token }}"))).toHaveLength(1);
    expect(v(job("Deploy", "${{ secrets.fly_api_token }}"))).toEqual([]);
    const obj = `jobs:\n  j:\n    runs-on: x\n    environment:\n      name: automation\n      url: u\n    env:\n      K: \${{ secrets.OPENAI_API_KEY }}\n`;
    expect(v(obj)).toEqual([]);
    expect(v(obj.replace("automation", "staging"))).toHaveLength(1);
  });

  it("(1) a reference anywhere in the job counts (with:, if:, job env, a key)", () => {
    const withRef = `jobs:\n  j:\n    runs-on: x\n    steps:\n      - uses: a/b@v1\n        with:\n          token: \${{ secrets.EXPO_TOKEN }}\n`;
    expect(v(withRef)).toHaveLength(1);
    const jobEnv = `jobs:\n  j:\n    runs-on: x\n    env:\n      A: \${{ secrets.APP_ID }}\n    steps: []\n`;
    expect(v(jobEnv)).toHaveLength(1);
  });

  it("(1) an expression environment fails closed", () => {
    expect(v(job("${{ inputs.env }}", "${{ secrets.FLY_API_TOKEN }}"))[0]).toMatch(
      /an expression this test cannot decide/,
    );
  });

  it("(2) a workflow-level env naming a listed secret is refused; TURBO_* is not listed", () => {
    const top = `env:\n  RELEASE_APP_ID: \${{ secrets.APP_ID }}\njobs:\n  j:\n    runs-on: x\n    environment: automation\n    steps: []\n`;
    expect(v(top)[0]).toMatch(
      /w\.yml: workflow-level `env\.RELEASE_APP_ID` references secrets\.APP_ID/,
    );
    const turbo = `env:\n  TURBO_TOKEN: \${{ secrets.TURBO_TOKEN }}\njobs:\n  j:\n    runs-on: x\n    steps: []\n`;
    expect(v(turbo)).toEqual([]);
  });

  it("(3) an npm-publish job may read only GITHUB_TOKEN", () => {
    expect(v(job("npm-publish", "${{ secrets.GITHUB_TOKEN }}"))).toEqual([]);
    const tt = v(job("npm-publish", "${{ secrets.TURBO_TOKEN }}"));
    expect(tt).toHaveLength(1);
    expect(tt[0]).toMatch(/npm-publish and reads secrets\.TURBO_TOKEN/);
    // A listed name there breaks (1) and (3).
    expect(v(job("npm-publish", "${{ secrets.APP_ID }}"))).toHaveLength(2);
  });

  it("dynamic secret reads and secrets: inherit fail closed", () => {
    expect(v(job("deploy", "${{ secrets[format('{0}', 'X')] }}"))[0]).toMatch(/dynamically/);
    expect(v(job("deploy", "${{ toJSON(secrets) }}"))[0]).toMatch(/dynamically/);
    const inherit = `jobs:\n  j:\n    uses: ./.github/workflows/x.yml\n    secrets: inherit\n`;
    expect(v(inherit)[0]).toMatch(/secrets: inherit/);
  });

  describe("(4) the App-token mint", () => {
    const GUARD = `      - name: guard\n        if: env.RELEASE_APP_ID == ''\n        run: |\n          echo "::error::set APP_ID"\n          exit 1\n`;
    const MINT = `      - name: mint\n        id: app-token\n        uses: actions/create-github-app-token@abc # v3\n        with:\n          app-id: \${{ secrets.APP_ID }}\n          private-key: \${{ secrets.APP_PRIVATE_KEY }}\n`;
    const USE = `      - run: x\n        env:\n          T: \${{ steps.app-token.outputs.token }}\n`;
    const make = (
      steps: string,
      extra = "",
      envBlock = "    env:\n      RELEASE_APP_ID: ${{ secrets.APP_ID }}\n",
    ) =>
      `jobs:\n  r:\n    runs-on: x\n    environment: automation\n${extra}${envBlock}    steps:\n${steps}`;

    it("passes when guarded, unconditional, and used without fallback", () => {
      expect(v(make(GUARD + MINT + USE))).toEqual([]);
    });
    it("refuses continue-on-error on the step or the job", () => {
      expect(v(make(GUARD + MINT + "        continue-on-error: true\n" + USE))[0]).toMatch(
        /has `continue-on-error`, so a failed mint/,
      );
      expect(v(make(GUARD + MINT + USE, "    continue-on-error: true\n"))[0]).toMatch(
        /a job that mints the App token has `continue-on-error`/,
      );
    });
    it("refuses an if: that could skip the mint", () => {
      const skippable = MINT.replace(
        "        id:",
        "        if: env.RELEASE_APP_ID != ''\n        id:",
      );
      expect(v(make(GUARD + skippable + USE))[0]).toMatch(/can be skipped/);
    });
    it("refuses a missing guard, a guard after the mint, or a guard that does not exit", () => {
      expect(v(make(MINT + USE))[0]).toMatch(/no earlier step fails the job/);
      expect(v(make(MINT + GUARD + USE))[0]).toMatch(/no earlier step fails the job/);
      expect(v(make(GUARD.replace("exit 1", "exit 0") + MINT + USE))[0]).toMatch(
        /no earlier step fails the job/,
      );
    });
    it("refuses a missing job-level RELEASE_APP_ID", () => {
      expect(v(make(GUARD + MINT + USE, "", ""))[0]).toMatch(/without a job-level `RELEASE_APP_ID/);
    });
    it("refuses a fallback from the App token to GITHUB_TOKEN", () => {
      const fb = USE.replace(
        "steps.app-token.outputs.token }}",
        "steps.app-token.outputs.token || secrets.GITHUB_TOKEN }}",
      );
      expect(v(make(GUARD + MINT + fb))[0]).toMatch(/falls back from the App token/);
    });
  });
});
