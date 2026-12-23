/**
 * Tamper checks for #970 — a policy denial's reason (the owner's governance
 * configuration: operator mode, the allowed-domains list, the denylist, the
 * approval band) never reaches another principal; it gets the fixed
 * `FOREIGN_REFUSAL_MESSAGE` (the #943 mechanism). Each entry reverts the fix
 * on ONE path and names the test that must go red:
 *
 *   - the AI loop's tool result for a foreign turn
 *     (packages/ai-core/src/loop.ts) — the model's reply goes to the stranger:
 *     motebit_query non-streaming (`sendMessage`), streaming
 *     (`sendMessageStreaming`), and motebit_task (`handleAgentTask`);
 *   - the runtime's wiring of the fixed text onto a foreign turn's loop deps
 *     (`loopDepsForTurn`, packages/runtime/src/motebit-runtime.ts);
 *   - the direct no-loop execution of a foreign task (`executeToolGated`);
 *   - an attached frontend's `tool_execute` frame, its deny and its approval
 *     branch (packages/runtime/src/attached-surface.ts);
 *   - the MCP server's policy doors — a served tool (`handleToolCall`) and
 *     the synthetic tools (`validateSyntheticTool`), one helper
 *     (`policyRefusal`, packages/mcp-server/src/index.ts).
 *
 * Plus one entry for the owner side: a loop that redacted the OWNER's turn
 * too turns the owner test red.
 *
 *   node scripts/tampers/foreign-policy-denial.ts
 */
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runTampers, type TamperEntry } from "../lib/tamper-runner.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

const LOOP = "packages/ai-core/src/loop.ts";
const RUNTIME = "packages/runtime/src/motebit-runtime.ts";
const ATTACHED = "packages/runtime/src/attached-surface.ts";
const MCP = "packages/mcp-server/src/index.ts";

const RUNTIME_TEST = "src/__tests__/foreign-policy-denial-reason.test.ts";
const MCP_TEST = "src/__tests__/foreign-policy-denial.test.ts";

const LOOP_D = "#970 — the AI loop: a foreign turn's model reads the fixed refusal";
const loopForeign = (door: string) =>
  `${LOOP_D} domain allowlist via ${door}: foreign reads FOREIGN_REFUSAL_MESSAGE; the owner's event log keeps the reason`;
const loopOwner = (door: string) =>
  `${LOOP_D} domain allowlist via ${door}: the owner's own turn reads the descriptive reason, and the decision is identical`;
const GATED_D = "#970 — executeToolGated: a foreign caller's refusal is the fixed reason";
const ATT_D = "#970 — attached-surface tool_execute: a non-owner frame gets the fixed reason";
const mcpRed = (door: string, c: string) =>
  `#970 — ${door}: a non-owner's policy refusal is the fixed reason ${c}: an HTTP caller gets FOREIGN_REFUSAL_MESSAGE; the stdio owner the descriptive text; the decision identical`;

/** The loop's foreign tool result, reverted to the gate's reason. */
const LOOP_REVERT = {
  file: LOOP,
  from: `error: foreign ? (deps.foreignRefusal ?? "denied") : decision.reason,`,
  to: `error: decision.reason,`,
};

