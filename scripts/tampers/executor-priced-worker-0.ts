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
 *   - the REPL's `/delegate` stops naming its worker as `target_agent`;
 *   - the socket plan-step adapter retries a 402 again (the typed
 *     `refusedPayment` marker unset), breaks on message text instead of the
 *     marker (cold review F2: a worker's receipt text can contain
 *     "(HTTP 402)"), or drops the relay's `error` text from a 402.
 *
 * Not tampered, and why: `RelayClient.SubmitTaskRequest.target_agent` is a
 * type only (removing it is a compile error in the REPL, not a behaviour);
 * the docs change is prose.
 *
 * Release line 2.3.x (motebit 2.3.2): main's four desktop entries are not
 * here, because the desktop change is not part of this backport (desktop is
 * not published from this line).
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
const SOCKET = "packages/planner/src/delegation-adapter.ts";

const T_RUNTIME = "src/__tests__/executor-priced-worker-pr0.test.ts";
const T_REPL = "src/__tests__/repl-delegate-target-923.test.ts";
const T_SOCKET = "src/__tests__/socket-adapter-402-break.test.ts";

const SELF = "#923 PR 0: cmdSelfTest names itself as its worker (cells 13, 24)";
const CODED = "#923 PR 0: a coded 402 is printed in the relay's own words (cell 24)";
const CLASS = "#923 PR 0: classifyRelayError reads TASK_NO_ELIGIBLE_WORKER (cell 10, client side)";
const REPL_D = "#923 PR 0: REPL /delegate names its worker (cell 24)";
const SOCK_D = "#923 PR 0: the socket adapter stops on a 402";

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
];

void runTampers(TAMPERS, { root: ROOT });
