#!/usr/bin/env node
// Tamper check for the CLI small-bugs group 1 (#1300, #1296, #1298, #973).
//
// Each entry removes one clause of a fix and names the test expected to go
// red. The shared runner (scripts/lib/tamper-runner.ts) applies each tamper
// in an isolated copy, so this never edits the working tree.
//
//   node apps/cli/src/__tests__/cli-small-bugs-group1.tampers.mjs [--concurrency=N]
//
// Not tampered (stated): `handleDoctor`'s wiring of `treasuryDoctorCheck`
// (doctor has no harness that drives the whole command; the check itself is
// tampered through the shared reader), and the run path's log line when a
// receipt is skipped (output only).

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runTampers } from "../../../../scripts/lib/tamper-runner.ts";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..", "..", "..");
const CLI = "motebit";

const BEARER_SRC = "apps/cli/src/task-result-bearer.ts";
const DAEMON_SRC = "apps/cli/src/daemon.ts";
const TERMINAL_SRC = "apps/cli/src/terminal.ts";
const INDEX_SRC = "apps/cli/src/index.ts";
const SLASH_SRC = "apps/cli/src/slash-commands.ts";
const SHAPES_SRC = "apps/cli/src/relay-response-shapes.ts";
const LEDGER_SRC = "apps/cli/src/subcommands/ledger.ts";
const TREASURY_SRC = "apps/cli/src/treasury-reconciliation-overview.ts";
const RELAY_ROUTE_SRC = "services/relay/src/index.ts";
const SMOKE_SRC = "apps/cli/src/subcommands/smoke.ts";
const SYNC_SRC = "apps/cli/src/subcommands/sync.ts";
const MIGRATE_SRC = "apps/cli/src/subcommands/migrate.ts";
const SKILLS_SRC = "apps/cli/src/subcommands/skills.ts";
const SEED_SRC = "apps/cli/src/subcommands/seed.ts";
const T_SMOKE = "src/__tests__/smoke.test.ts";
const T_TTY_WIRING = "src/__tests__/terminal-tty-wiring.test.ts";
const TTY_WIRING = "terminal wiring on a TTY stdin (#1296 review)";

const T_BEARER = "src/__tests__/task-result-bearer.test.ts";
const T_PIPED = "src/__tests__/terminal-piped-input-1296.test.ts";
const T_SHAPES = "src/__tests__/slash-relay-shapes-1298.test.ts";
const T_TREASURY = "src/__tests__/treasury-reconciliation-overview-973.test.ts";

const PIPE = "renderer: piped typeahead and end of input (#1296)";
const SIB = "the sibling relay readers survive a malformed answer (#1298)";
const PROP = "/proposal <id> survives a malformed relay answer (#1298)";
const CLI973 = "the CLI reads the relay's shape (#973)";
const TTY = "a terminal's keys are exactly main's (#1296 review)";
const CONSENT = "consent questions never read a pipe (#1296 review)";
const READLINE_PIN = `${CONSENT} every y/n consent read named in consent.ts's scope goes through consentReadable (type-to-confirm is out of scope)`;

