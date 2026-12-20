# Motebit Operations Runbook

Last updated: 2026-04-03

Motebit, Inc. This document exists so someone else can take over operations.

---

## 1. Infrastructure Overview

| Service    | Fly.io App           | URL                                  | Region | Volume                      |
| ---------- | -------------------- | ------------------------------------ | ------ | --------------------------- |
| Sync Relay | `motebit-sync`       | `https://relay.motebit.com`          | sjc    | `motebit_data` @ `/data`    |
| Web Search | `motebit-web-search` | `https://motebit-web-search.fly.dev` | sjc    | `web_search_data` @ `/data` |
| Read URL   | `motebit-read-url`   | `https://motebit-read-url.fly.dev`   | sjc    | `read_url_data` @ `/data`   |
| Embed      | `motebit-embed`      | `https://motebit-embed.fly.dev`      | sjc    | none                        |

All services run Node 22 Alpine containers. Health checks at `GET /health` every 15s.

---

## 2. Relay Deployment (`services/relay/`)

### Deploy

```bash
# From repo root
fly deploy -a motebit-sync --config services/relay/fly.toml --dockerfile services/relay/Dockerfile
```

Or use the full automated script:

```bash
./scripts/deploy-money-loop.sh
```

### Drain before deploy (#923 straddle gate)

The `Deploy Sync Relay` workflow (`.github/workflows/deploy-sync.yml`, `deploy` job) runs `services/relay/scripts/straddle-drain.sh` before "Deploy to Fly.io". It runs the census of the RUNNING release over SSH (`flyctl ssh console -a motebit-sync -C "node /app/dist/scripts/straddle-census.js"`), which counts queue entries that are unpinned, priced, relay-custody, not `expired_unclaimed` and unsettled. Such an entry keeps the pre-#923 semantics, and the drain makes sure none is queued when the new semantics start.

- **Clear** (`blocking_count: 0`): the deploy proceeds.
- **Draining:** the census is re-run every 60 s for up to 15 minutes (task TTL 10 min + one 60 s cleanup tick + margin).
- **Stuck:** entries still counted after 15 minutes are listed by `task_id` and state (`claimed-renewing`, `claimed-undetermined`, `answered-unsettled`, `pending`) and the job fails. Re-run later, or resolve them through the existing paths (let the claim settle; `POST /api/v1/admin/allocations/:id/resolve-blocked`; review the undetermined allocation).
- **Fail closed:** an SSH, census or JSON failure fails the step. The census itself refuses (and prints no count) on a wrong database path, a missing table or an unparseable row.
- **Override:** run the workflow by hand (`workflow_dispatch`) with `skip_straddle_drain: true` and a non-blank `skip_straddle_drain_reason`. The reason and a census snapshot are recorded in the step summary. Skipping is safe for holds; the cost is that the counted entries settle with the pre-#923 attribution. The override is refused on a push and without a reason.
- **After the deploy:** the new relay logs `straddle.unpinned_priced_entry_present` at boot with the ids of any such entry still queued (the residual: admitted between the last census and the machine swap, or by a deploy that bypassed the workflow). Read-only; it never blocks boot. A hand-run `fly deploy` (above) skips the drain: run the census yourself first.

### Environment Variables

Set via `fly secrets set -a motebit-sync KEY=VALUE`.

**Strict parsing (money and safety settings).** Every relay variable that moves, prices or caps money, paces a money loop, or is a safety/security switch is parsed exactly at boot; a SET value outside its form refuses to boot with `RelayEnvConfigError` naming the variable and the accepted form — never a silent default. Booleans (`MOTEBIT_EMERGENCY_FREEZE`, `MOTEBIT_ENABLE_DEVICE_AUTH`, `MOTEBIT_ALLOW_PRIVATE_ENDPOINTS`, `MOTEBIT_RELAY_ISSUE_CREDENTIALS`, `MOTEBIT_RELAY_INSECURE_NO_AUTH`, `X402_TESTNET`, `MOTEBIT_FEDERATION_ENABLED`, `MOTEBIT_FEDERATION_AUTO_ACCEPT`, `MOTEBIT_FEDERATION_REQUIRE_DISCOVER_SIGNATURE`): `true`/`1` or `false`/`0` (case-insensitive, trimmed); empty means the default; `yes`, `on`, `y`, `ture` refuse. USD amounts (`MOTEBIT_FREE_CREDIT_USD` ≤ 1000, `MOTEBIT_FREE_CREDIT_DAILY_BUDGET_USD` ≤ 1000000): digits with an optional `.` and up to 6 decimals — no sign, exponent, hex or separators. Rate (`MOTEBIT_PLATFORM_FEE_RATE`): `0` or `0.` plus up to 6 digits, in [0, 1). Counts (`MOTEBIT_FREE_CREDIT_IP_DAILY_CAP` 0–1000000, `MOTEBIT_FEDERATION_MAX_PEERS` 0–10000, `MOTEBIT_*RECONCILIATION_INTERVAL_MS` 1–86400000): digits only. An unset variable keeps its documented default.

