/**
 * Outbound-sensitivity containment, A0 — the SERVE paths.
 *
 * An MCP server serves other principals. On main every serve shape executed
 * a served tool on the raw registry with no call context: the outbound
 * refusal (a loop-only wrapper) never ran, and an HTTP caller whose `caller`
 * is undefined (a static or pluggable bearer) would have been treated as the
 * owner. Now the served principal (`servedPrincipal(extra, transport)`) is
 * threaded to the registry as a FOREIGN call for every HTTP caller, and the
 * registry's hook refuses an outbound tool while the owner is elevated —
 * with the content-free refusal, which never reveals the owner's tier or
 * provider mode.
 *
 * Driven over a REAL HTTP MCP server, a REAL MotebitRuntime on an ON-DEVICE
 * provider (the provider carve-out's case) at Medical, for both serve
 * wirings — `wireServerDeps` (`/serve`, molecule-runner, services) and the
 * daemon's `servePrincipalDeps` (`motebit serve`) — and both credentials.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { McpServerAdapter, wireServerDeps, AgentTrustLevel } from "@motebit/mcp-server";
import type { MotebitServerDeps, ServiceRuntime } from "@motebit/mcp-server";
import {
  MotebitRuntime,
  NullRenderer,
  createInMemoryStorage,
  FOREIGN_REFUSAL_MESSAGE,
} from "@motebit/runtime";
import type { StreamingProvider } from "@motebit/ai-core";
import type { AIResponse, ContextPack, ToolDefinition } from "@motebit/sdk";
import { RiskLevel, SensitivityLevel } from "@motebit/sdk";
import { bytesToHex, generateKeypair } from "@motebit/crypto";
import { servePrincipalDeps } from "../serve-deps.js";
import { createDirectTaskHandler } from "../direct-task-handler.js";

const OWNER = "owner-0000-0000-0000-0000000000a0";
const PEER = "peer-0000-0000-0000-0000000000a0";
const STATIC = "static-shared-secret-a0";
const TIER_WORDS = /medical|financial|secret|sensitivity|sovereign|on-device|byok/i;

const OUT: ToolDefinition = {
  name: "zz_out",
  mode: "api",
  description: "send a request somewhere",
  inputSchema: { type: "object", properties: {} },
  outbound: true,
  riskHint: { risk: RiskLevel.R0_READ },
};

function provider(): StreamingProvider {
  const response: AIResponse = {
    text: "ok",
    confidence: 0.8,
    memory_candidates: [],
    state_updates: {},
  };
  return {
    model: "mock-model",
    setModel: vi.fn(),
    generate: vi.fn(async (_ctx: ContextPack) => response),
    estimateConfidence: vi.fn(async () => 0.8),
    extractMemoryCandidates: vi.fn(async () => []),
    async *generateStream(_ctx: ContextPack) {
      yield { type: "done" as const, response };
    },
  };
}

function bearerFor(mid: string): string {
  const now = Date.now();
  const claims = Buffer.from(
    JSON.stringify({
      mid,
      did: `${mid}-dev`,
      iat: now,
      exp: now + 60_000,
      jti: crypto.randomUUID(),
      aud: "mcp:call",
      sub: OWNER,
    }),
  ).toString("base64url");
  return `motebit:${claims}.sig`;
}

type Auth = "signed" | "static";

async function rpc(
  port: number,
  auth: Auth,
  body: unknown,
  sid?: string,
): Promise<{ sid: string | null; text: string }> {
  const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${auth === "signed" ? bearerFor(PEER) : STATIC}`,
      ...(sid ? { "mcp-session-id": sid } : {}),
    },
    body: JSON.stringify(body),
  });
  return { sid: res.headers.get("mcp-session-id"), text: await res.text() };
}

function makeRuntime(tier: SensitivityLevel): { runtime: MotebitRuntime; ran: { n: number } } {
  const runtime = new MotebitRuntime(
    { motebitId: OWNER, tickRateHz: 0 },
    { storage: createInMemoryStorage(), renderer: new NullRenderer(), ai: provider() },
  );
  runtime.setProviderMode("on-device");
  runtime.setSessionSensitivity(tier);
  const ran = { n: 0 };
  runtime.getToolRegistry().register(OUT, async () => {
    ran.n++;
    return { ok: true, data: "sent" };
  });
  return { runtime, ran };
}

type Wiring = "wireServerDeps" | "daemon servePrincipalDeps";

function depsFor(wiring: Wiring, runtime: MotebitRuntime): MotebitServerDeps {
  const base: MotebitServerDeps =
    wiring === "wireServerDeps"
      ? wireServerDeps(runtime as unknown as ServiceRuntime, { motebitId: OWNER })
      : ({
          motebitId: OWNER,
          // As daemon.ts builds it.
          listTools: () => runtime.getToolRegistry().list(),
          filterTools: (tools) => runtime.policy.filterTools(tools),
          ...servePrincipalDeps(runtime),
          getState: () => ({}),
          getMemories: async () => [],
          logToolCall: () => {},
        } satisfies MotebitServerDeps);
  base.verifySignedToken = vi.fn(async (token: string) => {
    return JSON.parse(Buffer.from(token.slice(0, token.indexOf(".")), "base64url").toString()) as {
      mid: string;
      did: string;
      iat: number;
      exp: number;
    };
  });
  return base;
}

let adapter: McpServerAdapter | undefined;
afterEach(async () => {
  await adapter?.stop();
  adapter = undefined;
});

async function callOut(deps: MotebitServerDeps, auth: Auth): Promise<string> {
  process.env["MOTEBIT_SELF_WATCHDOG"] = "off";
  adapter = new McpServerAdapter(
    {
      transport: "http",
      port: 0,
      authToken: STATIC,
      knownCallers: new Map([
        [PEER, { publicKey: "cc".repeat(32), trustLevel: AgentTrustLevel.Verified }],
      ]),
    },
    deps,
  );
  await adapter.start();
  const port = ((adapter as unknown as { httpServer: Server }).httpServer.address() as AddressInfo)
    .port;
  const init = await rpc(port, auth, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "p", version: "1" },
    },
  });
  const sid = init.sid!;
  expect(sid).toBeTruthy();
  await rpc(port, auth, { jsonrpc: "2.0", method: "notifications/initialized" }, sid);
  const called = await rpc(
    port,
    auth,
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: OUT.name, arguments: {} } },
    sid,
  );
  return called.text;
}

describe("A0: a served HTTP caller gets the content-free refusal while the owner is elevated", () => {
  for (const wiring of ["wireServerDeps", "daemon servePrincipalDeps"] as const) {
    for (const auth of ["signed", "static"] as const) {
      it(`${wiring}, ${auth} bearer: refused content-free, the tool never runs`, async () => {
        const { runtime, ran } = makeRuntime(SensitivityLevel.Medical);
        const text = await callOut(depsFor(wiring, runtime), auth);
        expect(text).toContain('"isError":true');
        expect(text).toContain(FOREIGN_REFUSAL_MESSAGE);
        expect(text).not.toMatch(TIER_WORDS);
        expect(ran.n).toBe(0);
      });
    }
  }

  it("control: the same signed call at None runs", async () => {
    const { runtime, ran } = makeRuntime(SensitivityLevel.None);
    const text = await callOut(depsFor("wireServerDeps", runtime), "signed");
    expect(text).toContain("sent");
    expect(ran.n).toBe(1);
  });
});

describe("A0: the daemon serve deps execute under the served principal", () => {
  it("'other' (and absent) is foreign: content-free; 'owner' is the owner: descriptive", async () => {
    const { runtime, ran } = makeRuntime(SensitivityLevel.Medical);
    const deps = servePrincipalDeps(runtime);
    const other = await deps.executeTool(OUT.name, {}, undefined, "other");
    expect(other).toEqual({ ok: false, error: FOREIGN_REFUSAL_MESSAGE });
    const absent = await deps.executeTool(OUT.name, {}, undefined);
    expect(absent).toEqual({ ok: false, error: FOREIGN_REFUSAL_MESSAGE });
    const owner = await deps.executeTool(OUT.name, {}, undefined, "owner");
    expect(owner.ok).toBe(false);
    expect(owner.error).toMatch(/sends data off this device/);
    expect(ran.n).toBe(0);
  });
});

describe("A0: `serve --direct` signs a refused task DENIED, not failed", () => {
  async function directReceipt(tier: SensitivityLevel) {
    const kp = await generateKeypair();
    const { runtime, ran } = makeRuntime(tier);
    const handler = createDirectTaskHandler({
      runtime: runtime as never,
      motebitId: OWNER,
      deviceId: "dev-a0",
      publicKeyHex: bytesToHex(kp.publicKey),
      privateKey: kp.privateKey,
      preferExternalTools: true,
      log: () => {},
    });
    let receipt: Record<string, unknown> = {};
    for await (const c of handler("send it")) {
      receipt = (c as { receipt: Record<string, unknown> }).receipt;
    }
    return { receipt, ran };
  }

  it("at Medical: status denied, content-free result, the tool never runs", async () => {
    const { receipt, ran } = await directReceipt(SensitivityLevel.Medical);
    expect(receipt["status"]).toBe("denied");
    expect(receipt["result"]).toBe(FOREIGN_REFUSAL_MESSAGE);
    expect(ran.n).toBe(0);
  });

  it("control: at None the task completes", async () => {
    const { receipt, ran } = await directReceipt(SensitivityLevel.None);
    expect(receipt["status"]).toBe("completed");
    expect(ran.n).toBe(1);
  });
});
