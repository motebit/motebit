/**
 * #1298: a slash command reading relay JSON must not crash the REPL when the
 * answer lacks a field. `/proposal <id>` called `.slice` on
 * `proposal_id`/`initiator_motebit_id` outside any try/catch, so a 200 with
 * a body missing either threw a TypeError out of `handleLine` and the REPL
 * process exited. The sibling readers (`/propose`, `/proposals`,
 * `/proposal … accept`, `/discover`, `/delegate <prefix>`, `/deposits`,
 * `/ledger`) indexed the same way inside a catch, printing a raw TypeError.
 *
 * Each command is driven through `handleSlashCommand` against a stubbed
 * relay answering 200 with a malformed body: it must RESOLVE (never throw)
 * and print the shape refusal. A well-formed answer carrying terminal
 * escapes must print with them stripped (`sanitizeRelayText`).
 */
import { describe, it, expect, vi, afterEach } from "vitest";

await vi.hoisted(async () => {
  // CONFIG_DIR is read at module load: never the developer's ~/.motebit.
  const fs = await import("node:fs");
  const os = await import("node:os");
  const p = await import("node:path");
  process.env["MOTEBIT_CONFIG_DIR"] = fs.mkdtempSync(p.join(os.tmpdir(), "motebit-1298-cfg-"));
  for (const k of ["MOTEBIT_SYNC_URL", "MOTEBIT_API_TOKEN", "MOTEBIT_SYNC_TOKEN"])
    delete process.env[k];
});

import { bindOperatorTokenForTest } from "./bind-operator-token-for-test.js";
import { handleSlashCommand, type ReplContext } from "../index.js";
import {
  readDeposits,
  readDiscoveredAgents,
  readProposalDetail,
  readProposalList,
  readProposeAck,
} from "../relay-response-shapes.js";
import { renderLedgerSummary } from "../subcommands/ledger.js";
import type { MotebitRuntime } from "@motebit/runtime";
import type { MotebitDatabase } from "@motebit/persistence";
import type { CliConfig } from "../args.js";

const SELF = "00000000-0000-4000-8000-000000001298";
const PID = "11111111-2222-4333-8444-555555555555";
const RELAY = "http://relay.test";

/** Every request answers 200 with `body` (JSON), whatever the path; a
 * `post` body, when given, answers the POSTs instead. */
async function run(
  command: string,
  args: string,
  body: unknown,
  post?: unknown,
): Promise<{ printed: string[]; threw: unknown }> {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async (_url: string, init?: RequestInit) =>
        new Response(JSON.stringify(init?.method === "POST" && post !== undefined ? post : body), {
          status: 200,
        }),
    ),
  );
  const printed: string[] = [];
  const record = (...a: unknown[]): void => {
    printed.push(a.map(String).join(" "));
  };
  vi.spyOn(console, "log").mockImplementation(record);
  vi.spyOn(console, "error").mockImplementation(record);
  const repl: ReplContext = { moteDb: {} as MotebitDatabase, motebitId: SELF, mcpAdapters: [] };
  const config = { syncUrl: RELAY, syncToken: "operator-token" } as unknown as CliConfig;
  bindOperatorTokenForTest(process.env["MOTEBIT_CONFIG_DIR"]!, RELAY, "operator-token");
  let threw: unknown = undefined;
  try {
    await handleSlashCommand(command, args, {} as MotebitRuntime, config, undefined, repl);
  } catch (err: unknown) {
    threw = err;
  }
  return { printed, threw };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const MALFORMED: Array<[string, unknown]> = [
  ["an empty object", {}],
  ["null", null],
  ["an array", []],
];

const PROPOSAL_DETAIL_OK = {
  proposal_id: PID,
  plan_id: "plan-1",
  initiator_motebit_id: SELF,
  status: "pending",
  plan_snapshot: { goal: "g" },
  created_at: 1,
  expires_at: 2,
  updated_at: 1,
  participants: [{ motebit_id: SELF, assigned_steps: [0], response: null, responded_at: null }],
};