const TAMPERS: TamperEntry[] = [
  // ── the AI loop, one entry per door ──
  ...(["sendMessage", "sendMessageStreaming", "handleAgentTask"] as const).map(
    (door): TamperEntry => ({
      name: `loop: a foreign turn's model reads the reason (${door})`,
      edits: [LOOP_REVERT],
      pkg: "@motebit/runtime",
      test: RUNTIME_TEST,
      red: loopForeign(door),
      rebuild: ["@motebit/ai-core"],
    }),
  ),
  {
    name: "loop: the owner's turn is redacted too",
    edits: [
      {
        file: LOOP,
        from: `error: foreign ? (deps.foreignRefusal ?? "denied") : decision.reason,`,
        to: `error: true ? (deps.foreignRefusal ?? "denied") : decision.reason,`,
      },
    ],
    pkg: "@motebit/runtime",
    test: RUNTIME_TEST,
    red: loopOwner("sendMessageStreaming"),
    rebuild: ["@motebit/ai-core"],
  },
  // ── the runtime's wiring of the fixed text onto a foreign turn ──
  {
    name: "runtime: a foreign turn's loop deps carry no fixed refusal",
    edits: [
      {
        file: RUNTIME,
        from: "return { ...deps, foreignPrincipal, foreignRefusal, policyGate, ...turnTools, ...turnMeter };",
        to: "return { ...deps, foreignPrincipal, policyGate, ...turnTools, ...turnMeter };",
      },
    ],
    pkg: "@motebit/runtime",
    test: RUNTIME_TEST,
    red: loopForeign("sendMessageStreaming"),
  },
  // ── executeToolGated (serve --direct motebit_task, relay dispatch) ──
  ...(
    [
      ["denylist", "denylist"],
      ["operator mode", "operator mode"],
      ["domain allowlist", "domain allowlist"],
    ] as const
  ).map(([label, c]): TamperEntry => ({
    name: `executeToolGated: a foreign caller reads the reason (${label})`,
    edits: [
      {
        file: RUNTIME,
        from: "const why = foreign\n        ? FOREIGN_REFUSAL_MESSAGE\n        : !decision.allowed",
        to: "const why = !decision.allowed",
      },
    ],
    pkg: "@motebit/runtime",
    test: RUNTIME_TEST,
    red: `${GATED_D} ${c}: foreign gets FOREIGN_REFUSAL_MESSAGE, the owner the reason, the decision identical`,
  })),
  // ── the attached frontend's tool_execute frame ──
  {
    name: "attached-surface: a non-owner frame reads the deny reason",
    edits: [
      {
        file: ATTACHED,
        from: 'error: ownerCall\n            ? `denied by policy: ${decision.reason ?? "denied"}`\n            : FOREIGN_REFUSAL_MESSAGE,',
        to: 'error: `denied by policy: ${decision.reason ?? "denied"}`,',
      },
    ],
    pkg: "@motebit/runtime",
    test: RUNTIME_TEST,
    red: `${ATT_D} operator mode: absent / "other" principal gets FOREIGN_REFUSAL_MESSAGE; "owner" the reason; the decision identical`,
  },
  {
    name: "attached-surface: a non-owner frame reads the approval-band note",
    edits: [
      {
        file: ATTACHED,
        from: '          error: ownerCall\n            ? "requires human approval',
        to: '          error: true\n            ? "requires human approval',
      },
    ],
    pkg: "@motebit/runtime",
    test: RUNTIME_TEST,
    red: `${ATT_D} a non-owner frame for a tool in the approval band gets the fixed reason; the owner the approval note`,
  },
  // ── the MCP server's policy doors ──
  ...(
    [
      ["handleToolCall (a served tool)", "denylist"],
      ["handleToolCall (a served tool)", "approval band"],
      ["validateSyntheticTool (motebit_query, motebit_task, …)", "operator mode"],
      ["validateSyntheticTool (motebit_query, motebit_task, …)", "domain allowlist"],
    ] as const
  ).map(([door, c]): TamperEntry => ({
    name: `mcp-server: an HTTP caller reads the reason (${door.split(" ")[0]}, ${c})`,
    edits: [
      {
        file: MCP,
        from: 'servedPrincipal(extra, this.transportKind) !== "owner"\n        ? FOREIGN_REFUSAL_MESSAGE\n        : decision.requiresApproval',
        to: "decision.requiresApproval",
      },
    ],
    pkg: "@motebit/mcp-server",
    test: MCP_TEST,
    red: mcpRed(door, c),
  })),
];

await runTampers(TAMPERS, { root: ROOT });