| Variable                                                     | Required                 | Default        | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------------------ | ------------------------ | -------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MOTEBIT_API_TOKEN`                                          | Yes                      | --             | Master bearer token for admin API access. The relay refuses to boot when it is unset or empty; `MOTEBIT_RELAY_INSECURE_NO_AUTH=1` (local development only: honoured only under `NODE_ENV=development` or `test`, refused otherwise, unset included) is the only way to start without it                                                                                                                                                                                                             |
| `MOTEBIT_DB_PATH`                                            | Yes (prod)               | `:memory:`     | SQLite database path. Set in `fly.toml` to `/data/motebit.db`                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `MOTEBIT_CORS_ORIGIN`                                        | No                       | --             | Allowed CORS origins (comma-separated)                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `MOTEBIT_ENABLE_DEVICE_AUTH`                                 | No                       | `true`         | Ed25519 device auth. Set `false` to disable                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `MOTEBIT_RELAY_ISSUE_CREDENTIALS`                            | No                       | `false`        | Set `true` to enable relay co-signing of AgentReputationCredentials                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `MOTEBIT_RELAY_KEY_PASSPHRASE`                               | No                       | --             | AES-256-GCM passphrase for relay private key encryption at rest. Omit for plaintext (dev only)                                                                                                                                                                                                                                                                                                                                                                                                      |
| `X402_PAY_TO_ADDRESS`                                        | Yes                      | --             | Platform USDC wallet address for settlement                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `X402_NETWORK`                                               | No                       | `eip155:84532` | CAIP-2 network identifier                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `X402_FACILITATOR_URL`                                       | No                       | --             | x402 facilitator endpoint                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `X402_TESTNET`                                               | No                       | `true`         | Set `false` (or `0`) for mainnet. Unset/empty is testnet; any value other than `true`/`1`/`false`/`0` refuses to boot                                                                                                                                                                                                                                                                                                                                                                               |
| `MOTEBIT_FEDERATION_ENDPOINT_URL`                            | No                       | --             | This relay's public URL for federation peering. Also the URL the relay signs in `/.well-known/motebit.json`: the `motebit` CLI uses the relay's key for paid peer-to-peer only for the URL the relay signs, so leave it set (production signs `https://relay.motebit.com`); `MOTEBIT_FEDERATION_ENABLED=false` keeps federation off without unsigning it                                                                                                                                            |
| `MOTEBIT_FEDERATION_DISPLAY_NAME`                            | No                       | --             | Human-readable relay name for federation                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `STRIPE_SECRET_KEY`                                          | No                       | --             | Stripe billing (both STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET must be set to enable)                                                                                                                                                                                                                                                                                                                                                                                                             |
| `STRIPE_WEBHOOK_SECRET`                                      | No                       | --             | Stripe webhook verification secret                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `STRIPE_CURRENCY`                                            | No                       | --             | Stripe billing currency                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `PORT`                                                       | No                       | `3000`         | HTTP listen port. Set in `fly.toml`                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `NODE_ENV`                                                   | No                       | --             | Set to `production` in `fly.toml`                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `LOG_LEVEL`                                                  | No                       | `info`         | Structured log level: `debug`, `info`, `warn`, `error`                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `SOLANA_RPC_URL`                                             | Conditional              | --             | Master switch for six pipelines: credential / federation-settlement / per-agent-settlement / revocation / transparency-declaration onchain Merkle anchoring + Solana P2P settlement verifier loop + Stripe crypto onramp routes. Set to `https://api.mainnet-beta.solana.com` for free public access. Relay signs memo program submissions with its own Ed25519 identity → Solana address is derivable from the relay pubkey (see Public identifiers below); that address requires SOL for tx fees. |
| `CDP_API_KEY_ID`                                             | Conditional              | --             | Coinbase Developer Platform key ID. Required when `X402_TESTNET=false` (mainnet) — relay fails fast at boot with `X402ConfigError` if unset (per `services/relay/CLAUDE.md` rule 15).                                                                                                                                                                                                                                                                                                               |
| `CDP_API_KEY_SECRET`                                         | Conditional              | --             | CDP key secret. Pairs with `CDP_API_KEY_ID`. JWT-bearer signed per-request by `@coinbase/x402`'s exported `facilitator` config.                                                                                                                                                                                                                                                                                                                                                                     |
| `BRIDGE_API_KEY`                                             | Conditional              | --             | Bridge.xyz orchestration off-ramp API key. **Bridge rail registers in `/health/ready` only when BOTH this AND `BRIDGE_CUSTOMER_ID` are set.**                                                                                                                                                                                                                                                                                                                                                       |
| `BRIDGE_CUSTOMER_ID`                                         | Conditional              | --             | Bridge customer ID (operator-scoped). Currently NOT set in production despite `BRIDGE_API_KEY` being staged — Bridge rail not registered until this is added.                                                                                                                                                                                                                                                                                                                                       |
| `RELAY_PROXY_SECRET`                                         | Required (motebit-cloud) | --             | Shared secret authenticating the proxy's usage **debit** (`POST /api/v1/agents/:id/debit`, header `x-relay-secret`) — the only writer of `fee` rows. MUST equal the Vercel proxy's `RELAY_PROXY_SECRET`. Unset ⇒ the relay refuses to mint proxy tokens (503, `proxy-token.billing_unconfigured`); mismatch ⇒ every debit 401s (`proxy-debit.unauthorized`).                                                                                                                                        |
| `MOTEBIT_FEDERATION_ALLOWED_PEERS`                           | No                       | --             | Comma-separated motebit_id allowlist for federation peers.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `MOTEBIT_FEDERATION_BLOCKED_PEERS`                           | No                       | --             | Comma-separated motebit_id blocklist for federation peers.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `MOTEBIT_FEDERATION_REQUIRE_DISCOVER_SIGNATURE`              | No                       | `false`        | Strict per-hop sender signing on inbound `/federation/v1/discover` (relay-federation@1.3 §4.1). Flip to `true` only after EVERY mesh peer runs the signing producer — see issue #188.                                                                                                                                                                                                                                                                                                               |
| `FEATURED_SKILL_SUBMITTERS`                                  | No                       | --             | Comma-separated motebit_ids whose skills appear featured in `/api/v1/skills`.                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `STRIPE_CLOUD_PRICE_ID`                                      | Conditional              | --             | Stripe price ID for the motebit-cloud subscription product (consumed by `services/relay/src/subscriptions.ts`).                                                                                                                                                                                                                                                                                                                                                                                     |
| `MOTEBIT_TREASURY_RECONCILIATION_INTERVAL_MS`                | No                       | `900000` (15m) | Treasury reconciliation cadence. See `SECRETS.md §9` Phase 1 step 6 for the reconciliation primitive's full doctrine.                                                                                                                                                                                                                                                                                                                                                                               |
| `MOTEBIT_TREASURY_RECONCILIATION_CONFIRMATION_LAG_BUFFER_MS` | No                       | `300000` (5m)  | Reconciliation confirmation-lag buffer — excludes settlements newer than this from the recorded-fee-sum to respect chain reorg horizon.                                                                                                                                                                                                                                                                                                                                                             |

### Public identifiers

NOT secrets — every value here is also exposed via the relay's signed transparency declaration at `https://motebit-sync.fly.dev/.well-known/motebit-transparency.json` or the proxy's `RELAY_PUBLIC_KEY` env. Listed here for one-glance reference.

| Item                                               | Value                                                                      |
| -------------------------------------------------- | -------------------------------------------------------------------------- |
| Relay public key (Ed25519, hex)                    | `11c266f2749a02e1d8507e307f910eca06c5d7f8dfc4504345959099783922b6`         |
| Relay Solana address (base58, derived from pubkey) | `2CKrwjT5aRCyBcenyCVCUm2v5SGRauAcaMdCNwQxkaGd`                             |
| Relay motebit_id                                   | `relay-758b78dc-ef68-4104-b2d6-52966381b064`                               |
| EVM treasury (Base mainnet, hardware wallet)       | `0xee51c5a65c6Fa81c9CC85505884290e90C09D285`                               |
| Fly app                                            | `motebit-sync` (region `sjc`)                                              |
| Public endpoint                                    | `https://motebit-sync.fly.dev` (custom domain `relay.motebit.com` planned) |
| Transparency declaration                           | `https://motebit-sync.fly.dev/.well-known/motebit-transparency.json`       |
| Operator transparency manifest spec                | `motebit-transparency/draft-2026-04-14`                                    |

**Solana memo signer note** (see [`docs/doctrine/settlement-rails.md`](../doctrine/settlement-rails.md) §SolanaWalletRail): the relay's Ed25519 public key doubles as its Solana address by curve coincidence. The SAME private key that signs all relay attestations (receipts, transparency declaration, federation co-witness, credential anchor batches) ALSO signs Solana memo program transactions for the six pipelines listed under `SOLANA_RPC_URL` above. Keep the SOL balance small (hot key); top up rather than over-fund. ~0.01 SOL ≈ ~20,000 memo submissions at 5,000 lamports each. Current funding status lives in `SECRETS.md §7`.

### Health Check

```bash
curl https://relay.motebit.com/health
```

### Logs

```bash
fly logs -a motebit-sync              # Live tail
fly logs -a motebit-sync --no-tail    # Recent logs
```

Logs are structured JSON with correlation IDs (`x-correlation-id` header).

### Database

SQLite in WAL mode on a persistent Fly.io volume at `/data/motebit.db`.

**Backup:**

```bash
# SSH into the machine
fly ssh console -a motebit-sync

# Inside the machine -- use SQLite .backup (safe with WAL)
sqlite3 /data/motebit.db ".backup /data/motebit-backup-$(date +%Y%m%d).db"

# Copy backup out
fly ssh sftp get /data/motebit-backup-YYYYMMDD.db -a motebit-sync
```

**Fly.io volume snapshots** are also available (check Fly dashboard). Volumes are snapshotted automatically.

**If database is corrupted:**

1. Restore from Fly.io volume snapshot (Fly dashboard > Volumes > Snapshots)
2. Or restore from manual backup
3. The event log is append-only -- clients can re-sync from their local event logs

**Guardian recovery provenance (migration v58):** a guardian recovery is accepted only under a guardian set with the identity's current key (403 `GUARDIAN_NOT_PROVEN` otherwise); before v58 no guardian had provenance, and the prod census measured 0 guardians (Q4 = 0), so no existing user is affected. An owner whose identity can be proven (it has a held key, or a sovereign id) and whose recovery is refused re-sets the guardian with a request proven by the current identity key (`scripts/measure-identity-authority.ts` Q4 lists any unproven guardian). A legacy (non-sovereign) id with no held key can never be proven, so `/agents/register` refuses its guardian (400 `GUARDIAN_REQUIRES_SOVEREIGN_IDENTITY`, recorded `register:guardian_unprovable`) and a recovery under one set before that answers 403 `GUARDIAN_NOT_PROVEN` saying recovery is not available — there is no re-set for it until the legacy evidence path (D2) is built.

---

## 3. Service Deployment

### Molecule production deploys (gated)