const TAMPERS = [
  // ── #1300 ────────────────────────────────────────────────────────────
  {
    name: "#1300 postTaskResult posts with a null bearer",
    test: T_BEARER,
    red: "postTaskResult (#1300) never sends `Bearer null`: with no bearer it skips the post and says why",
    edits: [
      { file: BEARER_SRC, from: `if (bearer == null || bearer === "") {`, to: `if (false) {` },
    ],
  },
  {
    name: "#1300 the run path hand-builds `Bearer ${resultToken}` again",
    test: T_BEARER,
    red: "taskResultBearer both daemon receipt posts send through postTaskResult, never a hand-built header (#1300)",
    edits: [
      {
        file: DAEMON_SRC,
        from: `                  const post = await postTaskResult({
                    resultUrl,
                    receipt,
                    bearer: resultToken,
                  });`,
        to: `                  await fetch(resultUrl, {
                    method: "POST",
                    headers: {
                      "Content-Type": "application/json",
                      Authorization: \`Bearer \${resultToken}\`,
                    },
                    body: JSON.stringify(receipt),
                  });
                  const post: { posted: boolean; reason?: string } = { posted: true };`,
      },
    ],
  },
  // ── #1296 ────────────────────────────────────────────────────────────
  {
    name: "#1296 a pipe's \\n is not Enter",
    test: T_PIPED,
    red: "parseChunk Enter keys (#1296) a pipe's \\n is Enter",
    edits: [
      {
        file: TERMINAL_SRC,
        from: `if (!afterCR) events.push({ type: "key", key: "return", ctrl: false });`,
        to: `void afterCR;`,
      },
    ],
  },
  {
    name: "#1296 \\r\\n is two Enters",
    test: T_PIPED,
    red: "parseChunk Enter keys (#1296) \\r\\n is one Enter, and \\r alone is still Enter",
    edits: [
      {
        file: TERMINAL_SRC,
        from: `if (!afterCR) events.push({ type: "key", key: "return", ctrl: false });`,
        to: `events.push({ type: "key", key: "return", ctrl: false });`,
      },
    ],
  },
  {
    name: "#1296 stdin 'end' is not wired",
    test: T_PIPED,
    red: "piped REPL process (#1296) end of input with no /quit ends the REPL",
    edits: [{ file: TERMINAL_SRC, from: `  process.stdin.on("end", onStdinEnd);\n`, to: `` }],
  },
  {
    name: "#1296 piped typeahead dropped",
    test: T_PIPED,
    red: "piped REPL process (#1296) every piped line is read, then /quit exits",
    edits: [
      {
        file: TERMINAL_SRC,
        from: `if (typeaheadOn()) pending.push(event);`,
        to: `void typeaheadOn;`,
      },
    ],
  },
  {
    name: "#1296 end of input leaves the active read pending",
    test: T_PIPED,
    red: `${PIPE} end of input rejects the active read with InputClosedError`,
    edits: [
      { file: TERMINAL_SRC, from: `    reject?.(new InputClosedError());`, to: `    void reject;` },
    ],
  },
  {
    name: "#1296 a final unterminated line is dropped at end of input",
    test: T_PIPED,
    red: `${PIPE} a final line with no trailing newline is submitted at end of input`,
    edits: [
      {
        file: TERMINAL_SRC,
        from: `    if (inputState.line !== "") {\n      submit();\n      return;\n    }\n`,
        to: ``,
      },
    ],
  },
  {
    name: "#1296 the coordinator REPL ignores InputClosedError",
    test: T_PIPED,
    red: "the coordinator REPL exits on end of input (#1296) index.ts routes InputClosedError from readInput to the /quit exit path",
    edits: [
      {
        file: INDEX_SRC,
        from: `if (err instanceof InputClosedError) void exitRepl();`,
        to: `void err;`,
      },
    ],
  },
  // ── #1298 ────────────────────────────────────────────────────────────
  {
    name: "#1298 /proposal casts the relay answer (the original crash)",
    test: T_SHAPES,
    red: `${PROP} prints the shape refusal for no participants`,
    edits: [
      {
        file: SLASH_SRC,
        from: `          const detail = readProposalDetail(detailResult.data);
          if (detail.ok) proposalData = detail.value;
          else proposalShapeProblem = detail.problem;`,
        to: `          proposalData = detailResult.data as ProposalDetail;`,
      },
    ],
  },
  {
    name: "#1298 /proposal prints relay status unsanitized",
    test: T_SHAPES,
    red: `${PROP} a well-formed answer prints with relay escapes stripped`,
    edits: [
      {
        file: SLASH_SRC,
        from: "console.log(`  Status:    ${sanitizeRelayText(proposal.status)}`);",
        to: "console.log(`  Status:    ${proposal.status}`);",
      },
    ],
  },
  {
    name: "#1298 respond answer status unchecked",
    test: T_SHAPES,
    red: `${PROP} a respond answer of {} is refused, not printed as undefined`,
    edits: [
      {
        file: SHAPES_SRC,
        from: `  if (!isObj(body)) return bad("not a JSON object");\n  if (!isStr(body.status)) return bad("status missing or not a string");\n  return good({ status: body.status, all_responded: body.all_responded === true });`,
        to: `  if (!isObj(body)) return bad("not a JSON object");\n  return good({ status: body.status as string, all_responded: body.all_responded === true });`,
      },
    ],
  },
  {
    name: "#1298 /proposals list unchecked",
    test: T_SHAPES,
    red: `${SIB} /proposals on {} prints the shape refusal`,
    edits: [
      {
        file: SHAPES_SRC,
        from: `  if (!Array.isArray(body.proposals)) return bad("proposals missing or not an array");\n`,
        to: ``,
      },
      {
        file: SHAPES_SRC,
        from: `of body.proposals.entries()`,
        to: `of (body.proposals as unknown[]).entries()`,
      },
    ],
  },
  {
    name: "#1298 /propose ack unchecked",
    test: T_SHAPES,
    red: `${SIB} /propose on {"status":"ok"} prints the shape refusal`,
    edits: [
      {
        file: SHAPES_SRC,
        from: `  if (!isStr(body.proposal_id)) return bad("proposal_id missing or not a string");\n  return good({ proposal_id: body.proposal_id });`,
        to: `  return good({ proposal_id: body.proposal_id as string });`,
      },
    ],
  },
  {
    name: "#1298 /discover agents unchecked",
    test: T_SHAPES,
    red: `${SIB} /discover on {} prints the shape refusal`,
    edits: [
      {
        file: SHAPES_SRC,
        from: `  if (!Array.isArray(body.agents)) return bad("agents missing or not an array");\n`,
        to: ``,
      },
    ],
  },
  {
    name: "#1298 /delegate prefix resolution unchecked (same reader)",
    test: T_SHAPES,
    red: `${SIB} /delegate on {} prints the shape refusal`,
    edits: [
      {
        file: SHAPES_SRC,
        from: `  if (!Array.isArray(body.agents)) return bad("agents missing or not an array");\n`,
        to: ``,
      },
    ],
  },
  {
    name: "#1298 /deposits amount unchecked",
    test: T_SHAPES,
    red: `${SIB} /deposits on {"transactions":[{"type":"deposit","created_at":"2026-01-01T00:00:00.000Z"}]} prints the shape refusal`,
    edits: [
      {
        file: SHAPES_SRC,
        from: "    if (!isNum(tx.amount)) return bad(`transactions[${i}].amount missing or not a number`);\n",
        to: ``,
      },
      { file: SHAPES_SRC, from: `amount: tx.amount,`, to: `amount: tx.amount as number,` },
    ],
  },
  {
    name: "#1298 /ledger throws on a bad timestamp",
    test: T_SHAPES,
    red: `${SIB} /ledger renders a manifest with missing or bad fields as dashes, never a throw`,
    edits: [
      {
        file: LEDGER_SRC,
        from: "lines.push(`  started_at     ${isoOrDash(manifest.started_at)}`);",
        to: 'lines.push(`  started_at     ${manifest.started_at != null ? new Date(manifest.started_at as number).toISOString() : "—"}`);',
      },
    ],
  },
  // ── #973 ─────────────────────────────────────────────────────────────
  {
    name: "#973 the reader accepts a body without chains[]",
    test: T_TREASURY,
    red: `${CLI973} refuses the old top-level shape, naming chains[]`,
    edits: [
      {
        file: TREASURY_SRC,
        from: `  if (!Array.isArray(body.chains)) return bad("chains missing or not an array");\n`,
        to: ``,
      },
      {
        file: TREASURY_SRC,
        from: `of body.chains.entries()`,
        to: `of (body.chains as unknown[]).entries()`,
      },
    ],
  },
  {
    name: "#973 the overall verdict is the last chain's, not the worst enabled one",
    test: T_TREASURY,
    red: `${CLI973} motebit doctor's check passes a healthy relay and lists each chain`,
    edits: [
      {
        file: TREASURY_SRC,
        from: `if (SEVERITY[j.verdict] > SEVERITY[worst]) worst = j.verdict;`,
        to: `worst = j.verdict;`,
      },
    ],
  },
  {
    name: "#973 the pin bites: the relay renames chains[]",
    test: T_TREASURY,
    red: "the fixture is the relay route's shape (#973) the route answers { chains: [evm, ...solana], records }",
    edits: [
      {
        file: RELAY_ROUTE_SRC,
        from: `      chains: [evmChain, ...solanaChains],`,
        to: `      chain_entries: [evmChain, ...solanaChains],`,
      },
    ],
  },
  // ── cold-review fixes ────────────────────────────────────────────────
  {
    name: "review 2: a terminal's Ctrl+J submits",
    test: T_PIPED,
    red: `${TTY} TTY "ab\\ncd\\r" is ONE line "abcd": Ctrl+J is not Enter on a terminal`,
    edits: [{ file: TERMINAL_SRC, from: `code === 0x0a && piped`, to: `code === 0x0a` }],
  },
  {
    name: "review 2: a terminal Enter carries \\r state into the next chunk",
    test: T_PIPED,
    red: `${TTY} a TTY Enter never swallows a following piped \\n (no carried \\r state)`,
    edits: [{ file: TERMINAL_SRC, from: `lastWasCR = piped;`, to: `lastWasCR = true;` }],
  },
  {
    name: "review 3: a non-interactive consent question reads anyway",
    test: T_PIPED,
    red: `${CONSENT} on non-interactive stdin askConsent answers no without reading, and says why`,
    edits: [{ file: TERMINAL_SRC, from: `if (!interactiveOn()) {`, to: `if (false) {` }],
  },
  {
    name: "review 3: a consent question consumes queued typeahead",
    test: T_PIPED,
    red: `${CONSENT} an interactive consent question never consumes typeahead queued before it`,
    edits: [
      {
        file: TERMINAL_SRC,
        from: `return readInput(promptText, false);`,
        to: `return readInput(promptText);`,
      },
    ],
  },
  {
    name: "review 3: askQuestion reads like an ordinary line",
    test: T_PIPED,
    red: "piped REPL process (#1296) a piped approval prompt answers no and leaves the scripted y unread",
    edits: [
      {
        file: TERMINAL_SRC,
        from: `return renderer.askConsent(promptText);`,
        to: `return renderer.readInput(promptText);`,
      },
    ],
  },
  {
    name: "review 3: consentReadable allows a non-TTY stdin",
    test: T_PIPED,
    red: `${CONSENT} consentReadable refuses a non-TTY stdin with the line, and allows a TTY`,
    edits: [
      {
        file: "apps/cli/src/consent.ts",
        from: `if (stdin.isTTY === true) return true;`,
        to: `return true;`,
      },
    ],
  },
  ...[
    [SYNC_SRC, `  if (!consentReadable()) return Promise.resolve(false);\n`, "sync"],
    [MIGRATE_SRC, `  if (!consentReadable()) return false;\n`, "migrate --waive"],
    [SKILLS_SRC, `  if (!consentReadable()) return false;\n`, "skills run"],
  ].map(([file, from, label]) => ({
    name: `review 3: ${label} reads consent from a pipe`,
    test: T_PIPED,
    red: READLINE_PIN,
    edits: [{ file, from, to: `` }],
  })),
  {
    name: "review 3: seed acknowledgment read from a pipe",
    test: T_PIPED,
    red: READLINE_PIN,
    edits: [{ file: SEED_SRC, from: `const ack = !consentReadable()`, to: `const ack = !true` }],
  },
  {
    name: "review 4: smoke's chain lines use the verdict= key",
    test: T_SMOKE,
    red: "handleSmokeReconciliation multi-chain: a disabled EVM loop beside a healthy Solana loop is healthy (#973)",
    edits: [{ file: SMOKE_SRC, from: ` chain_status=\${c.verdict}`, to: ` verdict=\${c.verdict}` }],
  },
  {
    name: "review 5: one malformed discovery row refuses the list",
    test: T_SHAPES,
    red: `${SIB} /delegate <prefix> still resolves a valid match beside malformed rows`,
    edits: [
      {
        file: SHAPES_SRC,
        from: `      skipped++;\n      continue;`,
        to: `      skipped++;\n      return bad("a malformed agent row");`,
      },
    ],
  },
  // ── second cold review ───────────────────────────────────────────────
  {
    name: "review-2 item 2: onStdinData parses a terminal as a pipe",
    test: T_TTY_WIRING,
    red: `${TTY_WIRING} a TTY's "ab\\ncd\\r" through onStdinData is ONE line "abcd"`,
    edits: [
      {
        file: TERMINAL_SRC,
        from: `parseChunk(buf, handleBareEscape, process.stdin.isTTY !== true)`,
        to: `parseChunk(buf, handleBareEscape, true)`,
      },
    ],
  },
  {
    name: "review-2 item 2: the shared renderer keeps typeahead on a terminal",
    test: T_TTY_WIRING,
    red: `${TTY_WIRING} keys typed on a TTY while no prompt is up are not replayed into the next read`,
    edits: [
      {
        file: TERMINAL_SRC,
        from: `  typeahead: () => process.stdin.isTTY !== true,\n`,
        to: `  typeahead: () => true,\n`,
      },
    ],
  },
  {
    name: "review-2 item 4: a relay chain id is printed as given",
    test: T_SMOKE,
    red: "handleSmokeReconciliation a relay chain id or address holding verdict= cannot forge a verdict= line",
    edits: [
      {
        file: TREASURY_SRC,
        from: `return /[\\s="']/.test(clean) ? MALFORMED : clean;`,
        to: `return clean;`,
      },
    ],
  },
  // ── final review ─────────────────────────────────────────────────────
  ...[
    [
      T_SMOKE,
      "handleSmokeReconciliation a relay current_drift_micro holding verdict= and an OSC escape is never echoed",
    ],
    [T_TREASURY, `${CLI973} motebit doctor's check never echoes a forged drift or chain id`],
  ].map(([test, red]) => ({
    name: `final review: current_drift_micro is echoed unchecked (${test === T_SMOKE ? "smoke" : "doctor"})`,
    test,
    red,
    edits: [
      {
        file: TREASURY_SRC,
        from: ` && MICRO_AMOUNT.test(s.current_drift_micro)`,
        to: ``,
      },
    ],
  })),
  {
    name: "final review: doctor's failing detail prints the chain id as sanitized text",
    test: T_TREASURY,
    red: `${CLI973} motebit doctor's check never echoes a forged drift or chain id`,
    edits: [
      {
        file: "apps/cli/src/subcommands/doctor.ts",
        from: "on ${printableRelayToken(failing.chain)}",
        to: "on ${sanitizeRelayText(failing.chain)}",
      },
    ],
  },
  {
    name: "final review: doctor's passing detail prints chain ids as sanitized text",
    test: T_TREASURY,
    red: `${CLI973} motebit doctor's passing detail lists a forged chain id as (malformed)`,
    edits: [
      {
        file: "apps/cli/src/subcommands/doctor.ts",
        from: "`${printableRelayToken(j.chain)}: ${j.verdict}`",
        to: "`${sanitizeRelayText(j.chain)}: ${j.verdict}`",
      },
    ],
  },
  {
    name: "final review: a sixth y/n read outside consent.ts's scope",
    test: "src/__tests__/consent-scope.test.ts",
    red: "consent.ts's scope is enforced, not just written down (#1296 review) every stdin read and y/n prompt in apps/cli/src is one consent.ts accounts for",
    edits: [
      {
        file: "apps/cli/src/subcommands/doctor.ts",
        from: `detail: "endpoint not exposed (older relay)",`,
        to: `detail: "endpoint not exposed (older relay) [y/N]",`,
      },
    ],
  },
];

await runTampers(
  TAMPERS.map((t) => ({ ...t, pkg: CLI, edits: t.edits })),
  { root },
);
