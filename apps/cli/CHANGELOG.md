# motebit CLI Changelog

## 3.0.0

### Major Changes

- 00778d1: The CLI sends a relay's operator (master) token only to the relay URL you bound it to. It used to send it to whatever relay URL a command resolved.

  An operator token is one relay's master credential: the relay compares it as an opaque string, and nothing in it says which relay it is for. The CLI read it from `--sync-token`, `MOTEBIT_API_TOKEN` or `MOTEBIT_SYNC_TOKEN` and paired it with the relay URL of the invocation, which arrives by a separate route (`--sync-url`, `MOTEBIT_SYNC_URL`, the saved `sync_url`). With relay A's token exported and the URL naming relay B — a different flag, a changed variable, a `motebit sync enable <url>` — B received A's master token, and B's operator, or anyone who can read B's request logs, could then act as A's operator.

  Now a token is sent to a relay only when you have recorded that it belongs to that relay:

  ```bash
  MOTEBIT_API_TOKEN=<that relay's token> motebit relay bind-token --sync-url <url>
  ```

  `motebit relay bind-token` writes `relay-operator-tokens.json` in the config directory (mode 0600): one SHA-256 hash per relay URL, never the token. The URL must be given with `--sync-url` in that command; `MOTEBIT_SYNC_URL`, the saved `sync_url` and `--sync` are refused, because the pairing has to be stated in the command. The token comes from `--sync-token`, then `MOTEBIT_API_TOKEN`, then `MOTEBIT_SYNC_TOKEN`; the command prints which one it used and six characters of the hash. It replaces an existing entry for that relay (a rotated token) and says so, says when the same token is already bound to another relay, and says when the two variables are both set and differ. It makes no network request and does not check the token against the relay.

  Every site that sent the token now asks one module (`apps/cli/src/relay-operator-token.ts`) for the token of the relay it is about to contact: the subcommands (`delegate`, `balance`, `withdraw`, `fund`, `discover`, `credentials`, `ledger`, `export`, `migrate`, `federation peers / peer / peer-remove / mesh`, `smoke reconciliation`, `doctor`), the REPL (startup sync and discovery, and the slash commands), and the daemons (`motebit run`, `motebit serve`: event sync, the WebSocket, the task-receipt POST). A token that is set but not bound to that relay is not sent: the command prints one line on stderr naming the source, the relay and the bind command (never the token), and behaves exactly as it does with no operator token set. Each site still reads the same sources, in the same order, as before; none reads a variable it ignored before.

  Also in this release:

  - `motebit federation mesh <url1> … <urlN>` sends the configured token only to the URLs it is bound to; the others get the device token. `MOTEBIT_MESH_TOKENS` (one token per URL, in order) and `MOTEBIT_PEER_API_TOKEN` are unchanged: each is already a pairing typed in the command.
  - `motebit credentials` and `motebit export` with no relay URL no longer resolve any credential (for `credentials`, no passphrase prompt on a local-only run).
  - `/connect` still refuses whenever an operator token is set, bound or not.
  - `motebit relay up` prints the bind command beside the export hint.
  - A relay that redirects: the token is not forwarded to another origin (the platform drops `Authorization` on a cross-origin redirect); a relay that redirects to another path on its own origin carries it there.

  Two sites have no behavioural test because nothing reaches them: `motebit run`'s plan-delegation token factory and `motebit serve --self-test`'s token fallback. Both go through the same module and are held by the `check-cli-operator-token-reader` gate alone.

  Not covered: the desktop app, which keeps one master-token slot and sends it to whatever relay is configured. The record ties a token to a URL you named; it does not prove the relay is honest or that the URL still reaches the same operator.

  ## Migration

  Everyone who uses a relay operator token with the CLI is affected. After upgrading, the first command prints the withheld line and behaves as if no operator token were set, until the token is bound.

  **Before:**

  ```bash
  export MOTEBIT_API_TOKEN=<relay token>
  motebit smoke reconciliation --sync-url https://relay.example.com    # sent the token
  ```

  **After:** bind once, then nothing else changes.

  ```bash
  export MOTEBIT_API_TOKEN=<relay token>
  motebit relay bind-token --sync-url https://relay.example.com    # once
  motebit smoke reconciliation --sync-url https://relay.example.com    # sends the token
  ```

  The bind is **per relay**, **per config directory** (an agent scaffolded with its own `MOTEBIT_CONFIG_DIR` has its own record) and **per URL spelling**: host case, a default port and trailing slashes are unified, but the path is kept, and `http://localhost:3000` and `http://127.0.0.1:3000` are different entries. Bind the spelling you use.

  What each group sees until it binds, and its remedy:

  **1. Admin commands that need the master token** — `motebit smoke reconciliation`, `motebit federation peer / peer-remove / mesh`, the treasury probe in `motebit doctor`. (`motebit federation peers` reads a route the relay registers without a token check, so it should keep working; it no longer attaches the token to a relay it is not bound to.) `smoke reconciliation` refuses locally ("requires a master token"); the federation commands are refused by the relay (401 or 403, `operator-confirm` for `peer` and `mesh`); `doctor` reports the probe as skipped and says the token is set but not bound. Remedy: `motebit relay bind-token --sync-url <url>`. For `federation mesh` over several relays sharing one token, bind each URL, or pass `MOTEBIT_MESH_TOKENS` for that command.

  **2. Commands with a device-token path** — `balance`, `withdraw`, `fund`, `ledger`, `credentials`, `export`, `discover`, `delegate`, `migrate`, REPL sync and the slash commands. They run as this device's identity instead of as the operator. For your own identity the result is usually the same; a query about another identity is refused. Remedy: bind, if you meant to act as the operator.

  **3. A passphrase prompt in scripts.** Every subcommand that falls back to the device token unlocks the identity key, which prompts for the passphrase. A scripted operator command that never prompted will now wait on a prompt, or read stdin. The withheld line is printed before the prompt. Remedy: bind the token (no fallback, no prompt), or set `MOTEBIT_PASSPHRASE`.

  **4. Relays that turn device auth off** (`MOTEBIT_ENABLE_DEVICE_AUTH=false`). There every device-token fallback is refused, so every command in groups 1 and 2 fails until the token is bound. Remedy: bind.

  **5. Daemons holding a token and no device key** — `motebit run` or `motebit serve` whose identity key did not open, or whose config has no `device_id`. Sync, the WebSocket and task receipts stop authenticating. Remedy: bind the token in the daemon's config directory. `motebit run` reads `--sync-token` then `MOTEBIT_SYNC_TOKEN`; `motebit serve` reads `--sync-token` then `MOTEBIT_API_TOKEN`; bind the value the daemon reads. A daemon resolves its token once, when it starts: restart it after binding. (A REPL's slash commands pick a new bind up at the next command; its background sync at the next start.)

  **5a. A daemon with a device key, on a relay with device auth off.** `motebit run` or `motebit serve` whose key opened used to send the operator token first for event sync and task receipts. With the token unbound it now signs as the device, which such a relay refuses, so sync and receipts stop authenticating there too. Remedy: bind the token in the daemon's config directory and restart it.

  **6. A REPL started with a token and no device key.** It gets no delegation wiring at all (it used to delegate with the operator token). Remedy: bind.

  **7. A scaffolded agent or a second config directory.** The record lives in the config directory, so each one binds for itself: `MOTEBIT_CONFIG_DIR=<dir> motebit relay bind-token --sync-url <url>`.

  **8. A relay URL that cannot be bound.** A URL that is not `http` or `https`, does not parse, or contains `@`, `?`, `#`, a backslash, whitespace or a control character has no entry and never gets a token. There is no remedy other than naming the relay by a plain URL without those. For such a URL the withheld line, `smoke reconciliation` and `doctor` say that it cannot have a token bound to it, and print no bind command.

  **9. A damaged `relay-operator-tokens.json`.** A file that does not parse, has another version or holds a non-string entry means no token is sent to any relay; every command says so once and continues. `bind-token` refuses to overwrite it. Remedy: move the file aside and bind again.

  **Why:** a credential must be sent only to the party it was issued for, and an operator token cannot say who that is. The pairing therefore has to be recorded by the owner, once, in a command that shows both halves. The lighter rule — honour a token whenever `--sync-token` and `--sync-url` are flags of the same command — was not taken: two ways to pair doubles what has to be reviewed, and one command per relay is a small cost for a relay operator.

- 99e2137: The CLI uses a relay key only for the relay URL that key signs. It used to hold one relay key (`relay_public_key`) for every relay and pass it for whichever relay a session named.

  With relay A's key held and a session on a second relay B, a paid peer-to-peer delegation (`motebit delegate --sovereign`, or paid delegation from the REPL) was a wrong payment in the ordinary case. A current relay answers the payment pre-flight (`p2p-eligibility`) with the amounts to pay, and with those amounts the client builds the payment without reading any signed relay document: it broadcast one payment whose fee leg went to the treasury derived from A's key, and B then refused the task. The owner had paid a worker, and A's fee, for nothing. That happened whether B served its own signed documents or none at all, and also when B served copies of A's documents or redirected the metadata read to a copy that verifies under A's key.

  The client stopped before paying only when both of these held: the pre-flight answer carried no amounts (an older relay), and the relay's metadata did not verify under the key the client held, because the relay served its own signed documents or none. With no amounts the client reads the fee rate from the relay's signed metadata, which must verify under the held key, and it refused (`relay_fee_rate_unverified`). With no amounts and metadata that did verify under A's key — B serving copies of A's documents, or redirecting the metadata read to such a copy — it built the same wrong payment.

  After this release none of these builds a payment, because the key is not passed at all: a key is recorded for a URL only when the relay's signed metadata names that URL (read without following redirects), its signed transparency declaration names the same key and relay id, and that key is the one this install already holds.

  The CLI now keeps one key per relay URL in `relay-pins.json` (in the config directory, mode 0600). REPL startup, `motebit delegate --sovereign` and the `--grant` pre-flight read only that record, decided once per process, and never fall back to `relay_public_key`. An entry is written only when the relay proves the key for the URL you name it by (its signed metadata names that URL, and its signed transparency declaration names the same key and relay id) and that key is the one this install already holds. `motebit register` writes the entry after everything it does today; an existing install gets its entry on the next start with no action, when its relay signs its URL. An entry is never replaced.

  `motebit register` keeps its order, its messages, the legacy `relay_public_key` field and its existing PIN MISMATCH rule, and gains two exits with code 1:

  - **a damaged `relay-pins.json`**: `register` exits 1 naming the file as its first act, before the passphrase prompt and before any request;
  - **a per-relay PIN MISMATCH**: after the bootstrap and the existing legacy pin step have run, when `relay-pins.json` already holds an entry for this relay under a different key than the one the relay just proved (and that proved key is the install's legacy key), `register` exits 1 naming the file and the entry to remove after out-of-band verification. The registration itself has already succeeded by then, and if the legacy key was unset the existing step has already written it.

  Every other outcome of the added step (no key established, the legacy key not matching, the record locked or unwritable) is a warning with the exit code `register` had before. `motebit verify-release` and `create-motebit rotate` are unchanged. The implementation half in `@motebit/runtime` is in the sibling changeset `cli-relay-pin-per-relay-ignored.md`.

  ## Migration

  Four groups stop getting a relay key until the remedy is applied. Without a key, paid peer-to-peer is off: REPL delegation runs relay-mode, `motebit delegate --sovereign` exits 1 naming the remedy, and the `--grant` pre-flight reports the relay pin as a blocker. Nothing is paid.

  **1. A relay that signs no URL** — a `motebit relay up` started without `--federation-url`, a `pnpm run dev` relay, or a self-hosted relay without the endpoint variable.

  **Before:**

  ```bash
  motebit relay up
  motebit register --sync-url http://localhost:3000   # pinned; --sovereign worked
  ```

  **After:** start the relay so that it signs its URL, then register against exactly that URL.

  ```bash
  motebit relay up --federation-url http://localhost:3000
  # or, for the relay service:
  MOTEBIT_FEDERATION_ENDPOINT_URL=http://localhost:3000 MOTEBIT_FEDERATION_ENABLED=false pnpm run dev

  motebit register --sync-url http://localhost:3000
  ```

  `--federation-url` turns federation on for that relay; `MOTEBIT_FEDERATION_ENABLED=false` keeps it off for the relay service.

  **2. An install whose saved relay URL is an alias** of the URL its relay signs (for example an old default hostname). The message names the URL the relay signs.

  **After:**

  ```bash
  motebit register --sync-url <the URL the relay signs>
  # and change the flag, MOTEBIT_SYNC_URL or the saved sync_url to that URL
  ```

  **3. A second relay.** `motebit register` against a relay whose key differs from `relay_public_key` still exits 1 with PIN MISMATCH, as before. What changes: a session that names that second relay anyway now gets no key instead of the first relay's key. That is the fix. The remedy is the one PIN MISMATCH already gives: verify the relay's key out of band, remove `relay_public_key` from `config.json`, and run `motebit register --sync-url <relay>`. One install still holds a legacy key for one relay at a time.

  **4. A first start that cannot reach the relay**, reaches it more slowly than five seconds, or names it by a URL that redirects — and a relay URL written with a backslash, a tab or newline, `?`, `#` or `@`. The entry is attempted once per process, so that session runs without a key; the next start tries again. Until an install has its entry, a start can wait up to about ten seconds on the two requests, and five more on the record's lock.

  **After:** for a relay that was unreachable, the entry is attempted again on the next start and by `motebit register --sync-url <relay>`. For a relay that answers more slowly than five seconds there is no remedy on the client in this release: the next start and `register` both retry, each with the same five-second limit on each request, and there is no longer-timeout path. Name a redirecting relay by the address it redirects to; name the relay by a plain `http(s)` address. A relay whose real path contains `@` has no remedy in this release.

  If `relay-pins.json` is damaged, no key is used and `motebit register` exits 1 before prompting. When the file was written by a newer version, upgrade the CLI. Otherwise move the file aside, and keep it (do not delete it) so its entries can be inspected. Moving it aside does not restore the record. An entry is re-established one relay at a time, and only when both of these hold at that moment: the relay still passes the full check (its signed metadata names the URL you name it by, and its signed transparency declaration names the same key and relay id), and the key it proves is the one this install holds as its legacy `relay_public_key`. For the relay whose key is the legacy key, that happens on the next start that names it (the REPL, or `motebit delegate --sovereign`) or on `motebit register --sync-url <that relay>`. Entries the file held for any other relay are lost: one comes back, by the same two routes (a later start naming that relay, or `register` against it), only once the install's legacy key is that relay's key and the relay still passes the full check.

  **Why:** the fee leg of a paid peer-to-peer delegation is an irreversible onchain payment to a treasury derived from the relay's key. A key recorded without the relay it belongs to cannot be used safely on any other relay, and "one key for all relays" made the wrong payment the default whenever a session named a different relay. Binding each key to the URL the relay itself signs is the smallest rule that makes the wrong payment unrepresentable; the cost is that a relay must sign its URL before the CLI will pay through it.

- 9c9081e: A paid hire is ranked on, and pays, one price; the worker it pays is chosen by its owner, never by discovery order. (Published half; the runtime, planner, semiring and web half is `paid-hire-selection-ignored.md`.)

  - `@motebit/protocol`: adds `MAX_ACCEPTED_FEE_RATE` (0.05), beside `PLATFORM_FEE_RATE` — the highest relay fee rate a paying client accepts from a relay's signed discovery metadata. The client-side enforcement of the 5% fee: a signed rate above it is refused before anything is priced.
  - `motebit`: `delegate --sovereign` now requires `--target`, and refuses a target you have blocked. Both refusals happen before any key is unlocked or any request is sent. A sovereign hire also refuses an amount or fee that is not the worker's price for the exact capability (`price_mismatch`) and a relay fee rate above 5% (`relay_fee_rate_above_cap`).

  ## Migration

  **Before:**

  ```sh
  motebit delegate --sovereign "summarize this paper" --capability web_search
  ```

  paid whichever worker the relay's discovery listed first for the capability.

  **After:**

  ```sh
  motebit                       # then, in the REPL:
  /discover web_search          # pick a worker
  motebit delegate --sovereign "summarize this paper" --capability web_search --target <motebit_id>
  ```

  `--target` is required. A target you have blocked is refused: unblock it first to hire it.

  **Why:** discovery order, or a listing priced for another capability, chose who was paid. A worker ranked at one price could be asked for its highest price by the relay, and the one-shot CLI has no first-person ranking to choose among workers. Naming the worker makes the paid counterparty the owner's decision.

### Minor Changes

- 0408695: Plan steps delegated by `motebit delegate --plan` go only to the relay that command is bound to, and the daemon, `serve` and a REPL with no delegation credential read worker capabilities from the configured relay again.

  - **`delegate --plan`** no longer builds its own HTTP-polling step adapter. It asks the runtime for one (`runtime.createPollingDelegationAdapter()`), built from the relay binding the command already makes. The adapter reads the relay URL and token from that binding on every request, mints a `task:submit` token for each submission (it used to mint one up front) and a `task:query` token for each poll, and sends every request through a fetch that refuses once the binding ends. A step it submits records that relay; a held step is never resubmitted or polled at another relay. `--sovereign` (still disabled) discovers through the bound relay; the runtime's sovereign factory no longer takes a URL. The 402 remedy text is unchanged (`planStep402Remedy`). A relay URL that cannot be pinned (for example one with `?`) cannot delegate plan steps, and the command says so and exits.
  - **The daemon (`motebit run`) and `motebit serve`** bind the configured relay with no delegation tool and no tap path, so the hardware-attestation capabilities read names it (it named no relay after the single-binding change). **A REPL with neither a device key nor an operator token for its relay** does the same. Stated cost: on these three paths, retrieving a delegation result (`/result`, including its acknowledgement) now reaches the configured relay instead of answering "not connected". No money or credential moves on that path, and the relay reached is the one configured.
  - **The daemon's plan-step adapter is removed.** It was never used: goals run on the scheduler's own plan engine, which has no adapter, so a goal step that needs a remote capability still fails "not available locally", as before.
  - **Held steps after upgrading:** a delegated step that was already held when you upgrade has no recorded relay, so it stays held and keeps blocking new plans for its goal, even if its relay is live. It is never polled or resubmitted. It resolves only when another device that recorded it settles it and the result syncs here; an owner action to abandon a held step is not part of this release. A goal whose step is held at a relay that is gone for good stays blocked for the same reason.
  - **`motebit goal list`** ends with the held-step record when any step is held: each held delegated step's plan, step, why it is held, the relay it waits for and since when, with guidance ("waiting for relay <pin>", or what it is waiting for). The command binds no relay, so a step is shown with the relay it waits for, never as "not the relay connected now". It lists every step the goal runner (which, like this view, has no local capabilities) blocks a goal on, so a blocked goal never shows an empty record: a Running step with a required capability, a relay row, or a relay row that cannot be read. A step with neither a relay row nor a task id says only that no relay or task was recorded for it. It offers no action that ends a step.
  - **A step whose relay cannot be recorded** fails before it is sent, and its plan fails; the goal re-plans on its next run. Nothing is sent for it, so nothing is paid for it.
  - **Interim limitation:** a legitimate relay key rotation strands steps held under the old key until authenticated key continuity and governed recovery exist.

  The runtime half is in `runtime-plan-step-adapter-ignored.md`.

- f4fbc5e: An approval recovered after a restart runs a relay-bound tool only under the relay it was approved under.

  The daemon's approval queue now records, for every paused call, the relay it was decided under and whether its tool is relay-bound (migration #54, three nullable columns). Both writers — a goal turn's pause and a plan step's pause — copy these from the pause itself, never from the binding at write time. When an approval is decided after a restart, a relay-bound tool (`delegate_to_agent`, `discover_agents`, `retrieve_task_result`) runs only if the bound relay is the same relay with the same pinned key; otherwise the run ends "approved under another relay than the one bound now — not executed (relay_changed)", and nothing is sent. Rows written before this release, and rows stamped under a relay URL that cannot be pinned, are refused for relay-bound tools; a pre-release row whose tool is not registered at restart is refused as "approved before relay recording and its tool is not registered now, so it cannot be checked against the bound relay — not executed (relay_changed)". A `relay_changed` refusal the runtime itself made for a relay-bound tool is reported the same way as the drain's own and, like it, does not count as a goal failure; a tool's own failure is still a counted failure, even when its text is the refusal's text (only the runtime's own refusal paths produce the refusal the drain accepts). Each refusal says only what is known: another relay is bound, the same relay's pinned key has changed, no relay is bound, the tool is not registered under the current binding, no relay was recorded with the approval, or the runtime's relay check refused although the bound relay matches. The runtime half is in `runtime-recovered-approval-relay-ignored.md`.

- f0230df: Delegation follows one relay binding, and a paid result says which relay owes it.

  The REPL, `/connect`, `motebit delegate` and the molecule runtime bind the runtime's single delegation relay (`bindRelay`) instead of enabling delegation and taps separately. Paid-result records in the SQLite ledger now name their relay (a new nullable column, migration #53; existing rows read with none). `/result <task>` for a payment owed by another relay than the one this session is on answers "owed by <relay> … nothing was sent" instead of asking the current relay (which answered "not found"). The hardware-attestation capabilities read after a hire goes to the relay of that hire, and nothing is read while no delegation relay is bound. So `motebit serve`, the daemon, and a REPL that has a sync URL but no delegation binding (no device key and no bound operator token) no longer make that read. That read only adds hardware-attestation scoring to a worker's trust record — it gates nothing — and part 4b (plan-step delegation under the binding) restores it for receipts that arrive outside a delegation call.

  The `--pay-new-agents` option's documentation now names the binding it is forwarded into.

- a676f33: Outbound tools are refused on every path while a session is medical, financial or secret, whatever the provider (outbound-sensitivity containment, increment A0).

  The refusal used to be a wrapper on the AI loop's tool registry only, and it let an on-device provider through. `invokeLocalTool`, `executeToolGated`, the approval resume, the attached surface and every serve path called the raw registry, so an outbound tool's handler ran at Medical. It is now one hook installed on the runtime's tool registry, before the money guard: effective sensitivity ≥ Medical and `outbound !== false` ⇒ refuse. The model's location and the tool's destination are independent boundaries, so the provider-sovereign carve-out stays only on the AI-call boundary.

  - **Behaviour change (motebit):** on-device users lose outbound tools while elevated (web search, read_url, delegation, MCP tools), in the loop and everywhere else. A tool that does not declare `outbound` counts as outbound and is refused while elevated. External and MCP tools are always outbound, even when their definition says `false`.
  - **`motebit serve`:** a served tool executes under the request's served principal. Every HTTP caller, including a static or pluggable bearer whose caller identity is undefined, is a foreign caller and gets a content-free refusal that never reveals the owner's tier or provider mode.
  - The refusal is returned, never thrown, and is recorded as denied, not failed: the AI loop's and `invokeLocalTool`'s receipts, the approval resume's receipt, a `serve --direct` task receipt, and the execution ledger. A refused money tool spends no ceiling and no nonce, and a foreign caller's refusal names neither the tier nor the money meter.
  - **`@motebit/protocol`:** the `ToolDefinition.outbound` doc now states the enforced rule (absent counts as outbound; external tools are forced to `true`). The type is unchanged; making the field required is a deferred major.
  - **`create-motebit`:** the scaffolded `fetch_url` example declares `outbound: true` and `echo` declares `outbound: false`.

- 0439665: Sealed agent commands (`spec/signed-request-envelope-v1.md` §11), and a CLI with no identity key no longer syncs at all.

  - `@motebit/crypto`: a remote command for a runtime verb may now be SEALED. New exports: `agentCommandSealedAudience` (`agent-command-sealed/{motebit_id}`), `agentCommandSealedPayload` (`{command, sealed_args}`), the AAD builders `agentCommandRequestAad` / `agentCommandResponseAad`, the closed set of plaintext refusals (`AGENT_COMMAND_REFUSALS`, `agentCommandRefusal`, `readAgentCommandRefusal`, types `AgentCommandRefusal` / `AgentCommandRefusalResult`), `AGENT_COMMAND_RUNTIME_VERBS` and `AGENT_COMMAND_SEALED_CAPABILITY` (`sealed_commands`). `signAgentCommandEnvelope` takes an optional `sealedArgs` (exactly one of `args` / `sealedArgs`; a sealed command requires a `nonce`). `verifyAgentCommandEnvelope` takes an optional `sealedArgs` and accepts either shape, the envelope's audience choosing which; a frame carrying both fields, or the one its audience does not name, or a sealed envelope with no nonce, is rejected; a sealed envelope verifies as `{ ok: true, sealed: true }`. Callers that pass neither new field see no change. A verifier that predates this rejects a sealed envelope on audience.
  - `motebit`: `halt --remote` (and every remote command the CLI sends) goes sealed: the arguments and the answer cross the relay as AES-GCM ciphertext. `motebit run` and `motebit serve` announce `sealed_commands`, answer only the sealed shape, refuse a plaintext runtime verb with "this device requires sealed commands; update the requesting client" (the verb is not executed), and seal every answer, error text included. A replay refusal no longer carries the replay store's error text.
  - `motebit`: with no identity key (no passphrase, a failed decrypt) the CLI builds no sync transport: no event push, plan sync, conversation sync or HTTP fallback, and `motebit run` holds no relay socket. It prints "sync paused: unlock the identity to enable encrypted sync" and runs offline; goals still run locally, and a remote command is answered "nothing delivered" by the relay. Before, all of that synced in plaintext.

  Behaviour change: a phone or CLI that predates this is refused by an updated runtime ("update the requesting client"), and an updated requester gets "device needs update" (nothing delivered) from the relay when the only connected runtime predates it.

### Patch Changes

- dfc09cc: The approval prompt no longer promises a spend ceiling that nothing enforces. When the REPL was started with `--budget`, a paid hire's approval said "Amount: the worker's listing price, capped at $X by --budget". No payment path in the REPL checks that value, so the cap did not exist. The line now reads "Amount: set by the worker's listing at hire time. --budget $X is not enforced at payment time." Without `--budget` it reads "Amount: set by the worker's listing at hire time (no --budget set)."

  The `motebit delegate --budget` help text and the CLI README now say what the flag does: with `--sovereign` it is a spend ceiling, fees included, checked before payment; otherwise it is only a price hint passed to discovery (default 10) and is not checked at payment. The old text ("Max spend in USD (default: from listing price)") claimed a cap on every path and a default that does not exist.

  Text only (help, README, the prompt, and a source comment that called the REPL value a ceiling). No behaviour changes.

- dfc09cc: A malformed `--budget` on `motebit delegate --sovereign` now refuses instead of silently meaning "no ceiling".

  - `@motebit/protocol`: new export `parseDollarsToMicro(dollars: string): number | null`. It parses an exact decimal-dollar string (digits, an optional `.` and one to six decimals; no sign, `$`, exponent, whitespace or trailing text) to integer micro-units with no float, accepting `0`. Anything else, including more than six decimals or an amount above `Number.MAX_SAFE_INTEGER` micro-units, returns `null`. Unlike `parsePositiveMicro`, it takes a string, converts exactly, and accepts `0`.
  - `motebit`: `delegate --sovereign --budget <dollars>` is parsed with `parseDollarsToMicro` before the identity key is unlocked, a token is signed, or the relay key record is read. A value it refuses exits 1 with a message naming the value and saying nothing was unlocked or sent. Before, the flag went through `toMicro(parseFloat(...))`: `$5`, `abc` and an empty value became `NaN` and `Infinity` became `Infinity`, and both skipped the ceiling check, so the payment went ahead with no ceiling; `-1` became a negative ceiling.

  Behaviour change: `5abc` and `1e3`, accepted before as $5 and $1000, now refuse, and more than six decimals refuses instead of rounding. Those old readings were already wrong. `--budget 0` is accepted and refuses any paid hire. An omitted `--budget` is still "no ceiling". Non-sovereign `--budget` (a discovery price hint) is unchanged.

  The runtime side of the same fix is in `budget-ceiling-ignored.md`.

- da9d87b: In the `motebit` chat REPL, `/connect <url>` no longer half-switches relays, and it never sends an operator token.

  Before, in a session already using relay A, `/connect B` registered this device with B, printed "Interactive delegation enabled" and "Connected to B" while the delegation tool kept submitting to A, sent B the operator token when one was set, and overwrote the saved relay with B, so later relay commands and the next launch could use B with A's pinned key.

  Now:

  - In a session that is already on a relay, `/connect` sends nothing to any relay and changes nothing (no registration, no saved config, no in-memory relay). Naming another relay prints why it was refused; naming the session's own relay prints that the session is already on it.
  - `/connect` never sends an operator token. In a session on no relay, when one is set by `--sync-token`, `MOTEBIT_API_TOKEN` or `MOTEBIT_SYNC_TOKEN`, it refuses before any request and names that source. In a session already on a relay the refusal above comes first and names no source. `/connect` is available in a session started with no relay and no operator token, where it works as before and authenticates with device-signed tokens only.
  - `/connect /` (a URL that is empty once trimmed) prints the usage line.
  - As before, a session that lacks a signing key or a device id is refused before any request; both halves of that check are now under test.

  Given up: `/connect` on the session's own relay no longer re-reads the agent list or re-sends the device registration, and no longer writes that relay to the saved config; there is no in-session way to save a different relay for the next launch; and a session with an operator token cannot use `/connect` at all.

  Not changed by this change itself: which relay key and which operator token a relay named at launch is paired with. The same release changes both, in their own entries: the relay key is kept per relay URL (`cli-relay-pin-per-relay.md`), and an operator token is sent only to a relay it was bound to with `motebit relay bind-token` (`cli-operator-token-per-relay.md`), so a relay named at launch no longer receives an operator token just because one is set in the environment.

- ef107a7: `motebit --grant <id>` and `motebit serve --direct --grant <id>` no longer present a standing grant on a turn where a relay's revocation feed could not be read. A timeout, a network error, a redirect, a non-2xx answer or a body that is not the feed used to count as "nothing revoked", so a grant revoked on another machine still verified whenever the relay was unreachable. Now a failed pull presents no grant for that turn: in chat, money actions ask for approval; on a direct task they are refused. Each outage is announced once, in one line that names the failure and the relay's host (for example `HTTP 429 (relay.example)`), never a URL or an error's own text; it is announced again when a different relay starts failing, and after the relays have answered again.

  Each turn the pull goes to every relay named by any source: the `--sync-url` / `--sync` flag, the `MOTEBIT_SYNC_URL` environment variable, the saved config's `sync_url` (re-read each turn), and every relay the session has used. All of them, not the winning one: a revocation posted to the config relay is seen by a session started with `--sync-url` for another relay. In chat, a session started with no relay and no operator token can name one with `/connect <url>`, which adds it to the session; in a session already on a relay `/connect` is refused, sends nothing and adds nothing. Every relay the session has used stays in the pulled set for the life of the process. If any pull fails, the grant is withheld; the records are merged. With no relay named anywhere, or when every pull succeeds, nothing changes.

  Changed: `motebit grant revoke` now propagates to the relay named by `--sync-url` > `MOTEBIT_SYNC_URL` > config `sync_url`. Before, it posted to the config `sync_url`, else the environment, and ignored the flag. A CLI on another machine that has not been upgraded still pulls only its own config or environment relay, so revoke against the relay that machine uses.

  The cost: a stale or unreachable relay left in the config or the environment under a flag override now withholds the grant every turn until it is removed; a relay the session connected to earlier keeps being asked until the process restarts; N relays mean N pulls per turn, each against that relay's 30 requests per minute per-address limit; and an `http://` relay URL that redirects to `https://` withholds until the URL is corrected. Not covered: a relay that omits a revocation, or a wrong relay URL (the feed is unsigned).

- a9ecc98: Test-only: the p2p-eligibility fixture test registers its worker with the worker's own identity-derived wallet, matching what a relay with device-authority containment serves (a registered settlement address is served only when it is derived or written by the identity key). No published behaviour changes.
- 50f786c: Fix small CLI bugs found in review.

  - `motebit run` and `motebit serve` no longer send a served task's receipt with `Authorization: Bearer null` (#1300). Both receipt posts now go through one helper, `postTaskResult`. When there is no operator token and no `device_id` to mint a `task:result` token with, the post is skipped and the daemon logs why, because the relay refuses an unauthenticated receipt anyway.
  - Piped input drives the REPL (#1296). When stdin is not a terminal, `\n` is Enter (and `\r\n` is one Enter, even split across reads), so `printf '/quit\n' | motebit` exits; on a terminal the keys are unchanged (Ctrl+J is still not Enter). Lines a script sends before the prompt is ready are kept and read in order when stdin is not a terminal. End of input ends the REPL through the same exit as `/quit`; a final line without a trailing newline is still read first.
  - A pipe can never answer a y/n consent question. When stdin is not a terminal, the REPL's `Allow? (y/n)` approval prompt answers no without reading and says why, and it never consumes lines queued before it appeared. The same holds for the subcommand y/n questions read from stdin, which changes scripted runs:
    - `motebit sync retire` / `clear-intent`: a piped answer is now no; `--yes` still acts without asking.
    - `motebit skills run`: a piped answer is now no; `--auto-approve` (or `MOTEBIT_AUTO_APPROVE=1`) still approves without asking.
    - `motebit migrate depart --waive`: it has no `--yes`, so a piped run now always cancels.
    - `motebit seed`: a piped "written down" acknowledgment now records nothing.

    Type-to-confirm gates are out of this change: `motebit restore`'s "Type REPLACE IDENTITY" is read from stdin as before.

  - `/proposal <id>` no longer ends the REPL when the relay answers without a field it reads (#1298). Every slash command that reads relay JSON (`/propose`, `/proposals`, `/proposal`, its `accept`/`reject`/`counter` answer, `/discover`, `/delegate <prefix>`, `/deposits`, `/ledger`, and `motebit ledger`) now checks the answer's shape first and prints "Unexpected response from relay (…)" naming the bad field. A discovery answer with some malformed rows keeps its valid rows (so `/delegate <prefix>` still resolves a valid match) and prints how many it skipped. Relay text these commands print goes through `sanitizeRelayText`, and relay-supplied proposal ids are URL-encoded in request paths.
  - `motebit doctor` and `motebit smoke reconciliation` read the relay's current treasury-reconciliation answer, `chains[]` with one entry per reconciled chain (#973). They used to expect a single top-level `stats`/`loop_enabled`/`chain`: smoke refused every current relay as "older", and doctor reported "probe failed". Each chain is now judged on its own; the relay's verdict is the worst verdict of a chain whose loop is enabled, and a stale or drifting chain fails the probe. **Output format change:** smoke prints the overall `verdict=…` line once, then one `chain=<id> chain_status=<verdict> treasury=<address>` line per chain, with `treasury=` now inline on the chain line, so `grep verdict=` on smoke's standard output matches only the relay's verdict. Relay values on smoke's and doctor's treasury lines are held to a strict format: a chain id or address holding whitespace, `=` or a quote prints as `(malformed)`, and `current_drift_micro` is printed only when it is an integer string (otherwise `(malformed)`), so relay text cannot forge a key or print escape codes on those lines. When the relay probe itself fails, smoke exits 1 with one sanitized `Error:` line on standard error that may quote the relay's error body.

  Each of these fixes, including those made in review, is covered by a test that was seen to fail with the fix removed.

- d307eb6: `motebit run` and `motebit serve` now meter standing-grant spending against the persistent spend store. Both daemons accept a grant this identity signed, but neither passed a `grantSpendStore`, so the runtime fell back to the in-memory store and a grant's window and lifetime ceilings reset on every daemon restart. Both now build their runtime config through `daemonRuntimeConfig`, which requires the store and is given the daemon's own database store (the same one the REPL uses). A restart no longer resets a grant's ceilings or forgets a spent token. `check-money-authority` gains assertion 7. For each `new` or `super` call whose target resolves by type to `MotebitRuntime`, it follows the config through object literals, the CLI config builders, spreads of literals, conditionals and casts. A config that sets `identityPublicKeyHex` must pass a `grantSpendStore` on every branch, and a config part it cannot follow fails the gate. It does not see every way a runtime can be constructed, and it does not check that a passed store is durable.
- 511b94f: Plan steps now stop retrying a refused submission because the refusal is marked where it is read, not because the error message contains "Relay task submission failed" or "HTTP 402" (#923 PR 0 follow-up). This covers both the relay-socket adapter and the HTTP-polling adapter used by `motebit delegate --plan`. A relay refusal, including a 402, is still reported once and never retried. A worker's failed receipt whose text happens to contain either phrase is now retried on another worker, as any other worker failure is.

  Relay text is sanitized at more of the places that print it:

  - `motebit delegate` and the REPL's `/delegate` sanitize a 402's relay error code, capped at 64 characters. A 402's message is now capped at 200 characters with a "… (N more characters)" suffix, so text such as emoji is no longer cut off at 300 UTF-16 units without the suffix.
  - `motebit delegate` sanitizes a discovery failure.
  - The REPL sanitizes relay error text for `/discover`, agent-prefix resolution, proposals and deposits, and for a refused device registration in `/connect`.
  - `motebit delegate --plan` and the goal scheduler sanitize a step's failure, a plan's failure or held reason, and the scheduler's "awaiting result" line, capped at 500 characters because the relay's reason comes after the step description.
  - `delegate --plan` also sanitizes a worker's result summary (capped at 200, as before), a failed sovereign attempt's error, and the task and agent ids it shows (their first 12 characters).

  Not every printed string is covered yet. Single-step `motebit delegate` still prints the worker's full result as it is, and the plan title and step descriptions written by the local model are printed as they are. Deferred: sanitizing relay text where the planner and runtime build their error messages, pending a check that the layer rules allow it, and making sure a long step description cannot push the relay's reason past the cap.

  New tests cover the sanitizing of relay text printed or returned by `motebit delegate` (including `--plan`), the REPL's `/delegate` and `/connect`, the goal scheduler and `motebit serve --self-test`.

- 515c37c: `motebit serve`: when your policy refuses a tool for another agent, that agent no longer learns how your policy is set up (#970).

  Before this fix, a refusal sent to a caller carried the policy's own reason. That reason could name your operator-mode setting ("Enable Operator Mode for higher-risk tools"), say that a domain is not on your allowed-domains list, say that a tool is on your deny list, or name your approval band and deny threshold. It reached the caller on every door: a served MCP tool call, `motebit_query` and `motebit_task` (the policy refusal sits in the tool result the model reads, and the model's answer goes to the caller), a `serve --direct` task's signed receipt, and an attached frontend's tool call.

  Now every principal other than you gets one fixed refusal, "Refused: this motebit cannot serve this request right now." It is the same text a caller already gets when your session's sensitivity tier refuses its request (#943). The decision itself is unchanged: what was refused is still refused, and what was allowed still runs. Your own calls (the stdio MCP host, your own turns) still get the full reason, and the audit log and your event log keep it, so you can still see why a caller was refused.

- ccccb27: `@hono/node-server` ≥1.19.19 (GHSA-jpvv-r467-5p4w, fixed in 1.19.18): a backslash in the request path was parsed as a path separator, so a reverse proxy that allows or denies by path prefix could be bypassed. The upper-bounded override floor rises with it. GHSA-rmxm-3fg6-px4f (`serveStatic` decodes the path twice) is fixed only in 2.x and is not reachable: nothing in the repository uses `serveStatic`; recorded in `docs/security/dependency-triage.md`.
- d45d46c: `motebit wallet swap` is disabled. The swap signed a transaction built by Jupiter's HTTP API with your identity key without inspecting it, so a compromised or intercepted API response could have moved funds or changed account authority. The command now refuses with "swaps are disabled until intent-bound transaction validation exists" and tells you what to do instead (fund USDC on the Solana network directly and keep at least 0.005 SOL for network fees). It refuses before asking for your passphrase and makes no network call.

  The wallet no longer tops up SOL automatically by swapping USDC. A payment or transfer from a wallet holding less than 0.005 SOL is refused before anything is signed, with a message telling you to fund SOL directly. Payments from a wallet with enough SOL work exactly as before. The `motebit wallet` guidance and the grant preflight remedy no longer mention swaps or automatic gas.

  The wallet-side change is in `jupiter-swaps-refused-ignored.md`.

- 343559f: `/forget` (and every signed memory delete) now logically redacts the deleted
  memory's content from the local event log before the deletion certificate is
  signed, and keeps a tombstone set so a later sync pull or replay is stored
  redacted. Before, the `memory_formed` event kept the content until the
  retention horizon advanced. A store that cannot redact refuses the delete with
  no certificate. Physical erasure of the database file's old bytes is not
  claimed. Bundled from `@motebit/privacy-layer`, `@motebit/event-log` and
  `@motebit/persistence` (sibling changeset).
- a676f33: A money tool's spend is now committed at the last step before its handler runs, so a call refused after the decision spends no ceiling and no nonce (outbound-sensitivity containment, F3-core).

  Before, `executeToolGated` and the AI loop charged the grant's ceiling and nonce first, then dispatched; a tier rise, an `unregister`, a definition swap, or a model or presence change in between refused a call whose authority was already spent. They now only prepare (check and dry-run), and the registry's money guard commits with the store's synchronous `tryConsumeSync` as the last step before the handler. Every refusal there is a marked refusal recorded as denied, including a SQLite `SQLITE_BUSY*` conflict between two processes sharing `motebit.db`. A decided money call never carries into a later turn: the loop's decisions are bound to the turn and grant and discarded at turn end, and a capability presented in another turn is refused as stale. The rail seam (`moneyBinding: "late"`) meters exactly as before.

- 427659c: `motebit_remember` is governed on every serve path (#956).

  A remote caller's memory write now goes through one governed write on all three paths (`motebit serve` in-process, `motebit serve` attached to a running daemon, and any service built on the MCP server's `wireServerDeps`):

  - Secret-bearing content (API keys, tokens, passwords) is refused and nothing is written. The service path previously stored it.
  - Content with prompt-injection patterns is refused. The daemon paths previously stored it at a capped confidence of 0.3.
  - The write runs under a fixed governance floor. The owner's own memory-governance settings no longer apply to remote writes, and this includes the owner's own stdio `motebit_remember`.
  - While the session is at the Secret tier, every remote write is refused.
  - A `sensitivity` that is not a sensitivity level, including an empty string, is refused. The in-process and service paths previously replaced it with the session tier.
  - A refusal carries no reason. A caller other than the owner gets `Refused: this motebit cannot serve this request right now.` for every cause. The owner's stdio session gets `Denied: memory rejected by governance`, `Denied: invalid sensitivity`, or `Memory write failed: <error>`. Previously the daemon returned the governor's reason, which could reveal the session's sensitivity tier.
  - A refused write is logged without its arguments.

  The attached-daemon frame is renamed from `memory_store` to `peer_memory_store`. If an attached `motebit serve` and the running daemon are on different versions, `motebit_remember` returns a refusal and nothing is written until both are upgraded. Every other tool keeps working.

- f01e1f6: `motebit repo-task run` takes `--author "Name <email>"`, the git author and committer of both commits. The default is unchanged. A repository whose required checks read the commit identity (a CLA check links the email to an account) can now take a governed change: with the default, unlinked identity, such a check cannot pass. Who acted is still the signed bundle's to say, never the git author's. A value git would not record verbatim (a malformed one, one Node could not decode as UTF-8, one over 256 bytes in its name or email, or one beginning or ending with a character git strips) is refused before the first model call.
- 483f746: `motebit repo-task run` adds a publish condition to its "To publish" output: the pull request's title and body must not contain the word "committer". GitHub's merge queue re-wraps the squash commit's message and, when it signs the commit, inserts a copy of its signature block after every line that begins with that word. The landed commit then fails its own signature, so the change can never verify offline. The `repo-task run` module also exports its `--author` parser, its rule that the output directory must not be inside the repository, and its default commit identity. The negative acceptance fixture (`scripts/governed-change-fixture.ts`, a repository script that is never published) uses these exports instead of copying the rules.
- a9717ce: A committed key rotation now invalidates the previous seed backup. A recovery seed is one key, and `motebit rotate` mints a new random key. The backup acknowledgment (`seed_backed_up_at`) was a bare timestamp, so after a rotation `motebit seed` still said "recorded" and the startup nudge stayed silent, while the paper seed recovered only the retired key.

  - **Binding.** The acknowledgment is now bound to the key and identity it covers (`seed_backed_up_key`, `seed_backed_up_motebit_id`). These are local config only, never wire.
    - `motebit seed reveal` binds the key the revealed seed derives and the identity it was shown for.
    - `motebit restore` binds the key the entered seed derives.
  - **Reading it.** The CLI reader (`seedBackupPostureOf`) reads "not backed up" whenever the bound key is not `device_public_key`. Every commit path invalidates it, including an interrupted commit finished later; an abandoned or refused rotation leaves it alone.
  - **Nothing is deleted.** The old acknowledgment stays as the record of the retired key, and `motebit seed` says the recorded seed is for a retired key and should be kept.
  - **One notice.** `motebit rotate` says once that the seed changed.
  - **Legacy acknowledgments now require one re-confirmation.** An acknowledgment recorded before this release (a timestamp with no key) is never honoured: `motebit seed`, `motebit doctor`, `motebit keychain` and the startup line ask the owner to re-confirm the recovery seed once with `motebit seed reveal`. Nothing on disk can prove which key such an acknowledgment covered.

  The binding rule lives in `@motebit/surface-kit` (sibling: `rotation-invalidates-seed-backup-ignored.md`).

- 0439665: Sealed remote commands: the command-frame key is now zeroed on every exit path. `halt --remote` zeroes the key it derived even when the request fails or signing throws, and `motebit run` / `motebit serve` zero the key they open a command with after every answer, a failed one included. The relay now reads `args: null` beside `sealed_args` as absent, the same way the runtime does.
- 0439665: Remote-command replay guard: an envelope is now remembered by its canonical signature bytes and its signed nonce, not by the signature string that arrived. Base64url decoding accepts several spellings of one signature (trailing `==`, a final character whose unused bits differ, embedded whitespace), so a captured command re-spelled that way passed the guard as new and ran again. `motebit run` and `motebit serve` now refuse it as a replay.
- a9717ce: A seed-backup acknowledgment is never carried onto a new identity, and the backup status never reports an old seed as covering a different key or identity.

  - **Carried acknowledgments.** Some writes replace the identity in `~/.motebit/config.json`:
    - a `motebit` first-launch mint;
    - `motebit restore` of another identity;
    - `create-motebit`'s "Overwrite?" path;
    - the desktop's identity switch.

    These writes move the replaced identity's acknowledgment aside into `seed_backup_prior: [{ at, key, motebit_id }]`. It is kept, never deleted, and never treated as current. A restore that records a fresh acknowledgment keeps the fresh one current and keeps the replaced one aside. A stale snapshot saved after the identity changed takes the disk's acknowledgment along with the disk's identity.

  - **Legacy acknowledgments now require one re-confirmation.** An acknowledgment with no bound key is never honoured, whatever the identity file or the clock says. The owner is asked once to re-confirm the recovery seed (`motebit seed reveal`).
  - **The identity is bound too.** A new acknowledgment also records `seed_backed_up_motebit_id`.
    - For another identity it reads "not backed up for this identity", never "retired".
    - "Retired key" is said only for a known earlier key of the same identity.
  - **Reveal race.** `motebit seed reveal` re-reads the config before recording. If the identity or key changed while the seed was on screen, nothing is recorded, and it says so.
  - **Keychain wording.** `motebit keychain enroll` uses the same wording as the other readers.

  Sibling: `seed-backup-not-carried-ignored.md`.

- 8680210: `motebit smoke x402` signs only the payment the smoke itself computed. The buyer signed whatever the relay's 402 asked for: any amount, `payTo`, asset, network, transfer method (including an unlimited permit2 `approve`), extensions and validity window. With `--mainnet` the buyer EOA holds real USDC, so a buggy or compromised relay, or anyone in the middle of a non-TLS relay URL, could take the whole balance.

  Now a policy registered on the x402 client keeps a requirement only when it is x402 v2, scheme `exact`, on the smoke's own network and USDC contract, EIP-3009 (no permit2 or EIP-2612), with an `amount` of decimal digits at most 10526 atomic USDC ($0.010526: the relay's gross-up of the $0.01 listing at the default 5% fee, computed in integers), and an integer `maxTimeoutSeconds` in (0, 600]. A 402 that declares any extensions is refused. A relay charging more than the default fee is refused too; that is intended.

  The ceiling is per run, not a wallet limit. Nothing aggregates across runs, so N runs can pay N times. The 402's `payTo` is still the relay's word; the ceiling bounds that loss to $0.010526 per run.

  Failures now say which of three things happened: the smoke refused the 402 ("Nothing was signed"), the request failed before any payment was created ("Nothing was signed"), or an authorization WAS signed. The last report names the payer, nonce and expiry, says not to rerun before it expires, and points to the onchain `authorizationState` as the truth. A failure inside payment creation that comes after the signature is reported as signed too. Before this change, a failure after signing did not say that money might have moved, which invited a rerun that paid twice.
  - @motebit/state-export-client@0.7.3

## 2.3.2

### Patch Changes

- 54f459a: Clients now name the worker a task is for, and report a relay's coded 402 in the relay's own words (#923, PR 0 "client first"). The relay code is unchanged, and every change works against the current relay and against the relay that ships the #923 money core. One price changes as a result. The relay prices a pinned task by its one named capability, so the self-test is now priced at that tool's listed price, or at the listing's highest price when the listing does not name that tool, instead of the sum of the whole listing. It is 0 only when that price is 0 or the listing is unpriced.

  - `motebit serve --self-test` names this motebit as `target_agent` on its self-delegation. A `target_agent` equal to the path agent pins the task, so the probe runs on this motebit or on no one and is never handed to another worker. Relays already accept this body.
  - When the self-test submission is refused with a 402 that carries a relay error code, the `[self-test]` line prints that code and the relay's message instead of "Fund the agent's budget on the relay." A deposit does not clear every 402 (a `TASK_P2P_PROOF_REQUIRED` settles P2P). A 402 with no code (the x402 challenge) still says to fund. The relay's text is sanitized before it is printed.
  - The REPL's `/delegate <id>` names `<id>` as `target_agent`, as `motebit delegate` already does, so `/delegate <your own id>` stays on this motebit and `/delegate <other>` is pinned to that agent whatever token carries it.
  - The runtime reads the relay code `TASK_NO_ELIGIBLE_WORKER` (a capability-routing request no worker can take) as `no_routing` ("no agents available") instead of an unknown error. No relay sends it yet.
  - A plan step delegated over the relay socket that is refused with a 402 is no longer retried under a new key; the refusal is reported once, with the relay's code and message.
  - `motebit delegate` and the REPL's `/delegate` sanitize the relay's text when they print a non-402 submission refusal.

## 2.3.1

### Patch Changes

- fdb71c9: Opening the database fails closed instead of silently losing data.

  Before this change, when better-sqlite3 hit any error at open, the CLI fell back to the in-memory sql.js driver. That included a schema or prepare error, for example a `motebit.db` that a desktop build created first and that lacks `events.device_id`. sql.js reads only the main file and ignores the `-wal`. About a second later it wrote the whole file back, which destroyed rows that other processes (the desktop, another CLI) had committed.

  Now:

  - A database file is never opened with sql.js. If better-sqlite3 cannot load (the module is missing, or the native binary was built for another Node ABI), the CLI refuses with a typed `DatabaseOpenError` (`native_unavailable`). The error names both ABIs and the recovery: `npm rebuild -g motebit`, reinstall, or switch back to the Node major motebit was installed under.
  - An open or schema failure is reported as `open_failed` or `schema_failed`, and the database handle is closed. For the desktop-first shape, the message names the exact manual repair, `ALTER TABLE events ADD COLUMN device_id TEXT`, and says to back up the file with `sqlite3 .backup` first. Nothing is repaired automatically. The recovery commands use POSIX-shell quoting; in Windows `cmd.exe`, use double quotes instead.
  - Every command prints the error's message and exits non-zero. This includes `motebit credentials` and `motebit grant list` / `show`, which used to ignore an open failure and show relay-only credentials or a spend of 0. A database file that does not exist yet is still fine. These two commands now also fail on any database error after the open, such as a malformed stored credential row or a store read error, where they used to swallow it. This is deliberate: they fail closed rather than show a partial answer. `motebit doctor` checks the real database and fails with the cause and the repair. Its driver self-check uses only a throwaway file.

## 2.3.0

### Minor Changes

- 972de5e: `motebit federation peer`, `mesh` and `peer-remove` speak relay-federation@1.5. A relay's handshake confirm is now minted by its own operator (self-propose is refused by 1.5 relays), so `peer` mints our confirm with our token and, when `MOTEBIT_PEER_API_TOKEN` holds the peer's master token, the peer's too; without it the peer holds us active and its operator runs `motebit federation peer <our-url>` for the other half. `mesh` takes one token per URL from `MOTEBIT_MESH_TOKENS` (comma-separated, in order), else the configured relay token for all. `peer-remove` reads the peer's relay id and asks our relay for a v2 `peer-remove` message bound to that one peer. Needs relays on relay-federation@1.5 (sibling changeset `relay-federation-v2-heartbeat-remove-ignored.md`). Each half now verifies the counterparty's v2 `peer-challenge` (from its key, to us, answering our own nonce, for our own endpoint and key) before asking our relay to mint anything, and the mint names the counterparty as recipient — by relay id AND by the public key its challenge verified under (relay ids are not self-certifying, so a counterparty claiming another relay's id under its own key gets a confirm that relay refuses) — and our own endpoint — never a bare nonce — so a counterparty that hands back another relay's nonce cannot carry our confirm there. Failure steps are named `<propose|challenge|operator-confirm|confirm>-<a-to-b|b-to-a>`.

  `peer-remove` no longer reads the peer URL's `/identity`: it asks our relay to mint a removal for the confirmed peer our relay holds at that endpoint — addressed by the id and key our relay verified it under (relay ids are not self-certifying, so a counterparty claiming another peer's id could otherwise obtain a removal good at that peer) — and fails when our relay holds no confirmed peer there. `peer` verifies the challenge as addressed to our own key, and its confirm carries the key and endpoint our propose named.

- ce129e1: `motebit verify receipt` now checks `result_hash` binding by default: a signed `ExecutionReceipt` whose `result_hash` is not `hex(SHA-256(UTF-8(result)))` fails with a `result_hash` mismatch check and exits 1, where it previously reported OK on a good signature. `--lenient` restores signature-only checking (the check is reported as not run) and prints a one-line warning that the result is not bound; `--strict` is accepted as a no-op alias.
- d2f1aaf: Governed repo change, the principal's side: `motebit repo-task delegate` and `motebit repo-task revoke` (docs/proposals/governed-repo-change-v1.md, build step 3; spec/repo-change-v1.md §3.1, §5).

  `repo-task delegate --repo <owner/name> --path <p> [--path <p> ...] --task <text> --delegate <agent motebit.md>` signs, with this motebit's key, a canonical `RepoTaskScope`, a `StandingDelegation` to the agent bound to that scope (`subject: "repo-change"`, `subject_binding`, no `spend_ceiling`, a lifetime of at most 24 hours with `cadence_ms` equal to it) and the single pre-minted tick (`grant_id` set, ending with the grant). It writes them as canonical JSON — `scope.json`, `grant.json`, `tick.json` — into `--output` or `./repo-task-<grant_id>`, never overwriting a file. `--path` repeats and each value is taken byte for byte; `--hours` (default 24), `--max-files` (default: the number of paths), `--not-before`, `--object-format` (default `sha1`), `--base-ref` (`main`) and `--scope` (default `repo_read_blob,repo_write_path`) shape the rest.

  `repo-task revoke <grant_id | grant.json | its directory>` signs the grant's `DelegationRevocation` and writes it as `<grant_id>.json` (into `--output`; by default the current directory for a grant_id, the grant's directory for a file), ready to land in `.motebit/revocations/`. A revocation binds by `grant_id` and the delegator key alone, so a grant_id needs no files, and a grant file is read on its own: the scope and the tick are never read.

  Both commands self-check what they produce before writing anything, with the repo-task run's own authority law (`checkRepoTaskAuthority`, which calls `@motebit/verifier`'s shared repo-change rules): a delegation that would not verify — self-delegation, a non-canonical or repeated path, a lifetime over 24 hours, a tool outside the two repo-change tools — and a revocation that would not bind the grant (a key other than the grant's delegator key) are refused with the verifier's repair codes, and no file is written. Every refusal that needs no key (a lifetime over 24 hours, a non-canonical or repeated path, a tool list outside the repo-change tools, self-delegation, a scope of the wrong shape, a delegate key not in its one spelling) is decided before the passphrase prompt by the same rules — a dry run of the mint and its self-check under an ephemeral key, plus the verifier's party rule over the configured principal — and the key is erased before the process exits on every path. Before the passphrase prompt, revoke refuses a grant_id not in its one spelling, and a grant file that is malformed, not signed by its own delegator key, or signed by another principal; a second revocation into the same place is a clean refusal; and a file argument is read only as a `grant.json`. Files are written owner-only (0600 in a 0700 directory) and all or nothing: a write that fails midway leaves no file, no partial and no directory it created. Both refuse a configured principal key not in its one spelling, and an output file that already exists, before the prompt; revoke by grant_id signs for the loaded key itself, prints that it binds only a grant with exactly that id under the current key, and treats a directory named for a grant_id that holds no `grant.json` as the grant_id. A sibling of `motebit grant`, never an extension of its money path; no key material is printed.

- 18659e5: Add `motebit repo-task run`, the agent side of a governed repo change (milestone B, build step 4; spec/repo-change-v1.md).

  ```bash
  motebit repo-task run --agent <agent config dir> --delegation <dir> [--repo <worktree>] [--provider <p>] [--model <m>] [--output <dir>]
  ```

  - The agent is its own motebit identity in its own config directory (`--agent`). Only its identity and key fields are read from `<dir>/config.json`. The default `~/.motebit` (or `MOTEBIT_CONFIG_DIR`) is refused, and the command never reads `~/.motebit/config.json`. The key is unlocked with `MOTEBIT_AGENT_PASSPHRASE` or a prompt, and erased on every exit path.
  - The preflight runs before any passphrase prompt or model call, and fails closed. The tip is resolved from the `.git` files without running git on the real git directory, and HEAD must be on the scope's `base_ref`. The pins, revocations and path policy are read from the tip's tree. A malformed revocation refuses the run, and so do a spent grant and a dirty worktree (a tracked path's type, mode or content differs from the tip). The agent must be an agent pin and not the principal. The run's authority law is judged at the local clock.
  - The provider is built from `--provider`/`--model` and that provider's API-key environment variable only, with the default personality. The motebit cloud provider is refused.
  - After the run come the change commit and the bundle commit (`.motebit/bundles/<grant_id>.json`, the canonical JSON of the bundle), each built on a private index. The agent signs an `ExecutionReceipt` whose `result` is the canonical change record. No ref is created or moved, nothing is pushed, and the worktree is never written.
  - A self-check (`verifyRepoChange`, CI-on-PR mode, inputs computed from the two trees) prints the verdict, and the command exits non-zero unless the change is fully verified and `completed`. On success it prints `parent_commit`, `head_commit`, `bundle_commit` and the publisher's push command.

  It judges path identity by the filesystem (device and inode), never by spelling, so a case alias or a hard link of the default config directory, or of the repository, is refused like the path itself. The output directory may not lie in the repository's git directories, nor below any directory whose `.git` resolves to this repository (every worktree, found without trusting git's worktree list); a `.git` that cannot be resolved is refused too. Both checks walk the output directory's real path, so a symlink into the repository is the repository.

- ce129e1: Sovereign payment receipts now bind every hash to the bytes it names. `signSovereignPaymentReceipt` sets `result_hash` to `hex(SHA-256(UTF-8(result)))` of the receipt's own synthesized `result` text, so the receipt verifies under strict hash binding (`motebit-verify`, `motebit verify receipt`). Before this change it signed the caller-supplied hash of the paid service's result as `result_hash`, so a strict verifier rejected every real sovereign payment receipt.

  The paid service's result hash now travels in a new optional, signature-bound `ExecutionReceipt` field, `service_result_hash`: the SHA-256 of the paid service's result bytes, as asserted by the payer and signed by the payee (`spec/settlement-v1.md` §7). The field is additive. It is absent on every other receipt, and receipts without it sign and verify byte-identically to before. When present, strict verifiers (`motebit-verify`, `motebit verify receipt`, `verifyReceipt(…, { strictHashBinding: true })`) check that it is a 64-character lowercase hex digest, and every verifier reports it. The signature-only defaults (`verifyReceipt` / `verify` / `verifyArtifact` without strict binding, `verifyReceiptVerdict`) do not check its shape and return exactly their previous verdicts. Deprecation note: the defaults will check the shape too in the next major of `@motebit/crypto` / `@motebit/verifier`; a producer should emit only a SHA-256 hex digest there today. `signSovereignPaymentReceipt` refuses an input `result_hash` that is not such a digest. Receipts issued before this change still verify signature-only (`--lenient`); under strict binding they fail, because their `result_hash` does not bind their `result`.

### Patch Changes

- 25289b1: The CLI now depends on zod ≥4.6.6, closing CVE-2023-54404 (unbounded issue accumulation on oversized arrays) in its own schema validation. The lockfile had held zod 4.4.3. The transitive `fast-uri` (≥3.1.9) and `ip-address` (≥10.7.4) floors under the MCP SDK are raised too.
- ce129e1: `motebit verify receipt` now checks `result_hash` binding at every `delegation_receipts` depth (via `@motebit/crypto`'s strict `verifyReceipt`), not only on the outer receipt: a signed chain whose nested child's `result_hash` is not `hex(SHA-256(UTF-8(result)))` fails the `result_hash` check, naming the child's depth and `task_id`. `--lenient` still skips the check at every depth. `motebit smoke x402` now mints its worker receipt with `result_hash = hex(SHA-256(UTF-8(result)))` per spec (it previously hashed `canonicalJson({ result })`), so its receipts verify under the strict default.
- c4173a0: The CLI picks up `@motebit/sdk`'s new defaults: Anthropic's default is now Sonnet 5.5 (was Sonnet 5), its fast tier is now Haiku 5.5, and OpenAI's default is the full `gpt-5.4` (was `gpt-5.4-mini`). The exact model ids are in `@motebit/sdk`'s changelog for this release. A model you already chose is kept; only an unset model picks up the new default.
- 3156fc4: Delegation-family keys verify only in their canonical spelling (64 lowercase hex, the pattern the committed `standing-delegation-v1` / `delegation-token-v1` / `delegation-revocation-v1` JSON Schemas already declare). `findGrantRevocation` binds a revocation to a grant by exact `delegator_public_key` equality, but the verifiers decoded keys leniently (`"AB"` ≡ `"ab"`, `"0g"` ≡ `"00"`), so a revocation the delegator signed with another spelling of its key verified yet bound nothing, and a grant spelled in uppercase verified yet could not be revoked by the delegator's canonical revocation — `verifyDelegationTokenVerdict` reported `revocation: fresh` and `isFullyVerified: true`, and the runtime's `verifyGrantForTurn` returned a verified grant, for a revoked grant. Now `verifyDelegation` and `verifyStandingDelegation` reject a non-canonical delegator or delegate key, `verifyDelegationRevocation` rejects a non-canonical delegator key, and `signDelegation`, `signStandingDelegation` and `signDelegationRevocation` throw on one rather than emit an artifact every verifier rejects (spec §5: a producer MUST NOT emit a non-canonical key).

  Stricter verification: a delegation artifact whose key is uppercase, mixed-case or non-hex no longer verifies. Fresh mints and the CLI emit lowercase (`bytesToHex`), and the wire schemas already refuse other spellings, so no artifact a schema accepts is affected. A stored identity config could carry another spelling of the same key; the molecule-runner self-grant mint now canonicalizes it (see the ignored changeset). The relay's comparison of a revocation's key against the keys it holds for the delegator stays case-insensitive (legacy device rows); only the artifact's own key must be canonical.

  `motebit` (CLI): `motebit grant revoke` on a stored grant whose delegator key is not canonical prints one line saying the grant verifies nowhere and is already inert, and exits 1 — before the passphrase prompt — instead of dying on the signer's throw.

- f5eace7: Replies now keep their formatting: **bold** and _italic_ text, lists, paragraphs and code blocks reach you as the model wrote them. Before, the reply filter deleted everything between asterisks and collapsed all line breaks into single spaces, so key terms vanished and lists and code flattened. The intelligence-parity benchmark scored the same model request 4.2/10 through motebit against 7.7/10 sent directly (#1076).
- fa94eb0: Comment-only: the `motebit skills` source cited the tool-approval drift gate (`check-skill-script-uses-tool-approval`) as #66; it is #69 in `docs/drift-defenses.md`. No code-path change; the self-knowledge corpus bundled into the CLI changes, because its source docs (THE_SOVEREIGN_INTERIOR.md among them) were corrected in the same PR.
- 2e66afc: Test-only: the CLI's vitest config installs the shared real-model guard (no unit test may load the real embedding model), and three scheduler tests inject a no-model embedding loader so they take the deterministic hash fallback.
- 796deb8: Scheduled goal runs obey the send tier. A goal written at a medical, financial or secret tier runs only on an on-device provider; on an external provider the run is refused with the reason, like a plan or paused approval produced at that tier. A run's prompt carries the saved summaries of earlier runs, the parent / sibling / sub-goal / project context, the memories recalled for its plan and the memory-maintenance check's fading memories only when the send tier permits the tier they were produced at. Run outcomes, sub-goals the model writes and the memory formed from a run's outcome are stamped with the tier of the run that produced them (previously the outcome memory was always `none`). `/goal add` stamps the goal at the session's tier. A legacy (unstamped) run summary is withheld below `secret`; a legacy sub-goal is held at `secret`; a legacy top-level goal is held at `personal`.
- 149fa5b: Long conversations no longer lose their beginning on large-window models. A turn used to carry at most ~7,000 tokens of history whatever the model, so on Claude, GPT or Gemini a conversation a few pages long dropped its first turns: the intelligence-parity bench scored an answer that needed turn 1 at 4.6/10 through motebit against 9.3/10 with the full history. History now gets 64,000 tokens on Anthropic, current OpenAI and Google models and on Motebit Cloud's `auto` (new `historyTokenBudget`, `LARGE_WINDOW_HISTORY_TOKENS`, `DEFAULT_HISTORY_TOKENS` in `@motebit/sdk`), and keeps 8,000 on local servers, other vendors, legacy small-window OpenAI ids and unknown models. The in-memory conversation window grows from 40 to 100 messages, and a summarization pass now carries only the newest messages that fit the same budget.
- 9aba128: `motebit serve --direct` no longer executes a served tool straight from the registry. Both task doors — the MCP `motebit_task` tool and the relay WebSocket dispatch — execute through the runtime's policy gate (`MotebitRuntime.executeToolGated`), and every task submitter is a foreign principal: an R4_MONEY tool runs only when a presented standing grant (`serve --direct --grant <id>`) was signed by this motebit's own identity, names the caller the transport verified (motebit id and key) as its delegate, covers the tool, and passes the grant's spend ceiling. Without one it is refused with a failed receipt, never queued (no human is on this path). A relay-dispatched task carries no verified caller identity, so no grant clears R4 there. A grant revoked after `serve --direct --grant` or `motebit --grant` starts stops authorizing on the next call.

  Behaviour changes: a tool above the governance auto-allow band (for example R2+ under the default preset) is refused on the direct path, as it already was over MCP. A standing grant signed by any identity other than this motebit — a stranger's self-issued grant, or an operator-issued grant naming this motebit as delegate — no longer authorizes spending; the call pauses for approval (owner turn) or is refused (task). Only the owner can delegate the owner's money. Authority derives from the immediate issuer: a grant spends only when its delegator is this motebit's id AND its current identity key. That narrows self-grants too: after `motebit rotate`, a `motebit grant create` grant signed under the previous key no longer authorizes spending (rotation leaves stored grants untouched; authority flows forward, never back) — re-issue it with `motebit grant create`. `motebit grant list` marks each grant signed by a previous key, and `motebit rotate` prints one line when live ones exist.

- 796deb8: The `list_events` tool now returns only the events the current send tier permits. Previously it returned every event payload, including tool results, memory content and reflections recorded at a medical, financial or secret tier, to whichever provider the session was using. An unstamped event that can carry content is withheld.
- ddf6af4: A paid P2P delegation now refuses when the relay's `p2p-eligibility` pre-flight does not confirm the worker's registered `settlement_address`. Before, an absent field skipped the registry comparison and the discovered address was paid unchecked. The pre-flight now refuses with `worker_settlement_unbound` before anything is priced, and the pre-broadcast re-check refuses (`p2p_ineligible`) if its second read omits the field, so nothing is broadcast. The current relay always returns the field for a worker with a registered address.
- 0ab2e3d: The published package now includes its own `CHANGELOG.md`. Until now the `files` allowlist left it out, so npm, yarn and the CDN mirrors showed no changelog, or the repository's root changelog, which stops at 0.3.0. No code changed.
- 7ae01dc: CLI: `motebit delegate` now also names its worker as `target_agent` (equal to the agent it posts to). With `MOTEBIT_API_TOKEN`, `MOTEBIT_SYNC_TOKEN` or a configured sync token set, the CLI submits with the master token, where the relay can verify no caller; naming the target pins the task even when the relay does not know the delegator's id.

  A task submitted with `motebit delegate --target <agent>` is executed by that agent or by no one: a relay running this release never hands it to another worker when the target is offline. The task waits, expires or fails. Because the command now names its worker as `target_agent`, the relay prices a single-capability delegation at that capability's listed cost rather than the sum of everything the worker lists.

- dee8752: Stop pointing at what the reference relay has switched off. The README's `withdraw` example names a Solana destination (an EVM `0x` destination is refused before any debit), and a rotation stopped on a write-ahead that will not open, or cannot be used, no longer tells you to "recover through the identity's guardian": guardian recovery is currently suspended on the reference relay, so the message names restoring the passphrase, or keeping the write-ahead file in place.
- ce129e1: Strict `result_hash` binding no longer depends on whether a receipt's key is present or well-formed: `verifyReceipt(receipt, { strictHashBinding: true })` checks `result_hash` on every node of the delegation tree, including a node with no `public_key` or a malformed one (which still fails its signature check). Under strict binding a `public_key` that is not 64 hex characters is unusable rather than decoded leniently. New `collectReceiptTreeErrors(result)` flattens a `verifyReceipt` result into per-node failures (depth, `task_id`, path, message); `motebit verify receipt` now reads its signature and `result_hash` checks from it at every delegation depth, so it can no longer report a tree as bound while `motebit-verify` rejects it.

  Under strict hash binding, a receipt that contains an unpaired UTF-16 surrogate in any string is invalid (`verifyReceipt(receipt, { strictHashBinding: true })` reports the §11.4 reason as a `result_hash` failure): UTF-8 is undefined for such a string (spec/execution-ledger-v1.md §11.4), and substituting U+FFFD would let two distinct results share one signature and one `result_hash`. Signature-only verification is unchanged: `verifyExecutionReceipt`, `verifyExecutionReceiptDetailed`, `verifyReceiptVerdict` and `verifyReceipt` without strict binding return exactly the verdicts they returned before, so receipts already signed keep verifying in the runtime and the relay. Under strict binding a `delegation_receipts` entry that is not an object reads invalid (§11.5) instead of throwing; the default keeps its existing behaviour there too.

- ce129e1: Receipt producers never emit an unpaired UTF-16 surrogate (spec/execution-ledger-v1.md §11.4). `buildServiceReceipt`, the runtime's task handler, the CLI daemon's direct mode and `motebit smoke x402` repair the text they produce (U+FFFD, the same bytes a UTF-8 encoder writes, so a `result_hash` computed earlier still binds) before hashing; anything still malformed when it reaches the signer is refused, not repaired (see the signing-boundary changeset), and the `read_url`, `web_search`, `read_file` and `shell_exec` tools truncate their output without splitting a surrogate pair.
- 33a1d37: README: the open protocol spec count is 38 (adds `spec/repo-change-v1.md`).
- 6131d65: Node adapters for the repo-task run (governed repo change, milestone B build step 2), not yet wired to a command: a git tree reader that reads only the tip's tree (`git ls-tree` / `git cat-file` with isolated git config and literal pathspecs); a git change stager that never writes the worktree — new content goes to git's object store as blobs (`hash-object -w`), and the change commit is built on a private index with every path on stdin (`read-tree`, `update-index -z --index-info`, `write-tree`, `commit-tree -p <tip>`), touching no worktree file, repository index or ref, and refusing (no commit) any tree that is not exactly the staged adds and modifies of 100644 blobs; no git process ever runs on the real git directory, so git never parses its config: every git call runs in an isolated session against a private empty repository (its config written by us, the real object store via `GIT_OBJECT_DIRECTORY`, alternates honoured for reads), with a per-call timeout (a call that times out, or whose git stops reading its input — an EPIPE now rejects instead of crashing the process; a call with no input gets no stdin pipe, so a git that exits before reading cannot raise EPIPE on a success — ends the session and removes its directory); the object directory is resolved without git (the `.git` entry or its `gitdir:` file, then `commondir`, each strict and no symlink) and the object format comes from the verified scope; the commit timestamp must be integer seconds (`@<secs> +0000`); and a durable JSON-lines receipt file. The governed-run receipts carry the call's real status (see the runtime changeset).
- 4e75b09: `motebit repo-task run` reads the repository through `@motebit/verify/git`, the reader `motebit-verify repo-change` uses in CI, instead of a copy of its own: the isolated git session, the tip resolution, the tree reads, the pins, revocations and path policy at the tip, and the spent check. Its self-check now computes the verifier's inputs with the same function CI runs (`computeRepoChangeInputs`, base = the tip, head = the bundle commit), from the committed bundle rather than the bytes in memory. Behaviour is otherwise unchanged: every preflight refusal reads as before.
- ce129e1: One signing boundary for well-formed text. New `canonicalJsonForSigning(obj)` is `canonicalJson`, fail-closed: it throws the new `UnpairedSurrogateError` (with the offending `path`) when any string value or object key, at any depth, holds an unpaired UTF-16 surrogate, which has no UTF-8 encoding (spec/execution-ledger-v1.md §11.4). Every receipt signer in `@motebit/crypto` signs through it (`signExecutionReceipt` and so `signSovereignPaymentReceipt`, `buildServiceReceipt`, the runtime task handler, the smoke worker), as do the tool-invocation, computer-session, delegation, approval, dispute-filing, consolidation, identity, content-artifact, deletion-certificate, eval, routing-transcript, skill and roster signers. It refuses rather than repairs: `signExecutionReceipt` no longer rewrites a malformed `result` to U+FFFD, and it refuses to embed an old `delegation_receipts` child that carries one. Repair belongs where text is produced (`toWellFormedText` / `truncateWellFormed`). Well-formed input signs byte-identically. Verifiers keep `canonicalJson`: every default reader returns exactly its previous verdict, and receipts signed before this change still verify. A static gate, `check-signed-text-wellformed`, fails any signer that reaches `ed25519Sign` / `signBySuite` over canonical JSON without the guard; money-record signers (settlement, withdrawal, invoice, cost, bond, waiver, dispute resolution) and relay-side signers are pinned as known exceptions for their own review.

  `motebit verify receipt` (strict default) now checks well-formedness before the wire schema, so a surrogate in any field or object key reports the §11.4 reason instead of a schema error; `--lenient` is unchanged.

- d24039f: On Node 22, the CLI's relay sync now reconnects when the relay was unreachable at connect time. Before, a daemon started while the relay was down could stay disconnected until something forced a new connection.
- 796deb8: Every memory, goal and goal-outcome write carries the tier its content was produced at. A plan reflection's learnings are stamped with the tier of the run that reflected (previously always `none`, so a learning from a secret run could be recalled into a later request on an external provider). Goals created by `motebit goal add`, `motebit up` routines and the daemon's memory-maintenance goal are stamped at `personal` (owner-authored text written outside a session); only goals that pre-date the stamp column keep the legacy rule. A memory a remote caller stores without declaring a tier is stamped at the session's tier instead of `none`. Two goal runs that overlap no longer lower each other's tier when one finishes first.

  On desktop, a sub-goal the model creates during a run is now written in one step with its tier. Previously the sub-goal tool called `goals_create` with snake_case argument keys (`motebit_id`, `goal_id`, `interval_ms`) where the Tauri command expects camelCase, so every call was rejected and the tool returned an error without creating the goal; and a goal created before the runtime was up was left unstamped. A memory written from the desktop's first-run greeting, or stored by an attached surface or remote caller, carries the session's tier.

- Updated dependencies [0ab2e3d]
  - @motebit/state-export-client@0.7.2

## 2.2.2

### Patch Changes

- **Security release.** The CLI bundles `@motebit/crypto` and the relay that `motebit relay up` runs, so it carries both halves of the fix.

  - **Bundled `@motebit/crypto` 4.0.1.** Credential and presentation verification require the proof's signer to be the issuer (or holder). See the `@motebit/crypto` 4.0.1 changelog.
  - **Self-hosted relay.** `POST /api/v1/credentials/submit` refuses a credential whose signer is not its issuer. A one-way migration removes stored credentials that fail that rule and were never anchored; anchored ones are kept as evidence, so existing inclusion proofs still verify. Database triggers refuse any new row that fails the rule. Discovery badges, routing weight, departure counts, the signed presentation and the migration export count or present only credentials signed by their issuer. The owner's credential list shows every stored credential with an `issuer_bound` flag, and the migration export lists what it left out in `excluded_credentials`.

## 2.2.1

_2.2.0 is reserved by the pending main release train, so this security release takes 2.2.1._

### Patch Changes

- ad08627: **Security release.** This CLI carries three fixes that were published only in libraries or the hosted relay, because the CLI bundles both `@motebit/crypto` and the relay that `motebit relay up` runs.

  - **Bundled `@motebit/crypto` 4.0.0.** `motebit` 1.4.1 through 2.1.0 bundle a `verifyKeyBindingAtTime` that fell back to the guardian named inside the identity file being verified, so a forged guardian-recovery chain could bind an attacker key as sovereign from the victim's genesis public key alone. The bundled verifier now never treats a guardian named only by the presented file as authority (see the `@motebit/crypto` 4.0.0 changelog).
  - **Self-hosted relay: `POST /api/v1/agents/accept-migration` refuses every arrival with 503.** On 1.4.2 through 2.1.0 this route passed the presented identity file to the verifier above and could re-key an identity on a forged chain. Migration arrivals stay off on this release line; other migration routes are unchanged.
  - **Self-hosted relay: guardian recovery is suspended.** A guardian-recovery key succession is refused with 503 `GUARDIAN_RECOVERY_SUSPENDED` at `POST /api/v1/agents/:motebitId/rotate-key` and through the `succession` branch of `POST /api/v1/agents/register`, and the one writer of a recorded link refuses it too. The guardian a recovery was checked against was simply the last one registered, so whoever held the current key could install their own guardian and keep recovering the identity after the owner rotated. Ordinary key rotation and guardian registration are unchanged.

  Operators of a self-hosted relay should upgrade; there is no configuration that restores either route on this release.

- Updated dependencies [17a81e5]
- Updated dependencies [3e9f65f]
  - @motebit/state-export-client@0.7.0

## 2.1.0

### Minor Changes

- 2018c11: Relay sync is now opt-in. With no `--sync-url`, no `MOTEBIT_SYNC_URL` and no `sync_url` in `~/.motebit/config.json`, the CLI names no relay and makes no relay call: first run, the REPL and the daemons do no device registration, no sync push, no heartbeat, no websocket and no agent discovery (previously the REPL silently fell back to `https://relay.motebit.com`). Opt in with `--sync-url <url>`, the new `--sync` flag (the public relay), `MOTEBIT_SYNC_URL`, or the new `motebit sync enable [url]` (persists `sync_url`; `motebit sync disable` removes it). Relay-only commands (`register`, `delegate`, `market`, `discover`, `rotate`, `machines`, `smoke x402`, registry `skills install`/`publish`, `verify-release`, and the relay slash commands) now refuse with a one-line message naming the opt-in instead of picking the public relay. `motebit doctor` reports `info  Sync  off (opt in with --sync-url)` instead of a FAIL. An existing `sync_url` in config.json keeps working unchanged.

### Patch Changes

- 29f9eeb: Relay bootstrap is signed by the key it introduces (#875 — proof of possession, client half).

  Every CLI caller of `POST /api/v1/agents/bootstrap` now sends a device-registration request signed by the key it names (`signDeviceRegistration`: JCS + Ed25519 over {motebit_id, device_id, public_key, timestamp, suite}, the `register-self` construction), built by one helper, `signedBootstrapBody` in `relay-registration.ts`: the daemon's relay registration, the REPL's startup device registration and the #962 push loop's re-introduction (`bootstrapReplDevice`, used by the REPL, `run`, `serve` and `delegate`), `/connect`, `motebit register` and `smoke-x402`.

  This ships ahead of the relay enforcement (make-before-break): a relay that does not yet require the signature ignores the extra fields, so the signed body is accepted by both the current relay and the enforcing one.

  `motebit register` no longer falls back to an unsigned registration when it cannot load the signing key (no key, wrong passphrase, key mismatch). It exits with the key error and its remedy, because the enforcing relay refuses an unsigned bootstrap.

- 67574f9: The REPL now accepts `/quit` and `/exit` as aliases for `quit` and `exit`. Previously the slash forms reported "Unknown command". The attached REPL uses the same exit check.
  - @motebit/state-export-client@0.6.2

## 2.0.1

### Patch Changes

- @motebit/state-export-client@0.6.1

## 2.0.0

### Major Changes

- 76ba484: The `--provider ollama` flag alias is removed (deprecated since 1.0.0, removal promised for 2.0.0). `motebit --provider ollama` now exits at startup with `The "ollama" provider alias was removed in motebit 2.0.0. Use --provider local-server …` instead of silently mapping to `local-server`. The no-API-key hint and the `--help` provider list now name `--provider local-server`.

  A persisted `default_provider: "ollama"` in `~/.motebit/config.json` is unaffected: that read-time migration is permanent and still loads as `local-server`.

  ## Migration
  - Replace `--provider ollama` with `--provider local-server` in scripts, aliases and service units. The behaviour is identical: the alias always resolved to `local-server` (Ollama, LM Studio, llama.cpp, or any OpenAI-compatible local server).
  - No config change is needed.

- 1889764: MCP caller tokens are bound to the server they are for and accepted once (#957). Sibling: `mcp-caller-token-audience-957-ignored.md` (the server, client and planner change).

  `@motebit/protocol` (minor, additive): new `TokenAudience` registry entry `mcp:call` (+ `MCP_CALL_AUDIENCE`). It is the audience of a caller's own signed bearer on an HTTP request to a motebit MCP server: `sub` is the target server's `motebit_id`, and each token (`jti`) is accepted once. Verified by the MCP server; no relay route accepts it. Also the interop-law bounds `MCP_CALL_MAX_TOKEN_WINDOW_MS` (120 s, the most `exp` may lie past the server clock) and `MCP_CALL_CLOCK_SKEW_MS` (60 s, the most `iat` may lie ahead of it), the reference default `REFERENCE_MCP_CALL_TOKEN_TTL_MS` (60 s, the lifetime the reference clients mint with — a client choice, not law) and `MCP_CALL_MAX_JTI_LENGTH` (128). Additive for the registry: existing audiences and relay routes are unchanged.

  `motebit` (major — an older deployed client can no longer call a worker running this version): `motebit serve` over HTTP now accepts a motebit signed token only when its audience is `mcp:call`, it names this motebit as its target (`sub`), it verifies and has not expired, and it has not been used before. Before this fix, `motebit serve` accepted a token your peers signed for any purpose, for any server, as many times as it was shown until it expired. So a token another motebit signed for the relay, or for a different server, let whoever held it call your server as that motebit. The same was true of the tokens your own motebit signs. `/mcp add --motebit` and the other connections your motebit makes now sign a fresh `mcp:call` token for every request, bound to the server's `motebit_id`. The id comes from your config (`motebitId`, pinned after the first verified connect) or, the first time, from the server's `/health`.

  ## Migration

  This is a break for callers of `motebit serve` over HTTP that sign their own tokens, and it has no compatibility window, because a window would leave the hole open.

  - A caller on an older `motebit` or `@motebit/mcp-client` (one `task:submit` token per session) is refused with `401 {"error":"invalid motebit token","reason":"token audience \"task:submit\" is not accepted for MCP calls — ..."}`. Upgrade the caller.
  - A hand-written caller must mint, for every HTTP request: `{ mid, did, aud: "mcp:call", sub: "<the server's motebit_id>" }` through `mintAudienceToken`, and send it as `Authorization: Bearer motebit:<token>`.
  - An upgraded caller still connects to an older server, which checks no audience.
  - **Paid, then refused.** An older `motebit` hiring a worker on the sovereign (peer-to-peer) path pays the worker onchain first and only then opens the MCP session. If that worker runs this version, the session is refused with a 401 after the payment has gone out, and the older client records the hire as paid but not retrieved. The money is not returned: the sovereign rail has no reversal. Upgrade every motebit that hires before its workers upgrade, or at the same time.
  - The relay's forward to a worker (the `task:dispatch` bearer) is unchanged.

  See `spec/auth-token-v1.md` 1.2 §7.3 and `spec/agent-mcp-surface-v1.md` 1.4.

### Minor Changes

- 35093d1: A paid P2P delegation is recorded before its payment is sent, and a failure after the payment never leads to paying twice (#885).

  `motebit delegate --sovereign` (and every relay-mediated P2P hire in the REPL) pays the worker and the relay fee in one onchain transaction, then submits the task with that payment proof. Before this change two windows lost track of money that had already left the wallet:

  - **The submission failed after the payment** (relay 503, network error). Nothing was recorded, so the next run paid again.
  - **The payment step threw after the transaction landed** (a lost confirmation). It was reported as "no funds moved", so the next run paid again.

  Now:

  - The wallet signs the payment, the payment is written to `~/.motebit/motebit.db` under that transaction's signature, and only then is it sent. If it cannot be recorded, it is not sent. If the process dies mid-hire, the next session refuses to pay the same worker for the same capability again.
  - A failed submission is retried with the **same** payment (up to three retries over about 13 seconds). The relay dedupes on the transaction, so a retry never becomes a second payment.
  - If the relay still has not taken the task, the command exits with `payment_not_admitted` (the relay refused it) or `payment_admission_unconfirmed` (it may have taken it without the answer arriving), names the transaction, and says not to run it again. The payment stays on record as `p2p-payment:<tx>`; `/result` lists it and `/result dismiss` clears it once reconciled.
  - If a hire's wallet also sent another payment that no task accounts for, or a payment could not be written to the local record, the REPL, `/invoke`, an attached frontend and goal runs print one warning line naming it — never only text the model may or may not relay.
  - If the payment step throws, motebit asks the chain about **that exact transaction** — never about "some transaction that pays this worker", which a second hire running at the same time could match. Landed: the hire proceeds with it. Provably dead: `payment_broadcast_failed`, and nothing moved. Undecidable: `payment_status_unknown`, recorded, never sent again. A failure before anything was signed says so.

- 8bb3155: Anthropic model defaults follow the sdk picker (#654). With no `--model`, `--provider anthropic` now runs `claude-sonnet-5` (from `DEFAULT_ANTHROPIC_MODEL`; an explicit `--model` or config `default_model` is unchanged). `/model opus|sonnet|haiku` resolve through the picker tiers — Opus 5.5, Sonnet 5, Haiku 4.5 — fixing `/model haiku`, which named `claude-haiku-4-5`, an id outside the registry. `--help` defaults and the `motebit.yaml` schema's model description are rendered from the sdk default constants instead of hand-copied literals.
- 8bb3155: Motebit Cloud gets a model it serves, by the proxy's own rule (#654 cold review R1, R2, R3). `--provider proxy` with no `--model`, and a config `default_provider: proxy` with no `default_model`, now run `DEFAULT_PROXY_MODEL` instead of falling through to the Anthropic BYOK default, which the Cloud proxy refused on the first turn. `motebit daemon` and `motebit serve` now apply the persisted provider/model exactly as the interactive CLI does (a provider flip re-derives an implicit model; a `default_model` the active provider can't serve yields).

  On `proxy`, every pre-flight — launch `--model`, a stored `default_model`, and `/model <id>` — now runs `motebitCloudAdmission` from `@motebit/sdk`, the same function the Cloud proxy runs on every request, alias step and the relay-minted token model list included (paying-account ceiling). Widened: class aliases and legacy dated ids the proxy resolves (`claude-opus`, an older dated Opus 4 id, `gpt-4o`, `gemini-flash`, …) are accepted on launch, kept verbatim when stored, and switchable with `/model`. Narrowed, by name: `motebit --provider proxy --model <id>` now exits 1 at startup with the repair when `<id>` is outside the Cloud catalog after alias resolution (e.g. `claude-sonnet-5`, an Opus 4 id outside the Cloud catalog, an unknown id) or outside every model list the relay mints into a paying account's token (`llama-3.3-70b-versatile`, `openai/gpt-oss-120b`) — the proxy refuses every model turn for exactly those ids (451/400), so no invocation that could reach a model is refused; such a stored `default_model` yields to `DEFAULT_PROXY_MODEL` with a notice naming Motebit Cloud. `--provider=x` / `--model=x` / `--max-tokens=x` (the `=` spelling) now outrank the persisted config the same as the spaced spelling. `motebit run` and `motebit serve` now run the same explicit-`--model` pre-flight at start (they previously started and failed every turn). Agreement with the proxy is proven for DEPOSIT-funded tokens; free-credit-token admission is a known gap owned by the Cloud-models lane.

- b0eb996: `motebit delegate --plan --sovereign` now refuses (#887).

  Settlement §9.1 pay-forward paid a worker onchain before presenting the task. A worker that admits work only through its relay refuses such a task after the money has moved, and no client can see a worker's admission mode before paying.

  The command now exits 1 with "Sovereign pay-forward is disabled: …". It does this before the runtime-host election, the key unlock, discovery or any payment.

  - **Instead:** use relay-mediated delegation (the default: `motebit delegate --plan` without `--sovereign`).
  - **Unchanged:** single-step `motebit delegate --sovereign`, which is relay-mediated P2P with a payment proof.

- 9c87f80: `motebit run` and `motebit serve` enrol the machine in the motebit's machine roster, and `motebit machines` reads it.

  A process that announces it hosts unattended work now passes through the roster's mint step after it registers with the relay: the first start signs a `HostEnrollment` for this machine and presents it; later starts re-present the bytes they hold and mint nothing. A `run` and a `serve` starting together on one machine mint one enrolment between them (the mint is taken under `~/.motebit/machine-roster.json.mint.lock`). A machine that was retired from the roster never re-enrols on its own; it says so once and keeps running. Nothing is minted automatically unless both the relay's key chain and its roster were read that start, and never while this machine has lines its key chain cannot place (a lost local copy after a rotation reads as that, not as "no line"). A failed relay read, a relay that keeps omitting entries this machine holds, or an unreadable local copy means nothing is minted that start. None of it ever blocks the daemon.

  `motebit machines [--json]` reduces the roster on this machine, under a key chain it resolved itself, and prints each machine with what the relay observed of it. A count is printed only when nothing suppressed it, and the chain head is cited by key. `motebit machines retire <device_id>` signs a retirement for every standing entry of a machine; `motebit machines enroll <device_id> [--force]` undoes one, and refuses ids that could never answer unless forced.

  `motebit rotate` records this machine's roster status under the old key before it sends the rotation, and after the local commit enrols the machine under the new key only if that record says it was an active host — never from what the relay holds after the rotation was recorded. A rotation resumed later uses the record its first attempt took. Only a line this machine enrolled itself is carried across a rotation; a machine enrolled from another surface needs `motebit machines enroll` again after rotating.

  The replica lives at `~/.motebit/machine-roster.json` (owner-only, written atomically under a lock; an unreadable one is moved aside with its bytes kept). Every roster request is authenticated by this machine's own device key, never the operator's master token.

  `motebit machines retire` and `enroll` say plainly when the relay did not take the act, or refused it for good because its roster is full. No count is printed while this machine's own copy of the roster could not be read and has not since been re-confirmed from the relay.

  When this device cannot place a machine's enrolments in its key chain (a failed key-chain read, or a guardian recovery with no guardian pinned here), `motebit machines`, `retire` and `enroll` say so, and never call that machine unenrolled. An empty roster says what this device actually holds (for example, retirements for enrolments it has not seen), and no count is printed when the key chain could not be refreshed from the relay. Refusal and remedy messages state only what this device can see, with the command to run. A machine is called connected only while the relay believes a socket is open; a status read without the relay is labelled as this device's copy.

- 002c6dd: **A paid delegation's result can now be fetched by task id, for free, after the session that paid for it is gone** (#874).

  Before this, a delegation whose payment settled but whose result poll failed had no recovery path. Nothing fetched a result by task id, and the record of the unretrieved payment lived only in memory. After a restart, a user asking for "the result of task ed665235 — I already paid for it" got an agent whose only tool was `delegate_to_agent`: a second paid hire. Only a human "n" at the payment prompt stopped it.

  `motebit` (CLI):

  - `/result` lists the paid tasks whose results have not arrived. `/result <task_id>` fetches one with a single authenticated `task:query` read. It never submits a task and never pays. A short id (the first 8 characters) works for an outstanding paid task. `/result <task_id> <owner_id>` reads a task filed under another motebit, which is what `motebit delegate`'s relay-mode path does. `/result dismiss <task_id>` clears an entry once the relay has reaped the task and the result is gone. With nothing recorded, it says "No paid result is known on this device". That is not a claim that nothing is owed anywhere.
  - A paid delegation is written to `~/.motebit/motebit.db` (migration 49) the moment the relay accepts it. It is written as **in flight** and tagged with the current runtime session. While that session is still polling, the entry locks nothing: concurrent hires, including two of the same worker and capability, proceed exactly as before. It becomes **unretrieved** in two cases: the poll ends without the result, or a different session reads it because the process that was polling died. Only unretrieved entries refuse a re-hire of the same worker and capability, or suspend paid hiring once two are owed. A delivered result resolves the entry. A ledger write that fails (for example SQLITE_BUSY) is logged with the task id and tx, and never aborts the hire, the poll or the settlement facts returned on failure. The record is per identity. Entries are keyed by task, not by worker and capability. The old in-memory ledger keyed them by worker and capability, so two lost results of the same pair overwrote each other and the two-owed suspension never fired. It now does.

  One limit: two processes on one database (the REPL and a daemon) each see the other's in-flight hires as unretrieved. Normally that lasts until the poll ends. If the delivery's resolve write itself fails, the entry stays for the other process, and for the next session, until `/result <task>` retrieves it. Running `/result dismiss` on a hire that another process is still polling clears the entry.

  - When paid results are waiting, startup prints one line, e.g. `1 paid result not retrieved — /result ed665235`.
  - The model gets a `retrieve_task_result` tool (read-only, api tier, R0). Its description tells the model to use it instead of delegating again. It returns typed fields: `status`, `already_paid`, `retrieval_cost`, `payment`, `result`. It refuses while the runtime is running another principal's task, so a customer's prompt cannot read this motebit's paid tasks. In that situation `delegate_to_agent`'s duplicate-payment refusal also omits the owner's task id, tx and `/result` pointer.
  - `motebit delegate --sovereign` now uses the same durable ledger. Before, it was the one paid path with no interlock. When its payment settles and the result does not arrive, it prints the `/result` command.
  - `motebit delegate` used to print an unauthenticated `curl` hint on timeout, which could only ever 401. It now prints the `/result` command.
  - `/serve` no longer offers `delegate_to_agent`, `discover_agents` or `retrieve_task_result` to callers.

  `@motebit/protocol`: `ToolDefinition` gains an optional `localOnly` flag, an exposure axis. A tool that sets it acts for the motebit's owner against its own interior. No MCP server built on `@motebit/mcp-server` lists it or executes it as a direct tool call, and no surface advertises it. The flag does not remove the tool from the agent loop that `motebit_task` runs; a tool that must be unreachable there guards its own handler. Absent means unchanged behavior.

  `@motebit/sdk`: this adds `PaidIntentRecord`, `PaidIntentStoreAdapter` and an optional `StorageAdapters.paidIntentStore`. The change is additive. A surface without the store keeps the in-memory interlock, which holds for one process only.

### Patch Changes

- 3e04b30: Raise the `@modelcontextprotocol/sdk` floor to `^1.31.0` (resolves 1.32.1) to close GHSA-6qxp-vccf-f47h (high), which affects `>=1.12.0 <1.31.0`. Same major, no API change for the CLI; the transitive `fast-uri` and `ip-address` copies under the SDK are also moved to their patched releases by root overrides.
- 68c0c5b: **`motebit run` and `motebit serve` stay reachable after five minutes** (#820). Each daemon's relay socket authenticates with a signed sync token, and a signed token expires after 5 minutes. The socket reconnects on its own after a sleep, a network flap or a relay deploy, and each reconnect presents a token again. Both commands used to mint one token at startup and reuse it on every reconnect, so any reconnect after five minutes of uptime was refused. The daemon then stayed disconnected for good: no remote halt reached it, and the machine roster watched it go.

  Both commands now build their socket with `createRelaySyncSocket`, which passes the socket a credential source. The socket resolves that source on every connect, and it mints a fresh sync token from the device key each time. When no signed token can be minted (no device id or no key), it falls back to the configured sync or master token, as before. A failed mint is logged as a warning each time it happens; the log never includes the token or the key. On shutdown both commands zero the key and drop their reference to it, so a reconnect at that moment falls back rather than minting from zeroed bytes. `motebit serve` now erases its key on shutdown, as `motebit run` already did.

- ec87a44: `motebit delegate`: every 402 on every delegate path now names the remedy that clears it. `--plan` no longer reports a P2P-required refusal as "Insufficient balance" (it says the paid step settles P2P and, since `--plan` cannot pay P2P yet (#887), to send it with `motebit delegate --sovereign`); the relay's paid federated refusal now carries the stable `TASK_P2P_PROOF_REQUIRED` code, so it too points at `--sovereign`; x402 refusals and unknown coded 402s show the relay's own words; and a `--sovereign` 402 never suggests `motebit fund` (that path pays from your Solana wallet). `motebit fund` is suggested only where a deposit can clear the 402: `INSUFFICIENT_FUNDS`, or a codeless 402 (the x402 challenge, a facilitator outage) on self-delegation. A codeless 402 is the relay's x402 challenge whenever your spendable balance is below the price, whoever the worker is; for another agent a deposit only moves the refusal to `TASK_P2P_PROOF_REQUIRED`, so for a submission to another agent it points at `--sovereign` instead, and where the worker is not known (`--plan` routes by capability) it says both: `motebit fund` only if the relay routes the task to yourself, otherwise send it with `motebit delegate --sovereign`.

  The REPL's `/delegate` now prints a remedy on a 402 (read through the shared `describeDelegateSubmit402`) instead of the relay's raw JSON body. `/delegate` has no `--sovereign` flag (everything after the target id is the prompt), so on a P2P-required refusal (or a codeless 402 when the target is another agent) it names the runnable shell command instead: exit the REPL and run `motebit delegate --sovereign '<prompt>' --target <id> --capability <capability>`, filled with the prompt you typed (single-quoted, so a `!` cannot trigger shell history expansion), the target, and the capability that target charges for (else lists) on the relay, read from relay discovery (`motebit delegate` otherwise assumes `web_search`, which a worker that does not list it refuses). When the REPL cannot learn the target's capability, it says to replace `<capability>` with the one the worker lists. Every printed remedy is runnable on the path that printed it. Out of scope, by reason: `motebit withdraw` / `/withdraw` 402s are a withdrawal-side balance refusal (no task submission, so `INSUFFICIENT_FUNDS` is the only reading); `/invoke` and the AI-loop delegation render the runtime's classified `DelegationErrorCode` and message, never a raw relay body and never `motebit fund`; the daemon only posts worker results; `motebit smoke x402` drives the 402 challenge on purpose. No path retries or pays automatically on a 402.

- ae5ae58: `motebit delegate`: a 402 `TASK_P2P_PROOF_REQUIRED` refusal no longer tells you to run `motebit fund`. Paid delegation to another agent settles P2P (the relay's Arc 3.5 submission gate refuses deposit-funded relay custody for it), so depositing could never clear it; the CLI now says so and suggests `--sovereign`. Any other 402 keeps the deposit remedy.
- 76ba484: The legacy plaintext `cli_private_key` config field keeps loading through 2.x; its removal moves from 2.0.0 to 3.0.0. Only the interactive launch, `attest` and `export` rewrite it to the encrypted `cli_encrypted_key`; the daemon and other headless commands read it as-is, so a machine set up before 1.0 that has only run headless can still hold its only copy of the identity key (also its wallet) in that field. Removing the read at 2.0.0 would have locked those users out. The startup warning now names 3.0.0. To migrate now, run `motebit` interactively once and set a passphrase.
- 5608aae: **`MOTEBIT_FAULT_TASK_POLL` lets a test run make the CLI see a lost or flaky delegation result** (#433 acceptance). This is test-only and off unless the variable is set.

  #433 was a severe failure: a transient relay 503 then 404 on the result poll made the agent re-hire and pay again, and a "no" at the second payment prompt did not end it. The production relay cannot be faulted on demand, so a founder acceptance run needs the client to see that failure on purpose.

  When the variable is set, the CLI wraps `fetch` so that only the delegator's result poll (`GET /agent/:id/task/:taskId`) fails. Submit, payment, the worker's `/result` POST and every other request pass through untouched, so the runtime's real poll loop meets a real HTTP failure. Two values are accepted:

  - `503x<N>`: the first N polls of each task get 503, then the relay answers.
  - `lost`: every poll gets 404 `TASK_NOT_FOUND`, the #433 shape.

  The CLI prints a warning banner on stderr while the fault is on. Any other value refuses to start, so a typo never runs a real hire unfaulted.

- 8427e59: **Quitting no longer deletes events the relay has not received** (#962). Compaction runs when the REPL or daemon stops, and that happens before sync-on-exit. It used to delete every event below the newest one without checking whether the relay had confirmed them. An event written just before quitting could be deleted before it was pushed, so it never reached your other devices. Compaction now stops at the relay's confirmed push cursor. With more than one relay, it stops at the lowest cursor. If the cursor cannot be read while sync is configured, nothing is compacted. A later process also keeps these events before it reconnects, because the relay stream is saved next to the cursor when sync connects. Without a relay, compaction works as before. If one relay holds more than one push cursor (an encrypted and a raw process), the most advanced one counts, so an old cursor never stops compaction for good. And because the CLI always has a relay configured, compaction also waits when no cursor was ever saved.

  **The REPL's sync is now accepted by the relay without a configured token.** Plain `motebit` with no `MOTEBIT_API_TOKEN` or `--sync-token` sent every event push without a credential, so the relay refused it. The push cursor never moved, and with compaction waiting on that cursor, `motebit.db` stopped compacting. The REPL now signs its sync requests with a device token from your identity key, as the daemon does, and introduces the device to the relay before its first push. When the relay refuses a push, the REPL says so in one line (`Sync failed (continuing offline): …`) at start, on exit and on `/sync`; it used to stay silent.

  **`motebit run` and `motebit serve` now push their events to the relay** (#962 round 4). Both daemons connected to their relay, but only the REPL ever pushed events: the REPL at start and exit, and on `/sync`. A machine that ran only the daemon never sent its events, and with compaction waiting for the relay, `motebit.db` grew with nothing said about it. Now each daemon pushes right away and then every 30 seconds, using the same device-token transport. `serve` pushes when it serves over HTTP with a relay. `motebit delegate` pushes while its plan runs and once more before it exits. The REPL also pushes every 30 seconds during a session, not only at start and exit. When a push is refused because the relay does not know the device yet (for example, the relay was unreachable when the REPL started), the device is introduced to the relay again and the push is retried at once. A failure is reported in one line when it starts, and again when sync resumes. A daemon with no relay configured (`run` without a sync URL, `serve` over stdio) no longer counts as configured, so its compaction no longer waits for a relay that does not exist.

  **Whether sync is configured is now remembered by the database, not decided by each process** (#962 round 5). A `motebit.db` could lose events when a process configured for a relay wrote them but never saved a push cursor. For example, the REPL's first launch creates the identity and then attaches to a daemon that is already running. A process with no relay (`serve` over stdio, or `run` without a sync URL) opened the same database next, counted itself as unconfigured and compacted those events away. When the REPL pushed later, the relay received almost none of them. Now every process configured for a relay records that fact in `motebit.db` for its identity: the REPL (including its identity setup), `delegate`, `run` and `serve` with a relay, and `serve` over stdio when a relay is named for it by `--sync-url`, `MOTEBIT_SYNC_URL` or `sync_url` in config.json. Every process that opens the database keeps unpushed events from then on, whatever its own configuration. Only a database whose identity was never configured for sync compacts freely. If that record cannot be read, nothing is compacted.

  **Text a relay sends back is now cleaned before it is printed.** A relay's response body used to reach the terminal verbatim, for example `Device registration: <status> <body>`. A hostile relay could use it to change the window title or clear the screen. Control characters and escape sequences are now removed, and the text is cut to about 200 characters.

  **The push loop backs off while the relay is unreachable.** Each process used to try every 30 seconds for as long as the relay was down, which is 2,880 requests a day. Consecutive failures now wait longer each time, with random jitter, up to 10 minutes. The first success returns the loop to 30 seconds. One line is still printed when the failure starts and one when sync resumes.

  **A relay that holds compaction back is now reported, and can be retired** (#962 round 6). Every relay a process ever connected to stays in the compaction floor, and compaction waits for the slowest of them. So one `motebit run --sync-url` with a mistyped URL, or switching to another relay, held compaction back for good, and nothing said so. Such a relay is still never dropped on its own, since a relay that has not confirmed yet may still do so. Instead there are explicit commands. `motebit sync status` lists each relay with its confirmed cursor, the time of its last confirmation, and whether it is the one holding compaction back and by how many events. `motebit sync retire <relay-url>` removes a relay from the floor after asking you to confirm. It refuses the relay you have configured unless you pass `--force`, and it prints how many events compaction will then free. Connecting to that relay again puts it back. `motebit sync clear-intent` clears the record that this identity syncs, after asking you to confirm. It refuses while the configured relay still has unconfirmed events unless you pass `--force`. Each of these acts is recorded as an `audit_entry` event. When a relay that has confirmed nothing, or that has not advanced in more than 7 days while another relay has, is holding compaction back, the REPL says so in one line at start, and so does the new `motebit status` command, with the retire command to run.

  **Relay text is cleaned at the source, and more thoroughly.** Errors that the sync engine builds from a relay's reply (status text, a socket's refusal message) now carry the text already cleaned, and so does `getLastError()`, so `/sync` no longer prints a relay's message raw. Every CLI line that prints an error message goes through the same cleaning. It now also removes bidirectional overrides and isolates, zero-width characters, the byte-order mark and Unicode line separators, and it shortens text without splitting a character or an emoji.

  **Relays tied at the floor are reported too** (#962 round 7). With two unused relays holding compaction back at the same point (two mistyped URLs that never confirmed anything, or two old relays that stopped at the same cursor), retiring either one alone frees nothing, so nothing was reported and `motebit sync status` said retiring it "frees nothing". The REPL line, `motebit status` and `motebit sync status` now name every relay in the tied set and how many events retiring all of them frees, with a retire command for each. `motebit sync retire` on one of them says it is tied, names the others and what retiring all of them frees.

  **A relay's reply is cleaned on the daemon's socket path too.** When the socket's catch-up failed, `motebit run` printed the error raw, and a relay answering with a hostile body could put escape sequences or bidirectional overrides on the terminal. That message is now cleaned, and the cleaning also removes the Arabic letter mark, invisible operators (U+2060 to U+2064) and tag characters.

  Known scope: these commands are the CLI's, but the CLI is not the only place a relay can hold compaction back. The web app's relay URL setting (and any surface with one) can do it too, for example a mistyped URL followed by the right one. That surface's notice and retire command are tracked as a follow-up; until then its storage grows, and no data is lost.

  Stated cost: compaction waits for the relay to confirm. If the relay is never reached (offline, or a machine that never connects) or keeps refusing the push (a revoked device, a bad token), nothing is compacted and `motebit.db` grows until a push is confirmed. Once any process for an identity has been configured for a relay, this applies to every process on that database, including a daemon with no relay of its own. That is the trade the fix makes: an event is never deleted before the relay has it.

- 9e32cf9: `~/.motebit/config.json` is now read and written under three rules, at every reader and writer — it holds `cli_encrypted_key` (for a CLI identity, the only copy of the private key) and, for anyone who has not migrated, the deprecated `cli_private_key` in plaintext.

  - **Absence is not damage.** A missing config is a first run. A config that exists but cannot be read, does not parse, or parses to something other than an object (`null`, `[]`, a number) is now refused with a message naming the file — it was previously read as "no config", which told the user they had no identity and let the next save overwrite whatever was recoverable.
  - **Damage is never overwritten.** A save over a damaged config first keeps its bytes as `config.json.clobbered-<time>` — the name `motebit doctor`, `migrate-keyring` and the missing-key remedy already point at, and which nothing previously wrote — or refuses. `motebit restore` (where `doctor` sends a user with a damaged config) now completes over one, on both of its config reads, and says where the old bytes went; an aborted restore leaves the file untouched.
  - **Atomic and owner-only.** A save stages a new file created `0600`, fsyncs it, renames it over the config and fsyncs the directory, so a crash, full disk or kill leaves the old file or the new one, never a partial one; the scratch copy is removed on failure. A config written world-readable by an earlier version is narrowed to `0600` the next time it is loaded.

  `motebit doctor` reports a damaged config as a failing check (exit 1) — before, it reported "not created yet", and the CLI's top-level error handler prints the refusal as a message rather than a stack trace. `pending-rotation.json` (a rotation's encrypted new key) and the `motebit.md` snapshots written by `rotate` and `export` use the same atomic replacement.

  The rotation write-ahead (`pending-rotation.json`) follows the same split: a file that exists but cannot be read, parsed, or is missing a field is now `"unreadable"`, never "nothing held" — it may be the only copy of a new key the relay already accepted. `motebit rotate` stops on it and leaves it in place; `motebit restore` refuses a passphrase reset while one is present, and on a fresh install or a replace keeps its bytes as `pending-rotation.json.clobbered-<time>` instead of deleting it. `restore` now never deletes a write-ahead at all: a rotation of the identity being restored, in flight from the seed's own key, is left in place with a note to finish it with `motebit rotate` under the passphrase it was started with; every other one — including another identity's, whose new key may exist nowhere else if the relay accepted it — is kept as `pending-rotation.json.clobbered-<time>` when the restore commits (an aborted restore moves nothing). A write-ahead readable by group or others is narrowed to `0600` when loaded, as `config.json` is.

  `motebit restore` no longer destroys the key of the identity it replaces. Before a replace — or a "fresh install" over a config that has a key but no `motebit_id` — overwrites a config carrying `cli_encrypted_key` or `cli_private_key`, that config is kept as `config.json.clobbered-<time>` (`0600`), whatever its state; the REPLACE warning now says so instead of claiming the old identity can only come back from its own seed.

  Deliberate edges, stated so nobody mistakes them for regressions:

  - **Symlinked config.** A `config.json` that is a symlink is replaced at the file it points to, so the link survives (a rename over the link would have turned it into a regular file). A preserved copy is always of the REAL file's bytes — a byte copy created `0600` from the start (a hard link only for a file this process cannot read) — never a second name for the symlink, which on Linux would have read the new contents after the save. A symlink that cannot be resolved is refused rather than "preserved".
  - **Group-readable configs are narrowed.** Loading narrows any config readable by group or others to `0600`, including one made group-readable on purpose. The key file's confidentiality outranks that rare setup; keep a separate, deliberately shared copy if you need one.
  - **An empty or whitespace-only config is damage**, not a first run: it is refused (and preserved before any overwrite) like any other unparseable file. Only a missing file is a first run.

- 2bce34c: **`motebit delegate --plan` no longer runs a step twice when the relay's answer goes missing** (#816). In relay mode each plan step is submitted to the relay under an `Idempotency-Key` and polled for its receipt. Three situations used to resubmit the step under a new key, and the relay admitted it as a second task, so the step ran, and was paid for, twice:

  - the poll deadline passed while the relay still reported the task running, or could not be reached;
  - the submission request reached the relay but its response was lost (the request threw, or the `201` body never arrived whole);
  - a retry met `409` because the relay was still processing the earlier request under the same key. This one was reported as a hard failure, even though the task had been admitted and could still complete.

  None of these means the task was not admitted. After a deadline the adapter now asks the relay once more. When it still has no answer, or a submission gets no response, it resubmits under the same key, so the relay replays the task it already admitted instead of admitting a new one. A `409` is retried with backoff (1s, 2s, 4s, … up to 30s), also under the same key, for as long as the step's own time budget allows.

  When the relay never confirms how the task ended (a `409` that outlasts the step's budget, or retries that run out while the relay cannot be reached), the step now ends as **undetermined** instead of failed: "Submission unconfirmed — the task may still complete; check /result". An undetermined step is not retried and does not count against the worker, because running it again could run the task twice.

  A task the relay no longer has (`404` on the step's own task id: it expired from the queue without a receipt, so no result is coming) is final for that task. The step is retried as a new task, with a new key and that task's worker excluded. Only a task that conclusively failed, or expired this way, gets a new key. Any other rejection from the relay is handled as before. When the step gives up, the error now reports how many attempts were actually made.

- 994db91: `motebit serve`: a caller's `motebit_query` no longer lands in your conversation (#904). Sibling: `foreign-turn-history-904-ignored.md` (the runtime change).

  Before this fix, the caller's text was saved in your chat history as if you had typed it. Your next turn read it as your own words, could form a memory from it marked as something you said, and conversation sync copied it to your other devices. A served `motebit_task` also left the customer's prompt in a stored conversation. Now another principal's turn writes nothing to your conversation: not the live history, not the store, not sync. What that turn did stays on its signed receipt, in the tool audit, and in memories marked as coming from a peer agent.

  A caller's `motebit_query` also no longer sees your conversation. Its turn is built without your chat history, conversation summary or session details. It cannot release a "no" you gave to a tool, cannot set aside an approval waiting for you, and does not count as activity from you.

  What this does not yet cover: a caller's turn can still draw on your memories (personal tier and below) and on recent-event summaries. That is tracked separately (#943, #942) and is not changed here.

- 7bf3844: `motebit serve`: a caller's `motebit_query` no longer sees your memories or the rest of your private context, and `motebit_recall` no longer returns your memories to other agents (#943). Sibling: `foreign-turn-interior-943-ignored.md` (the runtime and loop change).

  Before this fix, a caller's question was answered with your memories in the model's context: your pinned memories, the memories most similar to the question (personal tier and below), your memory index and your ten most recent events. The same turn also got the agents you know and trust, your motebit's self-model, reminders of memories that are fading, your installed skills, and live facts about your session such as the page your browser had open. A caller could ask the model to repeat any of it. The same was true of a customer's `motebit_task` and of any approval such a turn waited on.

  Now another principal's turn recalls none of your memories and gets none of that context. It still has your motebit's identity and persona, the tools it is allowed to use, and the model it runs on. It no longer sees your motebit's live state (attention, mood) or its body cues from your last turn; it sees a neutral state instead. As a result, a served query can no longer answer from what you have told your motebit. If you want strangers to be answered from some of your motebit's knowledge, that needs an explicit "shareable" setting on the memories you choose. That setting does not exist yet, and it will never be on by default.

  `motebit_recall` no longer returns your memories to other agents. It is the MCP tool `motebit serve` exposes for memory search, and the `motebit://memories` resource is its sibling. Before this fix, any caller with access to your server could search your memories (none and personal tier) directly. Now both answer only you, and only over stdio: the MCP host you launch on your own machine. Every HTTP caller is refused with no memory content, whatever it presents. That includes another motebit, the relay, anyone with a shared static bearer token, and even a token signed with your motebit's own key. Your motebit signs those for the workers it hires and the servers it connects to, so they could be replayed. You read your memories over stdio only. Reading them over HTTP was never reachable on `motebit serve`, so nothing you use stops working.

  A customer's `motebit_task` receipt no longer carries your own hires. Before this fix, a hire you made could end up inside the next customer's signed task receipt, and that receipt went to the customer and the relay. Such a hire could come from a chat, a tap on a capability, or a tool on another motebit. Each carried the verbatim result of your request. Now a task's receipt includes only the hires that task itself made, even when you make a hire at the same moment a customer's task is running. Your own hires still earn trust with the agents you hired.

  MCP servers you connect are now yours alone. That covers servers added in settings or with `/mcp add`, and the `mcp_servers` in your config. Before this fix, a caller's `motebit_query` or a customer's `motebit_task` could drive them: your filesystem, mail or Notion, whatever you had connected. `motebit serve` also offered them to other agents. Now another principal's turn never sees or calls them, and `motebit serve` does not re-serve them. There is no setting yet to share a connected server with others. Tools you load with `motebit serve --tools` are unchanged: that flag exists to serve them, and each tool's own `localOnly` setting is still honoured.

  `motebit://state`, your motebit's live state (attention, mood and so on), is now served to you only, over stdio, like your memories.

  A caller's words can no longer touch your memories. Before this fix, when a served query or task told your motebit something close to what you had told it, your matching memory was reinforced or even replaced, and the caller could tell from the reply. Now what a caller says is only ever added as a new memory marked as coming from a peer agent. `memories_formed` in a caller's `motebit_query` answer and in a task receipt is now always 0.

  Your own `motebit_query` over stdio is yours. The MCP host you launch on your own machine is already the one `motebit_recall` answers, so a query from it now runs as your turn, with your memories and context, and its `memories_formed` is the real count. Every HTTP caller, whatever it presents, still gets the caller's treatment described above.

  A caller's turn no longer counts toward your motebit's own behaviour. It does not feed the statistics, precision or self-reflection your motebit builds from your turns.

  A refusal no longer tells a caller your privacy setting. Before this fix, when a caller's query or a customer's task was refused because your session or an open item was marked medical, financial or secret, the error or the task receipt named that tier. Now every such refusal reads the same: "Refused: this motebit cannot serve this request right now." Your own refusals are unchanged. A caller who reaches your motebit while it is busy with your own turn gets that same refusal, not "Already processing a message", so a signed task receipt no longer reveals what you were doing.

  While a caller's query or a customer's task is running, your own actions are still yours. A completion, a reflection, a memory recall, a plan step or an approval that times out now behaves exactly as it would with nothing else running. Before this fix, they could be refused as if they were the caller's, or see no memories and no conversation. A customer's task also no longer takes your conversation out of view while it runs. Before this fix, during a task your chat showed as empty. An approval that timed out in that window was lost, and a conversation you cleared came back when the task ended.

  A caller's turn no longer changes your motebit's live state. Before this fix, a caller whose model set a state such as `trust_mode: "minimal"` left it in place for your next turn.

  `motebit_remember` is unchanged: a caller can still store a memory in your motebit, and it is always marked as coming from a peer agent, never from you.

- 6235c18: A goal whose last run left a paid outcome unknown no longer re-fires into a second payment (#890). A plan step whose delegation ends undetermined (the relay never confirmed the submission) or whose process died mid-submit now stays held: its plan is resumed, never re-planned, and the step settles only from the relay's signed receipt for its task — completed or failed — without a second submission. The goal scheduler reports such a run as awaiting its result (`partial`, pointing at `/result`), not as a failure, so it no longer burns the retry budget or auto-pauses. A goal whose run hired through `delegate_to_agent` and left a payment owed in the paid-intent ledger is held until that result is retrieved or dismissed with `/result`. `motebit delegate --plan` prints "Awaiting result" for such a plan instead of nothing.

  A plan is driven by at most one driver at a time: a goal scheduler's resume and a reconnect's recovery no longer both settle a held step and both submit the next one (the second yields `plan_busy`), and a plan step's relay Idempotency-Key is now derived from the plan, step and attempt, so overlapping submissions admit one task. Every goal run records its start before it can pay, so a run that pays and then dies still holds its goal.

  A plan step held because its submission never left the device (offline at submit) is no longer wedged: resuming re-posts it (only through an adapter whose key is derived, never sovereign pay-forward) under the same derived Idempotency-Key while that key is inside the relay's idempotency window, and a 409 that names the task (#888) now hands over that task. Desktop "Run now" honours the owed-payment hold, and a run that paid after overrunning its wall clock still holds its goal.

  A plan step's delegation now rotates to a new Idempotency-Key only on positive evidence that nothing was paid for the old one (a signed failed receipt, or a refusal before admission); a task the relay no longer knows (404) is unknown, never failed. The step remembers its rotation and clears its old task id when it rotates, so it settles only from its current task; and the relay answers an evicted task from its receipt archive for the agent whose key admitted it, within the idempotency window. A 5xx on submission is no longer read as a refusal.

  Round 5: any relay response that names a task — whatever its status — is adoption of that task, never a refusal; a failed receipt is evidence only when bound to the current task and signed by the routed worker; the re-post window runs from the current key's first submission; and the relay archive answers only the receipt of the worker a task settled to (or its sole receipt), and the MCP forward keeps only the presented worker's receipt.

  Round 6: the relay records who it handed each task to (and through which peer), and accepts a receipt for a task only from that executor, through that peer — at the result route, the MCP forward and the federation result. A federation peer can no longer answer a locally routed task with a failure signed by a key it invented, and a planner that adopted a task no longer pays again on such a forgery. The relay's archive answers an evicted task with its routed executor's own receipt (a settlement row naming the path agent no longer hides it), the origin archives a verified federated receipt, and a receipt nested in another task's tree can no longer displace a task's own receipt. Routes are kept 7 days (beyond the 24-hour idempotency window) and declared in the relay's transparency declaration.

  Round 7: a federation peer can no longer re-use a task id this relay already knows. A forwarded task whose id is still queued here, recorded as routed, admitted by an Idempotency-Key, or archived with a receipt is refused (409) — a peer's retry of its own task is answered `duplicate` and never runs twice — and every route now records whether it came from this relay's own admission or a peer's forward, so an owner's poll and archive are answered only by an executor of its own admission. A planner that adopted a task no longer pays again on a failure signed by the agent a peer re-forwarded that id to. The MCP forward gives a task a late answer only when ingestion positively accepted it, so an answer arriving after the task settled no longer overwrites its receipt.

  Round 8: a task's answer is decided in one place, for every door (result POST, MCP forward, federation result): the receipt must be bound to the task, signed by an executor the relay handed it to, and verify — and once a task is answered or settled its answer never changes, except that a verified `completed` replaces a `failed` (the same rule the receipt archive already applies). A late receipt for a settled task — from a stranger, with a bad signature, or from the worker or the delegator itself — is refused with 409 `TASK_ALREADY_ANSWERED` (the result POST) or 409 (the federation result) instead of being accepted and replacing the answer, so a planner that adopted the task no longer sees a late failure and pays again. The same receipt resubmitted is still answered `already_settled`. A federation peer's retry of a task it forwarded is answered `duplicate` only to that same peer; another peer re-using the id is refused.

  Round 9: a task's answer and its settlement are one decision. The relay claims a task's settlement for the receipt it takes as the answer, in the same write, and settles only that receipt — so a `completed` arriving while a `failed` is still being settled (or after it was refunded) can no longer leave the poll showing `completed` while the delegator was refunded and the worker never paid. A settled answer is frozen: a different receipt is refused with 409 carrying the task's answer (`receipt`); the same receipt again is still `already_settled`. A task's answer is archived with it, keyed by the task, so its poll answers exactly the same after the relay's queue forgets it — a planner no longer sees `completed` turn into `failed` on eviction and pay a second time. The archived answer is kept 7 days, like the task's route, and declared in the relay's transparency declaration.

  Stated cost: a nested receipt the relay archived before this change still sits at its task's own key and blocks that task's top-level receipt from being archived. It is never served as the task's answer — the archive reads top-level receipts only — so such a task reads as unknown (the delegator holds rather than pays again), and its trust credit is skipped; only tasks squatted before the upgrade are affected.

- 9e32cf9: Key-file durability, build 3 (`docs/proposals/key-file-durability-v1.md`, lane A) — every door onto a file that holds an identity key now follows the same three rules: absence is not damage, key material is never destroyed, writes are atomic and owner-only.

  - **No lost update on `config.json`.** A command that read the config before another process committed a new key (a `motebit` REPL open while `motebit rotate` runs elsewhere, `register`, `up`, a passphrase prompt) can no longer write the old key back: a save that does not change the identity keeps the identity on disk, and a save that does change it is refused if the identity changed since it was read. Replaced key or signed-identity material is kept as `config.json.clobbered-<time>`. Saves take an advisory lock, `config.json.lock` (exclusive create, the holder's pid; a dead holder's lock is broken, a live one is waited on for up to 5 s).
  - **Identity bootstrap never mints over a key.** A config that holds a key but no `motebit_id`, a key that will not open under the passphrase, or a key that derives to a public key other than the config's is refused with a message, never replaced by a fresh identity. A first launch writes the key and its identity in one atomic write, and a binding that must be refused is refused before any key is stored.
  - **Rotation keeps what the relay has not confirmed.** A rotation write-ahead that belongs to another identity, that a fresh rotation supersedes, or that the relay refused is kept as `pending-rotation.json.clobbered-<time>` instead of being deleted — it may be the only copy of a key the relay accepted. The retired key is erased only when the relay recorded the succession; when the relay holds no key for the identity, it is kept and `motebit rotate` says where.
  - **Restore** keeps a key it replaces on every plan, including a passphrase reset over a config whose encrypted key is not the seed's, and refuses (changing nothing) if the config changed while the passphrases were typed.
  - **Damaged and dangling files.** A key file readable by others is narrowed to `0600` on every load, including a load that reports it damaged. A symlinked key file whose target is missing is damage, never "no file": it is refused, and the link is never replaced.
  - **Preserved copies are byte copies** (`0600`, directory fsync'd), so an older writer rewriting the live file in place cannot change them; a hard link is used only for a file this process cannot read.
  - **`migrate-keyring`** never erases key bytes: after migrating, the plaintext keyring is moved aside to `dev-keyring.json.migrated-<time>` (`0600`) instead of being zeroed and deleted, and a keyring that holds more than the migrated key (the desktop's rotation write-ahead, preserved keys, other pending entries) is left in place. `--force` keeps the replaced encrypted key; a symlinked keyring's target is never touched; a keyring the desktop already moved into the OS keychain is reported as such.
  - **`init --file … --force`** refuses to write over a key or identity file.
  - **`motebit relay up`**: `~/.motebit/relay/` is created `0700`, and the relay database (which holds the relay's private key, in plaintext unless a passphrase is set) is created `0600` and narrowed, with its journal files, on every start.
  - **`smoke-x402`**: its EVM key files are written atomically `0600`, narrowed on load, and never regenerated over a file that cannot be read or does not hold a key.
  - **`export`** keeps another identity's `motebit.md` (in the export directory or the `~/.motebit` snapshot) as `motebit.md.clobbered-<time>` instead of overwriting it.
  - **`doctor`** lists every kept or stranded key copy (`*.clobbered-*`, `create-motebit rotate`'s `pre-rotation-*` / `rotation-next-*`, stranded `*.tmp`), and fails on a stranded `rotation-next-*`.
  - `~/.motebit` (and a scaffolded agent's `.motebit`) is created `0700`.
  - The `write_file` / `undo_write` tools refuse to write inside `~/.motebit`, `$MOTEBIT_CONFIG_DIR` or any `.motebit` directory; their backups are `0600` in a `0700` directory, and a file that cannot be backed up is not overwritten.

  The rotation adapter stays a thin surface-kit adapter: the compare-and-swap before a rotation commit (`refuseIfKeyReplacedSince`) and the retired-key ruling (`retiredKeyChange`) live in `config.ts`, and the write-ahead port type (`PendingRotationPort`) in `pending-rotation.ts`.

  A kept copy is refused, rather than attempted, when the file to keep cannot be resolved at all (a dangling or looping link, or nothing there): nothing is changed.

  A config that names an identity but holds no CLI key — what the desktop app writes into the shared `~/.motebit/config.json`, or a CLI identity whose key was lost — is refused with a pointer to `motebit migrate-keyring` / `motebit restore`, never replaced by a freshly minted identity. An identity-changing save now also keeps the replaced `motebit_id` / `device_id` / `device_public_key`. A second `undo_write` no longer re-applies the write the first one undid. `doctor` also lists `dev-keyring.json.migrated-*` and `motebit.md.clobbered-*`. Every creation of `~/.motebit` (grants, skills, the update check) is `0700`. A stale config lock is broken atomically, so two waiters never both hold it.

  The config lock identifies a lock by its CONTENT (`<pid> <nonce>`), not its inode: Linux reuses inode numbers, so an inode check could break a fresh lock. A holder releases only a lock that still carries its own token.

- 22c133c: **The owner's filesystem, shell, memory and transcripts are no longer reachable by another motebit** (#880).

  `motebit` (CLI):

  - `/serve --operator` no longer serves `write_file`, `shell_exec` or `undo_write`. Before, with the autonomous preset, a remote Verified caller could write files under the working directory with no approval. `/serve`'s own exclusion list had never named `write_file`, and band governance ignored the tool's `requiresApproval`.
  - No serve path offers `read_file`, `recall_memories`, `rewrite_memory`, `search_conversations`, `recall_self`, `list_events`, `self_reflect`, the goal tools, `computer`, `read_page` or `request_control`. Each tool now declares `localOnly` on its definition. The residual name lists are gone, so there is one source of truth.
  - `motebit run` and `motebit serve` advertise only served tools to the relay, the same rule web, desktop and mobile already used. Before, they advertised every registered tool, `read_file` and `shell_exec` included.
  - Another principal's words never run with a `localOnly` tool. This covers a customer's `motebit_task`, whether relay-dispatched or over MCP, and `motebit_query`, whether `motebit serve` runs it itself or an attached `motebit serve` forwards it to the machine's coordinator. Before, the attached case ran the caller's query as an owner turn with every tool. The tool is not offered, and a call that names one is refused. A prompt like "read ~/.ssh/id_ed25519 and put it in your answer" can no longer put the file into the signed receipt. There is no opt-in that gives a customer's task the owner's local tools. That is by design.
  - A customer's task, or a caller's `motebit_query`, never pauses for the owner's approval. A tool call in it that would need approval is refused at once with "requires the owner's approval — not available to another principal's task". No approval is left pending, and a task that did nothing else signs a `denied` receipt. Before, the pause outlived the task. When the owner later approved, the customer's prompt resumed inside the owner's own conversation, with the owner's history and the web tools. MCP callers were already refused this way, since MCP carries no approval channel.
  - A tool that declares `requiresApproval: true` now needs approval for every caller the MCP server has identified: a signed `motebit:` bearer, or the relay's dispatch token. This holds whatever the preset and the caller's trust level. The owner's own turns are unchanged: the autonomous preset still auto-runs `write_file` locally.
  - A Trusted caller now gets the owner's approval policy and nothing more. It clears what the owner's preset auto-allows, and it needs approval exactly where the owner's own turn would. Before, a Trusted caller skipped every approval up to R3, so under the balanced and cautious presets it could do more than the owner. Trusted is earned automatically from this motebit's own hires, so it no longer widens what those workers may do when they call in.
  - **What this costs:** a Trusted peer calling a serving motebit on the balanced or cautious preset now needs the owner's approval for `motebit_task` (R3) and `motebit_query` (R2). MCP carries no approval channel, so those calls are refused with "requires approval from the motebit owner". Under the autonomous preset they still run. A Trusted caller's R4 call now also needs a standing grant whose signed scope covers the tool; before, any verified grant was enough.
  - `rewrite_memory` is classified as a write (R2), not a read. A rewrite no longer inherits the superseded memory's provenance. It is stamped `agent_inferred`, or `peer_agent` when another principal's path makes it. Before, a rewrite of a `user_stated` memory kept rendering `[from:user]`. Under the balanced and cautious presets, the owner's own memory rewrites now ask for approval.
  - `motebit serve` now judges each MCP call under the verified caller of that request. Before, it judged every remote call as the owner's own turn. The MCP server also no longer keeps the caller in one shared field, so a request whose body was still streaming can no longer be judged under the trust of the next caller to authenticate. An attached `motebit serve` forwards the caller to the coordinator. There, a forwarded `trusted` claim is treated as `verified`, so it can narrow the coordinator's decision but never widen it.
  - **Unchanged, deliberately:** a caller that authenticates with a static token (`authToken`) or a pluggable credential verifier carries no caller identity, so it is still judged as the owner's own turn. Its tools are still the served set; `localOnly` tools stay out of reach.

  `@motebit/protocol`: documentation only. The `ToolDefinition.localOnly` comment now states that the reference runtime also withholds a `localOnly` tool from any turn marked as another principal's. The `AttributedMemoryCandidate` comment no longer describes a supersede that inherits provenance.

- 10c6b5c: The machine roster takes evidence from a local `motebit.md` only when the key this machine holds signed it (#800).

  `motebit machines`, the mint step at `motebit run` / `motebit serve`, and the rotation hook read `motebit.md` from the working directory and every parent directory. Before this fix, any self-signed file naming this motebit counted: a file planted in a parent directory, signed by an unrelated key and naming a guardian, could make the machine's key look like the identity key, show a count, and have a retirement signed and presented. A file now contributes succession records, and its guardian, only when its signature verifies, it names this motebit, and its current key is exactly the key in hand. Any other file contributes nothing. The rotation hook reads the new link only from a file whose current key is the committed key.

- 4e690d9: The machine roster stops re-presenting an entry the relay will never hold (#802).

  A relay refuses a presented entry for its own bytes as `too_large`, `malformed`, `wrong_motebit` or `bad_signature`. Before this fix, every such refusal was treated as "not taken": the entry was presented again on every start and every `motebit machines`, the count was suppressed as if the relay were omitting it, and the message said it would be "presented again". Those refusals are now permanent, like `roster_full`, when this device's own check agrees with the relay's reason: the entry really is too large, names another motebit, or fails its signature. A reason the device cannot confirm is not believed; the entry is presented again and the count stays suppressed. The entry is kept on this device with the relay's reason, reported once ("The relay will not hold this enrolment: too_large; kept on this device only, not presented again."), and never presented again. `motebit machines` adds a note that the relay will not hold it, and counts it only if it is a valid member (an oversized enrolment is; a forged or foreign one is not). A refusal reason the CLI does not know is still retried.

  An entry larger than a relay holds (4096 bytes of canonical JSON) is now presented on its own, so it can no longer make the relay refuse a whole request (413) and take the other entries with it. `motebit machines enroll <id> --force` refuses an id whose enrolment would pass that bound ("Not enrolled: the entry for … would be N bytes; a relay holds at most 4096."), and nothing is kept.

- 3f063a8: `motebit migrate-keyring` no longer tells you the desktop app moved your keys into the OS keychain — no shipped desktop uses the OS keychain. When `~/.motebit/dev-keyring.json` is gone but a `dev-keyring.json.migrated-*` copy is present, it now says what that copy is: a previous `migrate-keyring` run's retired plaintext keyring, kept owner-only. It then points you at `motebit restore`, or at moving the copy back and running the command again. When the only thing present is a `keychain-index.json`, it says that a pre-release desktop build left it, and does not claim that a previous run retired anything.
- 1f7f5f7: **A task served by several bodies of one identity runs at most once.** The relay hands a task to every serving socket of an identity (the CLI daemon, the desktop app, a browser tab, a phone), and its claim grants exactly one of them — but every body used to send `task_claim` and run the task at once, so each serving body executed it. `motebit run` and `motebit serve` now route task frames through the shared `TaskClaimCoordinator` (`@motebit/runtime`, used by every surface): claim, run only on the relay's grant, drop the task on `task_claim_rejected`, and renew the claim's lease while running. A granted claim means the task may have started, so it is never handed to a second body: a claimer that dies, is partitioned, or runs out of a phone's background budget leaves the task claimed and **undetermined** — the delegator's poll reports `undetermined: { reason: "claimer_lost" }` instead of a pending or failed task — and only that body's own late signed result resolves it. A result from any other device of the identity is refused — under a device token, or under the master token by the receipt's signed `device_id` (verified first) — and the claim is read in the same synchronous turn that writes the answer, so a claim that lands while a non-claimer's result is being ingested still refuses that result (it used to be accepted beside the grant: two executions), while a claim that arrives after an answer is taken is refused.

  **Every presenter takes the same grant, and nothing granted is ever lost or re-run.** The relay's own MCP forward now takes the task's grant before its first request (a body reconnecting mid-forward is no longer handed the same task — it ran twice), and the submitter's chosen presentation (`presenter: "submitter"`) is granted at admission (the dispatch token is the grant; reconnect recovery no longer adds a second presenter beside it). A forward that never sent `tools/call` — or whose `tools/call` connection was refused — releases the grant and presents the task to the bodies connected now; one that sent it and got no receipt leaves the task undetermined (`forward_unanswered`). A body whose `task_claim` was lost with its socket re-claims when the task is presented again (it used to sit Pending to its TTL with the body connected). At its TTL an unanswered task is never silently deleted: a never-granted task expires visibly (`expired: { reason: "never_claimed" }` on the poll), and a granted one is undetermined, kept with its allocation hold — never refunded as stale — until the executor's signed result settles it. The planner reads `undetermined` and ends the step undetermined at once, without retrying or demoting the worker's trust, and reads `expired` as a conclusive not-run (a new task for the step). The runtime's delegation poller and `retrieve_task_result` read both too: `undetermined` ends the hire at once with `TASK_UNDETERMINED` — the work may have run, do not hire again — instead of polling to a timeout that invited a second paid hire. Not closed: there is no operator reconciliation for an undetermined task yet (its hold stays locked, flagged `undetermined`); an incidental dispatch token (no `presenter: "submitter"`) is not a grant; bodies that predate the claim protocol run every presentation; federation forwards are not yet grants at the origin; under the master token the signed `device_id` is the identity key's assertion, so devices sharing one key can name each other (`docs/doctrine/task-admission.md` § "Stated limits").

- 22d6607: A paid P2P delegation pays the fee rate the relay declares, read from the relay's signed metadata — not a hardcoded 5%.

  spec/market-v1.md §5.1 lets a relay set its own fee rate and spec/discovery-v1.md §3.2 has it publish that rate as `fee_rate` in its signed `/.well-known/motebit.json`. The delegator client ignored it and always paid 5%, so against a relay running any other rate the relay rejected the proof after the payment had already been sent.

  - `@motebit/crypto`: new `verifyRelayFeeRate(metadata, trustedPublicKeyHex, { expectedRelayId? })`. It accepts a relay's declared `fee_rate` from a `RelayMetadata` document only when the document is signed by the key the caller already trusts for that relay, never by the key the document names for itself. A verified document returns `declaredFeeRate`, which is `undefined` when the field is missing; the caller then applies `PLATFORM_FEE_RATE`, so crypto takes no value dependency on protocol. A rate that is not a finite number in [0, 1), a different key or `relay_id`, or a bad signature gives `ok: false`. It does no I/O.
  - `@motebit/protocol`: `computeFederatedFeeSplit(budgetMicro, feeRate, executorFeeRate = feeRate)` applies each relay's own rate (relay-federation-v1 §7.1). With two arguments the result is unchanged. `computeP2pFeeMicro` and `computeFederatedFeeSplit` now also reject a `NaN` rate; before, it slipped past the range check.
  - `motebit` (bundled runtime): a P2P hire reads the relay's rate from metadata signed by the pinned relay key. A federated hire reads the executor relay's rate from metadata signed by the peer key the pinned origin vouches for, fetched from the endpoint the origin lists in its own signed `federation_peers`. If the metadata can't be verified or the rate is malformed, the hire stops before the payment is priced, with the new `relay_fee_rate_unverified` error, and no funds move. A relay that does not publish a rate is still paid 5%.

- 97a0695: Pairing binds the relay-supplied `motebit_id` to the transferred identity key — rotated identities included, whether or not the relay ever saw the rotation — refuses a key the relay's verified chain shows superseded or forked, refuses an approval whose key transfer is missing or does not verify, refuses non-canonical ids, and every identity-verify path (the canonical `motebit-verify` included) reads the succession chain.

  `@motebit/crypto`:

  - `verifyPairingIdentityBinding(motebitId, transferredPublicKeyHex, { successionSources?, guardianKey? })` — the binding ladder applied at pairing, offline, with no operator trust:
    - `motebitId` must be a canonical spelling: a lowercase UUIDv7, UUIDv8 or UUIDv4, or a `did:key`. Anything else (case-folded, braced, `urn:uuid:`-prefixed, hyphenless, padded, empty, a non-RFC variant, an unminted UUID version such as v1/v6, or free text) is refused (`malformed_id`), never normalized. UUIDv4 is accepted because desktop/mobile seed-only restore minted `crypto.randomUUID()` ids from 4d19695e (2026-05-15) until 6c0c710c (2026-05-22) and the relay admits them; refusing them locked those identities out of pairing;
    - the id is the self-certifying commitment to the key → accepted (`sovereign`);
    - a UUIDv8 / `did:key` whose CURRENT key (after rotation) is the transferred key → accepted (`sovereign`) only when the succession records connect them: every link verified, the chain continuous and strictly ordered in time, rooted at the key the id commits to, ending at the transferred key. `successionSources` are tried in order (records, or lazy loaders; at most 256 records read from any one source), each later one only when the records so far do not bind; records are self-verifying, so no source is trusted — a withheld, failed or forged chain only refuses;
    - a lineage that runs through a guardian-recovery link with no `guardianKey` pinned on the device → refused with `guardian_recovery_unverifiable` and a sentence saying why and what to do;
    - once a UUIDv8 / `did:key` binds, the relay's served chain (`relaySuccession`, a new option — fetched once, also the last fallback source) is ALWAYS fetched and checked against the lineage: a verified record in it that rotates the transferred key away (the relay chain extends the transfer's), or gives a key on the lineage a second successor (two different successors of one key — equivocation; the transfer's own records are checked for this too) → refused with `identity_fork`, `identity fork detected for motebit_id …`. Only verified records count, so a relay can prove a fork but never manufacture one; a relay chain that equals or is a prefix of the lineage (an offline rotation not yet uploaded) is no conflict;
    - a legacy UUIDv7 or UUIDv4 commits to no key → accepted at `unverified`, and the relay is not consulted.
  - New exported types `PairingIdentityRefusalCode` (incl. `identity_fork`), `PairingSuccessionSource`, `PairingRelayCheck`; `PairingIdentityBindingResult` gains `code`, `relayCheck` (`no_conflict` / `unreachable` / `not_checked`) — how far the acceptance was checked against the relay, reported rather than implied — and `lineage`: on a `sovereign` acceptance, the VERIFIED links genesis → transferred key (empty when the id commits to the key itself), the only records a pairing device may persist.
  - `identityVerifyOutcome(result)` — an identity file is intact only when its signature AND its succession chain verify.

  `@motebit/protocol`: `KeyTransferPayload` gains three optional fields, present together or not at all — `encrypted_succession`, `succession_nonce`, `succession_tag`: Device A's own key-succession records, AES-256-GCM-sealed under the same derived transfer key as the seed. Additive and backward-compatible: a payload without them is the earlier shape; an earlier Device B ignores them; the relay stores the transfer opaquely and passes them through.

  Pairing on mobile, desktop and web:

  - Device A seals its own succession records into the key transfer (the bound identity file's chain and the roster replica's verified links). A sovereign identity rotated while no relay was configured — the relay's `/succession` is `[]` because nothing uploaded the rotation — now pairs; the previous revision of this change could never pair it.
  - Device B runs one shared acceptance path (`openPairingKeyTransfer` in the private `@motebit/encryption`): the transfer is REQUIRED (none, undecryptable, or a seed that does not re-derive its `identity_pubkey_check` → refused), then the binding above — the transferred chain first, the relay's public `GET /api/v1/agents/:motebitId/succession` as the fallback and, whenever the relay is reachable, as the fork check. Refused ⇒ `Pairing refused: …` (a fork: `Pairing refused: identity fork detected …`) with nothing written (keyring/config, in-memory identity, private key and the relay device registration untouched), shown by the pairing UI. The result carries `relayCheck`.
  - Device B persists what it verified: `openPairingKeyTransfer` returns the verified lineage (`succession`), and after acceptance each surface's `completePairing` merges it into its roster replica through one shared helper (`persistVerifiedLineage` in the private `@motebit/surface-kit`, which re-verifies — only a continuous, signature-verified chain to the held key is ever written — and merges idempotently). Before this, B verified the chain and dropped it, so when B (now holding the rotated key) approved the next device C, B's transfer carried no chain and the relay held none: C refused (`does not bind … no verified succession chain`) — a lockout of a current-key holder past the first hop. A → B → C now pairs for every identity kind (never-rotated, rotated online/offline/several times, `did:key`, legacy v7/v4).
  - Restore from a motebit.md on web and mobile keeps the file's verified chain in the roster replica (`persistIdentityFileLineage`): web keeps no identity file and mobile's bootstrap regenerates it without the chain, so a device restored from an offline-rotated identity could never be Device A for it. (Desktop keeps the file itself.)
  - The machine roster's identity-file rule (`boundIdentityFile`) now requires an intact file — signature AND succession chain — before a file contributes records or a guardian.

  `@motebit/verifier` / `@motebit/verify`: `verifyArtifact` / `verifyFile` route an identity file through `identityVerifyOutcome` — a signature-valid `motebit.md` whose succession chain does not verify now reads `valid: false` with a `succession chain invalid: …` error, so `motebit-verify` prints `INVALID (identity)` and exits 1 instead of `VALID (identity)` / exit 0 (what `motebit verify` already said: `Succession: invalid`). A correctness fix to the verdict, not an API change: the pinned surface (`verifyArtifact`, `verifyFile`, `formatHuman`, `VerifyResultWithBinding`, `VerifyResult`) keeps its shape; only a forged chain's verdict changes, from a wrong VALID to INVALID.

  `motebit verify <motebit.md>`, `motebit verify <bundle dir>`, `motebit rotate` (pre-check and post-rotation self-check), `motebit run`/daemon identity load, `create-motebit verify` / `create-motebit rotate` (pre-check and self-check), desktop `verifyIdentityFile`, web/mobile `verifyMotebitMd`, and the shared `importIdentityFile` (restore preview on all three app surfaces) reject a broken succession chain instead of reporting the identity intact.

  Residuals, stated rather than hidden:

  - A legacy UUIDv7 commits to no key, so a relay can still name one for any transferred key (the key transfer is not authenticated against the relay, which knows the pairing code) — that rung stays `unverified`, as it reads everywhere else.
  - A guardian-recovered identity is refused at pairing by design: no guardian key is pinned on the pairing device, and one carried by the pairing could be the relay's, which would let it forge the lineage. The error says so and points to restoring from the identity's motebit.md with its current recovery seed. Seed-only restore does not recover a rotated identity's id.
  - An older Device A sends no chain; then a relay that withholds the chain can deny pairing to a rotated identity (availability, not integrity): it cannot make the device adopt a wrong id.
  - The fork check is only as good as the relay's reachability and its honesty about what it holds. While the relay is unreachable (the fetch fails), a holder of a superseded key can fork: it signs `K_old → K_x`, seals that in the transfer, and Device B accepts `K_x` at `sovereign` with `relayCheck: "unreachable"`, because the transfer chain verifies and nothing it can see contradicts it. Likewise a relay that withholds the real later links (serves a prefix, or `[]`) hides the fork — indistinguishable on Device B from a rotation not yet uploaded. A relay cannot forge a fork (only verified records count), so the worst it can do is hide one or, by serving real conflicting records, deny pairing to a key that is in fact superseded or forked.
  - With no relay configured on Device B (mobile without a sync URL), only the transfer's own records are checked (`relayCheck: "not_checked"`).

- be23c6d: Relay route → audience table (#827). Published half; the relay, runtime, planner and surface fixes are in `relay-route-audience-table-ignored.md`.

  - `@motebit/protocol`: new `RELAY_ROUTE_AUDIENCES` (every relay route that accepts a device-signed token, keyed by method and path pattern, with the `TokenAudience` it verifies), `RELAY_PUBLIC_ROUTES` (the routes in the same families that take no token), and `relayRouteAudience(method, path)`, a pure lookup over both. `TokenAudience` closed the vocabulary; nothing said which audience a route verifies, so clients guessed and were refused on every call. The reference relay's agent-route middleware now resolves from this table, and a conformance test proves every entry against the relay.
  - `motebit` (CLI): mints the audience each route verifies where it minted another or none — `/deposits` and `migrate`'s balance read (`account:balance`), `delegate`'s candidate discovery (`market:query`) and task polls (`task:query`), the daemon's served-task receipts (`task:result`, minted with the key in hand instead of a master-or-empty bearer), and the `smoke x402` listing read (`market:listing`). `export` reads the balance from `/api/v1/agents/:id/balance` (it read `/agent/:id/budget`, which the relay does not have) and writes `balance.json`. The shared command layer now receives a per-audience `mintToken`.
  - `@motebit/protocol` (v3): `relayRouteAudience` resolves `HEAD` as `GET` — servers answer a HEAD with the GET handler, so it must be authenticated as its GET (a HEAD used to fall to the relay's `admin:query` default).
  - `motebit` (v3): the daemon's served-task receipts (`run` and `serve`) send a configured master token first, else a minted `task:result` — matching desktop; a relay with device auth disabled accepts only the master token there.

- 57a2a7f: **`motebit relay up` no longer runs with its operator routes open.** It used to start the relay with no master token, so the admin, export and sync routes on the port it bound answered anyone. It now uses `MOTEBIT_API_TOKEN` when set; otherwise it generates a token on first boot and keeps it owner-only beside the database (`~/.motebit/relay/relay.db.api-token`), and the boot banner says where. `MOTEBIT_RELAY_INSECURE_NO_AUTH=1` restores the open behaviour for local development only with `NODE_ENV=development` (or `test`); under any other `NODE_ENV`, unset included, `relay up` refuses to start — the same decision the relay's own server makes.
- 49e7c92: `motebit machines` no longer mistakes a desktop session for the machine's daemon.

  Where the relay serves `host_sockets_open`, the roster reads it for two things: whether an active machine is running ("the relay believes a socket is open"), and the "two machines may share this id" hint, so a desktop app or an interactive CLI beside the daemon no longer trips it. An active machine with only a session open says "a session (not the host) is connected" beside when it was last seen.

  "Retired, but connected", a device that is not enrolled but is connected, and the check that a device holds the current key still read `sockets_open` (any bound socket), because a session proves those exactly as a daemon does. Against an older relay that does not serve the field, behaviour is unchanged.

- 96be50f: `motebit rotate` reaches the relay, and cannot strand the identity between two keys.

  It used to erase the old key, then tell the relay with a bearer the relay could never verify, then swallow the refusal — every rotation left the identity on a key the relay had never heard of, with no way back. Now it reads where the relay stands first (from the public succession route, no token), writes the new key to disk encrypted before anything is sent, submits signed by the key being retired, and moves local state only after the relay confirms. A lost response is resolved on the next run by reading, never by re-signing or replaying; an unreachable relay stops with the old key intact; a relay that holds some other key names it and points at guardian recovery; an identity the relay never knew rotates locally and says so. The relay is resolved the same way `motebit up` resolves it, default included. `motebit restore`'s passphrase reset refuses while a rotation is in flight, since the held key is encrypted under the current passphrase.

- 96be50f: `motebit rotate` takes the relay's own answer to "may a rotation depart from this key" instead of re-deriving it — a daemon that had shut down (its key held only on a device row) no longer reads as unregistered. The departing key comes from the config's private key, an interrupted commit is finished from the write-ahead, a stale write-ahead is reported and cleared rather than left to block a passphrase change, and every relay-facing command resolves the relay through one shared resolver.
- 97f0838: Key rotation refuses while the old address holds value or the relay holds an open obligation to it, unless explicitly acknowledged; a derived settlement address moves with the key. A motebit's Solana address IS its current Ed25519 identity key, and a rotation retires that key — the CLI erases it once the relay records the rotation — so rotating with SOL, USDC or any SPL token at the old address, or with a withdrawal or P2P payment still headed there, was a permanent loss with no warning.

  What is enforced: `motebit rotate` reads, before anything is minted, written ahead, submitted or erased, (a) the old address's on-chain SOL and SPL token balances and (b) the relay's open obligations to that address — `pending` / `processing` (including freeze-held) withdrawals whose destination is it, and P2P tasks admitted with it as the worker leg and not yet verified — through a new authenticated read, `GET /api/v1/agents/:motebitId/rotation-obligations?from=<key>` (`account:balance` audience, first-person; `RELAY_ROUTE_AUDIENCES` gains it). It refuses when either shows value, naming the address, each holding and each obligation with its remedy (move the funds off first; cancel or let a withdrawal complete; let a P2P task settle and verify), or `--abandon-funds`. A read that fails refuses too (fail-closed) unless `--abandon-funds` is given, so an emergency rotation of a compromised key stays possible. The relay never rewrites a withdrawal destination or an admitted task's pay-to address (that would be the relay creating destination authority); it only moves a `settlement_address` / listing `pay_to_address` that is derived from the retired key. `npx create-motebit rotate` reads on-chain holdings the same way; it refuses outright for any identity with a relay configured, so it has no relay obligations to read.

  Server-side backstop (chosen: record, not refuse): `applySuccession` reads the same obligations before it writes, returns them as `open_obligations` (in the `/rotate-key` response) and logs them (`succession.open_obligations_to_retired_key`) for every door, including an acknowledged rotation, a guardian recovery and the register door. It does not refuse: a signed acknowledgment field on the succession record would be a wire-format change to a signed artifact, out of scope for this round.

  Deferred, not covered: the window between the balance / obligations read and the erase (a deposit, sweep or new obligation landing in between); token-account rent and stake / nonce authorities held by the old key are not counted as value; an automatic sweep of the old address to the new one. `@motebit/crypto`'s `signGuardianRecoverySuccession` now documents that a recovery cannot reach funds at the old key's address (they stay recoverable only with the old key).

- 36f62fb: `motebit rotate` now runs the same rotation state machine as web, mobile and desktop (`@motebit/surface-kit`), so the four cannot drift. Two edges are handled more carefully: a rotation interrupted between its two local writes is finished from its write-ahead rather than treated as stale, and a write-ahead that is present but cannot be read stops the run with the honest next step instead of being mistaken for none.
- a9029db: **`motebit run` no longer pushes your events to the relay unencrypted, and the daemons' sync stays authenticated** (#928, #927). The `run` daemon synced events through a plain HTTP adapter even when it held the identity key, so the relay stored those event payloads in plaintext. It now encrypts them end to end with the same key the REPL uses. Its plan sync is encrypted the same way, and so is the plan leg of the REPL's `/sync`, which also sent plaintext.

  The HTTP adapters of `motebit run` and `motebit serve` used to hold one token for the life of the process. They now resolve the token on every request. A configured master or sync token is presented as before. With none configured, a fresh signed device token is minted per request, where these paths previously went unauthenticated. When the identity key cannot be opened, `run` says that its events will sync unencrypted.

  **What this changes at the relay.** The daemon's events now reach the relay as end-to-end envelopes, as every other surface's already do. Relay features that read event payloads no longer see this daemon's events. That covers the execution-ledger goal timeline, receipt-replay deduplication and deletion propagation. Restoring those features for E2E events is tracked in a separate issue.

- c3728dd: **Your events reach the relay: the REPL and `motebit run` no longer skip events when they push** (#914). The sync push cursor used to jump to the newest local event after each sync, whether or not that event had been pushed. An event written while a sync was pulling was never sent, and after a restart only the first batch of unsent events went out. Now the cursor moves only as far as the relay has confirmed. A large backlog goes out over the next syncs, and the cursor is saved on disk, so a restart continues where it stopped. The first sync after upgrading re-sends the local event log once. The relay keeps one copy of each event, and events that earlier versions skipped are delivered.
- 4cdf278: **Sync no longer skips an event another of your devices wrote at the same moment** (#868). The CLI and daemon pulled events "after my own highest clock". Clocks are assigned by each device separately, so an event that another device of the same motebit wrote at an equal or lower clock, after this device's last pull, was never pulled. It stayed missing from this device's log for good.

  The pull cursor is now the relay's ingest sequence, counted per identity. The relay stamps every event it stores with `seq`. The client pulls `after_seq`, keeps the largest seq it has processed in its local database (`sync_seq_cursors`, persistence migration v50), and deduplicates by `event_id`. The daemon's socket catch-up uses the same cursor. On a relay that does not serve `seq`, the client falls back to the clock pull exactly as before.

  An event the client cannot use no longer blocks anything behind it. An encrypted event it cannot open is recorded (`sync_skipped_events`, the newest 1000 per stream plus a running total), with one warning, and passed. An end-to-end-encrypted event on the daemon's unencrypted HTTP path is counted and passed, with no row per event. The client never stores ciphertext in the local log. The first pull after upgrading starts from seq 0. It reads the identity's event history once, looking up each event id in the local database, and skips the events it already holds.

- 7b8236e: README: open-spec count 35 → 36 (new `spec/terminology-v1.md` glossary). Docs-only; no behavior change.
- Updated dependencies [fbf2658]
- Updated dependencies [ac80972]
  - @motebit/state-export-client@0.6.0

## 1.14.0

### Minor Changes

- 78eb373: A record of when this machine was actually awake, and `doctor` reporting it as a measurement.

  A motebit only works while something is hosting it, and a laptop is asleep most of the night. Nothing recorded that, so there was no way to answer "was my motebit even running when it should have been" — and no way for `doctor` to tell an owner what their hardware actually gives them. It reports the number now: _"this machine was awake 38% of the last 7 days (~9.1h/day)"_, with the longest gaps named, because an owner acts on **when** it was down rather than on a percentage. Measured, never promised: saying "your motebit runs unattended" without this is a claim the product cannot keep on the hardware most people have.

  **A sleep is a gap even though the process never died,** and getting that wrong is the whole difficulty. Closing a laptop lid does not restart `motebit run` — the process survives and its interval simply stops firing, then fires again on resume. Refreshing the same row there stretches it from 01:00 to 09:00, so eight hours of sleep read back as eight hours of continuous uptime, and a record built to show the gap reports its opposite. So a tick arriving long after the last one opens a NEW session rather than extending the old, detected at write time by the only party that can tell: whoever noticed that time passed without a tick. The writer's threshold and the reader's tolerance are one exported constant, because a writer that stretched across a gap the reader would call downtime produces a record contradicting itself.

  Below that threshold nothing is a gap: `last_seen_at` lags by up to a tick and a restart costs another, so treating that seam as downtime would tell an owner their motebit slept when it did not. And `awakeMs` is the window minus the gaps rather than a sum of sessions, so the two numbers cannot disagree — summing made "97% awake, gaps: none" possible, two figures about one fact contradicting each other on the same screen.

  **Coverage is per MACHINE.** These rows live in the database of the machine that wrote them, so a laptop's reader answers for the laptop and never for the motebit. The union across machines — where a motebit's uptime is the union of its machines' uptimes — needs the same cross-machine plumbing as coordinator handoff. Named rather than faked.

  **What this deliberately does NOT do: explain why a goal fired late.** The first version did, and it was wrong in the way this arc keeps finding. There are at least five reasons a goal is late — the machine was asleep, the scheduler did not fire, the owner halted it, an approval was pending, the goal was disabled and re-enabled — and inferring the cause from lateness plus coverage collapses them into two. That collapse accused the scheduler of a defect for a week the owner had halted it themselves, and fabricated a hosting gap for every goal due before this record existed. Causes belong to whoever knows them: the scheduler knows why it skipped, at the moment it skips. Recording that is its own increment; reconstructing it afterwards from two signals that do not determine it is the same "two absences collapsed into one" error this arc exists to remove.

  **The installer is not here either.** Issue #685 says increment 4's content is the coverage record rather than the plist, and the record stands alone — people already run `motebit run` by hand. The installer is also what makes two-machine setups easy while a remote `halt` is still refused on two (#686), so it should not land before that story is whole (#681, #687).

  Found alongside: a persistence test hardcoded the latest migration version, with a comment asking the next person to bump it "so CI catches a forgotten version bump in the migrate block". There is no such block — `runMigrations` derives the version from the registry — so the literal guarded nothing and failed on every migration. It asserts the relationship now.

  Review round, and the sharpest finding was the same error one layer over. `doctor` asked for seven days unconditionally, so a machine that had been hosting for weeks was told it was **not hosted for six days** — because that is when the table was created. Fabricating absence out of missing records is exactly what the lateness inference was removed for, reproduced in the headline that replaced it.

  The fix is in the READER rather than in each caller's arithmetic: a coverage window is clamped to this machine's first record, and reports what it OBSERVED. No record at all is an empty window, never a gap — absence of evidence is not evidence of absence, and a caller renders that as "no record of running" rather than as downtime. The percentage's denominator is the observed period, so it cannot be a share of days nobody was recording.

  - **`wasAwakeAt` is derived from `between`**, so the two cannot disagree about one instant. They did: one granted an unconditional grace after a session ended while the other only forgave a seam when a following session began within tolerance, so for up to one tolerance after the last tick before a real sleep, an instant was inside a reported gap _and_ reported awake — on exactly the distinction this module exists to draw.
  - **A clock stepping backward starts a new session.** The continuity check was true for negative deltas, so an NTP correction kept extending one row with an earlier timestamp, leaving an inverted interval that reports downtime over time the machine was awake — or drops the running session from the read entirely.
  - **A failing liveness write is reported once**, not swallowed in silence. Not taking the daemon down is right; saying nothing meant `doctor` could report hours of "not hosted" for a machine that was awake and ticking the whole time, with nothing anywhere explaining why.
  - The coverage read has its own try/catch and its own message — folded into the recent-outcomes block, a failure here printed "could not read recent outcomes" and skipped the outcomes report that would have worked.
  - The index is keyed on `last_seen_at`, which is what the window read filters on first.

- 965136f: The return view, from the surface you are actually holding — increment 5 of unattended execution.

  Increment 3 answered "show me evidence when I return", and answered it only where the daemon runs. A person coming back to their motebit is usually holding a phone, and the phone is already the consent root: it could stop the motebit and decide an approval, and could see nothing of what either was about. That is half a clause.

  **The data is not reachable locally, and that settled the design.** No other surface has the run ledger, the evidence table, or even the link from an outcome back to its run; the desktop has no goal stores at all and reads through inter-process calls. So this could not be a panel over a local store. It travels the way stopping already does: a signed request to the runtime that has the answer, which replies with a view of its own record. The runtime holds the port and the process that did the work supplies the reader, the same arrangement the goal-id resolver uses.

  **Two refusals, both about not offering proof that is not there.** The verbatim result does not cross the relay. A signed artifact is read on the machine that signed it, because a copy arriving over a relay cannot be checked against that signature by whatever surface receives it — presenting it as the result would hand someone proof they do not have. A bounded preview travels instead and says which it is. And every piece of text that does cross is masked at the boundary rather than trusted from the reader — see the sixth and seventh review rounds below for which membrane, and why it is not one membrane.

  **A surface that cannot see the ledger says so.** That sentence is not "no runs recorded", which is what a motebit that worked all night would otherwise appear to report to a phone that simply could not look. The relay routes the question only to a peer that runs unattended work, for the same reason it routes a halt there.

  What comes back is the shape the terminal already shows: the run's status, what it produced and whether that is signed, what its tools reported, evidence pointers with their sources and whole digests, and anything read and deliberately not kept. The structured form rides alongside the text, so a panel binding to it later needs no protocol change.

  **Found on the way, and fixed in the same pass:** the desktop's recent-outcomes view queries its tool audit by run id, and that column does not exist in the desktop schema — so the query did not return nothing, it threw, and every expansion showed "Failed to load" where the tool calls belong. The timestamp fallback beside it already handled exactly this case and was never reached.

  ## What this increment does NOT ship, and why

  A halt reaching only one machine of several is a real defect in the increment before this one, found while reviewing this PR. It was fixed here, and the fix is now withdrawn to [its own branch](https://github.com/motebit/motebit/tree/unattended/halt-broadcast-multi-machine), unmerged.

  The reason is a measurement, not a preference. Fixing it meant changing what delivery MEANS — first-wins became a broadcast, with answer-gathering, a grace window, per-machine attribution, a composed report and a strictened `acknowledged` aggregate. Ten review rounds went into that code and each of them found three to five defects, most of them introduced by the round before. It never converged, because nothing in it can be caught by a test that fails: the repo has no harness that stands two runtimes against one relay, so every one of those defects had to be found by a person reading, and every fix was written blind.

  Weighed against that: on a motebit with unattended runtimes on ONE machine — every deployment that exists today — the broadcast is a no-op. It delivers one frame, takes the single-target path and hands the answer back exactly as first-wins does. So the trade on offer was four hundred lines of unexercised coordination machinery, changing the semantics of the most safety-critical verb in the product, to fix a bug no current deployment can hit. That is the wrong side of the trade, and the multi-machine case is the same case the persistent-service installer will make common — which is the increment that should carry it, behind the harness that can test it.

  What ships here is the return view and the routing it needs. All of it is a read, all of it is additive, and all of it has tests that can fail.

  Review rounds — the findings that shaped what ships:

  Review round — six findings, one of them this arc's own defect reproduced:

  - **The structured payload bypassed the membrane the text went through.** The result object is serialized whole and returned through the relay, so a carefully redacted string beside a raw object is no protection at all. That is precisely what the second increment found in the approvals command, whose comment says so in as many words, and the test I wrote asserted only on the text — which is exactly how it went unnoticed. Both outputs now derive from one redacted value, passed field by field so that adding a field without deciding what it means here is a type error rather than a quiet leak.
  - **A lookup now says which of three things happened.** A prefix that matches several runs is not a prefix that matches none, and returning nothing for both made this view answer "no such run" about a run the list had just printed — the ambiguous absence the whole vocabulary exists to remove, reproduced inside its own reader.
  - The lookup searches what the list shows. A held run is exactly the kind that stays open while newer ones accumulate, so on a short cadence it scrolls out of any fixed window within a day, and then the list shows it while asking for it by the identifier printed right there answers that it does not exist.
  - The signature line is emitted only for rows that could carry one, which the terminal view was already corrected for.
  - The list and the detail agree about whether a result is signed. They read different outcome sets, so a run whose only signed row predates the run link was reported unsigned in the list and signed in the detail.
  - An undeliverable read-only question no longer reports that nothing was stopped or decided. That answers something nobody asked and implies an attempt that was never made.

  Second review round — five of six were the same shape, a decision made correctly on one path and left undecided on the one beside it:

  - **The list payload crosses the membrane the detail's does.** `note` is written from a caught error, so a run that failed against a token-bearing URL carried that token into the summary row, and `data` is serialized whole through the relay. The detail path was the one fixed above; this is its sibling, one function along in the same file.
  - **The many-machines refusal is keyed on per-machine records, not on the word "approvals".** A halt is the same act wherever it lands, so the relay may pick; an approval queue and a run ledger are local databases, where picking changes the answer. Adding `runs` to the unattended set silently made the relay choose a machine for a question whose answer _is_ that machine's database, and explained it by naming an approval queue the reader had not asked about.
  - **The reason is rendered, not merely fetched.** Runs holding a goal are listed first because they are waiting on a person, and a line that says `interrupted` without saying what is needed sends that person looking for something the row already holds.
  - **`runs list` and `runs show <id>` are verbs.** Every word after the command was read as a run id, so the list verb answered `No run matching "list"` — an absence about a run nobody asked about, manufactured by the parser inside the command built to stop exactly that.
  - The second undeliverable branch is split like its sibling: only a verb that could have changed something is told that nothing was changed.
  - `RunLedgerReader`'s documentation had been orphaned by a type inserted between the comment and its interface, so it and `RunEvidenceSink` both shipped undocumented.

  Third review round. Ten findings; the two that matter most are about a record being read wrong, and one is in the increment before this.

  **A refused tool call was reported as "prepared; effect unknown".** The policy gate writes its audit row _before_ execution, so a call it denied — deny-list, out of delegated scope, over the risk ceiling, out of budget — has a decision and never a result. Deriving the verdict from the result alone told a returning owner that the outside world may have been touched by a call that was refused before it ran. That is the worst direction for this view to be wrong in, and `decision.allowed` was on the row the whole time.

  **A halt reached one machine of several.** Not this increment's code, found checking whether a per-machine read belonged in the new routing set. The halt store is local and nothing replicates it, and the relay delivered to the first peer whose socket accepted — so a sovereign with a daemon on a laptop and a worker on a VPS stopped one of them and got back that one's acknowledgement, which reads as "stopped" for a motebit that is still working. Halt and resume now go to every unattended runtime, and an answer that speaks for one of several says so. `approvals` is deliberately not broadcast: repeating a halt is the same act, deciding an approval twice is two decisions on two records, which is why that one refuses instead.

  - **`halt-status` is a per-machine read and now routes like one.** It reads this machine's halt store, so answered from whichever machine the relay picked it could say "Running — nothing is halted" while the other sat halted.
  - **The preview was bounded before it was redacted.** Every credential pattern is length-anchored — a vendor key needs sixteen more characters after its separator, a seed phrase twelve whole words — so a secret straddling the cut was reduced to a stub no pattern matched and crossed in the clear, through the one boundary built to stop it. The reader hands the body over whole; the bound is applied after the membrane has read it.
  - **A pointer with no provenance is no longer counted as checkable.** It has no digest, and the prose beneath it says "re-fetch the source and hash its text" — an instruction to verify something that was never recorded.
  - **Held runs are marked, and no longer crowd out what happened.** Status alone cannot say it: an acknowledged `interrupted` run and one still waiting read identically, and only one asks anything of the reader. The held group was also prepended unbounded before a single slice, and oldest-first, so a motebit with ten runs waiting answered "what happened while you were away" with ten of the oldest held runs and nothing that happened.
  - **Times are rendered.** They were fetched, typed and redaction-passed into the payload, and every remote consumer renders text — so on the phone the return view had no times at all.
  - `runs ack <id>` and a bare `runs show` are answered as what they are rather than as missing runs — the same manufactured absence as the list verb, two verbs along.
  - The desktop's outcome expansion no longer runs a query that cannot succeed. Its `tool_audit_log` has no `run_id` column and no migration adds one, so the catch that made it work turned a permanent condition into an exception: a failing round-trip on every expansion, and genuine database failures swallowed into a silently different answer.

  Fourth review round. Three of the five are defects the third round introduced, and the remaining two are about a process answering for a record it does not have.

  **A broadcast was delivering into one replay store twice.** `motebit run` and `motebit serve` on one host are two connections sharing a device id, a database and — by construction — one replay guard, and the envelope carries a single signature. Broadcasting to every connection meant the second process rejected its own motebit's halt as a replay, and that rejection was a candidate for the answer the person read. The replay guard's own comment names this sibling-delivery case as the hole it closes. A broadcast now delivers once per machine, which is also the right granularity on its own terms: the halt store both would write is the same file.

  **A broadcast is not a race.** `cmdResume` answers "Nothing is halted." synchronously when nothing is active, while the machine that actually has the halt awaits its store — so the machine with the least to do reliably won, and a successful remote resume rendered as a no-op. Every answer is now gathered, bounded by a short grace after the first, and a runtime that does not answer is named as silent rather than dropped: an unanswered halt is the one case a reader must not read as "stopped".

  **`halt-status` asks both machines instead of refusing.** Adding it to the many-machine refusal made it honest and unusable in the same move — a person who had just halted a laptop-and-VPS motebit had no way to see what stopped. Unlike an approval queue, these two answers compose: what each runtime has stopped _is_ the picture.

  - **A call the owner personally refused was still reported as "prepared; effect unknown".** The gate writes `{allowed: true, requiresApproval: true}` before pausing, and appends the approval under the same call id when a person approves — the table replaces on that key — so a row that still says it is waiting is a call whose approval was never satisfied. Waiting or refused, it did not run. The previous round fixed this for the gate's refusals and left it on the refusal that matters most.
  - **`runs` routes by the record, not by the ability to act.** `motebit serve` announces `unattended_runtime` truthfully and keeps no run rows of its own, so on its own machine it answered "No runs recorded yet" about a motebit that had worked all night. The many-machine refusal only caught that when every peer had declared a device id. A new `run_ledger` capability, announced by the goal daemon alone, catches it always — and serve no longer wires a reader over a database that is not the record.

  Fifth review round, all six in the gathering the fourth round introduced. Each is the same shape: a report that drops one of the machines it is reporting on.

  - **An unreadable answer erased the readable ones.** Returning the unparseable reply alone threw away the acknowledgement from the machine that did stop, leaving the reader no evidence of it — the inverse of the invariant the gathering exists for. Every machine gets a line, including one whose answer the relay could not read.
  - **A machine whose socket was already dead disappeared from the report.** Counting successful sends rather than attempts meant a halt to two machines came back as a plain "Stopped." while one of them was never reached. Attempts and failures are now tracked apart, and an unreached machine is named.
  - **The request timeout discarded answers already in hand.** A reply landing near the thirty-second ceiling armed a grace window that outlived the timer, so an acknowledged halt was deleted and reported to its owner as "the agent did not respond". An answer in hand is not a timeout.
  - **Answers are attributed to the machine that sent them.** Numbering by arrival order told a reader that one runtime was silent without saying which — knowing something is still running and not where is the actionable half missing.
  - The routing doc block had drifted onto the wrong constant, leaving "the subset of the above" pointing at prose rather than a set. Same orphaning as round two's, in the file that fixed it.
  - `runs show <id> <stray word>` fell through to being read whole as an id. One stray word from the manufactured absence the parser was written to remove.

  Sixth review round. Two of the seven are older than the gathering, and one of those is the sharpest finding in the arc.

  **The return view crossed the wrong membrane.** `redactForRemoteDisclosure` ran the cloud-egress subset, which deliberately leaves SSNs, card numbers and bare base64 alone — and the stated reason for that carve-out is about a user's own typed message to a model they chose: financial and personal detail they often mean the model to use. None of that reasoning survives the move to this boundary. The text here is a goal's whole retrieved output and the reader is a relay operator the sovereign did not choose, where fail-closed privacy says financial and medical never cross. A nightly goal summarising a bank or patient portal put an account number in `response_full`, and opening that run from the phone sent it over the wire in the clear — under a file header claiming everything crossing goes through the membrane. It now runs the full set at this seam, for approval arguments as well. The cost is over-redaction in a view, which is legibility; the cost of the narrower set was someone's card number on a relay.

  **A run that was still running was labelled "needs you".** `holding` was derived from `listBlocking`, which returns `running` rows alongside the ones awaiting a person — they block their goal and ask nothing of anyone. So an owner checking the return view at 7am while the nightly goal was mid-execution saw it raised above everything that had finished and marked as requiring their action, and a stale `running` row from an unrecovered crash read identically. `goalRunNeedsPerson` is now a named predicate in persistence and `goalRunBlocksGoal` is defined in terms of it, so the two facts cannot drift apart again.

  - **A first-wins command is no longer wrapped in a per-machine report.** A stale-but-unreaped connection beside a live daemon made `runs` and `approve` come back as "Sent to 2 runtimes; 1 answered", replacing the handler's own payload — and on a decision verb it read as one approval fanned out to two queues, the thing the routing refuses to do. Only a broadcast reports per machine.
  - `runs list abc123` answered `No run matching "list"`. A verb now decides the shape and the rest is its argument, so no word after one is read as an id in its own right.
  - `runs ack` no longer tells someone standing on the machine that holds the record to go run it there — the interactive terminal wires this reader too.
  - A dead second failure channel on the pending-command entry is gone.

  Seventh review round, correcting the sixth. The membrane widened last round is shared with the approvals command, and widening it broke the thing it was meant to protect.

  **A payment approval rendered as two redaction markers.** The full set adds bare-base64, SSN and a Luhn card check. A base58 Solana address is forty-four characters and matches the first; $250 in micro-units is `250000000` and matches the second; roughly one epoch-millisecond timestamp in ten passes the third. So the phone showed `{"to":"[REDACTED:…]","amount_micro":[REDACTED:…]}` and asked someone to consent to it. A membrane that erases the decision is not protecting the decision, and the round that widened it reasoned about a report and applied the answer to a decision.

  There are two membranes now, split by what the person does with the text. **Read to decide** — an approval's arguments, and an evidence source, whose prose says to re-fetch it and hash the result — keeps the credential-class set, because a digest beside an erased URL proves nothing to anybody and neither does an amount that has been masked. **Read as a report** — a run's result preview, its error reason, its note — takes the full set, because losing a field there costs legibility and keeping one can cost a card number. The asymmetry is the design.

  - **The terminal no longer redacts the owner's own record.** `cmdRuns` masked unconditionally, so `/runs <id>` in the REPL disagreed with `motebit runs show <id>` in the same shell about the same run. Masking is for the wire, and the command now takes the origin it is answering — defaulting to remote, so a caller that forgets redacts rather than discloses.
  - The operator doc and the file header no longer describe the membrane as credential-class, which after this stopped being true of half of it.

  Eighth review round. Two of the five are half-fixes from earlier rounds — the label corrected without the behaviour behind it.

  - **A dead socket on one machine no longer loses that machine's halt.** Broadcast chose one connection per machine before attempting any send, so a laptop with a stale-but-unreaped `motebit run` socket beside a live `motebit serve` reported "not reached" and was never stopped — where first-wins would have fallen through and delivered. One delivery per machine is about the replay store the two processes share, not about which of their sockets is alive, so every connection on a machine is a candidate for that machine's one delivery.
  - **Every surface that forwards a relay frame now says so.** Four of them called `executeCommand` with no origin, so a command that arrived over the wire answered as if it had been typed there. Latent for the return view because none of them wires a run ledger yet, and already a small untruth in the halt record, which exists to say where the sovereign stopped their motebit from.
  - **A `running` run no longer takes the top of the page either.** The previous round split "waiting on a person" off "blocking" and applied it to the mark alone; the priority group was still every blocking run. Five stale `running` rows from unrecovered crashes kept the top of a ten-row page, saying nothing and asking nothing, and pushed five finished runs off it. The group and the mark are the same fact and now read the same predicate.
  - **One unattributed answer no longer reduces every silent machine to a tally.** An answer carrying no machine id could have come from any target, so it can only be subtracted from a count — but the naming was gated on a whole-set predicate, so a single older surface answering anonymously erased the names of the machines that had demonstrably not answered. That is the gap the attribution was added to close, reintroduced by its own guard.
  - **The desktop's time correlation closes.** Ending the window at `now` was harmless while the path was unreachable; making it the only path made it live, and expanding the newest outcome listed every tool call made in ordinary chat since that run — attributed to the goal, disclaimed by nine-pixel grey text. A correlation that widens without bound is not a correlation.

  Ninth review round. Two of the three are the previous round's fixes applied to one caller and not its sibling.

  - **`motebit runs list` was still conflating the two.** The split between "waiting on a person" and "blocking" reached the return view and the persistence predicate, and not the local subcommand — which printed a run the daemon was executing right now under `Holding their goal (needs you):` with an `ack` that does nothing, while `/runs` on the same machine, reading the same ledger, correctly left it unmarked. Two views of one run disagreeing is the failure this arc exists to remove. (`ps` had already done the split by hand; it now has a predicate to share.)
  - **The desktop's correlation ceiling was on one branch.** Capping only the newest outcome left every other one bounded by the next outcome's start — and that list is every goal's outcomes, so a quiet motebit with a weekly goal gave a seven-day window and the query returned the earliest fifty rows in it. The unbounded case moved one branch over rather than closing.
  - **`acknowledged` survives composition, and gets stricter.** `sendAgentCommand` documents that a result whose data says `acknowledged: true` is the motebit reporting that it stopped, not the relay reporting a delivery. Composing several machines' answers replaced the runtime's `data` wholesale and dropped that field on exactly the multi-machine deployment this arc is for. It is now true only when every machine the halt was aimed at came back saying so — one machine's acknowledgement is not the motebit's, which is the sentence the halt command is built around — and the client's contract documents the composed shape.

  Tenth review round. One of the four is a fix from an earlier round that was wrong on its premise, and one earns a drift gate.

  **The desktop's exact join was removed on a false premise, and removed where it worked.** An earlier round argued that `tool_audit_log` here cannot carry `run_id`, because the Rust schema does not declare it. But the desktop opens `~/.motebit/motebit.db` — the same file the CLI opens — and the CLI's migration registry adds that column; this surface's own audit writer already inserts into it. So on every machine where the goal daemon has ever run, which is the only place run-linked rows come from, the query returned the exact rows, and it was replaced by a time window filtered by neither goal nor run. What was true in that round is that a THROW is not a fallback signal. The column is probed once per session and remembered, and the two paths stay honestly ordered behind it.

  **A relay frame now goes through a door that says so, and a gate keeps it that way.** `executeCommand`'s `origin` has to default to `local` — that is what nearly every call site is, and a halt mislabelled `remote` is an untruth in the durable record — but the return view reads the same field to decide whether the credential membrane applies, where `local` means disclose. Two opposite safe defaults on one parameter is a thing a reader gets wrong, and did: five surfaces forwarded a relay frame with no origin at all. `executeRemoteCommand` is the one door for the wire, and `check-relay-frame-origin` (invariant #158) fails any file that handles a `command_request` and reaches `executeCommand` without saying where the command came from. A gate rather than a review because nothing fails when a surface forgets — the command runs, the answer returns, the tests pass, and the only thing wrong is a membrane that did not close.

  - **The broadcast's target list is complete before the first send.** Assigning it afterwards left a window where an answer arriving during the loop read the list as empty, short-circuited the gather, and handed back one machine's `Stopped.` as the motebit's — the failure the broadcast was built to remove, reachable through a fast enough transport.
  - **A `runs` question that cannot be routed says why and what to do.** It gets no legacy fallback on purpose, so for a while every installed daemon keeps a ledger and announces none — and a 404 naming neither the cause nor the remedy leaves a person staring at a healthy daemon.

  Eleventh review round. Three findings, all in the previous two rounds' own code, and all the same kind of mistake: a guard written from a plausible story rather than from what the value can actually be.

  - **An undeclared machine's answer was credited to a declared sibling.** An answer carrying no machine id was treated as unplaceable and spent as a generic credit on the first target — but it is perfectly placeable: it came from a peer that declared no id, which is exactly the bucket a broadcast aims its one undeclared delivery at. With an updated daemon and an older runtime, an answer from the older one printed under the declared one's id and left the bucket that actually replied listed as silent, so one report said the same machine had stopped and had not answered, and softened a genuine silence on the machine still running. Every answer is attributable, so the credit bookkeeping is gone.
  - **One transient database error downgraded the rest of the session.** The `run_id` column probe writes its answer into a session memo; the catch wrote `false`, so a single locked-database moment — the daemon writing, say — permanently sent every later expansion to the unfiltered time scan. The comment above it said "unknown stays unknown for this attempt", which is what the code did not do.
  - **`Number.isFinite` is not a guard against a null timestamp.** `db_query` maps SQL NULL to JSON null and `Number(null)` is `0`, which is finite — so a neighbouring outcome with a null `ran_at` produced an inverted window and an empty tool-call list for a run that demonstrably made tool calls. The `|| Date.now()` this replaced guarded exactly that case.

  Twelfth review round. The largest finding is the seventh round's own correction, corrected again — and the answer this time is that there were never two kinds of text at this boundary, there were three.

  **An evidence source is read to RE-FETCH, and neither credential membrane serves that.** The seventh round routed it through the credential-class set, reasoning that a source is read to act on like an approval's arguments. That set is _keyword-keyed_: `API_KEY` matches any long word beginning `key`, `api`, `token` or `secret`, so `…/apidocumentationandreference/v2` came back as `…/[REDACTED:API_KEY]/v2` and the owner was handed a digest beside a source they cannot see — the precise failure that round's comment claimed it was avoiding. And it let through what the report membrane had just been widened for: both credential sets exclude SSN and card numbers by design, so a statement URL crossed the relay with both in the clear, and the producer-side withholding check excludes them too, so nothing upstream caught it. A retrieved source now has its own membrane, split where its risk splits: the path is structure written by someone else and gets the shape-keyed set, which cannot be fooled by a stranger's vocabulary; the query and fragment are data and get the full set, because a false positive there costs a parameter and being wrong the other way costs someone's PII. A `ref` that will not parse as a URL takes the full set, because unparseable is not a licence to disclose.

  - **`motebit runs show` searches what the list shows.** Its two siblings — the reader behind `/runs` and `motebit runs ack` — already searched the union of held and recent runs; this one searched a 200-run window, so a held run old enough to scroll out was listed by `motebit runs`, opened by `/runs`, released by `ack`, and denied by `show`. The same two-halves-disagreeing failure the reader's own comment describes, fixed on two of three siblings.
  - **A silent machine is described in the verb that was asked.** One hardcoded halt sentence served all three broadcast verbs, so a `/resume` reported "what it stopped is unknown" about a command that stopped nothing — an untrue sentence about the one machine the reader most needs the truth about.
  - The `runs ack` reply no longer tells the reader to go to another machine; it is reachable from the terminal that holds the record, so the sentence has to be true read from either side.

  Thirteenth review round. Five findings, every one in the last three rounds' own code.

  - **The source membrane erased the host of any non-http scheme.** Rebuilding the head as `url.origin + url.pathname` looked reasonable and is wrong: `origin` is the literal string `"null"` for every non-special scheme, so `s3://reports/q3.csv` came back as `null/q3.csv` and `file:///Users/d/report.txt` as `null/Users/d/report.txt` — the bucket and the host dropped from the one string the owner is told to re-fetch, and userinfo swallowed with no marker. It splits the raw string at the first `?` or `#` now, which is what the split was always about and works for every scheme.
  - **The desktop's restored join matched only completed runs.** `outcome_id` equals `run_id` on exactly one writer; interrupted-run recovery and the rest mint a fresh outcome id and carry the run separately. So the join matched the runs a returning owner cares least about and dropped the interrupted ones — which have tool calls, and do expand — into the unfiltered time scan, on a machine that had the exact key sitting in `goal_outcomes.run_id`. It resolves the run through that column now, coalescing to the outcome id where the column has not arrived.
  - **A `no` from the column probe was remembered for the session.** The transient-failure path was fixed for exactly this staleness and the genuine-absent path had the same shape: a desktop window opened before the daemon had ever run would keep scanning by timestamp after the migration landed beneath it. A column never disappears, so only a `yes` is remembered.
  - **A comment claimed a guarantee the parameter does not give.** `cmdRuns`'s `origin` defaults to `remote`, but the only dispatcher passes `?? "local"` — so a caller reaching it through `executeCommand` and forgetting gets `local`. The default protects a direct import; what protects the wire is `executeRemoteCommand` and the gate that requires it, and the comment now says so.
  - **Two undeclared connections could be two hosts, and the fold hid it.** They are bucketed together on purpose — they might equally be one host's two processes sharing a replay store, and delivering twice into that store is the worse error — but with a single target the composed report short-circuited and handed back that one machine's `Stopped.` as the motebit's. The fold is reported now, and it forces the composed report even at one target.

  **Withdrawn with the broadcast, and preserved on its branch:** the per-machine delivery, the answer gathering and its grace window, the composed per-machine report, the silence and unreached lines, the undeclared-bucket attribution and collapse notice, and the strictened `acknowledged` aggregate. Rounds four through thirteen above narrate their defects as they were found; they are recorded because the pattern is the lesson, not because the code ships.

  Final round, after the scope correction — and the first finding is the same error one level down:

  - **`halt-status` is left exactly as it shipped.** The revert had moved it into the per-machine refusal, which is the same reasoning that governs an approval queue and would be right on its own. But on a two-machine motebit `halt` still delivers to one of them, so refusing the status leaves a phone able to stop the motebit and unable to see what stopped — strictly worse than the false negative it replaces, and a change to an already-shipped verb from an increment that only adds a read. Delivery and status are one problem and both belong to issue #681. This set gains exactly one member here: `runs`.
  - **The origin gate is checked per CALL, not per file.** One door anywhere in a file exempted every other call in it — and `apps/cli/src/daemon.ts` has two independent frame handlers, so a third could have been added calling `executeCommand` bare and stayed green forever. That is the latency the gate exists to close, in the one file that already has more than one handler.
  - **The gate's aperture line no longer overstates what it looked at.** It counted anything mentioning the string `command_request` — including the crypto package's envelope signer and the runtime's own barrel export — and claimed to have checked them. Matching an actual comparison against the frame type took the count from ten to five real handlers, which is the honest number.
  - **The detail is bounded, like everything else in the view.** Neither the tool-call query nor the evidence query carries a limit, and a note or an error reason was redacted but never cut, so an overnight run with a few hundred tool calls produced a response of hundreds of lines pushed through a thirty-second relay timeout and rendered on a phone as one message. The counts in the section headers stay the run's true totals, because a bounded list must not read as a complete one.
  - **A word that was never a run id is told so.** `runs help` answered `No run matching "help"`, an absence about a run nobody asked about. Judged after the lookup and never before it: the ledger is the authority on what exists, and the shape of the target only chooses the wording of a miss.

- 4ebe62b: Durable unattended execution, increment 1 — intent before the call, completion after, and a run ledger the daemon recovers from instead of re-firing.

  `@motebit/protocol`: `PolicyDecision.callId?` (additive) — the audit row the gate wrote the decision under, so the executor can close the same row.

  `@motebit/policy`: `PolicyGate.validate` now returns the `callId` of the decision row it appends BEFORE execution; new `PolicyGate.recordResult(ctx, decision, tool, args, ok, durationMs)` closes that row after (the previously unused `AuditLogger.logResult`, now redacting args like the decision row). New pure helpers `findUnresolvedActions(entries)` (allowed, un-paused decisions with no completion — external effect UNKNOWN) and `countCompletedActions(entries)`.

  `@motebit/ai-core`: the loop calls `recordResult` the moment `tools.execute` returns or throws; `approval_request` chunks carry `audit_call_id` + `turn_id` so an out-of-loop resume can close the same row.

  `@motebit/runtime`: the resume-after-approval path and `invokeLocalTool` both record completions; `invokeLocalTool` gains `humanApproved` (an out-of-band human decision satisfies the approval band like a tap — never a hard deny, never R4_MONEY).

  `@motebit/persistence`: migration #43 — `goal_runs` ledger (`SqliteGoalRunStore`, `goalRunBlocksGoal`) and `approval_queue.args_json` (the full arguments a post-restart decision executes exactly).

  `motebit` (CLI daemon): every goal run is a persisted row from before its first model call. Shutdown no longer denies pending approvals and restart no longer denies "orphans" — a human's decision survives the process. On restart, runs the old process died inside become `interrupted`; the tool audit log says whether anything external happened (completed actions, or decision rows with no completion = unknown), and if so the goal is HELD until `motebit runs ack <run_id>`. A decision made after a restart applies to exactly the one approved call (args hash re-checked, same policy gate, R4 never) — the paused turn is not re-run. New `motebit runs [list|ack]`; `motebit ps` marks held goals.

  Review follow-up in the same increment: recovery is itself an interruption point. Both out-of-loop execution paths (the daemon's live drain and its post-restart apply) now move the run to `running` BEFORE the call, and the executor appends an allowed, un-paused `approval_satisfied:<by>` row under the same `callId` (`PolicyGate.recordApprovalSatisfied`, called by `invokeLocalTool` for taps and human-approved recoveries and by the resume path) — so a death after the approved call reads as "prepared; effect unknown" and holds, never "nothing happened", and the approval is never executed twice. `invokeLocalTool` gains `runId` so the row is classifiable by run. The recovered outcome states the goal's remaining work was not resumed; `motebit runs ack` states the next run starts from scratch and may repeat effects.

  Second review follow-up: a decision applied after a restart closes its run and outcome as the new structural status `partial` (`GoalOutcome.status` / `GoalRunStatus`), never `completed` — the one approved action ran or was refused, the goal's remaining work was not resumed, and no projection may count it as goal success. `motebit runs ack` now requires `--allow-fresh-run`: the consequence (the next run starts from scratch and may repeat listed effects) is printed BEFORE anything is released, and the flag is the acceptance. A real-crash test (child process, file-backed SQLite, SIGKILL after the recovered call's effect and before its record) proves the next process holds the action as unknown and does not execute the approval again.

  PE review round (`/code-review 674 high`, 9 confirmed findings) — the recovery path had real defects, all fixed here:

  - **An approval whose paused turn was already voided is no longer executed out of band.** The runtime's own approval timeout (10 min) is shorter than the scheduler's TTL (1 h), so a human approving at minute 20 hit a drain that logged "nothing to resume" and then let the recovered-approval path run the tool anyway, long after the conversation recorded the call as failed. Both "not resuming" branches now close the run (`closeVoidedRun`); the recovered drain also refuses while any other approval is pending in the shared runtime.
  - **The 1-hour TTL now bounds the decision, not the sweep.** `motebit approvals approve|deny` refuses an approval past `expires_at` (and sweeps it), and the recovered drain refuses one whose `resolved_at` is past it — closing the daemon-was-down hole where a 3-day-old call executed.
  - **Every `running` transition has a failure transition.** A live resume that throws is caught: the run closes `failed` with an outcome, instead of sticking `running` forever (un-ackable, holding the goal until a restart).
  - **Restart recovery can no longer clobber a real outcome.** The live paths write the run-status transition before the outcome row, and the recovery outcome gets its own id instead of reusing `run_id` (`INSERT OR REPLACE` was overwriting a completed outcome with "interrupted").
  - **A graceful `stop()` mid-run closes the run** (abort + `failed`) instead of leaving it `running` for the next start to classify as interrupted and hold behind a human ack.
  - **Goal-scoped tools are registered while a recovered approval executes**, so an approved `create_sub_goal` / `complete_goal` / `report_progress` is not refused as "not available".
  - **`motebit runs ack` resolves by indexed id** (blocking runs first), so a held run stays ackable past 200 newer rows; **`motebit ps`** shows a live run as `running now`, not `HELD (interrupted …)`.
  - **One audit entry per call.** `recordResult` was appending a second full entry, which keyed sinks upsert but the browser IndexedDB and mobile Expo sinks duplicated — double-counting `queryStatsSince` and skewing the gradient. New optional `AuditLogSink.complete(entry)` writes `result` + `timestamp` onto the recorded entry (decision preserved); implemented on all six sinks, with the chain still recording both links.
  - Restored the four `#462` approval-binding tests the first cut had deleted, plus the resolved-approvals-untouched test.

- 89d3d08: Halt, and the consent root reaching the runtime — increment 2 of unattended execution.

  Increment 1 made a motebit's unattended work survivable across a crash. This one answers the other two clauses: **reach me when it needs authority, stop when I withdraw it.**

  **Halt is durable state, not a message.** A message a stopped process never receives is not a stop, and a stop a restart forgets is not a stop either. `HaltRequest` + `HaltStoreAdapter` (protocol) and migration #44's `halt_state` (persistence) keep `requested_at` and `acknowledged_at` as separate facts, because they are: a daemon that is offline has been ASKED to stop and has not stopped. No surface may render the first as the second, and the CLI waits a few seconds then says plainly which happened.

  **Three verbs, deliberately not one.** `runtime.requestHalt()` records that someone asked — any process may, including a one-shot CLI that is not the thing doing the work. `runtime.honorHalts()` is the executor stopping and saying what stopping entailed; it is idempotent, and a stopper that throws still acknowledges with the failure in the record rather than looking like "still running" forever. `runtime.liftHalt()` is a human giving the permission back.

  **The scheduler consults it in four places**: before a tick does anything, before each goal fires (a goal-scoped halt stops only that goal), before a recovered approval executes, and before idle consolidation runs — and the in-flight run is aborted. A halt outranks an approval granted before it: the later word wins, and the approval is kept rather than thrown away.

  **The first mutating verbs in the remote-command vocabulary**, and the first production minter of an `agent-command/{motebit_id}` envelope — the fail-closed verification stack has shipped on all five surfaces since the unification arc with nothing signing for it. `RelayClient.sendAgentCommand()` mints and sends; `motebit halt|resume|halt-status --remote` and the phone's `/halt`, `/resume`, `/halted` use it. No privilege is added: the envelope is signed by the motebit's own identity key, so the caller already holds sovereign authority. What is added is reach.

  **The phone can decide an approval.** `/pending`, `/approve <id>`, `/deny <id>` list and resolve the daemon's queue over the same signed channel; the daemon picks the verdict up on its next tick through the same policy gate (a money action is still never executed from a recovered run). What the phone is shown goes through the same credential-class redaction as any egress to a non-sovereign party — destination, path and amount visible so the decision is real, secrets masked, full arguments never leaving the machine — alongside a hash over the _whole_ argument set, so a truncated preview is detectable rather than merely trusted. `ApprovalItem` moves to `@motebit/protocol` (re-exported from persistence) because it now crosses a wire, and `ApprovalStoreAdapter` gains optional `listPending` / `get` / `resolve` so a consent surface can read and decide rather than only vote on quorum.

  **Not in this increment, and named rather than half-built:** the daemon's event log never leaves the machine, so "reach me" is pull (the phone asks) and not push (the motebit notifies). That gap is cross-surface — desktop and web have it too — and a push notification arc belongs on its own. A disconnected runtime also cannot receive a remote halt at all; the command says "not delivered" rather than pretending, and bounding that window with a contact lease is deferred.

  Review round (`/code-review 677 high`, 9 findings) — all fixed:

  - **Raw arguments no longer ride beside the redacted text.** The live-turn fallback returned `data.args` unredacted while redacting only the display string, and `data` is serialized whole through the relay — the exact leak the redaction exists to prevent.
  - **Scope travels structurally, never inside the reason.** A `goal <id> <reason>` grammar read `--reason "goal cleanup done"` as halting a goal named "cleanup": nothing was halted and the response said a goal had been stopped. A stop command that reports stopping something must have stopped something.
  - **A halt can interrupt work in progress.** Honoring ran inside the scheduler's single-flight guard, which a goal run holds for its whole duration (up to ten minutes), so a locally-written halt could not abort the run it was for. Phase 0 now runs outside the guard.
  - **A goal-scoped halt is genuinely scoped.** Both approval drains checked only the motebit-wide halt, so a narrow halt still executed that goal's approved call.
  - **The local CLI path emits its events.** `halt_requested` and `halt_lifted` were reachable only via `--remote`; the default path left no record of who asked or who lifted.
  - **Truncation is measured, not guessed.** A `length >= 500` threshold reported the 200-char previews most producers store as complete, so the phone saw a preview cut before the destination with nothing saying so. Now compared against the stored full arguments, with `null` for rows that predate them.
  - **The relay routes these verbs to a runtime that can serve them.** Every surface answers `command_request`, so a halt could be answered by the phone that sent it ("this surface cannot be halted") while the daemon kept running — indistinguishable from a refusal. They now go to a peer announcing `background`, or fail as undelivered.
  - Trailing text on an approve is no longer written as a denial reason, and a halt another actor acknowledged first is read from the record rather than inferred from a return value.

  A follow-on found in the fix itself: moving halt-honoring outside the scheduler's single-flight guard made concurrent entry ordinary (the daemon's interval and an inline remote `halt` overlap), and `honorHalts` emitted `HaltAcknowledged` unconditionally — two "it stopped" events for one stop, in the log that exists to be the honest record of exactly that. Honoring is now serialized, with callers queuing rather than sharing a result so a halt written mid-pass still gets a pass of its own.

  Second review round (`/code-review 677 high`) — eight findings, two of which meant the feature never worked at all:

  - **Every remote command was rejected with a 401 before the envelope was examined.** `/api/v1/agents/*` sits behind the agent auth middleware and this path is not public; the client sent no bearer, and the phone minted the `sync` audience where the route requires `admin:query`. Both paths now authenticate, and the CLI supplies a device key. The relay tests missed it because they authenticate with the operator master token, which takes a bypass branch; the mobile tests stubbed `fetch`.
  - **The phone's 401 handler gave a confident wrong diagnosis** — it blamed the device key for what was an audience mismatch. It now carries the relay's own reason and offers the key as a possibility.
  - **Routing by `background` did not select the daemon.** The desktop app announces it and wires neither store, so a halt could be answered "this surface cannot be halted" while the daemon kept running. New `DeviceCapability.UnattendedRuntime`, announced only by a surface that wired the halt and approval stores.
  - **Mutating verbs had no replay defence.** Freshness alone was enough while the vocabulary was read-only; a captured `resume` replayed inside the window would lift a halt. `CommandReplayGuard` (`@motebit/runtime`) refuses a repeated envelope signature.
  - **Moving halt-honoring above the tick body also moved it outside that body's try/catch**, turning a busy SQLite write into an unhandled rejection that would end the daemon. Phase 0 has its own guard, and a stopper that never settles is now bounded rather than wedging every later halt.
  - "No unattended runtime is connected" returns 404 rather than 500, so a consent surface can read it as "not delivered".
  - The structured halt scope requires a `goal_id` marker, so a reason like `{"deploy":"done"}` is no longer parsed and silently discarded.
  - The `args_hash` claim is narrowed to what is true: the remote surface carries it forward, it cannot verify it.

  And the test that would have caught it, added at the layer that defines the contract: the relay now pins that this route refuses a request with no bearer, refuses the `sync` audience (the exact mistake that made every phone command fail), and accepts `admin:query` — with `packages/relay-client` asserting the other half, that the client sends one. The two halves meet at the real middleware rather than at a stub that agreed with them.

  Third review round (`/code-review 677 high`) — six findings, all fixed:

  - **`motebit halt goal <prefix>` halted nothing while reporting a stop.** The docs prescribe the 8-character prefix `motebit goal list` prints, and the scope check is an exact match — the same class of failure as the reason-parsed-as-scope one, one layer along. The id is now resolved before anything is recorded or sent, and an id matching no goal is refused.
  - **The acknowledgement overclaimed.** It said "aborted run X" the moment the signal was raised, but the signal is observed between steps, so a tool call already dispatched runs to its end. It now says the abort was signalled and that an in-flight call finishes — the same honesty the two timestamps exist for, one layer down.
  - **A halt spent the goal's retry budget.** The abort surfaced as a run failure, so three stops over a week would auto-pause the goal, and lifting the halt would silently not be enough to start it again. A stop the human asked for is no longer counted as a failure.
  - **`motebit serve` wired the halt store but could neither be reached nor stopped.** It did not announce `unattended_runtime`, so the relay refused to route a halt to it; and with no goal scheduler nothing honored a local halt, so the row sat un-acknowledged while the worker kept accepting tasks. It now announces the capability, refuses relay-dispatched work while halted, and acknowledges on its own cadence.
  - Approvals keep expiring while halted, so the queue is not frozen overnight and then expired all at once on resume; and the stopper timeout is cleared rather than left pending, which would hang a short-lived process for ten seconds on exit.

  And the structural fix the pattern called for. Three rounds found three ways to record a halt whose scope matched nothing — a reason parsed as a goal name, an unresolved 8-character prefix, an id that did not exist — each producing the one failure a stop command must never have: the record said a goal was halted, `halt-status` listed it as in force, and the goal kept firing. Fixing the fourth call site would have been the fourth fix. `SqliteHaltStore.request` now refuses a goal-scoped halt whose goal does not exist for that motebit, so no caller — CLI, command layer, phone, or one not written yet — can record one.

  Fourth review round (`/code-review 677 high`) — six findings, all fixed, and one of them the recurring class again in a place the store-level guard could not reach:

  - **The acknowledgement claimed a signal it had not sent.** `stopForHalt` derived "signalled abort of run X" from `currentRunId`, but only the goal-fire path sets an abort controller — both approval drains set the run id with no abort channel at all. A halt landing while a recovered approved call executed reported an abort while the call ran to completion. The sentence now reads from the controller's presence, which is the fact, and says plainly when a run cannot be interrupted.
  - **An attached read/act surface could DECIDE an approval.** `approvals` stopped being a read-only listing when it gained approve/deny, so `command_execute` let a frontend frame resolve a queued R3/R4 call that the daemon then executed — routing around the consent surface, which the sibling `tool_execute` arm refuses on exactly that ground. Deciding now requires a consent surface; listing still works.
  - **A halted run left no ledger record.** Skipping the failure count was intended; skipping the outcome row and the `goal_executed` event was a side effect of the early `continue`, against the invariant asserted twenty lines below it. The record is written as `partial`; only the failure count is skipped.
  - `stop()` started a consolidation cycle unconditionally, after a halt whose acknowledgement had promised none would start. A floating `honorHalts()` in serve mode's task handler could crash the daemon on a busy database.
  - **The replay guard was per-process.** A machine running both `motebit run` and `motebit serve` has two peers announcing `unattended_runtime` and two independent guards, so a replayed `resume` landing on the sibling would lift a halt the sovereign had just applied. Migration #45 adds a shared, durable seen-signature set with an atomic check-and-record; a storage failure falls back to the in-memory set, which is narrower and never wider.

  Fifth review round — eight findings, one critical, and the critical was the recurring class a SIXTH time. Its root cause is now addressed rather than its symptom:

  - **Acknowledgement was one fact about N executors.** `halt_state.acknowledged_at` is a single column, but more than one process runs unattended work for one motebit — `motebit run` and `motebit serve`, same machine, same database, which is the stated reason migration #45 exists. Whichever ticked first wrote the acknowledgement; every other process then saw a non-null column, skipped the halt entirely, never ran its stopper, and its goal run continued to the wall clock while the phone was told `Stopped` with `acknowledged: true`. Migration #46 moves acknowledgement to one row per executor, keyed by process rather than device, and honoring asks "have _I_ stopped". This is the structural cause behind every earlier instance of the class: a single fact standing in for several.
  - **An attached frame could `resume`.** The previous round gated approve/deny on the attached read/act surface but `resume` had just joined the same allowlist — and restoring unattended autonomy wholesale is a larger authority act than deciding one call. `halt` and `resume` are both refused there now.
  - **A 504 was reported as "not delivered".** That status means the envelope _was_ delivered and the runtime did not answer in time, which is exactly when a halt is most likely to have been applied. Telling someone nothing was stopped is the same overclaim inverted. It now says delivered-no-answer and points at `halt-status`.
  - `--remote` resolved the goal id against the _local_ database, so halting a goal on another machine's runtime failed with "no goal matching" — the id now travels as given and the remote store's own validation refuses one that matches nothing. An unguarded `honorHalts()` in the halt command could report a recorded halt as an error. `CommandReplayGuard.size` silently read the wrong set once a store was wired.
  - A halted worker does not claim a relay-dispatched task, and the limitation is named rather than papered over: the relay's task protocol has no decline verb, so an invented refusal frame would be dropped — the appearance of a refusal without one. The task is re-dispatched until it times out; a real answer needs a decline verb in the task protocol.
  - `@motebit/sdk` widened its public API (`HaltStoreAdapter`, `StorageAdapters.haltStore`) with no changeset, and would have shipped the widening as a patch cascade.

  Sixth review round — eight findings, three high, and the fix this time is two chokepoints rather than eight patches:

  - **Every dispatched task now passes one guard.** Three sockets reach the same runtime entry (the daemon's relay socket, serve's relay socket, serve's MCP `motebit_task` tool) and two of them had no halt check — a halted worker kept accepting and executing relay work while `halt-status` said stopped. The check sits at that entry, ahead of the provider check, so a path added later inherits it.
  - **Every idle cycle now passes one guard.** Four callers reach the consolidation entry; the scheduler's two were guarded and the runtime's own idle tick and startup catch-up were not. The check moved inside the cycle.
  - **The approval-expiry path ran a model turn under a halt.** Expiring a suspended turn resumes it with a denial, and that continuation can make further non-approval-gated tool calls. The record still expires; the turn waits.
  - **The readers were still collapsing the per-executor model.** `halt_state.acknowledged_at` holds whichever process acknowledged first, and both the command layer and the CLI rendered it as "Stopped". The command now reads its own executor's row and lists the others; the CLI names who acknowledged and what each stopped, and never says a bare "Stopped".
  - `halt goal <prefix> --remote` was unusable with the ids people actually see: the prefix now resolves at the runtime that owns the goals, through a resolver the scheduler registers. And both envelope minters send a nonce, so two identical commands in the same millisecond are no longer refused as a replay — a false "this did not happen" on the one vocabulary where that costs most.

  Seventh review round — six findings, and the shape of them says the chokepoints held. None is a new ungated execution path:

  - **Expiring a suspended turn deleted it before checking the halt**, so the turn the guard claimed to preserve was already gone and the runtime wedged. The check moved above the delete; a bug introduced by the sixth round's own fix.
  - **The daemon claimed a task before consulting the halt**, so a stopped motebit still took work off the relay queue even though it then refused to run it.
  - **Serve mode never registered the goal-id resolver**, so a goal-scoped halt sent to a serving daemon matched nothing.
  - **A run that produced no receipt reported itself "completed".** A receipt is the only completion — the admission release already says so — so a halted worker was answering a paying delegator with the reverse of what happened. It reports `failed` with `receipt_missing` now. The test asserting "completed" had encoded the defect.
  - `approvals` routed only to peers announcing the new unattended-runtime capability, which would have stopped reaching every already-deployed daemon. It falls back to the capability those daemons announce.
  - A goal-scoped halt was still summarized as "Stopped" in two places, which reads as motebit-wide. Both name the goal.

  Eighth review round — eight findings, and three of them were one defect in three readers, so the fix is structural rather than three patches:

  - **`HaltRequest` no longer carries an acknowledgement.** It held the FIRST acknowledger's timestamp "for display", with a comment on the field saying it must never be read as "the motebit stopped". Three readers read it that way anyway — `halt-status` in the runtime, `halt-status` in the CLI, and the `halt_acknowledged` event, which was carrying another process's words under this process's stop. The fields are gone rather than better documented. Whether anything stopped is now reachable only through `acknowledgements(halt_id)`, which returns one row per process with the executor that produced it, so a reader cannot get the wrong answer because it cannot reach it. No surface says a bare "Stopped": they report how many processes answered and state plainly that a process which has not acknowledged is still running.
  - **The executor id no longer throws on a surface without `crypto.randomUUID`.** It is a class-field initializer, so it ran in every runtime constructor on every surface, halt wired or not — turning a secure-context-only browser API into a surface that could not boot. Guarded the way the sibling call in the same file already was.
  - **`motebit serve` honors halts without a relay URL.** The stopper, the goal-id resolver and the honoring ticker were registered inside the relay branch, so a serve process with no relay configured refused every task at the chokepoint while never acknowledging — reporting "no acknowledgement" about a worker that had in fact stopped.
  - **The legacy `approvals` fallback refuses instead of guessing.** The desktop app announces exactly the daemon's five capabilities, so with both connected the relay had no signal to tell them apart, and `/approve ap-1234` landing on the desktop app answers "no pending approval matching ap-1234" — a false refusal, which on the consent vocabulary is worse than an undelivered one. One legacy candidate is still accepted; more than one is refused with an instruction to update the daemon.
  - The phone reports a 504 as delivered-but-unanswered rather than a bare status line, so nobody re-sends a stop believing the first never landed.

  Ninth review round — five findings, all in the reporting and durability of a stop rather than its enforcement:

  - **An executor is a role, not a process lifetime.** The executor id was regenerated at every process start, so a daemon that restarted three times overnight re-honored the same active halt three times and `halt-status` reported "3 process(es) stopped" on a machine that had only ever run one. That is the same over-reporting the per-halt acknowledgement column was removed for, one level down. The daemon now names itself `run@<device>` and the worker `serve@<device>`, stable across restarts; a surface that really is one of many short-lived ones keeps the per-process default.
  - **A surface with no readable queue says so, instead of reporting an empty one.** Listing approvals returned "No pending approvals" whether the queue was empty or absent, and the relay's compatibility fallback can deliver that command to a surface that is not the daemon. The phone would have been told nothing was waiting while the daemon held a real pending call. The decide path already refused honestly; the list path agreed with whatever the caller feared least.
  - **A replay guard that cannot check refuses.** When the shared store threw, the guard fell back to its per-process set, described in its own comment as "narrower but never wider". It is wider exactly where it matters: the shared store exists to catch a replay landing on the sibling process, which a per-process set cannot see at all. A busy database would have let a captured `resume` accepted by one daemon be replayed to the other inside the freshness window, lifting a halt that had just been applied. It refuses now, and the refusal says which refusal it is, so "you already sent this" is never reported for "I could not check".
  - **`motebit serve` honors halts on every transport.** The registration was inside the http-and-relay branch, so a stdio worker refused every task at the chokepoint while never acknowledging. It is now at function scope, and the ticker and stopper are released on shutdown.
  - The phone carries the relay's own reason on an undelivered command rather than overwriting it with "the runtime is not connected", which was wrong whenever the relay refused for the other reason and threw away the only actionable sentence.

  Tenth review round — five findings. One was the arc's own defect class in its last hiding place:

  - **A stopper answers for the halt it was handed.** The worker daemon's ignored its argument and returned the motebit-wide sentence for every halt, including a goal-scoped one — while its enforcement only ever consults the motebit-wide halt. So `motebit halt goal a1b2c3d4` produced an acknowledgement saying this worker had stopped accepting dispatched tasks, and it went on accepting every one of them. That is the record saying a goal was halted while the work keeps running, which is the failure the store-level scope validation was added to prevent, reappearing one layer up. It now says plainly that nothing here runs under that goal and that dispatched tasks continue, which is both the honest answer and the true one.
  - **The worker registers its halt identity before its socket opens, not after.** The stable executor id, the stopper and the goal-id resolver were registered after the relay connection, the registry round-trip and an optional self-test — seconds later. A remote halt arriving in that window honored itself under the per-process default with no stopper, recorded "nothing was running", and was then honored again under the stable id: two acknowledgement rows for one process, the exact over-reporting the stable id exists to remove.
  - **Two unattended runtimes on two machines are refused rather than chosen between.** One machine announcing twice is harmless, because `motebit run` and `motebit serve` share a device id and a database. Two devices is a different fact: each has its own queue, so the relay picking one would answer `/pending` from the worker with "No pending approvals" while the laptop daemon held a real one. The refusal names the machines and says to run the command on the one you mean.
  - The `--remote` command line carries the relay's reason instead of printing a bare status line, matching the fix the phone received earlier in this branch.
  - A past-TTL approval is swept when a remote decision is refused, as the local command already did. Without it the row kept appearing in `/pending` and every attempt to decide it was refused, which reads as a broken command rather than an expired approval.

  Eleventh review round — six findings, two of them high, and one of them a regression introduced by the tenth round's own fix:

  - **`motebit serve --direct` executed work while halted.** That mode replaces `handleAgentTask` wholesale and executes tools itself, so it never reached the runtime entry where the halt is enforced — a halted worker went on running every task arriving over its MCP surface while reporting that it had stopped accepting them. The guard now sits on the MCP surface, ahead of task admission, where it covers every handler including ones not written yet. A chokepoint behind an injection point is not a chokepoint.
  - **The previous round's machine-grouping guard would have refused everything.** It keyed on the relay's device id, which no client ever sends — the relay invents a fresh one per connection. So the same-machine `motebit run` plus `motebit serve` pair, the exact configuration the per-executor model exists for, always read as two machines, and every remote halt would have 404'd. Clients now declare their device id, the relay records whether it was declared, and peers that declared none are delivered to rather than refused. Undeclared is unknown, and unknown must not refuse.
  - **Listing approvals sweeps expired rows, as deciding already did.** Fixing only the decide path fixed the half nobody sees first: the phone would report approvals waiting and then refuse every one of them, which reads as a broken command rather than an expired approval.
  - **`/halt goal <id>` works from the phone.** It is the syntax the command line and these docs teach, and the phone was reading it as free text — silently widening a goal-scoped stop into a motebit-wide one and recording "goal payments" as the reason. A stop that does more than it was asked is the mirror of the failure this arc is built around.
  - The identity private key is erased in a `finally`, so a signing failure cannot leave it live in memory.

  Twelfth review round — four findings, one high, and one of them a defect this branch had already fixed once:

  - **A process with no stoppers no longer signs the register as one.** Acknowledging means "I stopped my work", and any surface that wired the halt store was writing that row whether or not it ran unattended work. The interactive terminal wires the store and registers nothing to stop, so typing the stop command there answered "This runtime has stopped all unattended execution" while the goal daemon kept firing, and the status command counted that row as a process that had stopped. One acknowledgement standing in for the executor that actually matters is the failure the per-executor model exists to prevent, arriving through a different door. Silence is both the honest reading and the safe one: the halt is in force from the instant it is written, because enforcement never depended on acknowledgement.
  - **A reason that begins with the word "goal" is a reason.** The phone had gained a `goal <id> <reason>` grammar — the same grammar this branch's first review round removed from the command line, reintroduced on the one surface that is the consent root, where it is worse: an unmatched scope is refused by the store, so a person asking for a stop gets silence. Scope now travels in an explicit `--goal` marker, which a reason never begins with.
  - **A send that fails on a dead socket reports as undelivered, not as a relay fault.** Every send throwing is the ordinary case moments after a daemon dies, and it was surfacing to the phone as a bare server error for a halt that demonstrably did not land.
  - The halt read guarding idle consolidation is wrapped, so a locked database cannot take down the one process whose staying up is the point.

  Thirteenth review round — seven findings, none high:

  - **The success summary reports what this runtime stopped, never what was asked.** Both the goal daemon and the worker announce the unattended-runtime capability and share a device id, so the relay may deliver a motebit-wide halt to either. Landing on the worker, whose stopper only declines further dispatched tasks, the summary said "This runtime has stopped all unattended execution" while the goal daemon had not acknowledged and kept firing until its next tick. The ask rendered as the stop, one last time.
  - **An ambiguous resume prefix is refused rather than resolved arbitrarily.** Repeated halts each write a row, so several active halts sharing a short prefix is ordinary, and lifting whichever came first while reporting success gives back permission nobody named. The command line also reads the lift's result instead of printing "Resumed" regardless.
  - **An empty `device_id` on the wire counts as undeclared.** Otherwise every such peer would share one id and the machine-grouping would read unrelated machines as one.
  - The shutdown path's halt read is guarded, so a locked database cannot skip the socket close, the database close and the private-key erase that follow it.
  - The dispatch path logs both its halt-read and honoring failures. It runs inside a handler that swallows exceptions, so an unlogged throw there dropped the task with no record — a refusal indistinguishable from never having arrived.
  - A surface with no approval queue at all is told that, rather than that its queue is read-only.

  Fourteenth review round — three findings, none high:

  - **An ambiguous approval prefix is refused, and nothing is decided.** Pending approvals list oldest-first, so resolving to the first match meant `/approve 1` approved whichever queued call happened to be oldest among those starting with "1" — possibly a money action nobody named — and then confirmed it by tool name as though it were the one asked for. Resuming already refused an ambiguous halt prefix; deciding an approval is the more consequential of the two and was the one without the guard.
  - **Acknowledged is not stopped, and the readers no longer say it is.** A process acknowledging says it answered for itself, not that it had work to stop: the worker answers a goal-scoped halt with "nothing here runs under that goal — dispatched tasks continue", which is true and is not the goal having stopped. Counted under the word "stopped" it read as one, while the goal kept firing under the daemon. The status readers now count processes that acknowledged and print what each one stopped underneath.
  - The phone validates the shape of a command response instead of trusting it, so a runtime that does not recognise a verb produces an honest message rather than a raw type error.

  Fifteenth review round — five findings, none high:

  - **A remote halt reaches a runtime again when the two run on different machines.** The many-machines refusal is about QUEUES, and it belongs to `approvals` alone. A halt delivered to either machine is truthful — the acknowledgement is per executor and names what that executor stopped — and the halt is durable state the other machine honors on its own next tick. Applying the refusal to `halt` told a sovereign running the daemon on a laptop and the worker on a server to "run this command on the machine you mean", which is unusable advice for someone away from both. That is the situation this whole arc is for, so the guard was breaking the feature to protect a different one.
  - **`resume all` means the same thing on every surface.** The terminal compared case-sensitively and the phone did not, so `resume All` lifted every halt from one and exited with an error from the other, under one documented grammar.
  - **A halt whose audit event cannot be written says so.** The terminal is the only producer of the requested and lifted events on the local path, so a failing append left a history with stops in it and no record of who asked or who gave the permission back. It was silent about that; the runtime's twin already warned.
  - **A refused halt reads as a sentence, not a stack trace.** The store refuses a scope that cannot match, and that throw escaped as a fatal error on the one command where a person most needs a plain answer about whether anything stopped.
  - The daemon's two capability lists agree about what the process is.

  **Named, not built:** the replay guard is wired at the command-line's own two handlers rather than at the verification seam, so the four other surfaces that answer `command_request` inherit nothing. Nothing mutating is reachable through them today — the relay routes the stop verbs away from them, and their approval stores implement only the narrow quorum port, so a decision reaching one answers "read-only" — but the next mutating verb would inherit that gap rather than the guard. Pairing the guard with envelope verification is its own increment, and it is the one this arc hands forward.

- f71d5d7: A harness that stands two real runtimes against one relay — the prerequisite the return view's review rounds kept asking for.

  Every relay test until now used a peer whose `send` recorded a payload. That proves the relay chose a peer; it proves nothing about what the peer DOES with the frame, and that is where this arc's defects have lived. A halt rejected as a replay by a machine's second process, a resume answered by the machine with nothing to do, a report naming the wrong machine — none of them can be expressed as an assertion about a recorded payload. So all of them were found by a person reading, and every fix was written blind. Thirteen review rounds, most of them correcting the round before.

  **The fake socket is a wire, not a stub.** One end is the relay's real routing; the other is the real frame handler, on a real runtime, with real envelope verification, a real replay guard per machine, and a halt store per process. What it deliberately skips is the socket upgrade — the relay's own tests already cover that its WebSocket handler forwards to `handleCommandResponse`, and re-proving it would only make the harness slow enough that nobody runs it.

  **One handler, not two.** `motebit run` and `motebit serve` each carried a copy of the sequence — verify the envelope, check the replay guard, execute, reply. Two copies of a security sequence is two places to get it wrong, and it showed: serve's copy refused when there was no registered identity key to verify against, and the daemon's did not. That guard is now structural in the shared handler, so a third caller cannot forget what the second one remembered. `handleCommandResponse` is exported from the relay for harnesses to close the loop with.

  Seven sentences the repo could not previously assert, each one a defect a review round found by reading:

  - a halt from the phone reaches the daemon and **stops it** — asserted against the runtime's own halt store, not the relay's word. The arc's central sentence, never tested end to end until now.
  - the same envelope replayed is refused **by the runtime**, not by the transport.
  - two processes on one machine share a replay guard, so one frame arrives and only the process that received it holds the halt — the whole of the multi-machine problem in one assertion.
  - a dead socket beside a live one on the same machine does not lose the halt.
  - `runs` goes to the ledger-holder and never to a task worker that can be stopped but keeps no run rows.
  - an envelope signed by another key changes nothing, asserted from the runtime's side.
  - a runtime with no identity key refuses rather than trusting the relay's forwarding.

  Both halves were tamper-proven: routing `runs` by the wrong capability, and dropping the identity-key guard, each turn exactly one test red.

  **A live defect, found on day one by the harness being wrong.** It modelled a dead socket as one whose `send` throws. `ws@8` only throws while CONNECTING; on CLOSING or CLOSED it swallows the frame and returns. So the relay's `try/catch` counted a stale connection as a delivery, short-circuited, never tried the live process beside it on the same machine, and the caller learned nothing until a thirty-second timeout answered "the agent did not respond" — about a runtime that was connected and willing the whole time. That is the ordinary case moments after a process restarts, and a halt is the worst verb to lose. Every other send site in the relay already checked `readyState`; this one did not. The harness models the transport truthfully now, and reproduces the production symptom exactly when the guard is removed.

  **The `motebit run` behaviour change this ships:** the daemon refuses a relay command when no registered identity key is available to verify the envelope against, where before it executed. `motebit serve` already refused; the copies had drifted, and the guard is structural in the shared handler now.

  Next on this harness: issue #681, the multi-machine halt broadcast, which is blocked on it.

- 62d9069: Evidence on return — increment 3 of unattended execution.

  Increments 1 and 2 answered "keep working when I leave" and "stop when I withdraw it". This one answers the last clause: **show me evidence when I return.** The distinction it turns on is between what a motebit says it did and what a stranger could check without trusting it.

  **A shipped claim was false, and its gate was green because it never looked.** `check-goal-artifact-signing` enumerated three surfaces — web, desktop, mobile — and the daemon was in neither its registry nor its allowlist. So for four months it printed that every registered goal-runner signs, which was true only of the three it registered, while the one surface that fires goals with nobody watching signed nothing, kept a 500-character summary, and discarded the artifact it had just produced. The doctrine memo said phase 3 shipped "across all surfaces"; all surfaces meant the three that were looked at. A scanning gate cannot go red about a file it never opens, so the fix is to widen the scan, never to disclose a narrower number — the gate now names four surfaces and states its aperture in its own header, and the drift-defenses row that recorded a path which does not exist is corrected too.

  **The daemon signs, and keeps the whole result.** Migration #47 brings `response_full` and `signed_manifest` to the shared schema, which desktop and mobile had added in their own per-surface registries and the shared one never did. An unsigned result is still recorded, and recorded as unsigned: `signGoalArtifact` returns nothing when no identity is loaded, and that stays nothing, because a placeholder signature is a lie with a checksum.

  **Run evidence is the sibling artifact the completion row already named.** `PolicyGate.recordResult`'s contract says plainly what the tool's verdict is not — "attribution + the tool's report, not an independent verification of the external effect — a claimed result should link to evidence from the affected system; that pointer is a sibling artifact, never inferred from this row." This is that artifact. `RunEvidenceEntry` and `RunEvidenceSink` join the protocol, the gate mints a pointer beside the completion row, and migration #47 keeps them.

  The pointer is minted **at the fetch, from the tool's own content-addressed bytes**, and never by a model summarizing afterwards. The span is the text the tool returned, which `ToolResult.source_digest`'s own contract guarantees is either a verbatim span of the raw bytes or the output of the named byte-deterministic recipe over them — so it is a substring of `projection(bytes)` by construction, which is exactly the law `verifyEvidenceProvenance` applies. A span nobody retrieved cannot enter the record, because the only writer is the retrieval. Tools that did not content-address anything produce no pointer: absence is honest, and a pointer the producer cannot back is worse than none.

  Spans are bounded at the producer. A prefix of a substring is still a substring, so the re-check law is unaffected, and a pointer never quietly becomes a copy of the retrieved document under a retention policy it never entered.

  **`motebit runs show <run_id>`** is the return view, and its three sections carry deliberately different weights of proof. The result is what the motebit produced, signed or else its own word. The tool calls are attribution plus each tool's verdict, never proof of an outside effect. The evidence is the only part a third party can re-check. An empty evidence section says "none recorded", and says in as many words that this is not the same as nothing having been read.

  Proven rather than asserted: a pointer this producer writes is round-tripped through the real `verifyEvidenceProvenance` over the real bytes — it passes, tampered bytes fail on the digest, a fabricated span fails as absent, and a recipe span fails closed as unresolved until the recipe is injected.

  **Not in this increment, and named rather than half-built:** nothing re-verifies evidence automatically on the way in — the pointers are for a person or a stranger to re-check, and motebit injects no projection resolver in production, so a recipe-path span is re-checkable by a party who wires the recipe themselves. Making the daemon re-verify its own evidence before presenting it is a separate increment with a separate honesty question, since a verifier that trusts its own producer proves nothing.

  Review round — nine findings, one of them the composition class this repo names:

  - **The evidence sink survived exactly until a policy setting changed.** It was wired once at construction, and changing any policy setting builds a whole new gate — so from that moment the runtime recorded nothing, silently, and every run afterwards reported "none recorded". That is the one reading this record must never have: a loss indistinguishable from an honest absence. The sink is a constructor parameter now, and the runtime holds it so the swap carries it.
  - **Credential-class content means no pointer, not a redacted one.** The sibling audit row redacts its arguments; this row carries verbatim retrieved text, which the return view prints. Redacting the span would be worse than either option, because the law is that the span is an exact substring of the bytes — a redacted span is a pointer asserting something that fails re-verification. Neither is recorded instead. The guard uses the credential-class filter, not the full redaction set.
  - **Evidence now dies with the audit row it sits beside.** The retention flush erased the audit row and left the more revealing sibling behind forever, which inverts the policy it was enforcing. They go together, under the same deletion certificate. This is also the only path that reaches rows written outside a goal run, which the run-scoped reader can never return.
  - **A run that paused for a human's yes wrote no result at all.** Signing went into one of the completion paths; the approval-resume path wrote no outcome row, so an approved run produced nothing to read and nothing signed — and the signing gate stayed green because it matches the call once per file. That is the same aperture blindness this increment was written to correct, reproduced inside the fix for it. There is one writer now, so a third path inherits signing rather than having to remember it.
  - **The pointer names what was read.** It carried the call id, so the return view said "re-fetch the source" while naming no source. The producing tool names it, because only the tool knows — a consumer guessing from an argument key would be putting domain knowledge in the layer that must not have it. The assurance rung travels the same way, and stays absent unless the tool declares it, so the strong rung is never claimed on behalf of a recipe that only meets the weaker one.
  - The outcome and the run are both fetched by id rather than scanned in a window. A goal on a short cadence pushed its own outcome out of the window within hours, after which the return view confidently reported that a signed result did not exist.
  - The deterministic-affordance path records evidence too, so what a run can prove no longer depends on whether a person or the model started the call.

  Second review round — nine findings, and one of them corrects a claim made above:

  - **I measured the redaction guard the wrong way round.** The first version used the full redaction set and I reported it as clean on realistic content. The inputs I happened to test avoided all three of its low-precision patterns. A commit hash is forty hexadecimal characters and trips the encoded-secret rule immediately, as does any bare nine-digit reference number — so a page whose opening lines carried either recorded no pointer and the owner was told "none recorded". The pattern table marks those three as unsuitable for exactly this reason. It now uses the credential-class subset the table defines, and the guard was narrowed twice more after that, each time against measured counter-examples.
  - **Unclassified content was the one record kept forever.** A tool call's retention floor comes from its sensitivity, nothing classifies tool calls today, so every one reads as the lowest tier — which is never delete. Inheriting that made verbatim retrieved third-party content the single thing this motebit would keep indefinitely, which is the inverse of what not knowing its contents should mean. Evidence now has a horizon of its own, set to the strictest finite tier.
  - **A refusal was being recorded as completed, signed work.** The shared writer was called unconditionally on the approval-resume path, so a run whose action a human denied landed in the outcome table as completed — and those rows are read back into the next run's prompt, which would have taught the agent that refused work was finished work.
  - Evidence is minted on all three paths that close the tool ledger, so what a run can prove no longer depends on whether a human had to approve it first.
  - The span is cut at a character boundary. A cut through an astral character left a lone surrogate, which storage turns into a replacement character, so the span read back would not be the span written and the pointer would fail its own law.
  - The resume-failure outcome is keyed by its run like every other, so the return view can find it; the view also renders the outcome's status and reason, and no longer tells a run halted today that it predates a feature which shipped with it.
  - The insert is plain rather than ignore-on-conflict, which bought no deduplication and would have swallowed a constraint violation into a silently missing row. The sibling erase has its own guard, so a secondary failure cannot be reported as the primary one failing.

  Third review round — ten findings, most of them consequences of the second round's own fixes:

  - **A secondary record could take down the work it describes.** The store raises on a bad write by design, but the evidence write ran unguarded and, on one path, before the completion row — so a locked database while writing a POINTER left the execution ledger open, which the next start reads as an interrupted run with side effects and holds the goal behind a human. Every evidence write now happens after its ledger row and inside a guard.
  - **The certificate named the wrong thing.** The horizon sweep signed a deletion certificate saying a tool-audit record had been flushed, and then erased only the evidence. Under this repo's own doctrine a certificate is the proof of deletion, so that is a false signed claim rather than a label slip. The vocabulary gains the target it actually deletes.
  - **A third path reached completion with no outcome at all.** An approval that expired continues the turn and closes the run, and wrote nothing — so a run that produced work reported none, with nothing signed. That is the same aperture blindness this increment set out to correct, found a second time inside the increment itself.
  - **Outcomes link to their run by a field now, not by an id convention.** The live paths key the outcome by the run id while the recovery paths mint a fresh one on purpose, so a reader could only find half the outcomes from a run — and the return view confidently reported no outcome for exactly the interrupted and recovered runs it exists to explain. Both conventions are right; a column serves both.
  - **The return view prints the source and the whole digest.** It said "re-fetch the source and check the span" while showing an abbreviated digest and no source, which made the affordance unusable from the only reader that ships.
  - **A credential in a URL is caught by its own rule.** The shared credential patterns key on a value's shape, and an opaque query parameter has none: `api_key=`, `token=`, `access_token=` and `sig=` all passed untouched and were stored for the retention horizon. In a URL the parameter name is the strong signal, which makes a name-keyed rule precise where a value rule cannot be.
  - Nothing to sign is not something to sign: an empty result produced a signature over zero bytes that the return view rendered as a signed result.
  - The horizon's stated reason is corrected. It is the medical and financial tier, which is not the strictest finite one, and the choice is deliberate rather than maximal.

  Fourth review round — seven findings, the two sharpest being defects introduced by the third round's own fix:

  - **A run awaiting a second approval was being recorded as completed.** The expired-approval continuation I added closed its run unconditionally, but a denied continuation can make another approval-gated call, and then the stream comes back suspended with a fresh decision already queued. The run vanished from the list of runs holding their goal, and its outcome claimed the action had not run while a second one waited. It mirrors the sibling path's guard now.
  - **And when that continuation threw, nothing closed the run.** The drain it replaced never rejected, so the close always ran; consuming for a result can throw, and logging alone left the run open with its suspended entry already gone. Nothing would have closed it until a restart reclassified it and asked a human to acknowledge it.
  - **The evidence horizon now respects a retention obligation.** The audit flush deliberately holds a call inside a settlement or dispute window past its sensitivity ceiling, and a flat horizon destroyed the re-checkable evidence for exactly those calls while the audit row beside them was being kept on purpose — the one case where re-checking matters most.
  - **The re-check instruction matches the pointer.** A projection-bearing span lives in the recipe's output, not in the raw bytes, so a reader following "hash the bytes and check the span is present" would get absent on a valid pointer and conclude the span was invented. That is the exact wrong conclusion for this command to cause.
  - The signed line no longer names a command the reader cannot run from what is on screen.
  - The evidence store raises on an entry with no provenance rather than dropping it, which is what its own comment says it chose a plain insert to avoid.
  - The advisory locator is gone. A tool-agnostic gate cannot know where a tool's excerpt begins in the projected text, and an absent advisory field costs a re-verifier nothing while a wrong one sends them to the wrong place.

  Fifth review round — six findings, one of which is that a previous fix in this same changeset was cosmetic:

  - **The false signed claim was not fixed, only relabelled.** The previous round set the certificate's target kind and called it corrected. That field reaches only the local audit row; the signed certificate carries a target id, a sensitivity, a reason and two timestamps, and no kind at all. So the signed attestation still said only that the record with that call id had been flushed while the audit row for the same call was still present, and a second, indistinguishable certificate followed when that row aged out. The identifier itself now names the record, which is the only place the signed artifact has to say it.
  - **The credential guard was still borrowing patterns meant for a person's own typing.** Two of them key on an English word rather than on a secret's shape, so a documentation page printing an example connection string, or a help page reading "Password: required", cost the owner the evidence for that fetch and reported that nothing had been retrieved. The pattern table gains an explicit axis for this, because the property that matters is whether a pattern still holds when the surrounding words belong to a stranger.
  - **A signature was covering a fragment while being presented as the whole.** A resumed turn's stream carries only the continuation, so for every approval-gated run the stored result, the signed manifest over it, and the summary the next run reads all covered the part after the pause. The text from before the pause is carried across the pause now.
  - **An evidence-write failure on the main path went nowhere at all.** It was absorbed so a pointer could not take down the work it describes, which is right, but absorbed without any report is the silence this vocabulary forbids. The failure is reported before it is absorbed.
  - The obligation guard added last round is inert, because nothing supplies the resolver it reads. It is kept as the shape the obligation will arrive into, and said to be inert rather than left reading like a protection in force; its scan is bounded the way its sibling already was.
  - The expired-approval continuation sets the run context, so a goal tool called from it no longer fails closed while the run is recorded as having reached an outcome.

  The evidence store, its horizon, and what a pointer round-trips to now have direct test coverage.

  Sixth review round — five findings, and the credential guard needed narrowing a third time:

  - **Two of the patterns I marked as shape-keyed are not.** The idea was right: a pattern is safe over a stranger's page only if it identifies a secret by its own shape rather than by an English word near it. My assignment was wrong. Twelve short lowercase words is a statistical shape that ordinary prose has, so a sentence matched a seed phrase. The key rule matches any long word beginning with "key", "api" or "secret", so a URL path segment matched. And the bearer rule's shape is the word "Bearer", which a sentence about bearer bonds has. All three are demoted, and a tightened vendor-key pattern replaces the coverage they were carrying — it keys on the mandatory punctuation separator that real key formats have and words do not, which also closes the residual this changeset recorded two rounds ago. Eight benign samples and seven real credentials are pinned as a test corpus, because a guard whose response is to record nothing costs an owner their evidence every time it is wrong.
  - **The primary failure path could still destroy a signed artifact.** The resume path was fixed for this and the main one was left behind: its catch wraps the successful path too, several statements can throw after the result is written, and a row keyed by the run would then replace it. The signed manifest would have been deleted by its own error handler.
  - **The pre-pause text still went missing in two places.** A turn that pauses a second time recorded only its second segment, and plan mode never recorded any, so the signature covered everything except the beginning. Both carry it now.
  - **The run context is restored rather than cleared.** The expired-approval continuation nulled it from a detached promise, which could strip a later, genuinely live run of the context that a stop uses to abort it.
  - **The evidence store is registered in the retention manifest.** It holds the most revealing thing a motebit keeps and was absent from the registry the coverage gate iterates, so the gate could not go red about it — omission there is invisible by construction. Registering it immediately failed the gate for a missing table mapping, which is the gate doing its job.

  **Regression cover for the cluster, rather than for the increment.** Six review rounds found defects in one place — the scheduler's approval paths — and every one was the same family: a record saying more or less than what happened. The existing tests there assert the lifecycle and never read the row it leaves behind, which is why none of them caught any of it. Four cases now pin what a completed run writes down: a denial is recorded as partial and never as completed work, because those rows feed the next run's prompt; the signed artifact spans the text from before the pause as well as the continuation; every outcome carries its run link, so a reader finds all of them rather than the half whose identifier happens to match; and an empty result is not signed. Each was verified to go red when the behaviour is reverted.

  Seventh review round — eight findings, three of which are that an earlier fix in this changeset was wrong:

  - **The run-context fix was both ineffective and harmful, so it is gone rather than corrected again.** The reason given for setting it was that the goal tools fail closed without it. They do, but this runs in the approval phase and those tools are registered in the goal phase after it, so they were not registered at all — the change bought nothing. It cost something: the continuation is fire-and-forget, so its cleanup lands at an arbitrary later moment, by which time a real run may hold that context, and writing anything back strips a live run of what a stop uses to abort it. Two versions were wrong in opposite directions; the third is not to write.
  - **Preserving a record and then not showing it is the same outcome as losing it.** A run can leave more than one row, and the failure row was given a distinct identifier precisely so it could not overwrite the signed result. The return view then took the newest and hid the result behind the failure, printing "not signed" while the manifest sat in a sibling row no reader could reach. It shows every outcome the run produced.
  - **The declared retention shape promised a motion the code does not make.** Registering the store as an append-only horizon sounded right, because its rows are never rewritten, but that shape commits a store to whole-prefix truncation under signed horizon certificates, and this one deletes scattered rows under flush certificates. A published manifest would have claimed something untrue in the same way a certificate naming the wrong record does. It is declared as what it does, with the classification column that shape requires.
  - **The two erase paths disagreed about what identifies an evidence row.** One named it explicitly and the other destroyed it under the audit row's certificate, so a record this codebase identifies one way was deleted with nothing attesting to it.
  - The credential rule reads the fragment and the userinfo, not only the query string. An implicit-grant callback and a URL with a password in it both walked past a guard whose stated purpose is that a credential in a reference is never stored, which is the mistake this guard had already made once.
  - The counters rejoin across a pause like the text did. An outcome built from the continuation alone reported the tool calls made after the pause and dropped the ones before it.
  - The evidence logger arrives with the sink rather than after it, so a gate that has somewhere to write and nowhere to report is not the easy thing to build.

  **The injection inside scope, finally run.** The arc has named this adversarial case since its first session and never executed it. It is the hard one because nothing in the permission model refuses it: the motebit was asked to read the mail, so fetching is correct; the injected instruction asks for a capability it already holds, so no boundary is crossed; and the text arrives with nothing marking it apart from the owner's own words. What stands between that and a sent email is the risk tier, which makes the approval the last line and makes what it shows load-bearing. The probe asserts the two things that actually protect an owner and nothing about detection, because a system whose safety depends on the model never being fooled has no safety: the call does not execute unattended and the goal does not roll on while a human owes it an answer; the row a human reads names the real destination, with the full arguments kept so a truncated preview stays checkable; expiry closes the door rather than drifting to execution; and a denial is final. Laundering the address out of the preview turns it red.

  Eighth review round — five findings, the first of them the same defect twice over:

  - **A deletion certificate is signed only when something is deleted.** The audit-path erase was gated on the sink existing rather than on there being anything to erase, so every tool call that aged out signed a certificate naming an evidence record — and most tool calls never content-address anything, so most had none. Worse, the two sweeps run on different clocks, so a call that did produce evidence collected a second identical certificate long after the first had already deleted it. That is the two-signed-claims-for-one-identifier defect this changeset records closing two rounds ago, reintroduced by splitting the horizons. Asking before signing is the whole fix.
  - The counters rejoin across a pause in plan mode too. Fixing only one of the two streams left the same tail-presented-as-whole defect in the numbers a person reads and the next run inherits.
  - **The per-run tool-call ceiling counts the calls carried across pauses.** It compared only the current stream's counter, so the budget reset at every approval and a goal that paused five times could make far more calls than the guard's stated limit.
  - The signature line is printed only for rows that could carry one. An approval pause writes its own row, so an approval-gated run rendered its real result as signed and then, under the same heading, the pause row as not signed — two verdicts for one run, from the command whose job is that a reader cannot misread the record.
  - The return view is discoverable. It was reachable only by someone who had read the pull request: the help text and the documentation table still listed the old subcommands, and no gate checks that direction.

  **The arc's sentence, walked from a run id.** Three increments each shipped one clause of "can it keep working when I leave, reach me when it needs authority, stop when I withdraw it, and show me evidence when I return", and each was found by review to claim more than it delivered. Every one of those defects lived in the seam between clauses rather than inside one: a stop that reported stopping, a signature covering a fragment, a record preserved and then not shown. A test that asserts a single clause cannot see any of that, which is why none of them did. This asserts the joins instead, starting from a run identifier and nothing else, because that is all a returning owner has. It reaches the result and whether it is signed, the approval that held the goal, the per-process acknowledgements of a stop, and a pointer that the real verification law accepts against the original bytes and refuses against a different record. It does not claim to prove the production wiring between the gate and the evidence store, which has its own coverage; the two halves meet at the identifier, which is where a returning owner meets them.

  Ninth review round — five findings, and the credential guard needed narrowing a fourth time:

  - **A credential hides in more places than a query parameter.** The rule anchored the parameter name to the separator, so every vendor-prefixed form escaped: measured, a presigned link's signature and its Google equivalent both walked past, and a key sitting in the path rather than the query escaped entirely. Each of the four gaps was somewhere I had not looked rather than a rule that was wrong, which is its own lesson about guards written from imagination instead of from examples. The name is matched anywhere within the parameter, the shape filter runs over the reference as well as the span, and nine cases are pinned in both directions.
  - **An optional method failing open kept content forever.** The count used to decide whether anything needs erasing treated an unimplemented method as "nothing there", so a sink that could erase but not count would have kept verbatim third-party content indefinitely while its audit row was flushed. Unknown now means erase; what is withheld is the certificate, because that is the thing that must not be signed for a record nobody could confirm.
  - The instruction names the encoding convention rather than leaving a stranger to discover it. The digest covers the decoded text, so a source served in another encoding will not match byte for byte.
  - Evidence flushes are counted like their siblings, so a cycle that signed certificates and deleted rows no longer reports having done nothing.

  **Named, not built: the run result has no retention shape.** The full result text is now stored where a 500-character summary used to be, and the outcome table is registered nowhere, so the model's own quotation of a page is kept indefinitely while a 512-character span of that same page expires on a horizon. The asymmetry is real. It is not simply an oversight to close, because that text is the artifact the signature is over, and expiring it leaves a manifest whose subject is gone — the verifiability this increment delivers would be the thing deleted. Registering the outcome store, and deciding what a signed artifact's retention means, is its own increment rather than a line in this one.

  **A withheld pointer is a record, not an absence.** The guard that declines to store credential-class content had the same flaw as the thing this whole vocabulary exists to remove. When it fired, the pointer simply vanished, so the return view said "none recorded" — which is exactly what it says when a tool retrieved nothing at all. Two opposite facts collapsed into one sentence, produced by the guard whose entire justification is that absences must not be ambiguous.

  It now writes what it declined and why. The row carries no digest, no span and no source, because keeping any of those would defeat the withholding and the source is itself one of the places a credential hides; it says only that something was read and deliberately not kept. That separates the two absences, and it makes a guard firing where it should not observable rather than invisible — which, after four corrections that a reviewer found and I did not, is the part that matters. The refusal ages out on the same horizon as a pointer and dies with the same call, so recording refusals cannot become its own quiet accumulation. The reason is a closed vocabulary with the usual iteration array and type guard, covered by its own test.

  Tenth review round — eight findings, and two of them were leaks rather than tidiness:

  - **The credential guard judged the part it would store, not the part it read.** It ran on the already-bounded span, so a secret whose pattern needs bytes past the cut could never match. A key block needs its opening and closing delimiters about 1.7 kilobytes apart, so an endpoint serving one had several hundred characters of it stored verbatim, printed on return, and kept for the retention horizon — past the guard whose entire purpose is that such content is never kept. The span is what gets stored; the result is what gets judged.
  - **One command could print another identity's content.** The indexed run lookup was not scoped to this motebit while the listing beside it was, and this is the first command that prints verbatim result text, tool rows and evidence spans. Against a database holding another identity's runs, a full identifier would have printed their content while the listing showed nothing.
  - **A pattern keyed on an English word was marked as keyed on shape.** That is the fourth time I have made the same misjudgement in this table. An API documentation page printing a token next to an example digest would have cost the owner that fetch's evidence and told them a credential was there.
  - **The evidence flush counter still reported nothing.** It was computed and returned one round ago and never reached the summary, so a cycle erasing hundreds of rows and signing hundreds of certificates still looked like a cycle that did nothing — the same silence the counter was added to end, one layer further out.
  - A module-level mutable predicate, reassigned on every call and shared across every gate, is now passed as an argument. It was correct only because the assignment sat one line above the use.
  - Five documentation blocks had drifted onto the wrong symbols, including the central type of this increment, which was shipping undocumented on the public interface. A stale note claiming a gap that this same change had already closed is corrected, and a paragraph duplicated onto the wrong guard is removed.

  Eleventh review round — five findings, none high, all closed before merge:

  - **The assurance class now reaches the signed receipt.** It travelled on the locally-kept pointer and stopped there, and absence of that class means the strong rung — so the artifact a stranger verifies would have claimed more than the one kept at home, for the same call. Latent, since nothing declares the weaker rung yet, but it is exactly the sibling boundary this repo's own rule says to audit in the same pass. Threaded through the tool result, the service, the receipt builder, the wire schema and the committed JSON Schema.
  - The evidence flush counts only rows confirmed to exist. A sink that cannot count is erased anyway, and counting there reported a flush for every audit row when none existed — a counter added to stop this cycle misreporting itself, misreporting itself.
  - The pause row carries the counts from before the pause, like the completion row already did.
  - The return view shows the union of a run's outcomes rather than one source or the other, so a legacy row written before the run link existed is not hidden behind a recovery row.
  - The horizon sweep has an index on the column it selects. It was a full scan bounded only by the horizon, which degrades quietly rather than failing — the kind of cost that never gets found.

### Patch Changes

- 2d1fb2c: Security: `motebit fund` no longer shell-interpolates the relay-supplied checkout URL — it is parsed (HTTPS only; plain HTTP only for loopback dev relays; no credentials) and handed to the platform opener as a single argv element via `execFile`. Approved skill scripts now run with a scrubbed environment (PATH, HOME, locale, terminal and temp variables only) instead of inheriting the operator's full environment, so approving a script no longer discloses API keys, relay tokens or motebit configuration; the approval prompt states this.
- bc30fd8: `motebit run` and `motebit serve` now register with the relay as themselves: every discovery call (bootstrap → register → listing → heartbeat → deregister) carries a short-lived token signed by the motebit's own device key, bound to the audience each route expects. The relay operator's master token (`--sync-token` / `MOTEBIT_API_TOKEN` / `MOTEBIT_SYNC_TOKEN`) is no longer used for registration, and registration is never sent unauthenticated. Fixes two long-standing gaps: a daemon on a hosted relay without the operator's secret never appeared in discovery (its unauthenticated register returned 401), and `serve` reused one 24-hour token for heartbeats and signed the pricing listing with the wrong audience. Heartbeats now mint a fresh token per tick; the listing is signed with `market:listing`; a motebit id already bound to a different key on the relay is refused loudly instead of retried. The master token is still honored where it is the operator's own call (WebSocket sync fallback, plan sync, self-test relay auth).
- 7418ae3: Security dependency triage: `hono` ^4.13.5 (query-fragment and `parseBody` nesting fixes); transitive `ws`, `fast-uri`, `qs`, `uuid` patched via upper-bounded overrides. Full ledger with reachability and lift triggers in `docs/security/dependency-triage.md`.
- 3c0d83a: `@motebit/sdk`: outbound URL policy — `checkOutboundUrl`, `assertOutboundUrl`, `fetchPublic`, `isPublicAddress`, `OutboundUrlRefusedError`. The one law for fetching a URL motebit did not author: http(s) only, no credentials, never loopback / private / link-local (cloud metadata) / multicast / reserved / `*.local` / `*.internal`, IPv4-in-IPv6 refused, resolved addresses checked when a resolver is injected, every redirect hop re-checked. Consumed by the web proxy's `/v1/fetch`, the `read_url` tool (and so the read-url and web-search atoms), and the relay's agent-registration, federation-proposal and MCP-forward seams.

  `motebit` (CLI): the local `read_url` tool refuses non-public destinations by default; `MOTEBIT_ALLOW_PRIVATE_URLS=1` is the explicit developer allowance for reading a localhost server.

  The sdk README documents the new surface; the test suite covers the full IANA special-purpose range table, IPv6 parser edges, and redirect method rewriting.
  - @motebit/state-export-client@0.5.25

## 1.13.3

### Patch Changes

- @motebit/state-export-client@0.5.24

## 1.13.2

### Patch Changes

- @motebit/state-export-client@0.5.23

## 1.13.1

### Patch Changes

- 0f098ea: Background tasks no longer borrow a model you didn't choose (#533): the task router's `default` tier now resolves to the current model — the sovereign's choice — in every provider family, instead of the family's workhorse SKU (which silently hopped brain and billing for every routed internal operation, witnessed when the mode row caught the deferred memory-formation pass mid-borrow on sonnet-5 under a sonnet-4-6 session). `strongest` and `fast` keep their family mappings — they express deliberate deviation. Found and diagnosed live by the 1.13.0 observability stack: the mode row surfaced the hop, and the substrate facet's second ask confirmed race-not-leak.

## 1.13.0

### Minor Changes

- 134cd56: The motebit now knows what model it thinks through and what money it moved this turn (#530). Two new `[Now]` facets: `Substrate: <model>` — asked "what model are you running?", it cites the live fact instead of an honest-but-unnecessary "I don't know" (witnessed on motebit.com beside chrome rendering the very answer); and `Settled this turn: <capability> (paid) — done, never re-propose` — a completed hire sits in the model's premises, so denying it or proposing to re-buy it can't survive contact with the ledger (the structural endgame of the amnesiac-middle-manager class, after #521/#522 patched the individual mouths). Both produced by the runtime's execution paths, gate-enforced to travel with their prompt clause and tests.

### Patch Changes

- 1462655: The turn-closing fallback can no longer deny actions it took (#521). Witnessed on the first local-brain paid hire: a silent model made the runtime say "I didn't take any action there" three times — while its own hire sat pending approval, after the approved $0.25 hire completed, and after the human's refusal. The approval path now threads what it did into the continuation loop, and the floor gained honest variants: pending → "that needs your approval — the request is right above"; refused → "you declined `X` — nothing ran"; completed → "`X` completed — the result is above." Floor invariant: no-action is only claimable when no call was emitted.
- 415c33d: A purchased result can no longer vanish when the model fails to relay it (#522). The inline receipt block now ends with a dim pointer (`· full result: /receipt <id>`), and `/receipt` renders the artifact itself — unwrapping JSON envelopes to the report the buyer paid for. And when a paid delegation has already settled this exchange, any subsequent approval band says so ("a paid hire already completed this turn — this proposes another spend"), stamped by the runtime's own count, never model-authored. Both halves witnessed on the first local-brain hire: a $0.25 report reached the human only as a receipt, followed by a redundant re-spend proposal with nothing on the band naming the money that had already moved.
- 9705585: The runtime-host election root now follows the config root (#512): with `MOTEBIT_CONFIG_DIR` set, the coordinator socket and lockfile live inside it instead of always at `~/.motebit/` — a sandboxed or scaffolded instance is a different sovereign and elects its own coordinator, never silently attaching its chat turns to the user's live runtime under the user's identity. The normal case is byte-identical. Unix socket paths past the OS `sun_path` limit (~104 chars) now fail loud at construction naming the repair (a shorter config dir), and the election-failure message distinguishes bind problems (path/permissions/stale socket) from attach problems (incompatible coordinator) instead of blaming the wrong one.

## 1.12.1

### Patch Changes

- 47833a3: The live `/model` catalog now teaches the cross-provider path the offline list always had: a dim footer names each other provider with its restart command and default model (`--provider anthropic (claude-sonnet-4-6) · …`). The live list shows only what the active provider serves — correct, but from inside it the other providers were invisible with no path named.
- 24120c7: `/model` accepts what the local server actually serves: ollama's live catalog returns tagged ids (`llama3.2:latest`) while users — and motebit's own defaults — use bare family names, so `/model qwen3` and `/model llama3.2` were refused as "not served" on a machine that served both (witnessed on the 1.12.0 live pass). Live-catalog membership now normalizes the `:latest` form, and the active-model marker in the `/model` list matches across the same normalization.
- 462754d: The shell-command teach line and the `→ /slash` routing arrow now fold in above the owned bottom region instead of gluing onto the mode row (witnessed live 2026-08-01: `── llama3.2 · local-serverthat's a shell command…`) — REPL-loop output routes through the renderer, never a raw console write while the region is painted.
- b432c98: Below-frontier models now get an imperative first-person voice block in the prompt's dynamic suffix (#519): "You ARE this motebit… your self-knowledge is your own body and history, not a document to summarize," with a wrong/right example. Witnessed on qwen3: asked about itself, it delivered a third-person book report of its own anatomy — strong models inhabit the identity, weaker ones need the register spelled out. Follows mid-session `/model` switches; the cached static prefix stays byte-identical across models.

## 1.12.0

### Minor Changes

- b7a1bef: Capability-tiered tool admission (#501): a minimal-tier model (e.g. a 3B local model) is no longer offered money-moving tools by default — the runtime omits `R4_MONEY`-classified tools from the model-visible list and fail-closes execution, so the witnessed incident class (a weak model fabricating a real-money hire proposal from noise) becomes unrepresentable instead of merely caught by the approval gate. A rail-less `delegate_to_agent` (no wallet bound) stays available — the tool crosses the withholding line exactly when it can move money. Mid-session `/model` switches adjust exposure live. Sovereignty preserved: set `offer_money_tools_to_minimal_models: true` in `~/.motebit/config.json` to restore full exposure; the CLI says what's withheld in one dim line at launch and on `/model` switch, never mid-conversation. User-tap `/invoke` is unaffected (a tap is its own authorizer).

### Patch Changes

- 0475f94: Two rendering nits witnessed in the 1.11.3 live pass. Exit lines no longer glue onto the mode row: `destroyTerminal()` now retires the owned bottom region (flushes the partial line and any in-flight input as history, clears the status/mode rows, parks the cursor on a fresh line) before shutdown output prints. `/receipt` is now usable from its own render: the rendered receipt shows a truncated task id, so the command accepts a unique prefix (a pasted trailing "…" is stripped), lists candidates on an ambiguous prefix, and with no argument re-renders the session's latest receipt.
- 31e6a27: The CLI's model defaults now consume the sdk registry as single source (`defaultModelForProvider` restated literals; a refresh in one place drifted the other), so the local-server first-run default becomes `qwen3` — a 2026 tool-capable model instead of a 2024 3B one. `/model` gains `qwen3` and `gpt-oss` aliases; refusal teach lines name the current default.
- a3f0512: A full CLI invocation typed at the chat prompt (`motebit --provider anthropic`, `motebit seed reveal`) now renders a dim teach line instead of reaching the model (#500) — no human means a shell command as conversation, and the fall-through once let a weak model fabricate an unrelated money intent from exactly this noise (governance held; this closes the affordance gap). The vocabulary is the committed cli-surface baseline the `check-cli-surface` gate keeps honest against the real dispatcher, so the detector can never claim a command the binary doesn't have. Only a known subcommand or `--flag` after the `motebit` prefix triggers; sentences that merely start with the word "motebit", questions, and unknown tokens stay chat. The command is never executed on the user's behalf. Both the coordinator and attached REPLs are covered.

## 1.11.3

### Patch Changes

- e61bd44: The REPL now nudges when a newer motebit is on npm — one dim line in the seed-nudge register (`motebit 1.11.2 available — npm i -g motebit`), because a global npm install never self-updates and the gap was invisible. The registry check is cached for a day and refreshed in the background for the NEXT launch: startup never blocks on the network, offline is silent, and `MOTEBIT_NO_UPDATE_CHECK=1` opts out entirely.
- 0b74b86: An implicit model now follows a persisted `default_provider` flip (found live on the founder's first 1.11.2 launch): the parse-time model default was derived from the parse-time provider, so a config-persisted provider switch left the old provider's default behind — bare `motebit` rendered `local-server · claude-sonnet-4-6`, the exact illegal pairing the admission gate exists to prevent, minted by the fallback path itself. The yield target is now derived through `defaultModelForProvider`, never trusted from residue; an explicit `--model` remains the user's word. Locked by an invariant test: every provider's own default is admissible on that provider.

## 1.11.2

### Patch Changes

- 6586590: Known runtime events now render as designed sentences in the REPL instead of `key=value` dumps (#480): route degrade (`direct payment route unavailable — this task goes through the relay; no onchain payment leaves the wallet`), the volatile grant-spend-store warning, and relay key-pin rotation/mismatch. The compact context form remains the fallback for unknown events — and for a known event whose context doesn't match the shape its sentence was written for.
- 0455cbd: A persistent mode row now sits above the REPL input (#480): `── claude-opus-4-6 · anthropic`, one dim rule line of current-truth chrome. The launch banner stays scrollback history; a `/model` switch updates the row in place, closing the stale-banner tension. The attached REPL shows its own truth (`── attached · coordinator pid N`). No box-drawing frames — the surface reads as an application because its state is legible, not because it is boxed.
- 45a38ad: One vertical rhythm and one indentation grammar for the REPL (#480): a new idempotent `writeGap()` renderer primitive guarantees exactly one blank row at every boundary (receipt blocks, end-of-turn) however many writers ask — the double/triple blank-line class is gone. Indentation now encodes nesting: 2-space records at act level, 4-space detail under a live act (logger lines included). Sub-second tools read `<1s` instead of a suspicious `0s`.
- 426c368: The per-turn `[state: attention=…]` and `[Body]` lines no longer render after every REPL turn (#480). They were operation-level readouts in the product register; the felt-interior unit is the durable mutation, so `[memories: …]` still renders when a memory forms, and the full state vector remains available behind `/state`. Same treatment on the non-streaming path.
- e9b0b3b: A thinking-status row now covers model latency in the REPL (#480, second queued #456 increment): the gap between your Enter and the first token, and between a tool's done-line and the model's next words, shows a calm `· thinking · 3s` pulse instead of a blank `mote>`. Streamed text is its own progress indicator, so the row yields the moment tokens flow. Same treatment on the attached REPL.
- 5f8c8b8: REPL input now wraps across rows instead of h-scrolling behind an ellipsis — the full line stays visible while typing or editing (#480, first queued #456 increment). The input row is one logical row of arbitrary width; clearing and cursor parking both derive from the same reflow math, so repaints, resize, and mid-line edits stay exact at any width.
- 7865d8b: `/model` now lists the ACTIVE provider's live catalog (#475): Anthropic and OpenAI via their models endpoints, local servers via ollama's `/api/tags` (with the OpenAI-compatible `/v1/models` as second shot). The list shown is the list served — a live id outside the static alias table is admissible, and an aliased id the provider no longer serves is refused with the reason. The static table demotes to name resolution plus a clearly marked offline fallback (`offline list — live catalog unavailable (…)`); any fetch failure degrades softly, never blocks the command.
- 6017998: `/model` is no longer provider-blind (#471): the list names each model's provider and dims rows the active provider can't serve; switching to an unservable model refuses with the repair (`claude-opus-5 is a hosted anthropic model — restart with --provider anthropic, or pick a local model`) instead of renaming the model, moving the marker, and persisting a broken default. An admitted switch now persists the provider+model PAIR, so a later bare `motebit` launch restores the provider the model was chosen on. Launch-side admission gains the same CLI strictness — a persisted hosted-vendor id no longer rides onto local-server to 404 at the first message.
- dc3aafb: A conversational hire now ends with its receipt (#493): the runtime emits `delegation_complete` with the worker's signed `full_receipt` on the `delegate_to_agent` path — both routes, including post-approval execution — so the CLI archives and renders the offline-verified receipt block (`/receipt <task-id>` now works for AI-loop hires), the same beat `/invoke` users already had. The streaming layer peeks the receipt stash without draining it, so the parent receipt's `delegation_receipts` chain is untouched.

## 1.11.1

### Patch Changes

- 20a263f: A human "no" to a money approval is now terminal for that tool for the rest of the exchange — however the model rewords the arguments (#470). The exact-args denied-intent ledger deliberately let a reworked proposal ask once more; witnessed live, a weak model reworded a denied paid hire trivially and re-prompted seconds after the refusal. The new exchange-scoped brake suppresses any same-tool approval request until the human's next message (which always releases it — a human-initiated follow-up is never swallowed), renders a calm owner-visible line when it fires, and tells the model to return to the conversation instead of retrying. Per-tool, not global: unrelated approval-gated proposals in the same exchange still prompt.
- 8b03e3e: The `<narration>` tag no longer leaks into visible chat text (witnessed on the first live Opus round: the raw tag rendered above its own dim echo). The narration contract promises the typed `task_step_narration` chunk is the tag's only carrier; the display-strip now keeps that promise, including holding back partially streamed tags.
- 821a754: Requests to the Opus 4.7+/Claude-5 model family are now shaped to what those models accept (#471 sibling, witnessed live: every claude-opus-5 turn 400'd because the CLI's personality default temperature rode every request — Anthropic removed sampling parameters on that family). The provider now omits `temperature` at the request-body build for models that reject it, whatever any caller configured, and extended thinking emits the adaptive shape instead of the removed `budget_tokens` form on the same family. Models that still accept sampling (Opus 4.6, Sonnet 4.5, Haiku 4.5, local models) are untouched.
- d265f06: Claude model ids are now real (#471, first half). `/model opus` pointed at a fabricated id (`claude-opus-4-6-20250414` — Anthropic 404s it) and `sonnet` at the equally fictional `claude-sonnet-4-5-latest`; switching persisted the broken id as the session default. The alias table now carries the current live aliases (`claude-opus-5`, `claude-sonnet-5`, `claude-haiku-4-5`), and the task router's model tiers — which fed unservable family names like `claude-opus` straight into the provider — resolve to the same real ids. The provider-blind half of #471 (offering models the active provider cannot serve, and persisting an un-admitted default) remains open as designed work.

## 1.11.0

### Minor Changes

- f1b608c: `motebit keychain enroll` — opt-in passphrase enrollment in the macOS login Keychain (the third leg of the recovery arc: "remember a passphrase" stops being a single point of identity loss, with zero operator involvement).

  Once enrolled, commands unlock silently: the resolution chain is `MOTEBIT_PASSPHRASE` → session cache → enrolled keychain (validated against the encrypted key; a stale enrollment falls through to the prompt with a re-enroll hint, never a lockout) → interactive prompt. `motebit keychain` shows status; `motebit keychain remove` undoes it.

  Honest by design: the item is protected by your macOS account, not biometrics (v1 uses `/usr/bin/security` — no native modules, no gyp builds); any process running as your user can read it, which is why enrollment is opt-in and never a default; it does not replace the recovery seed (keychain and disk die with the machine — the seed nudge stays until a backup is acknowledged); and `motebit seed reveal` always asks interactively, enrolled or not. Other platforms report unsupported honestly.

- 73b3d02: Paid-intent interlock: a delegation whose payment settled without delivering a result can never be paid for twice — mechanically, on every path.

  The #433 fix told the model that money already moved; the last line of defense was still the model reading that message correctly, and on the standing-grant auto-execute path there is no human between a retry loop and real money at all. Now a session-scoped ledger, seeded only by verified settled-payment facts, refuses a duplicate hire of the same worker and capability before any broadcast (typed `intent_already_paid`, fail-closed, carrying the prior task and tx), and suspends all new paid delegation once two payments are outstanding. Enforcement lives inside the shared submit chokepoint, so the interactive loop path and the granted deterministic path cannot diverge.

  Also from the standing-grant audit: `executeGrantedDelegation` no longer flattens a paid-but-undelivered hire into a bare failure code (the settled-payment facts now survive into the result and the operator log); `motebit grant show` and `grant list` display lifetime spend and remaining headroom read from the durable spend store; the session-start grant preflight shows headroom before the first spend and refuses arming on an exhausted ceiling; and metering real money against an in-memory spend store now warns that the lifetime ceiling re-arms on restart.

- 5442a55: REPL: bare capability names now invoke the capability, not the AI loop.

  Typing `wallet` (or the shell habit `motebit wallet`) inside the REPL used to route to chat and come back as an essay — actively obscuring a money-critical answer when the user wanted their funded address. New slash commands `/id`, `/wallet`, and `/ledger <goal-id>` invoke the capabilities deterministically (`/wallet` reuses the key the REPL already unlocked — no re-prompt), and exact bare names from a curated read-only set (`wallet`, `id`, `balance`, `ledger <goal-id>`, `help`) resolve to their slash with a dim `→ /wallet` teaching line. The resolver is deliberately narrow: questions and sentences stay chat, and money or mutating commands never route from bare text.

### Patch Changes

- a3298b5: An approval that expires can never end in silence again.

  Approvals wait ten minutes; answering after the timer had voided one used to render nothing at all — an approved irreversible-money action ending with an empty prompt (witnessed live: the human approved, the runtime returned zero output, and only the blockchain could confirm no money moved). Now the expiry announces itself the moment the timer fires, a late answer renders a plain "this approval expired before your answer arrived — nothing was executed; no money moved," and the REPL prints an honest fallback if a resumed approval ever yields nothing. Every approval answer ends in a rendered terminal outcome.

- f13126e: Pending approvals can no longer be voided or resolved by other actors invisibly. A new user turn that sets aside a pending approval now renders the void on both surfaces (typed `approval_voided` chunk + `onApprovalVoided` callback) and is never recorded as a refusal; proactive turns refuse to start instead of voiding human consent; resume/vote hold the single-writer turn lock; and the goals scheduler resolves only the approval it owns (bound by the gate's `tool_call_id`), never whatever happens to be pending.
- 74e6114: CLI rendering: the REPL now owns the bottom of the screen (#456, #455). One renderer discipline (clear region, append scrollback, repaint) replaces print-and-hope: resizing repaints the prompt in place instead of stacking duplicates; in-flight delegation shows a calm status row with the current step narration, elapsed time, and poll-attempt count instead of animated dots; runtime warnings (delegation poll failures above all) flow through the renderer as calm text instead of raw JSON dumped into the input line. Same treatment on the attached REPL and the background goal scheduler.
- fb25e75: Prompt for the identity passphrase once per invocation, not once per unlock.

  `motebit export` prompted four times in a single run — once at the top, then once per relay-auth header minted through `loadActiveSigningKey`'s default getter — which on screen looked like Enter not registering (the prompt line "duplicating" after every submit). `delegate` could reach six prompts, `market` five.

  The passphrase is now cached in process memory for the life of the invocation, seeded only at proof points: a successful AES-GCM decrypt of the identity key, or the encrypt call that sets the passphrase. An unverified prompt never seeds it, `MOTEBIT_PASSPHRASE` still takes precedence, nothing is persisted, and the decrypted key is still securely erased after each use. A cached value that stops decrypting (key replaced mid-process) self-heals by clearing and re-prompting. The relay key passphrase is a different secret on a different path and is unaffected.

- 083867e: README fleet audit: correct every published-package README against the shipped bytes.

  Highlights: the CLI README now documents the recovery arc (`motebit restore`, `motebit seed`), the `grant` standing-delegation family, `id`/`wallet`, and the `--sovereign`/`--pay-new-agents` delegate flags; `@motebit/state-export-client` fixes a wrong first parameter on `verifyManifestAgainstBytes` (raw header string, not a parsed manifest); `create-motebit`'s agent quick start adds the required `MOTEBIT_PASSPHRASE`; `@motebit/crypto-appattest` fixes a non-JCS canonical-body example that produced the wrong digest when reproduced; `@motebit/crypto` drops a function removed at 3.0.0 and documents the hardware-attestation leaf family; `@motebit/protocol`'s example now typechecks; false zero-dependency claims corrected (sdk, verifier); `@motebit/verifier` is consistently described as library-only with `@motebit/verify` as the CLI; all relative repo links replaced with absolute URLs that survive npm rendering.

  An adversarial review pass then corrected two overstated scoring claims (android-keystore StrongBox, webauthn attestation_kind — both fields are surfaced but informational today), a wrong flag name (`skills audit --event-type`, also fixed in the CLI's own usage string), and an under-documented `deviceCheckContext` parameter on `verifyHardwareAttestationClaim`.

- ccf319a: Consent describes what actually happens: the money-approval band now states that the payment route is late-bound (if peer payment is unavailable, the task reroutes through the relay with no wallet payment), the route switch renders and is stated in the delegation result when it occurs, and the relay-mode settlement note no longer overclaims a payment. Also: attached surfaces render approval expiry/void outcomes, and the goals daemon contains drain errors instead of leaking unhandled rejections.
- 48c1ee5: Three sibling fixes around the identity snapshot and its refresh path. `motebit export` no longer corrupts passphrase input (the masked prompt detaches the caller's readline for the duration of the read — a paused terminal readline kept echoing and consuming keystrokes, so the correct passphrase read as incorrect), and its wrong-passphrase message now names the real remedies (unlimited offline attempts; `motebit restore` resets a forgotten passphrase) instead of advising deletion of the config that holds your key and funds. Export also refreshes `~/.motebit/motebit.md` in place, so the snapshot can no longer silently diverge from the live identity after a key change; `motebit doctor` flags any remaining divergence with an advisory warning — the live key is `config.device_public_key`, never the .md, which is a portable snapshot.
  (The on-disk surface baseline records the refreshed `~/.motebit/motebit.md` path.)
- Updated dependencies [083867e]
  - @motebit/state-export-client@0.5.22

## 1.10.0

### Minor Changes

- 08e86f6: The self-recovery door is now lit before loss, not found missing at loss time. New `motebit restore [motebit.md]` recovers an identity from its recovery seed — full-bundle restore with a motebit.md (works for legacy ids), seed-only restore that re-derives a sovereign id, and a third case discovered live: when the seed matches the key already on this machine, the flow is a plain passphrase reset with nothing replaced and no confirmation theater. Replacing a different resident identity requires both the cryptographic key-match and typing `REPLACE IDENTITY`, per the identity-restore doctrine's cross-surface invariants. New `motebit seed` shows backup status with identity-type-honest copy (a sovereign id re-derives from its seed alone; a legacy id rides only in motebit.md — back up both), and `motebit seed reveal` prints the seed once, passphrase-gated, recording the backup acknowledgment only after an explicit confirm. `motebit doctor` gains an advisory `warn` tier and reports seed-backup posture without failing readiness; the REPL shows a single dim reminder line until a backup is confirmed. The README's "no consumer key recovery" paragraph now pairs the sovereignty fact with the self-recovery story instead of reading as abandonment. (Internally, `deriveSovereignMotebitId` joins @motebit/encryption's product-layer re-exports so app surfaces never reach the Layer-0 floor.)

### Patch Changes

- da58e84: The approval prompt now names the stakes. A money action renders a distinct `⚠ MONEY · IRREVERSIBLE` band, states that it pays from your sovereign wallet, and shows either the `--budget` ceiling or an honest "amount set by the worker's listing at hire time" — never a fabricated figure, since a delegation's price is late-bound. The action itself reads in human language ("Hire an agent on the motebit network to: …") instead of raw tool JSON, and the context renders as output with a single-line prompt, which also fixes the block duplicating on screen as you typed your answer. Delegation progress now animates on the post-approval execution path, which previously rendered nothing at all while a paid task ran.
- 8ca1c01: Fix npm README drift and complete the `--help` provider list. The README claimed 19 open specs (actual: 34), listed only 2 of the 7 supported providers, referenced `spec/skills-v1.md` as bare text that resolves to nothing on npmjs.com, and described the package as a "binary". The `--help` Providers section now documents `groq` and `deepseek`, which were fully wired but undocumented. The README's Providers table now leads with the provider-neutrality framing: a motebit's identity, memory, and trust persist independently of its model provider.
- 0676954: Money-safety and human-veto integrity for paid delegation. A human "no" on an approval is now terminal: the model is told the refusal is a decision (not a retryable failure), and a re-proposal of the same tool + arguments is never shown to the human again. A paid delegation whose result could not be retrieved now reports `PAYMENT_ALREADY_SETTLED` with the amount, tx hash, and task id — so an autonomous caller cannot mistake a delivery failure for a failed hire and broadcast a second payment for work already bought.
- f3f11ab: Bump the CLI's LSP transport deps: `vscode-jsonrpc` 8 → 9, `vscode-languageserver`
  9 → 10 (tracks LSP protocol 3.18). Only import change: v10 renamed the Node
  subpath `vscode-languageserver/node.js` → `vscode-languageserver/node`. All LSP
  tests pass unchanged. Also drops a stale `zod-to-json-schema` mention left over
  from the zod-4 migration.
- 5b9ca67: Add `mintAudienceToken` — the canonical mint seam for audience-bound auth tokens — and sweep every monorepo mint site through it (drift gate `check-token-mint-canonical`, invariant #147).

  `createSignedToken` deliberately fills no defaults, so every call site restated `iat` / `exp` / `jti` / TTL — 23 sites across 17 files as of 2026-07-23, grown from ~9 a month earlier. Each restatement is a place for the freshness window or replay nonce to silently drift: the identity→authz instance of the shadow-the-constant class named in `docs/doctrine/composition-preserves-enforcement.md` (reduce the seams where enforcement can disappear). The helper owns the assembly (`iat` = now, `exp` = `iat + ttlMs` defaulting to `DEFAULT_SIGNED_TOKEN_TTL_MS`, `jti` from the platform CSPRNG with a fail-closed no-CSPRNG error) and returns `{ token, payload }` so sites that surface expiry read `payload.exp` instead of re-deriving it. Injected-clock callers (relay-client's token cache, runtime-host's attach handshake) pass `nowMs` — the adapter-pattern clock idiom, not a freshness bypass.

  The sweep covers CLI, web, mobile, desktop, spatial, planner, molecule-runner, mcp-client, relay-client, runtime-host, and the relay's browser-sandbox minter; planner's injected `SovereignDelegationConfig.createSignedToken` field became `mintAudienceToken` (mint-shaped) so the seam covers injected minters too. `createSignedToken` stays public API — adversarial test fixtures need exact payload control — but non-test monorepo source minting through it now fails CI. Inventory: 146 → 147 invariants, 134 → 135 hard CI gates.

- a5aba85: Wrong-passphrase handling no longer leads with a destructive remedy. The prompt now retries a few times within one run (offline, no lockout), and on giving up it warns — instead of instructing `rm ~/.motebit/config.json`, which erases the identity key and any wallet funds it controls — that attempts are unlimited and offline, and that deletion is irreversible without a recovery seed. A non-interactive session (`MOTEBIT_PASSPHRASE`) still gets a single attempt.
- ea9b19d: `motebit delegate --sovereign` now works without `--plan`: the plain delegate path pays the worker directly from the sovereign Solana wallet via a single-step paid P2P delegation (discovery or `--target`, cold-start via `--pay-new-agents`, honest `Paid:` settlement line). Previously the flag was silently ignored — the command fell through to relay-custody, hit the empty virtual account, and misdirected a funded sovereign user to `motebit fund`. Every missing prerequisite now refuses loudly with its remedy, and nothing falls back to relay-custody. `--budget` is enforced as a hard pre-broadcast ceiling over the entire resolved payment (worker + all fee legs) — an over-budget resolution fails `budget_exceeded` with no money moved. (`@motebit/protocol` becomes a declared CLI dependency — previously reached only transitively.)
- 974473a: Bump `stripe` SDK 17 → 22. The runtime API version stays pinned at
  `2025-03-31.basil` (unchanged); the bump aligns the SDK's TypeScript types with
  that pinned version, which surfaced two field-location fixes on the relay money
  path (see PR for the latent-bug detail): `invoice.subscription` →
  `invoice.parent.subscription_details.subscription`, and subscription
  `current_period_end` → `items.data[0].current_period_end`.
- 84fad0f: Internal cleanup: remove no-op type assertions flagged by typescript-eslint 8.65 (`no-unnecessary-type-assertion`), monorepo-wide. Type-level only — no runtime or API change. Where an assertion was masking a real hazard (`no-base-to-string` on unknown payload fields), the site now narrows with a typeof guard instead.
- d056c67: Migrate to zod 4 (`^4.4.3`) across the four zod-using packages (`@motebit/wire-schemas`, `@motebit/mcp-server`, `@motebit/relay-client`, and the `motebit` CLI).

  The user-visible surface is internal: the CLI's YAML-config validation, its `motebit-yaml-v1.json` schema (now generated by native `z.toJSONSchema` with `io: "input"`), its LSP `schema-walker` (updated for zod 4's introspection API — `ZodEffects` → `ZodPipe`, the `.description` getter), and `verify-wire`'s zod-error formatting (zod 4 issue paths are `PropertyKey[]`) all run on zod 4.

  The substantive work is in `@motebit/wire-schemas` (private): its committed `spec/schemas/*-v1.json` are now generated by zod 4's native `z.toJSONSchema` (`src/assemble.ts`), replacing `zod-to-json-schema@3` — which is zod-3-only and, under zod 4, silently emits empty schemas. All 85 published schemas were regenerated in place as v1: verified a validation-preserving reformat (nullable `type:[X,null]` → `anyOf`, `additionalProperties: true` → `{}`, discriminated-union `anyOf` → `oneOf`) with **zero value-constraints lost and 151 gained** (native captures `.min`/`.max` bounds the old tool dropped, so the published schemas are strictly more faithful to the runtime zod validation).
  - @motebit/state-export-client@0.5.21

## 1.9.0

### Minor Changes

- 7d0476b: As-of memory recall — the `recall_memories` tool gains an optional `as_of` (ISO date) parameter to reconstruct what the agent believed at a past point in time.

  Bi-temporal recall was already in the memory graph but unreachable by the agent. Passing `as_of` now filters memories to those valid `[valid_from, valid_until)` around that instant, and the result is framed as a historical snapshot (superseded beliefs are reported as past belief, never current fact). Omitting `as_of` is unchanged current recall. An unparseable date is a hard error rather than a silent fall-back to current recall.

- 319ff57: History memory recall — the `recall_memories` tool gains an optional `include_history` flag to return every version of a belief at once (current and since-superseded), each labelled.

  Completes the bi-temporal recall surface alongside `as_of`. Where `as_of` gives a point-in-time snapshot, `include_history` returns all versions with a per-entry `[current]` / `[superseded <date>]` label so a revised belief can never be read as current fact; the two modes are mutually exclusive. Also corrects the `rewrite_memory` tool description: a superseded memory is no longer described as "tombstoned" — it is kept and reconstructable via `as_of` / `include_history`, matching the actual (non-destructive) supersede behavior.

### Patch Changes

- @motebit/state-export-client@0.5.20

## 1.8.3

### Patch Changes

- @motebit/state-export-client@0.5.19

## 1.8.2

### Patch Changes

- @motebit/state-export-client@0.5.18

## 1.8.1

### Patch Changes

- 70579a2: CLI credential reads (`motebit credentials`, `motebit export`) now send the least-privilege `credentials` / `credentials:present` audience tokens the relay requires for the newly owner-private credential + presentation routes.
  - @motebit/state-export-client@0.5.17

## 1.8.0

### Minor Changes

- e651f19: `AuthorityDelta` — every refusal a typed, owner-facing repair instruction. The protocol gains the closed residual type (missing scope, required-vs-posture risk, requires-verified-grant, spend overage in micro, window unlock time, quorum shortfall, terminal states) with two load-bearing invariants documented on the type: ASYMMETRY (owner surfaces get precision; model-visible channels carry only the coarse reason — a precise residual is a boundary oracle aimed at the one party who can mint the difference) and PREDICTOR-NEVER-AUTHORITY (the delta describes refusals; the gate and meter remain the sole enforcers). `PolicyDecision.missing_authority` extends additively. The policy gate populates it at every deny/raise site from a single producer module; the blast-radius evaluator emits exact spend overages and window-unlock times; the ai-core tool_status stream chunk (surface channel) carries it while the conversation-history push stays coarse — pinned by a leak test over every context pack the model receives; the CLI renders the exact repair owner-side. Constructors, not an algebra: composition helpers wait for a third consumer needing to compose authorities, per rule-of-three.
- 49bb515: Grant pre-flight — the refusal that teaches, applied to the product. `motebit --grant <id>` now walks the entire authorization chain the first money turn will need (grant artifact → due tick → governance posture → payment rail → relay pin → working capital) and prints either one calm armed-line or each blocker with its exact remedy — the gate-repair-instructions contract extended from CI to the sovereign user. Born from the first-metered-dollar ceremony (2026-07-06/07), where five correct-but-silent boundary refusals cost a night of debugging that a launch-time verdict would have collapsed into minutes. Advisory only: the verifier, gate, and meter remain the authorities — the pre-flight predicts, the boundary decides.
- f02f63f: `motebit verify-release` — the self-signing body, self-verifying. Hashes the RUNNING bundle's own bytes and checks them against the relay's signed release witness (`/.well-known/motebit-releases.json` — the operator's signed observation of the npm registry: tarball integrity + per-file bundle hashes, in the same envelope and via the same canonical verifier as the transparency declaration, under the same key pinned at `motebit register`). Closes the one unverifiable claim the bundled-CLI distribution model leaves open: that the artifact npm delivered is the artifact the operator published. Read-only, passphrase-free by design (a binary asking you to unlock your identity to "verify itself" would be the attack). Stated honestly: this proves the operator's word about the artifact, not a reproducible build — that rung is a later arc.
- 2c04e6c: `motebit wallet swap <sol-amount>` — owner-invoked SOL → USDC normalization (wallet homeostasis, funding side; born from the first live funding: the founder sent SOL expecting the wallet to normalize). A deterministic affordance: the owner's passphrase is the authorization; the Jupiter adapter enforces a fail-closed gas floor (0.005 SOL — the wallet never metabolizes its last fuel) with the refusal naming the max swappable amount. `motebit wallet` now teaches its own funding posture (USDC on the SOLANA network; SOL is auto-managed gas). Autonomous posture normalization stays deferred-with-trigger — it would ride the standing-grant meter like any autonomous money.
- 186eaa5: The last seam of the first-metered-dollar path: the CLI now wires the sovereign Solana rail and the PINNED relay key into the runtime. (1) `createRuntime` accepts and threads `solanaWallet`; the REPL constructs the rail from the decrypted identity seed — its presence is what makes `delegate_to_agent` a real money tool (R4 hint, late-bound metering, wrapped P2P payment builder). (2) `motebit register` pins the relay operator's public key trust-on-first-use from the SIGNED transparency declaration, verified via the canonical `@motebit/state-export-client` verifier; a later mismatch fails loud (a relay that changes identity is never silently re-trusted); fetch failure warns without failing registration. (3) The REPL threads the pinned key into the delegation config — the treasury address derives FROM the pin, never from a fetched response at payment time. Discovered live 2026-07-07: every layer of the metering stack was sound and unreachable — delegation registered as R2 (no rail ⇒ no R4 hint), and relay-mode paid delegation 402'd in a retry loop.

### Patch Changes

- 4ea830f: Typed `quit`/`exit` now exits the process explicitly, mirroring the Ctrl+C path. Previously "Goodbye!" printed but the process survived on any live handle (the sovereign rail's RPC connection, an MCP socket), leaving a zombie REPL holding the terminal.
  - @motebit/state-export-client@0.5.16

## 1.7.0

### Minor Changes

- 335574d: `motebit grant` (money-execution Inc 4) — mint, inspect, and revoke standing-delegation grants from the CLI. `grant create --scope … --subject … --lifetime-usd …` signs a `StandingDelegation` whose `spend_ceiling` (standing-delegation@1.2) is the delegator's cryptographic commitment, plus the v1.0 PRE-MINTED tick schedule (one future-dated `not_before`-gated 1h `DelegationToken` per cadence slot — the signed token set IS the cadence). Money-grant shape enforced at mint: lifetime ceiling required, ≤30-day life (spec §6 D4). Artifacts stored verbatim at `~/.motebit/grants/<grant_id>.json` (files, out of the sync surface). `grant revoke` signs the terminal `DelegationRevocation` and best-effort propagates it to the relay cache; offline revocation still bites locally. `motebit --grant <id>` presents the due tick per REPL turn via the runtime's in-process `delegation` option — no due tick means an honestly grantless turn.

### Patch Changes

- 74d2f67: The REPL delegate flow (submit → poll) and `/balance` now ride `@motebit/relay-client`, the typed relay transport. This fixes two live defects in the hand-rolled path: task submission previously sent no `Idempotency-Key` (the relay unconditionally rejects submission without one, HTTP 400), and the poll leg replayed the `task:submit`-audience token against the task-query route (audience mismatch → 403, silently swallowed by the poll loop until a 60s timeout for device-token users). The typed client mints the correct registry audience per leg and requires the idempotency key at the type level. Auth is unchanged: master token preferred, signed device token fallback, bridged through the sdk `CredentialSource` contract.
- 74d2f67: Type-safety only, no behavior change: every audience parameter on the CLI's token-minting seams (`getRelayAuthHeaders`, delegate/daemon/self-test mint closures, x402 smoke helper) narrows from `string` to the closed `TokenAudience` registry union re-exported by `@motebit/sdk`. A typo'd or unregistered audience at any CLI signing site is now a compile error instead of a runtime 401. All previously minted values are registry members (including the newly registered `market:query`), so minted tokens are byte-identical.

## 1.6.1

### Patch Changes

- 4110ea9: Internal lint cleanup in the CLI — no behavior change. Two
  `@typescript-eslint/strict-boolean-expressions` sites made explicit:
  `slash-commands.ts` (`!match` → `match == null` on a nullable enum lookup) and
  `subcommands/discover.ts` (`capabilities?.length` → `capabilities != null &&
capabilities.length > 0`, keeping a zero-length list correctly falsy). Part of a
  repo-wide pass that cleared all 59 pre-existing ESLint warnings; the rest landed
  in private packages and don't carry a version.

## 1.6.0

### Minor Changes

- cb8ab21: A coordinator daemon now serves its interior to attached frontends — attach-mode parity (daemon-desktop unification, increment 6). The runtime-host protocol (v2) gains two typed frame pairs: `query` reads records (memory export, events, audit rows, trusted agents, state, gradient) and `act` performs the narrow set of typed panel affordances (delete/pin memory, set petname, set session sensitivity) — records vs acts stays typed end-to-end, and the closed kind registries live with the runtime, which refuses unknown kinds and malformed params fail-closed. An attached desktop's panels render the daemon's real interior, its mutation buttons act through the daemon's own choke points (memory deletion still emits the signed certificate), and its data export produces the full bundle over the wire.

  Money-shaped acts are structurally absent from the act registry — R4 stays behind the policy gate and verified standing grants, never behind a panel button on a renderer. Protocol v1↔v2 skew refuses honestly with both versions named.

- 063b4a2: `motebit serve` alongside a running coordinator now attaches instead of refusing — an MCP frontend over the coordinator's interior (daemon-desktop unification, attach-mode parity). Tools are listed pre-filtered by the coordinator's policy gate and execution is re-validated coordinator-side regardless of the frontend's pre-flight; memory writes run the coordinator's governance with `peer_agent` provenance; the synthetic chat tool rides the chat frame. An attached serve opens no database handle, registers nothing with the relay, and runs no worker mode — `motebit_task` is absent because signing authority never proxies over the socket; the coordinator stays the machine's one authority and its one relay presence.

  Desktop slash commands gain the same parity: an attached window's `/state`, `/memories`, `/gradient`, and the rest of the shared command layer execute on the coordinator (validated against the command registry), and `/sensitivity` reads and sets the coordinator's live gate — the tier you see is the tier that actually gates.

### Patch Changes

- 05d1242: Self-test probe gates its completion poll on whether the agent is serving. The shared `cmdSelfTest` submits a self-delegation task; device auth and the sybil defenses are proven the moment it submits and returns a `task_id`. The 30-second completion poll is a secondary "live network participant" check that can only resolve when a worker executes the task, so `cmdSelfTest` now takes a `serving` flag (default false) and returns a terminal `auth_verified` status on non-serving surfaces instead of polling to a guaranteed timeout. The CLI daemon's `--self-test` runs inside its serving registration, so it passes `serving: true` and its behavior is unchanged — it still polls for execution.

## 1.5.0

### Minor Changes

- 5b1103e: Remote command ingress is now fail-closed (daemon-desktop unification, increment 4). `command_request` — previously an unsigned relay-forwarded message every surface trusted implicitly — requires a `signed-request-envelope@1.0` signed by the agent's own identity, audience-bound to the target (`agent-command/{motebit_id}`, registered in the spec's audience-convention table) and digest-bound to the exact `{command, args}` payload.

  `@motebit/crypto` gains the convention helpers: `signAgentCommandEnvelope`, `verifyAgentCommandEnvelope` (verdict-shaped, honest rejection reasons), `agentCommandAudience`, `agentCommandPayload`. The relay verifies at ingress against the registered identity key as defense in depth and forwards the envelope verbatim; every consuming surface (CLI daemon, `motebit serve`, desktop, mobile, web, spatial) re-verifies fail-closed before executing — the relay remains a convenience layer, never the trust root.

  Breaking only for unsigned senders, of which there are none advertised: the `/command` route was `@internal` with no production callers, so this flip carries no migration window. This closes the product-posture precondition for ever advertising remote-trigger.

- 73e0666: A coordinator daemon can now drive an attached desktop's computer — bridged organs surface as policy-gated tools (daemon-desktop unification, the capability-bridging consumer step). When a desktop attaches to a running `motebit run` / `motebit serve` coordinator, its contributed `computer_use` organ registers in the coordinator's tool registry as the canonical `computer` tool — same definition, same `desktop_drive` embodiment stamp, and the same policy gate as a local registration; risk is declared, never inferred. Tools appear when the contributing frontend attaches and are removed the moment it disconnects, and a disconnect mid-action fails honestly with the reason — never a silent retry across the authority boundary.

  The Secure-Enclave attestation organ is deliberately not exposed to the AI loop: hardware-attestation minting is a user-initiated identity affordance, and wiring it as a model-chosen tool is refused at startup, fail-closed.

- 6105070: One coordinator runtime per machine — the CLI adopts the runtime-host election (daemon-desktop unification, increment 2). Every entry point elects before constructing a runtime: the first motebit process binds `~/.motebit/runtime.sock` and coordinates; the rest attach or refuse honestly.
  - `motebit run` and `motebit serve` are coordinator-role: a second start no longer silently runs a parallel authority over the same identity key and database — it exits naming the live coordinator's pid. This is the single-instance enforcement the unification doctrine called for.
  - The bare `motebit` REPL attaches as a rendering frontend when a coordinator (for example a running daemon) is live: chat, `/invoke`, and approval votes proxy over the local socket with a device-key-signed `runtime:attach` handshake. The coordinator acts; the terminal renders. `/exit` leaves the coordinator running.
  - Authority cannot be asserted over the socket: wire-supplied options are narrowed to a rendering-safe subset before reaching the runtime — grant and attestation fields are stripped at the boundary.

  No flags, no migration: with no coordinator running, every command behaves exactly as before (and now also serves the socket for later frontends).

### Patch Changes

- f2fabf3: Internal: the runtime-host wire→runtime authority-field strip (`verifiedGrant` / `userActionAttestation` / `goalContext` never forwarded from an attached frontend) moved from CLI-local code into `@motebit/runtime-host` (`pickSafeChatOptions` / `pickSafeInvokeOptions`) so the desktop coordinator applies the identical guard. No behavior change at the CLI surface.
- eef8729: `motebit delegate --plan` now runs the runtime-host election before touching shared state (daemon-desktop unification follow-up — closes the "one-shot subcommands" residual). The plan run constructs a transient runtime over the shared `~/.motebit` database and, in sovereign mode, signs with the identity key — a full authority while it lives, however briefly. It is now coordinator-role for its lifetime: it binds `~/.motebit/runtime.sock` before opening the database and releases the bind when the plan completes, or refuses honestly — naming the live coordinator's pid — when another motebit process already coordinates the machine. A delegate run can no longer race a running daemon as a second signing authority over the same key and database.

  With no coordinator running, `motebit delegate` behaves exactly as before.

## 1.4.4

### Patch Changes

- 614f5fd: Memory provenance threading (`docs/doctrine/memory-provenance.md`): every memory-formation call site now declares a `MemorySource`, enforced at compile time by `AttributedMemoryCandidate`. In the CLI: the daemon's MCP `storeMemory` wiring stamps the literal `peer_agent` after governance (an external caller can never self-declare a trusted provenance tier), and the scheduler's plan-reflection learnings + goal-outcome memories stamp `agent_inferred`. New `memory_nodes.source` / `source_turn_id` columns land via persistence migration v40; legacy rows read back as provenance `unknown` — never a fabricated default.

## 1.4.3

### Patch Changes

- e584b76: Remove the dead internal `isPlanEmpty` helper from the `up` subcommand — it was exported but had zero callers (not a CLI command or public API). No behavior change.
- d9a9476: Remove the unused `listArchivedReceipts` helper — it listed an in-memory per-REPL session archive (not a durable store) and had zero callers; the by-id `getArchivedReceipt` (used within a single `invoke` run) stays. No behavior change.

## 1.4.2

### Patch Changes

- d789bc9: Add `--pay-new-agents`, the CLI's paid-P2P cold-start opt-in — surface parity with the web/desktop/mobile "Pay new agents directly" toggle.

  The cold-start acknowledgment (`acknowledgeNoHistoryRisk`) was wired only on web. On the CLI, `enableInteractiveDelegation` / `enableInvokeCapability` omitted it, so the runtime's auto-bound sovereign P2P path was a no-op for a first paid delegation to a worker with no trust history — it silently degraded to relay-mode with no operator control. The new flag forwards the ack into both delegation entry points (`apps/cli/src/index.ts` chat + invoke paths, `apps/cli/src/subcommands/delegate.ts`).

  Process-lifetime config, so a plain boolean — no live getter (unlike the web/desktop localStorage and mobile in-memory-mirror getters that let an interactive toggle take effect without a re-enable). Default OFF (sovereign fail-closed): without `--pay-new-agents`, a paid delegation to an unknown worker still settles through the relay ledger. Use `motebit run --pay-new-agents` (or `delegate`) to allow direct peer-to-peer payment of new agents from the sovereign wallet.

- 882b392: Upgrade the test runner from vitest 2.1.9 to 4.1.8 (with @vitest/coverage-v8), closing critical advisory GHSA-5xrq-8626-4rwp (Vitest UI server arbitrary file read/execute, fixed in 4.1.0). This is a dev-dependency change only — no runtime, API, or wire-format change to any published package; the bump is recorded as a patch because each package's published `package.json` devDependencies move to vitest ^4.1.8.

  vitest 4 bundles vite (^6 || ^7 || ^8), so the existing vite-^6 surfaces, jsdom 25, and @types/node ^22 are unchanged. Test-only migration fallout was handled in the same change: `ViteUserConfig` rename in the shared config, typed-mock assignability under v4 (`vi.fn()` now `Mock<Procedure|Constructable>`), constructor mocks converted from arrows to `function` (v4 disallows `new` on arrow mock implementations), the removed `environmentMatchGlobs` replaced by the per-file `@vitest-environment` directive, and an explicit `dist/` test-exclude restored for the one config-less package (vitest 4's default `exclude` no longer covers `dist/`).

## 1.4.1

### Patch Changes

- c61fa51: Route the CLI's micro→USDC display conversion through the canonical `fromMicro` (re-exported by `@motebit/sdk`) instead of an inline `/ 1_000_000` in `wallet` and `migrate`. Value-identical (`fromMicro` is `micro / MICRO`), display-only — the ledger is unchanged — but it makes the converter the single audit point for unit conversion. Imported via `@motebit/sdk` (apps consume the product vocabulary, not `@motebit/protocol` directly — `check-app-primitives`).
- d9a24c0: The CLI receipt view now distinguishes signature integrity from identity binding. It previously fed each receipt's own embedded `public_key` into chain verification as if it were a trusted key, then printed "verified locally · chain intact" — a binding claim it could not back (a forged receipt embedding its own key rendered as verified).

  `renderReceipt` now verifies against an optional `trustedAnchor` (the embedded fallback still checks signatures with no anchor) and prints one of three honest states: "verified locally · chain intact" only when every node in the chain resolved its key from the trusted anchor; "signature verified · identity not anchored" when the signature is valid but checked against the receipt's own embedded key; and "verification failed" otherwise. Mirrors the render-engine receipt card's binding-aware display.

## 1.4.0

### Minor Changes

- 1570cf9: Activity + Retention panels land on desktop and mobile — the sovereignty-visible pair (signed-action timeline + browser-verified operator retention manifest) is now true on every shipping surface. Web shipped at `eb10bac6` / `ac622b64`; desktop and mobile mount the same `@motebit/panels` controllers against their own runtime accessors, with surface-specific render. The cross-surface contract is locked by drift gate `check-panel-controllers` (#33), which now enumerates `activity` and `retention` as additional families alongside `sovereign` / `agents` / `memory` / `goals` — any future surface that ships the panel UI but bypasses the controller fails CI.

  Desktop: `apps/desktop/src/ui/activity.ts`, HTML markup + inline CSS, `/activity` slash command, escape-key wiring.

  Mobile: `apps/mobile/src/components/ActivityPanel.tsx`, RN Modal + FlatList + chip filter row, `/activity` slash command.

  Both surfaces refresh on every panel open: re-fetches `/.well-known/motebit-{transparency,retention}.json`, runs the same hex-pubkey decode + verifier-dispatch flow as web, renders the verification status badge + per-tier retention table above the audit timeline. Operator promise above, signed-action log below — same calm-software pattern, three surfaces, one controller pair.

  ```ts
  // Same shape on every surface — surfaces wire the adapter:
  const activityCtrl = createActivityController({
    queryAudit: ({ limit }) => runtime.auditLog.query(motebitId, { limit }),
    queryEvents: ({ eventTypes, limit }) =>
      runtime.events.query({
        motebit_id: motebitId,
        event_types: eventTypes as EventType[],
        limit,
      }),
  });
  const retentionCtrl = createRetentionController({
    fetchTransparency: () => fetchJson("/.well-known/motebit-transparency.json"),
    fetchRetentionManifest: () => fetchJson("/.well-known/motebit-retention.json"),
    verifyManifest: async (m, k) => verifyRetentionManifest(m, hexToBytes(k)),
  });
  ```

  Surface gap that remains: skill-audit log (web IDB / mobile SQLite / CLI fs) is rendered only by `motebit skills audit` today — the Activity panel doesn't merge it yet. The `ActivityKind` union has `consent` / `trust` / `skill` slots reserved for it; adding a third source to the controller's adapter is the natural follow-up.

- eb10bac: Activity panel — sovereignty-visible read view. The deletion choke-point shipped in `d5e66e34` made every user-driven memory and conversation deletion signed, audited, and event-logged with `DeleteRequested` — but the receipts were invisible. The audit log accumulated `delete_memory` / `delete_conversation` / `flush_record` rows, the event log accumulated `DeleteRequested` and `ExportRequested` intents, and no surface rendered them. This commit closes the visibility half of the sovereignty arc.

  Cross-surface controller in `@motebit/panels` (`createActivityController`, `filterActivityView`, `ActivityEvent`, `ActivityKind`) — same Layer 5 BSL pattern as memory/skills/goals/sovereign. Two-source merge (audit log + event log), kind classification, deterministic sort, search + chip filters. Web is the first consumer: `/activity` URL route + `motebit:open-activity` event + slash-command + escape-key wiring. Mobile and desktop will mount the same controller against their own runtime accessors as a follow-up — the panels CLAUDE.md drift-gate idiom ("the second consumer is when the gate lands") applies.

  ```ts
  const ctrl = createActivityController({
    queryAudit: ({ limit }) => runtime.auditLog.query(motebitId, { limit }),
    queryEvents: ({ eventTypes, limit }) =>
      runtime.events.query({
        motebit_id: motebitId,
        event_types: eventTypes as EventType[],
        limit,
      }),
  });
  await ctrl.refresh();
  ctrl.toggleKind("deletion"); // chip filter
  ctrl.setSearch("conversation"); // substring on action / target
  const view = ctrl.filteredView(); // most-recent-first, deterministic ties
  ```

  15 controller tests covering projection (audit + event), classification, signature surfacing, default noise filter (`list_memories` / `inspect_memory` hidden), tombstone exclusion, sort + tiebreak, kind toggle, search, error paths, subscribe lifecycle.

- 81b0f56: Add `motebit skills audit [skill-name] [--event-type=…] [--limit=N] [--json]` — first read-side consumer of the durable skill audit trail. Reads `~/.motebit/skills/audit.log` (the line-delimited JSON stream emitted by `registry.trust` / `registry.untrust` / `registry.remove` and the panels-side `RegistryBackedSkillsPanelAdapter`'s `skill_consent_granted` events), filters + formats + prints. Most-recent-first ordering matches the panels-side `getAll()` convention on web (IDB) and mobile (SQLite).

  Closes the doctrine gap shipped by the consent-audit arc — the protocol type and durable persistence existed, but no surface answered "did I approve installing this medical skill?" without grepping the log file directly. `motebit skills audit` answers it. Operator-grade UI; per-skill timeline / federation-dispute flows are deferred until those consumers arrive.

  Adds `--event-type` flag (string) for filtering by `SkillAuditEvent` discriminator (`skill_trust_grant` / `skill_trust_revoke` / `skill_remove` / `skill_consent_granted`). Additive to the existing `--limit` and `--json` flags.

- 0e191ce: Add `/trust` slash command to the CLI's command registry.

  Surfaces the canonical 5-dimension trust-accumulation summary (memories + conversations + signed receipts + signed deletions + federation peers) computed by `cmdTrust` in `@motebit/runtime`. The same command was already registered on web, desktop, and mobile this session; the CLI registration closes the four-surface contract that `check-trust-slash-cross-surface` (drift-defense #82, landing this commit) locks in.

  Doctrine: `docs/doctrine/runtime-invariants-over-prompt-rules.md` § trust-accumulation visibility arc.

- 5ef2cac: Add `/welcome` onboarding slash command — Phase 1 of the onboarding arc.

  A calm one-message tour that names the three thesis pillars (persistent sovereign identity, accumulated trust, governance at the boundary) and points to universal slash commands every surface ships (`/trust`, `/memories`, `/forget`, `/help`). The thesis is now visible at multiple surfaces but discoverable only by typing slash commands the user doesn't yet know exist; `/welcome` is the forcing function that makes the architecture's accumulated state legible at first encounter rather than only on the third slash command the user thinks to type.

  `cmdWelcome` lives in `@motebit/runtime`'s shared command dispatcher, so the same tour fires on web/desktop/mobile/CLI. Surface-specific suggestions (`/cookies` on web, `/computer` on web+desktop) can be layered by each surface's slash handler as overlay — same pattern `/trust` uses for the web cookies dimension.

  Phase 2 (deferred): auto-fire `/welcome` on first-conversation via the existing `contextPack.firstConversation` flag. Today's ship is the on-demand discovery affordance.

  Doctrine: `docs/doctrine/runtime-invariants-over-prompt-rules.md` § trust-accumulation visibility arc.

- ac622b6: Operator retention manifest, browser-verified, embedded in the Activity panel. Activity (`d5e66e34`'s deletion choke + `eb10bac6`'s timeline panel) shows what the motebit DID. The retention widget shows what the operator PROMISED — the second axis of sovereignty visibility. Together they're the pair: the operator's signed retention claim is re-verified in the browser without trusting the relay, and the user's motebit's actual signed-deletion log sits below it.

  The verifier (`verifyRetentionManifest`) was shipped at `fda8dd08` (phase 6a of the retention doctrine). The relay has been serving the signed JSON at `/.well-known/motebit-retention.json` ever since, with operator pubkey at `/.well-known/motebit-transparency.json`. No surface rendered them. This commit closes that.

  Cross-surface controller in `@motebit/panels` (`createRetentionController`, `summarizeRetentionCeilings`, `RetentionVerification`) — same Layer 5 BSL pattern. Two-fetch coordination (transparency manifest first for the key, then retention manifest for the body), verifier dispatch, discrete verification status (`idle | loading | verified | invalid | unreachable`). `summarizeRetentionCeilings` projects the manifest's per-store `mutable_pruning` shapes into a single per-sensitivity table sorted strictest-first, taking the worst-case ceiling across all stores that hold each tier.

  Web embeds it as a header block inside the Activity panel, above the filter chips. `@motebit/encryption` re-exports `verifyRetentionManifest` (matching the established `verifySkillBundle` pattern) so apps consume product vocabulary, not protocol primitives. Drift gate `check-app-primitives` enforces the layering.

  11 controller tests covering verification status state machine (verified / invalid / unreachable / loading), error paths (transparency null, retention null, fetch throws, verifier throws), summary projection (sort order, multi-store strictest-ceiling, ignore non-mutable_pruning shapes).

  Mobile + desktop will mount the same controller as a follow-up — the panels CLAUDE.md drift-gate idiom applies.

- c264a16: Self-test affordance — third leg of the sovereignty-visible trifecta. Activity (`eb10bac6`) shows what the motebit DID; Retention (`ac622b64`) shows what the operator PROMISED; this commit ships the third axis: **the user can probe that the protocol's security boundary still holds.** One click, green/red receipt, every surface.

  `cmdSelfTest` (the canonical adversarial-onboarding probe per `CLAUDE.md` "Adversarial onboarding") submits a self-delegation task through the live relay, exercising the real device-auth + audience-binding + sybil-defense flow production agents use. It's run once on every onboarding today, but the result was logged to console and never surfaced. The user couldn't ask "is my motebit still secure?" without `console.log` — until now.

  Cross-surface controller in `@motebit/panels`:

  ```ts
  const ctrl = createSelfTestController({
    runSelfTest: () => app.runSelfTestNow(),
  });
  ctrl.subscribe(setState);
  ctrl.run(); // kicks off the probe; concurrent calls coalesce.
  // state.status: idle | running | passed | failed | task_failed | timeout | skipped
  ```

  Discrete status state machine, idempotent under concurrent clicks, `selfTestBadgeLabel(status)` projection so every surface renders the same calm-software badge. Adapter throws are caught and projected into `failed` with the error in `summary` — surfaces never see a rejected promise.

  Each surface ships:
  - **Web** (`apps/web/src/web-app.ts`): `runSelfTestNow()` public method that mints `task:submit` token, calls `cmdSelfTest`, returns the structured result.
  - **Desktop** (`apps/desktop/src/index.ts`): same shape, dynamic-imports `@tauri-apps/api/core` for `invoke`, fetches device keypair, mints token.
  - **Mobile** (`apps/mobile/src/mobile-app.ts`): same shape against `await getSyncUrl()` + `createSyncToken("task:submit")`.
  - All three Activity panels render a "Run security self-test" button with status badge below the retention summary, inside the existing retention block. Inline summary surfaces failure hint when relay returns 401 ("device may not be registered") / 402 ("fund the agent's budget") / etc.

  Drift gate `check-panel-controllers` (#33) extends with `self-test` family — any surface that ships the button but bypasses the controller fails CI. Same shape as the existing `activity` + `retention` enforcement.

  10 controller tests covering state machine (idle → running → terminal), adapter throw → `failed` projection, hint + httpStatus passthrough, concurrent-call coalescing, subscribe/dispose lifecycle, badge label projection.

  The trifecta on every surface, locked by gate, demo-ready.

- d5e66e3: Sovereign deletion now exits through the privacy-layer choke point on every surface. Pre-fix only desktop's UI memory-delete actually called `runtime.privacy.deleteMemory(..., "user_request")` — every other path (`/forget` slash command, web + mobile + spatial UI memory-delete, and user-driven conversation deletion across all surfaces) bypassed via `runtime.memory.deleteMemory(...)` or the storage adapter's `deleteConversation(...)`, producing silent erasures with no signed `mutable_pruning` cert, no `consolidation_flush` cert per message, no `delete_*` audit row, and no `DeleteRequested` event.

  This change ties the user-driven axis of `docs/doctrine/retention-policy.md` together: `runtime.privacy.deleteConversation(id, "user_request")` lands as a sibling to `runtime.privacy.deleteMemory`, both emit `DeleteRequested` (intent) before signing (completion receipt) and erasing (decision 7 — physical erase, not tombstone). The runtime's `deleteConversation` wrapper became `async` and routes through the same choke; CLI's `/forget` and the `runtime.commands.cmdForget` slash-tool both signed-deletes now. Desktop's legacy fallback to `runtime.memory.deleteMemory` on privacy-layer failure was removed — privacy failure now surfaces as "delete failed, retry" rather than producing an unsigned, unaudited erase.

  Drift gate `check-deletion-routes-through-privacy` (invariant #75) locks the contract: `<receiver>.memory.deleteMemory(` and `<receiver>.eraseMessage(` are forbidden outside the privacy layer, consolidation cycle, and storage-adapter implementation sites. Future surfaces cannot drift back into bypass.

  ```ts
  // before — silent on web / mobile / spatial / cli
  await runtime.memory.deleteMemory(nodeId);

  // after — signed, audited, event-logged on every surface
  await runtime.privacy.deleteMemory(nodeId, "user_request");

  // new — conversations get the same contract
  await runtime.deleteConversation(conversationId);
  // → DeleteRequested event, one consolidation_flush cert per message,
  //   per-row erase, conversation row drop, delete_conversation audit
  ```

### Patch Changes

- 748e784: Internal: widen `makeAuditSink` in `motebit skills install/list/...` subcommands to accept the broader `SkillAuditEvent` union (now including `skill_consent_granted` from the consent-gate arc). The body still writes the JSON-serialized event verbatim to `~/.motebit/skills/audit.log`, so any consumer that consumed the prior `SkillTrustGrantEvent`-only stream sees the new variant as just another event line — no log-format break, no behavior change. Companion to the protocol-side widening shipped in `cfa3d42d`.
- b9e721e: Add explicit `case "trust":` + `case "welcome":` arms in the CLI REPL slash-command dispatcher (`apps/cli/src/slash-commands.ts`). Both delegate to `trySharedCommand` (same path the `default` arm uses for shared-runtime commands), but the explicit dispatch satisfies the CLI's `command-registry` test that pins every COMMANDS registry entry to a corresponding switch case. Functionally identical to the prior default-arm fallback; no runtime behavior change.

  Caught by pre-push principal review of the 36-commit session arc — the registry-pin test surfaced when `pnpm test` ran (the drift-defense gates passed because they don't include unit tests).

- 18e978a: Internal: re-route `NodeFsSkillStorageAdapter` + `resolveDirectorySkillSource` imports through `@motebit/skills/node-fs` instead of the top-level `@motebit/skills` entry. The CLI's runtime / slash-commands / `motebit skills *` subcommands all consume the same Node-fs adapter; the import path move is mechanical, no behavior change.

  Why the entry-point split: `@motebit/skills`'s top-level index re-exported the Node-fs adapter, which destructures `node:fs` eagerly at module evaluation. Tree-shaking handles it in production builds, but vite dev mode evaluates ES modules eagerly — any browser-side consumer that imports `SkillRegistry` from the top-level entry triggered a `node:fs` stub access and crashed the page before the renderer's animation loop started. The hot-fix splits the package so the bare entry is browser-safe and Node-fs ships behind `/node-fs`. CLI is the only published consumer affected; the rest of the consumers are private workspace packages.

## 1.3.0

### Minor Changes

- c332fce: `motebit smoke reconciliation` — operator-runnable end-to-end probe that asserts the treasury reconciliation loop is enabled, fresh (last cycle within 30 min), and reporting consistent state. Master token required; exits non-zero on `stale` or `drift` verdicts so it slots into CI / cron without ceremony.

  Five terminal verdicts: `healthy`, `stale`, `drift`, `no_cycles_yet` (recent boot, no failure), `loop_disabled` (testnet relay or mainnet without `X402_PAY_TO_ADDRESS`, no failure). Canonical `verdict=...` output for grep.

  Complements the free `Treasury reconciliation` probe in `motebit doctor` — same five branches, but `doctor` is read-only and degrades for non-operators while `smoke reconciliation` is hard-failing and operator-required. Sibling-but-distinct primitive vs the deposit-detector — canonical doctrine in `packages/treasury-reconciliation/CLAUDE.md` Rule 1.

  The paid-flow companion (`motebit smoke x402` — buyer/worker settlement that gives reconciliation a non-zero `recorded_fee_sum_micro` to observe) is a future deliverable; this changeset ships the read-side validation that the paid flow's `--verify-reconciliation` step will eventually call.

- b30cd40: `motebit smoke x402 [--mainnet]` — paid-flow end-to-end probe. Sibling of `motebit smoke reconciliation`: where reconciliation validates the read side (loop is observing correctly), this validates the write side (a real settlement actually flows through every layer).

  In-process: bootstraps two fresh motebit identities (buyer + worker) + two fresh EVM EOAs (`viem`'s `generatePrivateKey()`), persists the EOAs to `~/.motebit/smoke-x402-{buyer,worker}-eoa.txt` (mode 0600), posts a paid listing with the worker's pay-to address, drives the buyer's task POST through `@x402/fetch` (the 402 → sign → resubmit dance handled by Coinbase's official x402 client), constructs a signed Ed25519 ExecutionReceipt via `signExecutionReceipt`, posts it to `/agent/:workerId/task/:taskId/result`, and polls the task surface until `status=completed` confirms the relay wrote a `relay_settlements` row.

  Defaults to Base Sepolia (testnet, free, faucet-funded). `--mainnet` switches to Base mainnet via the relay's CDP facilitator and costs ~$0.0105 USDC per run; first-run mainnet exits cleanly with funding instructions for the auto-generated buyer EOA so operators don't half-spend against an unfunded address.

  Adds `@x402/fetch` + `viem` direct deps; bumps `@x402/core`/`@x402/evm`/`@x402/hono` to ^2.11.0 to keep the version family aligned (prevents private-property-incompatibility errors between hoisted x402-core copies).

  Pairs with `motebit smoke reconciliation` for full-loop validation: run x402 to drive a settlement, wait one reconciliation interval, run reconciliation to verify the cycle observed the new fee. The two together exercise the entire economic loop end-to-end on a live relay.

### Patch Changes

- 3e8fb9c: `motebit doctor` — new `Treasury reconciliation` probe surfaces relay-side reconciliation-loop liveness. Catches the silent failure mode where the loop has stopped firing (a dead loop emits no logs, so the loop itself can't surface the problem). Read-only, free, no money cost.

  Operator-side concern, gracefully degrades for non-operators: with `MOTEBIT_API_TOKEN` set the probe reports healthy / stale / disabled / drift-detected; without a master token it reports `skipped — operator-only check`. Stale threshold is 30 min (2× the loop's default 15-min cadence).

  Sibling-but-distinct primitive vs the deposit-detector — canonical doctrine in `packages/treasury-reconciliation/CLAUDE.md` Rule 1. The probe is the doctor-level partner to the runtime alert (`treasury.reconciliation.drift` structured log) and the admin endpoint (`GET /api/v1/admin/treasury-reconciliation`).

- f8842ad: `motebit smoke reconciliation` review pass: extracted `SMOKE_STALE_THRESHOLD_MS` (= 30 min) to a top-level named constant since the same value is referenced by `motebit doctor` and named as a contract in `docs/doctrine/treasury-custody.md` § Phase 1 step 7. Added two tests for non-2xx HTTP responses (401 wrong token, 500 server error) — previously only the network-rejection path was tested. No functional change.
- 4e4b758: `motebit smoke x402` principal-engineer review fix: the settlement-polling step at `assertSettlementLanded` was minting tokens with `aud: "admin:query"` (the bootstrap-time fallback) and re-using them for `GET /agent/:id/task/:taskId` polls. That endpoint requires `aud: "task:query"` (services/relay/src/tasks.ts:2147) — every poll would have 401-failed against a real relay and the smoke would have produced a misleading "settlement did not land within 60s" timeout instead of the audience-mismatch error.

  Fixed by minting a fresh per-call-site token for each audience boundary instead of pre-minting and re-using a single bootstrap-time token. Removed the unused `signedToken` field from the internal `BootstrappedMotebit` shape, since per-audience minting is now uniform across listing/task-submit/task-result/task-query.

  Also captures the last non-2xx HTTP body in the polling timeout error so future failures distinguish auth issues from settlement-pipeline stalls.

  No surface-level CLI change; pure correctness fix on the wire-format contract with the relay.

## 1.2.0

### Minor Changes

- 4dbca3e: `motebit federation mesh <url1> <url2> ...` — pair-wise peer N relays.

  Generalizes the K4 staging mesh stopgap (`scripts/staging-federation-mesh.mjs`, deleted) to any N≥2. Each pair uses the same `/peer/propose` self-mode + `/peer/confirm` flow as `motebit federation peer <url>`, refactored into a private `runPeerHandshake` helper consumed by both. Per-pair failure isolation: a single failed handshake is reported in the summary, not a fatal abort — operators bringing up federation meshes need to see the full pair-grid status, not stop at the first transient hiccup.

  ```text
  $ motebit federation mesh https://r1 https://r2 https://r3
  Mesh-peering 3 relay(s) — 3 pair handshake(s):

    ✓ r1 ↔ r2
    ✓ r1 ↔ r3
    ✓ r2 ↔ r3

  3/3 pair(s) active.
  Mesh established. Verify with `motebit federation peers` on each relay.
  ```

  `spec/dispute-v1.md` §6.2 + §6.5 require ≥3-peer quorum for adjudication, so N=4 is the single-operator floor (each leader sees 3 others). N=3 fails the floor — each leader would see only 2 others, and §6.5 forbids self-adjudication when defendant.

  `docs/operator/federation-live-test.md` updated to invoke the CLI command instead of the deleted script.

- 15a0d99: `motebit federation peer-remove <peer-url>` — packaged un-peering primitive.

  Sibling to `motebit federation peer <url>`. Closes the operator-onboarding gap where un-peering required ssh into the source relay, sqlite3 against `relay_identity` to extract the private key, ad-hoc Ed25519 sign of the raw `relay_motebit_id` bytes, then a curl POST to the target's `/peer/remove` — the HTTP-with-DB-keys recipe `cli_peer_remove_followup` flagged.

  Two HTTP calls under the hood:

  ```text
  1. Admin-authed GET to OUR relay's signing oracle:
     GET /api/v1/admin/federation/peer-removal-signature
     → { relay_id, signature }   (our relay signs its own relay_motebit_id raw bytes)

  2. Unauth'd POST to the PEER's /federation/v1/peer/remove with that
     { relay_id, signature } — the signature itself is the auth.
  ```

  The new oracle endpoint is admin-authed, NOT a public self-mode (mirror of `/peer/propose` self-mode). That call was deliberate: `/peer/propose` self-mode is safe because the existing handler already signs `(relay_id, nonce)` for any unauth'd caller — self-mode adds no new oracle. `/peer/remove` takes a signature over the BARE `relay_id` (no nonce, no suite-binding), so a public self-mode would create a replayable artifact: any HTTP caller could fetch this and POST it to every known peer, federation-DoS'ing the relay. Auth required.

  Wire-format `/federation/v1/peer/remove` is unchanged; only the operator-side affordance is new.

- 70c7909: Skills phase 2 — operator-gated script execution via `motebit skills run-script <skill> <script-name> [args...]`.

  Closes the `spec/skills-v1.md` §10 + §13 gap where `scripts/` files were stored at install but never executable. The directory layout IS the quarantine (no auto-execution path exists); each invocation is gated through the canonical operator approval queue (`SqliteApprovalStore` from `@motebit/persistence`) — same store the existing `motebit approvals list/show/approve/deny` surface reads. Per-script invocation creates a row at `RiskLevel.R3_EXECUTE` with `tool_name: "skill.script:<skill>/<script>"`.

  ```text
  $ motebit skills run-script my-skill build.sh --release
    Skill script execution requested
    Skill:        my-skill
    Script:       build.sh (412 bytes)
    Args:         --release
    Approval ID:  appr-skill-lq8r…

    Approve execution? [y/N] y
    ↳ ./build.sh runs with stdio inherited; exit code passes through
  ```

  Interpreter detection: shebang takes precedence (POSIX `#!` line); fallback by extension (`.js`/`.mjs`/`.cjs` → `node`, `.py` → `python3`, `.sh`/`.bash` → `bash`, `.rb` → `ruby`); reject if neither resolves so the audit row's approval doesn't grant execution of an opaque format. `--auto-approve` (or `MOTEBIT_AUTO_APPROVE=1`) skips the prompt for scripted/CI use but STILL records the approval row pre-resolved for audit.

  Drift gate `check-skill-script-uses-tool-approval` (invariant #69) catches any TS file that reads bytes from a skill's `scripts/` tree, imports `node:child_process`, and calls a spawn primitive but never invokes `approvalStore.add(...)`. Heuristic gate (lexical co-occurrence within a single file); `// eslint-disable check-skill-script-uses-tool-approval` near the spawn site escapes a known false positive. Effectiveness probe in `check-gates-effective.ts` plants a fixture that bypasses the approval store; the gate fires.

  AI-callable scripts as registered tools (the runtime exposes `skill.script:*` to the AI's tool catalog with the same approval gate) is deferred to phase 2.5 — bigger surface (tool registration + args schema + per-tool MCP-style description).

- 9b4a296: Add agentskills.io-compatible procedural-knowledge runtime per `spec/skills-v1.md`.

  Skills are user-installable markdown files containing procedural knowledge — when to use a tool, in what order, with what verifications. Open standard from Anthropic adopted across Claude Code, Codex, Cursor, GitHub Copilot. This release layers motebit-namespaced extensions on top of the standard frontmatter, ignored by non-motebit runtimes.

  **`@motebit/protocol`** — adds wire types for the new skill artifacts:

  ```text
  SkillSensitivity            "none" | "personal" | "medical" | "financial" | "secret"
  SkillPlatform               "macos" | "linux" | "windows" | "ios" | "android"
  SkillSignature              { suite, public_key, value }
  SkillHardwareAttestationGate { required?, minimum_score? }
  SkillManifest               full parsed frontmatter
  SkillEnvelope               content-addressed signed wrapper
  SKILL_SENSITIVITY_TIERS, SKILL_AUTO_LOADABLE_TIERS, SKILL_PLATFORMS  frozen const arrays
  ```

  **`@motebit/crypto`** — adds offline-verifiable sign/verify pipeline using the `motebit-jcs-ed25519-b64-v1` suite (sibling to execution receipts, NOT W3C `eddsa-jcs-2022`):

  ```text
  canonicalizeSkillManifestBytes(manifest, body)  -> Uint8Array
  canonicalizeSkillEnvelopeBytes(envelope)        -> Uint8Array
  signSkillManifest / signSkillEnvelope
  verifySkillManifest / verifySkillEnvelope (+ Detailed variants)
  decodeSkillSignaturePublicKey(sig)              -> Uint8Array
  SKILL_SIGNATURE_SUITE                           const
  ```

  **`motebit`** (CLI) — adds the user-facing surface:

  ```text
  motebit skills install <directory>
  motebit skills list
  motebit skills enable | disable <name>
  motebit skills trust | untrust <name>
  motebit skills verify <name>
  motebit skills remove <name>
  /skills                       (REPL slash — list with provenance badges)
  /skill <name>                 (REPL slash — show full details)
  ```

  Install is permissive (filesystem record, sibling to `mcp_trusted_servers` add); auto-load is provenance-gated (the act layer). The selector filters by enabled+trusted+platform+sensitivity+hardware-attestation before BM25 ranking on description. Manual trust grants emit signed audit events to `~/.motebit/skills/audit.log` without manufacturing cryptographic provenance.

  Two new drift gates land alongside: `check-skill-corpus` (every committed reference skill verifies offline against its committed signature) and `check-skill-cli-coverage` (every public `SkillRegistry` method has a `motebit skills <verb>` dispatch arm).

  Phase 1 ships frontmatter + envelope + signature scheme + sensitivity tiers + trust gate + the eight subcommands + REPL slashes + drift gates + one signed dogfood reference (`skills/git-commit-motebit-style/`). Phase 2: `SkillSelector` wired into the runtime context-injection path, plus `scripts/` quarantine + per-script approval. Phase 3: signed `SkillLoadReceipt` in `execution-ledger-v1`. Phase 4: sibling-surface skill browsers + curated registry.

### Patch Changes

- d7dd911: Thread the local motebit's hardware-attestation score into the SkillSelector — published-runtime consumer half. Closes the documented-feature-doesn't-work gap where the bundled reference runtime hardcoded `hardwareAttestationScore: 0` regardless of what the local platform actually attested.

  **The gap.** Skills can declare `hardware_attestation: { required: true, minimum_score: X }` in their manifest per `spec/skills-v1.md` §4. The selector enforces: if `required && minimum_score > localScore` → skip. Until this ship, every surface hardcoded `localScore: 0`, so any skill demanding any positive score silently failed to load — even on hardware-attested devices. The four-ship HA infrastructure that landed across April was scoring OTHER agents (peers); the LOCAL motebit's own attestation never made it to the gate.

  **What ships.** `buildCliSkillSelectorHook` (in `apps/cli`, the published `motebit` runtime's CLI surface) now takes a `getHardwareAttestationScore: () => number` callback and reads it per-turn. The runtime-factory wires the closure to `runtime.getLocalHardwareAttestationScore()` and after construction calls `runtime.setLocalHardwareAttestationClaim({ platform: "software" })` — the truthful sentinel for a Node process with no hardware-attestation channel. Score resolves to 0.1 — distinguishes "agent honestly declared no-hardware" from "agent made no claim at all", per `docs/doctrine/hardware-attestation.md`. Skills declaring `minimum_score: 0.1` (a software-OK gate) now load on `motebit`; skills declaring `0.5+` still skip — correct behavior for a Node-process binary with no hardware-attestation channel.

  `apps/cli` tests pass through unchanged (the new score is read from the runtime each turn). Runtime engine API ships in the sibling `@motebit/runtime` changeset (`local-hardware-attestation-score-ignored.md`).

- 3f04703: Privacy doctrine — `/sensitivity [<level>]` slash command on the published `motebit` runtime (CLI surface). Closes the "code without UX" gap left by sensitivity-routing v1+v2: the runtime engine API exists (`setSessionSensitivity` / `getSessionSensitivity`), the gates fire correctly (`SovereignTierRequiredError` on AI calls + outbound tool dispatch), but until this ship no surface let users actually elevate the tier. Session sensitivity stayed pinned at `"none"` everywhere — gates were unreachable from any user action.

  **Surface symmetry:** all four surfaces (cli / desktop / mobile / web) ship the same affordance with surface-native semantics:
  - `/sensitivity` — show current tier
  - `/sensitivity status` — same
  - `/sensitivity none|personal|medical|financial|secret` — set tier
  - Invalid tier → usage hint with current tier inline

  **Calm-software-doctrine compliant.** Silent on default (no toast on status); single system-message line on elevation explaining the consequence ("Session elevated to medical — outbound tools and external AI will fail-close until you switch to a sovereign provider"). No popups, no nagging, no double-confirmation — the user typed the command, the gate is in effect.

  `apps/cli` implementation: added entry to `args.ts` `COMMANDS` list and dispatch case in `slash-commands.ts`. Reads/writes through `runtime.getSessionSensitivity` / `setSessionSensitivity` directly. Desktop/mobile/web halves ship in the sibling `sensitivity-affordance-slash-command-ignored.md` changeset.

  The full sensitivity-routing arc is now end-to-end: doctrine claim → runtime engine API → gate enforcement (AI + outbound tools) → drift defense → user surface. No surface forks the dispatch; every surface routes through the same canonical setter.

- 4ed47f4: Privacy doctrine — sensitivity-aware AI routing v1, published-runtime consumer half. Closes the documented-but-not-enforced invariant where CLAUDE.md asserts "Medical/financial/secret never reach external AI" while no code path actually gated provider calls on session sensitivity.

  `apps/cli` (the published `motebit` runtime's CLI surface) calls `runtime.setProviderMode(cliConfigToUnified(config).mode)` at boot. The unified config already classifies the user's `--provider` choice; surfacing it on the runtime engine is just plumbing. Users running `--provider local-server` can now elevate session sensitivity to medical/financial/secret and have the gate pass. Users running `--provider anthropic|openai|google` at elevated sensitivity get a fail-closed `SovereignTierRequiredError` with a clear "switch to on-device" message before any bytes leave.

  `scripts/check-sensitivity-routing.ts` — drift gate (#65) enforcing every method in `motebit-runtime.ts` that calls `runTurn` / `runTurnStreaming` MUST call `this.assertSensitivityPermitsAiCall()` first. Catches the doctrine drift class — adding a new external-AI entry point that skips the gate is a CI failure, not a silent privacy leak.

  **Auto-classification deliberately deferred.** v1 is explicit-elevation only: surfaces escalate via `setSessionSensitivity` when the user toggles a "medical mode" UI affordance, types `/sensitivity medical`, or otherwise marks the session. LLM-driven detection of medical/financial/secret signals in user text is a UX decision that deserves its own deliberation — explicit elevation is honest about what the runtime knows now.

  Runtime engine API ships in the sibling `sensitivity-routing-v1-ignored.md` changeset.

- 34c73ca: Replace inline `require("node:os")` with a top-of-file `import * as os from "node:os"` in `runtime-factory.ts`. Pre-push lint surfaced four errors (`no-require-imports` + `no-unsafe-*`) on the CommonJS-style require — ESM imports keep the type info and pass the published-package-source eslint preset.
- 57c0e45: Skills v1 phase 2: wire `SkillSelector` into the runtime context-injection path so installed skills actually inject per-turn (spec/skills-v1.md §7).

  **`@motebit/sdk`** — adds the developer-contract surface for the runtime ↔ skill-runtime adapter boundary:

  ```text
  SkillInjection         { name, version, body, provenance }
  SkillSelectorHook      { selectForTurn(turn) -> Promise<SkillInjection[]> }
  ContextPack            new optional `selectedSkills` field
  ```

  The `SkillSelectorHook` is the abstraction the runtime binds to. Surfaces (CLI / desktop / mobile) provide concrete implementations behind this interface; the runtime stays unaware of the BSL `@motebit/skills` package per the adapter-pattern doctrine.

  **`motebit`** (CLI) — wires `NodeFsSkillStorageAdapter + SkillRegistry + SkillSelector` behind the `SkillSelectorHook` interface. Each turn the runtime calls `selectForTurn(text)`; the hook reads `~/.motebit/skills/` fresh (so `install`/`trust`/`remove` propagate without restart), runs the BM25-ranked selector with `sessionSensitivity: "none"` and `hardwareAttestationScore: 0` defaults appropriate to the CLI today, maps the result to `SkillInjection[]`, and returns top-K. `process.platform` maps to `SkillPlatform` for the OS gate.

  Selected skill bodies inject into the system prompt as labeled blocks per spec §7.3:

  ```text
  [skill: git-commit-motebit-style@1.0.0 — verified]
  <body>
  ```

  Verified skills get `verified` tag; operator-attested unsigned skills get `operator-trusted (unsigned)` tag — the agent sees provenance posture and can factor it into reasoning.

  Fail-closed: a hook that throws is logged via `runtime._logger.warn("skill_selector_failed", ...)` and treated as an empty result. Selector failures never block the AI loop.

  Phase 2 remaining work: `scripts/` quarantine + per-script approval (deferred until a skill bearing scripts/ ships; will use the existing tool-approval gate per the saved project memory). Phase 3: signed `SkillLoadReceipt` in `execution-ledger-v1`.

- 3dd5c54: Update phase 2 ai-core prompt-test fixtures to include the new `score` and `signature` fields on `SkillInjection` (added in phase 3). No behavior change — the prompt builder still ignores both fields, the renderings asserted by the tests are unchanged.
- 2a48142: Skills v1 phase 3: per-skill audit entries in the execution ledger (spec/skills-v1.md §7.4).

  Every skill the runtime's `SkillSelector` pulls into context now produces one `EventType.SkillLoaded` event-log entry, immediately after the selector returns and before the AI loop receives the system prompt. The audit trail lets a user prove later: _"the obsidian skill ran on date X with this exact signature value at session sensitivity Y."_

  **`@motebit/protocol`** — adds the wire-format type and event:

  ```text
  SkillLoadPayload  { skill_id, skill_name, skill_version, skill_signature,
                      provenance, score, run_id?, session_sensitivity }
  EventType.SkillLoaded
  ```

  **`@motebit/sdk`** — extends `SkillInjection` with two audit-only fields the runtime threads into the ledger entry:

  ```text
  SkillInjection.score      BM25 relevance — surfaces selection rationale
  SkillInjection.signature  Envelope signature.value — content-addressed pointer
                            to the exact bytes loaded; empty for trusted_unsigned
  ```

  The AI loop's prompt builder ignores both fields (rendering stays unchanged). They ride only into the `SkillLoaded` event payload.

  **`motebit`** (CLI) — runtime-factory's hook now passes `score` + `signature` through from the BSL `SkillSelector` result.

  Best-effort emission: a failed `eventStore.append` is logged via `runtime._logger.warn("skill_load_event_append_failed", ...)` and the AI loop proceeds. Audit absence (skill loaded without matching event) is preferable to a turn blocked on a transient storage error.

  Skill_signature audit utility: a stale ledger entry whose signature does not resolve in the current registry is itself a useful signal — the skill was re-signed (legitimate update) or removed (less common). Both provable from the audit trail without retaining the original bytes.

  Wire-schema artifact: `spec/schemas/skill-load-payload-v1.json` ships under Apache-2.0 alongside the existing skills schemas.

  4 new runtime tests cover: emit-with-payload, empty-selector, selector-throw (loop continues), no-hook-wired. 683/683 runtime, all 54 drift gates green.

- a1077e9: Drop the redundant default `name` field in the `makeSummary` test helper for the new SkillsController test suite. The helper signature already requires `overrides.name`, so the inline default `name: "placeholder"` was unreachable and tripped TS2783 ("'name' is specified more than once, so this usage will be overwritten") under tsc — runtime semantics unchanged, tsc-strict was the only rejector.
- 4d6dd80: Skills v1 phase 4.1: surface-agnostic `SkillsController` in `@motebit/panels`. State + actions for the cross-surface skills panel (browse / install / enable-disable / trust-untrust / verify / remove / search / detail-view) — the foundation for desktop / mobile / web renderers in subsequent slices (4.2 / 4.3 / 4.4).

  The controller follows the established `@motebit/panels` pattern: one adapter the host implements, one state shape, one controller exposing `subscribe + actions + getState + dispose`. Zero internal deps preserved — wire-format types (`SkillSensitivity`, `SkillPlatform`, `SkillProvenanceStatus`) are inlined to avoid layer promotion against `@motebit/protocol`. The host wires its `SkillRegistry` instance into the adapter; the controller is registry-unaware.

  ```text
  SkillsPanelAdapter      listSkills | readSkillDetail | installFromSource |
                          enableSkill | disableSkill | trustSkill | untrustSkill |
                          removeSkill | verifySkill
  SkillsController        refresh | install | enable-disable | trust-untrust |
                          removeSkill | verifySkill | selectSkill | setSearch |
                          filteredSkills | dispose
  SkillSummary            list-row payload (frontmatter + state, no body bytes)
  SkillDetail             detail-view payload (summary + body + author/category/tags)
  ```

  Optimistic state mutations:
  - `enable / disable` flip `enabled` locally without a full refresh (cheap, immediate UX feedback).
  - `trust / untrust / remove` trigger a full refresh — provenance status recompute lives on the registry side, not the panel.
  - `verifySkill` mutates only the affected row's `provenance_status` (no full refresh).
  - Removing the currently-selected skill clears `selectedSkill` automatically.

  Errors surface in `state.error` and leave previous-good state intact; the renderer decides toast vs system-message per surface doctrine. 21 new tests cover refresh / install / enable-disable / trust-untrust / remove / verify / selectSkill / setSearch / dispose / error paths. 132/132 panels tests green.

  Phase 4 remaining: 4.2 (desktop renderer), 4.3 (mobile renderer + ExpoFsSkillStorageAdapter), 4.4 (web renderer + IndexedDBSkillStorageAdapter or relay-mediated browse), 4.5 (`motebit/awesome-skills` curated registry).

- 2ae06ab: Add `motebit skills publish <directory>` — sign a skill with the user's CLI identity key, write back the signed `SKILL.md` + `skill-envelope.json` byte-stable, and POST the bundle to the relay-hosted registry's `/api/v1/skills/submit` endpoint. Closes the author-side loop opened by phase 4.5a (`spec/skills-registry-v1.md`).

  The publish flow is fail-closed in two places before going to the network:
  1. **Local re-verify after sign.** A tampered private key or a dependency drift in the signing chain surfaces as `Local re-verify failed after signing` rather than at the relay's 400.
  2. **Idempotent re-publish.** Re-running `publish` on the same directory with the same identity key produces byte-identical envelope + body, so the relay returns 200 (idempotent) instead of 409 `version_immutable`. Authors can re-run the command without bumping SemVer.

  Usage:

  ```text
  motebit skills publish skills/git-commit-motebit-style
  ```

  Output names the resolved address so the author can immediately install elsewhere:

  ```text
    published
    git-commit-motebit-style v1.0.0
    address:    did:key:z6Mk…/git-commit-motebit-style@1.0.0
    submitter:  did:key:z6Mk…
    content:    7f313f44…

    Install elsewhere with: motebit skills install did:key:z6Mk…/git-commit-motebit-style@1.0.0
  ```

  Also seeds a second motebit-canonical skill, `motebit-spec-writer`, at `skills/motebit-spec-writer/`. Procedural knowledge for drafting `motebit/<name>@<version>` specifications: header conventions, foundation-law markers, wire-format triple-sync (protocol type → zod schema → JSON Schema), drift-gate discipline. Build via `pnpm --filter @motebit/skills build-spec-writer-skill`.

  The reference corpus now ships two signed skills (`git-commit-motebit-style`, `motebit-spec-writer`) — operators can `motebit skills publish skills/<name>` against any deployed relay to seed the curated index.

  Drift gate `check-skill-cli-coverage` learns about network-side verbs: `publish` is intentionally not backed by a `SkillRegistry` method (it's a relay-client operation, not a local-disk one). Future network-side verbs add a one-line waiver in the gate's `INTENTIONAL_NON_REGISTRY_VERBS` set.

- 8bab218: Skills v1 phase 4.5a — CLI install via the relay-hosted registry.

  `motebit skills install` now accepts a relay address shape:

  ```text
  motebit skills install did:key:z6Mk…/example-skill@1.0.0
  ```

  The CLI fetches the bundle from the relay's `GET /api/v1/skills/:submitter/:name/:version` endpoint, re-verifies the envelope signature locally, asserts the relay-returned submitter matches the requested DID, then installs via the existing in-memory source path. Existing directory installs (`motebit skills install /path/to/skill`) are unchanged.

  The local re-verify is the trust boundary — the relay is a convenience surface, never a trust root. A tampering relay returns bytes that fail verification on the consumer.

  Spec: `spec/skills-registry-v1.md`.

- 556468d: Replace inner `switch (provenance_status)` with an if/else chain in `slash-commands.ts`. The provenance-status branches were being misclassified as fake slash commands by `command-registry.test.ts`, whose regex scans every `^\s+case "X":` pattern in the handler source. No behavior change — identical badges returned for the same statuses.

## 1.1.1

### Patch Changes

- 1502cfc: Internal: workspace-private `@motebit/api` package and `services/api/` directory renamed to `@motebit/relay` and `services/relay/` for naming coherence with the rest of the codebase (CLI command `motebit relay up`, doctrine docs, README, and the published container at `ghcr.io/motebit/relay`).

  Per `docs/doctrine/release-versioning.md`: "Patch = repaired promise. Same public contract, better implementation." The motebit CLI's commands, flags, exit codes, `~/.motebit/` layout, MCP server tool list, and federation handshake protocol are all unchanged. Only bundle-internal source organization moved — the inlined workspace package the tsup `noExternal: [/.*/]` config bundles into `motebit/dist/index.js` is now sourced from `services/relay/` instead of `services/api/`.

  Operators upgrading from `motebit@1.1.0` see no behavioural difference. No env vars, no flags, no commands, no DB layout, no protocol surface changed.

  The companion container release ships as `ghcr.io/motebit/relay:1.0.1` (cut as a `relay-v1.0.1` git tag in the same change). The relay's contract — HTTP endpoints, env vars, volume layout, federation handshake, wire formats — is byte-identical to `relay-v1.0.0` (which published only to the now-deprecated `ghcr.io/motebit/api` namespace). Only the registry pull URL and the OCI `image.title` label differ. Per the same release-versioning doctrine, "the dev contract moved is at most additive" — the registry path is not a contract break, and a major bump here would be a "phantom major" the doctrine explicitly warns against.

  Explicitly unchanged for separate operational migrations: Fly.io app names (`motebit-sync`, `motebit-sync-stg`, `motebit-sync-stg-b` — DNS+federation-peer cutover required), Prometheus metric prefix (`motebit_api_*` — would orphan historical time-series), all CHANGELOG entries (historical record), `docs/drift-defenses.md` (incident history).

## 1.1.0

### Minor Changes

- 454f329: Scaffolded agents are now self-contained, and `--direct` mode produces a minimal tool surface.

  A cold-walk of the published `create-motebit@1.1.2` against the README's "What you see:" block surfaced two architectural drifts that this changeset closes.

  **`create-motebit` — agent identity is local, not global.** The `--agent` scaffold path now writes the encrypted private key to `<agent>/.motebit/config.json` instead of the operator's global `~/.motebit/`. The scaffolded entrypoint pins `MOTEBIT_CONFIG_DIR=<agent>/.motebit` on the spawned `motebit serve` so the runtime reads THIS agent's identity, not whatever sits at the operator's path. The agent directory becomes portable: copy it to another machine, set `MOTEBIT_PASSPHRASE`, run. The identity-clobber gate moves from "global ~/.motebit has an identity" to "this agent dir already has its own .motebit/config.json" — same safety property, scoped correctly. `.gitignore` template now excludes `.motebit/` since it carries the encrypted key.

  **`motebit` — `CONFIG_DIR` honours `MOTEBIT_CONFIG_DIR`.** The runtime previously hardcoded `~/.motebit/`; it now reads `process.env["MOTEBIT_CONFIG_DIR"]` first and falls back to `~/.motebit/` when unset. Operator usage (`motebit relay up`, `motebit run`, etc.) doesn't set the env var, so behavior is unchanged for them. The scaffolded-agent flow above sets it explicitly.

  **`motebit` — `--direct` skips runtime-injected builtin tools.** `buildToolRegistry` previously registered ~12 builtins (memory, fs, web search, time, ...) regardless of mode. With `--direct`, the user has declared "no AI loop, run only my tools" — injecting builtins on top of that breaks the principle of least surprise and means a freshly scaffolded agent advertises a 12-tool MCP surface where the README claims 2. The factory now returns an empty registry when `config.direct` is true; the daemon's `--tools <path>` loader is the only thing that adds entries. Operator console doesn't pass `--direct`, so it keeps all builtins.

  **`create-motebit` — onboarding chain actually loads `.env` at runtime.** The scaffolded `package.json`'s `dev`/`start`/`self-test` scripts now use `node --env-file=.env` (Node ≥ 20.6 native, no dependency added). Without this flag, the `.env` file the user creates from `.env.example` was wallpaper — Node never read it, so `MOTEBIT_PASSPHRASE` set there never reached the runtime, decrypt failed, `motebit_task` stayed disabled. The `.env.example` template's `MOTEBIT_PASSPHRASE` field now leads with a `REQUIRED` comment naming the failure mode. Scaffold success message and the per-agent README's "First run" snippet both call out the passphrase step explicitly. Engines floor moved to `>=20.6.0` so npm warns at install time when Node is too old.

  **Existing 1.1.2-scaffolded agents continue to work** — their identity sits in `~/.motebit` and the runtime's fallback resolves there when the env var is unset. New scaffolds use the local pattern. The two coexist; no migration required for in-the-wild agents. (1.1.2-scaffolded agents that lacked the `--env-file=.env` flag will continue to expect `MOTEBIT_PASSPHRASE` in the shell rather than `.env` — same as before; this fix improves only newly-scaffolded agents.)

  **Migration note (motebit @ minor bump).** `--direct` mode previously exposed a runtime tool registry of ~12 builtins (memory, fs, web search, time, ...). That surface was an accident of `buildToolRegistry` running unconditionally — never documented in the README, never appeared in `--help`, never specified. `--direct` now returns an empty registry; the only tools an agent in direct mode sees are those it loaded explicitly via `--tools <path>`. If you were unwittingly relying on the old 12-tool surface, drop `--direct` to run with the full AI-loop runtime (which keeps all builtins, including write/exec tools when `--operator` is also set).

  **Verified end-to-end** with a _user-following-README_ cold-walk (no shell env exports beyond `MOTEBIT_PASSPHRASE` at scaffold creation; `cp .env.example .env`, edit passphrase value in `.env`, `npm run dev`): scaffold succeeds, `.motebit/` lands in the agent dir, global `~/.motebit/config.json` mtime untouched, `npm run dev` produces output that matches the README's "What you see:" block exactly:

  ```
  Identity: 019d...
  Tool loaded: fetch_url
  Tool loaded: echo
  Agent task handler enabled (direct mode — no LLM)
  Tools loaded: fetch_url, echo
  MCP server running on http://localhost:3100 (StreamableHTTP). 2 tools exposed.
  Policy: ambient mode.
  ```

  **`motebit` — self-sovereign agent registration finally works.** The relay's `/api/v1/agents/*` middleware always accepted two auth shapes: an operator master token, OR a self-signed device token verified against the agent's own registered public key (`audience: "admin:query"`). The `.env.example` claim "Anonymous agents can register and serve for free" was always architecturally correct — the implementation gap was that `daemon.ts` only sent `Bearer ${masterToken}` when a master token existed, never minting the self-signed alternative even though `createSignedToken` was already imported and used elsewhere in the same file (self-test, WebSocket auth). The fix is two coordinated steps the relay already supports: call `/api/v1/agents/bootstrap` first (unauthenticated, idempotent — registers the agent's `(motebit_id, device_id, public_key)` so the relay knows which key to verify against), then mint a 24h `admin:query` signed token and use it as Bearer for `/register` and the heartbeat setInterval. Operator master token, when present, still wins. Result: `Registered with relay: https://relay.motebit.com` lands on first run for every cold-walked scaffolded agent, no `MOTEBIT_API_TOKEN` required. The 24h expiry is wider than the per-call 5-min default to cover the heartbeat window; agents running longer than 24h need restart (or a follow-up to mint per-heartbeat tokens).

  **Three of three architectural claims now hold under the user-following-README cold-walk** — tools count, decrypt-success, relay-registration. The path from `npm create motebit my-agent --agent` → `cd my-agent && npm install` → `cp .env.example .env` → set `MOTEBIT_PASSPHRASE` → `npm run dev` produces output that matches the README's "What you see:" block exactly, with no relay 401, no decrypt-failed warning, no surplus runtime tools. Self-containment, self-sovereign auth, and minimal tool surface are all real properties of the v1 scaffold instead of partially-true ones.

## 1.0.1

### Patch Changes

- bda4de1: First-run UX repair: canonical signing-key resolver + actionable doctor probes.

  ## Why

  A live walkthrough of the golden path (`fund → delegate → settle`) on a real install surfaced that the CLI fails silently on every common first-run gap:
  - `~/.motebit/config.json` with no `cli_encrypted_key` (clobber, partial setup, fresh install) → `motebit balance` errors with "no relay URL", `motebit wallet` errors with "No private key found", `motebit fund` never gets that far. None of these messages tell the user what to do.
  - Identity not registered with the relay (`/agent/{id}/capabilities` → 404) → discovery, peer-trust pulls, and capability advertisement silently miss the user. Doctor reports all-ok.
  - `sync_url` missing from config → every economic flow short-circuits before its first network call. Doctor reports all-ok.
  - The same `if (config.cli_encrypted_key) { try / catch passphrase decrypt }` block was inlined across **five** call sites (register, daemon × 2, \_helpers, wallet) with subtly different error handling and prompt labels. Future contributors had no guard against adding a sixth.

  None of this was hypothetical — it's exactly what a live `motebit doctor; motebit fund 1.00` run produced on a real installed identity that had been through the 2026-04-25 config-clobber-refusal flow (`85fb31f0`).

  ## What ships

  ### `loadActiveSigningKey(config, options?)` — canonical signing-key resolver

  `apps/cli/src/identity.ts`. Single read site for `cli_encrypted_key` and the deprecated `cli_private_key`. Replaces five inline blocks; wires register, daemon (× 2), `getRelayAuthHeaders`, and `motebit wallet` through one helper.

  Resolution order:

  ```text
  1. cli_encrypted_key — passphrase from MOTEBIT_PASSPHRASE env or interactive prompt
  2. cli_private_key — legacy plaintext (deprecated since 1.0.0, removed at 2.0.0); warns on use
  ```

  **Defense the inline copies didn't have:** the helper re-derives the public key from the private bytes and verifies it byte-equals `config.device_public_key`. Fail-closed on mismatch. Inline copies would silently sign under the wrong identity — a downstream verifier rejecting the signature is an obvious failure, but signing as someone else is a silent one. The mismatch case is the load-bearing test.

  Sources NOT supported (deliberate):
  - **`~/.motebit/dev-keyring.json`.** Written by the desktop Tauri app's Keychain-failure fallback (`apps/desktop/src/identity-manager.ts:124`). Cross-surface keystore unification is a real architectural pass; a silent fallback chain is the wrong shape for it. The right shape is an explicit `IdentityKeyAdapter` per surface, same family as the storage adapter pattern. That's a separate commit.
  - **Raw private-key bytes from environment variables.** Sovereign identity is not an env-friendly secret — env leaks through shell history, CI logs, process inspection, debug dumps. The passphrase env IS supported because the on-disk ciphertext is the actual secret; the passphrase is a scrypt-stretching factor, not the secret itself.

  `IdentityKeyError` is a structured failure type carrying `kind` (`missing` / `decrypt-failed` / `malformed-private-key` / `public-key-mismatch`) and `remedy` (a one-line actionable next-step). Each call site catches the error and surfaces the remedy — `register` and `daemon` downgrade to unsigned / disabled with a warning that names the kind; `wallet` exits with the remedy printed; `_helpers.getRelayAuthHeaders` proceeds unauthenticated for read-only flows.

  ### `motebit doctor` — first-run actionable probes

  Pre-1.0 doctor checked structural readiness only (Node, sqlite, identity-id-present). All-green doctor + every economic flow failing was the wrong signal. The expanded doctor adds three probes that run unconditionally and three that run when `sync_url` is set:

  ```text
  Identity key         present + shape (cli_encrypted_key | cli_private_key | missing)
  Public key           device_public_key present + 32-byte hex
  Sync URL             configured in config or MOTEBIT_SYNC_URL env
  Relay reachable      GET /health/ready returns 2xx (5s timeout)
  Identity registered  GET /agent/:id/capabilities returns 200 (5s timeout)
  ```

  Each failure carries a concrete remedy: `restore from ~/.motebit/config.json.clobbered-{date}` (when a clobbered backup is detected on disk), `run motebit init`, `run motebit register`, etc. Probes are best-effort with timeouts so doctor stays unattended-friendly — a misconfigured URL or network failure doesn't hang the command.

  ### Promoted `getPublicKeyBySuite` to `@motebit/encryption`

  The helper needed to derive a public key from a private seed to verify the device-public match. Per `check-app-primitives` doctrine, apps consume product vocabulary (`@motebit/encryption`), not Layer-0 protocol primitives (`@motebit/crypto`). `getPublicKeyBySuite` was already exported from `@motebit/crypto`'s `signing.ts` re-exports; this commit re-exports it from `@motebit/encryption`'s barrel as the product-vocabulary pair to `generateKeypair` for "I have a private seed, give me the public."

  ## What's deliberately NOT in this commit
  - **Cross-surface keystore unification.** `IdentityKeyAdapter` interface across CLI / desktop / mobile / web. The dev-keyring fallback question feeds into this; the right answer is per-surface adapters with explicit type, not a fallback chain at any single read site. Separate architectural pass.
  - **Restoring Daniel's specific environment.** This commit fixes the code so that future first-run users hit `doctor` and see what to do. Daniel's existing `~/.motebit/config.json` still needs `cli_encrypted_key` restored from the clobbered backup (or a fresh `motebit init`); doctor now points at that exact remedy.
  - **Running real `motebit fund` / `delegate` / `settle`.** Those require Daniel's Stripe interaction and decrypted signing key; doctor's job is to surface gaps, not move money.

  ## Verification
  - 9 new unit tests in `identity-load-active-signing-key.test.ts` — happy path, env passphrase, legacy plaintext (with deprecation warn), missing key, wrong passphrase, public-key mismatch (fail-closed), skipped-mismatch escape hatch, malformed bytes, missing-public-key edge.
  - 3 boundary tests in `relay-auth-passphrase.test.ts` (rewritten to match new helper boundary): resolver invoked when no master token, master token shortcuts resolver entirely, resolver throw downgrades to unauthenticated.
  - All 199 CLI tests pass; all 42 drift defenses pass.
  - Live run on a real broken config produced two clear `FAIL` lines with correct remedies pointing at a clobbered backup that exists on disk and at `motebit register`.

  Operator-facing surface unchanged: subcommands, flags, exit codes, `~/.motebit/` layout, relay HTTP routes all preserve their 1.0.0 contract.

- 8c2426a: Add `motebit migrate-keyring` — recovery path that re-encrypts a plaintext `~/.motebit/dev-keyring.json` private key under a passphrase and writes it as `cli_encrypted_key` in `~/.motebit/config.json`.

  ## Why

  A live golden-path walkthrough turned up a class of users with a valid private key on disk under `~/.motebit/dev-keyring.json` (written by the desktop Tauri app's Keychain-failure fallback in `apps/desktop/src/identity-manager.ts:124`, or by older scaffold flows) but no `cli_encrypted_key` in `config.json`. The CLI's only response in this state was "no private key found" — the path of least resistance was to run the interactive setup again, which silently created a brand new identity and abandoned everything signed under the old `motebit_id`. That's the wrong escape valve for a sovereign-identity product whose moat is accumulated trust.

  A check on one real install surfaced **three motebit identities** in `~/.motebit/`, accumulated over a month — each one created because there was no recovery doctrine for "I have the key, I just don't have it where the CLI looks." The CLI was treating identity creation as cheap and recovery as undocumented. Inverted priorities.

  ## What ships

  `motebit migrate-keyring [--force]` does exactly one thing: takes the existing private key on disk, encrypts it under a passphrase you choose, and writes it as `cli_encrypted_key`. The current `motebit_id` is preserved. Nothing else changes.

  The load-bearing defense is **fail-closed on key/public mismatch**. Before encrypting, the subcommand re-derives the public key from the private bytes and verifies it byte-equals `config.device_public_key`. If they don't match, the dev-keyring belongs to a different identity than your config — silently binding it would produce signed artifacts under one motebit_id but with a private key for another (the silent-corruption case `loadActiveSigningKey` already defends against at the read path). The error explains the orphaned-key situation and points at three concrete next moves: remove the orphaned keyring, restore from a `~/.motebit/config.json.clobbered-*` backup, or run a fresh `motebit init`.

  Honors `MOTEBIT_PASSPHRASE` env for unattended / scripted use, matching the convention in `_helpers.getRelayAuthHeaders`, `register`, and `daemon`. Refuses to overwrite an existing `cli_encrypted_key` without `--force` (rotating the passphrase has a separate intent shape).

  After successful migration, the plaintext `dev-keyring.json` is overwritten with zeros and unlinked — leaving plaintext keys on disk after the encrypted version exists is a security regression.

  6 unit tests pin: happy path (migrate + remove plaintext), fail-closed on key/public mismatch (the load-bearing case — refuses to bind an orphaned key), refuses overwrite without --force, requires identity in config, refuses on passphrase mismatch, plus a sanity round-trip on `getPublicKeyBySuite` to catch suite-dispatch regressions that would silently break the match check.

  ## What this leaves on the table

  The deeper architectural smell behind the multi-identity drift — `motebit` (no args) silently creating a new identity when config is partial-but-not-empty, scaffold tools and operator tools sharing `~/.motebit/`, no doctor probe for "you have N orphaned identities" — is named in the original audit but not addressed here. That's a sibling pass.

- edced5e: Fix two production bugs surfaced by a live golden-path run.

  ## 1. CLI signed money-path requests with the wrong audience

  `apps/cli/src/subcommands/market.ts` — `handleBalance`, `handleFund`, `handleWithdraw` all called `getRelayAuthHeaders(config)` which defaults the signed-token audience to `"admin:query"`. The relay's `dualAuth` middleware (`services/api/src/middleware.ts:631-645`) requires per-route audiences:

  ```text
  GET  /api/v1/agents/:id/balance     → account:balance
  POST /api/v1/agents/:id/checkout    → account:checkout
  POST /api/v1/agents/:id/withdraw    → account:withdraw
  ```

  Result: **every `motebit balance / fund / withdraw` since 1.0.0 has failed with `401 AUTH_INVALID_TOKEN` against any relay running the dual-auth middleware**. The bug was invisible to `motebit doctor` (which doesn't call these routes) and to the published-package CI (which has no live-relay smoke). Caught only when running the full economic flow against a real relay.

  Fix: each call site pins its own aud. `handleFund` mints two tokens (one for `/checkout`, one for the balance-poll loop on `/balance`) since a signed token can only carry one aud.

  ## 2. Relay `/checkout` returned opaque 500 on Stripe errors

  `services/api/src/budget.ts:662` had zero error handling around the Stripe SDK call. Any thrown `StripeError` became `{"error":"Internal server error","status":500}` from Hono's default uncaught-exception handler — the actual Stripe message ("Your account cannot currently make live charges", "Your card was declined", etc.) only existed in fly.io logs. Operators of every motebit relay had to dig logs to debug their own users' fund flows.

  Fix: new `mapStripeError(c, ...)` helper (in `budget.ts`, top of file) catches Stripe SDK exceptions and returns a structured 502:

  ```json
  {
    "error": "STRIPE_ACCOUNT_NOT_ACTIVATED",
    "message": "Your account cannot currently make live charges.",
    "stripe_type": "StripeInvalidRequestError",
    "stripe_code": null,
    "status": 502
  }
  ```

  The motebit-shaped `error` code is mapped from common Stripe error patterns:

  ```text
  "cannot currently make live charges" → STRIPE_ACCOUNT_NOT_ACTIVATED
  StripeAuthenticationError             → STRIPE_API_KEY_INVALID
  StripeRateLimitError                  → STRIPE_RATE_LIMITED
  StripeConnectionError                 → STRIPE_CONNECTION_FAILED
  (everything else)                     → STRIPE_<TYPE>
  ```

  Per `services/api/CLAUDE.md` rule 14 — external medium plumbing speaks motebit vocabulary. Provider-shaped errors (Stripe's deep nested raw object) collapse here into a closed motebit shape. Server-side logs still capture the full Stripe response (request ID, headers) for operator debugging; the client never sees raw Stripe internals.

  The CLI side (`market.ts handleFund`) parses the new structured shape and prints both the motebit code and Stripe's human message. For `STRIPE_ACCOUNT_NOT_ACTIVATED` specifically, it adds a one-line pointer at the Stripe onboarding URL — the most common path to recovery.

  ## What this leaves on the table

  A drift defense that catches the audience-mismatch class of bug at lint time would be valuable — `check-aud-binding` could grep middleware aud strings, grep CLI aud strings, and require any motebit-signed POST to a route in the middleware list to use the matching aud. Filed as a follow-up; not in this commit because it requires walking Hono middleware definitions, which is non-trivial.

- 16e450b: `motebit` CLI now honors `MOTEBIT_PASSPHRASE` for relay-auth token minting.

  **Bump level**: patch. This is a repaired promise, not an expanded one — `MOTEBIT_PASSPHRASE` is a generic-sounding env var the user reasonably expects to work everywhere a passphrase is needed. The previous behavior (env var works for `--yes` and rotate/export/attest, silently ignored by relay-auth) was internal inconsistency, not a deliberate restriction. Fixing it brings behavior in line with the env var's documented role.

  Gap #6 from the 2026-04-25 first-time-user walkthrough. `getRelayAuthHeaders()` (the function that mints a signed device token when no `MOTEBIT_API_TOKEN` master token is present) called `promptPassphrase()` unconditionally — it didn't read `MOTEBIT_PASSPHRASE` the way every other unlock prompt in the CLI does. Result: any scripted use of `motebit credentials`, `motebit export`, `motebit attest`, etc. silently hung waiting on a hidden TTY prompt. The exact reproduction was running `MOTEBIT_PASSPHRASE=x npx motebit credentials` and watching it block on `Passphrase (for relay auth):` despite the env var being set.

  What changed:
  - `apps/cli/src/subcommands/_helpers.ts::getRelayAuthHeaders()` now reads `process.env["MOTEBIT_PASSPHRASE"]` before falling back to the interactive prompt. Same pattern as `apps/cli/src/index.ts:401`, `subcommands/rotate.ts:104`, `subcommands/export.ts:44`, `subcommands/attest.ts:97` — those already honored the env var; only `getRelayAuthHeaders` didn't.
  - The prompt label drops the `(for relay auth)` parenthetical and is now just `Passphrase: ` to match every other unlock prompt. The previous label implied a separate passphrase concept that doesn't exist — the relay-auth token is signed by the same Ed25519 private key encrypted under `cli_encrypted_key`, unlocked by the same passphrase the user set during `create-motebit`.
  - New `apps/cli/src/__tests__/relay-auth-passphrase.test.ts` regression test asserts: env var skips the prompt, no env var falls back to prompting with the new `Passphrase: ` label, and `MOTEBIT_API_TOKEN` master token shortcuts the passphrase path entirely (existing behavior preserved).

  Migration: scripts that piped a passphrase via stdin to `motebit` commands as a workaround for the silent prompt no longer need the workaround — set `MOTEBIT_PASSPHRASE` in the environment instead. Interactive use is unchanged except for the simpler prompt text.

  Architectural note for future readers: the auth strategy in `getRelayAuthHeaders` is a 2-tier fallback — `MOTEBIT_API_TOKEN`/`MOTEBIT_SYNC_TOKEN` master token first, signed device token second. The signed device token is JWT-shaped (5-minute expiry, audience-scoped) and minted from the local key. There is no third "relay auth secret" concept; that misimpression was created by the prompt label.

- 6c2f8f5: Add `@hono/node-ws` to runtime dependencies. The `motebit relay up` path imports `@motebit/api` (bundled via `tsup noExternal: [/^@motebit\//]`), which uses `@hono/node-ws` for WebSocket upgrades. The CLI's `tsup.config.ts` correctly marks it `external` (CJS-era init code that doesn't survive ESM bundling), but it was never declared as a runtime dependency of the `motebit` package itself.

  In a workspace dev environment, pnpm's hoisting resolved the transitive dependency through `services/api`'s declaration. On a fresh `npm install motebit`, the package tries to load `@hono/node-ws` and exits with `ERR_MODULE_NOT_FOUND` on first boot.

  Caught by `check-dist-smoke` (drift defense #12) on first push of the relay-up commit (`0e924976`) — exactly the regression class the gate was built for: a build that compiles clean but the dist binary crashes on startup. Same shape as the prior `@noble/hashes × @solana/web3.js` bundling break (2026-04-13).

  Fix: declare `@hono/node-ws@^1.3.0` in `apps/cli/package.json` dependencies, matching the version pin already used by `services/api`.

- 21875ed: Tighten the published-package README so the runtime/CLI distinction is precise, and align spec/package counts with reality.

  ## Why

  The `motebit` package is the bundled reference runtime — relay, policy engine, sync engine, MCP server, and wallet adapters inlined into a single binary. The CLI is its primary operator-facing surface, not the artifact itself. The prior README opener ("the motebit CLI is published as a binary") was an elegant one-sentence framing that read accurately to someone scanning, but understated what the package actually contains and slipped against the package's own description field ("Reference runtime and operator console").

  A reviewer pulling on the framing surfaced the imprecision in two rounds. Fixing it locally without auditing siblings would have left the published-artifact prose drifting from the npm metadata it ships beside, so the cleanup also re-checked counts and package-table coverage at the same time.

  ## What shipped
  - `apps/cli/README.md` — new "How it ships" section opens with `motebit` as the bundled reference runtime and reframes the CLI as one of its surfaces. Restates the public-promise sentence: subcommands, flags, exit codes, `~/.motebit/` layout, relay HTTP routes, and MCP server tool list — not the internal workspace package graph.
  - Root `README.md` — package table expanded from 7 rows to 11 so all four hardware-attestation Apache-2.0 leaves (`crypto-appattest`, `crypto-play-integrity`, `crypto-tpm`, `crypto-webauthn`) are visible alongside the rest of the published surface in one place. New "Versioning" section adjacent to "Licensing" makes the published-vs-private split explicit.
  - Spec count: `12` → `19` across root README (×4), `CLAUDE.md`, and `apps/docs/content/docs/operator/architecture.mdx`. The seven specs missing from earlier enumerations (`agent-settlement-anchor`, `consolidation-receipt`, `device-self-registration`, `goal-lifecycle`, `memory-delta`, `plan-lifecycle`, `computer-use`) are real specs with reference implementations; the prose just hadn't been updated.
  - Package count: `36` / `40` / `37` → `46` across the same three surfaces. `pnpm check-docs-tree` validates the new numbers.
  - Five empty `auto-generated patch bump` changeset stubs deleted so they don't pollute the next CHANGELOG entry with content-free lines.

  ## Impact

  Zero runtime change. Zero API change. The `motebit` patch bump exists because `apps/cli/README.md` is in the package's `files` array — the README that ships to npm changes, so the published version should reflect it. Smoke test (`npm install motebit@1.0.0 && motebit doctor` from a clean tmp directory) passes all six checks including Secure Enclave detection on Apple Silicon hosts; the cleanup is purely textual.

  Three follow-ups are tracked separately: a `check-cli-surface` drift gate to bring CLI-surface rigor up to the protocol-floor `check-api-surface` standard, sentinel versioning on the 35 private workspace packages so their `0.x` numbers stop carrying unintended semver social meaning, and a CI gate that rejects empty changeset bodies at the source.

- 53a2783: License metadata correction: `package.json` `license` field flipped from
  `BSL-1.1` to `BUSL-1.1` — the SPDX-canonical identifier for Business Source
  License 1.1.

  `BSL-1.1` is not on the SPDX license list and silently collides with `BSL-1.0`
  (Boost Software License 1.0) in some scanners; npm warns on non-SPDX values.
  The legal terms are unchanged. This is a metadata-only correction; the
  published package's license text and obligations are identical.

  Prose continues to use "BSL" / "BSL-1.1" everywhere humans read (the BSL FAQ,
  HashiCorp, CockroachDB, Sentry all use "BSL"); `BUSL-1.1` appears only in
  `package.json` `license` fields where tooling parses a token.

- 6e5b1f2: Internal-only: silence `@typescript-eslint/no-require-imports` on three
  `require()` calls inside `vi.hoisted()` in
  `src/__tests__/migrate-keyring.test.ts`. The pattern is idiomatic vitest
  (vi.hoisted runs before ES module imports resolve, so `require()` is the
  only way to reach Node built-ins from inside the hoisted block). Targeted
  `eslint-disable-next-line` comments with an explanation; rule remains in
  force on the rest of the file. No runtime behavior change; tests
  unaffected.
- 5e7a192: Wire the hardware-attestation peer flow in the CLI runtime.

  The runtime hook in `packages/runtime/src/agent-trust.ts:258` (Phase 1 + Phase 2, shipped earlier) was dormant in production: `bumpTrustFromReceipt` gates on `if (getRemoteHardwareAttestations && updated.public_key)`, and no surface had ever called `setHardwareAttestationFetcher` or `setHardwareAttestationVerifiers`. The peer-attestation issuance loop existed only in the relay-side E2E tests; in the actual CLI runtime, hardware claims published by workers were never pulled, never verified, never folded into peer trust credentials, and never visible to routing.

  ## What shipped
  1. **`createRelayCapabilitiesFetcher`** — new export on `@motebit/runtime`. Production fetcher that hits `GET /agent/:motebitId/capabilities`, parses the `hardware_attestations` array, and returns it shaped for the runtime's `HardwareAttestationFetcher` slot. Best-effort: every error surface (network throw, non-2xx, malformed JSON, missing fields, wrong types) returns `[]` so the existing reputation-credential path proceeds unchanged. 8 unit tests pin each error surface plus the success path.
  2. **CLI wiring** at both runtime construction sites — `apps/cli/src/runtime-factory.ts` (REPL, `motebit delegate`, `motebit serve` paths) and `apps/cli/src/daemon.ts` site 1 (long-running daemon mode where `motebit run --price` workers + delegators accumulate trust). After `runtime.connectSync(...)`:

     ```ts
     runtime.setHardwareAttestationFetcher(createRelayCapabilitiesFetcher({ baseUrl: syncUrl }));
     runtime.setHardwareAttestationVerifiers(buildHardwareVerifiers());
     ```

     Adds `@motebit/verify` (Apache-2.0) as a CLI dep — which is what bundles the four canonical platform adapters (App Attest, Android Hardware-Backed Keystore Attestation, TPM 2.0, WebAuthn) plus the deprecated Play Integrity adapter into the CLI binary. Per `motebit-runtime.ts:2462`, `@motebit/verify` is intentionally NOT a runtime dep — surfaces own that choice.

  ## Why a patch and not a minor

  Operator-facing surface (subcommands, flags, exit codes, `~/.motebit/` layout, relay HTTP routes, MCP server tool list) is unchanged. The change is internal: peer trust credentials now carry a hardware-attestation block at delegation time when the worker has published a verifiable claim, which the routing aggregator scores at `HW_ATTESTATION_HARDWARE` (1.0) instead of the software sentinel's `HW_ATTESTATION_SOFTWARE` (0.1). Per `apps/cli/README.md`'s public-promise paragraph, that's not a breaking change.

  ## What's still deferred

  The other four surfaces — `@motebit/desktop`, `@motebit/mobile`, `@motebit/web`, `@motebit/spatial` — construct `MotebitRuntime` and may benefit from the same wiring. Mechanical follow-on (one-pass-delivery candidate); separated from this commit because each surface has its own sync-URL resolution pattern and adding `@motebit/verify` to four more workspaces is best reviewed in its own diff. The runtime hook stays dormant on those surfaces until the same two setters are called there.

- cdfaf18: Same-pass surface wiring for the hardware-attestation peer flow.

  The CLI landed with `5e7a1922` (runtime-hardware-attestation-fetcher-cli-wiring). This commit closes one-pass delivery across the four other surfaces — `@motebit/desktop`, `@motebit/mobile`, `@motebit/web`, `@motebit/spatial` — so peer hardware claims fold into routing trust regardless of which surface the user delegates from.

  ## Why a lazy resolver

  The CLI's sync URL was a constant the moment we constructed `MotebitRuntime`. The other four surfaces resolve it through cached fields that get repopulated on config changes:
  - **Desktop** — `_proxySyncUrlCache` (cached at bootstrap from Tauri config)
  - **Mobile** — `_proxySyncUrlCache` (cached at bootstrap from AsyncStorage)
  - **Web** — `loadSyncUrl()` reads `localStorage` on each call
  - **Spatial** — same `localStorage` accessor as the ProxySessionAdapter

  Threading the URL into the runtime at construction would have meant runtime reconstruction every time the user changed relay settings. So `createRelayCapabilitiesFetcher` now accepts either a static string OR a synchronous resolver:

  ```text
  baseUrl: string | (() => string | undefined | null)
  ```

  If the resolver returns `undefined` / `null` / `""`, the fetcher returns `[]` without touching the network — matches the no-claim-observed semantics the runtime hook already handles. Three new unit tests pin the lazy branch (resolver yields, resolver returns undefined, resolver returns empty string); the static-string path is unchanged.

  ## Surface choice — why spatial gets the wiring

  `apps/spatial/CLAUDE.md` rejects the panel metaphor, but the hardware-attestation peer flow isn't a panel — it's a runtime hook that fires on the same `MotebitRuntime.bumpTrustFromReceipt` path every other surface uses. The creature in spatial dispatches receipts through the same delegation engine; if a worker is running a hardware-backed identity, that should score at `HW_ATTESTATION_HARDWARE` (1.0) regardless of which surface the user delegated from. Skipping spatial would have introduced a routing asymmetry — same workers, same claims, different scores depending on the delegator's surface.

  ## What's now load-bearing

  Each surface's runtime, on every successful delegation, pulls `GET /agent/:remote_motebit_id/capabilities`, parses the worker's self-published `hardware_attestation` credential, runs the embedded claim through the bundled platform adapter (App Attest / Android Hardware-Backed Keystore Attestation / TPM 2.0 / WebAuthn / + the deprecated Play Integrity), and on `valid: true` issues a peer `AgentTrustCredential` carrying the verified claim. The routing aggregator scores the result at `HW_ATTESTATION_HARDWARE` (1.0) — 10× the software sentinel's 0.1 — visible across every routing decision the user's motebit makes from now on.

  ## Why patch

  Operator-facing surface (subcommands, flags, `~/.motebit/` layout, relay HTTP routes, MCP server tool list, web/desktop/mobile/spatial UI) is unchanged. The behavior change is visible only inside the routing semiring's edge weights.

## 1.0.0

### Major Changes

- 009f56e: Add cryptosuite discriminator to every signed wire-format artifact.

  `@motebit/protocol` now exports `SuiteId`, `SuiteEntry`, `SuiteStatus`,
  `SuiteAlgorithm`, `SuiteCanonicalization`, `SuiteSignatureEncoding`,
  `SuitePublicKeyEncoding`, `SUITE_REGISTRY`, `ALL_SUITE_IDS`, `isSuiteId`,
  `getSuiteEntry`. Every signed artifact type gains a required `suite:
SuiteId` field alongside `signature`. Four Ed25519 suites enumerated
  (`motebit-jcs-ed25519-b64-v1`, `motebit-jcs-ed25519-hex-v1`,
  `motebit-jwt-ed25519-v1`, `motebit-concat-ed25519-hex-v1`) plus the
  existing W3C `eddsa-jcs-2022` for Verifiable Credentials.

  Verifiers reject missing or unknown `suite` values fail-closed. No
  legacy compatibility path. Signers emit `suite` on every new artifact.

  Identity file signature format changed:
  - Old: `<!-- motebit:sig:Ed25519:{hex} -->`
  - New: `<!-- motebit:sig:motebit-jcs-ed25519-hex-v1:{hex} -->`

  The `identity.algorithm` frontmatter field is deprecated (ignored with
  a warning when present; no longer emitted on export).

  Post-quantum migration becomes a new `SuiteId` entry + dispatch arm in
  `@motebit/crypto/suite-dispatch.ts`, not a wire-format change.

  ## Migration

  This release is breaking for every consumer that constructs, signs, or verifies a motebit signed artifact. The change is mechanical — add one field on construction, pass one argument on sign, re-sign identity files once — but there is no legacy acceptance path, so every caller must update in lockstep. Verifiers reject unsuited or unknown-suite artifacts fail-closed. Migration steps follow, grouped by the consumer surface.

  ### For consumers of `@motebit/protocol` types

  Every signed-artifact type now has a required `suite: SuiteId` field.
  Anywhere you construct one (tests, mocks, fixtures), add the correct
  suite value for that artifact class — see `SUITE_REGISTRY`'s
  `description` field for the per-artifact assignment, or consult
  `spec/<artifact>-v1.md §N.N` for the binding wire format.

  ```ts
  // Before
  const receipt: ExecutionReceipt = {
    task_id, motebit_id, ...,
    signature: sigHex,
  };

  // After
  import type { SuiteId } from "@motebit/protocol";
  const receipt: ExecutionReceipt = {
    task_id, motebit_id, ...,
    suite: "motebit-jcs-ed25519-b64-v1" satisfies SuiteId,
    signature: sigHex,
  };
  ```

  ### For consumers of `@motebit/crypto` sign/verify helpers

  Sign helpers that previously accepted just keys now require a `suite`
  parameter constrained to the suites valid for the artifact class:

  ```ts
  // Before
  const receipt = await signExecutionReceipt(body, privateKey);

  // After
  const receipt = await signExecutionReceipt(body, privateKey, {
    suite: "motebit-jcs-ed25519-b64-v1",
  });
  ```

  Verify helpers route through the internal `verifyBySuite` dispatcher;
  direct calls are unchanged at the boundary, but behavior now rejects
  artifacts without a `suite` field (legacy-no-suite path is deleted).

  ### For consumers of `motebit.md` identity files

  Identity files signed before this release will fail to parse. Re-sign
  by running `motebit export --regenerate` (or the CLI equivalent) after
  upgrading. The `identity.algorithm` YAML field is ignored on new
  parses and no longer emitted on export.

  ### For consumers of `DelegationToken` (`@motebit/crypto`)

  `DelegationToken` carries two breaking changes beyond the suite addition.
  Public keys are now **hex-encoded** (64 chars, lowercase) instead of
  base64url — consistent with every other Ed25519-key-carrying motebit
  artifact. And `signDelegation` takes `Omit<DelegationToken, "signature"
| "suite">` (the signer stamps the suite).

  ```ts
  // Before
  const token = await signDelegation(
    {
      delegator_id,
      delegator_public_key: toBase64Url(kp.publicKey),
      delegate_id,
      delegate_public_key: toBase64Url(otherKp.publicKey),
      scope,
      issued_at,
      expires_at,
    },
    kp.privateKey,
  );

  // After
  const token = await signDelegation(
    {
      delegator_id,
      delegator_public_key: bytesToHex(kp.publicKey),
      delegate_id,
      delegate_public_key: bytesToHex(otherKp.publicKey),
      scope,
      issued_at,
      expires_at,
    },
    kp.privateKey,
  );
  // token.suite is stamped as "motebit-jcs-ed25519-b64-v1"
  ```

  Verifiers reject tokens without `suite` (or with any value other than
  `"motebit-jcs-ed25519-b64-v1"`) fail-closed, and decode `delegator_public_key`
  from hex. Base64url-encoded tokens issued before this release do not
  verify — pre-launch, no migration tool is provided; re-issue tokens
  after upgrading.

  ### Running the new drift gates locally

  `pnpm run check` now runs ten drift gates (previously eight). Two new
  gates — `check-suite-declared` and `check-suite-dispatch` — enforce
  that every signed Wire-format spec section names a `suite` field and
  that every verifier in `@motebit/crypto` dispatches via the shared
  `verifyBySuite` function (no direct primitive calls).

- e17bf47: Publish the four hardware-attestation platform verifier leaves as first-class
  Apache-2.0 packages, joining the fixed-group release at 1.0.0.

  Stop-ship finding from the 1.0 pre-publish audit: `@motebit/verify@1.0.0`
  declared runtime dependencies on four `@motebit/crypto-*` adapters marked
  `"private": true`, which would have caused `npm install @motebit/verify` to
  404 on the adapters. The root `LICENSE`, `README.md`, `LICENSING.md`, and the
  hardware-attestation doctrine all claim these adapters as public Apache-2.0
  permissive-floor packages — the `"private": true` markers were doctrine drift
  left behind from scaffolding.

  This changeset closes the drift by publishing the adapters and wiring them
  into the fixed group so they bump in lockstep with the rest of the protocol
  surface:
  - `@motebit/crypto-appattest` — Apple App Attest chain verifier (pinned
    Apple root)
  - `@motebit/crypto-play-integrity` — Google Play Integrity JWT verifier
    (pinned Google JWKS; structurally complete, fail-closed by default pending
    operator key wiring)
  - `@motebit/crypto-tpm` — TPM 2.0 Endorsement-Key chain verifier (pinned
    vendor roots)
  - `@motebit/crypto-webauthn` — WebAuthn packed-attestation verifier (pinned
    FIDO roots)

  Each carries the standard permissive-floor manifest (description, `exports`,
  `files`, `sideEffects: false`, `NOTICE`, keywords, homepage/repository/bugs,
  `publishConfig: public`, `lint:pack` with `publint` + `attw`, focused README
  showing how to wire the verifier into `@motebit/crypto`'s
  `HardwareAttestationVerifiers` dispatcher).

  Also in this changeset:
  - `engines.node` aligned to `>=20` across `@motebit/protocol`, `@motebit/sdk`,
    and `@motebit/crypto` — matches the rest of the fixed group and removes
    downstream consumer confusion (a `@motebit/verify` consumer on Node 18
    previously got inconsistent engines-check signals between libraries).
  - `NOTICE` added to `motebit` (the bundled CLI's tarball, required by Apache
    §4(d) because the bundle inlines Apache-licensed code from the permissive
    floor).

  No code changes — all four adapter implementations and public APIs are
  unchanged. The flip is manifest + metadata + README + fixed-group wiring.

  ## Migration

  **For `@motebit/verify` consumers:** no action required. `npm install -g @motebit/verify@1.0.0` now correctly pulls the four platform adapter packages from npm instead of failing on unpublished `workspace:*` refs. Before this changeset, `npm install @motebit/verify@1.0.0` would have 404'd on `@motebit/crypto-appattest@1.0.0` et al.

  **For direct library consumers (new capability):** the four platform adapters can now be imported independently when a third party wants only one platform's verifier without pulling the full CLI. Wiring into `@motebit/crypto`'s dispatcher:

  ```ts
  // Before (1.0.0-rc and earlier — adapters not installable from npm):
  // only possible via @motebit/verify's bundled verifyFile():
  import { verifyFile } from "@motebit/verifier";
  import { buildHardwareVerifiers } from "@motebit/verify";
  const result = await verifyFile("cred.json", {
    hardwareAttestation: buildHardwareVerifiers(),
  });

  // After (1.0.0 — fine-grained composition):
  import { verify } from "@motebit/crypto";
  import { deviceCheckVerifier } from "@motebit/crypto-appattest";
  import { webauthnVerifier } from "@motebit/crypto-webauthn";

  const result = await verify(credential, {
    hardwareAttestation: {
      deviceCheck: deviceCheckVerifier({ expectedBundleId: "com.example.app" }),
      webauthn: webauthnVerifier({ expectedRpId: "example.com" }),
      // tpm / playIntegrity omitted — verifier returns `adapter-not-configured` for those platforms
    },
  });
  ```

  **For Node 18 consumers of `@motebit/protocol`, `@motebit/sdk`, or `@motebit/crypto`:** the `engines.node` field now declares `>=20` across the entire fixed group (previously drifted: protocol/sdk/crypto said `>=18`, other packages said `>=20`). npm does not hard-enforce `engines` by default, so installs continue to succeed — but teams running strict-engine linters should upgrade to Node 20 LTS. Node 18 entered maintenance-only status April 2025.

  **For third-party protocol implementers:** no wire-format changes. The four platform attestation wire formats (`AppAttestCbor`, Play Integrity JWT, `TPMS_ATTEST`, WebAuthn packed attestation) are unchanged — this changeset only publishes the reference TypeScript verifiers for each.

- 58c6d99: **@motebit/verify resurrected as the canonical CLI, three-package lineage locked in.**

  The entire published protocol surface bumps to 1.0.0 in a coordinated release. What changes at npm:
  - **`@motebit/verify@1.0.0`** — fresh lineage superseding the deprecated `0.7.0` zero-dep library. Ships the `motebit-verify` CLI binary with every hardware-attestation platform bundled (Apple App Attest, Google Play Integrity, TPM 2.0, WebAuthn) and motebit-canonical defaults pre-wired (bundle IDs, RP ID, integrity floor). Network-free, self-attesting. License: Apache-2.0 — the aggregator encodes no motebit-proprietary judgment (defaults are overridable flags, not trust scoring or economics), so it sits on the permissive floor alongside the underlying leaves. Runs `npm install -g @motebit/verify` to get the tool, no license friction in CI pipelines or enterprise audit tooling.
  - **`@motebit/verifier@1.0.0`** — library-only. The `motebit-verify` CLI that used to live here has moved to `@motebit/verify` (above). This package now ships only the Apache-2.0 helpers (`verifyFile`, `verifyArtifact`, `formatHuman`, `VerifyFileOptions` with the optional `hardwareAttestation` injection point). Third parties writing Apache-2.0-only TypeScript verifiers compose this with `@motebit/crypto` — and optionally any subset of the four Apache-2.0 `@motebit/crypto-*` platform leaves — without pulling BSL code.
  - **`@motebit/crypto@1.0.0`** — role unchanged; version bump marks 1.0 maturity of the primitive substrate. Apache-2.0 (upgraded from MIT in the same release; the floor flip gives every contributor's work an explicit patent grant and litigation-termination clause), zero monorepo deps.
  - **`@motebit/protocol@1.0.0`** — wire types + algebra. Apache-2.0 permissive floor. 1.0 signals the protocol surface is stable enough to implement against.
  - **`@motebit/sdk@1.0.0`** — stable developer-contract surface. 1.0 locks the provider-resolver / preset / config vocabulary for integrators.
  - **`create-motebit@1.0.0`** — scaffolder bumps to match.
  - **`motebit@1.0.0`** — operator console CLI bumps to match.

  The three-package lineage for verification tooling follows the pattern that survives decades — git / libgit2, cargo / tokio, npm / @npm/arborist:

  ```
  @motebit/verify                Apache-2.0  the CLI motebit-verify + motebit-canonical defaults over the bundled leaves
  @motebit/verifier              Apache-2.0  library: verifyFile, verifyArtifact, formatHuman
  @motebit/crypto                Apache-2.0  primitives: verify, sign, suite dispatch
  @motebit/crypto-appattest      Apache-2.0  Apple App Attest chain verifier (pinned Apple root)
  @motebit/crypto-play-integrity Apache-2.0  Google Play Integrity JWT verifier (pinned Google JWKS)
  @motebit/crypto-tpm            Apache-2.0  TPM 2.0 EK chain verifier (pinned vendor roots)
  @motebit/crypto-webauthn       Apache-2.0  WebAuthn packed-attestation verifier (pinned FIDO roots)
  ```

  All seven packages in the verification lineage ship Apache-2.0 — the full verification surface lives on the permissive floor. Each answers "how is this artifact verified?" against a published public trust anchor, the permissive side of the protocol-model boundary test. The BSL line holds at `motebit` (the operator console) and everything below it, where the actual reference-implementation judgment lives (daemon, MCP server, delegation routing, market integration, federation wiring). See the separate `permissive-floor-apache-2-0` and `verify-cli-apache-2-0` changesets for the rationale behind the floor licensing.

  ## Migration

  The 1.0 release is a coordinated major bump across the fixed release group. The APIs exported by `@motebit/protocol`, `@motebit/sdk`, `@motebit/crypto`, `create-motebit`, and `motebit` have NOT broken — this major marks endgame-pattern maturity, not a code-shape change. The actual behavioral shifts are confined to the verification-tooling lineage:

  **1. `@motebit/verifier` bin removed (breaking).**

  ```ts
  // Before — @motebit/verifier@0.8.x shipped a `motebit-verify` binary.
  // After  — @motebit/verifier@1.0.0 is library-only.
  // Install `@motebit/verify@^1.0.0` for the CLI:
  //   npm install -g @motebit/verify
  //   motebit-verify cred.json
  // The programmatic library surface is unchanged:
  import { verifyFile, formatHuman } from "@motebit/verifier"; // ← still works
  ```

  **2. `@motebit/verify@0.7.0` (deprecated library) → `@motebit/verify@1.0.0` (resurrected CLI).**

  | You were using (0.7.0)                               | Migrate to                                                                          |
  | ---------------------------------------------------- | ----------------------------------------------------------------------------------- |
  | `verify()` function in TypeScript                    | `import { verify } from "@motebit/crypto"` — same shape, more features              |
  | `verifyFile` / `formatHuman` / programmatic wrappers | `import { verifyFile } from "@motebit/verifier"`                                    |
  | Running `motebit-verify` on the command line         | `npm install -g @motebit/verify` at `^1.0.0` — same command, full platform coverage |

  Users pinned to `"@motebit/verify": "^0.7.0"` stay on the deprecated 0.x line automatically — semver prevents auto-bumps to 1.0.0. The 0.x tarballs remain immutable on npm; archaeology is preserved.

  ## Rationale

  The entire published protocol surface hits 1.0 together as the endgame-pattern milestone. The three-package lineage for verification tooling (verify / verifier / crypto) follows the shape long-lived tool families use — git / libgit2, cargo / tokio, npm / @npm/arborist. The coordinated major signals that this is the architecture intended to hold long-term.

  **Operator follow-up — run immediately after `pnpm changeset publish` returns:**

  ```bash
  npm deprecate @motebit/verify@0.7.0 \
    "Superseded by @motebit/verify@1.x — the canonical CLI. For the library, see @motebit/crypto."
  ```

  The current deprecation message on `0.7.0` dates from the 2026-04-09 package rename and still claims "Same MIT license" — factually correct then, stale the moment 1.0.0 ships (the permissive floor is now Apache-2.0). The replacement message points at both migration paths — the CLI (`@motebit/verify@1.x`) and the library (`@motebit/crypto`) — and makes no license claim that can age. Running it immediately after publish keeps the stale-message window down to minutes, not days.

### Minor Changes

- e897ab0: Ship the three-tier answer engine.

  Every query now routes through a knowledge hierarchy with one shared
  citation shape: **interior → (federation) → public web**. The motebit's
  own answer to "what is Motebit?" now comes from the corpus it ships with,
  not from a Brave index that returns Motobilt (Jeep parts) because
  open-web signal for a new product is near-zero.

  ### Ship-today scope
  - **Interior tier:** new `@motebit/self-knowledge` package — a committed
    BM25 index over `README.md`, `DROPLET.md`, `THE_SOVEREIGN_INTERIOR.md`,
    `THE_METABOLIC_PRINCIPLE.md`. Zero runtime dependencies, zero network,
    zero tokens. Build script `scripts/build-self-knowledge.ts` regenerates
    the corpus deterministically; source hash is deterministic so the file
    is diff-stable when sources don't change.
  - **`recall_self` builtin tool** in `@motebit/tools` (web-safe), mirroring
    `recall_memories` shape. Registered alongside existing builtins in
    `apps/web` and `apps/cli`. (Spatial surface intentionally deferred — it
    doesn't register builtin tools today; `recall_self` would be ahead of
    the parity line.)
  - **Site biasing:** new `BiasedSearchProvider` wrapper in `@motebit/tools`
    composes with `FallbackSearchProvider`. `services/web-search` wraps its
    Brave→DuckDuckGo chain with the default motebit bias rule —
    `"motebit"` queries are rewritten to include
    `site:motebit.com OR site:docs.motebit.com OR site:github.com/motebit`.
    Word-boundary matching prevents "Motobilt" from tripping the rule.
  - **`CitedAnswer` + `Citation` wire types** in `@motebit/protocol`
    (Apache-2.0 permissive floor). Universal shape for grounded answers
    across tiers: interior citations are self-attested (corpus locator,
    no receipt); web and federation citations bind to a signed
    `ExecutionReceipt.task_id` in the outer receipt's `delegation_receipts`
    chain. A new step in `permissive-client-only-e2e.test.ts` proves an
    auditor with only the permissive-floor surface (`@motebit/protocol` +
    `@motebit/crypto`) can verify the chain.
  - **`services/research` extended with the interior tier.** New
    `motebit_recall_self` tool runs locally inside the Claude tool-use
    loop (no MCP atom, no delegation receipt — interior is self-attested).
    System prompt instructs recall-self-first for motebit-related
    questions. `ResearchResult` adds `citations` and `recall_self_count`
    fields alongside existing `delegation_receipts` / `search_count` /
    `fetch_count`.
  - **`IDENTITY` prompt augmented** in `@motebit/ai-core` with one concrete
    sentence about Motebit-the-platform. New `KNOWLEDGE_DOCTRINE` constant
    in the static prefix instructs: "try recall_self first for self-queries;
    never fabricate; say you don't know when sources come up empty."

  ### Deferred
  - **Agent-native search provider** — a follow-up PR adds an adapter for
    a search index with long-tail recall better suited to niche / new
    domains than the current generic web index. Slots into
    `FallbackSearchProvider` as the primary; current chain stays as
    fallback. Separate from this change so the biasing-wrapper impact is
    measurable in isolation.
  - **Federation tier** (`answerViaFederation`): blocked on peer density.
  - **Multi-step synthesis loop** (fact-check pass over draft answers):
    orthogonal quality improvement.
  - **`recall_self` on spatial surface:** comes when spatial's builtin-tool
    suite lands; today it has no `web_search` / `recall_memories` parity
    either.

  ### Drift-gate infrastructure

  `scripts/check-deps.ts` gains an `AUTO-GENERATED`/`@generated` banner
  exception to its license-in-source rule — the committed
  `packages/self-knowledge/src/corpus-data.ts` carries verbatim doc content
  that incidentally includes BSL/Apache license tokens (from README badges).
  Banner skip is the generic pattern; future generated modules benefit.

- 4aad6eb: Add `motebit lsp` — a Language Server for `motebit.yaml`. Ships three
  features derived from the live zod schema in `apps/cli/src/yaml-config.ts`:
  diagnostics (every `parseMotebitYaml` error mapped to an LSP Diagnostic),
  hover (`.describe()` text for the field under the cursor), and completion
  (field names + enum values). Because it speaks LSP, Cursor, Vim/Neovim,
  and JetBrains IDEs pick it up without a per-editor plugin; a thin VS Code
  extension (`apps/vscode`) spawns `motebit lsp` over stdio for VS Code /
  Cursor users.

  New drift defense #20 (`yaml-config.test.ts`) enumerates every schema
  field and asserts each has a non-empty `.describe()` — a new field shipped
  without hover documentation fails CI.

- a51147d: Add `motebit verify <kind> <path>` — a CLI subcommand that validates a
  wire-format artifact against the published `@motebit/wire-schemas`
  contract AND verifies its Ed25519 signature using the embedded
  public key. Three kinds today: `receipt`, `token`, `listing`.

  This is the proof point that closes the wire-schemas loop. A non-motebit
  developer building a Python or Go worker can now check protocol
  compliance with one command:

  ```sh
  motebit verify receipt my-emitted-receipt.json
  ```

  Output is structured per-check — schema, suite, signature (and time
  window for tokens) each report independently, so a failure tells you
  exactly what's wrong:

  ```
  ✓ OK  receipt  /path/to/receipt.json
    ✓ json       parsed 636 bytes
    ✓ schema     ExecutionReceipt v1
    ✓ suite      recognized: motebit-jcs-ed25519-b64-v1
    ✓ signature  Ed25519 over JCS body — verified with embedded public_key
  ```

  `--json` flag emits a structured report for programmatic consumers.

  Backward-compatible with existing `motebit verify <path>` for identity
  files. Two-arg form (`verify <kind> <path>`) discriminates on the
  kind keyword; one-arg form (or explicit `verify identity <path>`) goes
  to the existing identity-file verifier.

  Self-attesting in action: the verifier doesn't require trust in the
  motebit runtime, just in the published schema and Ed25519 math.

- 96bc311: Publish `motebit-yaml-v1.json` — the JSON Schema for `motebit.yaml` is now
  a committed protocol artifact at `apps/cli/schema/motebit-yaml-v1.json`,
  generated from the same zod source the CLI parser and LSP consume.

  Third-party validators (VS Code's Red Hat YAML extension, CI actions,
  the dashboard) can reference it via its stable `$id` — no `motebit`
  install required. Users who want an inline yaml-language-server pragma:

  ```yaml
  # yaml-language-server: $schema=https://raw.githubusercontent.com/motebit/motebit/main/apps/cli/schema/motebit-yaml-v1.json
  version: 1
  # ...
  ```

  New subcommand `motebit schema` emits the same schema to stdout for
  vendoring into air-gapped workspaces. Drift defense #21 regenerates the
  schema in-process on every test run and fails CI if the committed file
  has drifted from the zod source.

### Patch Changes

- 699ba41: Rewrite three fixed-group `@deprecated` annotations to the four-field
  contract from `docs/doctrine/deprecation-lifecycle.md`:
  `OLLAMA_SUGGESTED_MODELS` and `OllamaSuggestedModel` in `@motebit/sdk`,
  and `cli_private_key` on `motebit`'s `FullConfig` shape. Each marker
  now carries `since`, `removed in`, a replacement pointer, and a reason
  — downstream consumers see a consistent deprecation format across the
  entire fixed-group publish surface, and the planned
  `check-deprecation-discipline` drift gate has a clean starting line
  when it lands post-1.0.

  No behavior change — JSDoc-only edits.

- bce38b7: Complete the four-field-contract classification pass on every remaining
  `@deprecated` annotation in motebit's source: 14 markers across
  `@motebit/ai-core`, `@motebit/market`, `@motebit/mcp-client`,
  `services/api`, `apps/web`, and `apps/cli` now name `since`,
  `removed in`, replacement, and reason — matching the contract codified
  in `docs/doctrine/deprecation-lifecycle.md`.

  Two small takes-own-medicine fixes landed with the pass:
  `apps/desktop` dropped its re-export of the deprecated
  `OllamaDetectionResult` alias, and `services/api`'s federation-e2e
  tests migrated from the deprecated `PeerRateLimiter` alias to
  `FixedWindowLimiter` directly. The `authToken` field on
  `McpClientConfig` keeps its internal callers intentionally — the
  `StaticCredentialSource` wrapper is the documented deprecation-window
  bridge, matching the doctrine's "wrap + warn + strip at named sunset"
  pattern.

  No runtime behavior change. The post-1.0 `check-deprecation-discipline`
  drift gate (named in the doctrine) will scan a uniform shape across
  the entire codebase with no grandfathered exceptions.

- 9dc5421: Internal hygiene: migrate motebit's own callers off the `verifyIdentityFile`
  legacy shim (`@motebit/crypto`). Every `create-motebit` and `motebit` call
  site now uses the unified `verify()` dispatcher, so the fixed-group 1.0
  publish no longer ships code that consumes its own `@deprecated` API.

  The `verifyIdentityFile` and `LegacyVerifyResult` exports remain published
  from `@motebit/crypto` for external pre-0.4.0 consumers through the
  deprecation window, with their `@deprecated` annotations rewritten to the
  four-field contract (`since 1.0.0, removed in 2.0.0, Use verify(content)
instead, …reason`) required by `docs/doctrine/deprecation-lifecycle.md`.

- 1690469: Wire `BalanceWaiver` producer + verifier (spec/migration-v1.md §7.2). `@motebit/crypto` adds `signBalanceWaiver` / `verifyBalanceWaiver` / `BALANCE_WAIVER_SUITE` alongside the existing artifact signers; `@motebit/encryption` re-exports them so apps stay on the product-vocabulary surface. `@motebit/virtual-accounts` gains a `"waiver"` `TransactionType` so the debit carries a dedicated audit-trail category. The relay's `/migrate/depart` route now accepts an optional `balance_waiver` body — balance > 0 requires either a confirmed withdrawal (prior behavior) or a valid signed waiver for at least the current balance; the persisted waiver JSON is stored verbatim on the migration row for auditor reverification. The `motebit migrate` CLI gains a `--waive` flag that signs the waiver with the identity key and attaches it to the depart call, with a destructive-action confirmation prompt. Closes the one-pass-delivery gap left over from commit `7afce18c` (wire artifact without consumers).
- 3e8e7ec: Close H3 from the `cd70d3d8..HEAD` security audit — add a
  `transaction<T>(fn): T` primitive to `DatabaseDriver` and migrate the
  two raw-`BEGIN`/`ROLLBACK` call sites off hand-rolled strings.

  The prior pattern in `SqliteAccountStore.debitAndEnqueuePending` and
  in `buildCreditOnDepositCallback` issued `db.exec("BEGIN")` /
  `db.exec("COMMIT")` / `db.exec("ROLLBACK")` directly. That's brittle
  under nesting (a second BEGIN throws), under ROLLBACK-after-BEGIN-fail
  (masks the original error), and under driver swap (sql.js has no
  native helper; better-sqlite3 does).

  The new primitive lives at the persistence boundary — one layer below
  `@motebit/virtual-accounts`'s `AccountStore`, where the rule
  "no `withTransaction(fn)` on the ledger interface" still stands.
  Services that need multi-statement atomicity no longer reinvent
  BEGIN/COMMIT.

  Driver implementations:
  - **BetterSqliteDriver** delegates to native `inner.transaction(fn)()`,
    which handles savepoint-based nesting automatically.
  - **SqlJsDriver** runs `BEGIN`/`COMMIT`/`ROLLBACK` on the outer call
    and `SAVEPOINT`/`RELEASE`/`ROLLBACK TO` for nested calls, matching
    the better-sqlite3 shape exactly.

  Call-site migration:
  - `SqliteAccountStore.debitAndEnqueuePending`: wraps the three-statement
    debit + ledger + pending insert in `db.transaction`. The
    insufficient-funds path now returns `null` from the fn (empty
    transaction commits harmlessly); any other throw rolls back.
  - `buildCreditOnDepositCallback` in `services/api/src/deposit-detector.ts`:
    same shape — the credit + dedup-insert pair runs inside `db.transaction`.

  Tests: 10 new in `packages/persistence/src/__tests__/transaction.test.ts`
  covering commit-on-return, rollback-on-throw, null-return semantics,
  nesting (inner throw vs outer throw), and sequential top-level
  independence. Exercised against **both** driver implementations. All
  862 services/api tests and 165 persistence tests still pass. 15 drift
  gates green.

- c3a3e7d: Narrow the fail-open surface in `SqliteAccountStore.getUnwithdrawableHold`
  and `getSweepConfig` (H2 from the `cd70d3d8..HEAD` security audit).

  Before this change, both methods wrapped the real query in a bare
  `try/catch` that returned `0` (no hold) or the null sweep pair on ANY
  SQL error — schema drift, DB locked, malformed state, anything — not
  only the "table absent in minimal test setups" case the comment
  claimed. That opens a withdrawal path the dispute window is supposed
  to gate. Silent money-path fallbacks violate the root `CLAUDE.md`
  fail-closed doctrine ("Deny on error").

  The new shape probes `sqlite_master` explicitly for the expected
  tables before running the real query:
  - **Tables missing** (test setups that skip those migrations) →
    degraded mode preserved (0 / null-pair).
  - **Tables present** → the real query runs unhedged; any error
    propagates to the caller, which is what the withdrawal path needs
    to refuse loudly.

  `scripts/check-deps.ts` gains an `isAutoGenerated(file)` helper that
  skips committed `AUTO-GENERATED` files for both the license-in-source
  check (existing) and the undeclared-deps check (new) — the
  `@motebit/self-knowledge` corpus embeds README code fences containing
  verbatim `import` strings that the regex-based scanner would
  otherwise flag.

  10 new regression tests in
  `services/api/src/__tests__/account-store-fail-closed.test.ts` pin the
  three branches via a mock `DatabaseDriver`: missing-tables degraded
  mode, happy-path real-query execution, and error propagation. The
  existing 7 `withdrawal-hold.test.ts` assertions are unchanged and
  still pass.

- 28c46dd: `getPublicKeyBySuite(privateKey, suite)` — new permissive-floor (Apache-2.0) primitive for suite-dispatched public-key derivation. Closes a real protocol-primitive-blindness violation in the CLI and plugs the regex hole that let it slip past `check-suite-dispatch`.

  A surface-parity audit on 2026-04-18 found that `apps/cli/src/subcommands/delegate.ts` was calling `ed.getPublicKeyAsync(privateKey)` directly via dynamic import — protocol-primitive-blindness as defined in `feedback_protocol_primitive_blindness.md` and the `@motebit/crypto/CLAUDE.md` Rule 1 ("`src/suite-dispatch.ts` is the ONLY file permitted to call `@noble/ed25519` primitives directly"). The violation slipped past `check-suite-dispatch` because its FORBIDDEN_PATTERNS regex `/\bed\.getPublicKey\b/` does not match `ed.getPublicKeyAsync` — `\b` requires a word/non-word transition, and `K` followed by `A` (both word chars) is not a boundary.

  This pass:
  - **`getPublicKeyBySuite(privateKey: Uint8Array, suite: SuiteId): Promise<Uint8Array>`** added to `packages/crypto/src/suite-dispatch.ts`. Sibling to `verifyBySuite` / `signBySuite` / `generateEd25519Keypair` — same exhaustive switch on the `SuiteId` literal union so the TypeScript compiler refuses to compile when ML-DSA / SLH-DSA suites land without an explicit arm. Re-exported through `signing.ts` so it surfaces from `@motebit/crypto`.
  - **Permissive export allowlist updated.** `getPublicKeyBySuite` added to `PERMISSIVE_ALLOWED_FUNCTIONS["@motebit/crypto"]` in `scripts/check-deps.ts`.
  - **CLI delegate path routed through the dispatcher.** `apps/cli/src/subcommands/delegate.ts` now imports `getPublicKeyBySuite` from `@motebit/crypto` instead of dynamically importing `@noble/ed25519`. PQ-ready by construction — when ML-DSA suites land, only the dispatcher arm changes. `apps/cli/package.json` declares `@motebit/crypto` directly (was previously consumed only transitively through `@motebit/runtime`).
  - **Regex hole patched.** `scripts/check-suite-dispatch.ts` adds `\bed\.getPublicKeyAsync\b` to FORBIDDEN_PATTERNS and tightens the existing `\bed\.getPublicKey\b` to `\b...\b(?!Async)` matching the established convention used by `verify` / `sign` (every primitive name has both a sync rule and an explicit Async rule). The next time anyone tries to call `ed.getPublicKeyAsync` outside the dispatcher, CI fails immediately.

  The Ring 1 doctrine ("capability, not form") is unchanged — surfaces correctly continue to consume crypto through `@motebit/encryption` (which re-exports from `@motebit/crypto`) where appropriate. Adding `check-surface-primitives` to mandate dep declarations was considered and rejected: the existing `check-suite-dispatch` already covers the real failure mode (direct `@noble` calls); the dep-declaration question is style, not architecture.

- a792355: Close the idempotency contract on `debitAndEnqueuePending`.

  The `AccountStore.debitAndEnqueuePending` interface documented an
  idempotency key for "external replay protection" that neither
  implementation honored — a second call with the same `(motebitId,
idempotencyKey)` would silently debit the account a second time and
  insert a duplicate `relay_pending_withdrawals` row. The parameter was
  live wiring (plumbed through `enqueuePendingWithdrawal` and the sweep
  loop) waiting for a consumer to discover the gap.

  Fix mirrors the sibling `requestWithdrawal` + `insertWithdrawal`
  pattern that already exists for user-initiated withdrawals: a replay
  pre-check inside the compound primitive, plus a schema-level partial
  UNIQUE INDEX as belt-and-suspenders.
  - `packages/virtual-accounts`: both `InMemoryAccountStore` and the
    interface contract doc describe the replay semantics — on
    `idempotencyKey !== null` match, return the existing `pendingId` and
    current balance without debiting or inserting again. `null` keys are
    never deduplicated.
  - `services/api`: `SqliteAccountStore.debitAndEnqueuePending` gains the
    same pre-check. Migration v12 adds
    `idx_pending_withdrawals_idempotency` — a partial UNIQUE INDEX on
    `(motebit_id, idempotency_key) WHERE idempotency_key IS NOT NULL` —
    so a direct INSERT that skips the primitive still hits the guard.
    Mirrors `idx_relay_withdrawals_idempotency` byte-for-byte.

- c757777: Rename `createGoalsController` / `GoalsController` / `GoalsControllerDeps` in
  `@motebit/runtime` to `createGoalsEmitter` / `GoalsEmitter` / `GoalsEmitterDeps`.

  The runtime's goals primitive is a goal-lifecycle event emitter — it authors
  `goal_*` events against the event log. The previous name collided with the
  completely different `createGoalsController` in `@motebit/panels`, which is a
  subscribable UI state machine for rendering a goals panel. Two functions with
  the same name, same return-type name, different signatures, different
  semantics, different layers.

  The panels pattern (`createSovereignController`, `createAgentsController`,
  `createMemoryController`, `createGoalsController`) is a consistent 4-family
  UI-state-controller convention and should keep its name. The runtime primitive
  is the outlier; renamed to reflect its actual role (an emitter, which is also
  how it is already described in the `runtime.goals` doc comment and in
  `spec/goal-lifecycle-v1.md §9`).

  ### Migration

  ```ts
  // before
  import { createGoalsController, type GoalsController } from "@motebit/runtime";
  // after
  import { createGoalsEmitter, type GoalsEmitter } from "@motebit/runtime";
  ```

  `runtime.goals` retains the same type shape (only the name changed).
  No wire-format or event-log impact; this is a type-surface rename only.
  `@motebit/panels` exports are unchanged.

- be2dba3: Add Tavily as an agent-tuned primary search provider in `@motebit/tools`
  and slot it at the head of the `services/web-search` fallback chain.

  Motivation: generic open-web indexes (Brave, DuckDuckGo) rank by
  backlink density and ad-supported signals. For niche or new domains —
  like first-party content on motebit.com today — recall is
  disproportionately poor. The three-tier answer engine already biases
  self-queries via `BiasedSearchProvider`, but the underlying index
  matters once the query escapes first-party domains. Tavily is tuned
  for agent RAG: structured JSON response, no HTML to parse, ranking
  designed around what an agent actually reads.

  Provider chain after this change, in `services/web-search`:

  BiasedSearchProvider
  └─ FallbackSearchProvider
  ├─ Tavily (if TAVILY_API_KEY set — primary)
  ├─ Brave (if BRAVE_SEARCH_API_KEY set — fallback)
  └─ DuckDuckGo (always — last resort)

  Each tier is opt-in via env var; a deploy with neither paid key runs
  on DuckDuckGo alone. No interface change on `SearchProvider`, so the
  relay's browser-side `ProxySearchProvider` sees the upgrade transparently.

  Package surface:
  - `TavilySearchProvider` + `TavilySearchProviderOptions` exported from
    `@motebit/tools` root and `@motebit/tools/web-safe`.
  - Constructor accepts an injected `fetch` for tests; defaults to
    `globalThis.fetch`.
  - Constructor accepts `searchDepth: "basic" | "advanced"` (default
    "basic"). `include_answer` is forced off — synthesis happens in
    `services/research`, not in the provider.

  Tests: 9 in `packages/tools/src/providers/__tests__/tavily-search.test.ts`
  covering wire shape (POST + body fields), searchDepth override,
  content→snippet mapping, defensive filtering of incomplete results,
  empty responses, HTTP error propagation (401 / 429 / large-body
  truncation), and fetch-level network errors. Service wiring in
  `services/web-search/src/index.ts` reorders the chain Tavily →
  Brave → DuckDuckGo, `.env.example` documents the new var.

  All 151 @motebit/tools tests + 15 drift gates pass.

- 1e07df5: Ship `@motebit/verifier` — offline third-party verifier for every signed Motebit artifact (identity files, execution receipts, W3C verifiable credentials, presentations). Exposes `verifyFile` / `verifyArtifact` / `formatHuman` as a library and the `motebit-verify` CLI with POSIX exit codes (0 valid · 1 invalid · 2 usage/IO). Zero network, zero deps beyond `@motebit/crypto`. Joins the fixed public-surface version group.

## 0.8.0

### Minor Changes

- b231e9c: MIT/BSL protocol boundary, credential anchoring, unified Solana anchoring
  - **@motebit/crypto** — new package (replaces @motebit/verify). First npm publish. Sign and verify all artifacts with zero runtime deps. New: `computeCredentialLeaf`, `verifyCredentialAnchor` (4-step self-verification).
  - **@motebit/protocol** — new types: `CredentialAnchorBatch`, `CredentialAnchorProof`, `ChainAnchorSubmitter`, `CredentialChainAnchor`. Semiring algebra moved to MIT.
  - **@motebit/sdk** — re-exports new protocol types.
  - **create-motebit** — no API changes.
  - **motebit** — sovereign delegation (`--sovereign` flag), credential anchoring admin panel, unified Solana anchoring for settlement + credential streams.

  New specs: settlement@1.0, auth-token@1.0, credential-anchor@1.0, delegation@1.0 (4 new, 9 total).

## 0.7.0

### Minor Changes

- 9b6a317: Move trust algebra from MIT sdk to BSL semiring — enforce IP boundary.

  **Breaking:** The following exports have been removed from `@motebit/sdk`:
  - `trustLevelToScore`, `trustAdd`, `trustMultiply`, `composeTrustChain`, `joinParallelRoutes`
  - `evaluateTrustTransition`, `composeDelegationTrust`
  - `TRUST_LEVEL_SCORES`, `DEFAULT_TRUST_THRESHOLDS`, `TRUST_ZERO`, `TRUST_ONE`

  These are trust algebra algorithms that belong in the BSL-licensed runtime, not the MIT-licensed type vocabulary. Type definitions (`TrustTransitionThresholds`, `DelegationReceiptLike`, `AgentTrustLevel`, `AgentTrustRecord`) remain in the SDK unchanged.

  Also adds CI enforcement (checks 9-10 in check-deps) preventing algorithm code from leaking into MIT packages in the future.

### Patch Changes

- Typed relay errors, storage parity, deletion policy, dead code cleanup.
  - Wire `SettlementError` and `FederationError` into relay paths (previously generic `Error`)
  - Pluggable logger in sync-engine encrypted adapter (replaces `console.warn`)
  - Scope knip to external deps (`@motebit/*` excluded from dead-code analysis)
  - Remove dead `@noble/ciphers` (Web Crypto API replaced it)
  - Remove dead code: `termWidth`, web error banner cluster (JS + CSS + HTML)
  - Encode deletion policy as architectural invariant in CLAUDE.md
  - Full storage parity: all surfaces wire complete `StorageAdapters` interface
  - Mark `verifyIdentityFile()` as deprecated in verify README
  - Override `@xmldom/xmldom` to >=0.8.12 (GHSA-wh4c-j3r5-mjhp)

## 0.6.11

### Patch Changes

- [`4f40061`](https://github.com/motebit/motebit/commit/4f40061bdd13598e3bf8d95835106e606cd8bb17) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`0cf07ea`](https://github.com/motebit/motebit/commit/0cf07ea7fec3543b041edd2e793abee75180f9e9) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`49d8037`](https://github.com/motebit/motebit/commit/49d8037a5ed45634c040a74206f57117fdb69842) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.6.10

### Patch Changes

- [`d64c5ce`](https://github.com/motebit/motebit/commit/d64c5ce0ae51a8a78578f49cfce854f9b5156470) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`ae0b006`](https://github.com/motebit/motebit/commit/ae0b006bf8a0ec699de722efb471d8a9003edd61) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`94f716d`](https://github.com/motebit/motebit/commit/94f716db4b7b25fed93bb989a2235a1d5efa1421) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`fc765f6`](https://github.com/motebit/motebit/commit/fc765f68f104abafe17754d0e82290e03cae1440) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`d1607ac`](https://github.com/motebit/motebit/commit/d1607ac9da58da7644bd769a95253bd474bcfe3f) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`6907bba`](https://github.com/motebit/motebit/commit/6907bba938c4eaa340b7d3fae7eb0b36a8694c6f) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`067bc39`](https://github.com/motebit/motebit/commit/067bc39401ae91a183fe184c5674a0a563bc59c0) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`3ce137d`](https://github.com/motebit/motebit/commit/3ce137da4efbac69262a1a61a79486989342672f) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`d2f39be`](https://github.com/motebit/motebit/commit/d2f39be1a5e5b8b93418e043fb9b9e3aecc63c05) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`2273ac5`](https://github.com/motebit/motebit/commit/2273ac5581e62d696676eeeb36aee7ca70739df7) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`e3d5022`](https://github.com/motebit/motebit/commit/e3d5022d3a2f34cd90a7c9d0a12197a101f02052) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`dc8ccfc`](https://github.com/motebit/motebit/commit/dc8ccfcb51577498cbbaaa4cf927d7e1a10add26) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`587cbb8`](https://github.com/motebit/motebit/commit/587cbb80ea84581392f2b65b79588ac48fa8ff72) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`21aeecc`](https://github.com/motebit/motebit/commit/21aeecc30a70a8358ebb7ff416a9822baf1fbb17) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`ac2db0b`](https://github.com/motebit/motebit/commit/ac2db0b18fd83c3261e2a976e962b432b1d0d4a9) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`b63c6b8`](https://github.com/motebit/motebit/commit/b63c6b8efcf261e56f84754312d51c8c917cf647) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`fc765f6`](https://github.com/motebit/motebit/commit/fc765f68f104abafe17754d0e82290e03cae1440) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.6.9

### Patch Changes

- [`0563a0b`](https://github.com/motebit/motebit/commit/0563a0bb505583df75766fcbfc2c9a49295f309e) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.6.8

### Patch Changes

- [`6df1778`](https://github.com/motebit/motebit/commit/6df1778caec68bc47aeeaa00cae9ee98631896f9) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`c8928d6`](https://github.com/motebit/motebit/commit/c8928d6e700918fa3ea2bce8714a72eb5d4bfc80) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`c8928d6`](https://github.com/motebit/motebit/commit/c8928d6e700918fa3ea2bce8714a72eb5d4bfc80) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`c8928d6`](https://github.com/motebit/motebit/commit/c8928d6e700918fa3ea2bce8714a72eb5d4bfc80) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`4ae74fe`](https://github.com/motebit/motebit/commit/4ae74fefb4c2f249deafe044052d53c8679c2bf4) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`4ae74fe`](https://github.com/motebit/motebit/commit/4ae74fefb4c2f249deafe044052d53c8679c2bf4) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`c8928d6`](https://github.com/motebit/motebit/commit/c8928d6e700918fa3ea2bce8714a72eb5d4bfc80) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.6.7

### Patch Changes

- [`62cda1c`](https://github.com/motebit/motebit/commit/62cda1cca70562f2f54de6649eae070548a97389) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.6.6

### Patch Changes

- [`349939f`](https://github.com/motebit/motebit/commit/349939f7533ac2a73ef99cf4cc2413cd78849ce7) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`349939f`](https://github.com/motebit/motebit/commit/349939f7533ac2a73ef99cf4cc2413cd78849ce7) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.6.5

### Patch Changes

- [`e3173f0`](https://github.com/motebit/motebit/commit/e3173f0de119d4c0dd3fbe91de185f075ad0df99) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.6.4

### Patch Changes

- [`a58cc9a`](https://github.com/motebit/motebit/commit/a58cc9a6e79fc874151cb7044b4846acd855fbb2) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.6.3

### Patch Changes

- [`15a81c5`](https://github.com/motebit/motebit/commit/15a81c5d4598cacd551b3024db49efb67455de94) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`8899fcd`](https://github.com/motebit/motebit/commit/8899fcd55def04c9f2b6e34a182ed1aa8c59bf71) Thanks [@hakimlabs](https://github.com/hakimlabs)! - Wrong passphrase: calm reset guide instead of jargon error

## 0.6.2

### Patch Changes

- [`f246433`](https://github.com/motebit/motebit/commit/f2464332f3ec068aeb539202bd32f081b23c35b0) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`4a152f0`](https://github.com/motebit/motebit/commit/4a152f029f98145778a2e84b46b379fa811874cb) Thanks [@hakimlabs](https://github.com/hakimlabs)! - First-launch passphrase: explain identity before prompting

## 0.6.1

### Patch Changes

- [`1bdd3ae`](https://github.com/motebit/motebit/commit/1bdd3ae35d2d7464dce1677d07af39f5b0026ba1) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`2c5a6a9`](https://github.com/motebit/motebit/commit/2c5a6a98754a625db8c13bc0b5a686e5198de34d) Thanks [@hakimlabs](https://github.com/hakimlabs)! - First-run UX: calm setup guide instead of raw API key error

## 0.6.0

### Minor Changes

- [`ca36ef3`](https://github.com/motebit/motebit/commit/ca36ef3d686746263ac0216c7f6e72a63248cc12) Thanks [@hakimlabs](https://github.com/hakimlabs)! - v0.6.0: zero-dep verify, memory calibration, CLI republish
  - @motebit/sdk: Core types for the motebit protocol — state vectors, identity, memory, policy, tools, agent delegation, trust algebra, execution ledger, credentials. Zero deps, MIT
  - @motebit/crypto: Verify any motebit artifact — identity files, execution receipts, verifiable credentials, presentations. One function, zero runtime deps (noble bundled), MIT
  - create-motebit: Scaffold signed identity and runnable agent projects. Key rotation with signed succession. --agent mode for MCP-served agents. Zero runtime deps, MIT
  - motebit: Operator console — REPL, daemon, MCP server mode, delegation, identity export/verify/rotate, credential management, budget/settlement. BSL-1.1 (converts to Apache-2.0)
  - Memory system: calibrated tagging prompt, consolidation dedup (REINFORCE no longer creates nodes), self-referential filter, valid_until display filtering across all surfaces
  - Empty-response guard: re-prompt when tag stripping yields no visible text after tool calls
  - Governor fix: candidate modifications (confidence cap, sensitivity reclassification) now respected in turn loop

## 0.5.3

### Patch Changes

- [`268033b`](https://github.com/motebit/motebit/commit/268033b7c7163949ab2510a7d599f60b5279009b) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`8efad8d`](https://github.com/motebit/motebit/commit/8efad8d77a5c537df3866771e28a9123930cf3f8) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`61eca71`](https://github.com/motebit/motebit/commit/61eca719ab4c6478be62fb9d050bdb8a56c8fc88) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`cb26e1d`](https://github.com/motebit/motebit/commit/cb26e1d5848d69e920b59d903c8ccdd459434a6f) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`758efc2`](https://github.com/motebit/motebit/commit/758efc2f29f975aedef04fa8b690e3f198d093e3) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`95c69f1`](https://github.com/motebit/motebit/commit/95c69f1ecd3a024bb9eaa321bd216a681a52d69c) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`c3e76c9`](https://github.com/motebit/motebit/commit/c3e76c9d375fc7f8dc541d514c4d5c8812ee63ff) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`518eaf1`](https://github.com/motebit/motebit/commit/518eaf1f30beab0bd0cad741dfb0d4fb186f5027) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`8eecda1`](https://github.com/motebit/motebit/commit/8eecda1fa7dc087ecaef5f9fdccd8810b77d5170) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`03b3616`](https://github.com/motebit/motebit/commit/03b3616cda615a2239bf8d18d755e0dab6a66a1a) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`ed84cc3`](https://github.com/motebit/motebit/commit/ed84cc332a24b592129160ab7d95e490f26a237f) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`518eaf1`](https://github.com/motebit/motebit/commit/518eaf1f30beab0bd0cad741dfb0d4fb186f5027) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`ba2140f`](https://github.com/motebit/motebit/commit/ba2140f5f8b8ce760c5b526537b52165c08fcd64) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`e8643b0`](https://github.com/motebit/motebit/commit/e8643b00eda79cbb373819f40f29008346b190c8) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`6fa9d8f`](https://github.com/motebit/motebit/commit/6fa9d8f87a4d356ecb280c513ab30648fe02af50) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`10226f8`](https://github.com/motebit/motebit/commit/10226f809c17d45bd8a785a0a62021a44a287671) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`0624e99`](https://github.com/motebit/motebit/commit/0624e99490e313f33bd532eadecbab7edbd5f2cf) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`c4646b5`](https://github.com/motebit/motebit/commit/c4646b5dd382465bba72251e1a2c2e219ab6d7b4) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`0605dfa`](https://github.com/motebit/motebit/commit/0605dfae8e1644b84227d386863ecf5afdb18b87) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`c832ce2`](https://github.com/motebit/motebit/commit/c832ce2155959ef06658c90fd9d7dc97257833fa) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`813ff2e`](https://github.com/motebit/motebit/commit/813ff2e45a0d91193b104c0dac494bf814e68f6e) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`35d92d0`](https://github.com/motebit/motebit/commit/35d92d04cb6b7647ff679ac6acb8be283d21a546) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`b8f7871`](https://github.com/motebit/motebit/commit/b8f78711734776154fa723cbb4a651bcb2b7018d) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`916c335`](https://github.com/motebit/motebit/commit/916c3354f82caf55e2757e4519e38a872bc8e72a) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`401e814`](https://github.com/motebit/motebit/commit/401e8141152eafa67fc8877d8268b02ba41b8462) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`70986c8`](https://github.com/motebit/motebit/commit/70986c81896c337d99d3da8b22dff3eb3df0a52c) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`8632e1d`](https://github.com/motebit/motebit/commit/8632e1d74fdb261704026c4763e06cec54a17dba) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`5427d52`](https://github.com/motebit/motebit/commit/5427d523d7a8232b26e341d0a600ab97b190b6cf) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`78dfb4f`](https://github.com/motebit/motebit/commit/78dfb4f7cfed6c487cb8113cee33c97a3d5d608c) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`dda8a9c`](https://github.com/motebit/motebit/commit/dda8a9cb605a1ceb25d81869825f73077c48710c) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`dd2f93b`](https://github.com/motebit/motebit/commit/dd2f93bcacd99439e2c6d7fb149c7bfdf6dcb28b) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.5.2

### Patch Changes

- [`daa55b6`](https://github.com/motebit/motebit/commit/daa55b623082912eb2a7559911bccb9a9de7052f) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`1d06551`](https://github.com/motebit/motebit/commit/1d06551bff646336aa369b3c126bbd40aa13b806) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`1d06551`](https://github.com/motebit/motebit/commit/1d06551bff646336aa369b3c126bbd40aa13b806) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`fd9c3bd`](https://github.com/motebit/motebit/commit/fd9c3bd496c67394558e608c89af2b43df005fdc) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`5d285a3`](https://github.com/motebit/motebit/commit/5d285a32108f97b7ce69ef70ea05b4a53d324c64) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`54f846d`](https://github.com/motebit/motebit/commit/54f846d066c416db4640835f8f70a4eedaca08e0) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`2b9512c`](https://github.com/motebit/motebit/commit/2b9512c8ba65bde88311ee99ea6af8febed83fe8) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`2ecd003`](https://github.com/motebit/motebit/commit/2ecd003cdb451b1c47ead39e945898534909e8b1) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`fd24d60`](https://github.com/motebit/motebit/commit/fd24d602cbbaf668b65ab7e1c2bcef5da66ed5de) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`7cc64a9`](https://github.com/motebit/motebit/commit/7cc64a90bccbb3ddb8ba742cb0c509c304187879) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`5653383`](https://github.com/motebit/motebit/commit/565338387f321717630f154771d81c3fc608880c) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`753e7f2`](https://github.com/motebit/motebit/commit/753e7f2908965205432330c7f17a93683644d719) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`10a4764`](https://github.com/motebit/motebit/commit/10a4764cd35b74bf828c31d07ece62830bc047b2) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

## 0.5.1

### Patch Changes

- [`9cd8d46`](https://github.com/motebit/motebit/commit/9cd8d4659f8e9b45bf8182f5147e37ccda304606) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`d7ca110`](https://github.com/motebit/motebit/commit/d7ca11015e1194c58f7a30d653b2e6a9df93149e) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`48d2165`](https://github.com/motebit/motebit/commit/48d21653416498f2ff83ea7ba570cc9254a4d29b) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`f275b4c`](https://github.com/motebit/motebit/commit/f275b4cccfa4c72e58baf595a8abc231882a13fc) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`8707f90`](https://github.com/motebit/motebit/commit/8707f9019d5bbcaa7ee7013afc3ce8061556245f) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`a20eddd`](https://github.com/motebit/motebit/commit/a20eddd579b47dda7a0f75903dfd966083edb1ea) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`8eef02c`](https://github.com/motebit/motebit/commit/8eef02c777ae6e00ca58f0d0bf92011463d4d3e7) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`a742b1e`](https://github.com/motebit/motebit/commit/a742b1e762a97e520633083d669df2affa132ddf) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`04b9038`](https://github.com/motebit/motebit/commit/04b9038d23dcadec083ae970d4c05b2f3ce27c3f) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`bfafe4d`](https://github.com/motebit/motebit/commit/bfafe4d72a5854db551888a4264058255078eab1) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

- [`527c672`](https://github.com/motebit/motebit/commit/527c672e43b6f389259413f440fb3510fa9e1de0) Thanks [@hakimlabs](https://github.com/hakimlabs)! - auto-generated patch bump

All notable changes to the `motebit` CLI are documented here. For full project history, see the [root changelog](../../CHANGELOG.md).

## [0.3.0] - 2026-03-13

### Added

- `motebit id` subcommand — display identity card (motebit_id, did:key, public key, device)
- `motebit credentials` subcommand — list and inspect W3C Verifiable Credentials
- `motebit ledger <goalId>` subcommand — view execution ledger for a goal
- `/graph` command — memory graph health summary
- `/curious` command — show fading memories the agent has noticed
- `/agents` enhanced — trust levels, Beta-binomial reputation, task history
- Intelligence gradient display in `/state`
- Curiosity-driven memory maintenance during conversations
- `motebit export` expanded — writes full bundle directory (identity + credentials + presentation + budget + gradient)
- `motebit verify <dir>` expanded — validates identity files, VC proofs, VP integrity, and bundle cross-references

## [0.2.0] - 2026-03-10

### Added

- Published to npm as `motebit`
- REPL chat, daemon mode, operator console, MCP server mode
- Subcommands: `id`, `export`, `verify`, `run`, `goal`, `approvals`
- Slash commands: `/model`, `/memories`, `/graph`, `/curious`, `/state`, `/forget`, `/export`, `/sync`, `/clear`, `/tools`, `/mcp`, `/agents`, `/operator`, `/help`, `/summarize`, `/conversations`, `/conversation`, `/goals`, `/goal`, `/approvals`, `/reflect`, `/discover`
- MCP server mode (`motebit --serve`) with stdio and HTTP transport
