/**
 * Tamper checks for #923 PR 0, "client first" (design
 * executor-priced-worker-binding-923 rev 7.1: scope row "PR 0", §3.1, cells
 * 10, 13 and 24, mutants M22 and M33). Each entry removes one piece of the
 * client change and must turn a BEHAVIOUR test red:
 *
 *   - M33: `cmdSelfTest` stops naming itself as `target_agent` (cell 13/24),
 *     or reads a coded 402 as "fund" again (cell 24), or prints the relay's
 *     text unsanitized;
 *   - M22: `classifyRelayError` stops mapping `TASK_NO_ELIGIBLE_WORKER` to
 *     `no_routing` (cell 10, client side);
 *   - the REPL's `/delegate` and the desktop delegate dialog stop naming
 *     their worker as `target_agent`; the desktop dialog reads a coded 402 as
 *     "add funds" again; agents.ts stops building its task body through
 *     `delegateSubmitBody` (inline, or naming another agent);
 *   - the socket plan-step adapter retries a 402 again (the typed
 *     `refusedPayment` marker unset), breaks on message text instead of the
 *     marker (cold review F2: a worker's receipt text can contain
 *     "(HTTP 402)"), or drops the relay's `error` text from a 402.
 *
 * Follow-ups deferred from PR 0 (#1347):
 *
 *   - the socket adapter breaks on a relay refusal of the submission by the
 *     typed `refusedSubmission` marker, never by matching "Relay task
 *     submission failed" in the message (a worker's receipt can say it);
 *   - sanitization, each site fed raw control bytes in a NON-JSON body or a
 *     parsed code: (A) `motebit delegate`'s non-402 refusal, (B) the REPL
 *     `/delegate`'s `err.body`, (C) the self-test's `detail`, (G) the
 *     self-test's 402 `code`, capped at 64;
 *   - siblings: the polling plan-step adapter (`delegate --plan`) breaks on
 *     typed `refusedPayment` / `refusedSubmission` markers, never on "HTTP
 *     402" or "Relay task submission failed" in the message;
 *     `describeDelegateSubmit402` sanitizes the 402 code (both `motebit
 *     delegate` and the REPL `/delegate`); `motebit delegate` sanitizes a
 *     discovery failure; the REPL's `relayFetch` sanitizes the text every
 *     caller prints;
 *   - print sites: `delegate --plan` (`planChunkLines`: a step failure, a
 *     plan failure or held reason, a worker's result summary;
 *     `sovereignAttemptFailedLine`) and the goal scheduler (a step failure, a
 *     plan failure or held reason, the goal's awaiting-result line);
 *   - cold review of f19d2316e: F1 the task and routed-agent ids in
 *     `step_delegated`; F2 the `delegate --plan` print loop
 *     (`printPlanChunks`: no raw re-print, each line to its stream); F3 a
 *     402's words capped by grapheme, never sliced by UTF-16 unit; F5
 *     `/connect`'s refused-registration body.
 *
 * Not tampered, and why: `RelayClient.SubmitTaskRequest.target_agent` is a
 * type only (removing it is a compile error in the REPL, not a behaviour);
 * the docs change is prose.
 *
 *   node scripts/tampers/executor-priced-worker-0.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const SELF_TEST = "packages/runtime/src/commands/self-test.ts";
const CLASSIFY = "packages/runtime/src/relay-delegation.ts";
const REPL = "apps/cli/src/slash-commands.ts";
const DESKTOP = "apps/desktop/src/ui/delegate-submit.ts";
const DESKTOP_AGENTS = "apps/desktop/src/ui/agents.ts";
const SOCKET = "packages/planner/src/delegation-adapter.ts";
const CLI_DELEGATE = "apps/cli/src/subcommands/delegate.ts";

const T_RUNTIME = "src/__tests__/executor-priced-worker-pr0.test.ts";
const T_REPL = "src/__tests__/repl-delegate-target-923.test.ts";
const T_DESKTOP = "src/__tests__/delegate-submit-923.test.ts";
const T_SOCKET = "src/__tests__/socket-adapter-402-break.test.ts";
const T_REFUSAL = "src/__tests__/socket-adapter-refusal-marker.test.ts";
const T_CLI_SAN = "src/__tests__/delegate-submit-sanitize-923.test.ts";
const T_RUNTIME_SAN = "src/__tests__/self-test-sanitize-923.test.ts";

const SELF = "#923 PR 0: cmdSelfTest names itself as its worker (cells 13, 24)";
const CODED = "#923 PR 0: a coded 402 is printed in the relay's own words (cell 24)";
const CLASS = "#923 PR 0: classifyRelayError reads TASK_NO_ELIGIBLE_WORKER (cell 10, client side)";
const REPL_D = "#923 PR 0: REPL /delegate names its worker (cell 24)";
const DESK_D = "#923 PR 0: desktop delegate dialog";
const SOCK_D = "#923 PR 0: the socket adapter stops on a 402";
const REFUSAL_D = "#923 PR 0 follow-up: the socket adapter's refusal marker";
const SAN_A = "#923 PR 0 follow-up: motebit delegate sanitizes a non-402 refusal (site A)";
const SAN_B = "#923 PR 0 follow-up: REPL /delegate sanitizes a non-402 refusal (site B)";
const SAN_CG = "#923 PR 0 follow-up: cmdSelfTest sanitizes relay text (sites C, G)";
const POLL = "packages/runtime/src/plan-step-adapter.ts";
const T_POLL = "src/__tests__/polling-adapter-refusal-923.test.ts";
const POLL_D = "#923 PR 0 follow-up: the polling adapter's refusal markers";
const SAN_CLI = "#923 PR 0 follow-up: motebit delegate sanitizes relay text (402 code, discovery)";
const SAN_REPL = "#923 PR 0 follow-up: REPL sanitizes relay text (402 code, relayFetch)";
const SCHED = "apps/cli/src/scheduler.ts";
const T_PLAN_SAN = "src/__tests__/delegate-plan-sanitize-923.test.ts";
const T_SCHED_SAN = "src/__tests__/scheduler-plan-sanitize-923.test.ts";
const PLAN_D = "#923 PR 0 follow-up: delegate --plan sanitizes relay and worker text";
const LOOP_D = "#923 PR 0 follow-up: delegate --plan's print loop";
const T_CONNECT = "src/__tests__/connect-registration-sanitize-923.test.ts";
const CONNECT_D = "#923 PR 0 follow-up: /connect sanitizes a refused registration";
const SCHED_D = "#923 PR 0 follow-up: the scheduler sanitizes plan failure text";
const POLL_BREAK =
  "          if (lastError.refusedSubmission === true || lastError.refusedPayment === true) {\n";
const CODE_402 =
  "      `The relay refused payment (${sanitizeRelayText(code, 64)}): ${sanitizeRelayText(words).slice(0, 300)}`,\n";

const TAMPERS: TamperEntry[] = [
  {
    name: "M33: the self-test no longer names itself as target_agent",
    edits: [{ file: SELF_TEST, from: "        target_agent: relay.motebitId,\n", to: "" }],
    pkg: "@motebit/runtime",
    test: T_RUNTIME,
    red: `${SELF} the submission is addressed to AND names this motebit as target_agent`,
  },
  {
    name: "M33: a coded 402 on the self-test reads as 'fund' again",
    edits: [
      {
        file: SELF_TEST,
        from: '    if (typeof code === "string" && code !== "") {\n      const words',
        to: '    if (typeof code === "string" && code === "\\u0000") {\n      const words',
      },
    ],
    pkg: "@motebit/runtime",
    test: T_RUNTIME,
    red: `${CODED} a 402 carrying a code reports the code and the relay's message, never 'fund'`,
  },
  {
    name: "the self-test prints the relay's words unsanitized",
    edits: [
      {
        file: SELF_TEST,
        from: "      return `${sanitizeRelayText(code, 64)}: ${sanitizeRelayText(words)}`;",
        to: "      return `${code}: ${words}`;",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_RUNTIME,
    red: `${CODED} the relay's words are sanitized before they reach a log line or a panel`,
  },
  {
    name: "M22: classifyRelayError drops the TASK_NO_ELIGIBLE_WORKER mapping",
    edits: [
      {
        file: CLASSIFY,
        from: '  if (relayCode === "TASK_NO_ELIGIBLE_WORKER") {\n    return { code: "no_routing", message, status };\n  }\n',
        to: "",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_RUNTIME,
    red: `${CLASS} 422 TASK_NO_ELIGIBLE_WORKER is no_routing, with the relay's message`,
  },
  {
    name: "REPL /delegate no longer names its worker as target_agent",
    edits: [{ file: REPL, from: "            target_agent: targetMotebitId,\n", to: "" }],
    pkg: "motebit",
    test: T_REPL,
    red: `${REPL_D} /delegate <own id> names this motebit as target_agent (a self-pin, never a routing request)`,
  },
  {
    name: "desktop delegate dialog no longer names its worker as target_agent",
    edits: [
      {
        file: DESKTOP,
        from: "  return { prompt, submitted_by: submitter, target_agent: target };",
        to: "  return { prompt, submitted_by: submitter } as never;",
      },
    ],
    pkg: "@motebit/desktop",
    test: T_DESKTOP,
    red: `${DESK_D} the body names the chosen agent as target_agent`,
  },
  {
    name: "desktop delegate dialog reads a coded 402 as 'add funds' again",
    edits: [
      {
        file: DESKTOP,
        from: '  if (typeof code === "string" && code !== "") {',
        to: '  if (typeof code === "string" && code === "\\u0000") {',
      },
    ],
    pkg: "@motebit/desktop",
    test: T_DESKTOP,
    red: `${DESK_D} a coded 402 is the relay's words, never 'add funds'`,
  },
  {
    name: "the socket adapter retries a 402 under a new key again (marker never set)",
    edits: [{ file: SOCKET, from: "        refused.refusedPayment = true;\n", to: "" }],
    pkg: "@motebit/planner",
    test: T_SOCKET,
    red: `${SOCK_D} a coded 402 is posted once, never retried under a new key, and reported in the relay's words`,
  },
  {
    name: "the socket adapter's 402 break matches the message again (F2)",
    edits: [
      {
        file: SOCKET,
        from: "        if (lastError.refusedPayment === true) {\n",
        to: '        if (lastError.message.includes("(HTTP 402)")) {\n',
      },
    ],
    pkg: "@motebit/planner",
    test: T_SOCKET,
    red: `${SOCK_D} a worker's failed receipt whose text says '(HTTP 402)' is still retried on another worker`,
  },
  {
    name: "desktop agents.ts builds the task body inline without target_agent",
    edits: [
      {
        file: DESKTOP_AGENTS,
        from: "        body: JSON.stringify(delegateSubmitBody(prompt, motebitId, currentTarget.motebit_id)),\n",
        to: "        body: JSON.stringify({ prompt, submitted_by: motebitId }),\n",
      },
    ],
    pkg: "@motebit/desktop",
    test: T_DESKTOP,
    red: `${DESK_D} agents.ts submits every task through delegateSubmitBody, naming the addressed agent`,
  },
  {
    name: "desktop agents.ts names the wrong agent as target_agent",
    edits: [
      {
        file: DESKTOP_AGENTS,
        from: "        body: JSON.stringify(delegateSubmitBody(prompt, motebitId, currentTarget.motebit_id)),\n",
        to: "        body: JSON.stringify(delegateSubmitBody(prompt, motebitId, motebitId)),\n",
      },
    ],
    pkg: "@motebit/desktop",
    test: T_DESKTOP,
    red: `${DESK_D} agents.ts submits every task through delegateSubmitBody, naming the addressed agent`,
  },
  {
    name: "the socket adapter drops the relay's `error` text from a 402",
    edits: [
      {
        file: SOCKET,
        from: '            typeof parsed.error === "string" && parsed.error !== "" ? parsed.error : parsed.message;\n',
        to: "            parsed.message;\n",
      },
    ],
    pkg: "@motebit/planner",
    test: T_SOCKET,
    red: `${SOCK_D} a coded 402 is posted once, never retried under a new key, and reported in the relay's words`,
  },
  {
    name: "the socket adapter's refusal break matches the message again",
    edits: [
      {
        file: SOCKET,
        from: "        if (lastError.refusedSubmission === true) {\n",
        to: '        if (lastError.message.includes("Relay task submission failed")) {\n',
      },
    ],
    pkg: "@motebit/planner",
    test: T_REFUSAL,
    red: `${REFUSAL_D} a worker's failed receipt whose text says 'Relay task submission failed' is still retried on another worker`,
  },
  {
    name: "the socket adapter's refusal marker is never set (a refusal is retried)",
    edits: [{ file: SOCKET, from: "      rejected.refusedSubmission = true;\n", to: "" }],
    pkg: "@motebit/planner",
    test: T_REFUSAL,
    red: `${REFUSAL_D} a 4xx refusal of the submission is posted once, whatever its body says`,
  },
  {
    name: "A: motebit delegate prints a non-402 refusal raw again",
    edits: [
      {
        file: CLI_DELEGATE,
        from: "      console.error(`Task submission failed (${submitRes.status}): ${sanitizeRelayText(text)}`);\n",
        to: "      console.error(`Task submission failed (${submitRes.status}): ${text.slice(0, 200)}`);\n",
      },
    ],
    pkg: "motebit",
    test: T_CLI_SAN,
    red: `${SAN_A} a 400 with raw control bytes in a non-JSON body prints clean and capped`,
  },
  {
    name: "B: the REPL /delegate prints err.body raw again",
    edits: [
      {
        file: REPL,
        from: '            `Task submission failed (${err.status}): ${sanitizeRelayText(err.body ?? "")}`,\n',
        to: '            `Task submission failed (${err.status}): ${(err.body ?? "").slice(0, 200)}`,\n',
      },
    ],
    pkg: "motebit",
    test: T_REPL,
    red: `${SAN_B} a 400 with raw control bytes in a non-JSON body prints clean and capped`,
  },
  {
    name: "C: the self-test returns its refusal body raw as detail",
    edits: [
      {
        file: SELF_TEST,
        from: "      detail: body ? sanitizeRelayText(body) : undefined,\n",
        to: "      detail: body ? body.slice(0, 200) : undefined,\n",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_RUNTIME_SAN,
    red: `${SAN_CG} C: a non-JSON refusal body with raw control bytes is returned clean and capped as detail`,
  },
  {
    name: "G: the self-test's 402 code loses its 64-grapheme cap",
    edits: [
      {
        file: SELF_TEST,
        from: "      return `${sanitizeRelayText(code, 64)}: ${sanitizeRelayText(words)}`;",
        to: "      return `${sanitizeRelayText(code)}: ${sanitizeRelayText(words)}`;",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_RUNTIME_SAN,
    red: `${SAN_CG} G: a 402 code with raw control bytes is printed clean and capped at 64`,
  },
  {
    name: "G: the self-test prints the 402 code raw (its words still sanitized)",
    edits: [
      {
        file: SELF_TEST,
        from: "      return `${sanitizeRelayText(code, 64)}: ${sanitizeRelayText(words)}`;",
        to: "      return `${code}: ${sanitizeRelayText(words)}`;",
      },
    ],
    pkg: "@motebit/runtime",
    test: T_RUNTIME_SAN,
    red: `${SAN_CG} G: a 402 code with raw control bytes is printed clean and capped at 64`,
  },
  {
    name: "polling adapter: the 402 marker is never set (a 402 is retried)",
    edits: [{ file: POLL, from: "      err.refusedPayment = true;\n", to: "" }],
    pkg: "@motebit/runtime",
    test: T_POLL,
    red: `${POLL_D} a 402 refusal is posted once, never retried`,
  },
  {
    name: "polling adapter: the submission-refusal marker is never set (a refusal is retried)",
    edits: [{ file: POLL, from: "      err.refusedSubmission = true;\n", to: "" }],
    pkg: "@motebit/runtime",
    test: T_POLL,
    red: `${POLL_D} a 4xx refusal of the submission is posted once, never retried`,
  },
  {
    name: "polling adapter: the 402 break matches '(HTTP 402)' in the message again",
    edits: [
      {
        file: POLL,
        from: POLL_BREAK,
        to: '          if (lastError.refusedSubmission === true || lastError.message.includes("HTTP 402")) {\n',
      },
    ],
    pkg: "@motebit/runtime",
    test: T_POLL,
    red: `${POLL_D} a worker's failed receipt whose text says '(HTTP 402)' is still retried on another worker`,
  },
  {
    name: "polling adapter: the refusal break matches 'Relay task submission failed' again",
    edits: [
      {
        file: POLL,
        from: POLL_BREAK,
        to: '          if (lastError.message.includes("Relay task submission failed") || lastError.refusedPayment === true) {\n',
      },
    ],
    pkg: "@motebit/runtime",
    test: T_POLL,
    red: `${POLL_D} a worker's failed receipt whose text says 'Relay task submission failed' is still retried on another worker`,
  },
  {
    name: "describeDelegateSubmit402 prints the 402 code raw (motebit delegate)",
    edits: [
      {
        file: CLI_DELEGATE,
        from: CODE_402,
        to: "      `The relay refused payment (${code}): ${sanitizeRelayText(words).slice(0, 300)}`,\n",
      },
    ],
    pkg: "motebit",
    test: T_CLI_SAN,
    red: `${SAN_CLI} a 402 code with raw control bytes is printed clean and capped at 64`,
  },
  {
    name: "describeDelegateSubmit402 prints the 402 code raw (REPL /delegate)",
    edits: [
      {
        file: CLI_DELEGATE,
        from: CODE_402,
        to: "      `The relay refused payment (${code}): ${sanitizeRelayText(words).slice(0, 300)}`,\n",
      },
    ],
    pkg: "motebit",
    test: T_REPL,
    red: `${SAN_REPL} /delegate: a 402 code with raw control bytes is printed clean and capped at 64`,
  },
  {
    name: "describeDelegateSubmit402 loses the code's 64-grapheme cap",
    edits: [
      {
        file: CLI_DELEGATE,
        from: CODE_402,
        to: "      `The relay refused payment (${sanitizeRelayText(code)}): ${sanitizeRelayText(words).slice(0, 300)}`,\n",
      },
    ],
    pkg: "motebit",
    test: T_CLI_SAN,
    red: `${SAN_CLI} a 402 code with raw control bytes is printed clean and capped at 64`,
  },
  {
    name: "motebit delegate prints a discovery failure raw again",
    edits: [
      {
        file: CLI_DELEGATE,
        from: "        console.error(`Discovery failed (${discoverRes.status}): ${sanitizeRelayText(text)}`);\n",
        to: "        console.error(`Discovery failed (${discoverRes.status}): ${text.slice(0, 200)}`);\n",
      },
    ],
    pkg: "motebit",
    test: T_CLI_SAN,
    red: `${SAN_CLI} a discovery failure with raw control bytes in a non-JSON body prints clean and capped`,
  },
  {
    name: "the REPL's relayFetch returns relay text raw again",
    edits: [
      {
        file: REPL,
        from: "    return { ok: false, status: resp.status, text: sanitizeRelayText(text) };\n",
        to: "    return { ok: false, status: resp.status, text: text.slice(0, 200) };\n",
      },
    ],
    pkg: "motebit",
    test: T_REPL,
    red: `${SAN_REPL} /discover: a relay failure with raw control bytes in a non-JSON body prints clean and capped`,
  },
  {
    name: "delegate --plan prints a step failure raw again",
    edits: [
      {
        file: CLI_DELEGATE,
        from: "${sanitizeRelayText(chunk.error, PLAN_FAILURE_TEXT_MAX)}",
        to: "${chunk.error}",
      },
    ],
    pkg: "motebit",
    test: T_PLAN_SAN,
    red: `${PLAN_D} step_failed: the error is printed clean and capped at 500`,
  },
  {
    name: "delegate --plan prints a plan failure raw again",
    edits: [
      {
        file: CLI_DELEGATE,
        from: "Plan failed: ${sanitizeRelayText(chunk.reason, PLAN_FAILURE_TEXT_MAX)}",
        to: "Plan failed: ${chunk.reason}",
      },
    ],
    pkg: "motebit",
    test: T_PLAN_SAN,
    red: `${PLAN_D} plan_failed: the reason is printed clean and capped at 500`,
  },
  {
    name: "delegate --plan prints a held plan's reason raw again",
    edits: [
      {
        file: CLI_DELEGATE,
        from: "Awaiting result: ${sanitizeRelayText(chunk.reason, PLAN_FAILURE_TEXT_MAX)}",
        to: "Awaiting result: ${chunk.reason}",
      },
    ],
    pkg: "motebit",
    test: T_PLAN_SAN,
    red: `${PLAN_D} plan_undetermined: the reason is printed clean and capped at 500`,
  },
  {
    name: "delegate --plan prints a worker's result summary raw again",
    edits: [
      {
        file: CLI_DELEGATE,
        from: 'const preview = sanitizeRelayText(chunk.step.result_summary ?? "");',
        to: 'const preview = chunk.step.result_summary ?? "";',
      },
    ],
    pkg: "motebit",
    test: T_PLAN_SAN,
    red: `${PLAN_D} step_completed: the worker's result summary is printed clean and capped at 200`,
  },
  {
    name: "delegate --plan prints a failed sovereign attempt's error raw again",
    edits: [
      {
        file: CLI_DELEGATE,
        from: "failed: ${sanitizeRelayText(error, PLAN_FAILURE_TEXT_MAX)}`;",
        to: "failed: ${error}`;",
      },
    ],
    pkg: "motebit",
    test: T_PLAN_SAN,
    red: `${PLAN_D} a failed sovereign attempt's error is printed clean and capped at 500`,
  },
  {
    name: "the scheduler prints a step failure raw again",
    edits: [
      { file: SCHED, from: "failed: ${planText(chunk.error)}]", to: "failed: ${chunk.error}]" },
    ],
    pkg: "motebit",
    test: T_SCHED_SAN,
    red: `${SCHED_D} step_failed: the error is printed clean and capped at 500`,
  },
  {
    name: "the scheduler prints a plan failure raw again",
    edits: [
      {
        file: SCHED,
        from: "[plan] failed: ${planText(chunk.reason)}",
        to: "[plan] failed: ${chunk.reason}",
      },
    ],
    pkg: "motebit",
    test: T_SCHED_SAN,
    red: `${SCHED_D} plan_failed: the reason is printed clean and capped at 500`,
  },
  {
    name: "the scheduler prints a held plan's reason raw again",
    edits: [
      {
        file: SCHED,
        from: "[plan] awaiting result: ${planText(chunk.reason)}",
        to: "[plan] awaiting result: ${chunk.reason}",
      },
    ],
    pkg: "motebit",
    test: T_SCHED_SAN,
    red: `${SCHED_D} plan_undetermined: the reason is printed clean and capped at 500`,
  },
  {
    name: "the scheduler prints the goal's awaiting-result note raw again",
    edits: [
      { file: SCHED, from: " ${planText(note)} (not a failure;", to: " ${note} (not a failure;" },
    ],
    pkg: "motebit",
    test: T_SCHED_SAN,
    red: `${SCHED_D} plan_undetermined: the goal's awaiting-result line is printed clean and capped at 500`,
  },
  {
    name: "F1: delegate --plan prints the task id raw (first 12 UTF-16 units) again",
    edits: [
      {
        file: CLI_DELEGATE,
        from: "(task: ${shortRelayId(chunk.task_id)}...)",
        to: "(task: ${chunk.task_id.slice(0, 12)}...)",
      },
    ],
    pkg: "motebit",
    test: T_PLAN_SAN,
    red: `${PLAN_D} step_delegated: hostile task and agent ids are printed clean, as their first 12 characters`,
  },
  {
    name: "F1: delegate --plan prints the routed agent id raw again",
    edits: [
      {
        file: CLI_DELEGATE,
        from: "` to ${shortRelayId(chunk.routing_choice.selected_agent)}...`",
        to: "` to ${chunk.routing_choice.selected_agent.slice(0, 12)}...`",
      },
    ],
    pkg: "motebit",
    test: T_PLAN_SAN,
    red: `${PLAN_D} step_delegated: hostile task and agent ids are printed clean, as their first 12 characters`,
  },
  {
    name: "F2: the delegate --plan loop re-prints a step's error raw",
    edits: [
      {
        file: CLI_DELEGATE,
        from: "  for await (const chunk of chunks) {\n",
        to: '  for await (const chunk of chunks) {\n    if (chunk.type === "step_failed") console.log(chunk.error);\n',
      },
    ],
    pkg: "motebit",
    test: T_PLAN_SAN,
    red: `${LOOP_D} each line goes to its stream (step_failed to stdout; plan_failed, plan_undetermined, plan_busy to stderr), clean`,
  },
  {
    name: "F2: the delegate --plan loop swaps stdout and stderr",
    edits: [
      {
        file: CLI_DELEGATE,
        from: '      if (out.stream === "error") console.error(out.text);\n',
        to: '      if (out.stream === "log") console.error(out.text);\n',
      },
    ],
    pkg: "motebit",
    test: T_PLAN_SAN,
    red: `${LOOP_D} each line goes to its stream (step_failed to stdout; plan_failed, plan_undetermined, plan_busy to stderr), clean`,
  },
  {
    name: "F2: the delegate --plan loop sends every line to stdout",
    edits: [
      {
        file: CLI_DELEGATE,
        from: '      if (out.stream === "error") console.error(out.text);\n',
        to: '      if (out.stream === "never") console.error(out.text);\n',
      },
    ],
    pkg: "motebit",
    test: T_PLAN_SAN,
    red: `${LOOP_D} each line goes to its stream (step_failed to stdout; plan_failed, plan_undetermined, plan_busy to stderr), clean`,
  },
  {
    name: "F3: a 402's words are cut by UTF-16 unit again",
    edits: [
      {
        file: CLI_DELEGATE,
        from: "${sanitizeRelayText(words, RELAY_TEXT_MAX)}`",
        to: "${sanitizeRelayText(words).slice(0, 300)}`",
      },
    ],
    pkg: "motebit",
    test: T_CLI_SAN,
    red: `${SAN_CLI} a 402's words are capped by grapheme with the 'more characters' suffix, never split mid-pair`,
  },
  {
    name: "F5: /connect prints a refused registration's body raw again",
    edits: [
      {
        file: REPL,
        from: "Registration failed: ${resp.status} ${sanitizeRelayText(body)}`",
        to: "Registration failed: ${resp.status} ${body}`",
      },
    ],
    pkg: "motebit",
    test: T_CONNECT,
    red: `${CONNECT_D} a 400 with raw control bytes in a non-JSON body prints clean and capped`,
  },
];

void runTampers(TAMPERS, { root: ROOT });