describe("/proposal <id> survives a malformed relay answer (#1298)", () => {
  for (const [label, body] of [
    ...MALFORMED,
    ["no proposal_id", { ...PROPOSAL_DETAIL_OK, proposal_id: undefined }],
    ["no initiator_motebit_id", { ...PROPOSAL_DETAIL_OK, initiator_motebit_id: undefined }],
    ["a numeric proposal_id", { ...PROPOSAL_DETAIL_OK, proposal_id: 42 }],
    ["no participants", { ...PROPOSAL_DETAIL_OK, participants: undefined }],
    [
      "a participant with no motebit_id",
      { ...PROPOSAL_DETAIL_OK, participants: [{ assigned_steps: [] }] },
    ],
    ["a string created_at", { ...PROPOSAL_DETAIL_OK, created_at: "soon" }],
  ] as Array<[string, unknown]>) {
    it(`prints the shape refusal for ${label}`, async () => {
      const { printed, threw } = await run("proposal", PID, body);
      expect(threw).toBeUndefined();
      expect(printed.join("\n")).toMatch(/Unexpected response from relay \(proposal\)/);
    });
  }

  for (const post of [{}, null, { status: 7 }]) {
    it(`a respond answer of ${JSON.stringify(post)} is refused, not printed as undefined`, async () => {
      const { printed, threw } = await run("proposal", `${PID} accept`, PROPOSAL_DETAIL_OK, post);
      expect(threw).toBeUndefined();
      expect(printed.join("\n")).toContain("Unexpected response from relay (proposal respond)");
    });
  }

  it("a well-formed answer prints with relay escapes stripped", async () => {
    const { printed, threw } = await run("proposal", PID, {
      ...PROPOSAL_DETAIL_OK,
      status: "pend\x1b]0;owned\x07ing",
      plan_snapshot: { goal: "goal\x1b[2J" },
    });
    expect(threw).toBeUndefined();
    const out = printed.join("\n");
    expect(out).toContain("Status:    pending");
    expect(out).not.toContain("\x1b");
  });
});