The seven molecule prod workflows (`deploy-web-search`, `deploy-read-url`, `deploy-summarize`, `deploy-research`, `deploy-auditor`, `deploy-clerk`, `deploy-code-review`) fire on push to main and on `workflow_dispatch`. Neither trigger deploys directly. Each workflow has two jobs:

1. **`gate`** calls `.github/workflows/molecule-prod-gate.yml`, which runs `scripts/molecule-prod-gate.ts` in `wait` mode on the pushed sha (`github.sha`). It checks three things:
   - **CI.** The `CI` (ci.yml) run on main for that exact sha must conclude `success`. The gate waits up to 45 min. A failure, timeout or missing run means FAIL. A cancellation means FAIL too, unless main has moved past the sha (ci.yml cancels an in-progress run when a newer commit lands); then it is treated as supersession, below.
   - **Head of main.** The sha must still be the head of main. If it is not, nothing deploys, and the gate then checks whether anything will gate the new head:
     - a newer run of this same `deploy-<service>.yml` exists on main (push or dispatch): **SUPERSEDED**, the job stays green, and the summary links that run;
     - none appears within 2 minutes, because main moved via commits outside this workflow's path filter, which start no deploy run: **STRANDED**, red. Prod is not on the sha and nothing would ever promote it. The repair, which gates and promotes the current head: for a service with a staging leg, first `gh workflow run deploy-archetype-staging.yml --ref main` and wait until it is green for the current head (the stranding commit was outside the staging filter too), then `gh workflow run deploy-<service>.yml --ref main`; for code-review, the deploy dispatch alone;
     - the lookup fails: FAIL.

     A FAILED gate means the commit is main's head and its evidence is missing or not green, so it needs a repair. Being main's head is always required to deploy.

   - **Staging** (every service except code-review). The `deploy-archetype-staging.yml` run on main for that sha must conclude `success`. If no run exists (the staging path filter skipped the sha, for example), the gate **FAILS** and prints a repair instruction. Staging is never silently skipped. A non-green staging run on a sha that main has since left goes through the same superseded / stranded check.
2. **`deploy`** runs only when the gate says `deploy == 'true'`. It sits behind the `production` environment, which is the promotion approval. It checks out the **pinned** gated sha (`needs.gate.outputs.sha`, never a branch). Its first real step re-runs the same script in `recheck` mode. GitHub grants the approval before the job's steps run, so the world may have moved while the approval waited. The re-check does not wait for evidence (only the 2-minute newer-run lookup when the sha is no longer main's head): the sha must still be main's head, with CI (and staging, where it applies) still green. Otherwise nothing deploys. Every later step, including `flyctl deploy`, runs only when the re-check says deploy.

