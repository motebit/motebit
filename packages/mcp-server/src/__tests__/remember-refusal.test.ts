/**
 * #956 A1/A2 — `motebit_remember`'s refusal is a value, its text depends
 * only on who asked and the refusal's class, and a refused write never puts
 * its content in the event log.
 *
 * Driven through the real MCP SDK (InMemoryTransport): the owner is the
 * stdio session with no auth context; another principal is the same stdio
 * session carrying an `authInfo` (`servedPrincipal` → "other").
 */
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { FOREIGN_REFUSAL_MESSAGE } from "@motebit/policy";
import type { ToolResult } from "@motebit/sdk";
import { McpServerAdapter, isPeerMemoryWriteResult } from "../index.js";
import type { MotebitServerDeps, PeerMemoryWriteResult } from "../index.js";

const SECRET = "AKIAIOSFODNN7EXAMPLE956";

let adapter: McpServerAdapter | undefined;
afterEach(async () => {
  await adapter?.stop();
  adapter = undefined;
});

type Logged = { name: string; args: Record<string, unknown>; result: ToolResult };

function deps(storeMemory: MotebitServerDeps["storeMemory"]): {
  deps: MotebitServerDeps;
  logged: Logged[];
} {
  const logged: Logged[] = [];
  return {
    logged,
    deps: {
      motebitId: "owner-mote-956",
      listTools: () => [],
      filterTools: (t) => t,
      validateTool: () => ({ allowed: true, requiresApproval: false }),
      executeTool: async () => ({ ok: true, data: "x" }),
      getState: () => ({}),
      getMemories: async () => [],
      logToolCall: (name, args, result) => logged.push({ name, args, result }),
      ...(storeMemory ? { storeMemory } : {}),
    },
  };
}

async function remember(
  d: MotebitServerDeps,
  args: Record<string, unknown>,
  who: "owner" | "other",
): Promise<{ text: string; isError: boolean }> {
  adapter = new McpServerAdapter({ transport: "stdio" }, d);
  const server = await (
    adapter as unknown as {
      createServer(): Promise<{ connect(t: unknown): Promise<void>; close(): Promise<void> }>;
    }
  ).createServer();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  if (who === "other") {
    // A request carrying an auth context is never the owner's.
    const deliver = serverSide.onmessage!;
    serverSide.onmessage = (message, extra) =>
      deliver(message, {
        ...extra,
        authInfo: { token: "t", clientId: "stranger", scopes: [], extra: {} },
      });
  }
  const client = new Client({ name: "host", version: "1" });
  await client.connect(clientSide);
  try {
    const r = (await client.callTool({ name: "motebit_remember", arguments: args })) as {
      content: Array<{ text: string }>;
      isError?: boolean;
    };
    return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError === true };
  } finally {
    await client.close();
    await server.close();
  }
}

const governance = async (): Promise<PeerMemoryWriteResult> => ({
  ok: false,
  refusal: "governance",
});
const badInput = async (): Promise<PeerMemoryWriteResult> => ({ ok: false, refusal: "input" });
const throwing = async (): Promise<PeerMemoryWriteResult> => {
  throw new Error("coordinator gone: EPIPE");
};
const malformed = async (): Promise<PeerMemoryWriteResult> =>
  ({ node_id: "legacy-shape" }) as unknown as PeerMemoryWriteResult;

describe("#956 motebit_remember — refusal text by principal and class", () => {
  it("a governance refusal: the owner reads the class, never a reason", async () => {
    const r = await remember(deps(governance).deps, { content: SECRET }, "owner");
    expect(r).toEqual({ isError: true, text: "Denied: memory rejected by governance" });
  });

  it("an input refusal: the owner reads 'invalid sensitivity'", async () => {
    const r = await remember(deps(badInput).deps, { content: "x", sensitivity: "bogus" }, "owner");
    expect(r).toEqual({ isError: true, text: "Denied: invalid sensitivity" });
  });

  it("an infrastructure error reaches the owner as 'Memory write failed: <error>'", async () => {
    const r = await remember(deps(throwing).deps, { content: "x" }, "owner");
    expect(r).toEqual({ isError: true, text: "Memory write failed: coordinator gone: EPIPE" });
  });

  it("a malformed backend result fails closed for the owner", async () => {
    const r = await remember(deps(malformed).deps, { content: "x" }, "owner");
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^Memory write failed: /);
    expect(r.text).not.toContain("legacy-shape");
  });

  for (const [cause, backend] of [
    ["governance refusal", governance],
    ["input refusal", badInput],
    ["infrastructure error", throwing],
    ["malformed result", malformed],
  ] as const) {
    it(`another principal gets FOREIGN_REFUSAL_MESSAGE for a ${cause}`, async () => {
      const r = await remember(deps(backend).deps, { content: SECRET }, "other");
      expect(r).toEqual({ isError: true, text: FOREIGN_REFUSAL_MESSAGE });
    });
  }

  it("a success returns the node id and logs the call", async () => {
    const d = deps(async () => ({ ok: true, node_id: "node-956" }));
    const r = await remember(d.deps, { content: "fine" }, "other");
    expect(r.isError).toBe(false);
    expect(r.text).toContain("node-956");
    expect(d.logged).toEqual([
      {
        name: "motebit_remember",
        args: { content: "fine" },
        result: { ok: true, data: "node-956" },
      },
    ]);
  });
});

describe("#956 A1 — a refused write never logs its content", () => {
  for (const [cause, backend] of [
    ["governance refusal", governance],
    ["infrastructure error", throwing],
    ["malformed result", malformed],
  ] as const) {
    it(`a ${cause} is logged with empty args, ok:false, and no content`, async () => {
      const d = deps(backend);
      await remember(d.deps, { content: SECRET }, "other");
      expect(d.logged).toHaveLength(1);
      expect(d.logged[0]!.name).toBe("motebit_remember");
      expect(d.logged[0]!.args).toEqual({});
      expect(d.logged[0]!.result.ok).toBe(false);
      expect(JSON.stringify(d.logged)).not.toContain(SECRET);
    });
  }
});

describe("isPeerMemoryWriteResult", () => {
  it("accepts exactly the union, and nothing else", () => {
    expect(isPeerMemoryWriteResult({ ok: true, node_id: "n" })).toBe(true);
    expect(isPeerMemoryWriteResult({ ok: false, refusal: "governance" })).toBe(true);
    expect(isPeerMemoryWriteResult({ ok: false, refusal: "input" })).toBe(true);
    for (const v of [
      null,
      undefined,
      "x",
      { node_id: "n" },
      { ok: true },
      { ok: true, node_id: "" },
      { ok: false },
      { ok: false, refusal: "Sensitivity level is SECRET" },
      { ok: "true", node_id: "n" },
    ]) {
      expect(isPeerMemoryWriteResult(v), JSON.stringify(v)).toBe(false);
    }
  });
});