describe("the sibling relay readers survive a malformed answer (#1298)", () => {
  const cases: Array<[string, string, string, unknown[]]> = [
    [
      "proposals",
      "",
      "proposals",
      [...MALFORMED.map(([, b]) => b), { proposals: [{ status: "pending" }] }],
    ],
    ["propose", `${SELF} do it`, "propose", [...MALFORMED.map(([, b]) => b), { status: "ok" }]],
    ["discover", "", "discover", [...MALFORMED.map(([, b]) => b), { agents: "x" }]],
    ["delegate", "0000 summarize", "discover", [...MALFORMED.map(([, b]) => b), { agents: "x" }]],
    [
      "deposits",
      "",
      "deposits",
      [
        null,
        [],
        { transactions: "x" },
        { transactions: [{ type: "deposit", created_at: "2026-01-01T00:00:00.000Z" }] },
      ],
    ],
  ];
  for (const [command, args, what, bodies] of cases) {
    for (const body of bodies) {
      it(`/${command} on ${JSON.stringify(body)} prints the shape refusal`, async () => {
        const { printed, threw } = await run(command, args, body);
        expect(threw).toBeUndefined();
        expect(printed.join("\n")).toContain(`Unexpected response from relay (${what})`);
      });
    }
  }

  const GOOD_AGENT = "11111111-0000-4000-8000-000000001298";
  const MIXED_ROWS = {
    agents: [
      { endpoint_url: "x" },
      null,
      { motebit_id: 7 },
      { motebit_id: GOOD_AGENT, endpoint_url: "https://a.example", capabilities: ["c"] },
    ],
  };

  it("/discover skips malformed rows, counts them, and lists the valid ones", async () => {
    const { printed, threw } = await run("discover", "", MIXED_ROWS);
    expect(threw).toBeUndefined();
    const out = printed.join("\n");
    expect(out).toContain("Skipped 3 malformed agent row(s) in the relay's answer.");
    expect(out).toContain("Discovered agents (1)");
    expect(out).toContain(GOOD_AGENT.slice(0, 12));
    expect(out).not.toContain("Unexpected response from relay");
  });

  it("/delegate <prefix> still resolves a valid match beside malformed rows", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) =>
        init?.method === "POST"
          ? new Response(
              JSON.stringify({ error: "Insufficient funds", code: "INSUFFICIENT_FUNDS" }),
              {
                status: 402,
              },
            )
          : new Response(JSON.stringify(MIXED_ROWS), { status: 200 }),
      ),
    );
    const printed: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => {
      printed.push(a.map(String).join(" "));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const repl: ReplContext = { moteDb: {} as MotebitDatabase, motebitId: SELF, mcpAdapters: [] };
    const config = { syncUrl: RELAY, syncToken: "operator-token" } as unknown as CliConfig;
    bindOperatorTokenForTest(process.env["MOTEBIT_CONFIG_DIR"]!, RELAY, "operator-token");
    await handleSlashCommand(
      "delegate",
      "11111111 summarize",
      {} as MotebitRuntime,
      config,
      undefined,
      repl,
    );
    const out = printed.join("\n");
    expect(out).toContain("Skipped 3 malformed agent row(s) in the relay's answer.");
    expect(out).toContain(`Resolved: 11111111 → ${GOOD_AGENT.slice(0, 12)}...`);
  });

  it("/deposits prints relay text with escapes stripped", async () => {
    const { printed, threw } = await run("deposits", "", {
      transactions: [
        {
          type: "deposit",
          amount: 1,
          created_at: new Date(0).toISOString(),
          reference: "ref\x1b[31m",
          description: "evil\x1b]0;title\x07",
        },
      ],
    });
    expect(threw).toBeUndefined();
    const out = printed.join("\n");
    expect(out).toContain("+$1.00");
    expect(out).not.toContain("\x1b");
  });

  it("/ledger renders a manifest with missing or bad fields as dashes, never a throw", async () => {
    for (const body of [null, [], {}, { started_at: "not a time", goal_id: "g\x1b[2J" }]) {
      const { printed, threw } = await run("ledger", "goal-1", body);
      expect(threw).toBeUndefined();
      const out = printed.join("\n");
      expect(out).not.toContain("Ledger error");
      expect(out).not.toContain("\x1b");
    }
  });
});

describe("relay-response-shapes readers (#1298)", () => {
  it("readProposalDetail names the missing field", () => {
    const r = readProposalDetail({ ...PROPOSAL_DETAIL_OK, proposal_id: undefined });
    expect(r).toEqual({ ok: false, problem: "proposal_id missing or not a string" });
    expect(readProposalDetail(PROPOSAL_DETAIL_OK).ok).toBe(true);
  });

  it("readProposalList / readProposeAck / readDiscoveredAgents / readDeposits refuse non-objects", () => {
    for (const body of [null, [], "x", 3]) {
      expect(readProposalList(body).ok).toBe(false);
      expect(readProposeAck(body).ok).toBe(false);
      expect(readDiscoveredAgents(body).ok).toBe(false);
      expect(readDeposits(body).ok).toBe(false);
    }
  });

  it("readDiscoveredAgents skips and counts malformed rows instead of refusing the list", () => {
    const r = readDiscoveredAgents({
      agents: [{ endpoint_url: "x" }, { motebit_id: "m-1" }, "row", { motebit_id: null }],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.value.agents.map((a) => a.motebit_id)).toEqual(["m-1"]);
    expect(r.value.skipped).toBe(3);
  });

  it("renderLedgerSummary refuses a non-object and dashes a bad timestamp", () => {
    expect(renderLedgerSummary(null).join("\n")).toContain("Unexpected response from relay");
    const lines = renderLedgerSummary({ started_at: "nope" }).join("\n");
    expect(lines).toMatch(/started_at {5}—/);
  });
});