The re-check narrows the race. The pinned sha plus serialization is what makes the deployed revision exactly the approved one. Each deploy job is in the concurrency group `production-deploy-<service>` with `queue: max` and `cancel-in-progress: false`, so promotions of one service run one at a time, in order, and a running deploy is never cancelled. `queue: max` is a **liveness** control, not a safety control. Without it, GitHub keeps one pending run per group, and a newer pending promotion could be evicted (for example by a partial re-run of an older run). Safety comes from the head-of-main re-check: an older queued commit fails it and does not deploy. actionlint up to 1.7.12 falsely flags the key (rhysd/actionlint#657). GitHub supports it (changelog 2026-05-07). If GitHub ever rejected it, the workflow would fail to load and nothing would deploy, which is fail-closed and visible on the first run. Neither CI nor any repo script runs actionlint.

**Stranded deploys are an accepted temporary limitation.** A fix stranded behind out-of-path commits is reported red (STRANDED) and needs the manual two-step recovery:

1. Dispatch `deploy-archetype-staging.yml` on main and wait until it is green for the current head.
2. Dispatch `deploy-<service>.yml` on main.

For code-review, which has no staging leg, step 2 alone. Relevance-aware freshness, which would detect and promote automatically, is a separate follow-up PR, not part of this one.

**Evidence the gate accepts.**

- CI counts only from a `push` run on main for the exact sha.
- Staging counts from a `push` or a `workflow_dispatch` run on main. The repairs above dispatch staging.
- A run from any other event (pull_request, schedule, merge_group) is ignored.

**Trigger paths.** Every staging-leg deploy workflow triggers only on push paths that `deploy-archetype-staging.yml` also triggers on (the service's own directory, `packages/**`, `pnpm-lock.yaml`, `package.json`). Otherwise a push would start the deploy but not staging, and the gate would fail "missing". For that reason `deploy-clerk.yml` and `deploy-auditor.yml` no longer list their own file. An edit to a deploy workflow alone therefore starts no deploy; dispatch it if it should run. A test enforces this subset rule.

**API budget and runner cost.** Every Actions workflow in the repo, including deploy-sync's relay CI gate, shares the GITHUB_TOKEN limit of about 1,000 REST requests per hour per repo. The gate therefore polls every 2 minutes with one call per poll.

- **Per gate job:**
  - about 14 calls for a typical 20-minute CI;
  - 29 for a 35-minute CI followed by a 15-minute staging run (a test enforces at most 30);
  - 36 when every wait runs to its deadline. The worst case is bounded at 37 calls and 66 minutes, inside the 70-minute job timeout.
  - The post-approval re-check makes at most 4 calls.
- **Per `packages/**` push, worst case:** 7 gates × 36 = 252, plus 7 re-checks × 4 = 28, about **280 calls**. Typical is about 7 × 14 = 98, plus the re-checks of approved promotions.
- **Runner occupancy is a known cost.** Each push holds seven runners waiting on CI. The follow-up candidate is a single gate triggered by `workflow_run` (on CI completion) that fans out to the seven deploys. It is not built here.

**Manual dispatch** goes through exactly the same jobs: the pre-approval gate, the `production` approval and the post-approval re-check. If all pass, it deploys the dispatched sha. If any fails, it does not. A dispatch on main gates main's head: the gate's sha is `github.sha`, which for a dispatch is the head of the dispatched ref when it was dispatched (`GATE_SHA` in `molecule-prod-gate.yml`), and the head-of-main check requires it still to be main's. A dispatch from any other ref does not deploy.

**code-review exception.** `deploy-code-review.yml` is the only caller with `staging_leg: false`, because code-review has no staging app. Only CI on the exact sha plus the approval gate it, and the gate prints a loud notice on every run. The recommended founder decision is to add a code-review staging leg, which needs a new Fly app and a slate entry.

**Promote (approve).** When a gate passes, the run waits on "Review deployments". In Actions, open the run, choose **Review deployments**, tick `production` and approve. `gh` has no approve command. The REST call is `POST /repos/{owner}/{repo}/actions/runs/{run_id}/pending_deployments`, with `environment_ids` and `state: approved`. Rejecting, or simply not approving, deploys nothing.

**Self-review.** While the founder both dispatches or merges and is the sole required reviewer, the environment's **Prevent self-review** setting must stay **OFF**. If it is on, he cannot approve his own deploys. A second authorized reviewer, with self-review prevented, gives stronger separation of duties. That is the founder's decision.

**Re-run staging for a sha** (the gate printed "No deploy-archetype-staging.yml run exists"):

```bash
# only while <sha> is still the head of main (dispatch takes a ref, not a sha)
gh workflow run deploy-archetype-staging.yml --ref main
# or, if a staging run for the sha exists but failed:
gh run rerun <staging-run-id> --failed
# when staging is green, re-run the failed gate:
gh run rerun <deploy-run-id> --failed
```

**Scope, stated plainly.** This gates the GitHub Actions path ONLY. Anyone with Fly credentials can still deploy any app directly, whether with a local `flyctl` login or with the `FLY_API_TOKEN` secret. That secret exists only as an environment secret, with no repository-level copy (deleted 2026-12-18, credential-confinement batch (a)). It is held in the `deploy` environment and in `production` (for the seven molecule deploys). Both environments' deployment policies admit only `main`, and `production` also requires its reviewer's approval, so only a `main` job in `deploy`, or a `main` job in `production` once approved, can read it. The CI token is an org-scoped Fly token (`fly tokens create org`), so it can deploy any app in its Fly organization, not only the motebit apps. The commands in the subsections below are exactly such direct deploys. GitHub environments do not protect that path. Narrowing it, for example with per-app deploy tokens held only by the `production` environment, is a separate operational decision.

**Coverage inventory: every production deploy path**

| Path                                                                                                                                                     | What it deploys                                                                    | Protected?                                                                                                                                                   |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `deploy-{web-search,read-url,summarize,research,auditor,clerk}.yml` (push + dispatch)                                                                    | the molecule's prod Fly app (`motebit-<service>`)                                  | **Gated:** CI + head of main + staging, then `production` approval, then post-approval re-check, pinned sha, serialized                                      |
| `deploy-code-review.yml` (push + dispatch)                                                                                                               | `motebit-code-review`                                                              | **Gated, no staging leg:** CI + head of main, `production` approval, re-check, pinned sha, serialized                                                        |
| `deploy-sync.yml` (push)                                                                                                                                 | the relay, `motebit-sync`                                                          | Own gate: waits for CI success on the sha, then waits for the staging relay deploy to conclude (ordering, not a promotion gate). **No environment approval** |
| `deploy-sync.yml` (`workflow_dispatch`)                                                                                                                  | `motebit-sync`                                                                     | **Ungated.** Both gate steps are `if: github.event_name == 'push'`, so a dispatch deploys at once                                                            |
| `deploy-web.yml` (push + dispatch)                                                                                                                       | apps/web to Vercel production (`vercel --prod`)                                    | **Ungated**                                                                                                                                                  |
| `deploy-proxy.yml` (push + dispatch)                                                                                                                     | services/proxy to Vercel production (`vercel --prod`)                              | **Ungated**                                                                                                                                                  |
| `deploy-embed.yml` (push + dispatch)                                                                                                                     | `motebit-embed` on Fly                                                             | **Ungated**                                                                                                                                                  |
| `deploy-browser-sandbox.yml` (push + dispatch)                                                                                                           | `motebit-browser-sandbox` on Fly                                                   | **Ungated**                                                                                                                                                  |
| `publish-images.yml` (push to main, `relay-v*` tags, dispatch)                                                                                           | the `ghcr.io/motebit/relay` image (signed, with provenance) that self-hosters pull | **Ungated** (publishes an artifact; runs no service)                                                                                                         |
| staging (`deploy-sync-staging.yml`, `deploy-archetype-staging.yml`)                                                                                      | the `-stg` apps                                                                    | Not production. Relay staging waits for CI on push; the archetype slate is deliberately ungated                                                              |
| direct `flyctl deploy` (local credentials, or anything holding `FLY_API_TOKEN`: a `main` job in `deploy`, or a `main` job in `production` once approved) | any Fly app                                                                        | **NOT protected** by GitHub environments                                                                                                                     |

(npm publishing, `release.yml`, is behind its own `npm-publish` environment and is out of scope here.)

### receipt.computer (`apps/verify/`)

receipt.computer is the public verifier, so what it serves must be the exact build that was reviewed. The Vercel project `receipt-computer` is **deliberately not connected to Git**. A Git connection rebuilds from source on Vercel's side and would make every push to `main` a production deploy, using the project's Vite preset at the repo root.

Production changes only by founder approval of an exact artifact:

1. **Build and check.** From a fully clean worktree at the reviewed commit, on Node 22:
   ```bash
   scripts/stage-receipt-computer.sh --expect <reviewed-manifest.txt> --commit <reviewed-sha> --deploy
   ```
   - The script refuses to deploy unless `apps/verify/dist` matches the reviewed sha256 manifest exactly.
   - It uploads a prebuilt Build Output directory, so Vercel runs no install or build and injects no build-time env.
   - The local build is the one that could embed env, so the script runs it with every `VITE_*` variable unset, and refuses to run if any `apps/verify/.env*` file exists.
   - `--skip-domain` leaves receipt.computer unchanged.
2. **Verify the staged URL.**
   - `scripts/stage-receipt-computer.sh --verify <url> <manifest>` re-hashes the served files. Vercel's security checkpoint can answer automated clients with 403; check in a browser if so.
   - Then open the page and check the sample and the Tamper button.
3. **Promote** (a separate founder go): `vercel promote <url> --scope motebit`. Then re-run `--verify https://receipt.computer <manifest>`.
4. **Rollback:** `vercel promote <previous production deployment> --scope motebit`.

### Web Search (`services/web-search/`)

```bash
fly deploy . -a motebit-web-search --config services/web-search/fly.toml --dockerfile services/web-search/Dockerfile
```

Note: build context is repo root (Dockerfile copies `packages/` and `services/web-search/`).

| Variable                     | Required | Default                | Description                                            |
| ---------------------------- | -------- | ---------------------- | ------------------------------------------------------ |
| `MOTEBIT_PORT`               | No       | `3200`                 | Listen port                                            |
| `MOTEBIT_DB_PATH`            | No       | `./data/web-search.db` | SQLite path                                            |
| `MOTEBIT_IDENTITY_PATH`      | No       | `./motebit.md`         | Path to identity file                                  |
| `MOTEBIT_PRIVATE_KEY_HEX`    | Yes      | --                     | Ed25519 private key hex for receipt signing            |
| `MOTEBIT_AUTH_TOKEN`         | No       | --                     | Bearer token for incoming requests                     |
| `MOTEBIT_SYNC_URL`           | Yes      | --                     | Relay URL (e.g., `https://relay.motebit.com`)          |
| `MOTEBIT_API_TOKEN`          | Yes      | --                     | Relay API token                                        |
| `BRAVE_SEARCH_API_KEY`       | Yes      | --                     | Brave Search API key                                   |
| `MOTEBIT_PUBLIC_URL`         | Yes      | --                     | This service's public URL                              |
| `MOTEBIT_DELEGATE_READ_URL`  | No       | --                     | Set to enable multi-hop delegation to read-url service |
| `MOTEBIT_DELEGATE_TARGET_ID` | No       | --                     | Motebit ID of the read-url service for delegation      |

### Read URL (`services/read-url/`)

```bash
fly deploy . -a motebit-read-url --config services/read-url/fly.toml --dockerfile services/read-url/Dockerfile
```

| Variable                  | Required | Default              | Description               |
| ------------------------- | -------- | -------------------- | ------------------------- |
| `MOTEBIT_PORT`            | No       | `3200`               | Listen port               |
| `MOTEBIT_DB_PATH`         | No       | `./data/read-url.db` | SQLite path               |
| `MOTEBIT_IDENTITY_PATH`   | No       | `./motebit.md`       | Path to identity file     |
| `MOTEBIT_PRIVATE_KEY_HEX` | Yes      | --                   | Ed25519 private key hex   |
| `MOTEBIT_SYNC_URL`        | No       | --                   | Relay URL                 |
| `MOTEBIT_API_TOKEN`       | No       | --                   | Relay API token           |
| `MOTEBIT_PUBLIC_URL`      | No       | --                   | This service's public URL |

### Embed (`services/embed/`)

```bash
fly deploy -a motebit-embed --config services/embed/fly.toml --dockerfile services/embed/Dockerfile
```

| Variable       | Required | Default | Description |
| -------------- | -------- | ------- | ----------- |
| `MOTEBIT_PORT` | No       | `3200`  | Listen port |

No persistent volume. Stateless embedding service.

---

## 4. npm Publishing

### Published Packages

| Package                    | npm Name            | License    |
| -------------------------- | ------------------- | ---------- |
| `packages/protocol/`       | `@motebit/protocol` | Apache-2.0 |
| `packages/sdk/`            | `@motebit/sdk`      | Apache-2.0 |
| `packages/crypto/`         | `@motebit/crypto`   | Apache-2.0 |
| `packages/verifier/`       | `@motebit/verifier` | Apache-2.0 |
| `packages/verify/`         | `@motebit/verify`   | Apache-2.0 |
| `packages/create-motebit/` | `create-motebit`    | Apache-2.0 |
| `apps/cli/`                | `motebit`           | BSL-1.1    |

All other packages are `"private": true` and not published.

### Publish Workflow

Uses `@changesets/cli` with `@changesets/changelog-github`.

```bash
# 1. Create changeset (interactive -- picks packages + bump type)
pnpm changeset

# 2. Apply version bumps
pnpm version-packages

# 3. Build all
pnpm run build

# 4. Publish to npm
pnpm release
```

### 1.0 Coordinated Release — Exact Sequence (automated via changesets/action)

Motebit uses the `changesets/action` GitHub Actions flow (`.github/workflows/release.yml`),
**not** manual `pnpm release` locally. Every push to `main` triggers the workflow.
When pending changesets exist in `.changeset/*.md`, the action opens a
"Version Packages" PR instead of publishing directly. Merging that PR re-triggers
the workflow, which then publishes to npm.

```bash
# 0. Sanity locally before push — the pre-push hook runs only a scoped subset
#    (changed packages' tests, no coverage); CI runs everything, so run the
#    full matrix yourself before a release push
pnpm -w check
pnpm -w lint
pnpm -w test
git status
```

**Step 1. Push commits to main.**

```bash
git push origin main
```

This triggers `.github/workflows/release.yml`. The workflow:

- Runs `pnpm --filter` tests against all 12 published packages
- Calls `changesets/action` — which detects pending changesets and opens
  (or updates) a PR titled **"Version Packages"** containing:
  - `package.json` version bumps for each package whose own changesets fired (independent versioning per [release-versioning doctrine](../doctrine/release-versioning.md))
  - Generated `CHANGELOG.md` entries compiled from the changeset bodies
  - Deletion of the consumed `.changeset/*.md` files

**Step 2. Review the "Version Packages" PR on GitHub.**

Open it. Check:

- Each package's bump matches the changesets that targeted it (no fixed-group cascade — `updateInternalDependencies: "patch"` is the only automatic propagation)
- CHANGELOG entries read correctly — especially the major-bump narratives
- The stale auto-generated patch stubs are NOT in the PR (we deleted them pre-push)
- No unexpected package included in the bump

**Step 3. Merge the "Version Packages" PR.**

Merging triggers the workflow AGAIN. This time `.changeset/` is empty (consumed),
so `changesets/action` switches modes and runs:

```bash
pnpm release   # pnpm -r publish --access=public (under the hood)
```

The workflow then runs a **post-publish smoke test automatically**:

- `npx create-motebit@latest test-agent --yes` → `node verify.js`
- `npx motebit@latest --version`

If the smoke test passes, 1.0 is live.

**Step 4. Post-publish operator step (manual — the action doesn't do deprecation).**

```bash
npm deprecate @motebit/verify@0.7.0 \
  "Superseded by @motebit/verify@1.x — the canonical CLI. For the library, see @motebit/crypto."
```

The current deprecation message on `0.7.0` dates from 2026-04-09 (verify↔crypto
rename) and still claims "Same MIT license" — correct then, stale at 1.0
publish. Run this immediately after the Version Packages PR merges and the
publish workflow finishes to close the stale-message window to minutes.

### Post-publish verification (5 minutes)

```bash
# latest dist-tag should now be 1.0.0
npm view @motebit/protocol version
npm view @motebit/sdk version
npm view @motebit/crypto version
npm view @motebit/verifier version
npm view @motebit/verify version
npm view create-motebit version
npm view motebit version

# 0.7.0 deprecation message should be the new one
npm view @motebit/verify@0.7.0 deprecated

# 1.0.0 should have NO deprecation flag
npm view @motebit/verify@1.0.0 deprecated  # expected: undefined

# Licenses
npm view @motebit/protocol license  # expected: Apache-2.0
npm view motebit license            # expected: BSL-1.1
```

### GitHub Action post-publish migration (one-line follow-up)

After 1.0 is on npm, `packages/github-action/action.yml` can swap from
the pinned `create-motebit@0.8.0` wrapper to the canonical CLI:

```diff
-        OUTPUT=$(npx --yes create-motebit@0.8.0 verify "$FILE" 2>&1)
+        OUTPUT=$(npx --yes @motebit/verify@1.0.0 "$FILE" 2>&1)
```

README text in `packages/github-action/README.md` also gets a small sweep.
See the inline comment in `action.yml` for the exact swap point.

### Publish authority

In this repo, exactly two jobs can publish to npm, both in `.github/workflows/release.yml`, and
both wait in the `npm-publish` environment (main only, founder is the required reviewer):

- `train-publish` publishes what the Version Packages PR versioned. It runs after a push only
  when main carries a public package ahead of npm and no changesets are pending. It refuses
  before building when npm has never seen a public package on main: npm cannot add a trusted
  publisher to a name it has not got, and `changeset publish` would still publish that
  package's dependents.
- `security-publish` publishes an exact named list on a manual dispatch (below).

A new public package's first publish is therefore the founder's, from a laptop: build it from
main, `pnpm publish --access public --no-git-checks` in its directory (pnpm, not npm: only pnpm
rewrites `workspace:` dependencies), add its trusted publisher (below), then
re-run the refused `release.yml` run. That one version carries no provenance; every later one
comes from the train.

A push to `main` runs `release` (prepare), which versions changesets into the Version Packages
PR. It has no `id-token` and no publish step, so it cannot publish whatever npm accepts.
`scripts/__tests__/security-publish.test.ts` fails if any job in any workflow gains an id-token,
a publish command, or a changesets `publish:` input outside `npm-publish`. The one exception is
`publish-images.yml`, whose id-token signs container images and which has no npm path.

What the repo cannot enforce, and the founder checks on npmjs.com for every public package:

- **Trusted publishers.** npm allows up to 10 per package. Each one must name motebit/motebit,
  `release.yml` and environment `npm-publish`, and no other, with "Allow npm publish" ticked
  (the train publishes directly, not staged). A new one stays "Pending validation" until a
  publish uses it, by a deadline npm shows on the package's settings page.
- **Tokens.** Trusted publishing does not disable token publishing. Publishing access should be
  "Require two-factor authentication and disallow tokens", and the account should hold no
  write-capable automation tokens.

### Emergency Patch (security publish)

A patch that cannot wait for the train ships through the `security-publish` job. A laptop
publish carries no provenance.

1. **Rehearse before the fix is public.** Run **Actions → Release → Run workflow** on `main`
   with main's head SHA, the packages to patch in dependency order, and `dry-run` on. A dry
   run accepts versions equal to npm's, so it exercises the approval, plan, build, tests and
   pack on today's main without exposing anything. npm refuses even `npm publish --dry-run`
   over a version it already has, so the Publish step skips those and the run summary says so.
   A dry run uploads nothing: the OIDC publish and the provenance attestation are proven only
   by the real publish in step 4.
2. **Bump by hand.** On the private branch, bump the patched packages' versions (dependencies
   first) and write their CHANGELOG entries. Add no changeset for those packages (an empty
   changeset satisfies `check-changeset-required`), and do not run `pnpm version-packages`:
   the train would bump them again and version every pending changeset.
3. **Bring the fix to main.** The advisory's temporary private fork cannot merge into `main`:
   the ruleset has no bypass, and nobody should add one. Its code also never runs CI. The route
   below makes the fix public before a patched package exists, so it is a fallback, not a
   default.
   - **Decide the disclosure risk first.** The founder decides, and records on the advisory,
     whether the fix may be public before the packages are: how severe and how exploitable
     the bug is, and whether users can mitigate it meanwhile. A neutral commit message hides
     the history, not the diff, and the window can run longer than planned (a failing check,
     a queue backlog, a registry outage).
   - Run `pnpm build`, `pnpm check` and the affected packages' tests locally before opening
     the PR, to avoid exposure from predictable CI failures. The public PR's own CI and
     merge-queue checks must still pass before merging; any failure blocks the release.
   - Squash the private branch into ONE commit on main's current head with a neutral message
     (`fix(<scope>): <area> hardening`, the patched versions, "details follow in a security
     advisory"). Check that its tree under `packages/ services/ apps/ spec/` equals the
     private branch's. Push only that commit's SHA, never the private branch: its commit
     messages describe the vulnerability.
   - Open a public PR from it, approve it once CI is green, and queue it. Close the private PR
     (no comment; the private fork forbids them).
     From the PR opening to step 4 the fix is public without a patched package. Have the dispatch
     ready before you queue.
4. **Publish at once.** As soon as the PR merges, dispatch again with the merge commit's SHA and
   `dry-run` off, and approve. The job refuses unless each version is strictly ahead of npm. It
   publishes the packed tarballs in order, checks that the registry serves each with the packed
   sha512 and a provenance attestation whose SLSA claims name this build (`workflow.ref` is the
   dispatched ref, `workflow.path` is `.github/workflows/release.yml`, `gitCommit` is the
   authorized SHA; anything missing or different fails the run), and runs
   `npm audit signatures` on a clean install.
   Just before publishing, the job re-reads main's head and refuses if anything merged after
   the dispatch; dispatch again for the new head.
   If the merge's own push also asks for `train-publish` approval (main ahead of npm, no
   pending changesets), reject that one: the security-publish run is the verified path.
5. **Disclose.** Fill in the advisory's patched versions, then request the CVE and publish. If
   the page's button does not publish, the API does (founder login):
   `gh api -X POST repos/motebit/motebit/security-advisories/<GHSA>/cve`, then
   `gh api -X PATCH repos/motebit/motebit/security-advisories/<GHSA> -f state=published`.
6. **Tags.** Push the `<name>@<version>` tags at the merge commit yourself. The job has
   `contents: read`.

The job refuses before building when: main has moved past the SHA; a package is private or listed
twice; a version is behind npm, a first publish, or (outside a dry run) equal to npm's; a
dependency is listed after its dependent; or an unlisted public dependency is not on the
registry. The rules are in `scripts/lib/security-publish.ts`.

#### From a maintenance release line (`release/motebit-X.Y.x`)

A fix for an older CLI line (for example 2.3.x after 3.0.0 shipped) is published from its
release branch, never from main (design: release-branch security-publish rev 2.1).

- **Dispatch** Actions → Release → Run workflow on the branch `release/motebit-X.Y.x` itself,
  with that branch's head SHA. The ref must match `^release/motebit-[0-9]+\.[0-9]+\.x$` exactly
  (`scripts/lib/release-ref.ts`); any other ref, including `release/motebit-X.Y.x/<anything>`,
  is refused. Just before publishing the job re-reads that branch's head (`$GITHUB_REF`), not
  main's.
- **Only `motebit`.** The package list must be exactly `motebit`, at a plain `X.Y.z` in the
  branch's own line.
- **Line rules** (instead of "strictly ahead of npm's latest"): npm must already have a released
  (non-pre-release) `X.Y.z`; the version must not be on npm and must be above every version npm
  has in `X.Y.*`; every public workspace dependency's pinned version must be one npm has (not
  necessarily its latest). A registry document with any version key or `dist-tags.latest` that
  is not strict SemVer is refused as unclean.
- **Tag.** The job chooses, never the operator: `latest` when the version is above npm's
  `dist-tags.latest` AND above every released version npm has, otherwise `legacy-X-Y`. The
  Publish step recomputes it from a fresh registry read (full document, no-cache, a unique URL)
  immediately before `npm publish --tag <tag>`; if the registry does not answer, nothing
  publishes. After a real publish, verify reads the dist-tags back and fails loudly if `latest`
  moved to the new version when the tag was `legacy-X-Y`, or never moved when it was `latest`;
  then move the tags by hand (`npm dist-tag add`).
- **Rehearsals.** A dry run also accepts a version equal to the highest npm has in the line, so
  rehearsal 1 runs on the branch at the released version; the Publish step skips any version npm
  already has (by membership in its versions, not by comparison with `latest`), and a new
  version runs `npm publish --dry-run --tag <tag>`. Every refusal (ref, package, line,
  dependency) is the same as in a real run. The tag is printed either way.
- **Environment.** The `npm-publish` environment's branch rule for `release/motebit-X.Y.x` is
  added by the founder only after PR-A (the enablement cherry-pick) has merged into the release
  branch, the `release-protection` ruleset is active and the branch is verified at its cut SHA.
  A further precondition (design F5): on npmjs.com, `motebit`'s trusted publisher must pin
  motebit/motebit, `release.yml` AND environment `npm-publish`; without that pin the branch
  rule protects nothing. The founder confirmed the pin on 2026-12-18 for all 13 public
  packages; re-check it before adding the rule. Until then a dispatch from the branch fails at
  the environment, safely.
- **Train.** `release` and `train-publish` run only on `refs/heads/main`; nothing on the release
  branch versions or publishes changesets.

---

## 5. Inspector Dashboard

Located at `apps/inspector/`. Connect to relay via environment:

| Variable          | Description                                   |
| ----------------- | --------------------------------------------- |
| `VITE_API_URL`    | Relay URL (e.g., `https://relay.motebit.com`) |
| `VITE_MOTEBIT_ID` | Agent motebit ID to monitor                   |
| `VITE_API_TOKEN`  | Relay API token                               |

```bash
cd apps/inspector && pnpm dev
```

12 tabs: State, Memory, Behavior, Events, Audit, Goals, Plans, Conversations, Devices, Gradient, Trust, Credentials.

Polls relay API every 2 seconds. Fleet-shaped views (federation peers, withdrawals queue, credential anchoring) live in `apps/operator/`.

---

## 6. Operator Console

Located at `apps/operator/`. Fleet-scoped views for the operator who runs the relay (master-token gated).

| Variable         | Description                                                   |
| ---------------- | ------------------------------------------------------------- |
| `VITE_API_URL`   | Relay URL (e.g., `https://relay.motebit.com`)                 |
| `VITE_API_TOKEN` | Relay master bearer token (`MOTEBIT_API_TOKEN` on the server) |

```bash
cd apps/operator && pnpm dev
```

10 tabs (Health first): Health, Withdrawals, Federation Peers, Transparency posture, Disputes, Fees, Credential Anchoring, Reconciliation, Receipts, Freeze. The Health tab is the open-every-session usage snapshot — registered motebits + activity windows + federation traffic + settlement volume — and tells you whether the next architectural pick is more code or more outreach. Reconciliation is the daily money-state invariant check; Receipts is the byte-identical canonical-JSON lookup for re-verifying a stored ExecutionReceipt offline; Freeze is the incident-response kill switch (covers §7 below). No agent-shape introspection (state, memory, gradient, etc.); use the Inspector for that.

See [the inspector-and-operator manual](https://docs.motebit.com/docs/operator/inspector-and-operator) for the full tab guide and operational rhythm.

---

## 7. Monitoring and Rate Limits

### Rate Limiting (per IP, sliding window)

| Tier      | Limit  | Applies To                    |
| --------- | ------ | ----------------------------- |
| auth      | 30/min | Authentication endpoints      |
| read      | 60/min | GET data endpoints            |
| write     | 30/min | POST/PUT/DELETE mutations     |
| public    | 20/min | Unauthenticated endpoints     |
| expensive | 10/min | Graph queries, reconciliation |

WebSocket: 100 messages per 10 seconds per connection.
Federation: 30 requests per minute per peer relay.

### Key Endpoints

```bash
# Health
curl https://relay.motebit.com/health

# Admin state
curl -H "Authorization: Bearer $TOKEN" https://relay.motebit.com/api/v1/admin/state

# Agent discovery
curl -H "Authorization: Bearer $TOKEN" https://relay.motebit.com/api/v1/agents/discover

# Ledger reconciliation
curl -H "Authorization: Bearer $TOKEN" https://relay.motebit.com/api/v1/admin/reconciliation

# Agent balance
curl -H "Authorization: Bearer $TOKEN" https://relay.motebit.com/api/v1/agents/{id}/balance

# Settlements
curl -H "Authorization: Bearer $TOKEN" https://relay.motebit.com/agent/{id}/settlements
```

---

## 7. Emergency Freeze (Kill Switch)

The relay supports runtime freeze mode — all state-mutating operations (POST/PUT/PATCH/DELETE) return 503 while reads remain available. Background loops (settlement retries, heartbeats) are also suspended.

### Activate

Reason is required — rejected without it.

```bash
# Runtime toggle (no restart needed)
curl -X POST -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"reason":"suspected double-credit in settlement pipeline"}' \
  https://relay.motebit.com/api/v1/admin/freeze

# Or via env var (requires restart, reason defaults to "startup")
fly secrets set MOTEBIT_EMERGENCY_FREEZE=true -a motebit-sync
fly machine restart -a motebit-sync
```

### Verify

```bash
curl https://relay.motebit.com/health
# Returns: {"status":"frozen","frozen":true,"timestamp":...}
```

### Resume

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" https://relay.motebit.com/api/v1/admin/unfreeze
```

### What freeze does NOT stop

- GET requests (balances, agent discovery, health, admin state)
- The server process itself (use `fly machine stop` for full shutdown)

### When to freeze

- Suspected economic exploit (double-credit, settlement anomaly)
- Key compromise investigation (stop new receipts while rotating)
- Database investigation (prevent new writes while inspecting state)
- Federation incident (stop accepting forwarded tasks from compromised peer)

### Hard Stop (Out-of-Band Kill)

If the API token is compromised or the freeze endpoint is untrusted:

```bash
fly machine stop -a motebit-sync
```

This immediately halts all traffic and state changes, bypassing application-layer controls entirely. Use when:

- API token compromise suspected
- Freeze endpoint behavior is untrusted
- Active exploit in progress

To restart after investigation:

```bash
fly machine start -a motebit-sync
```

---

## 8. Full System Rehydrate (From Zero)

If all infrastructure is lost (Fly account, volumes, DNS):

### Step 1: Provision Infrastructure

```bash
# Create new Fly apps
fly apps create motebit-sync
fly apps create motebit-web-search
fly apps create motebit-read-url

# Create volumes
fly volumes create motebit_data --size 10 --region sjc -a motebit-sync
fly volumes create web_search_data --size 1 --region sjc -a motebit-web-search
fly volumes create read_url_data --size 1 --region sjc -a motebit-read-url
```

### Step 2: Restore or Bootstrap Database

**If backup exists:**

```bash
# Upload backup to volume
fly ssh sftp shell -a motebit-sync
> put /local/path/motebit-backup.db /data/motebit.db
```

**If no backup (fresh start):**

- Relay auto-creates tables on first boot
- Generates new Ed25519 identity
- Trust graph, settlements, credentials start empty
- Agent identities are client-side — they re-register on reconnect

### Step 3: Set Secrets

```bash
fly secrets set -a motebit-sync \
  MOTEBIT_API_TOKEN=<generate-new> \
  MOTEBIT_RELAY_KEY_PASSPHRASE=<generate-new> \
  X402_PAY_TO_ADDRESS=<usdc-wallet> \
  MOTEBIT_CORS_ORIGIN=<allowed-origins>
```

See SECRETS.md for full inventory.

### Step 4: Deploy

```bash
fly deploy -a motebit-sync --config services/relay/fly.toml --dockerfile services/relay/Dockerfile
fly deploy . -a motebit-web-search --config services/web-search/fly.toml
fly deploy . -a motebit-read-url --config services/read-url/fly.toml
```

### Step 5: Verify Invariants

```bash
# Health check
curl https://relay.motebit.com/health

# Ledger reconciliation
curl -H "Authorization: Bearer $TOKEN" https://relay.motebit.com/api/v1/admin/reconciliation
# Must return: {"consistent":true,"errors":[]}

# Federation identity
curl https://relay.motebit.com/federation/v1/identity
```

### Step 6: Restore DNS

Point `motebit.com` A/AAAA records to new Fly app IPs (via Cloudflare). Update `_motebit.*` TXT records for agent discovery.

### What is lost on fresh start (no backup)

- Relay identity (new keypair — federation peers must re-peer)
- Trust records (agents start at FirstContact)
- Settlement history (economic audit trail)
- Credentials (VCs issued by the relay)
- Virtual account balances (funds in relay_accounts)

### What survives

- Agent identities (client-side keypairs, independent of relay)
- Published npm packages (on npmjs.com)
- Specs and source code (on GitHub)
- Client-side event logs (can re-sync)

---

## 9. Identity Backup & Restore

### Relay Identity

The relay's Ed25519 keypair is the anchor for federation trust, credential issuance, and receipt verification. **If lost, the relay becomes a different entity.**

| Item           | Location                                     | Backup method                            |
| -------------- | -------------------------------------------- | ---------------------------------------- |
| Relay keypair  | `relay_identity` table in `/data/motebit.db` | SQLite `.backup` or Fly volume snapshot  |
| Encryption key | `MOTEBIT_RELAY_KEY_PASSPHRASE` Fly secret    | Store in password manager / secure vault |
| Public key hex | Visible at `/federation/v1/identity`         | Record externally for verification       |

**Backup procedure:**

```bash
# Weekly backup (cron or manual)
fly ssh console -a motebit-sync
sqlite3 /data/motebit.db ".backup /data/motebit-backup-$(date +%Y%m%d).db"
exit
fly ssh sftp get /data/motebit-backup-YYYYMMDD.db -a motebit-sync
# Store in encrypted external backup (S3, GCS, local encrypted drive)
```

**Restore procedure:**

```bash
fly ssh sftp shell -a motebit-sync
> put /local/path/motebit-backup.db /data/motebit.db
fly machine restart -a motebit-sync
```

**If backup is lost:**

- Generate new identity (automatic on boot with empty DB)
- Federation peers must re-peer (they have the old public key pinned)
- Existing credentials issued by the relay become unverifiable (issuer DID changed)
- Trust records from the old relay are orphaned

### Service Agent Identities

| Service    | Key location                     | Backup                        |
| ---------- | -------------------------------- | ----------------------------- |
| web-search | `MOTEBIT_PRIVATE_KEY_HEX` on Fly | Store hex in password manager |
| read-url   | `MOTEBIT_PRIVATE_KEY_HEX` on Fly | Store hex in password manager |

Service agents can be re-created with `npm create motebit`, but they'll have new identities (new keypairs, new motebit_id). Use key rotation (`motebit rotate`) to preserve identity continuity.

---

## 10. Ledger Integrity Checks

The relay runs 5 invariant checks via `GET /api/v1/admin/reconciliation`:

| Check                  | What it validates                                           | Failure means                                      |
| ---------------------- | ----------------------------------------------------------- | -------------------------------------------------- |
| Balance equation       | `sum(transactions) == sum(account balances)`                | Money created or destroyed                         |
| No negative balances   | All accounts >= 0                                           | Overdraft (should be impossible with debit guards) |
| Settlement consistency | Every `settled` allocation has a matching settlement record | Settlement recorded without accounting             |
| Withdrawal debits      | Every pending withdrawal has a debit transaction            | Withdrawal approved without funds held             |
| Withdrawal signatures  | Every completed withdrawal has a relay signature            | Withdrawal completed without cryptographic proof   |

**Post-recovery validation:**

```bash
# Run reconciliation
curl -H "Authorization: Bearer $TOKEN" https://relay.motebit.com/api/v1/admin/reconciliation

# Check for stale allocations (locked > 1 hour)
fly ssh console -a motebit-sync
sqlite3 /data/motebit.db "SELECT count(*) FROM relay_allocations WHERE status = 'locked' AND created_at < (strftime('%s','now') * 1000 - 3600000)"

# Verify total system funds
sqlite3 /data/motebit.db "SELECT COALESCE(SUM(balance), 0) FROM relay_accounts"
```

**If reconciliation fails:**

1. Activate emergency freeze immediately
2. Record the error output
3. Investigate the specific check that failed
4. Fix the root cause before unfreezing

---

## 11. Idempotency Guarantees

Which operations are safe to re-run:

| Operation                        | Idempotent? | Guard                                                                                    |
| -------------------------------- | ----------- | ---------------------------------------------------------------------------------------- |
| Settlement retry loop            | Yes         | `UNIQUE INDEX` on `(task_id, upstream_relay_id)` + receipt timestamp validation          |
| Auto-refund on exhaustion        | Yes         | Allocation status check (`status = 'locked'`) — already-released allocations are skipped |
| Stale allocation cleanup         | Yes         | `status = 'locked' AND created_at < threshold` — already-released are excluded           |
| Task submission                  | No          | Creates new task_id each time                                                            |
| Budget allocation                | Yes         | `INSERT OR IGNORE` on allocation_id                                                      |
| Receipt ingestion                | Yes         | `INSERT OR IGNORE` on settlement_id, dedup on `(task_id, motebit_id)`                    |
| Federation settlement forwarding | Yes         | `UNIQUE INDEX` dedup on `(task_id, upstream_relay_id)`                                   |
| Credit/debit account             | No          | Each call creates a new transaction — do not re-run manually                             |
| Heartbeat loop                   | Yes         | Updates `last_heartbeat_at` and missed count — safe to restart                           |

**Key rule:** Never manually run `creditAccount()` or `debitAccount()` — these are not idempotent. Use the admin reconciliation endpoint to verify state, then fix via the settlement or allocation release flows.

---

## 12. Federation Operations

### Remove a Malicious Peer

```bash
# Via admin API (if peer removal endpoint exists)
# Or directly in the database:
fly ssh console -a motebit-sync
sqlite3 /data/motebit.db "UPDATE relay_peers SET state = 'removed' WHERE peer_relay_id = 'malicious-relay-id'"
```

### Block a Peer

```bash
# Set via env var (takes effect on restart)
fly secrets set MOTEBIT_FEDERATION_BLOCKED_PEERS=malicious-relay-id -a motebit-sync
fly machine restart -a motebit-sync
```

### Inspect Federation Health

```bash
# List all peers with status
curl -H "Authorization: Bearer $TOKEN" https://relay.motebit.com/federation/v1/peers

# Check specific peer's forward success/failure rate
fly ssh console -a motebit-sync
sqlite3 /data/motebit.db "SELECT peer_relay_id, state, successful_forwards, failed_forwards, missed_heartbeats FROM relay_peers"
```

### Disable Federation Entirely

```bash
fly secrets set MOTEBIT_FEDERATION_ENABLED=false -a motebit-sync
fly machine restart -a motebit-sync
```

Discovery returns empty, peering proposals return 403, task forwards return 403. Existing peers remain in DB but are inactive.

---

## 13. Build and Test

```bash
pnpm install              # Install all deps
pnpm run build            # Build all packages (Turborepo)
pnpm run test             # Test all packages
pnpm run typecheck        # Type-check all packages
pnpm run lint             # Lint all packages

# Single package
pnpm --filter @motebit/runtime test
pnpm --filter @motebit/api build
```

Requires: Node >= 22, pnpm 9.15.

### Turbo remote cache

Turbo caches every task's output locally and (when linked) in a shared Vercel Remote Cache. CI restores cached artifacts for packages whose inputs haven't changed since the last green build — typical speedup is 30–50% on a PR touching one package.

**One-time setup (per developer / per CI secret rotation):**

```bash
# 1. Authenticate. Opens a browser; choose the team that should own the cache.
npx turbo login

# 2. Link this repo to the team's cache. Writes .turbo/config.json
#    (which is gitignored — the link is per-checkout).
npx turbo link
```

**GitHub Actions secrets — required for CI to hit the shared cache.** All are optional; Turbo silently falls back to local-cache-only when absent, so CI never hard-fails on missing secrets. But when `TURBO_TEAM` is set to the _wrong_ slug, CI auth fails silently (logs one `Remote caching unavailable` warning, then every task cache-misses), so the runbook here is the authoritative source — **don't copy the slug from memory**, always verify against the Vercel API below.

**Token location (macOS vs Linux):**

```bash
# macOS (current primary dev machine):
cat "$HOME/Library/Application Support/turborepo/config.json"
# { "token": "vcp_xxxx..." }

# Linux (CI runner / secondary dev machines):
cat ~/.config/turborepo/config.json
```

The global config only holds the token. The repo-local `.turbo/config.json` (written by `npx turbo link`) holds the `teamId` — neither file carries the `teamSlug`, which is what `TURBO_TEAM` must be set to.

**Resolve the team slug authoritatively:**

```bash
# Read token + teamId from local config, then ask Vercel for the slug:
TOKEN=$(cat "$HOME/Library/Application Support/turborepo/config.json" | python3 -c 'import json,sys; print(json.load(sys.stdin)["token"])')
TEAM_ID=$(cat .turbo/config.json | python3 -c 'import json,sys; print(json.load(sys.stdin)["teamId"])')
curl -s -H "Authorization: Bearer $TOKEN" "https://api.vercel.com/v2/teams/$TEAM_ID" | python3 -c 'import json,sys; d=json.load(sys.stdin); print("slug:", d["slug"])'
# slug: motebit   ← this is the value TURBO_TEAM must be set to for THIS repo
```

The Vercel team slug for this repo is **`motebit`** (not `hakimlabs` — an earlier version of this runbook had that wrong and sent a principal-engineer audit on a 10-minute detour setting the variable to a non-existent team, which the cache silently accepted then rejected at auth time). If `curl` returns a different slug in the future (team renamed, fresh turbo link), update this doc.

**Set the three Actions values:**

```bash
gh secret set TURBO_TOKEN --body "$TOKEN"                                # from step above
gh variable set TURBO_TEAM --body motebit                                # from `curl | .slug` above
gh secret set TURBO_REMOTE_CACHE_SIGNATURE_KEY --body "$(openssl rand -hex 32)"
```

**Verify CI is hitting the cache (not silently falling back):**

Look at any CI run's `Build` step log. Healthy output starts with lines like:

```
cache hit, replaying logs 5dbb80b84f320ebc
cache hit, suppressed 96d77d43f1c7ac22
```

Broken output starts with:

```
WARNING  • Remote caching unavailable (Authentication failed — check TURBO_TOKEN or run "turbo login")
cache miss, executing <hash>
```

If every task is `cache miss`, the auth is broken — check that `TURBO_TOKEN` is the current local token (tokens can be rotated on vercel.com) and that `TURBO_TEAM` matches the slug the API returns for your teamId.

`TURBO_REMOTE_CACHE_SIGNATURE_KEY` is optional but recommended — it adds an HMAC over every cache entry so a compromised Vercel bucket can't poison CI with a malicious build output. When set, CI and local both must know it; when absent, cache still works without signature verification.

---

## 14. Architecture Quick Map

```
User devices (desktop/mobile/web/CLI)
  |
  | HTTP + WebSocket (Ed25519 signed JWTs)
  v
Sync Relay (relay.motebit.com)
  |
  | Task routing + budget settlement
  v
Service agents (web-search, read-url, etc.)
  |
  | Federation (relay-to-relay peering)
  v
Peer relays (not yet in production)
```

Identity is Ed25519 keypairs. Relay stores them in SQLite, encrypted at rest with AES-256-GCM when `MOTEBIT_RELAY_KEY_PASSPHRASE` is set. Clients store them in `~/.motebit/dev-keyring.json` (desktop; owner-only plaintext), passphrase-encrypted in `~/.motebit/config.json` (CLI), expo-secure-store (mobile), or IndexedDB (web).

---

## 15. Incident Response Quick Reference

| Situation               | Action                                                                                           |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| Relay down              | `fly logs -a motebit-sync`, then `fly machine restart -a motebit-sync`                           |
| Service not responding  | `fly logs -a motebit-{service}`, check `/health`, `fly machine restart`                          |
| Database corruption     | Restore from Fly volume snapshot (dashboard) or manual backup                                    |
| npm emergency fix       | Patch, `pnpm changeset`, `pnpm version-packages`, `pnpm run build`, `pnpm release`               |
| Key compromise          | `motebit rotate --reason "compromise"`, update relay identity, succession record revokes old key |
| Fly volume full         | `fly volumes extend {vol_id} --size {new_gb} -a motebit-sync`                                    |
| Rate limited            | Check `fly logs` for 429s, adjust tiers in `services/api/src/index.ts`                           |
| Federation peer failing | Check circuit breaker (>50% failure rate suspends peer automatically)                            |
| Reconciliation failing  | Freeze immediately, record output, investigate, fix before unfreeze                              |
